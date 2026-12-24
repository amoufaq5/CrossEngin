import { describe, expect, it } from "vitest";

import { multiplyDecimal, parseDecimal, withinOneUnitAtScale } from "./decimal.js";
import {
  convertBalanced,
  convertUnits,
  isRateOne,
  isWholeQuantum,
  moneyFinerThanLedger,
  moneyUnits,
  positiveRate,
  quantumOfCurrency,
  quantumOfMinorUnits,
  RATE_ONE,
  rateWire,
  renderMoney,
  roundToQuantum,
  unitsOf,
  unitsToDecimal,
  unitsToNumber,
} from "./money.js";

describe("moneyUnits", () => {
  it("reads strings, numbers and bigints as exact thousandths (ADR-0528)", () => {
    expect(moneyUnits("12.30")).toBe(12300n);
    expect(moneyUnits(12.3)).toBe(12300n);
    expect(moneyUnits("-0.01")).toBe(-10n);
    expect(moneyUnits("1.234")).toBe(1234n);
    expect(moneyUnits(5n)).toBe(5000n);
  });

  it("rounds a fourth decimal half away from zero, as NUMERIC(_, 3) does — and says it would", () => {
    expect(moneyUnits("0.0005")).toBe(1n);
    expect(moneyUnits("-0.0005")).toBe(-1n);
    expect(moneyUnits("0.00049")).toBe(0n);
    expect(moneyFinerThanLedger("0.0005")).toBe(true);
    expect(moneyFinerThanLedger("1.2340")).toBe(false);
    expect(moneyFinerThanLedger("1.234")).toBe(false);
  });

  it("answers null for what is not a decimal, and unitsOf makes that zero", () => {
    for (const v of [null, undefined, "", "abc", Number.NaN, {}]) {
      expect(moneyUnits(v)).toBeNull();
      expect(unitsOf(v)).toBe(0n);
    }
  });

  it("keeps the last fils of a NUMERIC(17, 3) amount a double sum loses", () => {
    expect(moneyUnits("99999999999999.999")).toBe(99999999999999999n);
    expect(renderMoney(99999999999999999n)).toBe("99999999999999.999");
  });
});

describe("unitsToNumber and renderMoney", () => {
  it("spell the units exactly", () => {
    expect(unitsToNumber(12300n)).toBe(12.3);
    expect(unitsToNumber(-10n)).toBe(-0.01);
    expect(unitsToNumber(-1n)).toBe(-0.001);
  });

  it("renders a whole cent at two places and a fils at three, with no currency in hand", () => {
    expect(renderMoney(-12300n)).toBe("-12.30");
    expect(renderMoney(0n)).toBe("0.00");
    expect(renderMoney(1234n)).toBe("1.234");
  });

  it("renders at a currency's minor unit when given one, and never drops a digit that is not zero", () => {
    expect(renderMoney(1500n, 3)).toBe("1.500");
    expect(renderMoney(1500n, 2)).toBe("1.50");
    expect(renderMoney(1500000n, 0)).toBe("1500");
    expect(renderMoney(1234n, 2)).toBe("1.234");
  });
});

describe("rates", () => {
  it("admits only a strictly positive rate", () => {
    expect(positiveRate("1.1")).not.toBeNull();
    for (const v of ["0", "-1.1", "", null, undefined, "x"]) expect(positiveRate(v)).toBeNull();
  });

  it("writes the identity as 1 and any other rate as its exact text", () => {
    expect(rateWire(RATE_ONE)).toBe(1);
    expect(rateWire(positiveRate("1.0000000000")!)).toBe(1);
    expect(isRateOne(positiveRate("1.0000000000")!)).toBe(true);
    expect(rateWire(positiveRate("1.1000000000")!)).toBe("1.1000000000");
  });

  it("converts at a rate, rounding the product half away from zero to the target's minor unit", () => {
    const usd = quantumOfCurrency("USD");
    expect(convertUnits(100000n, positiveRate("1.1")!, usd)).toBe(110000n);
    expect(convertUnits(33330n, positiveRate("1.5")!, usd)).toBe(50000n); // 49.995 → 50.00
    expect(convertUnits(-33330n, positiveRate("1.5")!, usd)).toBe(-50000n);
    // The same product into KWD keeps its fils, and into JPY is a whole yen.
    expect(convertUnits(33330n, positiveRate("1.5")!, quantumOfCurrency("KWD"))).toBe(49995n);
    expect(convertUnits(33330n, positiveRate("1.5")!, quantumOfCurrency("JPY"))).toBe(50000n);
    expect(convertUnits(33330n, positiveRate("0.0149")!, quantumOfCurrency("JPY"))).toBe(0n);
    expect(convertUnits(1000000n, positiveRate("0.3075")!, quantumOfCurrency("KWD"))).toBe(307500n);
  });
});

