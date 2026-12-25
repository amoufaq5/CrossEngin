import type { PayFrequency, RuleSetDescriptor } from "../contract.js";
import type { GbTaxRegime } from "./gb-tax-code.js";

/**
 * GB figures for the 2026-27 tax year (6 April 2026 – 5 April 2027). Every figure here was read
 * from the official page named in {@link GB_2026_27_RULE_SET}'s sources. Money in pence, rates in
 * basis points (1 bp = 0.01 %), so 20 % is 2000 and 1.85 % is 185.
 */

/** PAYE rate bands in the shape of the spec's Appendices A–C: rates R1..Rm and cumulative bandwidths C1..C(m-1). */
export interface PayeBandSchedule {
  /** Rates in basis points, lowest first. */
  readonly ratesBp: readonly number[];
  /** Cumulative annual bandwidths in whole pounds; one fewer than the rates. */
  readonly cumulativeBandwidthsPounds: readonly number[];
  /** 0-based index of the basic rate (the spec's G pointer minus one). BR taxes at it, D0 at the next. */
  readonly basicIndex: number;
}

export interface GbPayeRules {
  readonly schedules: Readonly<Record<GbTaxRegime, PayeBandSchedule>>;
  /** The overriding regulatory limit, as basis points of the period's pay. */
  readonly maxRateBp: number;
}

/**
 * Appendix A (England and Northern Ireland), B (Scotland) and C (Wales) of the Specification for
 * PAYE Tax Table Routines version 24.0. The 10 % first rate with a zero bandwidth is the spec's
 * own placeholder (the starting rate for savings), kept so that the formulae line up with HMRC's.
 */
export const GB_2026_27_PAYE: GbPayeRules = {
  schedules: {
    rUK: {
      ratesBp: [1000, 2000, 4000, 4500],
      cumulativeBandwidthsPounds: [0, 37_700, 125_140],
      basicIndex: 1,
    },
    wales: {
      ratesBp: [1000, 2000, 4000, 4500],
      cumulativeBandwidthsPounds: [0, 37_700, 125_140],
      basicIndex: 1,
    },
    scotland: {
      ratesBp: [1900, 2000, 2100, 4200, 4500, 4800],
      cumulativeBandwidthsPounds: [3_967, 16_956, 31_092, 62_430, 125_140],
      basicIndex: 1,
    },
  },
  maxRateBp: 5000,
};

/** Class 1 thresholds for one earnings period, in pence (HMRC NI guidance for software developers 2026-27, 9.2). */
export interface NicThresholds {
  readonly st: number;
  readonly lel: number;
  readonly pt: number;
  /** Freeport / Investment Zone upper secondary threshold. */
  readonly fust: number;
  /** Upper earnings limit; UST, AUST and VUST are the same figure in 2026-27. */
  readonly uel: number;
}

const pounds = (n: number): number => n * 100;

/** Published per-period thresholds. The derivation rule that produces them is tested against this table. */
export const GB_2026_27_NIC_THRESHOLDS: Readonly<Record<PayFrequency, NicThresholds>> = {
  weekly: {
    st: pounds(96),
    lel: pounds(129),
    pt: pounds(242),
    fust: pounds(481),
    uel: pounds(967),
  },
  fortnightly: {
    st: pounds(193),
    lel: pounds(258),
    pt: pounds(484),
    fust: pounds(962),
    uel: pounds(1_934),
  },
  four_weekly: {
    st: pounds(385),
    lel: pounds(516),
    pt: pounds(967),
    fust: pounds(1_924),
    uel: pounds(3_867),
  },
  monthly: {
    st: pounds(417),
    lel: pounds(559),
    pt: pounds(1_048),
    fust: pounds(2_083),
    uel: pounds(4_189),
  },
};

/** Annual Class 1 thresholds, pounds. */
export const GB_2026_27_NIC_ANNUAL = {
  st: 5_000,
  lel: 6_708,
  pt: 12_570,
  fust: 25_000,
  uel: 50_270,
} as const;

