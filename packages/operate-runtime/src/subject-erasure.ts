import type { IncomingRequest, ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerOutput, HandlerRegistry } from "@crossengin/api-gateway-runtime";
import { rbacCheck, type Principal } from "@crossengin/auth";
import { sha256 } from "@crossengin/crypto";
import type { SubjectAccessRequest, SubjectAccessStatus } from "@crossengin/data-lineage";
import { resolvedFields } from "@crossengin/kernel/ddl";
import {
  dataSubjectIdentifiers,
  ERASURE_RETENTION_PERIOD_YEARS,
  ERASURE_RETENTION_REVIEW_INTERVAL_YEARS,
  erasureRetentionEndsAfter,
  erasureReviewDueAfter,
  erasureReviewDueAfterMonths,
  isErasureRetentionObligation,
  erasureReplacementFor,
  erasureReplacementValue,
  type DataSubjectIdentifier,
  type Manifest,
} from "@crossengin/kernel/manifest";
import type {
  Entity,
  EntityErasure,
  ErasureRetentionObligation,
  OnDelete,
} from "@crossengin/types/meta-schema";

import {
  associationWriteRouteFromSpec,
  manifestAssociationWriteRoutes,
  type AssociationWriteRouteSpec,
} from "./association.js";
import { authPrincipal } from "./handlers.js";
import { canonicalJson } from "./license.js";
import { routeFromSpec, type RouteSpec } from "./operations.js";
import {
  collectSubjectSections,
  subjectAccessGrantRefusals,
  type ReadBudget,
  type SubjectAccessContext,
  type SubjectAccessRefusal,
  type SubjectAccessSection,
} from "./subject-access.js";
import type { EntityRecord } from "./store.js";

/*
 * One person's GDPR Article 17 erasure inside a tenant (ADR-0615): the plan, and the act.
 *
 * **Which records.** The export's walk (ADR-0488): the records each identifier matches, the records
 * owned by them over cascade relations, and one plain hop of records that reference them. The walk is
 * the same function, so an export and an erasure cannot disagree about which records concern a person.
 * Records in the first two groups are the person's and their entity's `erasure` declaration decides
 * what happens to each; records in the third are about something else and are left alone — the
 * reference survives an anonymised record, and a deleted record's references are decided by the
 * relation's own `onDelete`, which the plan reads in advance so a `restrict` is refused before
 * anything is written rather than half-way through.
 *
 * **Refused, never guessed.** An entity the walk reaches as the person's own that declares nothing
 * stops the erasure by name. So does a section the read ceiling cut short (a partial erasure would
 * claim a completeness it does not have), a field the executor cannot read (the export's rule — it
 * never withholds), and an entity the executor may not delete or update.
 *
 * **As the verifying person, through the gateway's handlers.** Each write is dispatched into the
 * handler registry as the person executing it, so every check their own request would meet applies —
 * the write mask, the document locks, the guards — and every write leaves its audit row, with its
 * values withheld (`runAsSubjectErasure`). There is no bypass: a field the law requires erasing that
 * the executor's grants refuse is a role the controller grants, and a subject-access grant that could
 * write any classified field in the tenant would be a far wider privilege than erasing one person.
 */

/** What the executor dispatches into. Built by `compileOperateServer` from its own registry. */
export interface SubjectErasureEntityOps {
  readonly handlers: HandlerRegistry;
  readonly routeSpecs: readonly RouteSpec[];
  /** `CompiledOperateServer.atomically`; `null` when the store cannot open one transaction. */
  readonly atomically: (<T>(tenantId: string, fn: () => Promise<T>) => Promise<T>) | null;
}

export const SUBJECT_ERASURE_OUTCOMES = ["deleted", "anonymised", "retained"] as const;
export type SubjectErasureOutcome = (typeof SUBJECT_ERASURE_OUTCOMES)[number];

export interface SubjectErasurePlanEntry {
  readonly entity: string;
  readonly recordId: string;
  readonly relation: "subject" | "owned";
  readonly outcome: SubjectErasureOutcome;
  /** For `anonymised`: the fields replaced. */
  readonly fields?: readonly string[];
  /** For `retained`, and an `anonymised` record kept under one: the obligation that keeps it. */
  readonly obligation?: string;
  /** The entity's one-line reason, from its declaration. */
  readonly reason: string;
  /**
   * For `retained` under an obligation with a fixed period (ADR-0621): the years the obligation keeps
   * the record. The erase schedules the record's deletion for that long after the erasure, plus
   * `ERASURE_RETENTION_MARGIN_YEARS`; absent when the obligation states no period, which keeps the
   * record until a person decides.
   *
   * Since ADR-0629 it is the period **in force for the company**: the statutory one, or a longer one
   * the company set for the obligation; `retentionPeriodSource` says which.
   */
  readonly retentionPeriodYears?: number;
  /** Where `retentionPeriodYears` came from (ADR-0629): the obligation's own, or the company's longer one. */
  readonly retentionPeriodSource?: "statutory" | "company";
  /**
   * For `retained` under an obligation with no fixed period (ADR-0629): how often, in years, the record
   * is put in front of a person for review. The erase schedules the first review that long after the
   * erasure; nothing deletes the record on a date.
   */
  readonly reviewEveryYears?: number;
  /**
   * For `retained` under an obligation with no fixed period, when the company set its own review
   * interval (ADR-0638): how often, in months, the record is reviewed. Present instead of
   * `reviewEveryYears`, so the plan's digest changes when the interval does.
   */
  readonly reviewEveryMonths?: number;
}

/**
 * What the erasure does to a record that only references one of the person's records:
 * `unchanged` — nothing; `reference_cleared` — the relation's `set_null` clears it when the referenced
 * record is deleted; `reference_cleared_by_erasure` — the referencing field declares `erasure: "clear"`
 * and the erasure itself sets it to null (ADR-0621), as the executing person, before anything else.
 */
