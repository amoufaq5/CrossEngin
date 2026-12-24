import type { RuleSetDescriptor } from "../contract.js";

/**
 * Saudi Arabia payroll rule sets. There is no income tax on salaries; the statutory figures are
 * GOSI contributions (annuities, SANED unemployment insurance, occupational hazards) and the
 * Labour Law end-of-service award.
 *
 * The annuity rate depends on when the worker was **first registered** with GOSI: the Social
 * Insurance Law that took effect on 3 July 2024 applies to Saudis with no earlier contribution
 * period, and raises the annuity rate for both the worker and the employer by half a point a year
 * from 9% to 11%. Saudis registered before that date stay on the earlier rates.
 */
export interface SaAnnuityStep {
  /** The step applies to periods ending on or after this date. */
  readonly from: string;
  readonly employee: string;
  readonly employer: string;
}

export interface SaRuleSet extends RuleSetDescriptor {
  /** First-registration date from which the 2024 law's annuity rates apply. */
  readonly newSchemeRegisteredFrom: string;
  readonly annuityLegacyEmployee: string;
  readonly annuityLegacyEmployer: string;
  /** Ascending by `from`. */
  readonly annuityNewSchemeSteps: readonly SaAnnuityStep[];
  readonly sanedEmployee: string;
  readonly sanedEmployer: string;
  readonly occupationalHazardsEmployer: string;
  /** Monthly contributory-wage floor for a Saudi worker (annuities and SANED), in halalas. */
  readonly saudiWageFloorMinor: number;
  /** Monthly contributory-wage floor for occupational hazards alone (non-Saudis), in halalas. */
  readonly hazardsOnlyWageFloorMinor: number;
  /** Monthly contributory-wage ceiling, in halalas. */
  readonly wageCeilingMinor: number;
  /** Days in a year for pro-rating end-of-service service. */
  readonly endOfServiceDaysPerYear: number;
}

export const SA_2026: SaRuleSet = Object.freeze({
  id: "SA-2026",
  jurisdiction: "SA",
  effectiveFrom: "2026-01-01",
  effectiveTo: "2026-12-31",
  sources: Object.freeze([
    {
      title: "GOSI: Social Insurance Law (overview)",
      url: "https://cmsgosi.gosi.gov.sa/sites/en/SystemsAndRegulations/SocialInsurance",
    },
    {
      title: "GOSI: Saudi workers, minimum contributory wage SR 1,500",
      url: "https://www.gosi.gov.sa/GOSIOnline/Saudi_Workers&locale=en_US",
    },
    {
      title: "GOSI: Employer FAQ, maximum contributory wage SR 45,000 and minimum SR 400",
      url: "https://www.gosi.gov.sa/GOSIOnline/FAQ_Employer&locale=en_US",
    },
    {
      title:
        "GOSI: Contributor FAQ, annuities minimum SR 1,500 and occupational hazards minimum SR 400",
      url: "https://www.gosi.gov.sa/GOSIOnline/FAQ_Contributor&locale=en_US",
    },
    {
      title:
        "Oracle HCM 25B: GOSI legislative update (new-scheme annuity steps 9% to 11%, registration-date rule)",
      url: "https://docs.oracle.com/en/cloud/saas/readiness/hcm/25b/payr-25b/25B-payroll-wn-f37393.htm",
    },
    {
      title:
        "Deel/PaySpace: GOSI rates increase 1 July 2026 (0.5 point each, registration-date rule, basic plus housing)",
      url: "https://payspace.com/blog/saudi-arabia-gosi-contribution-rates-increase-1-july-2026-new-employee-employer-rates",
    },
    {
      title:
        "MHRSD: End-of-Service Award Regulations (Labour Law Articles 84, 85, 87: half and full months, resignation thirds, full-award cases)",
      url: "https://hrsd.gov.sa/en/knowledge-centre/articles/317",
    },
    {
      title: "MHRSD: WPS Wages File Specification (tab-separated header and content groups)",
      url: "https://www.hrsd.gov.sa/sites/default/files/2017-06/WPS%20Wages%20File%20Technical%20Specification.pdf",
    },
  ]),
  verified: false,
  notes: [
    "Not every figure was confirmed against a GOSI page: GOSI's own pages did not load from here.",
    "Annuities 9% worker and 9% employer (registered before 3 July 2024); SANED 0.75% each;",
    "occupational hazards 2% employer: widely published, SANED 0.75% not confirmed on a GOSI page",
    "(two payroll vendors print 1%). New-scheme steps 9.5% from July 2025, 10% from July 2026,",
    "10.5% from July 2027, 11% from July 2028: one vendor dates each step 3 July and another 1 July;",
    "a monthly period is rated on its end date, so both give the same answer.",
    "Floor SR 1,500 (Saudis) and SR 400 (occupational hazards only), ceiling SR 45,000: from GOSI",
    "FAQ text quoted in search results, not read on the page itself.",
    "End-of-service uses a 365-day year for part years: the Labour Law says part years are paid",
    "in proportion and does not fix the day count. The Ministry page confirms Articles 84, 85 and 87;",
    "the Article 81 full award (leaving over the employer's breach) is from the Labour Law as commonly",
    "summarised and was not read on an official page here.",
  ].join(" "),
  newSchemeRegisteredFrom: "2024-07-03",
  annuityLegacyEmployee: "0.09",
  annuityLegacyEmployer: "0.09",
  annuityNewSchemeSteps: Object.freeze([
    { from: "2024-07-03", employee: "0.09", employer: "0.09" },
    { from: "2025-07-03", employee: "0.095", employer: "0.095" },
    { from: "2026-07-03", employee: "0.10", employer: "0.10" },
    { from: "2027-07-03", employee: "0.105", employer: "0.105" },
    { from: "2028-07-03", employee: "0.11", employer: "0.11" },
  ]),
  sanedEmployee: "0.0075",
  sanedEmployer: "0.0075",
  occupationalHazardsEmployer: "0.02",
  saudiWageFloorMinor: 150_000,
  hazardsOnlyWageFloorMinor: 40_000,
  wageCeilingMinor: 4_500_000,
  endOfServiceDaysPerYear: 365,
});

export const SA_RULE_SETS: readonly SaRuleSet[] = Object.freeze([SA_2026]);

/**
 * The annuity rates for a Saudi worker in a period ending on `periodEnd`. The step in force is
 * the last one whose date is on or before the period end, so a July period takes the July step
 * whether the step is dated the 1st or the 3rd.
 */
export function saAnnuityRates(
  rules: SaRuleSet,
  registrationDate: string,
  periodEnd: string,
): {
  readonly employee: string;
  readonly employer: string;
  readonly scheme: "legacy" | "2024_law";
} {
  if (registrationDate < rules.newSchemeRegisteredFrom) {
    return {
      employee: rules.annuityLegacyEmployee,
      employer: rules.annuityLegacyEmployer,
      scheme: "legacy",
    };
  }
  let step: SaAnnuityStep | undefined;
  for (const s of rules.annuityNewSchemeSteps) if (s.from <= periodEnd) step = s;
  // A registration on or after the law's start date cannot precede its first step in any period
  // after registration, but a period before the first step would be a period before the law.
  if (step === undefined) step = rules.annuityNewSchemeSteps[0];
  if (step === undefined) throw new Error("SA rule set declares no annuity steps");
  return { employee: step.employee, employer: step.employer, scheme: "2024_law" };
}
