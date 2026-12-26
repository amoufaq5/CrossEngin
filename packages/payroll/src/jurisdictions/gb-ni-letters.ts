import { sumMinor } from "../contract.js";
import { roundNic, type FpsNicBands } from "./gb-nic.js";
import {
  NI_CATEGORIES,
  type NiCategory,
  type NicCategoryRates,
  type NicThresholds,
} from "./gb-rules.js";

/**
 * Class 1 NI figures kept per category letter (ADR-0625). An RTI Full Payment Submission reports a
 * block of NI figures for every letter the employee was on in the tax year (`NIlettersAndValues`,
 * up to four, each letter once), so a change of letter mid-year needs the figures to date under each
 * letter, not one total.
 *
 * Year-to-date keys, pence (the letter is the HMRC category letter, upper case):
 *   ni_letter_<L>_earnings, ni_letter_<L>_employee, ni_letter_<L>_employer,
 *   ni_letter_<L>_at_lel, ni_letter_<L>_lel_to_pt, ni_letter_<L>_pt_to_uel.
 * A director's figures in their earnings period are kept the same way under `director_ni_letter_<L>_`
 * with one more key, `director_ni_letter_<L>_order`: the tax period the letter was first used in the
 * directorship, which orders the letters when NICs are stacked over a change of letter.
 *
 * A split is **known** when the letters' figures add up to the totals the payslip carries
 * (`ni_earnings`, `ni_employee`, `ni_employer`; for a director `director_ni_*`). Figures carried from
 * a payslip calculated before letters were kept do not add up, and nothing is guessed: the split
 * stays unknown for the rest of that tax year.
 */

export interface LetterFigures {
  readonly earnings: number;
  readonly employee: number;
  readonly employer: number;
  readonly atLel: number;
  readonly lelToPt: number;
  readonly ptToUel: number;
}

const LETTER_KEYS = {
  earnings: "earnings",
  employee: "employee",
  employer: "employer",
  atLel: "at_lel",
  lelToPt: "lel_to_pt",
  ptToUel: "pt_to_uel",
} as const satisfies Record<keyof LetterFigures, string>;

export const ZERO_LETTER_FIGURES: LetterFigures = Object.freeze({
  earnings: 0,
  employee: 0,
  employer: 0,
  atLel: 0,
  lelToPt: 0,
  ptToUel: 0,
});

export type LetterPrefix = "ni_letter_" | "director_ni_letter_";

export function letterKey(
  prefix: LetterPrefix,
  letter: string,
  field: keyof LetterFigures,
): string {
  return `${prefix}${letter}_${LETTER_KEYS[field]}`;
}

export function letterOrderKey(letter: string): string {
  return `director_ni_letter_${letter}_order`;
}

/** The letters with any figure stored under `prefix`, in HMRC's letter order. */
export function lettersPresent(
  ytd: Readonly<Record<string, number>>,
  prefix: LetterPrefix,
): NiCategory[] {
  return NI_CATEGORIES.filter((l) =>
    (Object.keys(LETTER_KEYS) as (keyof LetterFigures)[]).some(
      (f) => ytd[letterKey(prefix, l, f)] !== undefined,
    ),
  );
}

export function readLetterFigures(
  ytd: Readonly<Record<string, number>>,
  prefix: LetterPrefix,
  letter: string,
): LetterFigures {
  const v = (f: keyof LetterFigures): number => ytd[letterKey(prefix, letter, f)] ?? 0;
  return {
    earnings: v("earnings"),
    employee: v("employee"),
    employer: v("employer"),
    atLel: v("atLel"),
    lelToPt: v("lelToPt"),
    ptToUel: v("ptToUel"),
  };
}

export function writeLetterFigures(
  figures: Record<string, number>,
  prefix: LetterPrefix,
  letter: string,
  value: LetterFigures,
): void {
  for (const f of Object.keys(LETTER_KEYS) as (keyof LetterFigures)[]) {
    figures[letterKey(prefix, letter, f)] = value[f];
  }
}