export const SUBJECT_ERASURE_REFERENCE_OUTCOMES = [
  "unchanged",
  "reference_cleared",
  "reference_cleared_by_erasure",
] as const;
export type SubjectErasureReferenceOutcome = (typeof SUBJECT_ERASURE_REFERENCE_OUTCOMES)[number];

export interface SubjectErasurePlanReference {
  readonly entity: string;
  readonly recordId: string;
  /** `<field> -> <target entity>`. */
  readonly via: string;
  readonly afterErasure: SubjectErasureReferenceOutcome;
  /** The person's record this one names (ADR-0621), and what the erasure does to it. */
  readonly target: { readonly entity: string; readonly recordId: string } | null;
  readonly targetOutcome: SubjectErasureOutcome | null;
}

/**
 * A `many_to_many` link from one of the person's records (ADR-0621). `link_removed` when either end is
 * deleted: the erasure unlinks it, as the executing person, before deleting the record, so the link's
 * removal is a write the audit trail records on every store (a document store keeps no foreign key on
 * its link table, so a deleted record would otherwise leave its links behind).
 */
export interface SubjectErasurePlanLink {
  /** `<left>-<right>`. */
  readonly association: string;
  readonly left: string;
  readonly right: string;
  readonly leftId: string;
  readonly rightId: string;
  readonly ownEntity: string;
  readonly ownId: string;
  readonly linkedEntity: string;
  readonly linkedId: string;
  readonly afterErasure: "link_removed" | "unchanged";
}

export interface SubjectErasurePlan {
  readonly identifiers: readonly { readonly entity: string; readonly field: string }[];
  readonly entries: readonly SubjectErasurePlanEntry[];
  readonly referencing: readonly SubjectErasurePlanReference[];
  readonly linked: readonly SubjectErasurePlanLink[];
  readonly counts: {
    readonly deleted: number;
    readonly anonymised: number;
    readonly retained: number;
    readonly referencing: number;
    readonly referencesCleared: number;
    readonly linked: number;
    readonly linksRemoved: number;
    readonly deletionsScheduled: number;
    /** Retained records with no fixed period whose first review the erase schedules (ADR-0629). */
    readonly reviewsScheduled: number;
  };
  /** sha256 over the plan's canonical JSON: what `erase` must be given, so it runs exactly this plan. */
  readonly planSha256: string;
}

/** What the proof writer is handed — the manifest of the act, with no person's value in it. */
export interface SubjectErasureProofInput {
  readonly tenantId: string;
  readonly requestId: string;
  readonly executedAt: string;
  readonly executedBy: string;
  readonly approvedBy: string;
  readonly subject: {
    readonly identifiers: readonly { readonly entity: string; readonly field: string }[];
    readonly identifierDigest: string;
    readonly digestKeyVersion: number;
  };
  readonly entries: readonly {
    readonly entity: string;
    readonly recordId: string;
    readonly relation: "subject" | "owned";
    readonly outcome: SubjectErasureOutcome;
    readonly fields?: readonly string[];
    readonly obligation?: string;
    /** For a `retained` record whose deletion the erasure scheduled (ADR-0621). */
    readonly retainUntil?: string;
  }[];
  readonly referencing: readonly {
    readonly entity: string;
    readonly recordId: string;
    readonly via: string;
    /** Present when the erasure changes the reference (ADR-0621); absent is `unchanged`. */
    readonly afterErasure?: "reference_cleared" | "reference_cleared_by_erasure";
  }[];
  /** The `many_to_many` links the erasure removed (ADR-0621), by id. */
  readonly linksRemoved: readonly {
    readonly association: string;
    readonly leftId: string;
    readonly rightId: string;
  }[];
}

/**
 * A retained record whose deletion an erasure scheduled (ADR-0621), handed to the deployment to store
 * in the erasure's own transaction. `depth` is where the walk found it, so the deletions run deepest
 * first and a cascade never removes a record before its own scheduled deletion is made and recorded.
 */
export interface SubjectErasureScheduledDeletion {
  /**
   * `delete`: delete the record when `retainUntil` passes. `review` (ADR-0629): the obligation has no
   * fixed period, so `retainUntil` is when the record is first put in front of a person for review.
   */
  readonly action: "delete" | "review";
  readonly entity: string;
  readonly recordId: string;
  readonly obligation: string;
  readonly retainUntil: string;
  readonly depth: number;
  /** For `delete`: the period `retainUntil` was counted with (ADR-0638), so a later re-date moves it by the difference. */
  readonly periodYears?: number;
}

/**
 * The deployment's half: the proof and the request's completion, written **inside** the erasure's own
 * transaction so the records, the proof and the request's status commit together or not at all.
 */
export interface SubjectErasureWiring {
  /** The proof's identity, computed the way `finishWithin` will store it — for the act's record. */
  describe(proof: SubjectErasureProofInput): {
    readonly manifestSha256: string;
    readonly tombstoneId: string;
  };
  /**
   * Stores and anchors the proof and moves the request to `complete`. `request: null` when the
   * request was no longer in a state the completion is decided from; the caller then rolls back.
   * Throws to roll back.
   */
  finishWithin(input: {
    readonly proof: SubjectErasureProofInput;
    /** The retained records whose deletion is scheduled; stored with the proof or not at all. */
    readonly scheduled: readonly SubjectErasureScheduledDeletion[];
    readonly from: readonly SubjectAccessStatus[];
    readonly completedAt: string;
    readonly completedBy: string;
  }): Promise<{
    readonly request: SubjectAccessRequest | null;
    readonly chainSequenceNumber: number;
  }>;
  /**
   * The company's scheduled deletions and reviews (ADR-0629), soonest first: what the schedule route
   * lists. Absent, that route answers that this deployment does not run erasures.
   */
  readonly schedule?: SubjectErasureScheduleSource;
  /**
   * The company's own longer retention periods (ADR-0629). Absent, every obligation keeps its statutory
   * period and the periods route is not served.
   */
  readonly retentionPeriods?: SubjectErasureRetentionPeriodSource;
}

