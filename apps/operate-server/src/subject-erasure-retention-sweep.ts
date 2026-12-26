import {
  erasureReviewDueAfter,
  erasureReviewDueAfterMonths,
  isErasureRetentionObligation,
} from "@crossengin/kernel/manifest";
import type { PgConnection } from "@crossengin/kernel-pg";
import {
  runAsSubjectErasure,
  TenantNotWritable,
  type SystemEntityAccess,
  type TenantStandingReader,
} from "@crossengin/operate-runtime";

import type {
  SubjectErasureRetention,
  SubjectErasureRetentionPage,
} from "./subject-erasure-retention-store.js";

/*
 * The end of a retention obligation (ADR-0621).
 *
 * A person's erasure keeps a record it may not delete yet — a medical record for ten years, a financial
 * record for seven — and schedules its deletion for when the obligation ends. This sweep finds the
 * schedule rows whose time has come and deletes each record **through the gateway's own delete
 * handler**, as the deployment's job actor (`--job-actor-role`), with the write audited under the
 * `retention` origin naming the erasure request and the schedule row. So the deletion meets the same
 * grants, document locks, `onDelete` rules and audit row a person's delete would, and a record the
 * deployment cannot delete is reported rather than removed behind its guards.
 *
 * The delete's audit row withholds every value but the id, as the erasure's own writes do
 * (`runAsSubjectErasure`): it is the last copy of a record somebody asked to have erased, and the audit
 * log is retained after an erasure.
 *
 * What each answer becomes:
 * - written → `deleted`;
 * - refused 404 `not_found` → `gone` (the record was deleted by something else first);
 * - refused 5xx, a thrown error, or a tenant that may not be written now → stays `scheduled`, the
 *   attempt counted, tried next pass;
 * - any other refusal (403 grant, 409 lock or `restrict`, 422, an entity this deployment no longer
 *   serves) → `failed`, which a person has to look at, because the next pass would meet it again.
 *
 * Two replicas (ADR-0629). Each pass **claims** the due rows it acts on, in one transaction that skips
 * rows another replica holds, so two replicas sweeping at once delete disjoint records, and each mark
 * requires the claim it was made under. A row this pass claimed and will not act on (the tenant's
 * gateway could not be built, or nothing may write to the tenant now) is released, not left held.
 *
 * Reviews (ADR-0629). A record kept under an obligation with no fixed end (pharmacovigilance records)
 * is never deleted by this sweep: when its review date comes, the pharmacovigilance officers and the
 * company's administrators get one notice, and the row's next review date is written in the notice's
 * own transaction, so a reminder is raised and its date moved, or neither.
 */

export interface SubjectErasureRetentionSweepStore {
  claimDue(
    tenantId: string,
    now: string,
    limit: number,
    claimant: string,
  ): Promise<SubjectErasureRetentionPage>;
  release(tenantId: string, ids: readonly string[], claimant: string): Promise<void>;
  markDeleted(tenantId: string, id: string, claimant: string, at: string): Promise<boolean>;
  markGone(tenantId: string, id: string, claimant: string, at: string): Promise<boolean>;
  markFailed(tenantId: string, id: string, claimant: string, error: string): Promise<boolean>;
  noteAttempt(tenantId: string, id: string, claimant: string, error: string): Promise<boolean>;
  reviewWithin(
    tenantId: string,
    claimant: string,
    reviews: readonly { readonly id: string; readonly nextAt: string }[],
    announce: (tx: PgConnection) => Promise<void>,
  ): Promise<readonly string[]>;
}

/**
 * Prepares the review notices for one tenant (reading what it must, on the pool) and answers the
 * writer that records them inside the transaction that moves their review dates.
 */
export type SubjectErasureReviewAnnouncer = (
  tenantId: string,
  reviews: readonly { readonly scheduleId: string; readonly dueAt: string }[],
) => Promise<(tx: PgConnection) => Promise<void>>;

export type SubjectErasureRetentionAccess = (
  tenantId: string,
) => Promise<
  | { readonly kind: "access"; readonly access: SystemEntityAccess }
  | { readonly kind: "unavailable"; readonly reason: string; readonly retryable: boolean }
>;

