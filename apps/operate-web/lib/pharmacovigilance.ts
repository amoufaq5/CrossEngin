// The pharmacovigilance page's reading of `pack-erp-pharma`'s safety cases (ADR-0544): which cases
// are open, which planned submissions are due, and where each deadline stands. Every read and every
// transition goes through the ordinary entity routes as the signed-in person, so the four-eyes rule
// (a case is approved by someone other than whoever recorded, triaged or last changed it) and the
// late-reason rule are the server's answers, shown through the refusal catalog — not decided here.

import { tr, type MessageKey } from "@/lib/i18n";

export const SAFETY_CASE_SLUG = "safety-cases";
export const SAFETY_SUBMISSION_SLUG = "safety-case-submissions";

/** Where the server serves one submission's ICH E2B(R3) export. */
export function icsrExportPath(submissionId: string): string {
  return `/api/v1/pharma/safety-submissions/${encodeURIComponent(submissionId)}/icsr`;
}

/** Days before a deadline at which it reads as "due soon" — the server's `PV_DUE_SOON_DAYS`. */
export const PV_DUE_SOON_DAYS = 2;

export type DeadlineStanding = "overdue" | "due_soon" | "pending";

/** `YYYY-MM-DD` plus `days`, in calendar days (the regulators count calendar days, weekends included). */
export function addCalendarDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Where a due date stands on a day. The same rule as `deadlineStanding` in
 * `@crossengin/operate-runtime`'s `pharmacovigilance.ts`, which this app does not depend on;
 * `pharmacovigilance.test.ts` pins both to the same cases.
 */
export function deadlineStanding(
  dueOn: string,
  today: string,
  soonDays = PV_DUE_SOON_DAYS,
): DeadlineStanding {
  if (dueOn < today) return "overdue";
  if (dueOn <= addCalendarDays(today, soonDays)) return "due_soon";
  return "pending";
}

const STANDING_KEY = {
  overdue: "pharmacovigilance.standingOverdue",
  due_soon: "pharmacovigilance.standingDueSoon",
  pending: "pharmacovigilance.standingPending",
} as const satisfies Readonly<Record<DeadlineStanding, MessageKey>>;

export function standingLabel(s: DeadlineStanding): string {
  return tr(STANDING_KEY[s]);
}

const SERIOUSNESS_FIELDS = [
  "results_in_death",
  "life_threatening",
  "hospitalisation",
  "disability",
  "congenital_anomaly",
  "other_medically_important",
] as const;

export function isSerious(c: Record<string, unknown>): boolean {
  return SERIOUSNESS_FIELDS.some((f) => c[f] === true);
}

export const OPEN_CASE_STATES: ReadonlySet<string> = new Set(["received", "triaged", "reviewed"]);

/** The states in which a case's submissions still have to happen. */
export const LIVE_SUBMISSION_STATE = "due";

export interface CaseRow {
  readonly id: string;
  readonly caseNumber: string;
  readonly caseKind: string;
  readonly state: string;
  readonly dayZero: string | null;
  readonly serious: boolean;
  /** The earliest due date among the case's planned (still due) submissions, or null when none is planned. */
  readonly nextDueOn: string | null;
  readonly standing: DeadlineStanding | null;
  readonly dueSubmissions: number;
}

function s(r: Record<string, unknown>, k: string): string | null {
  const v = r[k];
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * The open cases with their nearest planned deadline, most urgent first: overdue, then due soon,
 * then by due date, then cases with nothing planned (oldest day zero first). A case with nothing
 * planned carries no standing here — its deadline is the authority's, which the server computes
 * and the deadline job reports; the page says it has none planned rather than guess a date.
 */
export function openCaseRows(
  cases: ReadonlyArray<Record<string, unknown>>,
  submissions: ReadonlyArray<Record<string, unknown>>,
  today: string,
): readonly CaseRow[] {
  const due = new Map<string, string[]>();
  for (const sub of submissions) {
    if (sub["state"] !== LIVE_SUBMISSION_STATE) continue;
    const caseId = s(sub, "case_id");
    const dueOn = s(sub, "due_on")?.slice(0, 10) ?? null;
    if (caseId === null || dueOn === null) continue;
    due.set(caseId, [...(due.get(caseId) ?? []), dueOn]);
  }
  const rows = cases
    .filter((c) => OPEN_CASE_STATES.has(s(c, "state") ?? ""))
    .map((c): CaseRow => {
      const id = s(c, "id") ?? "";
      const dates = [...(due.get(id) ?? [])].sort();
      const nextDueOn = dates[0] ?? null;
      return {
        id,
        caseNumber: s(c, "case_number") ?? id,
        caseKind: s(c, "case_kind") ?? "",
        state: s(c, "state") ?? "",
        dayZero: s(c, "day_zero")?.slice(0, 10) ?? null,
        serious: isSerious(c),
        nextDueOn,
        standing: nextDueOn === null ? null : deadlineStanding(nextDueOn, today),
        dueSubmissions: dates.length,
      };
    });
  const rank = (r: CaseRow): number =>
    r.standing === "overdue" ? 0 : r.standing === "due_soon" ? 1 : r.standing === "pending" ? 2 : 3;
  return rows.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.nextDueOn ?? "").localeCompare(b.nextDueOn ?? "") ||
      (a.dayZero ?? "").localeCompare(b.dayZero ?? "") ||
      a.caseNumber.localeCompare(b.caseNumber),
  );
}

export interface DeadlineCounts {
  readonly overdue: number;
  readonly dueSoon: number;
  readonly unplanned: number;
}

export function deadlineCounts(rows: readonly CaseRow[]): DeadlineCounts {
  return {
    overdue: rows.filter((r) => r.standing === "overdue").length,
    dueSoon: rows.filter((r) => r.standing === "due_soon").length,
    unplanned: rows.filter((r) => r.standing === null && r.state !== "reviewed").length,
  };
}

const KIND_KEY = {
  adverse_event: "pharmacovigilance.kindAdverseEvent",
  adverse_event_with_quality_defect: "pharmacovigilance.kindAdverseEventQuality",
  quality_complaint: "pharmacovigilance.kindQualityComplaint",
  lack_of_efficacy: "pharmacovigilance.kindLackOfEfficacy",
} as const satisfies Readonly<Record<string, MessageKey>>;

export function caseKindLabel(kind: string): string {
  const key = (KIND_KEY as Readonly<Record<string, MessageKey>>)[kind];
  return key === undefined ? kind : tr(key);
}

/** The transitions this page offers on a case, by its state; anything else is done on the record page. */
export function caseActions(
  state: string,
): ReadonlyArray<"triage" | "approve" | "record_submission"> {
  if (state === "received") return ["triage"];
  if (state === "triaged") return ["approve"];
  if (state === "reviewed") return ["record_submission"];
  return [];
}
