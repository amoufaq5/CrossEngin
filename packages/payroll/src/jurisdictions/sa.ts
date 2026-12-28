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
import { assembleResult, checkGulfInput, epochDay, parseFacts } from "./gulf-common.js";
import { saEndOfService } from "./sa-end-of-service.js";
import { SaFactsSchema } from "./sa-facts.js";
import {
  buildContributionSchedule,
  type ContributionScheduleSpec,
} from "./contribution-schedule.js";
import { saFilingFacts, SaFilingFactsSchema, type SaFilingFacts } from "./sa-filing-facts.js";
import { saGosiContributions } from "./sa-gosi.js";
import { SA_RULE_SETS, type SaRuleSet } from "./sa-rules.js";
import { saWpsFile } from "./sa-wps.js";

function saRules(date: string): SaRuleSet {
  const descriptor = ruleSetFor(saPayroll, date);
  const found = SA_RULE_SETS.find((r) => r.id === descriptor.id);
  if (found === undefined) throw new Error(`SA rule set ${descriptor.id} has no figures`);
  return found;
}

/** The internal GOSI contribution schedule's format name (ADR-0653); not a GOSI file format. */
export const SA_GOSI_SCHEDULE_FORMAT = "gosi_contribution_schedule";

const GOSI_SCHEDULE: ContributionScheduleSpec<SaFilingFacts> = {
  format: SA_GOSI_SCHEDULE_FORMAT,
  authority: "GOSI",
  jurisdiction: "SA",
  snapshotSchema: SaFilingFactsSchema,
  covered: () => true,
  base: (f) => f.contributionBaseMinor,
  identityHeaders: [
    "iqama_or_national_id",
    "nationality",
    "gosi_number",
    "gosi_coverage",
    "annuity_scheme",
  ],
  identity: (f) => [
    f.iqamaOrNationalId,
    f.nationality,
    f.gosiNumber,
    f.gosiCoverage,
    f.annuityScheme,
  ],
  columns: [
    { code: "gosi_annuities_employee", header: "annuities_employee" },
    { code: "gosi_saned_employee", header: "saned_employee" },
    { code: "gosi_annuities_employer", header: "annuities_employer" },
    { code: "gosi_saned_employer", header: "saned_employer" },
    { code: "gosi_occupational_hazards_employer", header: "occupational_hazards_employer" },
  ],
};

/**
 * Saudi Arabia payroll: monthly, in SAR, no income tax on salaries. The statutory lines are GOSI
 * contributions; end of service follows Labour Law Articles 80–87; the payment file is the WPS
 * wages file, and the internal GOSI contribution schedule is its one other document (ADR-0653). The rule set is chosen by the period's end date.
 */
export const saPayroll: JurisdictionModule = {
  jurisdiction: "SA",
  currency: "SAR",
  implemented: true,
  ruleSets: SA_RULE_SETS,
  factsSchema: SaFactsSchema,
  calculate(raw: PayrollCalculationInput): PayrollCalculationResult {
    const input = checkGulfInput(raw, "SA", "SAR");
    const facts = parseFacts(SaFactsSchema, input.employee.jurisdictionFacts, "SA");
    const rules = saRules(input.period.periodEnd);
    const gosi = saGosiContributions(input, facts, rules);
    return {
      ...assembleResult(input, rules.id, gosi.lines, gosi.warnings),
      // What the WPS file and a later GOSI report read, as it was at this calculation (ADR-0643).
      filingFacts: saFilingFacts(
        input.employee,
        input.period.periodEnd,
        facts,
        rules,
        gosi.lines.find((l) => l.code === "gosi_contributory_wage")?.amountMinor ?? 0,
      ),
    };
  },
  endOfService(input: EndOfServiceInput): EndOfServiceResult {
    epochDay(input.terminationDate, "terminationDate");
    const rules = saRules(input.terminationDate);
    const result = saEndOfService(input, rules);
    const facts = parseFacts(SaFactsSchema, input.employee.jurisdictionFacts, "SA");
    // The identity the award's payment file reports, frozen with the award (ADR-0653).
    return {
      ...result,
      filingFacts: saFilingFacts(input.employee, input.terminationDate, facts, rules),
    };
  },
  paymentFile(input: PaymentFileInput): PayrollPaymentFile {
    return saWpsFile(input);
  },
  filings: {
    [SA_GOSI_SCHEDULE_FORMAT]: (input) => buildContributionSchedule(GOSI_SCHEDULE, input),
  },
  filingsWithoutEmployerFacts: [SA_GOSI_SCHEDULE_FORMAT],
};
