import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { RowRead } from "@crossengin/kernel-pg";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import {
  recordTenantLifecycle,
  type TenantLifecycleTrail,
  type TenantMoveOutcome,
  type TenantStateMover,
} from "./deletion-request-routes.js";
import { z } from "zod";
import {
  DeletionAttestationSchema,
  deletionExecuteNotBefore,
  type DeletionAttestation,
} from "@crossengin/tenant-lifecycle";
import { deletionRefusalDisposition, formatRefusalReasons } from "@crossengin/tenant-lifecycle-pg";

/**
 * `POST /v1/platform/tenants/{id}/delete` and `GET /v1/platform/tenants/{id}/tombstones` — the route
 * that runs the GDPR Article 17 flow, and the one that reads its receipt.
 *
 * ADR-0319 made the deletion atomic and left it unreachable: erase, attest, assemble, anchor and store
 * all commit together, and nothing called them. This is the endpoint, and it is deliberately the
 * *only* way to reach the `deleted` state — `platform-admin.ts`'s `TENANT_STATUS_TRANSITIONS` excludes
 * `deleted` from every set on purpose, with the comment that "tenant deletion is the GDPR Article 17
 * flow in `tenant-lifecycle`, not a console button". This is that flow.
 *
 * Four properties the route owns, because the pipeline below it cannot.
 *
 * **Its own grant, fail-closed.** Not the erasure's: erasing a schema destroys a tenant's business
 * data, and *deleting the tenant* additionally ends the relationship and issues a signed receipt for
 * it. One is a step the other contains, so sharing a grant would mean anybody who can do the step can
 * do the whole thing.
 *
 * **Four-eyes, structurally — and both eyes authenticated (H-05).** `executedBy` is the
 * authenticated caller. `approvedBy` used to come from the body, so the "second person" was a string
 * the first person typed. It is now the principal who **verified** the deletion request this call
 * names (`relatedDeletionRequestId`, required) — a separate act, on a separate route, recorded from
 * that caller's own credential — and a body naming an approver is refused. The executor must differ
 * from that verifier, the request must belong to this tenant and be `verified`, and the declared grace
 * period must have elapsed; the request is claimed `in_progress` before the drop and moved to
 * `completed` or `rejected` after it, so the synchronous path and the runner cannot both run it.
 *
 * **The tenant row is retired *after* the pipeline commits, never before.** ADR-0316 found the
 * ordering the hard way: the tombstone's chain anchor references `meta.tenants`, so retiring the row
 * first makes the deletion unrecordable. Committed in this order a failure to retire leaves a correct,
 * anchored tombstone and a tenant row that still says `active` — visible, recoverable, and with the
 * data correctly gone and proven gone. The reverse leaves data destroyed with no provenance.
 *
 * **The response carries the receipt.** A caller who deleted a tenant needs the tombstone id and its
 * chain coordinates, because that is the only thing that can later establish what was destroyed. A 200
 * that reported merely "deleted" would be the ADR-0317 defect in response form.
 */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Mirrors `TOMBSTONE_ID_REGEX` in the contract, so a generated id cannot fail downstream. */
const TOMBSTONE_ID_RE = /^tomb_[A-Za-z0-9_-]{12,40}$/;

/**
 * The kinds this route may be *asked* for, before the honouring question is applied.
 *
 * Its own remit, narrower than `TOMBSTONE_KINDS`: `scheduled_purge` is a scheduler's kind and
 * `abandoned_export_purge` an export reaper's, and neither belongs on a human-approved route. Which
 * is also why `DELETABLE_TOMBSTONE_KINDS` is not simply the contracts map read wholesale — that
 * would hand this route `scheduled_purge`, a widening nobody asked for.
 */
export const ROUTE_TOMBSTONE_KINDS = ["tenant_deletion", "data_subject_erasure"] as const;

/**
 * What the route actually offers: its remit minus the kinds a tenant-wide erasure cannot truthfully
 * perform, so the surface never advertises a value the pipeline always refuses (ADR-0359's rule —
 * never offer a surface the server discards). `data_subject_erasure` is gone from it because
 * `deleteTenantAtomically` empties every table carrying the tenant's id and drops its schema, which
 * is not one data subject's erasure.
 *
 * **Written down and fenced, not derived through a cast.** `ROUTE_TOMBSTONE_KINDS.filter(...)` types
 * as the full union, so stating the narrower tuple needs an `as` — and a cast standing in for a
 * check is the shape ADR-0362 found a four-eyes clause sitting unverified behind. So this is the
 * literal, and `tenant-deletion-routes.test.ts` asserts it equals the filtered list in both
 * directions (`pg-record-retention.ts`'s idiom): the map stopping agreeing with it is a test
 * failure naming the kind, rather than a cast that quietly keeps compiling.
 */
export const DELETABLE_TOMBSTONE_KINDS = ["tenant_deletion"] as const;
export type DeletableTombstoneKind = (typeof DELETABLE_TOMBSTONE_KINDS)[number];

