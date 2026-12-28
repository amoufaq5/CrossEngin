import {
  ruleSetFor,
  type EndOfServiceInput,
  type EndOfServiceResult,
  type JurisdictionModule,
  type PaymentFileInput,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
  type PayrollPaymentFile,
} from "../contract.js";
import { aeEndOfService } from "./ae-end-of-service.js";
import { AeFactsSchema } from "./ae-facts.js";
import { aeFilingFacts, AeFilingFactsSchema, type AeFilingFacts } from "./ae-filing-facts.js";
import {
  buildContributionSchedule,
  type ContributionScheduleSpec,
} from "./contribution-schedule.js";
import { aePensionContributions } from "./ae-pension.js";
import { AE_RULE_SETS, type AeRuleSet } from "./ae-rules.js";
import { aeSifFile } from "./ae-sif.js";
import { assembleResult, checkGulfInput, epochDay, parseFacts } from "./gulf-common.js";

function aeRules(date: string): AeRuleSet {
  const descriptor = ruleSetFor(aePayroll, date);
  const found = AE_RULE_SETS.find((r) => r.id === descriptor.id);
  if (found === undefined) throw new Error(`AE rule set ${descriptor.id} has no figures`);
  return found;
}

/**
 * The internal GPSSA contribution schedule's format name (ADR-0653); not a GPSSA file format. It
 * lists GPSSA members and GCC nationals under the extension, whose contributions GPSSA also collects.
 */
export const AE_GPSSA_SCHEDULE_FORMAT = "gpssa_contribution_schedule";

const GPSSA_SCHEDULE: ContributionScheduleSpec<AeFilingFacts> = {
  format: AE_GPSSA_SCHEDULE_FORMAT,
  authority: "GPSSA",
  jurisdiction: "AE",
  snapshotSchema: AeFilingFactsSchema,
  covered: (f) => f.pensionScheme !== "none",
  base: (f) => f.contributionBaseMinor,
  identityHeaders: ["mohre_person_code", "nationality", "emirate", "pension_scheme", "pension_law"],
  identity: (f) => [f.molPersonCode, f.nationality, f.emirate, f.pensionScheme, f.pensionLaw],
  columns: [
    { code: "gpssa_pension_employee", header: "gpssa_employee" },
    { code: "gpssa_pension_employer", header: "gpssa_employer" },
    { code: "gcc_pension_employee", header: "gcc_extension_employee" },
    { code: "gcc_pension_employer", header: "gcc_extension_employer" },
  ],
  informationColumns: [
    { code: "gpssa_pension_government", header: "government_share_not_paid_by_employer" },
  ],
};

/**
 * United Arab Emirates payroll: monthly, in AED, no income tax on salaries. The statutory lines
 * are GPSSA pension contributions for UAE nationals (GCC-extension contributions for other GCC
 * nationals, at employer-supplied home rates); ADPF members are refused by name. End of service
 * is the Article 51 gratuity; the payment file is the WPS SIF. Expatriates' ILOE premiums are
 * paid by the worker to the scheme directly and are not a payroll line.
 */
export const aePayroll: JurisdictionModule = {
  jurisdiction: "AE",
  currency: "AED",
  implemented: true,
  ruleSets: AE_RULE_SETS,
  factsSchema: AeFactsSchema,
  calculate(raw: PayrollCalculationInput): PayrollCalculationResult {
    const input = checkGulfInput(raw, "AE", "AED");
    const facts = parseFacts(AeFactsSchema, input.employee.jurisdictionFacts, "AE");
    const rules = aeRules(input.period.periodEnd);
    const pension = aePensionContributions(input, facts, rules);
    return {
      ...assembleResult(input, rules.id, pension.lines, pension.warnings),
      // What the SIF and a later GPSSA report read, as it was at this calculation (ADR-0643).
      filingFacts: aeFilingFacts(input.employee, facts, rules, pension.contributionBaseMinor),
    };
  },
  endOfService(input: EndOfServiceInput): EndOfServiceResult {
    epochDay(input.terminationDate, "terminationDate");
    const rules = aeRules(input.terminationDate);
    const result = aeEndOfService(input, rules);
    const facts = parseFacts(AeFactsSchema, input.employee.jurisdictionFacts, "AE");
    // The identity the award's payment file reports, frozen with the award (ADR-0653).
    return { ...result, filingFacts: aeFilingFacts(input.employee, facts, rules) };
  },
  paymentFile(input: PaymentFileInput): PayrollPaymentFile {
    return aeSifFile(input);
  },
  filings: {
    [AE_GPSSA_SCHEDULE_FORMAT]: (input) => buildContributionSchedule(GPSSA_SCHEDULE, input),
  },
  filingsWithoutEmployerFacts: [AE_GPSSA_SCHEDULE_FORMAT],
};