/** One row of the schedule, as the schedule route shows it: ids and names, never a value. */
export interface SubjectErasureScheduleEntry {
  readonly id: string;
  readonly requestId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly obligation: string;
  readonly action: "delete" | "review";
  /** When the record is deleted (`delete`) or next reviewed (`review`). */
  readonly retainUntil: string;
  readonly status: SubjectErasureScheduleStatus;
  readonly attempts: number;
  readonly remindersSent: number;
  /** The last refusal or error, for a `failed` row or a retried one. */
  readonly lastError: string | null;
  readonly completedAt: string | null;
  /** For a `closed` row (ADR-0638): who closed it, when, and the reason they gave. */
  readonly closedBy: string | null;
  readonly closedAt: string | null;
  readonly closeReason: string | null;
}

/**
 * A schedule row's states. `closed` (ADR-0638): a person dealt with a failed deletion, or ended a
 * review whose obligation no longer holds; nothing acts on the row again.
 */
export const SUBJECT_ERASURE_SCHEDULE_STATUSES = [
  "scheduled",
  "deleted",
  "gone",
  "failed",
  "closed",
] as const;
export type SubjectErasureScheduleStatus = (typeof SUBJECT_ERASURE_SCHEDULE_STATUSES)[number];

/** The acts a person performs on a schedule row (ADR-0638), each recorded before it is written. */
export const SUBJECT_ERASURE_SCHEDULE_ACTS = ["retried", "closed", "act_not_applied"] as const;
export type SubjectErasureScheduleAct = (typeof SUBJECT_ERASURE_SCHEDULE_ACTS)[number];

/**
 * What a schedule act records before it is written: the row, the record it names and the act —
 * never the reason a close gives, because the audit trail outlives an erasure and a reason may name a
 * person.
 */
export interface SubjectErasureScheduleEvent {
  readonly tenantId: string;
  readonly at: string;
  readonly actorUserId: string;
  readonly scheduleId: string;
  readonly requestId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly action: "delete" | "review";
  /** The status the row was in, and the one the act moves it to (for `act_not_applied`, did not). */
  readonly fromStatus: SubjectErasureScheduleStatus;
  readonly toStatus: SubjectErasureScheduleStatus;
  readonly act: SubjectErasureScheduleAct;
}

/** Why a schedule row could not be moved: it is no longer in the state the act was decided from, or a sweep holds it. */
export type SubjectErasureScheduleWriteOutcome =
  | { readonly kind: "written"; readonly entry: SubjectErasureScheduleEntry }
  | { readonly kind: "changed" }
  | { readonly kind: "claimed" };

export interface SubjectErasureScheduleSource {
  list(
    tenantId: string,
    opts: {
      readonly statuses: readonly SubjectErasureScheduleStatus[] | null;
      readonly limit: number;
    },
  ): Promise<{
    readonly records: readonly SubjectErasureScheduleEntry[];
    readonly unreadable: number;
  }>;
  /** One row, or `null` when the tenant has no such row; throws when the row cannot be read. */
  read(tenantId: string, id: string): Promise<SubjectErasureScheduleEntry | null>;
  /** Puts a `failed` row back in the sweep's queue (ADR-0638). Only from `failed`. */
  retry(tenantId: string, id: string): Promise<SubjectErasureScheduleWriteOutcome>;
  /**
   * Closes a row (ADR-0638) from one of `from`, which the caller decided from the row's action, and
   * never while a sweep holds an unexpired claim on it.
   */
  close(
    tenantId: string,
    id: string,
    from: readonly SubjectErasureScheduleStatus[],
    by: string,
    at: string,
    reason: string,
  ): Promise<SubjectErasureScheduleWriteOutcome>;
  /** Records the act before it is written; a throw refuses it with a 503. */
  record(event: SubjectErasureScheduleEvent): Promise<void>;
}

/**
 * A company's own setting for one obligation (ADR-0629, ADR-0638): a longer period for an obligation
 * with one, or a review interval for an obligation with none. At most one of the two is set.
 */
export interface SubjectErasureRetentionPeriod {
  readonly obligation: ErasureRetentionObligation;
  /** The company's longer period in years, or `null` (the statutory period, or no period at all). */
  readonly years: number | null;
  /** The company's review interval in months, or `null` (the kernel's default, or not reviewed). */
  readonly reviewEveryMonths: number | null;
  readonly setBy: string;
  readonly setAt: string;
}

/** What re-dating the rows already scheduled under an obligation did (ADR-0638). */
export interface SubjectErasureRedateResult {
  /** Rows whose date moved later by the lengthening. */
  readonly redated: number;
  /**
   * Rows that would have moved but a sweep held them at that moment, so they may be deleted on their
   * old date; the response says so rather than claiming they moved.
   */
  readonly skippedClaimed: number;
}

/**
 * What a re-date to a given period would do, counted and not done (ADR-0648): the dry run behind
 * `PUT …/retention-periods/{obligation}` with `dryRun: true`.
 */
export interface SubjectErasureRedatePreview {
  /** Rows a re-date would move later now: waiting or failed, not held by a sweep. */
  readonly wouldMove: number;
  /** Rows that would move but a sweep holds them this moment, so a re-date now would leave them. */
  readonly skippedClaimed: number;
  /**
   * Of the rows counted in `wouldMove`, those carrying no recorded period, counted as scheduled under
   * the statutory one (ADR-0638). A back-fill (`operate-server backfill-erasure-periods`) can record
   * it where the audit trail decides it.
   */
  readonly withoutRecordedPeriod: number;
  /** `wouldMove` by how many years each row would move, shortest move first. */
  readonly byShift: readonly { readonly years: number; readonly rows: number }[];
}