/**
 * Structural mirror of a `DeletionAttestation`, kept for the **read** side only (ADR-0329).
 *
 * The route used to parse an incoming attestation against a copy of this — `subsystem: string`,
 * `outcome: string` — and the request body is now parsed by `DeletionAttestationSchema` itself,
 * because a loose mirror on the *write* side accepts a typo and turns a bad request into an
 * assembly refusal naming a subsystem that does not exist. On the read side the looseness is
 * harmless and deliberate: `tombstonesFor` returns whatever is stored, and a stored row that no
 * longer satisfies the contract is a finding for the audit path (ADR-0323), not something this
 * route should refuse to display.
 */
export interface AttestationLike {
  readonly subsystem: string;
  readonly outcome: string;
  readonly scope?: Readonly<Record<string, unknown>>;
  readonly retentionObligation?: string;
  readonly retainedDataReference?: string;
  readonly attestedBy: string;
  readonly attestedAt: string;
}

export interface StoredTombstoneLike {
  readonly record: {
    readonly id: string;
    readonly kind: string;
    readonly tenantId: string;
    readonly deletedAt: string;
    readonly scope: Readonly<Record<string, unknown>>;
    readonly contentManifestSha256: string;
    readonly proofSha256: string;
    readonly anchors: readonly { readonly kind: string; readonly reference: string }[];
    readonly retainedReason?: string;
    /**
     * What a receipt past v1 needs to be **independently verifiable**, which is the whole point of
     * ADR-0320's receipt: a bare "deleted" would be ADR-0317's defect in response form.
     *
     * Without these a caller holding the receipt cannot recompute `contentManifestSha256` at all —
     * absent `proofVersion` they cannot even choose the domain tag, and absent the declaration and
     * the obligations they cannot reconstruct v2 or v3 bytes. The receipt regressed at v2 and was one
     * field further away at v3. It also shipped `retainedReason` without `retainedDataReference`, so
     * it said *why* data survived and not *where*.
     *
     * `recordStorage` is the v4 field (ADR-0351), added in the same increment as the version for the
     * reason the sentence above records twice: this receipt has fallen behind the bytes at every
     * previous tag. A v4 receipt without it is a receipt whose holder can read `proofVersion: "v4"`,
     * select the right domain tag, and still not reconstruct the body.
     */
    readonly proofVersion?: string;
    readonly capabilityDeclaration?: Readonly<Record<string, string>>;
    readonly retainedObligations?: readonly string[];
    readonly retainedDataReference?: string;
    readonly recordStorage?: {
      readonly model: string;
      readonly schema: string | null;
      readonly relationCount: number;
    };
  };
  readonly attestations: readonly AttestationLike[];
  readonly chainEntryHash: string | null;
  readonly chainSequenceNumber: number | null;
}

export type DeletionOutcomeLike =
  | {
      readonly ok: true;
      readonly stored: StoredTombstoneLike;
      readonly erased: {
        readonly schema: string;
        readonly tables: readonly string[];
        readonly rowCount: number;
        readonly storageBytes: number;
        readonly alreadyAbsent: boolean;
      };
      /**
       * The second performed subsystem (ADR-0329), and the reason this is a separate field rather
       * than folded into `erased`: the two are different claims with different scopes — a tenant's
       * own schema, and the tenant-scoped rows in the platform's shared `meta` tables — and the
       * tombstone carries them as two attestations. Summing them into one figure would make the
       * receipt unable to say which erasure a number came from, which is the whole point of
       * composing a scope from per-subsystem reports.
       */
      readonly erasedSharedTables: {
        readonly schema: string;
        readonly tables: readonly string[];
        readonly rowCount: number;
        readonly storageBytes: number;
        /** Every erasable table, so a reader can see the coverage the scope does not carry. */
        readonly examinedTables: readonly string[];
        /** Every table the retention set deliberately left in place. */
        readonly retainedTables: readonly string[];
        /**
         * What is lawfully still there, and why (ADR-0330).
         *
         * `null` when nothing was retained — never an empty list, so "nothing to claim" cannot
         * collapse into the silence the attestation schema refuses. It deliberately carries **no
         * count**: a figure on the retained side could be read as part of the erasure, and
         * ADR-0317's whole subject is numbers that mean something other than what a reader assumes.
         *
         * This is the sentence an operator sends in answer to an Article 17 request: everything was
         * destroyed except these rows, which are held under this obligation.
         */
        readonly statutoryRetained: {
          readonly obligations: readonly string[];
          readonly dataReference: string;
        } | null;
      };
      /**
       * The `… -> deleted` transition as the pipeline recorded it, or `null` when the deployment
       * supplied no lifecycle store.
       *
       * A **required key with a nullable value**, not an optional field, which is the whole point:
       * `meta.tenant_lifecycle_events`' own protection note is that *"without it nothing in the
       * database distinguishes a tenant that was deleted from one that never existed"*, so an
       * absent trail has to be a thing this type can say rather than a field a mirror can forget.
       *
       * `transitionLegal` is **reported, never enforced**, and it is `false` here: this route
       * deletes straight from `active`, because ADR-0334 moved the tenant to `pending_deletion` on
       * the *asynchronous* route's verify only. Refusing would drop the only record of a deletion
       * that happened, and recording it silently would hide the gap — so the flag is on the receipt.
       */
      readonly lifecycleEvent: {
        readonly id: string;
        readonly fromState: string;
        readonly toState: string;
        readonly transitionLegal: boolean;
      } | null;
    }
  | {
      readonly ok: false;
      readonly refusals: readonly {
        readonly stage: string;
        readonly reason: string;
        readonly detail: string;
      }[];
    };

