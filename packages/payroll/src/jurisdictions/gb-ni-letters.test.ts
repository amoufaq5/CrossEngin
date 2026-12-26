import { describe, expect, it } from "vitest";
import { GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS } from "./gb-director.js";
import {
  letterSplitKnown,
  lettersPresent,
  readLetterFigures,
  stackDirectorNic,
  writeLetterFigures,
} from "./gb-ni-letters.js";
import { calculateNic, fpsNicBands } from "./gb-nic.js";
import { GB_2026_27_NIC_RATES, GB_2026_27_NIC_THRESHOLDS, type NiCategory } from "./gb-rules.js";

const ratesOf = (l: NiCategory) => GB_2026_27_NIC_RATES[l];
const annual = GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS;
const pounds = (n: number): number => Math.round(n * 100);

function stack(...segments: [NiCategory, number, number][]) {
  return stackDirectorNic(
    segments.map(([letter, earnings, order]) => ({ letter, earnings: pounds(earnings), order })),
    annual,
    ratesOf,
  );
}

const view = (s: ReturnType<typeof stack>) =>
  Object.fromEntries(
    s.map((x) => [
      x.letter,
      {
        employee: x.employee,
        employer: x.employer,
        atLel: x.bands.atLel,
        lelToPt: x.bands.lelToPt,
        ptToUel: x.bands.ptToUel,
      },
    ]),
  );

describe("a director's NICs over a change of letter (HMRC CA44 2026-27, paragraphs 57 to 61)", () => {
  it("Mr Williams reaches 21: £12,000 under M, then £9,700 under A", () => {
    expect(view(stack(["M", 12_000, 1], ["A", 9_700, 5]))).toEqual({
      M: { employee: 0, employer: 0, atLel: pounds(6_708), lelToPt: pounds(5_292), ptToUel: 0 },
      A: {
        employee: pounds(730.4),
        employer: pounds(1_455),
        atLel: 0,
        lelToPt: pounds(570),
        ptToUel: pounds(9_130),
      },
    });
  });

  it("Mr Roberts reaches State Pension age: £12,000 under A, then £18,000 under C", () => {
    // CA44's FPS table prints 169 under C as £17,340; its own working gives £17,430 (£30,000 − £12,570).
    expect(view(stack(["A", 12_000, 1], ["C", 18_000, 5]))).toEqual({
      A: {
        employee: 0,
        employer: pounds(1_050),
        atLel: pounds(6_708),
        lelToPt: pounds(5_292),
        ptToUel: 0,
      },
      C: {
        employee: 0,
        employer: pounds(2_700),
        atLel: 0,
        lelToPt: pounds(570),
        ptToUel: pounds(17_430),
      },
    });
  });

  it("Mrs Brown revokes her election: £50,270 under B, then £8,000 under A", () => {
    expect(view(stack(["B", 50_270, 1], ["A", 8_000, 10]))).toEqual({
      B: {
        employee: pounds(697.45),
        employer: pounds(6_790.5),
        atLel: pounds(6_708),
        lelToPt: pounds(5_862),
        ptToUel: pounds(37_700),
      },
      A: { employee: pounds(160), employer: pounds(1_200), atLel: 0, lelToPt: 0, ptToUel: 0 },
    });
  });

  it("Mrs Cross divorces: £10,000 under B, then £20,000 under A", () => {
    expect(view(stack(["B", 10_000, 1], ["A", 20_000, 5]))).toEqual({
      B: {
        employee: 0,
        employer: pounds(750),
        atLel: pounds(6_708),
        lelToPt: pounds(3_292),
        ptToUel: 0,
      },
      A: {
        employee: pounds(1_394.4),
        employer: pounds(3_000),
        atLel: 0,
        lelToPt: pounds(2_570),
        ptToUel: pounds(17_430),
      },
    });
  });

  it("works out the reduced-rate letter first whenever it was used", () => {
    const later = view(stack(["A", 20_000, 1], ["B", 10_000, 5]));
    const first = view(stack(["B", 10_000, 1], ["A", 20_000, 5]));
    expect(later).toEqual(first);
  });

  it("is exactly the one-letter calculation when there is one letter", () => {
    for (const e of [
      0, 4_999.99, 5_000, 6_708, 12_570, 12_570.01, 25_000, 50_270, 50_270.01, 91_234.56,
    ]) {
      for (const letter of ["A", "M", "F", "B", "C", "X", "H"] as const) {
        const [only] = stackDirectorNic(
          [{ letter, earnings: pounds(e), order: 1 }],
          annual,
          ratesOf,
        );
        const nic = calculateNic(pounds(e), annual, ratesOf(letter));
        expect(only!.employee).toBe(nic.employeePence);
        expect(only!.employer).toBe(nic.employerPence);
        expect(only!.bands).toEqual(fpsNicBands(pounds(e), annual));
      }
    }
  });

  it("splits at period thresholds as well as annual ones", () => {
    const m = GB_2026_27_NIC_THRESHOLDS.monthly;
    const s = stackDirectorNic(
      [
        { letter: "A", earnings: 100_000, order: 1 },
        { letter: "M", earnings: 200_000, order: 2 },
      ],
      m,
      ratesOf,
    );
    expect(s.map((x) => x.bands.atLel)).toEqual([m.lel, 0]);
    expect(s[0]!.bands.lelToPt + s[1]!.bands.lelToPt).toBe(m.pt - m.lel);
  });
});

describe("figures kept per letter", () => {
  it("writes and reads a letter's six figures", () => {
    const f: Record<string, number> = {};
    writeLetterFigures(f, "ni_letter_", "A", {
      earnings: 1,
      employee: 2,
      employer: 3,
      atLel: 4,
      lelToPt: 5,
      ptToUel: 6,
    });
    expect(f).toEqual({
      ni_letter_A_earnings: 1,
      ni_letter_A_employee: 2,
      ni_letter_A_employer: 3,
      ni_letter_A_at_lel: 4,
      ni_letter_A_lel_to_pt: 5,
      ni_letter_A_pt_to_uel: 6,
    });
    expect(readLetterFigures(f, "ni_letter_", "A").ptToUel).toBe(6);
    expect(lettersPresent(f, "ni_letter_")).toEqual(["A"]);
    expect(lettersPresent(f, "director_ni_letter_")).toEqual([]);
  });

  const totals = { earnings: "ni_earnings", employee: "ni_employee", employer: "ni_employer" };

  it("knows a split that adds up to the totals, and an empty year", () => {
    expect(letterSplitKnown({}, "ni_letter_", totals)).toBe(true);
    expect(
      letterSplitKnown(
        {
          ni_earnings: 300,
          ni_employee: 30,
          ni_employer: 45,
          ni_letter_A_earnings: 100,
          ni_letter_A_employee: 10,
          ni_letter_A_employer: 15,
          ni_letter_M_earnings: 200,
          ni_letter_M_employee: 20,
          ni_letter_M_employer: 30,
        },
        "ni_letter_",
        totals,
      ),
    ).toBe(true);
  });

  it("does not know figures carried from before letters were kept", () => {
    expect(
      letterSplitKnown(
        { ni_earnings: 300, ni_employee: 30, ni_employer: 45 },
        "ni_letter_",
        totals,
      ),
    ).toBe(false);
  });
});
