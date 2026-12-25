import { cronPrevOnOrBefore } from "@crossengin/jobs";

import { buildDeclaredReportReadyDispatch, type NoticeRecorder } from "./automation-notices.js";
import type { ReportBuilderRunner } from "./report-builder-routes.js";
import {
  personPrincipal,
  type ReportPeoplePort,
  type ReportRunnerResolution,
} from "./report-schedule-runner.js";

/**
 * Running a manifest's declared reports on the schedule they declare (ADR-0620).
 *
 * A saved report's schedule is its owner's, and a run carries the owner's authority (ADR-0582). A
 * declared report has no owner: it is part of the company's design, and running it as anyone — the job
 * actor, an administrator — would hand its rows to recipients under somebody else's grants. So the rule
 * here is that **each recipient is the owner of their own run**:
 *
 *  - only an `email` delivery names people, and only an address that is an **active person of the
 *    company** is a recipient; an address that is nobody here is skipped and counted, never mailed;
 *  - each recipient's report is run **as them**, with their own roles at the moment it runs, through
 *    the same grant, list and plan checks as its run route — a person the report's grant does not
 *    admit, or who may not list its entity, gets nothing;
 *  - what they get is a **notice** naming the report, the slot and how many rows they may see, and a
 *    link that runs it again as them; the rows are never put in a notice or stored, so a later loss of
 *    access is honoured by the next open;
 *  - an R2 bucket or a webhook would send rows to something that holds no grant, so the declaration is
 *    told it is not served (`channelsNotServed`) and nothing is sent there.
 *
 * A slot is the latest cron occurrence at or before now, in the declared time zone, no older than
 * `DECLARED_SCHEDULE_LOOKBACK_MS` — so a slot missed while no replica ran runs once on the next tick,
 * and a report is not sent once per missed slot. The notice's idempotency key is the recipient, the
 * report and the slot, so a second replica running the same slot, or a restart re-running it, records
 * one notice. What it does not dedupe is the **run**: two replicas each run the report for the slot,
 * which costs reads and writes nothing.
 */

/** How old a slot may be and still run: one day, so a restart across the slot runs it once. */
export const DECLARED_SCHEDULE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** People read from the company to match addresses against, at most. */
export const DECLARED_SCHEDULE_PEOPLE_SCAN = 1_000;

export interface DeclaredScheduleDeps {
  readonly runnerFor: (tenantId: string) => Promise<ReportRunnerResolution>;
  readonly people: ReportPeoplePort;
  readonly notices: NoticeRecorder;
  readonly now?: () => Date;
}

/** One declared schedule's run for one slot. */
export interface DeclaredScheduleRun {
  readonly tenantId: string;
  readonly reportId: string;
  readonly slot: string;
  /** Recipients sent a notice for this slot by this run. */
  readonly notified: number;
  /** Recipients whose notice for this slot was already recorded (another replica, or a restart). */
  readonly alreadyNotified: number;
  /** Recipients whose run was empty under `suppressIfEmpty`. */
  readonly suppressed: number;
  /** Addresses that are no active person of the company. */
  readonly notPeople: number;
  /** People the report did not run for (its grant, their list grant, the plan). */
  readonly refused: number;
}

function requestIdFor(reportId: string, slot: Date, n: number): string {
  const tag = reportId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  return `req_declared_${tag}_${slot.getTime().toString(36)}_${n.toString()}`;
}

/**
 * Runs every due declared schedule of one tenant, once per slot per process. Returns what each run
 * did; never throws for a refusal, and a store failure propagates for the caller's log.
 */
export class DeclaredReportScheduleRunner {
  private readonly lastSlot = new Map<string, number>();

  constructor(private readonly deps: DeclaredScheduleDeps) {}

  async runTenant(tenantId: string): Promise<readonly DeclaredScheduleRun[]> {
    const now = (this.deps.now ?? ((): Date => new Date()))();
    const resolved = await this.deps.runnerFor(tenantId);
    if (resolved.kind === "unavailable") return [];
    const runner = resolved.runner;
    const out: DeclaredScheduleRun[] = [];
    let people: Map<string, string> | null = null;
    for (const entry of runner.declaredSchedules()) {
      const slot = cronPrevOnOrBefore(entry.schedule.cron, now, entry.schedule.timezone);
      if (slot === null || now.getTime() - slot.getTime() > DECLARED_SCHEDULE_LOOKBACK_MS) continue;
      const key = `${tenantId}:${entry.reportId}`;
      if (this.lastSlot.get(key) === slot.getTime()) continue;
      people ??= await this.emailIndex(tenantId);
      const ran = await this.runSlot(runner, tenantId, entry, slot, people, now);
      // A gateway that could not answer leaves the slot for the next tick rather than spending it.
      if (ran === null) continue;
      out.push(ran);
      this.lastSlot.set(key, slot.getTime());
    }
    return out;
  }

  /** Active people by lower-cased email, read once per tick per tenant. */
  private async emailIndex(tenantId: string): Promise<Map<string, string>> {
    const members = await this.deps.people.activeMembers(tenantId, DECLARED_SCHEDULE_PEOPLE_SCAN);
    return new Map(members.map((m) => [m.email.trim().toLowerCase(), m.userId] as const));
  }

  private async runSlot(
    runner: ReportBuilderRunner,
    tenantId: string,
    entry: ReturnType<ReportBuilderRunner["declaredSchedules"]>[number],
    slot: Date,
    people: ReadonlyMap<string, string>,
    now: Date,
  ): Promise<DeclaredScheduleRun | null> {
    let notified = 0;
    let alreadyNotified = 0;
    let suppressed = 0;
    let notPeople = 0;
    let refused = 0;
    let n = 0;
    for (const email of entry.schedule.recipients) {
      const userId = people.get(email);
      if (userId === undefined) {
        notPeople += 1;
        continue;
      }
      n += 1;
      // Read again per run, so a role taken away since the index was built is honoured.
      const standing = await this.deps.people.standing(tenantId, userId);
      if (standing.kind !== "active") {
        notPeople += 1;
        continue;
      }
      const result = await runner.runDeclaredForDelivery(
        personPrincipal(tenantId, userId, standing, now),
        entry.reportId,
        requestIdFor(entry.reportId, slot, n),
      );
      if (result.kind === "unavailable") return null;
      if (result.kind !== "ran") {
        refused += 1;
        continue;
      }
      if (entry.schedule.suppressIfEmpty && result.rowsTotal === 0) {
        suppressed += 1;
        continue;
      }
      const fresh = await this.deps.notices.record(
        buildDeclaredReportReadyDispatch(
          tenantId,
          { reportId: entry.reportId, slot, recipientId: userId, rowsTotal: result.rowsTotal },
          now.toISOString(),
        ),
      );
      if (fresh) notified += 1;
      else alreadyNotified += 1;
    }
    return {
      tenantId,
      reportId: entry.reportId,
      slot: slot.toISOString(),
      notified,
      alreadyNotified,
      suppressed,
      notPeople,
      refused,
    };
  }
}
