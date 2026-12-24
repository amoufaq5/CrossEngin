import { PayrollRefusal, type EndOfServiceInput, type EndOfServiceResult } from "../contract.js";
import { countedServiceDays, divideHalfUp, money, parseFacts } from "./gulf-common.js";
import { SaFactsSchema, type SaResignationCircumstance } from "./sa-facts.js";
import type { SaRuleSet } from "./sa-rules.js";

/**
 * Saudi end-of-service award (Labour Law Article 84): half a month's last wage for each of the
 * first five years and a full month's wage for each year after, with part years paid in
 * proportion. Unpaid leave is not service.
 *
 * Article 85 reduces it on resignation: nothing under two years, one third from two to five,
 * two thirds from five to ten, the whole award from ten. Article 87 restores the whole award for
 * force majeure and for a woman leaving within six months of marriage or three months of
 * childbirth; Article 81 keeps a worker's rights when they leave over the employer's breach.
 * Dismissal under Article 80 forfeits it.
 *
 * Everything is computed as one exact fraction of the wage and rounded once, half up, to a halala.
 */
export function saEndOfService(input: EndOfServiceInput, rules: SaRuleSet): EndOfServiceResult {
  if (input.currency !== "SAR") {
    throw new PayrollRefusal(
      "currency_mismatch",
      `SA end of service is paid in SAR, not ${input.currency}`,
    );
  }
  if (input.employee.jurisdiction !== "SA") {
    throw new PayrollRefusal(
      "facts_invalid",
      `employee is in ${input.employee.jurisdiction}, not SA`,
    );
  }
  if (!Number.isSafeInteger(input.lastMonthlyWageMinor) || input.lastMonthlyWageMinor < 0) {
    throw new PayrollRefusal(
      "facts_invalid",
      "lastMonthlyWageMinor must be a non-negative whole number of halalas",
    );
  }
  const facts = parseFacts(SaFactsSchema, input.employee.jurisdictionFacts, "SA");
  const days = countedServiceDays(
    input.employee.hireDate,
    input.terminationDate,
    input.unpaidLeaveDays,
  );
  const year = rules.endOfServiceDaysPerYear;
  const firstBand = Math.min(days, 5 * year);
  const laterBand = Math.max(days - 5 * year, 0);
  const wage = input.lastMonthlyWageMinor;
  const service = `${days} counted day(s) of service (${input.unpaidLeaveDays} unpaid leave day(s) excluded)`;

  if (input.reason === "dismissal_for_cause") {
    return {
      amountMinor: 0,
      basis: `${service}; dismissal under Labour Law Article 80 forfeits the end-of-service award.`,
      ruleSetId: rules.id,
    };
  }

  // Full award, in months: firstBand/(2·year) + laterBand/year = (firstBand + 2·laterBand)/(2·year).
  const fullNumerator = BigInt(wage) * BigInt(firstBand + 2 * laterBand);
  const fullDenominator = BigInt(2 * year);

  let share: { num: bigint; den: bigint; why: string } = {
    num: 1n,
    den: 1n,
    why: "the full award",
  };
  if (input.reason === "resignation") {
    const circumstance: SaResignationCircumstance = facts.resignationCircumstance ?? "none";
    if (circumstance === "none") {
      if (days < 2 * year)
        share = { num: 0n, den: 1n, why: "nothing: resignation before two years (Article 85)" };
      else if (days < 5 * year)
        share = {
          num: 1n,
          den: 3n,
          why: "one third: resignation after two and before five years (Article 85)",
        };
      else if (days < 10 * year)
        share = {
          num: 2n,
          den: 3n,
          why: "two thirds: resignation after five and before ten years (Article 85)",
        };
      else
        share = {
          num: 1n,
          den: 1n,
          why: "the full award: resignation after ten years (Article 85)",
        };
    } else {
      const article = circumstance === "employer_breach_article_81" ? "Article 81" : "Article 87";
      share = {
        num: 1n,
        den: 1n,
        why: `the full award: resignation for ${circumstance.replace(/_/g, " ")} (${article})`,
      };
    }
  }
  const amountMinor = divideHalfUp(fullNumerator * share.num, fullDenominator * share.den);
  const fullMinor = divideHalfUp(fullNumerator, fullDenominator);
  return {
    amountMinor,
    basis:
      `${service}: ${firstBand} day(s) at half a month's wage and ${laterBand} day(s) at a full month's wage a year ` +
      `(${year}-day year) on a last monthly wage of ${money("SAR", wage)} gives ${money("SAR", fullMinor)}; ` +
      `the reason (${input.reason.replace(/_/g, " ")}) pays ${share.why}.`,
    ruleSetId: rules.id,
  };
}