export const NI_CATEGORIES = [
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "H",
  "I",
  "J",
  "K",
  "L",
  "M",
  "N",
  "S",
  "V",
  "X",
  "Z",
] as const;
export type NiCategory = (typeof NI_CATEGORIES)[number];

export interface NicCategoryRates {
  /** Employee rate on earnings above PT up to and including UEL. */
  readonly employeeMainBp: number;
  /** Employee rate on earnings above UEL. */
  readonly employeeUpperBp: number;
  /** Employer rate on earnings above ST up to and including FUST (bands D in HMRC's guidance). */
  readonly employerToFustBp: number;
  /** Employer rate on earnings above FUST up to and including UEL / UST / AUST / VUST. */
  readonly employerToUelBp: number;
  /** Employer rate on earnings above UEL. */
  readonly employerAboveUelBp: number;
}

const rates = (main: number, upper: number, d: number, e: number, f: number): NicCategoryRates => ({
  employeeMainBp: main,
  employeeUpperBp: upper,
  employerToFustBp: d,
  employerToUelBp: e,
  employerAboveUelBp: f,
});

/**
 * Rates by category letter from "Rates and thresholds for employers 2026 to 2027". X is the
 * letter for an employee who does not pay National Insurance (an under-16, for example); GOV.UK's
 * category-letter page describes it and the employer pays nothing either.
 */
export const GB_2026_27_NIC_RATES: Readonly<Record<NiCategory, NicCategoryRates>> = {
  A: rates(800, 200, 1500, 1500, 1500),
  B: rates(185, 200, 1500, 1500, 1500),
  C: rates(0, 0, 1500, 1500, 1500),
  D: rates(200, 200, 0, 1500, 1500),
  E: rates(185, 200, 0, 1500, 1500),
  F: rates(800, 200, 0, 1500, 1500),
  H: rates(800, 200, 0, 0, 1500),
  I: rates(185, 200, 0, 1500, 1500),
  J: rates(200, 200, 1500, 1500, 1500),
  K: rates(0, 0, 0, 1500, 1500),
  L: rates(200, 200, 0, 1500, 1500),
  M: rates(800, 200, 0, 0, 1500),
  N: rates(800, 200, 0, 1500, 1500),
  S: rates(0, 0, 0, 1500, 1500),
  V: rates(800, 200, 0, 0, 1500),
  X: rates(0, 0, 0, 0, 0),
  Z: rates(200, 200, 0, 0, 1500),
};

export const STUDENT_LOAN_PLANS = ["plan1", "plan2", "plan4", "plan5"] as const;
export type StudentLoanPlan = (typeof STUDENT_LOAN_PLANS)[number];

/** Annual repayment thresholds, pounds, and the recovery rates (collection of student loans from 6 April 2026). */
export const GB_2026_27_STUDENT_LOANS = {
  thresholdsPounds: { plan1: 26_900, plan2: 29_385, plan4: 33_795, plan5: 25_000 } as Readonly<
    Record<StudentLoanPlan, number>
  >,
  postgraduateThresholdPounds: 21_000,
  planRate: "0.09",
  postgraduateRate: "0.06",
} as const;

/**
 * Automatic-enrolment qualifying earnings band per pay reference period (The Pensions Regulator,
 * 2026-2027 earnings thresholds), pence. These are set figures, not a formula: the monthly upper
 * limit rounds down and the weekly one rounds up, so they are tabulated rather than derived.
 */
export const GB_2026_27_QUALIFYING_EARNINGS: Readonly<
  Record<PayFrequency, { lower: number; upper: number }>
> = {
  weekly: { lower: pounds(120), upper: pounds(967) },
  fortnightly: { lower: pounds(240), upper: pounds(1_934) },
  four_weekly: { lower: pounds(480), upper: pounds(3_867) },
  monthly: { lower: pounds(520), upper: pounds(4_189) },
};

/** Statutory minimum contributions on qualifying earnings: 8 % in total, of which at least 3 % from the employer. */
export const GB_PENSION_MINIMUM = { totalPct: "8", employerPct: "3" } as const;

