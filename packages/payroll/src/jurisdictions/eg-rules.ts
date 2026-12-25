import type { RuleSetDescriptor } from "../contract.js";

/**
 * Egyptian figures for calendar year 2026. Money in piastres (1 EGP = 100 piastres), rates in
 * basis points. See {@link EG_2026_RULE_SET} for where each figure came from and which are not yet
 * confirmed against an official publication.
 */

export interface EgTaxBand {
  /** Upper limit of the band in whole pounds of annual net income; `null` for the last band. */
  readonly upToPounds: number | null;
  readonly rateBp: number;
}

/**
 * Article 8 of Income Tax Law No. 91 of 2005 as replaced by Law No. 7 of 2024 (salary tax from
 * 1 March 2024): 0 % to 40,000; 10 % to 55,000; 15 % to 70,000; 20 % to 200,000; 22.5 % to
 * 400,000; 25 % to 1,200,000; 27.5 % above.
 */
export const EG_TAX_BANDS: readonly EgTaxBand[] = [
  { upToPounds: 40_000, rateBp: 0 },
  { upToPounds: 55_000, rateBp: 1000 },
  { upToPounds: 70_000, rateBp: 1500 },
  { upToPounds: 200_000, rateBp: 2000 },
  { upToPounds: 400_000, rateBp: 2250 },
  { upToPounds: 1_200_000, rateBp: 2500 },
  { upToPounds: null, rateBp: 2750 },
];

/**
 * The falling-bracket rule: above 600,000 of annual net income the lower bands are withdrawn. In a
 * column, bands 0..`mergedThrough` are charged together at the rate of band `mergedThrough`:
 * 600,001–700,000 charges the first 55,000 at 10 %; 700,001–800,000 the first 70,000 at 15 %;
 * 800,001–900,000 the first 200,000 at 20 %; 900,001–1,200,000 the first 400,000 at 22.5 %; above
 * 1,200,000 the first 1,200,000 at 25 % and the rest at 27.5 %.
 */
export const EG_TAX_COLUMNS: readonly {
  readonly upToPounds: number | null;
  readonly mergedThrough: number;
}[] = [
  { upToPounds: 600_000, mergedThrough: 0 },
  { upToPounds: 700_000, mergedThrough: 1 },
  { upToPounds: 800_000, mergedThrough: 2 },
  { upToPounds: 900_000, mergedThrough: 3 },
  { upToPounds: 1_200_000, mergedThrough: 4 },
  { upToPounds: null, mergedThrough: 5 },
];

/** Annual personal exemption on salary income, pounds (Law No. 7 of 2024). */
export const EG_PERSONAL_EXEMPTION_POUNDS = 20_000;

/** Annual net income is rounded down to the nearest ten pounds before the schedule applies. */
export const EG_TAX_ROUNDING_POUNDS = 10;

/** Social Insurance and Pensions Law No. 148 of 2019: shares of the insurable wage, and the 2026 monthly bounds. */
export const EG_2026_SOCIAL_INSURANCE = {
  employeeRate: "0.11",
  employerRate: "0.1875",
  minimumInsurableWagePiastres: 270_000,
  maximumInsurableWagePiastres: 1_670_000,
} as const;

/** Martyrs and Victims Fund: 0.05 % of gross salary, deducted from the employee (Law No. 4 of 2021). */
export const EG_MARTYRS_FUND_RATE = "0.0005";

export const EG_TAX_YEAR_2026 = { label: "2026", start: "2026-01-01", end: "2026-12-31" } as const;

export const EG_2026_RULE_SET: RuleSetDescriptor = {
  id: "EG-2026",
  jurisdiction: "EG",
  effectiveFrom: EG_TAX_YEAR_2026.start,
  effectiveTo: EG_TAX_YEAR_2026.end,
  sources: [
    {
      title:
        "PwC Worldwide Tax Summaries: Egypt, taxes on personal income (brackets, EGP 20,000 exemption)",
      url: "https://taxsummaries.pwc.com/egypt/individual/taxes-on-personal-income",
    },
    {
      title:
        "NPI Egypt: Personal income tax brackets and the falling-bracket rule (Law 7 of 2024, rounding to ten pounds)",
      url: "https://npiegypt.com/articles/tax-alerts/personal-income-tax-brackets-egypt",
    },
    {
      title:
        "PwC Worldwide Tax Summaries: Egypt, other taxes (social insurance 11% / 18.75%, 2026 bounds, Martyrs' Fund)",
      url: "https://taxsummaries.pwc.com/Egypt/Individual/Other-taxes",
    },
    {
      title: "Enterprise: NOSI raises minimum insurable wage to EGP 2,700 from January 2026",
      url: "https://enterpriseam.com/egypt/2025/12/01/national-organization-for-social-ins-raises-minimum-insurable-wage-to-egp-2-7k/",
    },
    {
      title: "Income Tax Law No. 91 of 2005 (English text, WIPO Lex): articles 9, 10 and 14",
      url: "https://www.wipo.int/wipolex/en/text/569877",
    },
    {
      title: "KPMG: Egypt new tax laws (Law No. 151 of 2026 does not change salary brackets)",
      url: "https://kpmg.com/us/en/taxnewsflash/news/2026/09/egypt-new-tax-laws-introduce-vat-income-tax-dispute-resolution-stamp-tax-changes.html",
    },
  ],
  verified: false,
  notes:
    "Not confirmed against an official publication: every figure here was read from professional " +
    "summaries, not from the Official Gazette, the Egyptian Tax Authority or the National Organization " +
    "for Social Insurance (the ETA site did not serve the text). Specifically unconfirmed: the Law 7/2024 " +
    "brackets and the falling-bracket columns; that the column is chosen by annual net income after the " +
    "personal exemption; rounding annual net income down to ten pounds; the 2026 insurable wage bounds " +
    "(EGP 2,700 / 16,700); the 11% / 18.75% shares; and the 0.05% Martyrs' Fund rate and base. The " +
    "monthly tax is the annualised month's tax divided by twelve, rounded half up to the piastre; that " +
    "rounding and the half-up rounding of contributions are this module's choices, not published rules. " +
    "Irregular pay is annualised with the month unless an employee's facts choose the difference method " +
    "(ADR-0618); that method is common practice consistent with Law No. 91 of 2005 arts. 10 and 14 (annual " +
    "revenue, year-end settlement of differences), and was not found in an ETA publication.",
};