/** The slice of the pipeline this route drives. One call; there is no un-delete. */
export interface TenantDeleterLike {
  delete(input: {
    readonly tenantId: string;
    readonly tombstoneId: string;
    readonly kind: DeletableTombstoneKind;
    readonly executedBy: string;
    readonly approvedBy: string;
    // The contract's own type, not the mirror: this is the write side, and the pipeline will
    // require exactly this (ADR-0329).
    readonly attestations: readonly DeletionAttestation[];
    readonly relatedDeletionRequestId?: string;
  }): Promise<DeletionOutcomeLike>;
  /** Retires the tenant row. Called only after the pipeline has committed. */
  retire(tenantId: string): Promise<boolean>;
  /**
   * The tenant's stored tombstones, and every row the contract refused.
   *
   * The pair and not an array, because this is the read whose whole subject is a stored proof: a
   * row that no longer parses is a *finding* (ADR-0323's `scope_tampered` is invisible to the
   * chain), so it must reach the reader rather than shortening the page or costing them the
   * receipts that are readable. `StoredTombstoneLike` is unchanged — only the envelope moved, and
   * `RowRead<T>` is covariant in `T`, so the store's `RowRead<StoredTombstone>` satisfies this with
   * no adapter.
   */
  tombstonesFor(tenantId: string): Promise<RowRead<StoredTombstoneLike>>;
}

export const TENANT_DELETED_OPERATION = "platform.tenant_deleted";
export const TENANT_DELETE_REFUSED_OPERATION = "platform.tenant_delete_refused";
export const TENANT_TOMBSTONES_READ_OPERATION = "platform.tenant_tombstones_read";

export interface TenantDeletionEvent {
  readonly tenantId: string;
  readonly principalId: string;
  readonly approvedBy: string | null;
  readonly operation: string;
  readonly tombstoneId: string | null;
  readonly chainEntryHash: string | null;
  readonly rowCount: number;
  readonly refusals: readonly string[];
  readonly tenantRetired: boolean;
  /**
   * Stored rows this act read and could not represent.
   *
   * Optional, and that is the one place optional is right here: the two delete paths read no rows,
   * so a required field would make them write `0` — *we looked and found none* — about a read they
   * never performed (ADR-0331). Present-and-zero therefore means asked and clean, and absent means
   * this operation does not read stored rows. Separate from `refusals`, which are the deletion's
   * own named refusals and say nothing about whether a row could be parsed.
   */
  readonly unreadableCount?: number;
  readonly at: string;
}

/**
 * Required. Deleting a tenant unrecorded is the one outcome worse than not deleting it, and unlike the
 * erasure's recorder this one has a *second* record behind it — the tombstone — so a failure here is
 * reported without claiming the deletion itself failed.
 */
export type TenantDeletionRecorder = (event: TenantDeletionEvent) => Promise<void>;

/** The slice of a deletion request this route reads and moves: the approval it executes under. */
export interface ApprovingRequestLike {
  readonly id: string;
  readonly tenantId: string;
  readonly status: string;
  readonly verifiedBy: string | null;
  readonly verifiedAt: string | null;
  readonly deadlineAt: string;
}

export interface ApprovingRequestStoreLike {
  read(requestId: string): Promise<ApprovingRequestLike | null>;
  transition(
    requestId: string,
    to: "in_progress" | "completed" | "rejected" | "verified",
    fields: {
      readonly at: string;
      readonly tombstoneId?: string;
      readonly completionSha256?: string;
      readonly rejectedReason?: string;
      /** Set only on the release `in_progress -> verified` (ADR-0453). */
      readonly lastAttemptRefusal?: string;
    },
  ): Promise<ApprovingRequestLike | null>;
}

