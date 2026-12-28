import type { z } from "zod";
import {
  PayrollRefusal,
  sumMinor,
  type PayrollFilingEntry,
  type PayrollFilingInput,
  type PayrollLiability,
  type PayrollPaymentFile,
} from "../contract.js";

/**
 * An approved run's **internal** social-insurance and pension contribution schedule (ADR-0653): one
 * row per covered employee with the base the contributions were charged on, each contribution, and
 * the employee's and employer's totals, plus a totals row, as CSV.
 *
 * It is a working document for the payroll officer who fills in the authority's own return (GOSI's
 * wage report, GPSSA's contribution statement, the NOSI monthly form) and for the ledger
 * reconciliation; it is **not** any authority's upload format. No authority file layout was verified
 * from this build, so none is imitated, and the file says so on its first line and in its name.
 *
 * Everything it reports was fixed when the pay was calculated: the identity and coverage facts and
 * the contribution base come from the snapshot each payslip stored (`Payslip.filing_facts`,
 * ADR-0643), the figures from the payslip's statutory lines. A payslip with no snapshot, or with one
 * stored before the base was kept, is refused by name (`filing_facts_missing`) rather than reported
 * from the employee's current facts, which is the defect the snapshot exists to close.
 */

export interface ContributionColumn {
  /** The statutory line code the column reports. */
  readonly code: string;
  readonly header: string;
}

export interface ContributionScheduleSpec<F> {
  readonly format: string;
  /** The authority whose contributions the schedule lists, for the title and file name. */
  readonly authority: string;
  readonly jurisdiction: string;
  readonly snapshotSchema: z.ZodType<F>;
  /** Whether an employee is covered by this authority at all; one who is not is counted, not listed. */
  readonly covered: (facts: F) => boolean;
  /** The base the contributions were charged on, `undefined` when the snapshot predates it. */
  readonly base: (facts: F) => number | null | undefined;
  readonly identityHeaders: readonly string[];
  readonly identity: (facts: F) => readonly (string | null)[];
  /** Per-code columns, in order. A contribution line with another code is reported under `other`. */
  readonly columns: readonly ContributionColumn[];
  /** Information lines reported but not totalled (the UAE government's share). */
  readonly informationColumns?: readonly ContributionColumn[];
}

const EMPLOYEE_SIDE: ReadonlySet<PayrollLiability> = new Set([
  "social_insurance_employee",
  "pension_employee",
]);
const EMPLOYER_SIDE: ReadonlySet<PayrollLiability> = new Set([
  "social_insurance_employer",
  "pension_employer",
]);