/** What a change to a company's period records before it is written (ADR-0629). */
export interface SubjectErasureRetentionPeriodEvent {
  readonly tenantId: string;
  readonly at: string;
  readonly actorUserId: string;
  readonly obligation: ErasureRetentionObligation;
  readonly statutoryYears: number;
  /** The company's period before the change, or `null` when the statutory period was in force. */
  readonly previousYears: number | null;
  /** The company's period after it, or `null` when the change returns to the statutory period. */
  readonly years: number | null;
  /** `act_not_applied` when the write did not land after the record was made. */
  readonly act: "retention_period_set" | "act_not_applied";
  /** Whether the change asked for the rows already scheduled under the obligation to be re-dated (ADR-0638). */
  readonly redateScheduled: boolean;
}

/** What a change to a company's review interval records before it is written (ADR-0638). */
export interface SubjectErasureReviewIntervalEvent {
  readonly tenantId: string;
  readonly at: string;
  readonly actorUserId: string;
  readonly obligation: ErasureRetentionObligation;
  /** The kernel's interval, in months. */
  readonly defaultMonths: number;
  /** The company's interval before the change, or `null` when the default was in force. */
  readonly previousMonths: number | null;
  /** The company's interval after it, or `null` when the change returns to the default. */
  readonly months: number | null;
  readonly act: "review_interval_set" | "act_not_applied";
}

export interface SubjectErasureRetentionPeriodSource {
  /** The company's own settings; an obligation it has not set is absent. Throws when unreadable. */
  read(tenantId: string): Promise<readonly SubjectErasureRetentionPeriod[]>;
  /**
   * Sets (`years`) or clears (`null`) the company's period for an obligation. With `redate`, the rows
   * already scheduled under it move later by the lengthening, in the same transaction (ADR-0638).
   */
  set(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    years: number | null,
    setBy: string,
    at: string,
    redate: { readonly statutoryYears: number } | null,
  ): Promise<SubjectErasureRedateResult>;
  /** Sets (`months`) or clears (`null`) the company's review interval for an obligation (ADR-0638). */
  setReviewInterval(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    months: number | null,
    setBy: string,
    at: string,
  ): Promise<void>;
  /**
   * Counts what re-dating the obligation's scheduled deletions to `years` would move, writing nothing
   * (ADR-0648). The same rows and the same rule as `set`'s re-date.
   */
  previewRedate(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    years: number,
    statutoryYears: number,
  ): Promise<SubjectErasureRedatePreview>;
  /** Records the change in the audit trail before it is written; a throw refuses it with a 503. */
  record(event: SubjectErasureRetentionPeriodEvent): Promise<void>;
  /** Records a review-interval change before it is written (ADR-0638). */
  recordReviewInterval(event: SubjectErasureReviewIntervalEvent): Promise<void>;
}

/** The periods an erasure plans with: the company's longer ones by obligation. */
export type SubjectErasureCompanyPeriods = ReadonlyMap<string, number>;

/** The review intervals an erasure plans with (ADR-0638): the company's own, in months, by obligation. */
export type SubjectErasureCompanyReviewIntervals = ReadonlyMap<string, number>;

export type SubjectErasurePlanOutcome =
  | {
      readonly kind: "planned";
      readonly plan: SubjectErasurePlan;
      /** Where each record was found in the walk, so the deletes can run deepest first. */
      readonly order: ReadonlyMap<string, number>;
    }
  | { readonly kind: "refused"; readonly output: HandlerOutput };

/** The `onDelete` a reference field is governed by; an undeclared one is `restrict`, as the stores read it. */
function onDeleteFor(manifest: Manifest, entity: string, field: string, target: string): OnDelete {
  for (const rel of manifest.relations ?? []) {
    if (
      rel.kind === "many_to_one" &&
      rel.from === entity &&
      rel.field === field &&
      rel.to === target
    ) {
      return rel.onDelete ?? "restrict";
    }
    if (rel.kind === "one_to_many" && rel.from === target && rel.to === entity)
      return rel.onDelete ?? "restrict";
  }
  return "restrict";
}

/** The fields an entity's references live in: kept in the clear in the erasure's audit rows. */
function referenceFields(manifest: Manifest): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  const traits = manifest.traits ?? [];
  for (const entity of manifest.entities ?? []) {
    const set = new Set<string>();
    for (const f of resolvedFields(entity, traits))
      if (f.type.kind === "reference") set.add(f.name);
    out.set(entity.name, set);
  }
  return out;
}

/**
 * Each entity's fields withheld from the audit trail beside the sensitive-classified ones: its
 * `dataSubject` identifiers and the fields its erasure anonymises (ADR-0615). Read by the handlers.
 */
export function auditPersonalFieldIndex(
  manifest: Manifest,
): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  const add = (entity: string, field: string): void => {
    const set = out.get(entity) ?? new Set<string>();
    set.add(field);
    out.set(entity, set);
  };
  for (const id of dataSubjectIdentifiers(manifest)) add(id.entity, id.field);
  for (const entity of manifest.entities ?? []) {
    for (const f of entity.erasure?.anonymiseFields ?? []) add(entity.name, f);
  }
  return out;
}

function outcomeOf(erasure: EntityErasure): SubjectErasureOutcome {
  return erasure.action === "delete"
    ? "deleted"
    : erasure.action === "anonymise"
      ? "anonymised"
      : "retained";
}

function entryKey(a: { entity: string; recordId: string }): string {
  return `${a.entity}:${a.recordId}`;
}

function sortedByKey<T extends { entity: string; recordId: string }>(xs: readonly T[]): T[] {
  return [...xs].sort((a, b) =>
    entryKey(a) < entryKey(b) ? -1 : entryKey(a) > entryKey(b) ? 1 : 0,
  );
}

/**
 * The plan's digest: requestId, identifiers, entries, references and links, canonical, no values
 * anywhere. `v2` since ADR-0621 added the links, a reference's target and its declared clear, and a
 * retained record's period, so a `v1` digest can never be mistaken for one of these.
 */