export interface TenantDeletionRoutesContext {
  readonly deleter: TenantDeleterLike;
  /**
   * Where the approval comes from. Required: without it there is no authenticated second person,
   * only a name, and a destructive act approved by a typed name is what H-05 found.
   */
  readonly requests: ApprovingRequestStoreLike;
  /** The declared wait between a verify and its execution (ms). Absent ⇒ no wait. */
  readonly graceMs?: number;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Roles permitted to delete a tenant. Fail-closed: empty ⇒ nobody. */
  readonly deleteRoles: ReadonlySet<string>;
  /**
   * Roles permitted to read a tenant's tombstones. Defaults to `deleteRoles` when absent, since
   * anybody trusted to destroy a tenant is trusted to read the receipt — but separable, because
   * reading receipts is a reasonable thing to grant an auditor who may not delete.
   */
  readonly readRoles?: ReadonlySet<string>;
  readonly recordAction: TenantDeletionRecorder;
  readonly newTombstoneId?: () => string;
  readonly clock?: () => Date;
  readonly onRecordError?: (err: unknown, operation: string) => void;
  readonly onRetireError?: (err: unknown, tenantId: string) => void;
  /**
   * Restores the tenant when a refused deletion settles its request `rejected`. The verify route
   * moved the tenant to `pending_deletion`, and a final refusal closes the request for good, so
   * without this the tenant sat read-only with no live request holding it. A **retryable** refusal
   * (ADR-0453 — `rls_would_confine_this_session` is the measured case) releases the request back to
   * `verified` instead, and the tenant stays `pending_deletion`: the deletion is still owed, and
   * restoring would reopen writes into data a retry is about to destroy. The reject route restores
   * through the same mover; absent, nothing is restored and the response says so.
   */
  readonly tenantState?: TenantStateMover;
  readonly onRestoreError?: (err: unknown, tenantId: string) => void;
  /**
   * Where the restore is recorded as a lifecycle transition, through the reject route's own
   * recorder. Without it the verify route's `schedule_deletion` was the last event while the row
   * was back at `active`, so the permanent trail and the tenant row disagreed. Optional for the
   * reason the reject route's is, and the 409 says which: `lifecycleRecorded` is `null` when no
   * trail is kept and `false` when one is kept and this transition is not in it.
   */
  readonly lifecycleEvents?: TenantLifecycleTrail["lifecycleEvents"];
  readonly newEventId?: TenantLifecycleTrail["newEventId"];
  readonly onLifecycleError?: TenantLifecycleTrail["onLifecycleError"];
}

/** The id shape `newRequestId` mints, which `deletion-request-routes.ts` checks the same way. */
export const DELETION_REQUEST_ID_RE = /^dreq_[A-Za-z0-9_-]{8,40}$/;

export const DeleteTenantInputSchema = z
  .object({
    /** An irreversible act should not be one mistyped path segment away. */
    confirmTenantId: z.string().regex(UUID_RE),
    kind: z.enum(DELETABLE_TOMBSTONE_KINDS).default("tenant_deletion"),
    /*
     * `requiredSubsystems` used to stand here, read from this body with `[]` as its default — so a
     * remote caller chose how much of the deployment the Article 17 proof covered, and omitting the
     * field covered nothing (ADR-0328). What a deployment holds is a property of the deployment, not
     * of a request, exactly as ADR-0321 found for the Article 12(3) deadline: it is declared once
     * with `--deletion-capabilities` and the route cannot narrow it.
     */
    /**
     * Parsed by the **real** contract, not by a loose mirror of it (ADR-0329).
     *
     * This was `subsystem: z.string().min(1)` and `outcome: z.string().min(1)`, which accepts
     * `{subsystem: "objekt_storage", outcome: "erazed"}` — and `node.ts` then cast the array to
     * `DeletionAttestation[]`. It failed closed, because an unknown subsystem is never in the
     * required set and so never satisfies one: the assembly refused. But it refused by naming a
     * subsystem that does not exist, so a typo in a request body read as a platform bug, and a
     * misspelled *outcome* on a real subsystem read as a missing attestation. `DeletionAttestationSchema`
     * answers both at the edge, as a 400 naming the field — which is what the caller can act on.
     */
    attestations: z.array(DeletionAttestationSchema).default([]),
    /** The verified request this deletion executes; its verifier is the approver. */
    relatedDeletionRequestId: z.string().regex(DELETION_REQUEST_ID_RE),
  })
  .strict();
export type DeleteTenantInput = z.infer<typeof DeleteTenantInputSchema>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function rolesOf(
  ctx: TenantDeletionRoutesContext,
  principal: ResolvedPrincipal | null,
): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

function allowed(
  ctx: TenantDeletionRoutesContext,
  principal: ResolvedPrincipal | null,
  grant: ReadonlySet<string>,
): boolean {
  if (grant.size === 0) return false;
  return rolesOf(ctx, principal).some((r) => grant.has(r));
}

/** A `tomb_…` id the contract accepts, from a UUID's hex. */
export function newTombstoneId(uuid: string): string {
  const id = `tomb_${uuid.replace(/-/g, "").slice(0, 32)}`;
  if (!TOMBSTONE_ID_RE.test(id)) {
    throw new Error(`generated tombstone id is invalid: ${JSON.stringify(id)}`);
  }
  return id;
}