/** A minor amount as text with two decimal places; every currency this schedule serves has two. */
function amount(minor: number): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError("not a whole number of minor units");
  const abs = Math.abs(minor);
  return `${minor < 0 ? "-" : ""}${Math.floor(abs / 100).toString()}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * One CSV cell. A text cell that a spreadsheet would read as a formula is prefixed with an apostrophe
 * (OWASP's CSV-injection rule, ADR-0447's for the console's own exports); every cell is quoted when it
 * holds a comma, a quote or a line break.
 */
function cell(value: string | null, text: boolean): string {
  let v = value ?? "";
  if (text && /^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function names(list: readonly string[]): string {
  return `${list.slice(0, 20).join(", ")}${list.length > 20 ? ` and ${(list.length - 20).toString()} more` : ""}`;
}

export function buildContributionSchedule<F>(
  spec: ContributionScheduleSpec<F>,
  input: PayrollFilingInput,
): PayrollPaymentFile {
  const unfrozen: string[] = [];
  const noBase: string[] = [];
  const parsed: { entry: PayrollFilingEntry; facts: F }[] = [];
  input.entries.forEach((entry, index) => {
    if (entry.filingFacts === null) {
      unfrozen.push(entry.employee.employeeId);
      return;
    }
    const r = spec.snapshotSchema.safeParse(entry.filingFacts);
    if (!r.success) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `entry ${(index + 1).toString()}: the payslip's filing facts are unreadable at ${r.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}; calculate the run again`,
      );
    }
    parsed.push({ entry, facts: r.data });
  });
  if (unfrozen.length > 0) {
    throw new PayrollRefusal(
      "filing_facts_missing",
      `the ${spec.authority} contribution schedule reads each worker's coverage as it was when the pay was calculated, and the payslips of these employees were calculated before that was kept: ${names(unfrozen)}; calculate the run again (a run already posted is reversed and run again)`,
    );
  }
  for (const { entry, facts } of parsed) {
    if (spec.covered(facts) && spec.base(facts) === undefined)
      noBase.push(entry.employee.employeeId);
  }
  if (noBase.length > 0) {
    throw new PayrollRefusal(
      "filing_facts_missing",
      `the ${spec.authority} contribution schedule reports the base each contribution was charged on, and the payslips of these employees were calculated before it was kept: ${names(noBase)}; calculate the run again (a run already posted is reversed and run again)`,
    );
  }

  const columnCodes = new Set(spec.columns.map((c) => c.code));
  const info = spec.informationColumns ?? [];
  const header = [
    "employee_id",
    "given_name",
    "family_name",
    ...spec.identityHeaders,
    "contribution_base",
    ...spec.columns.map((c) => c.header),
    "other_contributions",
    "employee_total",
    "employer_total",
    "total",
    ...info.map((c) => c.header),
  ];
  const rows: string[] = [];
  const totals = {
    base: 0,
    columns: spec.columns.map(() => 0),
    other: 0,
    employee: 0,
    employer: 0,
    info: info.map(() => 0),
  };
  let notCovered = 0;
  for (const { entry, facts } of parsed) {
    if (!spec.covered(facts)) {
      notCovered += 1;
      continue;
    }
    const contributions = entry.lines.filter(
      (l) =>
        l.statutory &&
        l.liability !== null &&
        (EMPLOYEE_SIDE.has(l.liability) || EMPLOYER_SIDE.has(l.liability)),
    );
    const byCode = (code: string): number =>
      sumMinor(contributions.filter((l) => l.code === code).map((l) => l.amountMinor));
    const columnFigures = spec.columns.map((c) => byCode(c.code));
    const other = sumMinor(
      contributions.filter((l) => !columnCodes.has(l.code)).map((l) => l.amountMinor),
    );
    const employee = sumMinor(
      contributions
        .filter((l) => l.liability !== null && EMPLOYEE_SIDE.has(l.liability))
        .map((l) => l.amountMinor),
    );
    const employer = sumMinor(
      contributions
        .filter((l) => l.liability !== null && EMPLOYER_SIDE.has(l.liability))
        .map((l) => l.amountMinor),
    );
    const infoFigures = info.map((c) =>
      sumMinor(
        entry.lines
          .filter((l) => l.statutory && l.kind === "information" && l.code === c.code)
          .map((l) => l.amountMinor),
      ),
    );
    const base = spec.base(facts) ?? 0;
    totals.base = sumMinor([totals.base, base]);
    columnFigures.forEach((v, i) => (totals.columns[i] = sumMinor([totals.columns[i] ?? 0, v])));
    totals.other = sumMinor([totals.other, other]);
    totals.employee = sumMinor([totals.employee, employee]);
    totals.employer = sumMinor([totals.employer, employer]);
    infoFigures.forEach((v, i) => (totals.info[i] = sumMinor([totals.info[i] ?? 0, v])));
    rows.push(
      [
        cell(entry.employee.employeeId, true),
        cell(entry.givenName, true),
        cell(entry.familyName, true),
        ...spec.identity(facts).map((v) => cell(v, true)),
        amount(base),
        ...columnFigures.map(amount),
        amount(other),
        amount(employee),
        amount(employer),
        amount(sumMinor([employee, employer])),
        ...infoFigures.map(amount),
      ].join(","),
    );
  }
  rows.push(
    [
      "TOTAL",
      "",
      "",
      ...spec.identityHeaders.map(() => ""),
      amount(totals.base),
      ...totals.columns.map(amount),
      amount(totals.other),
      amount(totals.employee),
      amount(totals.employer),
      amount(sumMinor([totals.employee, totals.employer])),
      ...totals.info.map(amount),
    ].join(","),
  );
  const { period } = input;
  const preamble = [
    `# Internal ${spec.authority} contribution schedule for ${spec.jurisdiction} payroll. NOT a ${spec.authority} file or upload format: no authority format is verified in this build.`,
    `# Period ${period.periodStart} to ${period.periodEnd}, paid ${period.payDate}; currency ${input.currency}; prepared ${input.createdAt} from each payslip's calculation snapshot; ${parsed.length - notCovered} employee(s) listed, ${notCovered} not covered by ${spec.authority} and not listed.`,
  ];
  return {
    format: spec.format,
    fileName: `${spec.authority}-internal-contribution-schedule-${period.periodStart.slice(0, 7)}.csv`,
    mediaType: "text/csv; charset=utf-8",
    content: `${[...preamble, header.join(","), ...rows].join("\r\n")}\r\n`,
  };
}
