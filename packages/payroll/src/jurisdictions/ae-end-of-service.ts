import { PayrollRefusal, type EndOfServiceInput, type EndOfServiceResult } from "../contract.js";
import { AeFactsSchema } from "./ae-facts.js";
import { checkAeScheme } from "./ae-pension.js";
import type { AeRuleSet } from "./ae-rules.js";
import { countedServiceDays, divideHalfUp, money, parseFacts } from "./gulf-common.js";

/**
 * UAE end-of-service gratuity for a foreign full-time worker (Federal Decree-Law 33 of 2021,
 * Article 51): 21 days' basic wage for each of the first five years and 30 days' for each year
 * after, part years in proportion, nothing for less than one year of counted service, unpaid
 * absence not counted, and the total capped at two years' wage. Under the 2021 law the gratuity
 * does not depend on why the service ended, so every reason in the contract pays it.
 *
 * The daily wage is basic monthly × 12 / 365. A UAE national or a GCC national under the
 * extension is covered by a pension law instead, so the gratuity is refused for them by name.
 */
export function aeEndOfService(input: EndOfServiceInput, rules: AeRuleSet): EndOfServiceResult {
  if (input.currency !== "AED") {
    throw new PayrollRefusal(
      "currency_mismatch",
      `AE end of service is paid in AED, not ${input.currency}`,
    );
  }
  if (input.employee.jurisdiction !== "AE") {
    throw new PayrollRefusal(
      "facts_invalid",
      `employee is in ${input.employee.jurisdiction}, not AE`,
    );
  }
  for (const [name, v] of [
    ["lastBasicMonthlyMinor", input.lastBasicMonthlyMinor],
    ["lastMonthlyWageMinor", input.lastMonthlyWageMinor],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < 0) {
      throw new PayrollRefusal(
        "facts_invalid",
        `${name} must be a non-negative whole number of fils`,
      );
    }
  }
  if (input.lastBasicMonthlyMinor > input.lastMonthlyWageMinor) {
    throw new PayrollRefusal("facts_invalid", "lastBasicMonthlyMinor exceeds lastMonthlyWageMinor");
  }
  const facts = parseFacts(AeFactsSchema, input.employee.jurisdictionFacts, "AE");
  checkAeScheme(input.employee.nationality, facts);
  if (facts.pensionScheme !== "none") {
    throw new PayrollRefusal(
      "end_of_service_not_supported",
      `a worker covered by ${facts.pensionScheme} receives a pension under that law, not an Article 51 gratuity`,
    );
  }
  const days = countedServiceDays(
    input.employee.hireDate,
    input.terminationDate,
    input.unpaidLeaveDays,
  );
  const service = `${days} counted day(s) of service (${input.unpaidLeaveDays} unpaid leave day(s) excluded)`;
  if (days < rules.gratuityMinimumServiceDays) {
    return {
      amountMinor: 0,
      basis: `${service}: less than one year of service earns no gratuity (Article 51).`,
      ruleSetId: rules.id,
    };
  }
  const year = rules.gratuityDaysPerYear;
  const firstBand = Math.min(days, 5 * year);
  const laterBand = Math.max(days - 5 * year, 0);
  // Gratuity days = (firstBand·21 + laterBand·30) / year; daily wage = basic·12 / year.
  const gratuityDayUnits =
    firstBand * rules.gratuityDaysFirstFiveYears + laterBand * rules.gratuityDaysLaterYears;
  const numerator = BigInt(input.lastBasicMonthlyMinor) * 12n * BigInt(gratuityDayUnits);
  const denominator = BigInt(year) * BigInt(year);
  const uncapped = divideHalfUp(numerator, denominator);
  const cap = input.lastMonthlyWageMinor * rules.gratuityCapMonths;
  const amountMinor = Math.min(uncapped, cap);
  const capNote =
    uncapped > cap
      ? `; capped at ${rules.gratuityCapMonths} months' wage of ${money("AED", input.lastMonthlyWageMinor)}`
      : "";
  return {
    amountMinor,
    basis:
      `${service}: ${firstBand} day(s) at ${rules.gratuityDaysFirstFiveYears} days a year and ${laterBand} day(s) at ` +
      `${rules.gratuityDaysLaterYears} days a year, daily wage = basic ${money("AED", input.lastBasicMonthlyMinor)} × 12 / ${year}, ` +
      `gives ${money("AED", uncapped)}${capNote}; the reason (${input.reason.replace(/_/g, " ")}) does not change it.`,
    ruleSetId: rules.id,
  };
}
