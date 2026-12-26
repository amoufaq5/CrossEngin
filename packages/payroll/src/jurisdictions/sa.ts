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
import { saFilingFacts } from "./sa-filing-facts.js";
import { saGosiContributions } from "./sa-gosi.js";
import { SA_RULE_SETS, type SaRuleSet } from "./sa-rules.js";
import { saWpsFile } from "./sa-wps.js";

function saRules(date: string): SaRuleSet {
  const descriptor = ruleSetFor(saPayroll, date);
  const found = SA_RULE_SETS.find((r) => r.id === descriptor.id);
  if (found === undefined) throw new Error(`SA rule set ${descriptor.id} has no figures`);
  return found;
}

/**
 * Saudi Arabia payroll: monthly, in SAR, no income tax on salaries. The statutory lines are GOSI
 * contributions; end of service follows Labour Law Articles 80–87; the payment file is the WPS
 * wages file. The rule set is chosen by the period's end date.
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
      filingFacts: saFilingFacts(input, facts, rules),
    };
  },
  endOfService(input: EndOfServiceInput): EndOfServiceResult {
    epochDay(input.terminationDate, "terminationDate");
    return saEndOfService(input, saRules(input.terminationDate));
  },
  paymentFile(input: PaymentFileInput): PayrollPaymentFile {
    return saWpsFile(input);
  },
};