export interface SubjectErasureRetentionSweepDeps {
  readonly store: SubjectErasureRetentionSweepStore;
  readonly tenantIds: () => Promise<readonly string[]>;
  readonly accessFor: SubjectErasureRetentionAccess;
  /** The roles the deletion acts under: `--job-actor-role`, read through the manifest's grants. */
  readonly actorRoles: readonly string[];
  readonly standing: TenantStandingReader;
  readonly now: () => Date;
  /** Who claims the rows: this process (`hostname:pid`), so a row's holder is named in it. */
  readonly claimant: string;
  /** Raises the review notices, or null when the deployment has no notification store. */
  readonly announceReviews: SubjectErasureReviewAnnouncer | null;
  /**
   * The company's own review intervals in months, by obligation (ADR-0638); null when the deployment
   * keeps no periods, so every review uses the kernel's interval. A throw postpones that tenant's
   * reviews to the next pass rather than dating them with an interval the company did not choose.
   */
  readonly reviewIntervalsFor: ((tenantId: string) => Promise<ReadonlyMap<string, number>>) | null;
  /** Rows per tenant per pass. */
  readonly limit?: number;
}

export const SUBJECT_ERASURE_RETENTION_SWEEP_LIMIT = 100;
/** Hourly by default; `--subject-erasure-retention-sweep-ms` changes it. */
export const DEFAULT_SUBJECT_ERASURE_RETENTION_SWEEP_MS = 60 * 60 * 1000;
export const MIN_SUBJECT_ERASURE_RETENTION_SWEEP_MS = 1000;

export type SubjectErasureRetentionOutcome =
  | "deleted"
  | "gone"
  | "failed"
  | "retried"
  | "reviewed"
  /** The row was claimed by this pass and then held by another when its mark was written. */
  | "lost_claim";

export interface SubjectErasureRetentionSweepItem {
  readonly tenantId: string;
  readonly scheduleId: string;
  readonly requestId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly outcome: SubjectErasureRetentionOutcome;
  /** The refusal code or error, for every outcome but `deleted`; for `reviewed`, the next review time. */
  readonly detail: string | null;
}

export interface SubjectErasureRetentionSweepReport {
  readonly items: readonly SubjectErasureRetentionSweepItem[];
  /** Schedule rows the reader refused, by tenant; a row that cannot be read cannot be acted on. */
  readonly unreadable: readonly { readonly tenantId: string; readonly identity: string | null }[];
  /** Tenants whose serving gateway could not be built, so nothing was deleted for them this pass. */
  readonly unavailable: readonly { readonly tenantId: string; readonly reason: string }[];
}

export async function sweepSubjectErasureRetentions(
  deps: SubjectErasureRetentionSweepDeps,
): Promise<SubjectErasureRetentionSweepReport> {
  const items: SubjectErasureRetentionSweepItem[] = [];
  const unreadable: { tenantId: string; identity: string | null }[] = [];
  const unavailable: { tenantId: string; reason: string }[] = [];
  const limit = deps.limit ?? SUBJECT_ERASURE_RETENTION_SWEEP_LIMIT;
  for (const tenantId of await deps.tenantIds()) {
    const page = await deps.store.claimDue(
      tenantId,
      deps.now().toISOString(),
      limit,
      deps.claimant,
    );
    for (const u of page.unreadable) unreadable.push({ tenantId, identity: u.identity });
    if (page.records.length === 0) continue;
    const reviews = page.records.filter((r) => r.action === "review");
    const deletions = page.records.filter((r) => r.action === "delete");
    if (reviews.length > 0) items.push(...(await reviewDue(deps, tenantId, reviews)));
    if (deletions.length === 0) continue;
    const resolved = await deps.accessFor(tenantId);
    if (resolved.kind === "unavailable") {
      unavailable.push({ tenantId, reason: resolved.reason });
      await deps.store.release(
        tenantId,
        deletions.map((r) => r.id),
        deps.claimant,
      );
      continue;
    }
    for (let i = 0; i < deletions.length; i += 1) {
      const row = deletions[i] as SubjectErasureRetention;
      const item = await deleteOne(deps, resolved.access, row);
      items.push(item);
      // A tenant nothing may write now meets the same answer for every row; the rest wait, unclaimed.
      if (item.outcome === "retried" && item.detail?.startsWith("tenant_not_writable") === true) {
        await deps.store.release(
          tenantId,
          deletions.slice(i + 1).map((r) => r.id),
          deps.claimant,
        );
        break;
      }
    }
  }
  return { items, unreadable, unavailable };
}