/** The receipt a caller needs to establish later what was destroyed. */
export function tombstoneReceipt(stored: StoredTombstoneLike): Record<string, unknown> {
  return {
    // Read from the record, never inferred from whether a claim is attached: an inference would read
    // a *deleted* declaration as an older record, which is the tamper that covers its own tracks
    // (ADR-0329). `v1` is the honest default for a row written before the field existed.
    proofVersion: stored.record.proofVersion ?? "v1",
    tombstoneId: stored.record.id,
    kind: stored.record.kind,
    deletedAt: stored.record.deletedAt,
    scope: stored.record.scope,
    contentManifestSha256: stored.record.contentManifestSha256,
    proofSha256: stored.record.proofSha256,
    anchors: stored.record.anchors,
    chainEntryHash: stored.chainEntryHash,
    chainSequenceNumber: stored.chainSequenceNumber,
    attestedBy: stored.attestations.map((a) => `${a.subsystem}:${a.attestedBy}`),
    ...(stored.record.retainedReason !== undefined
      ? { retainedReason: stored.record.retainedReason }
      : {}),
    ...(stored.record.capabilityDeclaration !== undefined
      ? { capabilityDeclaration: stored.record.capabilityDeclaration }
      : {}),
    // `[]` is the signed claim that nothing was kept, so this key is emitted whenever the bytes
    // cover a claim at all. Omitting it on an empty list would be the pre-v3 "cannot say" again, in
    // a new place — and it is the one distinction v3 exists to make.
    ...(stored.record.retainedObligations !== undefined
      ? { retainedObligations: stored.record.retainedObligations }
      : {}),
    // The same rule for the v4 field, which has the same empty-looking case: a `typed_tables`
    // declaration counting zero is the claim, so a key present only when the count is non-zero would
    // hide exactly what the version exists to express.
    ...(stored.record.recordStorage !== undefined
      ? { recordStorage: stored.record.recordStorage }
      : {}),
    ...(stored.record.retainedDataReference !== undefined
      ? { retainedDataReference: stored.record.retainedDataReference }
      : {}),
  };
}

/**
 * The lifecycle trail's half of the receipt, which **always has a `recorded` flag**.
 *
 * Emitting the pipeline's `null` straight through would make "this deployment records no trail" and
 * "this response predates the field" the same bytes to a caller, and that is the exact confusion the
 * trail exists to end: a deleted tenant and one that never existed look identical without it. So the
 * absence is stated rather than left as a missing key.
 */
export function lifecycleReceipt(
  event: {
    readonly id: string;
    readonly fromState: string;
    readonly toState: string;
    readonly transitionLegal: boolean;
  } | null,
): Record<string, unknown> {
  if (event === null) {
    return {
      recorded: false,
      detail:
        "this deployment records no tenant lifecycle trail; the deletion is proven by the tombstone alone",
    };
  }
  return { recorded: true, ...event };
}

/**
 * The approval a destructive act executes under: the verifier of a named, verified deletion request
 * for this tenant, who is not the caller, once the declared grace has elapsed (H-05).
 *
 * One function for the two routes that destroy tenant data, so the schema erasure and the deletion
 * cannot come to disagree about what counts as a second person.
 */
export async function resolveVerifiedApproval(
  requests: Pick<ApprovingRequestStoreLike, "read">,
  input: {
    readonly requestId: string;
    readonly tenantId: string;
    readonly executedBy: string;
    readonly now: Date;
    readonly graceMs?: number;
  },
): Promise<
  | { readonly ok: true; readonly approvedBy: string }
  | { readonly ok: false; readonly status: number; readonly body: Record<string, unknown> }
> {
  let request: ApprovingRequestLike | null;
  try {
    request = await requests.read(input.requestId);
  } catch {
    return {
      ok: false,
      status: 503,
      body: {
        error: "deletion_request_unreadable",
        detail: "the deletion request could not be read; nothing was changed",
      },
    };
  }
  if (request === null) {
    return { ok: false, status: 404, body: { error: "deletion_request_not_found" } };
  }
  if (request.tenantId.toLowerCase() !== input.tenantId.toLowerCase()) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "deletion_request_for_another_tenant",
        detail: "the named deletion request is not for the tenant in the path",
      },
    };
  }
  if (request.status !== "verified" || request.verifiedBy === null) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "deletion_request_not_verified",
        detail: `the named deletion request is '${request.status}'; only a verified request authorises this`,
      },
    };
  }
  if (request.verifiedBy === input.executedBy) {
    return {
      ok: false,
      status: 403,
      body: {
        error: "four_eyes_required",
        detail:
          "the caller verified this request: acting on it needs a second authenticated person",
      },
    };
  }
  if (input.graceMs !== undefined && input.graceMs > 0) {
    const notBefore = deletionExecuteNotBefore(request, input.graceMs);
    if (notBefore !== null && Date.parse(notBefore) > input.now.getTime()) {
      return {
        ok: false,
        status: 409,
        body: {
          error: "grace_period_running",
          detail:
            "the declared grace period after verification has not elapsed; rejecting the request cancels it",
          executeNotBefore: notBefore,
        },
      };
    }
  }
  return { ok: true, approvedBy: request.verifiedBy };
}