/** Basic-rate relief a relief-at-source scheme claims from HMRC on the member's behalf (20 %), as a rate kept by the member. */
export const GB_RELIEF_AT_SOURCE_NET_RATE = "0.8";

export const GB_TAX_YEAR_2026_27 = {
  label: "2026-27",
  start: "2026-04-06",
  end: "2027-04-05",
} as const;

export const GB_2026_27_RULE_SET: RuleSetDescriptor = {
  id: "GB-2026-27",
  jurisdiction: "GB",
  effectiveFrom: GB_TAX_YEAR_2026_27.start,
  effectiveTo: GB_TAX_YEAR_2026_27.end,
  sources: [
    {
      title: "HMRC: Rates and thresholds for employers 2026 to 2027",
      url: "https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027",
    },
    {
      title: "HMRC: Specification for PAYE Tax Table Routines, version 24.0 (February 2026)",
      url: "https://assets.publishing.service.gov.uk/media/698c9824bd090be481c2879a/PAYErout-v24-0.odt",
    },
    {
      title: "HMRC: National Insurance guidance for software developers 2026 to 2027, v1.1",
      url: "https://assets.publishing.service.gov.uk/media/6a3bc1fe4c7605ab567238ff/NI-Guidance-2026-27_v1.1.odt",
    },
    {
      title: "GOV.UK: National Insurance category letters",
      url: "https://www.gov.uk/national-insurance-rates-letters/category-letters",
    },
    {
      title:
        "HMRC: Collection of student loans from 6 April 2026 (payroll technical specification)",
      url: "https://www.gov.uk/government/publications/payroll-technical-specifications-student-loans/collection-of-student-loans-from-6-april-2026",
    },
    {
      title: "HMRC: Special rules for student loans",
      url: "https://www.gov.uk/guidance/special-rules-for-student-loans",
    },
    {
      title: "The Pensions Regulator: Earnings thresholds (2026-2027)",
      url: "https://www.thepensionsregulator.gov.uk/employers/new-employers/im-an-employer-who-has-to-provide-a-pension/declare-your-compliance/ongoing-duties-for-employers/earnings-thresholds",
    },
    {
      title:
        "nidirect: Employer and government payments to workplace pensions (minimum contributions)",
      url: "https://www.nidirect.gov.uk/articles/employer-and-government-payments-workplace-pensions",
    },
    {
      title:
        "HMRC: Real Time Information internet submissions 2026 to 2027 technical specifications (RIM 2027 v1.0, FPS schema)",
      url: "https://www.gov.uk/government/publications/real-time-information-internet-submissions-2026-to-2027-technical-specifications",
    },
    {
      title: "HSBC: Bacs Standard 18 Message Implementation Guide (February 2022)",
      url: "https://www.hsbcnet.com/-/media/hsbcnet/client-transition/bacs-standard-18-mig-feb-2022.pdf",
    },
    {
      title: "Scottish Government: Scottish Income Tax rates and bands 2026 to 2027",
      url: "https://www.gov.scot/publications/scottish-income-tax-rates-and-bands/pages/2026-to-2027/",
    },
  ],
  verified: true,
  notes:
    "Income tax rates and bands (England and Northern Ireland, Scotland, Wales), the PAYE routines and " +
    "the 50% regulatory limit, Class 1 thresholds and rates for every category letter, student and " +
    "postgraduate loan thresholds and rates, and the automatic-enrolment qualifying earnings band were " +
    "each checked against the official source named. Rounding of pension contributions is not set by " +
    "statute; this module rounds each to the nearest penny, half up. Directors' NICs use the annual or " +
    "pro-rata annual earnings period of section 6 of the NI guidance (the standard method; the alternative " +
    "arrangements are not implemented), checked against its worked examples 5 and 6. The Bacs Standard 18 file " +
    "and the RTI Full Payment Submission are documents to download (ADR-0618); nothing is submitted to HMRC " +
    "or a bank, and no EPS is built.",
};
