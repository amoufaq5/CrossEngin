import {
  principalNamesAPerson,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import { designLabelCollisions } from "./design-labels.js";
import { revisionFragmentFor, type RevisionFragment } from "./design-revision.js";
import { LINEAGE_UNRESOLVED_WARNING_CODE, type DiffBaseline } from "./manifest-diff.js";

export type ReviewStatusLike = "not_required" | "pending" | "approved" | "rejected";

const REVIEW_STATUS_VALUES: readonly ReviewStatusLike[] = [
  "not_required",
  "pending",
  "approved",
  "rejected",
];

/**
 * The review state each decision may be taken from: only a pending proposal may be approved; a
 * rejection may also revoke a standing approval — of a manifest that is not yet **active**, which
 * the store refuses separately (`manifest_active`).
 *
 * Declared here and enforced in **both** places that need it: the route reads it for its fast-path
 * answer, and the store binds it into the decision's `UPDATE` predicate, which is what holds under
 * concurrency (ADR-0470). One map rather than two lists, so the two cannot come to disagree about
 * which states are decidable — a total map over the two decisions, so a third is a compile error.
 */
export const REVIEW_DECISION_FROM: Readonly<
  Record<"approved" | "rejected", readonly ReviewStatusLike[]>
> = {
  approved: ["pending"],
  rejected: ["pending", "approved"],
};

/**
 * What a decision did, as the store saw it inside the transaction that wrote it.
 *
 * `null` used to stand for both *no such proposal* and *a concurrent decision got there first*, and
 * the route answered both with a 404 — so a reviewer whose approval lost a race was told the
 * proposal did not exist, while it did and had just been decided by somebody else. ADR-0342's
 * not-yours-versus-not-there, on a review queue: the two need different answers and different
 * remedies (look again, versus nothing to look for).
 */
export type DesignDecisionOutcome<R = DesignReviewRecordLike> =
  | { readonly kind: "decided"; readonly review: R }
  | { readonly kind: "not_found" }
  | { readonly kind: "status_changed"; readonly current: ReviewStatusLike }
  | { readonly kind: "manifest_active" };

export interface DesignReviewRecordLike {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestHash: string;
  readonly status: string;
  readonly reviewStatus: ReviewStatusLike;
  readonly reviewedBy: string | null;
  readonly reviewedAt: string | null;
  readonly reviewNotes: string | null;
  readonly providerLabel: string | null;
  /** The principal that requested the design; `null` for a proposal stored before this was recorded. */
  readonly designedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The proposal this one revises (ADR-0493), or `null`. */
  readonly revisesId: string | null;
}

export interface DesignReviewListQueryLike {
  readonly reviewStatus?: ReviewStatusLike;
  readonly tenantId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface DesignReviewListPageLike {
  readonly data: readonly DesignReviewRecordLike[];
  readonly nextCursor: string | null;
}

export interface DesignReviewCountsLike {
  readonly pending: number;
  readonly approved: number;
  readonly rejected: number;
  readonly notRequired: number;
  readonly total: number;
}

export interface DesignReviewDecisionInput {
  readonly reviewedBy: string;
  readonly notes?: string | null;
}

/**
 * Whether the principal that requested a design may approve it (H-28's four-eyes).
 *
 * A total pair rather than a boolean so every reader names the case it is in. `refused` is the
 * default and what a review means: the shipped compose grants `platform_admin` both
 * `--ai-design-role` and `--design-review-role`, so without it one principal could design, approve
 * and activate a manifest with nobody else having looked. `permitted` exists for a deployment run by
 * one person, where refusing would make every design that person requests unactivatable — that
 * worked before this, so turning it off without a hatch would break a deployment that serves
 * correctly (ADR-0338's rule). It is a degraded review rather than the opposite of one, which is
 * why it earns a hatch where an unevaluated ABAC obligation did not (ADR-0340).
 */
export const SELF_APPROVAL_POLICIES = ["refused", "permitted"] as const;
export type SelfApprovalPolicy = (typeof SELF_APPROVAL_POLICIES)[number];

export interface DesignApprovalInput extends DesignReviewDecisionInput {
  readonly selfApproval: SelfApprovalPolicy;
}

/**
 * Raised by a store whose own check refuses an approval by the proposal's designer. The route
 * refuses first; this is the second layer, inside the transaction that writes the decision, so a
 * store reached by some other caller cannot be talked past the rule.
 */
export class DesignerCannotApproveError extends Error {
  readonly proposalId: string;
  constructor(proposalId: string) {
    super(`the principal that requested design ${proposalId} cannot approve it`);
    this.name = "DesignerCannotApproveError";
    this.proposalId = proposalId;
  }
}

/**
 * How the two principals of an approval relate, carried on the 200 so the record of a decision
 * says whether four eyes were in fact two people.
 *
 * `designer_unrecorded` is not folded into `distinct_principals`: a proposal stored before the
 * designer was recorded names nobody, and "these were two people" would be a claim nobody can
 * support (ADR-0331). Such a proposal stays approvable, since refusing it would strand every
 * pending design on an upgraded deployment for want of a fact that was never written.
 */
export const FOUR_EYES_OUTCOMES = [
  "distinct_principals",
  "designer_unrecorded",
  "self_approved",
] as const;
export type FourEyesOutcome = (typeof FOUR_EYES_OUTCOMES)[number];

/**
 * The 403's sentence names both remedies, because the reader is a platform reviewer and the second
 * one is theirs: a deployment run by one person cannot find "another reviewer", and a refusal whose
 * only remedy cannot be followed is worse than none (ADR-0334).
 */
export const DESIGNER_CANNOT_APPROVE_DETAIL =
  "the principal that requested this design cannot approve it: another reviewer must, or a " +
  "deployment run by one operator starts the server with --allow-design-self-approval";

/**
 * The 403 for an approval by a credential that names nobody (ADR-0470).
 *
 * `fourEyesOutcome` compares principal ids, and a bare api-key resolves as a `service_account` on
 * one shared placeholder id (ADR-0331), so "the designer is not the approver" is decidable only when
 * the approver *names a person*: a design requested by a session and approved with the operator's
 * bootstrap key compares two different ids and read `distinct_principals`, while the same human may
 * hold both. So with self-approval refused, an approval needs a credential that names a person, and
 * the sentence names the remedies an operator has — sign in, or a key that names its principal.
 */
export const FOUR_EYES_UNVERIFIABLE_DETAIL =
  "this credential names no person, so whether its holder requested this design cannot be " +
  "established: approve as a signed-in reviewer, with an api key that names its principal, or on a " +
  "deployment run by one operator start the server with --allow-design-self-approval";

/** The 409 for rejecting a manifest the tenant is already served. */
export const MANIFEST_ACTIVE_DETAIL =
  "this proposal is the tenant's active manifest, so rejecting it would read 'rejected' while it " +
  "went on being served; to take it out of service, activate a replacement";

export function fourEyesOutcome(designedBy: string | null, reviewedBy: string): FourEyesOutcome {
  if (designedBy === null) return "designer_unrecorded";
  return designedBy === reviewedBy ? "self_approved" : "distinct_principals";
}

/**
 * The boot line, said either way: a reviewer who believes designs are checked by a second person
 * should be able to confirm it from the log, and an operator who turned it off should read that
 * they did. A bare api-key resolves to one shared placeholder principal (ADR-0331), so two such keys
 * are one principal here — refused, which is the conservative reading of an identity that cannot
 * tell two people apart.
 */
export function formatFourEyesLine(policy: SelfApprovalPolicy): {
  level: "info" | "warn";
  line: string;
} {
  return policy === "refused"
    ? {
        level: "info",
        line:
          "[design-review] four-eyes: the principal that requested a design cannot approve it (403 designer_cannot_approve); " +
          "a proposal stored before designers were recorded names none and stays approvable",
      }
    : {
        level: "warn",
        line:
          "[design-review] four-eyes OFF: --allow-design-self-approval lets the principal that requested a design approve it; " +
          "an approval that does is recorded as self_approved",
      };
}

export interface DesignReviewStoreLike {
  list(query?: DesignReviewListQueryLike): Promise<DesignReviewListPageLike>;
  getById(id: string): Promise<DesignReviewRecordLike | null>;
  counts(): Promise<DesignReviewCountsLike>;
  approve(id: string, input: DesignApprovalInput): Promise<DesignDecisionOutcome>;
  reject(id: string, input: DesignReviewDecisionInput): Promise<DesignDecisionOutcome>;
}

export interface RiskReportLike {
  readonly level: "low" | "medium" | "high";
  readonly findings: readonly {
    code: string;
    level: string;
    message: string;
    entities: readonly string[];
  }[];
  readonly counts: {
    entities: number;
    fields: number;
    roles: number;
    relations: number;
    sensitiveFields: number;
  };
}

/**
 * Structural mirror of the manifest display projection. Declared here rather than imported so
 * the route layer stays decoupled from the projector implementation — the projection itself is
 * injected, exactly like `assessRisk`.
 */
export interface ManifestViewLike {
  readonly meta: {
    readonly name: string | null;
    readonly slug: string | null;
    readonly version: string | null;
    readonly description: string | null;
  };
  readonly entities: readonly {
    readonly name: string;
    readonly label: string;
    /** The design's own Arabic labels (ADR-0558); optional so an injected projector may omit them. */
    readonly arabicLabel?: string | null;
    readonly arabicSingular?: string | null;
    readonly traits: readonly string[];
    readonly auditable: boolean;
    readonly fields: readonly {
      readonly name: string;
      readonly kind: string;
      readonly type: string;
      readonly required: boolean;
      readonly classification: string | null;
      readonly sensitive: boolean;
      readonly referenceTarget: string | null;
      readonly arabicLabel?: string | null;
      readonly arabicValues?: readonly { readonly value: string; readonly label: string }[];
    }[];
    readonly permissions: readonly {
      readonly operation: string;
      readonly roles: readonly string[];
    }[];
    readonly lifecycle: {
      readonly stateField: string | null;
      readonly initialState: string | null;
      readonly states: readonly {
        readonly name: string;
        readonly label: string;
        readonly category: string | null;
      }[];
      readonly transitions: readonly {
        readonly name: string;
        readonly from: readonly string[];
        readonly to: string;
        readonly arabicLabel?: string | null;
      }[];
    } | null;
  }[];
  readonly relations: readonly {
    readonly kind: string;
    readonly from: string;
    readonly to: string;
    readonly field: string | null;
    readonly onDelete: string | null;
  }[];
  readonly roles: readonly {
    readonly name: string;
    readonly label: string;
    readonly description: string | null;
    readonly arabicLabel?: string | null;
    readonly arabicDescription?: string | null;
    readonly grantCount: number;
  }[];
  readonly counts: {
    readonly entities: number;
    readonly fields: number;
    readonly roles: number;
    readonly relations: number;
    readonly sensitiveFields: number;
    readonly lifecycles: number;
    readonly arabicLabels?: number;
  };
}

export type ManifestProjector = (manifest: Record<string, unknown>) => ManifestViewLike;

/**
 * Structural mirror of the manifest change projection. Declared here rather than imported so
 * the route layer stays decoupled from the differ implementation — the differ itself is
 * injected, exactly like `assessRisk` and `projectSchema`.
 */
export interface ManifestDiffViewLike {
  readonly comparable: boolean;
  readonly impact: "none" | "additive" | "breaking";
  readonly warnings: readonly {
    readonly code: string;
    readonly impact: "additive" | "breaking";
    readonly message: string;
    readonly entities: readonly string[];
  }[];
  readonly entitiesAdded: readonly string[];
  readonly entitiesRemoved: readonly string[];
  readonly entitiesModified: readonly string[];
  readonly fieldChanges: readonly {
    readonly entity: string;
    readonly field: string;
    readonly change: string;
    readonly from: string | null;
    readonly to: string | null;
  }[];
  readonly permissionChanges: readonly {
    readonly entity: string;
    readonly operation: string;
    readonly granted: readonly string[];
    readonly revoked: readonly string[];
  }[];
  readonly relationChanges: readonly {
    readonly change: string;
    readonly label: string;
    readonly detail: string | null;
  }[];
  readonly rolesAdded: readonly string[];
  readonly rolesRemoved: readonly string[];
  readonly lifecycleChanges: readonly { readonly entity: string; readonly detail: string }[];
  readonly roleChanges: readonly {
    readonly role: string;
    readonly inheritsGained: readonly string[];
    readonly inheritsLost: readonly string[];
  }[];
  readonly obligationChanges: readonly {
    readonly entity: string;
    readonly operation: string;
    readonly from: string | null;
    readonly to: string | null;
  }[];
  /** What the diff compared against; see `DIFF_BASELINES`. */
  readonly baseline: DiffBaseline;
  /**
   * **Required**, and that is the fence rather than a shape choice. ADR-0388 added this field to
   * the differ's own view and to the web mirror and left this one untouched — so the route's type
   * stopped describing its own response while the field still reached the wire (the view is passed
   * by reference and serialized by own properties, which is why nothing broke). Worse, `ManifestDiffer`
   * is an injection seam: a differ satisfying this mirror could omit the census entirely and
   * typecheck, which is ADR-0386's class — an absent field whose omission is unobservable — and
   * `STUB_DIFF` in this route's own test was exactly that. Optional here would have kept the
   * hazard; required makes the compiler ask every differ, including the stubs.
   *
   * The **element** is fenced too, and separately, because the top-level fence cannot see it: an
   * `Exclude<keyof ManifestDiffView, keyof ManifestDiffViewLike>` compares the view's own keys and
   * says nothing about what sits inside an array. `reachNote` is the first field that proved it —
   * it landed on `ManifestSectionChange` one commit after this mirror was written, and the
   * top-level fence passed. So `assertSectionChangeMirrorIsComplete` in this route's test is the
   * second `AssertNever`, over the element.
   */
  readonly sectionChanges: readonly {
    readonly section: string;
    readonly reach: string;
    /**
     * The kernel's own sentence for this reach, sent rather than looked up. `apps/operate-web` held
     * a fourth copy of the three sentences keyed on the bare `reach` string, and that copy was the
     * live one — the one a reviewer reads — while this map had no non-test reader at all. Sending
     * it removes the copy instead of fencing it.
     */
    readonly reachNote: string;
    readonly keying: string;
    readonly presence: string;
    readonly membersKeyed: boolean;
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: readonly string[];
    readonly countBefore: number;
    readonly countAfter: number;
    readonly mayWithhold: boolean;
  }[];
  readonly counts: {
    readonly added: number;
    readonly removed: number;
    readonly modified: number;
    readonly warnings: number;
  };
}

export type ManifestDiffer = (
  active: Record<string, unknown> | null,
  next: Record<string, unknown>,
) => ManifestDiffViewLike;

/** Resolves the tenant's currently-active manifest, or null when they have no live system yet. */
export interface ActiveManifestSourceLike {
  activeManifestFor(tenantId: string): Promise<Record<string, unknown> | null>;
}

/** Structural mirror of `DiffLineage` in `manifest-diff.ts`; see there for why it exists. */
export interface DiffLineageLike {
  readonly deploymentManifest: Record<string, unknown>;
  resolve(manifest: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * The lineage for one company, where it differs from this one (ADR-0523): a company assigned an
   * industry pack resolves its designs against the pack and is served the pack today, so its first
   * design is compared against the pack rather than against the deployment's manifest.
   */
  readonly forTenant?: (tenantId: string) => Promise<DiffLineageLike>;
}

/**
 * Structural mirror of the decision notice the notification builder consumes. Declared here
 * rather than imported so the route layer stays decoupled from the builder + dispatch store —
 * the notifier itself is injected, exactly like `assessRisk`.
 */
export interface DesignDecisionNoticeLike {
  readonly tenantId: string;
  readonly proposalId: string;
  readonly proposalName: string;
  readonly decision: "approved" | "rejected";
  readonly reviewedBy: string | null;
  readonly notes: string | null;
  readonly decidedAt: string;
}

/** Builds + persists the notification for a decision. Returns true when a new one was recorded. */
export type DesignDecisionNotifier = (notice: DesignDecisionNoticeLike) => Promise<boolean>;

export interface DesignReviewContext {
  readonly store: DesignReviewStoreLike;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Roles permitted to review proposals platform-wide. Fail-closed: empty ⇒ nobody. */
  readonly adminRoles: ReadonlySet<string>;
  readonly assessRisk: (manifest: Record<string, unknown>) => RiskReportLike;
  /** Optional: when wired, the detail response carries a rendered schema view alongside the risk. */
  readonly projectSchema?: ManifestProjector;
  /** Optional: with `activeManifests`, the detail response also carries what would change. */
  readonly diffManifests?: ManifestDiffer;
  readonly activeManifests?: ActiveManifestSourceLike;
  /** Optional: with the two above, the diff compares what the tenant is served, lineage composed. */
  readonly diffLineage?: DiffLineageLike;
  /** Whether a design's requester may approve it. Required: see `SelfApprovalPolicy`. */
  readonly selfApproval: SelfApprovalPolicy;
  /**
   * Optional: with the differ wired, the detail response also carries the diff said in plain
   * language (ADR-0494). Injected like `assessRisk`, so this layer stays free of the summary's
   * vocabulary; `node.ts` passes `summarizeDesignChanges` over this route's own risk and schema.
   */
  readonly summarizeChanges?: ChangeSummarizer;
  /** Optional: when wired, an approve/reject also tells the owning tenant about the decision. */
  readonly notifyDecision?: DesignDecisionNotifier;
  readonly onNotifyError?: (err: unknown, proposalId: string) => void;
}

/** Says a diff in plain language, given the proposal it was computed for (ADR-0494). */
export type ChangeSummarizer = (
  diff: ManifestDiffViewLike,
  manifest: Record<string, unknown>,
) => unknown;

/**
 * Spreads to nothing unless a summarizer is wired AND a diff was computed: the summary is said
 * *from* the diff, so with no diff there is nothing for it to say and the key is absent rather than
 * a summary of nothing.
 */
export function changeSummaryFragment(
  summarize: ChangeSummarizer | undefined,
  diff: { diff?: ManifestDiffViewLike },
  manifest: Record<string, unknown>,
): { changeSummary?: unknown } {
  return summarize === undefined || diff.diff === undefined
    ? {}
    : { changeSummary: summarize(diff.diff, manifest) };
}

/** Spreads to nothing when no projector is wired, so the key is absent rather than undefined. */
export function schemaFragment(
  projectSchema: ManifestProjector | undefined,
  manifest: Record<string, unknown>,
): { schema?: ManifestViewLike } {
  return projectSchema === undefined ? {} : { schema: projectSchema(manifest) };
}

function withLineageWarning(view: ManifestDiffViewLike, message: string): ManifestDiffViewLike {
  const warning = {
    code: LINEAGE_UNRESOLVED_WARNING_CODE,
    impact: "breaking" as const,
    message,
    entities: [],
  };
  return {
    ...view,
    impact: "breaking",
    warnings: [warning, ...view.warnings],
    counts: { ...view.counts, warnings: view.counts.warnings + 1 },
  };
}

/**
 * Spreads to nothing unless BOTH halves of the diff seam are wired, so the key is never undefined.
 *
 * With `lineage` wired the diff compares what the tenant is **served** before and after, rather than
 * what was stored: both sides are lineage-composed the way the gateway cache composes them, and a
 * tenant with no active manifest is compared against the deployment's own, which is what it is
 * served today. Without it the old behaviour stands and a first activation reads `baseline: none`.
 *
 * A read of the live manifest that fails is `unreadable`, not "no live system": this used to
 * degrade to `null`, so the page told a reviewer "This is the first system for this tenant" for a
 * tenant that has one and hid whatever the real diff said.
 */
export async function diffFragment(
  diffManifests: ManifestDiffer | undefined,
  activeManifests: ActiveManifestSourceLike | undefined,
  tenantId: string,
  next: Record<string, unknown>,
  lineage?: DiffLineageLike,
): Promise<{ diff?: ManifestDiffViewLike }> {
  if (diffManifests === undefined || activeManifests === undefined) return {};
  let active: Record<string, unknown> | null;
  try {
    active = await activeManifests.activeManifestFor(tenantId);
  } catch {
    // The diff is an aid, not the payload, so a failed read must not 500 the proposal page — but
    // it must not claim the tenant has no live system either.
    return { diff: { ...diffManifests(null, next), baseline: "unreadable" } };
  }
  if (lineage === undefined) return { diff: diffManifests(active, next) };
  if (lineage.forTenant !== undefined) {
    try {
      lineage = await lineage.forTenant(tenantId);
    } catch {
      // The tenant's served pack cannot be named (an assignment this deployment does not serve):
      // the gateway refuses the tenant, and the diff says the lineage cannot be composed below.
    }
  }

  // Both sides are compared at the same level of composition or not at all: a stored manifest
  // against a composed one reads every inherited entity, relation and grant as added or removed
  // (measured on erp-core: 51 entities and 377 grant warnings that no activation would cause).
  const activeComposed = active === null ? null : await composeOrReason(lineage, active);
  const nextComposed = await composeOrReason(lineage, next);

  if (nextComposed.ok) {
    if (active === null) {
      return {
        diff: {
          ...diffManifests(lineage.deploymentManifest, nextComposed.manifest),
          baseline: "deployment_manifest",
        },
      };
    }
    if (activeComposed !== null && activeComposed.ok) {
      return {
        diff: {
          ...diffManifests(activeComposed.manifest, nextComposed.manifest),
          baseline: "active_manifest",
        },
      };
    }
    return {
      diff: withLineageWarning(
        { ...diffManifests(active, next), baseline: "active_manifest" },
        `This tenant's live manifest cannot be composed by this deployment now (${activeComposed?.reason ?? ""}), so the comparison below is between the two manifests as stored, and inherited sections are not compared.`,
      ),
    };
  }
  const refused = `This proposal's lineage cannot be composed by this deployment, so activating it will be refused rather than served (${nextComposed.reason}).`;
  if (active === null) {
    return {
      diff: withLineageWarning(
        { ...diffManifests(lineage.deploymentManifest, next), baseline: "deployment_manifest" },
        `${refused} The comparison below is against the proposal as stored, so a removal it lists is not one an activation would make.`,
      ),
    };
  }
  return {
    diff: withLineageWarning(
      { ...diffManifests(active, next), baseline: "active_manifest" },
      `${refused} The comparison below is between the two manifests as stored.`,
    ),
  };
}

async function composeOrReason(
  lineage: DiffLineageLike,
  manifest: Record<string, unknown>,
): Promise<{ ok: true; manifest: Record<string, unknown> } | { ok: false; reason: string }> {
  try {
    return { ok: true, manifest: await lineage.resolve(manifest) };
  } catch (err) {
    return { ok: false, reason: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }
}

export const ReviewDecisionInputSchema = z.object({
  notes: z.string().max(2000).optional(),
});
export type ReviewDecisionInput = z.infer<typeof ReviewDecisionInputSchema>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function hasRole(ctx: DesignReviewContext, principal: ResolvedPrincipal | null): boolean {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])].some((r) => ctx.adminRoles.has(r));
}

/** 401 when unauthenticated, 403 when the caller lacks a platform-reviewer role, else null. */
function guard(
  ctx: DesignReviewContext,
  principal: ResolvedPrincipal | null,
): HandlerOutput | null {
  if (principal === null) return json(401, { error: "authentication_required" });
  if (!hasRole(ctx, principal)) {
    return json(403, { error: "forbidden", detail: "insufficient role" });
  }
  return null;
}

function firstQueryValue(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : (value as string);
}

function readListQuery(input: Parameters<Handler>[0]): DesignReviewListQueryLike {
  const query =
    (input.request as { query?: Record<string, string | string[]> } | undefined)?.query ?? {};
  const statusRaw = firstQueryValue(query["reviewStatus"]);
  const reviewStatus =
    statusRaw !== undefined && (REVIEW_STATUS_VALUES as readonly string[]).includes(statusRaw)
      ? (statusRaw as ReviewStatusLike)
      : undefined;
  const tenantIdRaw = firstQueryValue(query["tenantId"]);
  const tenantId = tenantIdRaw === undefined || tenantIdRaw.length === 0 ? undefined : tenantIdRaw;
  const limitRaw = firstQueryValue(query["limit"]);
  const limit = limitRaw === undefined ? undefined : Number.parseInt(limitRaw, 10);
  const cursor = firstQueryValue(query["cursor"]);
  return { reviewStatus, tenantId, limit, cursor };
}

/**
 * The queue listing strips `manifest` — a proposal document runs to hundreds of KB and the
 * queue only needs the risk summary computed from it; the full manifest ships on the single
 * `platform.designReviews.get` response.
 */
function toListItem(
  ctx: DesignReviewContext,
  record: DesignReviewRecordLike,
): Record<string, unknown> {
  const { manifest, ...rest } = record;
  return { ...rest, risk: ctx.assessRisk(manifest) };
}

function buildListHandler(ctx: DesignReviewContext): Handler {
  return async (input) => {
    const denial = guard(ctx, input.principal);
    if (denial !== null) return denial;
    let page: DesignReviewListPageLike;
    try {
      page = await ctx.store.list(readListQuery(input));
    } catch {
      // `rowToRecord` parses every row and this read runs under `withPlatformReview`, i.e.
      // cross-tenant, so one refused proposal really does hide every other tenant's pending design —
      // the declared consequence is that no design can be approved. Named rather than dropped.
      //
      // 500 and deliberately **not** 400, unlike `template_page_unreadable`: that one is a 4xx
      // because the row was authored through that surface *by its caller*, and here the proposal's
      // author is the tenant's Architect while the reader is the platform reviewer, so "your request
      // is wrong" is false for them.
      //
      // The `try` is scoped to the store call alone: `toListItem` calls `ctx.assessRisk(manifest)`
      // below, and a throw from the risk assessor is a different condition that must not be
      // laundered into this code.
      return json(500, { error: "design_review_page_unreadable" });
    }
    return json(200, {
      data: page.data.map((r) => toListItem(ctx, r)),
      page: { nextCursor: page.nextCursor },
    });
  };
}

function buildStatsHandler(ctx: DesignReviewContext): Handler {
  return async ({ principal }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    return json(200, { counts: await ctx.store.counts() });
  };
}

function buildGetHandler(ctx: DesignReviewContext): Handler {
  return async ({ principal, params }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const id = params["id"] ?? "";
    const review = await ctx.store.getById(id);
    if (review === null) return json(404, { error: "review_not_found", detail: id });
    // The diff is resolved against the proposal's OWN tenant, not the reviewer's: this is a
    // platform route and a platform reviewer has no tenant system of their own to compare to.
    const diff = await diffFragment(
      ctx.diffManifests,
      ctx.activeManifests,
      review.tenantId,
      review.manifest,
      ctx.diffLineage,
    );
    return json(200, {
      review,
      risk: ctx.assessRisk(review.manifest),
      ...schemaFragment(ctx.projectSchema, review.manifest),
      ...diff,
      ...(await reviewRevisionFragment(ctx, review)),
      ...changeSummaryFragment(ctx.summarizeChanges, diff, review.manifest),
      // Always present: `[]` is the claim that no two fields of one entity share a label (ADR-0560).
      labelCollisions: designLabelCollisions(review.manifest),
    });
  };
}

/**
 * What a revision dropped from the proposal it revises (ADR-0493), for the reviewer. The diff above
 * compares the proposal with what the tenant is **served**, which for a revision of a draft is not
 * the manifest it was revised from — so a removal relative to the base would otherwise be visible to
 * nobody who approves it. The base is read through the same cross-tenant review scope and admitted
 * only when it belongs to the proposal's own tenant: an id from another tenant names nothing here.
 */
async function reviewRevisionFragment(
  ctx: DesignReviewContext,
  review: DesignReviewRecordLike,
): Promise<{ readonly revision?: RevisionFragment }> {
  if (review.revisesId === null) return {};
  const found = await ctx.store.getById(review.revisesId);
  const base = found !== null && found.tenantId === review.tenantId ? found : null;
  return { revision: revisionFragmentFor(review.revisesId, base, review.manifest) };
}

/**
 * Approve / reject. `reviewedBy` is taken from the authenticated principal, never from the
 * request body — a reviewer cannot attribute a decision to someone else.
 */
function buildDecisionHandler(ctx: DesignReviewContext, target: "approved" | "rejected"): Handler {
  const allowedFrom = REVIEW_DECISION_FROM[target];
  return async ({ principal, params, parsedBody }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const parsed = ReviewDecisionInputSchema.safeParse(parsedBody ?? {});
    if (!parsed.success)
      return json(400, { error: "invalid_request", detail: parsed.error.issues });
    const id = params["id"] ?? "";
    const current = await ctx.store.getById(id);
    if (current === null) return json(404, { error: "review_not_found", detail: id });
    if (!allowedFrom.includes(current.reviewStatus)) {
      return json(409, {
        error: "illegal_transition",
        detail: `${current.reviewStatus} -> ${target}`,
      });
    }
    if (target === "rejected" && current.status === "active") {
      return json(409, { error: "manifest_active", detail: MANIFEST_ACTIVE_DETAIL });
    }
    const reviewedBy = principal?.principalId ?? "";
    const fourEyes = fourEyesOutcome(current.designedBy, reviewedBy);
    // Only an approval is gated: a designer withdrawing their own design by rejecting it withholds
    // nothing and needs no second person.
    if (target === "approved" && ctx.selfApproval === "refused") {
      // Before the id comparison, because the comparison is meaningless for this credential: a
      // credential naming nobody cannot be shown not to be the designer, and reading its
      // placeholder id as a second person is the falsely-true four-eyes this refusal exists for.
      // `guard` above has already refused a null principal.
      if (principal !== null && !principalNamesAPerson(principal)) {
        return json(403, {
          error: "four_eyes_unverifiable",
          detail: FOUR_EYES_UNVERIFIABLE_DETAIL,
        });
      }
      if (fourEyes === "self_approved") {
        return json(403, {
          error: "designer_cannot_approve",
          detail: DESIGNER_CANNOT_APPROVE_DETAIL,
        });
      }
    }
    const decision: DesignReviewDecisionInput = {
      reviewedBy,
      notes: parsed.data.notes ?? null,
    };
    let outcome: DesignDecisionOutcome;
    try {
      outcome =
        target === "approved"
          ? await ctx.store.approve(id, { ...decision, selfApproval: ctx.selfApproval })
          : await ctx.store.reject(id, decision);
    } catch (err) {
      if (err instanceof DesignerCannotApproveError) {
        return json(403, {
          error: "designer_cannot_approve",
          detail: DESIGNER_CANNOT_APPROVE_DETAIL,
        });
      }
      throw err;
    }
    // Switched, so a fifth outcome is a compile error here rather than whichever branch a chain of
    // `if`s ended on. The read above is outside the store's transaction, so every refusal it already
    // answered can still arrive here from a decision that landed in between.
    let review: DesignReviewRecordLike;
    switch (outcome.kind) {
      case "not_found":
        return json(404, { error: "review_not_found", detail: id });
      case "status_changed":
        return json(409, {
          error: "illegal_transition",
          detail: `${outcome.current} -> ${target}`,
          concurrent: true,
        });
      case "manifest_active":
        return json(409, { error: "manifest_active", detail: MANIFEST_ACTIVE_DETAIL });
      case "decided":
        review = outcome.review;
        break;
    }
    if (ctx.notifyDecision !== undefined) {
      try {
        await ctx.notifyDecision({
          tenantId: review.tenantId,
          proposalId: review.id,
          proposalName: review.name,
          decision: target,
          reviewedBy: principal?.principalId ?? null,
          notes: parsed.data.notes ?? null,
          decidedAt: review.reviewedAt ?? new Date().toISOString(),
        });
      } catch (err) {
        // The decision is already committed: a notification failure must NEVER fail it.
        ctx.onNotifyError?.(err, review.id);
      }
    }
    return json(200, target === "approved" ? { review, fourEyes } : { review });
  };
}

/** The platform design-review queue routes to inject via the gateway's `extraRoutes` hook. */
export function buildDesignReviewRoutes(ctx: DesignReviewContext): readonly ExtraGatewayRoute[] {
  const v = (
    op: string,
    method: RouteDefinition["method"],
    segs: ReadonlyArray<string | { param: string }>,
    handler: Handler,
  ): ExtraGatewayRoute => ({ route: route(op, method, segs), handler });
  return [
    v(
      "platform.designReviews.list",
      "GET",
      ["v1", "platform", "design-reviews"],
      buildListHandler(ctx),
    ),
    v(
      "platform.designReviews.stats",
      "GET",
      ["v1", "platform", "design-reviews", "stats"],
      buildStatsHandler(ctx),
    ),
    v(
      "platform.designReviews.get",
      "GET",
      ["v1", "platform", "design-reviews", { param: "id" }],
      buildGetHandler(ctx),
    ),
    v(
      "platform.designReviews.approve",
      "POST",
      ["v1", "platform", "design-reviews", { param: "id" }, "approve"],
      buildDecisionHandler(ctx, "approved"),
    ),
    v(
      "platform.designReviews.reject",
      "POST",
      ["v1", "platform", "design-reviews", { param: "id" }, "reject"],
      buildDecisionHandler(ctx, "rejected"),
    ),
  ];
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: null },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}
