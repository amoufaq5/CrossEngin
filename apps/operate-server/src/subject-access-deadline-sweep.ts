import {
  UNANSWERED_SUBJECT_ACCESS_STATUSES,
  assessSubjectAccessDeadline,
  isDeadlineFinding,
  type DeadlineStanding,
  type SubjectAccessRequest,
  type SubjectAccessStatus,
} from "@crossengin/data-lineage";
import type { UnreadableRow } from "@crossengin/kernel-pg";

/**
 * The Article 12(3) sweep for data subjects' access and portability requests (ADR-0595) — ADR-0387's
 * deadline sweep, read for this request.
 *
 * Two reads per tenant, both ordered so a cut page drops what matters least: the requests still
 * waiting (nearest deadline first, so a page that stops early drops the ones furthest from breach),
 * and answers recorded after their deadline (newest first) — a refusal among them, because Article
 * 12(4) puts a refusal under the same clock. Each is assessed with the same standings the Article 17
 * sweep reports (`DEADLINE_STANDINGS`), and only a reported standing is a finding: `approaching`
 * (the one an act can still change), `breached`, `answered_late`, and the two that say a record
 * cannot answer the question (`deadline_unstated`, `answer_time_unstated`).
 *
 * It writes nothing itself. Curing an approaching deadline is a person's act — fulfil, reject or
 * extend — and nothing cures a breach. Since ADR-0600 the scheduler that runs it tells the people
 * holding the subject-access roles of each approaching and breached request, once per standing
 * (`buildSubjectAccessDeadlineDispatch`), beside the log line this report becomes.
 */

export interface SubjectAccessDeadlineSource {
  unanswered(
    tenantId: string,
    statuses: readonly SubjectAccessStatus[],
    limit: number,
  ): Promise<{
    readonly records: readonly SubjectAccessRequest[];
    readonly unreadable: readonly UnreadableRow[];
  }>;
  /** Answers recorded after their deadline that have not yet been reported (ADR-0659). */
  answeredLate(
    tenantId: string,
    limit: number,
  ): Promise<{
    readonly records: readonly SubjectAccessRequest[];
    readonly unreadable: readonly UnreadableRow[];
  }>;
  /**
   * Records that these late answers were reported, so `answeredLate` and the due-work probe stop
   * returning them (ADR-0659). Required: a source that cannot mark would leave its company listed
   * by the probe, and its late answers reported, every hour for ever.
   */
  markLateAnswersReported(
    tenantId: string,
    requestIds: readonly string[],
    at: Date,
  ): Promise<number>;
}

/**
 * The requests a report's findings say were answered late, which the scheduler marks reported once
 * the report has been said (ADR-0659). Only `answered_late`: an unanswered request can still change,
 * and an unreadable row has no id to mark and goes on being reported, which is the honest answer for
 * a row nobody can assess.
 */
export function lateAnswerIds(report: SubjectAccessDeadlineReport): readonly string[] {
  return report.findings.filter((f) => f.standing === "answered_late").map((f) => f.requestId);
}

export interface SubjectAccessDeadlineFinding {
  readonly requestId: string;
  readonly status: SubjectAccessStatus;
  readonly standing: DeadlineStanding;
  readonly deadlineAt: string;
  /** The zone the deadline was counted in, or null for UTC (ADR-0600). */
  readonly deadlineTimeZone: string | null;
  readonly msPastDeadline: number | null;
  readonly extended: boolean;
}

export interface SubjectAccessDeadlineReport {
  readonly tenantId: string;
  /** Requests assessed, across both reads, each counted once. */
  readonly examined: number;
  readonly findings: readonly SubjectAccessDeadlineFinding[];
  /** Rows the contract refused: a request whose deadline cannot be assessed is not an absence. */
  readonly unreadable: readonly UnreadableRow[];
  /** False when either read returned a full page, so there may be more behind it. */
  readonly complete: boolean;
}

/** How many rows each read takes per tenant per pass. */
export const SUBJECT_ACCESS_SWEEP_LIMIT = 200;
/** How often a tenant is swept: hourly, ADR-0387's cadence for the Article 17 sweep. */
export const SUBJECT_ACCESS_SWEEP_EVERY_MS = 60 * 60 * 1000;

export async function sweepSubjectAccessDeadlines(
  tenantId: string,
  source: SubjectAccessDeadlineSource,
  opts: { readonly now: Date; readonly warningDays: number; readonly limit?: number },
): Promise<SubjectAccessDeadlineReport> {
  const limit = opts.limit ?? SUBJECT_ACCESS_SWEEP_LIMIT;
  const waiting = await source.unanswered(tenantId, UNANSWERED_SUBJECT_ACCESS_STATUSES, limit);
  const late = await source.answeredLate(tenantId, limit);
  // Keyed by id: a request answered between the two reads appears in both, and the later read's view
  // wins (ADR-0408's fix for the Article 17 sweep's two reads).
  const byId = new Map<string, SubjectAccessRequest>();
  for (const r of [...waiting.records, ...late.records]) byId.set(r.id, r);
  const findings: SubjectAccessDeadlineFinding[] = [];
  for (const r of byId.values()) {
    const assessed = assessSubjectAccessDeadline(r, {
      now: opts.now,
      warningDays: opts.warningDays,
    });
    if (!isDeadlineFinding(assessed.standing)) continue;
    findings.push({
      requestId: r.id,
      status: r.status,
      standing: assessed.standing,
      deadlineAt: r.deadlineAt,
      deadlineTimeZone: r.deadlineTimeZone,
      msPastDeadline: assessed.msPastDeadline,
      extended: r.deadlineExtendedAt !== null,
    });
  }
  const rowsRead = (page: {
    readonly records: readonly unknown[];
    readonly unreadable: readonly unknown[];
  }): number => page.records.length + page.unreadable.length;
  return {
    tenantId,
    examined: byId.size,
    findings,
    unreadable: [...waiting.unreadable, ...late.unreadable],
    // A refused row is a row (ADR-0387's addendum): it holds a place in the ordering.
    complete: rowsRead(waiting) < limit && rowsRead(late) < limit,
  };
}

function days(ms: number): string {
  return `${Math.floor(Math.abs(ms) / 86_400_000).toString()}d`;
}

/** One line per finding, naming the request and never the subject. */
export function formatSubjectAccessDeadlineFinding(
  tenantId: string,
  f: SubjectAccessDeadlineFinding,
): string {
  const when =
    f.msPastDeadline === null
      ? "the record does not state a readable instant"
      : f.msPastDeadline > 0
        ? `${days(f.msPastDeadline)} past the deadline (${f.deadlineAt})`
        : `${days(f.msPastDeadline)} before the deadline (${f.deadlineAt})`;
  const remedy =
    f.standing === "approaching"
      ? f.extended
        ? "; fulfil or reject it — the deadline was already extended once"
        : "; fulfil, reject, or extend it once with a reason"
      : f.standing === "breached"
        ? "; the deadline has passed, so answer it now — no act undoes the breach"
        : "";
  return (
    `[subject-access] tenant ${tenantId}: request ${f.requestId} (${f.status}) ${f.standing}, ${when}${remedy}` +
    (f.extended ? " [extended]" : "")
  );
}
