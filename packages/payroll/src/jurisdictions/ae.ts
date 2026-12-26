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
import { aeFilingFacts } from "./ae-filing-facts.js";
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
      filingFacts: aeFilingFacts(input, facts, rules),
    };
  },
  endOfService(input: EndOfServiceInput): EndOfServiceResult {
    epochDay(input.terminationDate, "terminationDate");
    return aeEndOfService(input, aeRules(input.terminationDate));
  },
  paymentFile(input: PaymentFileInput): PayrollPaymentFile {
    return aeSifFile(input);
  },
};