function buildDeleteHandler(ctx: TenantDeletionRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.deleteRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "deleting a tenant is not granted to this role",
      });
    }
    const tenantId = input.params["id"] ?? "";
    if (!UUID_RE.test(tenantId)) {
      return json(400, { error: "invalid_request", detail: "tenant id must be a uuid" });
    }
    const body = input.parsedBody;
    if (typeof body === "object" && body !== null && "approvedBy" in body) {
      // Refused rather than ignored: a caller who sends it believes it names the approver.
      return json(400, {
        error: "approver_is_the_verifier",
        detail:
          "approvedBy is not accepted: the approver is the principal who verified the deletion " +
          "request named by relatedDeletionRequestId",
      });
    }
    const parsed = DeleteTenantInputSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    if (parsed.data.confirmTenantId.toLowerCase() !== tenantId.toLowerCase()) {
      return json(400, {
        error: "invalid_request",
        detail: "confirmTenantId must equal the tenant in the path",
      });
    }
    const executedBy = principal.principalId;
    const requestId = parsed.data.relatedDeletionRequestId;
    const nowDate = (ctx.clock ?? ((): Date => new Date()))();
    const approval = await resolveVerifiedApproval(ctx.requests, {
      requestId,
      tenantId,
      executedBy,
      now: nowDate,
      ...(ctx.graceMs !== undefined ? { graceMs: ctx.graceMs } : {}),
    });
    if (!approval.ok) return json(approval.status, approval.body);
    const approvedBy = approval.approvedBy;
    const at = nowDate.toISOString();
    const tombstoneId = (ctx.newTombstoneId ?? (() => newTombstoneId(crypto.randomUUID())))();

    // Claimed before the drop, under the same in-predicate guard the runner uses, so a scheduled run
    // and this route cannot both execute one request.
    let claimed: ApprovingRequestLike | null;
    try {
      claimed = await ctx.requests.transition(requestId, "in_progress", { at });
    } catch {
      return json(503, {
        error: "deletion_request_unreadable",
        detail: "the deletion request could not be claimed; nothing was deleted",
      });
    }
    if (claimed === null) {
      return json(409, {
        error: "concurrent_modification",
        detail: "the deletion request changed while this call was in flight; nothing was deleted",
      });
    }
    const settle = async (
      to: "completed" | "rejected" | "verified",
      fields: {
        readonly tombstoneId?: string;
        readonly completionSha256?: string;
        readonly rejectedReason?: string;
        readonly lastAttemptRefusal?: string;
      },
    ): Promise<string> => {
      try {
        const moved = await ctx.requests.transition(requestId, to, { at, ...fields });
        return moved === null ? "in_progress" : moved.status;
      } catch {
        return "in_progress";
      }
    };

    // A proven refusal — nothing was destroyed — either releases the request for another attempt or
    // closes it, by `deletionRefusalDisposition` (ADR-0453). Released, the request keeps its
    // verification and its deadline and the tenant stays `pending_deletion`, because the deletion is
    // still owed; only a final refusal rejects it, and only then is the tenant restored below.
    const settleProvenRefusal = async (
      refusals: readonly { readonly stage: string; readonly reason: string }[],
      rejectedReason: string,
    ): Promise<{ readonly requestStatus: string; readonly retryable: boolean }> => {
      const release = deletionRefusalDisposition(refusals) === "retry";
      const requestStatus = release
        ? await settle("verified", { lastAttemptRefusal: formatRefusalReasons(refusals) })
        : await settle("rejected", { rejectedReason: rejectedReason.slice(0, 500) });
      // `retryable` is a claim to the caller that calling again can work, so it is true only when
      // the release actually committed: a release that failed leaves the request `in_progress`,
      // where a retry is refused `deletion_request_not_verified`.
      return { requestStatus, retryable: release && requestStatus === "verified" };
    };

    // `null` when nothing was asked (no mover wired, or the request did not reach `rejected`), so a
    // response never claims a restore that was not attempted (ADR-0331).
    const restoreAfterRefusal = async (
      requestStatus: string,
    ): Promise<{
      readonly tenantRestored: boolean | null;
      readonly lifecycleRecorded: boolean | null;
    }> => {
      if (requestStatus !== "rejected" || ctx.tenantState === undefined) {
        return { tenantRestored: null, lifecycleRecorded: null };
      }
      let fromState: TenantMoveOutcome["fromState"];
      try {
        // A no-match is `true` for the reject route's reason: the request no longer holds the
        // tenant. It is also `fromState: null`, so nothing is put in the trail for a move that
        // did not happen.
        fromState = (await ctx.tenantState.restore(tenantId)).fromState;
      } catch (err) {
        ctx.onRestoreError?.(err, tenantId);
        return {
          tenantRestored: false,
          lifecycleRecorded: ctx.lifecycleEvents === undefined ? null : false,
        };
      }
      const lifecycleRecorded = await recordTenantLifecycle(ctx, {
        tenantId,
        action: "restore",
        fromState,
        occurredAt: at,
        reason: `deletion request ${requestId} refused`,
        actorUserId: executedBy,
        source: "tenant-deletion",
      });
      return { tenantRestored: true, lifecycleRecorded };
    };

    let outcome: DeletionOutcomeLike;
    try {
      outcome = await ctx.deleter.delete({
        tenantId,
        tombstoneId,
        kind: parsed.data.kind,
        executedBy,
        approvedBy,
        attestations: parsed.data.attestations,
        relatedDeletionRequestId: requestId,
      });
    } catch (err) {
      // Only a refusal raised inside the pipeline's own transaction proves the rollback, and only
      // that one closes the request: anything else is unknown, so the request stays `in_progress`
      // for the reconciler rather than being declared refused (the runner's rule, ADR-0321).
      const proven =
        (err as { readonly name?: unknown } | null)?.name === "DeletionPipelineAborted";
      const { requestStatus, retryable } = proven
        ? await settleProvenRefusal(
            refusalPairs(err),
            `rolled back: ${refusalReasons(err).join("; ")}`,
          )
        : { requestStatus: "in_progress", retryable: false };
      const { tenantRestored, lifecycleRecorded } = await restoreAfterRefusal(requestStatus);
      await record(ctx, {
        tenantId,
        principalId: executedBy,
        approvedBy,
        operation: TENANT_DELETE_REFUSED_OPERATION,
        tombstoneId: null,
        chainEntryHash: null,
        rowCount: 0,
        refusals: refusalReasons(err),
        tenantRetired: false,
        at,
      });
      if (!proven) {
        return json(500, {
          error: "deletion_outcome_unknown",
          detail:
            "the deletion failed and whether it committed is unknown; the request stays in_progress " +
            "for reconciliation — do not retry this call",
          requestStatus,
        });
      }
      return json(409, {
        error: "deletion_rolled_back",
        detail: "the deletion was refused and the transaction rolled back; the tenant is unchanged",
        refusals: refusalReasons(err),
        requestStatus,
        retryable,
        tenantRestored,
        lifecycleRecorded,
      });
    }

    if (!outcome.ok) {
      const detail = outcome.refusals.map((r) => `${r.stage}/${r.reason}`).join("; ");
      const { requestStatus, retryable } = await settleProvenRefusal(outcome.refusals, detail);
      const { tenantRestored, lifecycleRecorded } = await restoreAfterRefusal(requestStatus);
      await record(ctx, {
        tenantId,
        principalId: executedBy,
        approvedBy,
        operation: TENANT_DELETE_REFUSED_OPERATION,
        tombstoneId: null,
        chainEntryHash: null,
        rowCount: 0,
        refusals: outcome.refusals.map((r) => `${r.stage}/${r.reason}`),
        tenantRetired: false,
        at,
      });
      return json(409, {
        error: "deletion_refused",
        refusals: outcome.refusals,
        requestStatus,
        retryable,
        tenantRestored,
        lifecycleRecorded,
      });
    }
    const requestStatus = await settle("completed", {
      tombstoneId: outcome.stored.record.id,
      completionSha256: outcome.stored.record.proofSha256,
    });

    // Committed. From here the data is gone and proven gone, so nothing below may report failure in a
    // way that suggests otherwise.
    let retired = false;
    try {
      retired = await ctx.deleter.retire(tenantId);
    } catch (err) {
      // Ordered deliberately after the commit (ADR-0316): the tombstone's anchor references
      // `meta.tenants`, so retiring first makes the deletion unrecordable. Failing here leaves a
      // correct anchored tombstone and a row that still says active — visible and recoverable.
      ctx.onRetireError?.(err, tenantId);
    }

    await record(ctx, {
      tenantId,
      principalId: executedBy,
      approvedBy,
      operation: TENANT_DELETED_OPERATION,
      tombstoneId: outcome.stored.record.id,
      chainEntryHash: outcome.stored.chainEntryHash,
      // Both erasures (ADR-0329). The audit row has one figure and it means "rows this deletion
      // destroyed", so reporting only the schema half understated it by every tenant-scoped row in
      // the platform's own tables. The per-subsystem breakdown is not lost — it is in the
      // tombstone's attestations, which is where a claim about *which* subsystem destroyed what
      // belongs; this number is the total.
      rowCount: outcome.erased.rowCount + outcome.erasedSharedTables.rowCount,
      refusals: [],
      tenantRetired: retired,
      at,
    });

    return json(200, {
      tenantId,
      deleted: true,
      tenantRetired: retired,
      // The request moves with the deletion; `in_progress` here means the deletion committed and the
      // status write did not, which the reconciler resolves from the tombstone (ADR-0322).
      deletionRequest: { id: requestId, status: requestStatus, approvedBy },
      lifecycleEvent: lifecycleReceipt(outcome.lifecycleEvent),
      erased: outcome.erased,
      erasedSharedTables: outcome.erasedSharedTables,
      // The receipt, not a bare "deleted": it is the only thing that can later establish what was
      // destroyed, and a response without it would be ADR-0317's defect in response form.
      tombstone: tombstoneReceipt(outcome.stored),
    });
  };
}