export function subjectErasurePlanSha256(
  requestId: string,
  plan: Omit<SubjectErasurePlan, "planSha256" | "counts">,
): string {
  return sha256(
    canonicalJson({
      format: "crossengin.subject-erasure-plan.v2",
      requestId,
      identifiers: [...plan.identifiers].sort((a, b) =>
        `${a.entity}.${a.field}`.localeCompare(`${b.entity}.${b.field}`),
      ),
      entries: sortedByKey(plan.entries),
      referencing: sortedByKey(plan.referencing),
      linked: sortedLinks(plan.linked),
    }),
  );
}

/**
 * The plan for one person: every record the walk reaches, what the erasure does to it, and what it
 * leaves alone. Reads only; writes nothing and records nothing.
 */
export async function planSubjectErasure(
  ctx: SubjectAccessContext,
  principal: ResolvedPrincipal,
  tenantId: string,
  requestId: string,
  identifiers: readonly DataSubjectIdentifier[],
  value: string,
  companyPeriods: SubjectErasureCompanyPeriods = new Map(),
  companyReviewIntervals: SubjectErasureCompanyReviewIntervals = new Map(),
): Promise<SubjectErasurePlanOutcome> {
  const budget: ReadBudget = { remaining: ctx.options.ceiling, rowsRead: 0 };
  const { sections, unreached } = await collectSubjectSections(
    ctx,
    tenantId,
    identifiers,
    value,
    budget,
  );
  const cut = sections.filter((s) => !s.complete).map((s) => s.entity);
  if (cut.length > 0 || unreached.length > 0) {
    return {
      kind: "refused",
      output: {
        kind: "json",
        status: 422,
        body: {
          error: "subject_erasure_incomplete",
          detail:
            "the person's records could not all be read within the read ceiling, and an erasure of part of them would claim to be complete; raise --subject-access-ceiling and plan again",
          incompleteSections: [...new Set(cut)].sort(),
          unreached,
        },
      },
    };
  }
  const auth = authPrincipal(principal, ctx.principalRoles);
  const readRefusals = subjectAccessGrantRefusals(ctx, auth, sections);
  if (readRefusals.length > 0) return { kind: "refused", output: grantRefused(readRefusals) };

  const byName = new Map<string, Entity>((ctx.manifest.entities ?? []).map((e) => [e.name, e]));
  const undeclared = new Set<string>();
  const entries: SubjectErasurePlanEntry[] = [];
  const own: { section: SubjectAccessSection; record: EntityRecord }[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    if (section.relation !== "subject" && section.relation !== "owned") continue;
    for (const record of section.records) {
      const key = `${section.entity}:${String(record.id)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const erasure = byName.get(section.entity)?.erasure;
      if (erasure === undefined) {
        undeclared.add(section.entity);
        continue;
      }
      own.push({ section, record });
      const statutory =
        erasure.action === "retain" && erasure.obligation !== undefined
          ? ERASURE_RETENTION_PERIOD_YEARS[erasure.obligation]
          : null;
      // The company's longer period, when it set one; a shorter one cannot be stored (the route refuses
      // it), and `Math.max` keeps that true even of a row edited by hand.
      const company =
        statutory !== null && erasure.obligation !== undefined
          ? (companyPeriods.get(erasure.obligation) ?? null)
          : null;
      const years = statutory === null ? null : Math.max(statutory, company ?? statutory);
      const reviewEvery =
        erasure.action === "retain" && erasure.obligation !== undefined
          ? ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[erasure.obligation]
          : null;
      // The company's own review interval, when it set one (ADR-0638); only for an obligation the
      // kernel reviews, so a row edited by hand onto an obligation with a period changes nothing.
      const reviewMonths =
        reviewEvery !== null && erasure.obligation !== undefined
          ? (companyReviewIntervals.get(erasure.obligation) ?? null)
          : null;
      entries.push({
        entity: section.entity,
        recordId: String(record.id),
        relation: section.relation,
        outcome: outcomeOf(erasure),
        ...(erasure.action === "anonymise"
          ? { fields: [...(erasure.anonymiseFields ?? [])].sort() }
          : {}),
        ...(erasure.obligation !== undefined ? { obligation: erasure.obligation } : {}),
        reason: erasure.reason,
        ...(years !== null
          ? {
              retentionPeriodYears: years,
              retentionPeriodSource:
                company !== null && company > (statutory ?? 0) ? "company" : "statutory",
            }
          : {}),
        ...(reviewMonths !== null
          ? { reviewEveryMonths: reviewMonths }
          : reviewEvery !== null
            ? { reviewEveryYears: reviewEvery }
            : {}),
      });
    }
  }
  if (undeclared.size > 0) {
    return {
      kind: "refused",
      output: {
        kind: "json",
        status: 422,
        body: {
          error: "subject_erasure_undeclared",
          detail:
            "the person's records include entities whose manifest says nothing about erasure, so the erasure cannot decide what to do with them; declare erasure on each",
          entities: [...undeclared].sort(),
        },
      },
    };
  }

  const outcomeByKey = new Map(entries.map((e) => [entryKey(e), e.outcome] as const));
  // A record the walk reached both as the person's own and as a referrer (an interview referencing the
  // application it is owned through) is decided by its own declaration, not left alone as a referrer.
  const referencing: SubjectErasurePlanReference[] = [];
  const restricted: { entity: string; recordId: string; via: string }[] = [];
  const clears: { entity: string; record: EntityRecord; field: string }[] = [];
  const clearFields = clearReferenceFields(ctx.manifest);
  for (const section of sections) {
    if (section.relation !== "references" || section.via.target === null) continue;
    const target = section.via.target;
    for (const record of section.records) {
      const named = record[section.via.field];
      const via = `${section.via.field} -> ${target}`;
      const recordId = String(record.id);
      if (outcomeByKey.has(`${section.entity}:${recordId}`)) continue;
      const targetKey = typeof named === "string" ? `${target}:${named}` : null;
      const targetOutcome = targetKey === null ? null : (outcomeByKey.get(targetKey) ?? null);
      const targetRef = typeof named === "string" ? { entity: target, recordId: named } : null;
      const declaresClear = clearFields.get(section.entity)?.has(section.via.field) === true;
      const push = (afterErasure: SubjectErasureReferenceOutcome): void => {
        referencing.push({
          entity: section.entity,
          recordId,
          via,
          afterErasure,
          target: targetRef,
          targetOutcome,
        });
      };
      // A declared clear answers for a record the erasure deletes or anonymises; a retained record
      // is still there, kept lawfully, so the reference to it stays.
      if (declaresClear && (targetOutcome === "deleted" || targetOutcome === "anonymised")) {
        clears.push({ entity: section.entity, record, field: section.via.field });
        push("reference_cleared_by_erasure");
        continue;
      }
      if (targetOutcome !== "deleted") {
        push("unchanged");
        continue;
      }
      const rule = onDeleteFor(ctx.manifest, section.entity, section.via.field, target);
      if (rule === "restrict") restricted.push({ entity: section.entity, recordId, via });
      else push("reference_cleared");
    }
  }
  if (restricted.length > 0) {
    return {
      kind: "refused",
      output: {
        kind: "json",
        status: 409,
        body: {
          error: "subject_erasure_delete_restricted",
          detail:
            'records that the person\'s records are referenced by would block their deletion (the relation is restrict); declare anonymise on the referenced entity, declare erasure: "clear" on the referencing field, or deal with these records first',
          references: sortedByKey(restricted),
        },
      },
    };
  }

  const linked = planLinks(sections, outcomeByKey);
  const writeRefusals = writeGrantRefusals(ctx, auth, own, clears, linked, outcomeByKey);
  if (writeRefusals.length > 0) return { kind: "refused", output: grantRefused(writeRefusals) };

  const identifierRefs = identifiers.map((i) => ({ entity: i.entity, field: i.field }));
  const planSha256 = subjectErasurePlanSha256(requestId, {
    identifiers: identifierRefs,
    entries,
    referencing,
    linked,
  });
  return {
    kind: "planned",
    order: discoveryOrderOf(sections),
    plan: {
      identifiers: identifierRefs,
      entries: sortedByKey(entries),
      referencing: sortedByKey(referencing),
      linked: sortedLinks(linked),
      counts: {
        deleted: entries.filter((e) => e.outcome === "deleted").length,
        anonymised: entries.filter((e) => e.outcome === "anonymised").length,
        retained: entries.filter((e) => e.outcome === "retained").length,
        referencing: referencing.length,
        referencesCleared: referencing.filter(
          (r) => r.afterErasure === "reference_cleared_by_erasure",
        ).length,
        linked: linked.length,
        linksRemoved: linked.filter((l) => l.afterErasure === "link_removed").length,
        deletionsScheduled: entries.filter((e) => e.retentionPeriodYears !== undefined).length,
        reviewsScheduled: entries.filter(
          (e) => e.reviewEveryYears !== undefined || e.reviewEveryMonths !== undefined,
        ).length,
      },
      planSha256,
    },
  };
}

/** Each entity's reference fields that declare `erasure: "clear"` (ADR-0621), over its served fields. */
export function clearReferenceFields(manifest: Manifest): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  const traits = manifest.traits ?? [];
  for (const entity of manifest.entities ?? []) {
    for (const f of resolvedFields(entity, traits)) {
      if (f.erasure !== "clear" || f.type.kind !== "reference") continue;
      const set = out.get(entity.name) ?? new Set<string>();
      set.add(f.name);
      out.set(entity.name, set);
    }
  }
  return out;
}

function linkKey(l: { association: string; leftId: string; rightId: string }): string {
  return `${l.association}:${l.leftId}:${l.rightId}`;
}

function sortedLinks<T extends { association: string; leftId: string; rightId: string }>(
  xs: readonly T[],
): T[] {
  return [...xs].sort((a, b) => (linkKey(a) < linkKey(b) ? -1 : linkKey(a) > linkKey(b) ? 1 : 0));
}

/**
 * Every link from one of the person's records, once (ADR-0621). A link between two of the person's own
 * records is found from both ends and listed once, from the end the walk reached first; it is removed
 * when either end is deleted.
 */
function planLinks(
  sections: readonly SubjectAccessSection[],
  outcomeByKey: ReadonlyMap<string, SubjectErasureOutcome>,
): SubjectErasurePlanLink[] {
  const out = new Map<string, SubjectErasurePlanLink>();
  for (const section of sections) {
    if (section.relation !== "linked") continue;
    for (const link of section.links ?? []) {
      const key = linkKey(link);
      if (out.has(key)) continue;
      const ownEntity = link.ownSide === "left" ? link.left : link.right;
      const ownId = link.ownSide === "left" ? link.leftId : link.rightId;
      const linkedEntity = link.ownSide === "left" ? link.right : link.left;
      const linkedId = link.ownSide === "left" ? link.rightId : link.leftId;
      const removed =
        outcomeByKey.get(`${ownEntity}:${ownId}`) === "deleted" ||
        outcomeByKey.get(`${linkedEntity}:${linkedId}`) === "deleted";
      out.set(key, {
        association: link.association,
        left: link.left,
        right: link.right,
        leftId: link.leftId,
        rightId: link.rightId,
        ownEntity,
        ownId,
        linkedEntity,
        linkedId,
        afterErasure: removed ? "link_removed" : "unchanged",
      });
    }
  }
  return [...out.values()];
}

/**
 * The entity a link's removal is dispatched through: the end the erasure deletes, so the unlink is
 * authorised as an update of the record that is going anyway (`update` on the owner, as the link route
 * authorises every link). The person's own end first, which is the one the walk found the link from.
 */
function unlinkOwner(
  link: SubjectErasurePlanLink,
  outcomeOf: (entity: string, id: string) => SubjectErasureOutcome | undefined,
): { readonly entity: string; readonly id: string } {
  if (outcomeOf(link.ownEntity, link.ownId) === "deleted")
    return { entity: link.ownEntity, id: link.ownId };
  return { entity: link.linkedEntity, id: link.linkedId };
}

function grantRefused(refusals: readonly SubjectErasureGrantRefusal[]): HandlerOutput {
  return {
    kind: "json",
    status: 403,
    body: {
      error: "subject_erasure_grant_insufficient",
      detail:
        "the erasure would read or change records your roles cannot; an erasure never withholds and never writes past a grant, so grant the roles these refusals name and plan again",
      refusals,
    },
  };
}

export type SubjectErasureGrantRefusal =
  | SubjectAccessRefusal
  | {
      readonly entity: string;
      readonly reason:
        | "entity_delete_not_granted"
        | "entity_update_not_granted"
        /** A referencing record's field declares `erasure: "clear"` and the executor may not update it. */
        | "reference_clear_not_granted"
        /** A link must be removed and the executor may not update the record it is removed through. */
        | "association_unlink_not_granted";
    };

function writeGrantRefusals(
  ctx: SubjectAccessContext,
  principal: Principal,
  own: readonly { section: SubjectAccessSection; record: EntityRecord }[],
  clears: readonly { entity: string; record: EntityRecord; field: string }[],
  links: readonly SubjectErasurePlanLink[],
  outcomeByKey: ReadonlyMap<string, SubjectErasureOutcome>,
): readonly SubjectErasureGrantRefusal[] {
  const out = new Map<string, SubjectErasureGrantRefusal>();
  const byName = new Map<string, Entity>((ctx.manifest.entities ?? []).map((e) => [e.name, e]));
  const allowed = (
    entity: string,
    operation: "delete" | "update",
    record: EntityRecord | undefined,
  ): boolean =>
    rbacCheck({
      principal,
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity,
      operation,
      ...(record !== undefined ? { record } : {}),
      ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
    }).allowed;
  const refuse = (entity: string, reason: SubjectErasureGrantRefusalReason): void => {
    const key = `${entity}:${reason}`;
    if (!out.has(key)) out.set(key, { entity, reason });
  };
  for (const { section, record } of own) {
    const action = byName.get(section.entity)?.erasure?.action;
    if (action === undefined || action === "retain") continue;
    const operation = action === "delete" ? "delete" : "update";
    if (!allowed(section.entity, operation, record)) {
      refuse(
        section.entity,
        action === "delete" ? "entity_delete_not_granted" : "entity_update_not_granted",
      );
    }
  }
  for (const c of clears) {
    if (!allowed(c.entity, "update", c.record)) refuse(c.entity, "reference_clear_not_granted");
  }
  for (const link of links) {
    if (link.afterErasure !== "link_removed") continue;
    const owner = unlinkOwner(link, (e, id) => outcomeByKey.get(`${e}:${id}`));
    // The link route authorises on the owner entity without a record (`association.ts`), so this asks
    // the same question it will.
    if (!allowed(owner.entity, "update", undefined))
      refuse(owner.entity, "association_unlink_not_granted");
  }
  return [...out.values()].sort((a, b) =>
    a.entity === b.entity ? a.reason.localeCompare(b.reason) : a.entity.localeCompare(b.entity),
  );
}

type SubjectErasureGrantRefusalReason = Exclude<
  SubjectErasureGrantRefusal,
  SubjectAccessRefusal
>["reason"];

/** The token a record's anonymised field is marked with: 12 hex characters, deterministic per record. */
export function subjectErasureToken(
  tenantId: string,
  entity: string,
  recordId: string,
  field: string,
): string {
  return sha256(
    `crossengin.subject-erasure.marker.v1\n${tenantId}\n${entity}\n${recordId}\n${field}`,
  ).slice(0, 12);
}

/** The body an anonymise update sends: each listed field's replacement, from the declaration alone. */
export function anonymiseBody(
  manifest: Manifest,
  tenantId: string,
  entity: string,
  recordId: string,
  fields: readonly string[],
): Readonly<Record<string, unknown>> {
  const declared = (manifest.entities ?? []).find((e) => e.name === entity);
  const byName = new Map(
    declared === undefined
      ? []
      : resolvedFields(declared, manifest.traits ?? []).map((f) => [f.name, f] as const),
  );
  const body: Record<string, unknown> = {};
  for (const name of fields) {
    const field = byName.get(name);
    if (field === undefined) continue;
    const replacement = erasureReplacementFor(field);
    // Validation refuses a declaration that cannot be replaced, so this arm is a manifest stored
    // before the rule; clearing it is the safe direction and the update's own validation decides.
    body[name] =
      typeof replacement === "string"
        ? erasureReplacementValue(
            replacement,
            subjectErasureToken(tenantId, entity, recordId, name),
          )
        : null;
  }
  return body;
}

/** A write inside the erasure refused; the unit rolls back and the caller answers with this output. */
export class SubjectErasureWriteRefused extends Error {
  constructor(
    readonly entity: string,
    readonly recordId: string,
    readonly operation: "update" | "delete" | "unlink",
    readonly output: HandlerOutput,
  ) {
    super(`the ${operation} of ${entity} ${recordId} was refused`);
    this.name = "SubjectErasureWriteRefused";
  }
}

/**
 * Runs the plan's writes as the executing person, anonymising first and deleting the deepest records
 * first, so a cascade never removes a record before its own write is made and recorded. Must be called
 * inside the erasure's unit of work; throws `SubjectErasureWriteRefused` on the first refusal.
 */
export async function applySubjectErasure(
  ops: SubjectErasureEntityOps,
  manifest: Manifest,
  principal: ResolvedPrincipal,
  outer: IncomingRequest,
  tenantId: string,
  plan: SubjectErasurePlan,
  discoveryOrder: ReadonlyMap<string, number>,
): Promise<void> {
  const call = async (
    entity: string,
    operation: "update" | "delete" | "unlink",
    recordId: string,
    operationId: string,
    route: ReturnType<typeof routeFromSpec>,
    method: string,
    params: Readonly<Record<string, string>>,
    body: Readonly<Record<string, unknown>> | null,
  ): Promise<void> => {
    const handler = ops.handlers.resolve(operationId);
    if (handler === null) throw notServed(entity, recordId, operation);
    const path = `/${route.pathSegments.map((s) => (s.kind === "literal" ? s.value : s.kind === "parameter" ? (params[s.name] ?? "") : "*")).join("/")}`;
    const output = await handler({
      request: { ...outer, method: method as IncomingRequest["method"], path, query: {} },
      route,
      principal,
      params: { ...params },
      parsedBody: body === null ? null : { ...body },
    });
    // A delete or an unlink answers 204 with no body; anything at or past 400, of any kind, is a refusal.
    if (output.status >= 400) {
      throw new SubjectErasureWriteRefused(entity, recordId, operation, output);
    }
  };
  const dispatch = async (
    entity: string,
    action: "update" | "delete",
    recordId: string,
    body: Readonly<Record<string, unknown>> | null,
  ): Promise<void> => {
    const spec = ops.routeSpecs.find((s) => s.entity === entity && s.action === action);
    if (spec === undefined) throw notServed(entity, recordId, action);
    await call(
      entity,
      action,
      recordId,
      spec.operationId,
      routeFromSpec(spec),
      spec.method,
      { id: recordId },
      body,
    );
  };
  const outcomeByKey = new Map(plan.entries.map((e) => [entryKey(e), e.outcome] as const));
  // References first: a declared clear is what lets a record referenced over `restrict` be deleted.
  for (const r of plan.referencing) {
    if (r.afterErasure !== "reference_cleared_by_erasure") continue;
    const field = r.via.split(" -> ")[0] ?? "";
    await dispatch(r.entity, "update", r.recordId, { [field]: null });
  }
  for (const e of plan.entries) {
    if (e.outcome !== "anonymised") continue;
    await dispatch(
      e.entity,
      "update",
      e.recordId,
      anonymiseBody(manifest, tenantId, e.entity, e.recordId, e.fields ?? []),
    );
  }
  const writeRoutes = manifestAssociationWriteRoutes(manifest);
  for (const link of plan.linked) {
    if (link.afterErasure !== "link_removed") continue;
    const owner = unlinkOwner(link, (entity, id) => outcomeByKey.get(`${entity}:${id}`));
    const related = owner.entity === link.left ? link.right : link.left;
    const spec: AssociationWriteRouteSpec | undefined = writeRoutes.find(
      (w) =>
        w.action === "unlink" &&
        w.left === link.left &&
        w.right === link.right &&
        w.ownerEntity === owner.entity &&
        w.relatedEntity === related,
    );
    if (spec === undefined) throw notServed(owner.entity, owner.id, "unlink");
    await call(
      owner.entity,
      "unlink",
      owner.id,
      spec.operationId,
      associationWriteRouteFromSpec(spec),
      spec.method,
      {
        id: spec.ownerIsLeft ? link.leftId : link.rightId,
        relatedId: spec.ownerIsLeft ? link.rightId : link.leftId,
      },
      null,
    );
  }
  const deletes = plan.entries
    .filter((e) => e.outcome === "deleted")
    .sort(
      (a, b) => (discoveryOrder.get(entryKey(b)) ?? 0) - (discoveryOrder.get(entryKey(a)) ?? 0),
    );
  for (const e of deletes) await dispatch(e.entity, "delete", e.recordId, null);
}

function notServed(
  entity: string,
  recordId: string,
  operation: "update" | "delete" | "unlink",
): SubjectErasureWriteRefused {
  return new SubjectErasureWriteRefused(entity, recordId, operation, {
    kind: "json",
    status: 503,
    body: {
      error: "subject_erasure_not_served",
      detail: `this deployment serves no ${operation} for ${entity}`,
    },
  });
}

/**
 * The retained records an erasure at `executedAt` schedules (ADR-0621, ADR-0629): each `retained`
 * entry with a period is deleted that many years later plus the margin, at the period the plan carries
 * (the company's, when longer); each one with no period is put up for its first review a review
 * interval later. Deepest first by where the walk found it.
 */
export function scheduledDeletionsOf(
  plan: SubjectErasurePlan,
  executedAt: string,
  discoveryOrder: ReadonlyMap<string, number>,
): readonly SubjectErasureScheduledDeletion[] {
  const out: SubjectErasureScheduledDeletion[] = [];
  for (const e of plan.entries) {
    if (e.outcome !== "retained") continue;
    const obligation = e.obligation;
    if (obligation === undefined || !isErasureRetentionObligation(obligation)) continue;
    const depth = discoveryOrder.get(entryKey(e)) ?? 0;
    if (e.retentionPeriodYears !== undefined) {
      out.push({
        action: "delete",
        entity: e.entity,
        recordId: e.recordId,
        obligation,
        retainUntil: erasureRetentionEndsAfter(e.retentionPeriodYears, executedAt),
        depth,
        periodYears: e.retentionPeriodYears,
      });
      continue;
    }
    const reviewAt =
      e.reviewEveryMonths !== undefined
        ? erasureReviewDueAfterMonths(e.reviewEveryMonths, executedAt)
        : e.reviewEveryYears !== undefined
          ? erasureReviewDueAfter(obligation, executedAt)
          : null;
    if (reviewAt !== null) {
      out.push({
        action: "review",
        entity: e.entity,
        recordId: e.recordId,
        obligation,
        retainUntil: reviewAt,
        depth,
      });
    }
  }
  return out;
}

/** Where each record was found, in walk order: deeper owned records come later. */
export function discoveryOrderOf(
  sections: readonly SubjectAccessSection[],
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  for (const s of sections) for (const r of s.records) out.set(`${s.entity}:${String(r.id)}`, n++);
  return out;
}

/** The fields kept in the clear in an erasure's audit rows, for `runAsSubjectErasure`. */
export function erasureAuditKeep(manifest: Manifest): (entity: string) => ReadonlySet<string> {
  const refs = referenceFields(manifest);
  const empty: ReadonlySet<string> = new Set();
  return (entity) => refs.get(entity) ?? empty;
}