/**
 * The next review time: one interval after the last, or after now when the last is long past. The
 * interval is the company's own (`months`, ADR-0638) when it set one, else the kernel's; only for an
 * obligation the kernel reviews at all.
 */
function nextReviewAt(
  obligation: string,
  dueAt: string,
  now: Date,
  months: number | undefined,
): string | null {
  if (!isErasureRetentionObligation(obligation)) return null;
  if (erasureReviewDueAfter(obligation, dueAt) === null) return null;
  const step = (from: string): string | null =>
    months !== undefined
      ? erasureReviewDueAfterMonths(months, from)
      : erasureReviewDueAfter(obligation, from);
  const after = step(dueAt);
  if (after === null) return null;
  return Date.parse(after) > now.getTime() ? after : step(now.toISOString());
}

async function reviewDue(
  deps: SubjectErasureRetentionSweepDeps,
  tenantId: string,
  rows: readonly SubjectErasureRetention[],
): Promise<SubjectErasureRetentionSweepItem[]> {
  const items: SubjectErasureRetentionSweepItem[] = [];
  const baseOf = (row: SubjectErasureRetention) => ({
    tenantId,
    scheduleId: row.id,
    requestId: row.requestId,
    entity: row.entity,
    recordId: row.recordId,
  });
  const announce = deps.announceReviews;
  if (announce === null) {
    await deps.store.release(
      tenantId,
      rows.map((r) => r.id),
      deps.claimant,
    );
    return rows.map((row) => ({
      ...baseOf(row),
      outcome: "retried" as const,
      detail: "review_not_announced: this deployment has no notification store",
    }));
  }
  let intervals: ReadonlyMap<string, number> = new Map();
  if (deps.reviewIntervalsFor !== null) {
    try {
      intervals = await deps.reviewIntervalsFor(tenantId);
    } catch (err) {
      const detail = `review_interval_unreadable: ${err instanceof Error ? err.message.slice(0, 160) : "the company's review intervals could not be read"}`;
      const out: SubjectErasureRetentionSweepItem[] = [];
      for (const row of rows) {
        const marked = await deps.store.noteAttempt(tenantId, row.id, deps.claimant, detail);
        out.push({ ...baseOf(row), outcome: marked ? "retried" : "lost_claim", detail });
      }
      return out;
    }
  }
  const now = deps.now();
  const planned: { row: SubjectErasureRetention; nextAt: string }[] = [];
  for (const row of rows) {
    const nextAt = nextReviewAt(row.obligation, row.retainUntil, now, intervals.get(row.obligation));
    if (nextAt === null) {
      const detail = `review_interval_unknown: ${row.obligation}`;
      const marked = await deps.store.markFailed(tenantId, row.id, deps.claimant, detail);
      items.push({ ...baseOf(row), outcome: marked ? "failed" : "lost_claim", detail });
    } else {
      planned.push({ row, nextAt });
    }
  }
  if (planned.length === 0) return items;
  try {
    const write = await announce(
      tenantId,
      planned.map((p) => ({ scheduleId: p.row.id, dueAt: p.row.retainUntil })),
    );
    const moved = new Set(
      await deps.store.reviewWithin(
        tenantId,
        deps.claimant,
        planned.map((p) => ({ id: p.row.id, nextAt: p.nextAt })),
        write,
      ),
    );
    for (const p of planned) {
      items.push(
        moved.has(p.row.id)
          ? { ...baseOf(p.row), outcome: "reviewed", detail: p.nextAt }
          : { ...baseOf(p.row), outcome: "lost_claim", detail: null },
      );
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message.slice(0, 200) : "the review notice threw";
    for (const p of planned) {
      await deps.store.noteAttempt(tenantId, p.row.id, deps.claimant, detail);
      items.push({ ...baseOf(p.row), outcome: "retried", detail });
    }
  }
  return items;
}

async function deleteOne(
  deps: SubjectErasureRetentionSweepDeps,
  access: SystemEntityAccess,
  row: SubjectErasureRetention,
): Promise<SubjectErasureRetentionSweepItem> {
  const base = {
    tenantId: row.tenantId,
    scheduleId: row.id,
    requestId: row.requestId,
    entity: row.entity,
    recordId: row.recordId,
  };
  const tenant = access.forTenant(row.tenantId, {
    roles: deps.actorRoles,
    origin: {
      kind: "retention",
      operation: "scheduled_deletion",
      requestId: row.requestId,
      scheduleId: row.id,
    },
    standing: deps.standing,
  });
  try {
    const result = await runAsSubjectErasure(
      () => new Set<string>(),
      () => tenant.delete(row.entity, row.recordId),
    );
    const at = deps.now().toISOString();
    const c = deps.claimant;
    if (result.kind === "written") {
      const marked = await deps.store.markDeleted(row.tenantId, row.id, c, at);
      return { ...base, outcome: marked ? "deleted" : "lost_claim", detail: null };
    }
    if (result.status === 404 && result.error === "not_found") {
      const marked = await deps.store.markGone(row.tenantId, row.id, c, at);
      return { ...base, outcome: marked ? "gone" : "lost_claim", detail: "not_found" };
    }
    const detail =
      result.detail === null ? result.error : `${result.error}: ${result.detail.slice(0, 200)}`;
    if (result.status >= 500) {
      const marked = await deps.store.noteAttempt(row.tenantId, row.id, c, detail);
      return { ...base, outcome: marked ? "retried" : "lost_claim", detail };
    }
    const marked = await deps.store.markFailed(row.tenantId, row.id, c, detail);
    return { ...base, outcome: marked ? "failed" : "lost_claim", detail };
  } catch (err) {
    const detail =
      err instanceof TenantNotWritable
        ? `tenant_not_writable: ${err.status}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "the delete threw";
    const marked = await deps.store.noteAttempt(row.tenantId, row.id, deps.claimant, detail);
    return { ...base, outcome: marked ? "retried" : "lost_claim", detail };
  }
}

/** One line per outcome, naming records by entity and id and never a value. */
export function formatSubjectErasureRetentionItem(item: SubjectErasureRetentionSweepItem): string {
  const what = `${item.entity} ${item.recordId} (erasure ${item.requestId}, schedule ${item.scheduleId})`;
  switch (item.outcome) {
    case "deleted":
      return `[subject-erasure] tenant ${item.tenantId}: retention ended, deleted ${what}`;
    case "gone":
      return `[subject-erasure] tenant ${item.tenantId}: retention ended, ${what} was already gone`;
    case "failed":
      return `[subject-erasure] tenant ${item.tenantId}: retention ended and the delete of ${what} was refused (${item.detail ?? "unstated"}); it stays until a person deals with it`;
    case "retried":
      return `[subject-erasure] tenant ${item.tenantId}: retention ended and the delete of ${what} did not run (${item.detail ?? "unstated"}); tried again next pass`;
    case "reviewed":
      return `[subject-erasure] tenant ${item.tenantId}: ${what} is due for review; the pharmacovigilance officers and administrators were told, next review ${item.detail ?? "unstated"}`;
    case "lost_claim":
      return `[subject-erasure] tenant ${item.tenantId}: ${what} was claimed by another sweep before this one could record its outcome (${item.detail ?? "no detail"}); that sweep's record stands`;
  }
}

/**
 * Runs the sweep on an interval, one pass at a time in this process. Across processes the claim is
 * what keeps two passes off one row (ADR-0629).
 */
export class SubjectErasureRetentionScheduler {
  private handle: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(
    private readonly options: {
      readonly deps: SubjectErasureRetentionSweepDeps;
      readonly intervalMs: number;
      readonly onReport: (report: SubjectErasureRetentionSweepReport) => void;
      readonly onError: (err: unknown) => void;
    },
  ) {}

  start(): void {
    if (this.handle !== null) return;
    void this.runOnce();
    this.handle = setInterval(() => void this.runOnce(), this.options.intervalMs);
    this.handle.unref?.();
  }

  stop(): void {
    if (this.handle === null) return;
    clearInterval(this.handle);
    this.handle = null;
  }

  async runOnce(): Promise<SubjectErasureRetentionSweepReport | null> {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      const report = await sweepSubjectErasureRetentions(this.options.deps);
      this.options.onReport(report);
      return report;
    } catch (err) {
      this.options.onError(err);
      return null;
    } finally {
      this.inFlight = false;
    }
  }
}
