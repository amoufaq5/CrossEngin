import {
  applyRate,
  PayrollRefusal,
  type CalculatedPayLine,
  type PayrollCalculationInput,
} from "../contract.js";
import { type AeFacts, GCC_OTHER_THAN_AE } from "./ae-facts.js";
import type { AeRuleSet } from "./ae-rules.js";
import { addRates, epochDay, insurableEarnings, money, percent } from "./gulf-common.js";

export interface AePensionOutcome {
  readonly lines: readonly CalculatedPayLine[];
  readonly warnings: readonly string[];
  /**
   * The salary the contributions were charged on (ADR-0653): the GPSSA contribution-account salary
   * after its floor and ceiling, or the GCC extension's contribution salary; `0` for a member with no
   * insurable earnings this period, `null` without a scheme.
   */
  readonly contributionBaseMinor: number | null;
}

/**
 * The pension scheme a worker's facts declare must be the one the nationality and emirate put
 * them in; a mismatch is refused rather than computed under the wrong law.
 */
export function checkAeScheme(nationality: string, facts: AeFacts): void {
  const refuse = (why: string): never => {
    throw new PayrollRefusal("facts_invalid", `AE pension scheme: ${why}`);
  };
  if (nationality === "AE") {
    const expected = facts.emirate === "abu_dhabi" ? "adpf" : "gpssa";
    if (facts.pensionScheme !== expected) {
      refuse(
        `a UAE national employed in ${facts.emirate} is covered by ${expected}, not ${facts.pensionScheme}`,
      );
    }
  } else if (GCC_OTHER_THAN_AE.has(nationality)) {
    if (facts.pensionScheme !== "gcc_extension") {
      refuse(
        `a national of ${nationality} is covered by the GCC extension, not ${facts.pensionScheme}`,
      );
    }
    if (facts.gccEmployeeRate === undefined || facts.gccEmployerRate === undefined) {
      refuse("gccEmployeeRate and gccEmployerRate are required under the GCC extension");
    }
  } else if (facts.pensionScheme !== "none") {
    refuse(`a national of ${nationality} has no UAE pension scheme, not ${facts.pensionScheme}`);
  }
  if (
    facts.pensionScheme !== "gcc_extension" &&
    (facts.gccEmployeeRate !== undefined || facts.gccEmployerRate !== undefined)
  ) {
    refuse("gccEmployeeRate and gccEmployerRate apply only under the GCC extension");
  }
  if (facts.pensionScheme === "none") {
    if (facts.pensionRegistrationDate !== null)
      refuse("pensionRegistrationDate must be null without a pension scheme");
    if (facts.contributionAccountSalaryMinor !== undefined) {
      refuse("contributionAccountSalaryMinor applies only to a pension member");
    }
  }
}

