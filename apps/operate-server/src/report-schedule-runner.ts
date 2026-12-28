import { randomUUID } from "node:crypto";

import { cronNextAfter, cronPrevOnOrBefore } from "@crossengin/jobs";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";

import {
  buildReportDeliveredDispatch,
  buildReportRunRefusedDispatch,
  type NoticeRecorder,
} from "./automation-notices.js";
import type { ReportBuilderRunner } from "./report-builder-routes.js";
import { nextRevalidationMs } from "./scheduler.js";
import type { SavedReport, SavedReportStorePort } from "./report-builder-store.js";
import {
  REPORT_DELIVERY_MAX_BYTES,
  boundedDetail,
  distinctRecipients,
  nextRunAfter,
  type ReportDeliverySkipReason,
  type ReportRunTrigger,
} from "./report-schedule-model.js";
import type {
  ReportRun,
  ReportSchedule,
  ReportScheduleStorePort,
} from "./report-schedule-store.js";

/**
 * Running a saved report on its schedule (ADR-0582).
 *
 * ## Whose authority a run carries
 *
 * A run is the **owner's**. It is run first as the owner, with the roles the owner's membership holds
 * at the moment it runs — not the ones they held when they set the schedule — and if the owner is
 * suspended, has left the company, may no longer list the entity, or the report no longer plans for
 * them, the run is **refused**: it is recorded, the owner is told, and nothing is sent to anyone. A
 * schedule cannot outlive the authority of the person who made it.
 *
 * ## What each recipient receives
 *
 * Each recipient gets **their own** result, computed in the same run under **their own** current
 * roles — never the owner's rows and columns. The owner's view is the owner's: handing it to a
 * colleague would let a schedule widen what that colleague may read, which sharing a report never
 * does (ADR-0578). So a recipient who may not read a column does not get it, a recipient whose row
 * policies filter the entity gets their filtered rows, and a recipient who may no longer see the report
 * at all is skipped and recorded. The cost is one full run per recipient, which is why a schedule sends
 * to at most `REPORT_SCHEDULE_MAX_RECIPIENTS` people.
 *
 * A delivery is a snapshot as of the run. When its recipient opens it later, the routes check again
 * that they may still see the report and that every column it shows is one they may still read; a
 * narrower access since the run refuses the snapshot rather than showing it.
 */

/** A person's standing in a company at this moment: active with their roles, or why not. */
export type PersonStanding =
  | {
      readonly kind: "active";
      readonly primaryRole: string;
      readonly secondaryRoles: readonly string[];
      /** The person's own language (`meta.users.preferred_locale`), or null. */
      readonly locale: string | null;
    }
  | { readonly kind: "user_not_active" }
  | { readonly kind: "not_member" };

export interface ReportPerson {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
}

export interface ReportPeoplePort {
  standing(tenantId: string, userId: string): Promise<PersonStanding>;
  /** The company's active people, at most `limit`. */
  activeMembers(tenantId: string, limit: number): Promise<readonly ReportPerson[]>;
}

/** The in-process principal a run reads as: a person, with the roles they hold now. */
export function personPrincipal(
  tenantId: string,
  userId: string,
  standing: Extract<PersonStanding, { kind: "active" }>,
  now: Date,
): ResolvedPrincipal {
  return {
    principalId: userId,
    tenantId,
    principalKind: "user",
    // In-process: no credential crossed the wire for this principal, which `anonymous` records.
    authScheme: "anonymous",
    grantedScopes: [
      standing.primaryRole,
      ...standing.secondaryRoles.filter((r) => r !== standing.primaryRole),
    ],
    mfaProofAgeSeconds: null,
    resolvedAt: now.toISOString(),
  };
}

export type ReportRunnerResolution =
  | { readonly kind: "runner"; readonly runner: ReportBuilderRunner }
  | { readonly kind: "unavailable"; readonly reason: string };

export const REPORT_RUN_AUDIT_OPERATIONS = [
  "report.run_started",
  "report.run_finished",
  "report.schedule_changed",
] as const;
export type ReportRunAuditOperation = (typeof REPORT_RUN_AUDIT_OPERATIONS)[number];