describe("convertBalanced", () => {
  const sound = (lines: { d: bigint; c: bigint }[], rate: string, places = 2): void => {
    const r = positiveRate(rate)!;
    const quantum = quantumOfMinorUnits(places);
    const out = convertBalanced(lines, r, quantum);
    expect(out.reduce((a, l) => a + l.d, 0n)).toBe(out.reduce((a, l) => a + l.c, 0n));
    out.forEach((l, i) => {
      for (const side of ["d", "c"] as const) {
        expect(isWholeQuantum(l[side], quantum), `${String(i)}${side} whole`).toBe(true);
        const exact = multiplyDecimal(unitsToDecimal(lines[i]![side]), r);
        expect(
          withinOneUnitAtScale(unitsToDecimal(l[side]), exact, places),
          `${String(i)}${side}`,
        ).toBe(true);
      }
    });
  };

  it("balances three lines whose roundings do not", () => {
    // 33.33 × 1.5 = 49.995 → 50.00 each, against 99.99 × 1.5 = 149.985 → 149.99.
    const lines = [
      { d: 99990n, c: 0n },
      { d: 0n, c: 33330n },
      { d: 0n, c: 33330n },
      { d: 0n, c: 33330n },
    ];
    const usd = quantumOfCurrency("USD");
    const naive = lines.map((l) => ({
      d: convertUnits(l.d, positiveRate("1.5")!, usd),
      c: convertUnits(l.c, positiveRate("1.5")!, usd),
    }));
    expect(naive.reduce((a, l) => a + l.d - l.c, 0n)).not.toBe(0n);
    sound(lines, "1.5");
    // Into KWD the products are exact to the fils and nothing needs moving.
    sound(lines, "1.5", 3);
  });

  it("balances into a zero-decimal functional currency at a whole yen per line", () => {
    // KWD 33.333 × 3 against 99.999, at 496.4 JPY/KWD: each product rounds to a yen, the legs balance.
    sound(
      [
        { d: 99999n, c: 0n },
        { d: 0n, c: 33333n },
        { d: 0n, c: 33333n },
        { d: 0n, c: 33333n },
      ],
      "496.4",
      0,
    );
  });

  it("balances negative amounts by moving each leg to its other rounding, never past it", () => {
    // −33.33 × 1.5 = −49.995 and −99.99 × 1.5 = −149.985: with truncation standing in for the floor,
    // the move lands the credit at −149.97, a cent and a half from its product.
    sound(
      [
        { d: -33330n, c: 0n },
        { d: -33330n, c: 0n },
        { d: -33330n, c: 0n },
        { d: 0n, c: -99990n },
      ],
      "1.5",
    );
  });

  it("rounds a half away from zero on either sign, convertUnits' rule (ADR-0475)", () => {
    // −0.01 × 0.5 = −0.005: half away from zero is −0.01. The rule this replaced rounded every half
    // up, so a negative half went to 0.00 while `convertUnits` answered −0.01 for the same product.
    const half = positiveRate("0.5")!;
    const usd = quantumOfCurrency("USD");
    expect(convertUnits(-10n, half, usd)).toBe(-10n);
    expect(convertUnits(10n, half, usd)).toBe(10n);
    const out = convertBalanced(
      [
        { d: -10n, c: 0n },
        { d: 0n, c: -10n },
      ],
      half,
      usd,
    );
    expect(out).toEqual([
      { d: -10n, c: 0n },
      { d: 0n, c: -10n },
    ]);
    expect(
      convertBalanced(
        [
          { d: 10n, c: 0n },
          { d: 0n, c: 10n },
        ],
        half,
        usd,
      ),
    ).toEqual([
      { d: 10n, c: 0n },
      { d: 0n, c: 10n },
    ]);
    // Agreement on every half-unit product over a range, both signs and every quantum: each balanced
    // pair's legs are exactly what `convertUnits` gives the same amount.
    for (const quantum of [1n, 10n, 1000n]) {
      for (let a = -25n * quantum; a <= 25n * quantum; a += quantum) {
        const [line] = convertBalanced(
          [
            { d: a, c: 0n },
            { d: 0n, c: a },
          ],
          half,
          quantum,
        );
        expect(line!.d, `${String(a)}/${String(quantum)}`).toBe(convertUnits(a, half, quantum));
      }
    }
  });

  it("is the identity at rate 1", () => {
    const lines = [
      { d: 123n, c: 0n },
      { d: 0n, c: 123n },
    ];
    expect(convertBalanced(lines, RATE_ONE, quantumOfCurrency("USD"))).toEqual(lines);
  });

  it("balances every split of a sum at awkward rates", () => {
    const rates = ["1.0833333333", "0.0000123457", "137.4560000000", "0.9999999999", "3"];
    for (const rate of rates) {
      for (let n = 2; n <= 9; n += 1) {
        const parts = Array.from({ length: n }, (_, i) => BigInt(1 + ((i * 7919) % 997)));
        // In each currency's own minor unit: cents for USD, fils for KWD, yen for JPY.
        for (const [places, step] of [
          [2, 10n],
          [3, 1n],
          [0, 1000n],
        ] as const) {
          const scaled = parts.map((p) => p * step);
          const total = scaled.reduce((a, b) => a + b, 0n);
          sound([{ d: total, c: 0n }, ...scaled.map((p) => ({ d: 0n, c: p }))], rate, places);
        }
      }
    }
  });

  it("states the exact rate the guard reads", () => {
    expect(parseDecimal(rateWire(positiveRate("1.1000000000")!))).toEqual(
      positiveRate("1.1000000000"),
    );
  });
});

