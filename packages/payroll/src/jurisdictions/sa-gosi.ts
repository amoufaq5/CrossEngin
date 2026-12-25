import {
  applyRate,
  PayrollRefusal,
  type CalculatedPayLine,
  type PayrollCalculationInput,
} from "../contract.js";
import { epochDay, insurableEarnings, money, percent } from "./gulf-common.js";
import type { SaFacts } from "./sa-facts.js";
import { saAnnuityRates, type SaRuleSet } from "./sa-rules.js";

/** GCC states whose nationals GOSI covers under the GCC extension, at their home scheme's rates. */
const GCC_OTHER_THAN_SA = new Set(["AE", "BH", "KW", "OM", "QA"]);

export interface SaGosiOutcome {
  readonly lines: readonly CalculatedPayLine[];
  readonly warnings: readonly string[];
}

/**
 * GOSI contributions for one monthly period.
 *
 * The contributory wage is the sum of entered `insurable` earnings (basic wage plus housing
 * allowance, by GOSI's definition) less any `insurable` deduction, raised to the floor and cut at
 * the ceiling. A Saudi pays
 * annuities and SANED and the employer pays annuities, SANED and occupational hazards; for
 * anybody else the employer pays occupational hazards alone.
 */
export function saGosiContributions(
  input: PayrollCalculationInput,
  facts: SaFacts,
  rules: SaRuleSet,
): SaGosiOutcome {
  const warnings: string[] = [];
  const saudi = input.employee.nationality === "SA";
  const cur = input.currency;

  for (const l of input.lines) {
    if (
      l.kind === "earning" &&
      l.code.startsWith("housing") &&
      l.insurable !== facts.housingAllowanceInContributoryWage
    ) {
      throw new PayrollRefusal(
        "facts_invalid",
        `pay line ${l.code} is ${l.insurable ? "" : "not "}insurable but housingAllowanceInContributoryWage is ${String(facts.housingAllowanceInContributoryWage)}`,
      );
    }
  }
  if (
    facts.housingAllowanceInContributoryWage &&
    !input.lines.some((l) => l.kind === "earning" && l.code.startsWith("housing"))
  ) {
    warnings.push(
      "No housing allowance line was entered although housing is declared part of the contributory wage; if housing is provided in kind, GOSI may expect a notional amount, which this module does not add.",
    );
  }

  if (saudi !== facts.iqamaOrNationalId.startsWith("1")) {
    throw new PayrollRefusal(
      "facts_invalid",
      `a ${saudi ? "Saudi" : "non-Saudi"} worker's ID must start with ${saudi ? "1 (national ID)" : "2 (iqama)"}`,
    );
  }
  const registration: string | null = facts.gosiRegistrationDate;
  if (saudi) {
    if (registration === null) {
      throw new PayrollRefusal(
        "facts_invalid",
        "gosiRegistrationDate is required for a Saudi worker: it decides the annuity rate",
      );
    }
    epochDay(registration, "gosiRegistrationDate");
    if (registration > input.period.periodEnd) {
      throw new PayrollRefusal(
        "facts_invalid",
        "gosiRegistrationDate is after the end of the pay period",
      );
    }
  } else if (registration !== null) {
    epochDay(registration, "gosiRegistrationDate");
  }
  if (GCC_OTHER_THAN_SA.has(input.employee.nationality)) {
    warnings.push(
      `A national of ${input.employee.nationality} is covered by GOSI under the GCC insurance-protection extension at the home scheme's rates; this module computes occupational hazards only and the extension contributions must be added separately.`,
    );
  }

  const entered = insurableEarnings(input);
  if (entered === 0) {
    warnings.push("No insurable earnings were entered, so no GOSI contribution was computed.");
    return { lines: [], warnings };
  }
  const floor = saudi ? rules.saudiWageFloorMinor : rules.hazardsOnlyWageFloorMinor;
  let wage = entered;
  let bound = "";
  if (wage < floor) {
    wage = floor;
    bound = ` raised to the floor of ${money(cur, floor)}`;
    warnings.push(
      `The insurable wage ${money(cur, entered)} is below GOSI's floor; contributions are computed on ${money(cur, floor)}.`,
    );
  } else if (wage > rules.wageCeilingMinor) {
    wage = rules.wageCeilingMinor;
    bound = ` cut at the ceiling of ${money(cur, rules.wageCeilingMinor)}`;
  }
  const base = `Contributory wage ${money(cur, entered)}${bound}`;

  const lines: CalculatedPayLine[] = [
    {
      code: "gosi_contributory_wage",
      label: "GOSI contributory wage",
      kind: "information",
      amountMinor: wage,
      statutory: true,
      basis: `${base}.`,
      liability: null,
    },
  ];
  const line = (
    code: string,
    label: string,
    kind: "deduction" | "employer_contribution",
    rate: string,
    liability: CalculatedPayLine["liability"],
    note = "",
  ): void => {
    lines.push({
      code,
      label,
      kind,
      amountMinor: applyRate(wage, rate),
      statutory: true,
      basis: `${base} × ${percent(rate)}${note}.`,
      liability,
    });
  };

  if (saudi && registration !== null) {
    const annuity = saAnnuityRates(rules, registration, input.period.periodEnd);
    const scheme =
      annuity.scheme === "legacy"
        ? " (first registered before 3 July 2024)"
        : " (first registered on or after 3 July 2024, Social Insurance Law step)";
    line(
      "gosi_annuities_employee",
      "GOSI annuities (employee)",
      "deduction",
      annuity.employee,
      "pension_employee",
      scheme,
    );
    line(
      "gosi_saned_employee",
      "SANED unemployment insurance (employee)",
      "deduction",
      rules.sanedEmployee,
      "social_insurance_employee",
    );
    line(
      "gosi_annuities_employer",
      "GOSI annuities (employer)",
      "employer_contribution",
      annuity.employer,
      "pension_employer",
      scheme,
    );
    line(
      "gosi_saned_employer",
      "SANED unemployment insurance (employer)",
      "employer_contribution",
      rules.sanedEmployer,
      "social_insurance_employer",
    );
  }
  line(
    "gosi_occupational_hazards_employer",
    "GOSI occupational hazards (employer)",
    "employer_contribution",
    rules.occupationalHazardsEmployer,
    "social_insurance_employer",
  );
  return { lines, warnings };
}