export interface ReportRunAuditEvent {
  readonly operation: ReportRunAuditOperation;
  readonly tenantId: string;
  readonly reportId: string;
  readonly runId: string | null;
  /** The person who acted; null for a scheduled run, which the system starts on the owner's behalf. */
  readonly personId: string | null;
  readonly after: Readonly<Record<string, unknown>>;
  readonly at: string;
}

export interface ReportScheduleRunnerDeps {
  readonly reports: SavedReportStorePort;
  readonly schedules: ReportScheduleStorePort;
  readonly people: ReportPeoplePort;
  readonly runnerFor: (tenantId: string) => Promise<ReportRunnerResolution>;
  readonly notices: NoticeRecorder;
  /** Written before a run starts and after it ends; a run whose start cannot be recorded does not start. */
  readonly audit: (event: ReportRunAuditEvent) => Promise<void>;
  readonly retentionDays: number;
  /** The manifest's default language, for a person who set none. */
  readonly defaultLocale: string;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export interface ReportRunOutcome {
  readonly kind: "ran";
  readonly runId: string;
  readonly status: "delivered" | "refused" | "failed";
  readonly code: string | null;
  readonly delivered: number;
  readonly skipped: number;
}

export type ReportRunBeginOutcome =
  | ReportRunOutcome
  | { readonly kind: "already_running" }
  | { readonly kind: "report_gone" }
  | { readonly kind: "audit_unavailable" };

function addDays(at: Date, days: number): string {
  return new Date(at.getTime() + days * 86_400_000).toISOString();
}

/**
 * One run of one report: the owner's run, then each recipient's, each delivery recorded and each
 * recorded result announced. Never throws for a refusal; a throw from the stores is recorded as a
 * failed run (when the run row exists) and rethrown for the caller's log.
 */
export async function runSavedReport(
  deps: ReportScheduleRunnerDeps,
  input: {
    readonly tenantId: string;
    readonly reportId: string;
    readonly trigger: ReportRunTrigger;
    readonly scheduledFor: string;
    readonly requestedBy: string | null;
    /** The schedule's recipients as they were read; a manual run reads the stored schedule. */
    readonly recipients: readonly string[];
  },
): Promise<ReportRunBeginOutcome> {
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? randomUUID;
  const { tenantId, reportId } = input;
  const report = await deps.reports.get(tenantId, reportId);
  if (report === null) return { kind: "report_gone" };
  const runId = newId();
  const begun = await deps.schedules.beginRun(tenantId, {
    id: runId,
    reportId,
    trigger: input.trigger,
    scheduledFor: input.scheduledFor,
    ownerId: report.ownerId,
    requestedBy: input.requestedBy,
  });
  if (begun.kind === "already_running") return { kind: "already_running" };

  const finish = async (
    status: "delivered" | "refused" | "failed",
    code: string | null,
    detail: string | null,
    delivered: number,
    skipped: number,
  ): Promise<ReportRunOutcome> => {
    await deps.schedules.finishRun(tenantId, runId, {
      status,
      refusalCode: code,
      refusalDetail: detail === null ? null : boundedDetail(detail),
      recipientsDelivered: delivered,
      recipientsSkipped: skipped,
    });
    if (status !== "delivered" && code !== null && isUserId(report.ownerId)) {
      await deps.notices.record(
        buildReportRunRefusedDispatch(
          tenantId,
          { reportId, runId, ownerId: report.ownerId, code },
          now().toISOString(),
        ),
      );
    }
    await deps.audit({
      operation: "report.run_finished",
      tenantId,
      reportId,
      runId,
      personId: input.requestedBy,
      after: {
        status,
        code,
        recipientsDelivered: delivered,
        recipientsSkipped: skipped,
        ownerId: report.ownerId,
        trigger: input.trigger,
      },
      at: now().toISOString(),
    });
    return { kind: "ran", runId, status, code, delivered, skipped };
  };

  try {
    await deps.audit({
      operation: "report.run_started",
      tenantId,
      reportId,
      runId,
      personId: input.requestedBy,
      after: { ownerId: report.ownerId, trigger: input.trigger, scheduledFor: input.scheduledFor },
      at: now().toISOString(),
    });
  } catch {
    // A run that leaves no record of starting does not run (ADR-0313's ordering).
    await deps.schedules.finishRun(tenantId, runId, {
      status: "failed",
      refusalCode: "report_run_failed",
      refusalDetail: "the run's start could not be recorded in the audit trail, so it did not run",
      recipientsDelivered: 0,
      recipientsSkipped: 0,
    });
    return { kind: "audit_unavailable" };
  }

  try {
    const resolved = await deps.runnerFor(tenantId);
    if (resolved.kind === "unavailable") {
      return await finish("failed", "report_gateway_unavailable", resolved.reason, 0, 0);
    }
    const runner = resolved.runner;
    const ownerStanding = await deps.people.standing(tenantId, report.ownerId);
    if (ownerStanding.kind !== "active") {
      return await finish(
        "refused",
        ownerStanding.kind === "user_not_active"
          ? "report_owner_not_active"
          : "report_owner_not_member",
        ownerStanding.kind === "user_not_active"
          ? "the owner's account is suspended or retired"
          : "the owner holds no active membership here",
        0,
        0,
      );
    }
    const ownerRun = await runner.runForDelivery(
      personPrincipal(tenantId, report.ownerId, ownerStanding, now()),
      report,
      requestIdFor(runId, 0),
      ownerStanding.locale ?? deps.defaultLocale,
    );
    if (ownerRun.kind === "unavailable")
      return await finish("failed", "report_gateway_unavailable", ownerRun.detail, 0, 0);
    if (ownerRun.kind === "refused")
      return await finish("refused", ownerRun.code, ownerRun.detail, 0, 0);

    let delivered = 0;
    let skipped = 0;
    const deliver = async (
      recipientId: string,
      locale: string,
      result: Extract<Awaited<ReturnType<ReportBuilderRunner["runForDelivery"]>>, { kind: "ran" }>,
    ): Promise<void> => {
      const id = newId();
      const tooLarge = Buffer.byteLength(result.csv, "utf8") > REPORT_DELIVERY_MAX_BYTES;
      await deps.schedules.recordDelivery(tenantId, {
        id,
        runId,
        reportId,
        recipientId,
        status: tooLarge ? "too_large" : "delivered",
        skipReason: null,
        csvBody: tooLarge ? null : result.csv,
        rowsTotal: result.rowsTotal,
        truncated: result.truncated,
        columnsShown: result.shownKeys,
        columnsWithheld: result.withheldKeys,
        locale,
        expiresAt: addDays(now(), deps.retentionDays),
      });
      delivered += 1;
      if (isUserId(recipientId)) {
        await deps.notices.record(
          buildReportDeliveredDispatch(
            tenantId,
            { reportId, deliveryId: id, recipientId, state: tooLarge ? "too_large" : "delivered" },
            now().toISOString(),
          ),
        );
      }
    };
    const skip = async (
      recipientId: string,
      reason: ReportDeliverySkipReason,
      locale: string,
    ): Promise<void> => {
      await deps.schedules.recordDelivery(tenantId, {
        id: newId(),
        runId,
        reportId,
        recipientId,
        status: "skipped",
        skipReason: reason,
        csvBody: null,
        rowsTotal: null,
        truncated: false,
        columnsShown: [],
        columnsWithheld: [],
        locale,
        expiresAt: addDays(now(), deps.retentionDays),
      });
      skipped += 1;
    };

    await deliver(report.ownerId, ownerStanding.locale ?? deps.defaultLocale, ownerRun);
    let n = 0;
    for (const recipientId of distinctRecipients(input.recipients, report.ownerId)) {
      n += 1;
      const standing = await deps.people.standing(tenantId, recipientId);
      if (standing.kind !== "active") {
        await skip(recipientId, "recipient_not_active", deps.defaultLocale);
        continue;
      }
      const locale = standing.locale ?? deps.defaultLocale;
      const principal = personPrincipal(tenantId, recipientId, standing, now());
      if (runner.canView(principal, report) !== true) {
        await skip(recipientId, "recipient_cannot_view", locale);
        continue;
      }
      const result = await runner.runForDelivery(principal, report, requestIdFor(runId, n), locale);
      if (result.kind !== "ran") {
        await skip(
          recipientId,
          result.kind === "refused" && result.code === "report_not_found"
            ? "recipient_cannot_view"
            : "recipient_plan_refused",
          locale,
        );
        continue;
      }
      await deliver(recipientId, locale, result);
    }
    return await finish("delivered", null, null, delivered, skipped);
  } catch (err) {
    await deps.schedules
      .finishRun(tenantId, runId, {
        status: "failed",
        refusalCode: "report_run_failed",
        refusalDetail: boundedDetail(err instanceof Error ? err.message : "the run failed"),
        recipientsDelivered: 0,
        recipientsSkipped: 0,
      })
      .catch(() => undefined);
    throw err;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUserId(id: string): boolean {
  return UUID.test(id);
}

function requestIdFor(runId: string, n: number): string {
  return `req_report_${runId.replace(/-/g, "").slice(0, 16)}_${n.toString()}`;
}

/** Who may receive a report on a schedule now: an active person, other than its owner, who may see it. */
export async function ineligibleRecipients(
  deps: Pick<ReportScheduleRunnerDeps, "people"> & { readonly now?: () => Date },
  runner: ReportBuilderRunner,
  tenantId: string,
  report: SavedReport,
  recipients: readonly string[],
): Promise<readonly string[]> {
  const now = deps.now ?? ((): Date => new Date());
  const out: string[] = [];
  for (const id of distinctRecipients(recipients, report.ownerId)) {
    const standing = await deps.people.standing(tenantId, id);
    if (
      standing.kind !== "active" ||
      runner.canView(personPrincipal(tenantId, id, standing, now()), report) !== true
    )
      out.push(id);
  }
  return out;
}

// ── The scheduler ────────────────────────────────────────────────────────────────────────────────

/** What a declared schedule's run reports to the scheduler's caller (ADR-0620). */
export interface DeclaredScheduleRunLike {
  readonly tenantId: string;
  readonly reportId: string;
  readonly slot: string;
  /** Another replica holds this slot (ADR-0628), so nothing was run here. */
  readonly claimedElsewhere: boolean;
  readonly retaken: boolean;
  readonly notified: number;
  readonly alreadyNotified: number;
  readonly suppressed: number;
  readonly notPeople: number;
  readonly refused: number;
  readonly stored: number;
  readonly webhooksQueued: number;
  readonly channelRefusals: readonly string[];
}

export const REPORT_SCHEDULE_TICK_MS = 60_000;
/** Due schedules started per tenant per tick; the rest start on the next tick. */
export const REPORT_SCHEDULE_BATCH = 20;
/** How often a tenant's expired deliveries are swept, at most. */
export const REPORT_SWEEP_EVERY_MS = 60 * 60 * 1000;

export interface ReportScheduleSchedulerOptions {
  readonly deps: ReportScheduleRunnerDeps;
  readonly tenants: { activeTenantIds(): Promise<readonly string[]> };
  readonly intervalMs?: number;
  readonly onRun?: (event: {
    readonly tenantId: string;
    readonly reportId: string;
    readonly outcome: ReportRunBeginOutcome;
  }) => void;
  readonly onSweep?: (event: { readonly tenantId: string; readonly removed: number }) => void;
  /**
   * The manifest's declared reports, run on their own schedules on the same tick (ADR-0620), or
   * absent when none is run here.
   */
  readonly declared?: {
    runTenant(tenantId: string): Promise<readonly DeclaredScheduleRunLike[]>;
    /** Removes a tenant's expired declared slots and deliveries (ADR-0628), on the saved sweep's cadence. */
    sweep?(tenantId: string, now: string): Promise<number>;
  };
  readonly onDeclaredRun?: (run: DeclaredScheduleRunLike) => void;
  /**
   * The tenants with an enabled saved schedule whose next run has come (ADR-0640), from the due-work
   * probe; `null` when the probe could not answer, which makes every tenant's schedules read. Absent,
   * every tenant's schedules are read on every tick, as before.
   */
  readonly dueSavedTenants?: () => Promise<ReadonlySet<string> | null>;
  /**
   * The tenants with something the hourly retention sweep would delete (ADR-0650) — an expired saved or
   * declared delivery, an expired finished declared slot, or a finished saved run past the retention —
   * from the due-work probe; `null` when the probe could not answer, which sweeps every tenant whose
   * hour has come. Asked only on a tick where some tenant's hour has come. Absent, every tenant is
   * swept hourly, as before.
   */
  readonly dueRetentionTenants?: () => Promise<ReadonlySet<string> | null>;
  /**
   * How long a tenant's declared-schedule answer is trusted with nothing invalidating it (ADR-0640).
   * Absent, the declared runner is asked about every tenant on every tick, as before.
   */
  readonly declaredRevalidateMs?: number;
  /** Required: a scheduler that fails in silence is a report nobody receives and nobody is told about. */
  readonly onError: (
    err: unknown,
    where: { readonly tenantId: string | null; readonly reportId: string | null },
  ) => void;
}

/**
 * Starts each due schedule's run. One tick at a time and one run after another within it, so a slow
 * report cannot stack ticks. Across replicas a due slot is **claimed** before it runs: the claim moves
 * `next_run_at` on in an `UPDATE` that re-asserts the value read, so exactly one replica's claim lands,
 * and the run's own one-running-row index stops a manual run and a scheduled one overlapping.
 *
 * A slot missed while no replica ran — a restart across the due time — runs once when the scheduler
 * next ticks, and the schedule moves to its next future slot: a report is not sent once per missed day.
 */
/**
 * How long after a declared slot's claim was found held elsewhere the declared runner asks again
 * (`DECLARED_SLOT_ABANDONED_AFTER_MS` in `report-declared-store.ts`, restated rather than imported so
 * this module does not depend on the store's SQL module; a test pins the two equal).
 */
export const DECLARED_REASK_AFTER_MS = 60 * 60 * 1000;
/** `DECLARED_SCHEDULE_LOOKBACK_MS` (`report-declared-schedule.ts`), restated for the same reason. */
export const DECLARED_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** What one tenant's declared schedules owe, as of the visit that computed it (ADR-0640). */
interface DeclaredMemo {
  /** The earliest instant something may be owed: a slot's tick, a re-ask, or the next tick (`now`). */
  readonly nextAt: number;
  /**
   * When the schedules are read again with nothing invalidating the memo: a whole window after the
   * read, or the tenant's phase of the window after its first read here, so revalidations spread
   * across the window instead of falling on one tick (ADR-0650, `nextRevalidationMs`).
   */
  readonly revalidateAt: number;
}

/**
 * When a tenant's declared schedules next owe a visit, given what the visit at `now` saw (ADR-0640).
 * A slot this process has seen done (or held elsewhere and re-asked within the hour) waits for the next
 * slot; a live slot with no run seen — released by a gateway that could not answer, or skipped for a
 * reason this function cannot see — makes the answer `now`, i.e. the next tick, as before. Pure.
 */
export function nextDeclaredVisitMs(input: {
  readonly tenantId: string;
  readonly schedules: readonly { readonly reportId: string; readonly cron: string; readonly timezone: string }[];
  readonly runs: readonly DeclaredScheduleRunLike[];
  readonly now: Date;
  /** Per `${tenantId}:${reportId}`: the slot seen done here, or held elsewhere and when. Updated in place. */
  readonly seen: Map<string, { readonly slot: number; readonly elsewhereAt: number | null }>;
}): number {
  const nowMs = input.now.getTime();
  let nextAt = Number.POSITIVE_INFINITY;
  for (const entry of input.schedules) {
    const key = `${input.tenantId}:${entry.reportId}`;
    const next = cronNextAfter(entry.cron, input.now, entry.timezone);
    const nextMs = next === null ? Number.POSITIVE_INFINITY : next.getTime();
    const slot = cronPrevOnOrBefore(entry.cron, input.now, entry.timezone);
    if (slot === null || nowMs - slot.getTime() > DECLARED_LOOKBACK_MS) {
      nextAt = Math.min(nextAt, nextMs);
      continue;
    }
    const slotMs = slot.getTime();
    const run = input.runs.find((r) => r.reportId === entry.reportId && Date.parse(r.slot) === slotMs);
    if (run !== undefined) input.seen.set(key, { slot: slotMs, elsewhereAt: run.claimedElsewhere ? nowMs : null });
    const record = input.seen.get(key);
    if (record === undefined || record.slot !== slotMs) {
      nextAt = Math.min(nextAt, nowMs);
    } else if (record.elsewhereAt === null) {
      nextAt = Math.min(nextAt, nextMs);
    } else {
      nextAt = Math.min(nextAt, nextMs, record.elsewhereAt + DECLARED_REASK_AFTER_MS);
    }
  }
  return nextAt;
}

export class ReportScheduleScheduler {
  private handle: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private readonly lastSweep = new Map<string, number>();
  private readonly declaredMemo = new Map<string, DeclaredMemo>();
  /** Tenants whose declared schedules this process has memoised at least once (ADR-0650). */
  private readonly declaredPhased = new Set<string>();
  private readonly declaredSeen = new Map<
    string,
    { readonly slot: number; readonly elsewhereAt: number | null }
  >();

  /**
   * Forgets what a tenant's (or every tenant's) declared schedules owe (ADR-0640), so the next tick
   * asks again — wired to the same invalidation as the job scheduler's memo (a pack assignment, a design
   * activated here or seen activated elsewhere), because a served manifest that changed may declare
   * different report schedules.
   */
  invalidate(tenantId?: string): void {
    if (tenantId === undefined) this.declaredMemo.clear();
    else this.declaredMemo.delete(tenantId);
  }

  constructor(private readonly opts: ReportScheduleSchedulerOptions) {}

  start(): void {
    if (this.handle !== null) return;
    this.handle = setInterval(
      () => void this.tick(),
      this.opts.intervalMs ?? REPORT_SCHEDULE_TICK_MS,
    );
    (this.handle as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.handle === null) return;
    clearInterval(this.handle);
    this.handle = null;
  }

  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      let tenantIds: readonly string[];
      try {
        tenantIds = await this.opts.tenants.activeTenantIds();
      } catch (err) {
        this.opts.onError(err, { tenantId: null, reportId: null });
        return;
      }
      let savedDue: ReadonlySet<string> | null = null;
      if (this.opts.dueSavedTenants !== undefined) {
        try {
          savedDue = await this.opts.dueSavedTenants();
        } catch (err) {
          this.opts.onError(err, { tenantId: null, reportId: null });
          savedDue = null;
        }
      }
      const retentionDue = await this.retentionDue(tenantIds);
      for (const tenantId of tenantIds) {
        try {
          await this.tickTenant(
            tenantId,
            savedDue === null || savedDue.has(tenantId),
            retentionDue === null || retentionDue.has(tenantId),
          );
        } catch (err) {
          this.opts.onError(err, { tenantId, reportId: null });
        }
      }
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Which tenants the retention sweep may find something for (ADR-0650), or `null` for "any". The probe
   * is asked only when some listed tenant's hour has come, so a tick on which no sweep is due costs
   * nothing; a probe that throws is reported and answers `null`, which is the sweep every tenant got.
   */
  private async retentionDue(tenantIds: readonly string[]): Promise<ReadonlySet<string> | null> {
    if (this.opts.dueRetentionTenants === undefined) return null;
    const nowMs = (this.opts.deps.now ?? ((): Date => new Date()))().getTime();
    const anyDue = tenantIds.some((id) => {
      const last = this.lastSweep.get(id);
      return last === undefined || nowMs - last >= REPORT_SWEEP_EVERY_MS;
    });
    if (!anyDue) return new Set();
    try {
      return await this.opts.dueRetentionTenants();
    } catch (err) {
      this.opts.onError(err, { tenantId: null, reportId: null });
      return null;
    }
  }

  private async tickTenant(
    tenantId: string,
    savedMayBeDue: boolean,
    retentionMayBeDue = true,
  ): Promise<void> {
    const deps = this.opts.deps;
    const now = (deps.now ?? ((): Date => new Date()))();
    const last = this.lastSweep.get(tenantId);
    if (last === undefined || now.getTime() - last >= REPORT_SWEEP_EVERY_MS) {
      this.lastSweep.set(tenantId, now.getTime());
      // ADR-0650: a tenant the probe does not list holds nothing the two deletes would remove, so the
      // hour is counted as swept and they are not issued.
      if (retentionMayBeDue) {
        const removed =
          (await deps.schedules.sweep(tenantId, now.toISOString(), deps.retentionDays)) +
          ((await this.opts.declared?.sweep?.(tenantId, now.toISOString())) ?? 0);
        if (removed > 0) this.opts.onSweep?.({ tenantId, removed });
      }
    }
    // ADR-0640: a tenant the due-work probe does not list has no enabled schedule whose time has come,
    // so the read that would answer "none" is not made.
    if (savedMayBeDue) {
      const due = await deps.schedules.due(tenantId, now.toISOString(), REPORT_SCHEDULE_BATCH);
      for (const schedule of due) {
        try {
          await this.runDue(tenantId, schedule, now);
        } catch (err) {
          this.opts.onError(err, { tenantId, reportId: schedule.reportId });
        }
      }
    }
    if (this.opts.declared !== undefined) {
      try {
        await this.tickDeclared(tenantId, this.opts.declared, now);
      } catch (err) {
        this.declaredMemo.delete(tenantId);
        this.opts.onError(err, { tenantId, reportId: null });
      }
    }
  }

  /**
   * The declared schedules' visit (ADR-0640). Whether a declared report is owed is decided by the cron
   * expressions in the company's served manifest, evaluated here; none of that is in a table, so no
   * probe can answer it. A memo per tenant stands in, as the job scheduler's does (ADR-0632): after a
   * visit, the earliest instant the tenant's declared schedules may owe something, trusted until then
   * or for `declaredRevalidateMs`, whichever ends first, and forgotten by `invalidate` or on any error.
   * Its decisions are the declared runner's own, read back from what it returned, and every case this
   * cannot see answers "the next tick" — so it only ever removes visits that would have found nothing.
   * A visit past the memo is never late by more than the runner tolerates: a slot is run up to a day
   * after its tick.
   */
  private async tickDeclared(
    tenantId: string,
    declared: NonNullable<ReportScheduleSchedulerOptions["declared"]>,
    now: Date,
  ): Promise<void> {
    const revalidateMs = this.opts.declaredRevalidateMs;
    if (revalidateMs === undefined) {
      for (const run of await declared.runTenant(tenantId)) this.opts.onDeclaredRun?.(run);
      return;
    }
    const nowMs = now.getTime();
    const memo = this.declaredMemo.get(tenantId);
    if (memo !== undefined && nowMs < memo.nextAt && nowMs < memo.revalidateAt) return;
    const resolved = await this.opts.deps.runnerFor(tenantId);
    if (resolved.kind === "unavailable") {
      // The tenant's gateway could not be built just now, or has no report builder. Either may change
      // without anything invalidating the memo, so nothing is remembered and the next tick asks again,
      // which is what every tick did before. The declared runner answers nothing for such a tenant.
      this.declaredMemo.delete(tenantId);
      return;
    }
    const schedules = resolved.runner.declaredSchedules().map((e) => ({
      reportId: e.reportId,
      cron: e.schedule.cron,
      timezone: e.schedule.timezone,
    }));
    let runs: readonly DeclaredScheduleRunLike[] = [];
    if (schedules.length > 0) {
      runs = await declared.runTenant(tenantId);
      for (const run of runs) this.opts.onDeclaredRun?.(run);
    }
    const first = !this.declaredPhased.has(tenantId);
    this.declaredPhased.add(tenantId);
    this.declaredMemo.set(tenantId, {
      nextAt: nextDeclaredVisitMs({ tenantId, schedules, runs, now, seen: this.declaredSeen }),
      revalidateAt: nextRevalidationMs(tenantId, nowMs, revalidateMs, first),
    });
  }

  private async runDue(tenantId: string, schedule: ReportSchedule, now: Date): Promise<void> {
    const seen = schedule.nextRunAt;
    if (seen === null) return;
    const next = nextRunAfter(schedule.rule, now);
    const claimed = await this.opts.deps.schedules.claim(
      tenantId,
      schedule.id,
      seen,
      next === null ? null : next.toISOString(),
      now.toISOString(),
    );
    if (!claimed) return;
    const outcome = await runSavedReport(this.opts.deps, {
      tenantId,
      reportId: schedule.reportId,
      trigger: "schedule",
      scheduledFor: seen,
      requestedBy: null,
      recipients: schedule.recipients,
    });
    this.opts.onRun?.({ tenantId, reportId: schedule.reportId, outcome });
  }
}

/** A run as the console lists it. */
export function runView(run: ReportRun): Record<string, unknown> {
  return {
    id: run.id,
    trigger: run.trigger,
    scheduledFor: run.scheduledFor,
    status: run.status,
    code: run.refusalCode,
    detail: run.refusalDetail,
    recipientsDelivered: run.recipientsDelivered,
    recipientsSkipped: run.recipientsSkipped,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

/** The reads a people directory needs, which `PostgresUserStore` answers with no SQL of its own here. */
export interface ReportPeopleSource {
  getByEmail(email: string): Promise<{ readonly id: string } | null>;
  getById(id: string): Promise<{
    readonly id: string;
    readonly email: string;
    readonly displayName: string | null;
    readonly status: string;
  } | null>;
  membershipFor(
    tenantId: string,
    userId: string,
  ): Promise<{
    readonly status: string;
    readonly primaryRole: string;
    readonly secondaryRoles: readonly string[];
  } | null>;
  membershipsForTenant(
    tenantId: string,
    query: { readonly status?: "active"; readonly limit?: number; readonly cursor?: string },
  ): Promise<{
    readonly data: readonly {
      readonly userId: string;
      readonly primaryRole: string;
      readonly secondaryRoles: readonly string[];
    }[];
    readonly nextCursor: string | null;
  }>;
  preferredLocaleOf(id: string): Promise<string | null | undefined>;
}

/**
 * A person's standing, read every time a run needs it: their user's status, their membership here
 * and its roles, and their language. Not cached, so a role taken away is honoured by the next run.
 */
export class ReportPeopleDirectory implements ReportPeoplePort {
  constructor(private readonly source: ReportPeopleSource) {}

  /**
   * The person an address names (ADR-0628), by the address itself: `meta.users.email` is unique and
   * held lower-cased, so one indexed read answers it for a company of any size. Whether they are an
   * active member here is `standing`'s question.
   */
  async userIdByEmail(email: string): Promise<string | null> {
    const user = await this.source.getByEmail(email);
    return user === null || !isUserId(user.id) ? null : user.id;
  }

  async standing(tenantId: string, userId: string): Promise<PersonStanding> {
    if (!isUserId(userId)) return { kind: "not_member" };
    const user = await this.source.getById(userId);
    if (user === null) return { kind: "not_member" };
    if (user.status !== "active") return { kind: "user_not_active" };
    const membership = await this.source.membershipFor(tenantId, userId);
    if (membership === null || membership.status !== "active") return { kind: "not_member" };
    const locale = await this.source.preferredLocaleOf(userId);
    return {
      kind: "active",
      primaryRole: membership.primaryRole,
      secondaryRoles: membership.secondaryRoles,
      locale: typeof locale === "string" ? locale : null,
    };
  }

  async activeMembers(tenantId: string, limit: number): Promise<readonly ReportPerson[]> {
    const out: ReportPerson[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<ReportPeopleSource["membershipsForTenant"]>> =
        await this.source.membershipsForTenant(tenantId, {
          status: "active",
          limit: 200,
          ...(cursor !== null ? { cursor } : {}),
        });
      for (const m of page.data) {
        if (out.length >= limit) return out;
        const user = await this.source.getById(m.userId);
        if (user === null || user.status !== "active") continue;
        out.push({
          userId: m.userId,
          displayName: user.displayName,
          email: user.email,
          primaryRole: m.primaryRole,
          secondaryRoles: m.secondaryRoles,
        });
      }
      cursor = page.nextCursor;
    } while (cursor !== null && out.length < limit);
    return out;
  }
}