describe("minor-unit quanta (ADR-0528)", () => {
  it("is one ledger unit for a three-decimal currency, ten for two, a thousand for none", () => {
    expect(quantumOfCurrency("KWD")).toBe(1n);
    expect(quantumOfCurrency("bhd")).toBe(1n);
    expect(quantumOfCurrency("USD")).toBe(10n);
    expect(quantumOfCurrency("JPY")).toBe(1000n);
    // A code ISO does not list keeps two decimals; a four-decimal unit of account clamps to the ledger.
    expect(quantumOfCurrency("XBT")).toBe(10n);
    expect(quantumOfCurrency(undefined)).toBe(10n);
    expect(quantumOfCurrency("CLF")).toBe(1n);
  });

  it("rounds half away from zero to a quantum, on either sign", () => {
    expect(roundToQuantum(1005n, 10n)).toBe(1010n);
    expect(roundToQuantum(-1005n, 10n)).toBe(-1010n);
    expect(roundToQuantum(1004n, 10n)).toBe(1000n);
    expect(roundToQuantum(1500n, 1000n)).toBe(2000n);
    expect(roundToQuantum(1499n, 1000n)).toBe(1000n);
    expect(roundToQuantum(1234n, 1n)).toBe(1234n);
  });

  it("knows a fils is not a whole cent and a cent is not a whole yen", () => {
    expect(isWholeQuantum(moneyUnits("10.125")!, quantumOfCurrency("KWD"))).toBe(true);
    expect(isWholeQuantum(moneyUnits("10.125")!, quantumOfCurrency("USD"))).toBe(false);
    expect(isWholeQuantum(moneyUnits("10.50")!, quantumOfCurrency("JPY"))).toBe(false);
    expect(isWholeQuantum(moneyUnits("1050")!, quantumOfCurrency("JPY"))).toBe(true);
  });
});