/**
 * The refusals a `DeletionPipelineAborted` carries, as pairs for the retry classifier.
 *
 * One entry not shaped like a refusal makes the whole list one sentinel pair that classifies
 * `final`: dropping it instead would let a single well-formed retryable reason beside it answer
 * `retry` for a refusal nobody could read, and an unclassifiable refusal is `final` by the
 * classifier's own rule. A missing list is the same sentinel, for the same reason.
 */
const UNREADABLE_REFUSAL = Object.freeze({ stage: "unknown", reason: "malformed_refusal" });

function refusalPairs(
  err: unknown,
): readonly { readonly stage: string; readonly reason: string }[] {
  const refusals = (err as { refusals?: unknown } | null)?.refusals;
  if (!Array.isArray(refusals)) return [UNREADABLE_REFUSAL];
  const pairs: { readonly stage: string; readonly reason: string }[] = [];
  for (const r of refusals) {
    const row = r as { stage?: unknown; reason?: unknown } | null;
    if (typeof row?.stage !== "string" || typeof row.reason !== "string")
      return [UNREADABLE_REFUSAL];
    pairs.push({ stage: row.stage, reason: row.reason });
  }
  return pairs;
}

function refusalReasons(err: unknown): readonly string[] {
  const refusals = (err as { refusals?: unknown } | null)?.refusals;
  if (!Array.isArray(refusals)) return [err instanceof Error ? err.name : "unknown_error"];
  return refusals.map((r) => {
    const row = r as { stage?: unknown; reason?: unknown };
    return `${String(row.stage ?? "?")}/${String(row.reason ?? "?")}`;
  });
}