export function addLetterFigures(a: LetterFigures, b: LetterFigures): LetterFigures {
  return {
    earnings: sumMinor([a.earnings, b.earnings]),
    employee: sumMinor([a.employee, b.employee]),
    employer: sumMinor([a.employer, b.employer]),
    atLel: sumMinor([a.atLel, b.atLel]),
    lelToPt: sumMinor([a.lelToPt, b.lelToPt]),
    ptToUel: sumMinor([a.ptToUel, b.ptToUel]),
  };
}

/**
 * Whether the letters under `prefix` account exactly for the totals. Nothing earned, paid or
 * charged yet is a known (empty) split.
 */
export function letterSplitKnown(
  ytd: Readonly<Record<string, number>>,
  prefix: LetterPrefix,
  totals: { readonly earnings: string; readonly employee: string; readonly employer: string },
): boolean {
  const letters = lettersPresent(ytd, prefix);
  const sum = (f: keyof LetterFigures): number =>
    sumMinor(letters.map((l) => readLetterFigures(ytd, prefix, l)[f]));
  return (
    sum("earnings") === (ytd[totals.earnings] ?? 0) &&
    sum("employee") === (ytd[totals.employee] ?? 0) &&
    sum("employer") === (ytd[totals.employer] ?? 0)
  );
}

/** Reduced-rate letters for married women; NICs on their earnings are worked out first (CA44 57). */
const REDUCED_RATE_FIRST = new Set<string>(["B", "E", "I"]);

export interface StackSegment {
  readonly letter: NiCategory;
  readonly earnings: number;
  /** Tax period the letter was first used in; orders letters after the reduced-rate ones. */
  readonly order: number;
}

export interface StackedLetter {
  readonly letter: NiCategory;
  readonly earnings: number;
  readonly employee: number;
  readonly employer: number;
  readonly bands: FpsNicBands;
}

/**
 * A director's NICs due to date on earnings under several letters (HMRC CA44 2026-27, paragraph 57):
 * earnings before and after a change of letter are added together, and NICs are worked out by the
 * exact percentage method on the total, giving priority first to earnings under the reduced-rate
 * letters B, E and I, then to the other letters in the order they were used. Each letter's earnings
 * occupy the next slice of the earnings period, and that slice's NICs are charged at that letter's
 * rates, each letter's employee and employer totals rounded separately as HMRC's example does.
 *
 * With one letter this is exactly {@link calculateNic} and {@link fpsNicBands} on the total.
 */
export function stackDirectorNic(
  segments: readonly StackSegment[],
  t: NicThresholds,
  ratesOf: (letter: NiCategory) => NicCategoryRates,
): StackedLetter[] {
  const ordered = [...segments].sort((a, b) => {
    const ra = REDUCED_RATE_FIRST.has(a.letter) ? 0 : 1;
    const rb = REDUCED_RATE_FIRST.has(b.letter) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    if (a.order !== b.order) return a.order - b.order;
    return NI_CATEGORIES.indexOf(a.letter) - NI_CATEGORIES.indexOf(b.letter);
  });
  const out: StackedLetter[] = [];
  let lo = 0;
  for (const seg of ordered) {
    const e = Math.max(0, seg.earnings);
    const hi = sumMinor([lo, e]);
    const span = (from: number, to: number): number =>
      Math.max(0, Math.min(hi, to) - Math.max(lo, from));
    const r = ratesOf(seg.letter);
    const stToFust = span(t.st, t.fust);
    const ptToFust = span(t.pt, t.fust);
    const fustToUel = span(t.fust, t.uel);
    const aboveUel = span(t.uel, Number.MAX_SAFE_INTEGER);
    const employee =
      roundNic([[ptToFust + fustToUel, r.employeeMainBp]]) +
      roundNic([[aboveUel, r.employeeUpperBp]]);
    const employer =
      roundNic([
        [stToFust, r.employerToFustBp],
        [fustToUel, r.employerToUelBp],
      ]) + roundNic([[aboveUel, r.employerAboveUelBp]]);
    out.push({
      letter: seg.letter,
      earnings: e,
      employee,
      employer,
      bands: {
        atLel: lo < t.lel && hi >= t.lel ? t.lel : 0,
        lelToPt: span(t.lel, t.pt),
        ptToUel: span(t.pt, t.uel),
      },
    });
    lo = hi;
  }
  return out;
}