/** GPSSA (or GCC-extension) contributions for one monthly period. ADPF is refused by name. */
export function aePensionContributions(
  input: PayrollCalculationInput,
  facts: AeFacts,
  rules: AeRuleSet,
): AePensionOutcome {
  checkAeScheme(input.employee.nationality, facts);
  const warnings: string[] = [];
  const cur = input.currency;
  if (facts.pensionScheme === "none") return { lines: [], warnings, contributionBaseMinor: null };
  if (facts.pensionScheme === "adpf") {
    throw new PayrollRefusal(
      "jurisdiction_not_implemented",
      "Abu Dhabi Pension Fund (ADPF) contributions are not implemented; this worker's pension cannot be computed",
    );
  }
  const registration = facts.pensionRegistrationDate;
  if (registration === null) {
    throw new PayrollRefusal(
      "facts_invalid",
      "pensionRegistrationDate is required for a pension member",
    );
  }
  epochDay(registration, "pensionRegistrationDate");
  if (registration > input.period.periodEnd) {
    throw new PayrollRefusal(
      "facts_invalid",
      "pensionRegistrationDate is after the end of the pay period",
    );
  }

  const fixed = facts.contributionAccountSalaryMinor;
  const entered = fixed ?? insurableEarnings(input);
  if (fixed === undefined) {
    warnings.push(
      "The contribution-account salary was taken from this period's insurable earnings; GPSSA fixes it each January, so supply contributionAccountSalaryMinor to hold it for the year.",
    );
  }
  if (entered === 0) {
    warnings.push("No insurable earnings were entered, so no pension contribution was computed.");
    return { lines: [], warnings, contributionBaseMinor: 0 };
  }

  const lines: CalculatedPayLine[] = [];
  const push = (
    code: string,
    label: string,
    kind: CalculatedPayLine["kind"],
    amountMinor: number,
    basis: string,
    liability: CalculatedPayLine["liability"],
  ): void => {
    lines.push({ code, label, kind, amountMinor, statutory: true, basis, liability });
  };
  const source =
    fixed === undefined
      ? "this period's insurable earnings"
      : "the declared annual contribution-account salary";

  if (facts.pensionScheme === "gcc_extension") {
    const employeeRate = facts.gccEmployeeRate ?? "0";
    const employerRate = facts.gccEmployerRate ?? "0";
    warnings.push(
      `GCC-extension contributions use the employer-supplied home-scheme rates (${percent(employeeRate)} and ${percent(employerRate)}) on ${source}, with no UAE floor or ceiling; check the home scheme's own wage definition and limits.`,
    );
    const base = `Contribution salary ${money(cur, entered)} from ${source}`;
    push(
      "gcc_pension_employee",
      "GCC extension pension (employee)",
      "deduction",
      applyRate(entered, employeeRate),
      `${base} × ${percent(employeeRate)} (home-scheme rate).`,
      "pension_employee",
    );
    push(
      "gcc_pension_employer",
      "GCC extension pension (employer)",
      "employer_contribution",
      applyRate(entered, employerRate),
      `${base} × ${percent(employerRate)} (home-scheme rate).`,
      "pension_employer",
    );
    return { lines, warnings, contributionBaseMinor: entered };
  }

  let salary = entered;
  let bound = "";
  if (salary < rules.contributionSalaryFloorMinor) {
    salary = rules.contributionSalaryFloorMinor;
    bound = ` raised to the floor of ${money(cur, salary)}`;
    warnings.push(
      `The contribution-account salary ${money(cur, entered)} is below GPSSA's floor; contributions are computed on ${money(cur, salary)}.`,
    );
  } else if (salary > rules.contributionSalaryCeilingMinor) {
    salary = rules.contributionSalaryCeilingMinor;
    bound = ` cut at the ceiling of ${money(cur, salary)}`;
  }
  const newLaw = registration >= rules.gpssaNewLawRegisteredFrom;
  const rates = newLaw ? rules.gpssaNewLaw : rules.gpssaLegacy;
  const law = newLaw
    ? "Federal Decree-Law 57 of 2023 (first registered on or after 31 October 2023)"
    : "Federal Law 7 of 1999 (first registered before 31 October 2023)";
  const base = `Contribution-account salary ${money(cur, entered)} from ${source}${bound}`;
  push(
    "gpssa_contribution_salary",
    "GPSSA contribution-account salary",
    "information",
    salary,
    `${base}; ${law}.`,
    null,
  );
  push(
    "gpssa_pension_employee",
    "GPSSA pension (employee)",
    "deduction",
    applyRate(salary, rates.employee),
    `${base} × ${percent(rates.employee)} under ${law}.`,
    "pension_employee",
  );

  const governmentPays =
    rates.governmentShareBelowMinor === null || salary < rates.governmentShareBelowMinor;
  if (governmentPays) {
    push(
      "gpssa_pension_employer",
      "GPSSA pension (employer)",
      "employer_contribution",
      applyRate(salary, rates.employer),
      `${base} × ${percent(rates.employer)} under ${law}; the government pays a further ${percent(rates.government)}.`,
      "pension_employer",
    );
    push(
      "gpssa_pension_government",
      "GPSSA pension (government share, not paid by the employer)",
      "information",
      applyRate(salary, rates.government),
      `${base} × ${percent(rates.government)}, paid by the government.`,
      null,
    );
  } else {
    const rate = addRates(rates.employer, rates.government);
    push(
      "gpssa_pension_employer",
      "GPSSA pension (employer)",
      "employer_contribution",
      applyRate(salary, rate),
      `${base} × ${percent(rate)} under ${law}: at or above ${money(cur, rates.governmentShareBelowMinor ?? 0)} the employer also pays the government's ${percent(rates.government)}.`,
      "pension_employer",
    );
  }
  return { lines, warnings, contributionBaseMinor: salary };
}