/**
 * Records, and never fails the request over it.
 *
 * Unlike the erasure's recorder (ADR-0316, which 500s because its record is the *only* provenance), a
 * deletion already has a stored, anchored tombstone by the time this runs. An unwritten audit line is
 * then a gap in the operational trail, not in the proof — so it is reported through `onRecordError`
 * rather than turned into a response that implies the deletion did not happen.
 */
async function record(ctx: TenantDeletionRoutesContext, event: TenantDeletionEvent): Promise<void> {
  try {
    await ctx.recordAction(event);
  } catch (err) {
    ctx.onRecordError?.(err, event.operation);
  }
}

function buildListHandler(ctx: TenantDeletionRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.readRoles ?? ctx.deleteRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "reading a tenant's tombstones is not granted to this role",
      });
    }
    const tenantId = input.params["id"] ?? "";
    if (!UUID_RE.test(tenantId)) {
      return json(400, { error: "invalid_request", detail: "tenant id must be a uuid" });
    }
    let read: RowRead<StoredTombstoneLike>;
    try {
      read = await ctx.deleter.tombstonesFor(tenantId);
    } catch {
      // Now reachable only for a failure of the read ITSELF — the connection, the policy, the
      // `app.platform_audit` elevation — because a single unrepresentable row no longer escapes the
      // store's own mapping. The sentence changed with the cause: it used to say "a stored
      // tombstone could not be read", which was true when one bad row threw out of `.map()` and is
      // the wrong diagnosis for what reaches this catch today. "Do not treat this as an absence" is
      // the half that survives and is the half that matters, since the caller is deciding whether
      // this tenant was ever deleted. (`buildStrandedHandler`'s own catch, same correction.)
      return json(503, {
        error: "tombstones_unreadable",
        detail: "the tombstone listing could not be read; do not treat this as an absence",
      });
    }
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    await record(ctx, {
      tenantId,
      principalId: principal.principalId,
      approvedBy: null,
      operation: TENANT_TOMBSTONES_READ_OPERATION,
      tombstoneId: null,
      chainEntryHash: null,
      // The receipts this answer carried, and the refused rows beside it rather than folded into
      // one figure: `rowCount` used to be `tombstones.length` over a list that could not be short,
      // and a sum would make a page of 3 receipts and 1 unreadable row indistinguishable from 4
      // receipts.
      rowCount: read.records.length,
      unreadableCount: read.unreadable.length,
      refusals: [],
      tenantRetired: false,
      at,
    });
    // 200 with both halves and not a 503, which is the change this read is really about. The old
    // 503 withheld the *readable* receipts too and wrote no audit row at all, so the one read whose
    // subject is a stored proof answered a tamper by telling the operator nothing and recording
    // nothing. A named list is not an absence, so the sentence the 503 was defending is satisfied
    // by saying which rows were refused.
    //
    // `unreadable` is always present and `[]` is the claim that every stored tombstone could be
    // represented — never omitted, because an absent field reads as "none" and is indistinguishable
    // from "nobody looked" (ADR-0331).
    return json(200, {
      tenantId,
      data: read.records.map((t) => tombstoneReceipt(t)),
      unreadable: read.unreadable,
    });
  };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
  idempotencyRequired: boolean,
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
    idempotencyRequired,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildTenantDeletionRoutes(
  ctx: TenantDeletionRoutesContext,
): readonly ExtraGatewayRoute[] {
  return [
    {
      /**
       * The one route in this app that **requires** an idempotency key. A retried delete generates a
       * *new* tombstone id, so without a key the duplicate would erase nothing the second time
       * (`alreadyAbsent`) and the assembler would refuse `scope_empty` — a 409 for a request that had
       * already succeeded, which is the worst possible answer to "did my deletion work?". The key
       * makes the retry return the first result.
       */
      route: route(
        "platform.tenants.delete",
        "POST",
        ["v1", "platform", "tenants", { param: "id" }, "delete"],
        true,
      ),
      handler: buildDeleteHandler(ctx),
    },
    {
      route: route(
        "platform.tenants.tombstones",
        "GET",
        ["v1", "platform", "tenants", { param: "id" }, "tombstones"],
        false,
      ),
      handler: buildListHandler(ctx),
    },
  ];
}
