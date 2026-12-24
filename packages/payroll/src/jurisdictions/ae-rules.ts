import type { RuleSetDescriptor } from "../contract.js";

/**
 * United Arab Emirates payroll rule sets. There is no income tax on salaries. The statutory
 * figures are GPSSA pension contributions for UAE nationals (and contributions for other GCC
 * nationals under the GCC extension, at their home scheme's rates) and the end-of-service
 * gratuity for foreign workers under Federal Decree-Law 33 of 2021.
 *
 * Expatriates pay no pension contribution. The Involuntary Loss of Employment (ILOE)
 * unemployment-insurance premium is paid by the worker to the scheme directly, not through the
 * employer's payroll, so it is not a payroll deduction and no module line produces it.
 */
export interface AePensionRates {
  readonly employee: string;
  /** Employer share when the government contributes its share. */
  readonly employer: string;
  readonly government: string;
  /**
   * Contribution-account salary at or above which the government does not contribute and the
   * employer pays its own share plus the government's; `null` when the government always pays.
   */
  readonly governmentShareBelowMinor: number | null;
}

export interface AeRuleSet extends RuleSetDescriptor {
  /** First-registration date from which Federal Decree-Law 57 of 2023 applies. */
  readonly gpssaNewLawRegisteredFrom: string;
  /** Federal Law 7 of 1999, private sector. */
  readonly gpssaLegacy: AePensionRates;
  /** Federal Decree-Law 57 of 2023, private sector. */
  readonly gpssaNewLaw: AePensionRates;
  readonly contributionSalaryFloorMinor: number;
  readonly contributionSalaryCeilingMinor: number;
  /** Gratuity days for each of the first five years and each later year. */
  readonly gratuityDaysFirstFiveYears: number;
  readonly gratuityDaysLaterYears: number;
  /** Daily wage = basic monthly × 12 / this. */
  readonly gratuityDaysPerYear: number;
  /** Cap on the gratuity, in months of wage. */
  readonly gratuityCapMonths: number;
  /** Counted service below which no gratuity is due, in days. */
  readonly gratuityMinimumServiceDays: number;
}

export const AE_2026: AeRuleSet = Object.freeze({
  id: "AE-2026",
  jurisdiction: "AE",
  effectiveFrom: "2026-01-01",
  effectiveTo: "2026-12-31",
  sources: Object.freeze([
    {
      title:
        "GPSSA: how contributions are calculated under the applicable law (floor AED 3,000, ceiling AED 70,000, employer 12.5% after the government's 2.5%)",
      url: "https://gpssa.gov.ae/pages/en/media-center/news/gpssa-explains-how-contributions-are-calculated-accordance-applicable-law",
    },
    {
      title:
        "GPSSA: contribution salary is calculated in January each year for Emiratis in the private sector",
      url: "https://gpssa.gov.ae/pages/en/media-center/news/gpssas-contribution-salary-calculated-january-each-year-emiratis-employed-private",
    },
    {
      title: "GPSSA: GCC Insurance Protection Extension Program",
      url: "https://gpssa.gov.ae/pages/en/services/gcc-overview",
    },
    {
      title:
        "PwC: UAE updates on the social security scheme for Emirati employees (Decree-Law 57/2023: employee 11%, employer 15% or 12.5%, government 2.5%)",
      url: "https://www.pwc.com/m1/en/tax/documents/2023/uae-updates-on-the-social-security-scheme-for-emirates-employees.pdf",
    },
    {
      title:
        "The National: pension contributions for new Emirati employees to rise by 6 points (employee 5% to 11% for joiners from 31 October 2023)",
      url: "https://www.thenationalnews.com/business/money/2023/12/06/pension-contributions-for-new-emirati-employees-to-rise-by-6-gpssa-says",
    },
    {
      title:
        "MOHRE: Federal Decree-Law 33 of 2021 Regarding the Regulation of Employment Relationship and its amendments (Article 51, end-of-service gratuity; not readable from this network)",
      url: "https://www.mohre.gov.ae/assets/download/3bde4984/Federal%20Decree-Law%20No.%2033%20of%202021%20Regarding%20the%20Regulation%20of%20Employment%20Relationship%20and%20its%20amendments_638990571068264034.pdf.aspx",
    },
    {
      title:
        "Morgan Lewis: United Arab Emirates updates federal labour law (21 days for each of the first five years, 30 days after)",
      url: "https://www.morganlewis.com/pubs/2021/12/united-arab-emirates-updates-federal-labour-law",
    },
    {
      title:
        "Dubai Islamic Bank: Salary Information File creation guidelines (CBUAE WPS SIF: EDR, EVP and SCR records, sample file)",
      url: "https://www.dib.ae/docs/default-source/wps-guidelines/wps-file-format-reference-guide_v1-1.pdf",
    },
  ]),
  verified: false,
  notes: [
    "GPSSA's own pages refused this network, so the pension figures are as GPSSA's statements were",
    "quoted by the press and PwC, not read on the page. Decree-Law 57/2023 (first registered on or",
    "after 31 October 2023): employee 11%, employer 12.5%, government 2.5%; one report (Zawya,",
    "quoting GPSSA) limits the government's 2.5% to contribution-account salaries below AED 20,000,",
    "above which the employer pays 15% — applied here, unconfirmed. Law 7/1999 (registered earlier):",
    "employee 5%, employer 12.5%, government 2.5% with no threshold. Floor AED 3,000 and ceiling",
    "AED 70,000 applied to both, though the ceiling was unified by the 2023 law and the earlier",
    "ceiling is not confirmed here. ADPF (Abu Dhabi) rates are not implemented and a run for an ADPF",
    "member is refused by name. ILOE premiums are paid by the worker directly to the scheme and are",
    "not a payroll deduction. Gratuity: 21 days a year for five years and 30 after, capped at two",
    "years' wage, nothing under one year (Article 51); the daily wage of basic × 12 / 365 is the",
    "method in common use, not a figure read from the Decree-Law's text here; the cap is applied to",
    "the last full monthly wage as this module was specified to, while the law says only 'wage'.",
    "Every end-of-service reason, dismissal for cause included, pays the gratuity: the 2021 law is",
    "reported to have dropped the earlier law's forfeiture and resignation reductions; the text of",
    "Article 51 itself was not readable from here.",
  ].join(" "),
  gpssaNewLawRegisteredFrom: "2023-10-31",
  gpssaLegacy: Object.freeze({
    employee: "0.05",
    employer: "0.125",
    government: "0.025",
    governmentShareBelowMinor: null,
  }),
  gpssaNewLaw: Object.freeze({
    employee: "0.11",
    employer: "0.125",
    government: "0.025",
    governmentShareBelowMinor: 2_000_000,
  }),
  contributionSalaryFloorMinor: 300_000,
  contributionSalaryCeilingMinor: 7_000_000,
  gratuityDaysFirstFiveYears: 21,
  gratuityDaysLaterYears: 30,
  gratuityDaysPerYear: 365,
  gratuityCapMonths: 24,
  gratuityMinimumServiceDays: 365,
});

export const AE_RULE_SETS: readonly AeRuleSet[] = Object.freeze([AE_2026]);
