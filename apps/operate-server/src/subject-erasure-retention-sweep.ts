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
 */

export interface SubjectErasureRetentionSweepStore {
  due(tenantId: string, now: string, limit: number): Promise<SubjectErasureRetentionPage>;
  markDeleted(tenantId: string, id: string, at: string): Promise<boolean>;
  markGone(tenantId: string, id: string, at: string): Promise<boolean>;
  markFailed(tenantId: string, id: string, error: string): Promise<boolean>;
  noteAttempt(tenantId: string, id: string, error: string): Promise<void>;
}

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
  /** Rows per tenant per pass. */
  readonly limit?: number;
}

export const SUBJECT_ERASURE_RETENTION_SWEEP_LIMIT = 100;
/** Hourly by default; `--subject-erasure-retention-sweep-ms` changes it. */
export const DEFAULT_SUBJECT_ERASURE_RETENTION_SWEEP_MS = 60 * 60 * 1000;
export const MIN_SUBJECT_ERASURE_RETENTION_SWEEP_MS = 1000;

export type SubjectErasureRetentionOutcome = "deleted" | "gone" | "failed" | "retried";

export interface SubjectErasureRetentionSweepItem {
  readonly tenantId: string;
  readonly scheduleId: string;
  readonly requestId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly outcome: SubjectErasureRetentionOutcome;
  /** The refusal code or error, for every outcome but `deleted`. */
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
    const page = await deps.store.due(tenantId, deps.now().toISOString(), limit);
    for (const u of page.unreadable) unreadable.push({ tenantId, identity: u.identity });
    if (page.records.length === 0) continue;
    const resolved = await deps.accessFor(tenantId);
    if (resolved.kind === "unavailable") {
      unavailable.push({ tenantId, reason: resolved.reason });
      continue;
    }
    for (const row of page.records) {
      const item = await deleteOne(deps, resolved.access, row);
      items.push(item);
      // A tenant nothing may write now meets the same answer for every row; the rest wait.
      if (item.outcome === "retried" && item.detail?.startsWith("tenant_not_writable") === true)
        break;
    }
  }
  return { items, unreadable, unavailable };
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
    if (result.kind === "written") {
      await deps.store.markDeleted(row.tenantId, row.id, at);
      return { ...base, outcome: "deleted", detail: null };
    }
    if (result.status === 404 && result.error === "not_found") {
      await deps.store.markGone(row.tenantId, row.id, at);
      return { ...base, outcome: "gone", detail: "not_found" };
    }
    const detail =
      result.detail === null ? result.error : `${result.error}: ${result.detail.slice(0, 200)}`;
    if (result.status >= 500) {
      await deps.store.noteAttempt(row.tenantId, row.id, detail);
      return { ...base, outcome: "retried", detail };
    }
    await deps.store.markFailed(row.tenantId, row.id, detail);
    return { ...base, outcome: "failed", detail };
  } catch (err) {
    const detail =
      err instanceof TenantNotWritable
        ? `tenant_not_writable: ${err.status}`
        : err instanceof Error
          ? err.message.slice(0, 200)
          : "the delete threw";
    await deps.store.noteAttempt(row.tenantId, row.id, detail);
    return { ...base, outcome: "retried", detail };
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
  }
}

/**
 * Runs the sweep on an interval, one pass at a time: a pass still running when the next is due is not
 * joined by a second, which would read the same due rows and delete the same records twice (the store
 * marks a row only from `scheduled`, so the second mark would fail, but the second delete would run).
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
