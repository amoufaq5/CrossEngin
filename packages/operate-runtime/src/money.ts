/**
 * Ledger money as exact integers.
 *
 * Every amount column a posting writes is `decimal(_, 3)` — three decimals, the widest minor unit a
 * circulating currency has (ADR-0528) — so the ledger's unit is the **thousandth** of its currency
 * and every sum, difference and conversion here is done in that unit as a `bigint`. What a figure is
 * rounded *to* is not the ledger unit but its own currency's minor unit (`currency-minor-units.ts`):
 * a KWD figure to the fils (one unit), a USD figure to the cent (ten units), a JPY figure to the yen
 * (a thousand units). That rounding step is a **quantum** — `quantumOfCurrency` — and every function
 * here that rounds takes one, required, so a rounding site cannot quietly fall back to cents.
 *
 * A value read from a record goes through `parseDecimal` (no double on the way in), and one written
 * goes out as `Number(units) / 1000`, which is the double whose shortest spelling is the decimal
 * itself while the units fit a double exactly (|amount| below 2^53 thousandths, about 9.0e12 — a
 * `NUMERIC(17, 3)` column reaches 1e14, so the top part of its range is not exact on the way out).
 */
import { currencyMinorUnits, MAX_SUPPORTED_MINOR_UNITS } from "./currency-minor-units.js";
import { type ExactDecimal, parseDecimal, quantizeDecimal, renderDecimal } from "./decimal.js";

/** The fraction digits every ledger amount column declares. */
export const LEDGER_MONEY_SCALE = 3;

const UNIT = 10n ** BigInt(LEDGER_MONEY_SCALE);

/**
 * The ledger units one step of a currency with `minorUnits` decimals is: 1 for three decimals, 10 for
 * two, 1000 for none. A minor unit finer than the ledger holds (four decimals) is clamped to one
 * ledger unit — the store rounds such a figure to three decimals whatever this answers.
 */
export function quantumOfMinorUnits(minorUnits: number): bigint {
  const digits = Math.max(
    0,
    Math.min(MAX_SUPPORTED_MINOR_UNITS, LEDGER_MONEY_SCALE) - Math.max(0, minorUnits),
  );
  return 10n ** BigInt(digits);
}

/** The ledger units one minor unit of `currency` is. */
export function quantumOfCurrency(currency: unknown): bigint {
  return quantumOfMinorUnits(currencyMinorUnits(currency));
}

/** `units` rounded half away from zero to a whole number of `quantum`. */
export function roundToQuantum(units: bigint, quantum: bigint): bigint {
  if (quantum <= 1n) return units;
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const q = abs / quantum;
  const r = abs % quantum;
  const rounded = (r * 2n >= quantum ? q + 1n : q) * quantum;
  return negative ? -rounded : rounded;
}

/** Whether `units` is a whole number of `quantum` — an amount its currency can carry. */
export function isWholeQuantum(units: bigint, quantum: bigint): boolean {
  return quantum <= 1n || units % quantum === 0n;
}

/** A value as exact ledger units (rounded half away from zero to three places), or null when it is no decimal. */
export function moneyUnits(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = parseDecimal(value);
  if (parsed === null) return null;
  const q = quantizeDecimal(parsed, LEDGER_MONEY_SCALE);
  return q.negative ? -q.units : q.units;
}

/**
 * Whether a value names an amount finer than the ledger's three decimals — which `moneyUnits` would
 * round. A reader that must not round silently asks this first.
 */
export function moneyFinerThanLedger(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  const parsed = parseDecimal(value);
  if (parsed === null || parsed.scale <= LEDGER_MONEY_SCALE) return false;
  return parsed.units % 10n ** BigInt(parsed.scale - LEDGER_MONEY_SCALE) !== 0n;
}

/** {@link moneyUnits}, with an absent or unreadable value as zero — the column default it stands for. */
export function unitsOf(value: unknown): bigint {
  return moneyUnits(value) ?? 0n;
}

/** Ledger units as the number a record carries; exact while |units| < 2^53 (see the module note). */
export function unitsToNumber(units: bigint): number {
  return Number(units) / Number(UNIT);
}

/**
 * Ledger units as canonical decimal text. With `minorUnits`, at that many decimals when the value is
 * a whole number of them (`-12.300` → `-12.30` for two); otherwise at two decimals when the value is a
 * whole cent and at three when it is not — which is how a message names an amount whose currency it
 * does not have in hand, and keeps every two-decimal amount spelled as it always was.
 */
export function renderMoney(units: bigint, minorUnits?: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const want =
    minorUnits !== undefined
      ? Math.max(0, Math.min(LEDGER_MONEY_SCALE, minorUnits))
      : abs % 10n === 0n
        ? 2
        : LEDGER_MONEY_SCALE;
  const drop = BigInt(LEDGER_MONEY_SCALE - want);
  const step = 10n ** drop;
  if (abs % step !== 0n) {
    return renderDecimal({ negative, units: abs, scale: LEDGER_MONEY_SCALE });
  }
  return renderDecimal({ negative, units: abs / step, scale: want });
}

/** Ledger units as an exact decimal. */
export function unitsToDecimal(units: bigint): ExactDecimal {
  const negative = units < 0n;
  return { negative, units: negative ? -units : units, scale: LEDGER_MONEY_SCALE };
}

/** An exact decimal rounded to ledger units, half away from zero. */
export function decimalToUnits(d: ExactDecimal): bigint {
  const q = quantizeDecimal(d, LEDGER_MONEY_SCALE);
  return q.negative ? -q.units : q.units;
}

/** The rate a functional-currency posting carries. */
export const RATE_ONE: ExactDecimal = { negative: false, units: 1n, scale: 0 };

/** A strictly positive exchange rate, or null. */
export function positiveRate(value: unknown): ExactDecimal | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = parseDecimal(value);
  if (parsed === null || parsed.negative || parsed.units === 0n) return null;
  return parsed;
}

export function isRateOne(rate: ExactDecimal): boolean {
  return !rate.negative && rate.units === 10n ** BigInt(rate.scale);
}

/** A rate as the value a `fx_rate` column is written with: `1` for the identity, else its exact text. */
export function rateWire(rate: ExactDecimal): number | string {
  return isRateOne(rate) ? 1 : renderDecimal(rate);
}

/**
 * `units × rate`, rounded half away from zero to a whole number of `quantum` — the minor unit of the
 * currency the result is in, which for a conversion is the functional currency.
 */
export function convertUnits(units: bigint, rate: ExactDecimal, quantum: bigint): bigint {
  if (isRateOne(rate)) return units;
  const negative = units < 0n !== rate.negative;
  const abs = (units < 0n ? -units : units) * rate.units;
  const divisor = 10n ** BigInt(rate.scale) * quantum;
  const q = abs / divisor;
  const r = abs % divisor;
  const rounded = (r * 2n >= divisor ? q + 1n : q) * quantum;
  return negative ? -rounded : rounded;
}

/** One side of a line in ledger units: what it debits and what it credits. */
export interface UnitPair {
  readonly d: bigint;
  readonly c: bigint;
}

/**
 * The functional amounts of a set of lines that balance in their own currency, at one rate, such
 * that **the functional amounts balance too and every one of them is a rounding of its exact
 * product** — the two properties `journalPostingGuard` checks and that rounding each line on its own
 * does not give: three lines of 33.33 at 1.5 round to 50.00 each against a 100.00 they balance, so
 * the functional legs come out 150.00 against 149.99 or 150.01.
 *
 * Rounded to `quantum`, the functional currency's minor unit in ledger units (ADR-0528).
 *
 * Each line starts at its nearest rounding; while the legs disagree, the line whose move to its
 * *other* rounding costs the least extra error is moved, at most once each. That always closes:
 * the exact products balance (one rate, balanced amounts), so the floors and the ceilings bracket a
 * balanced choice. Largest remainder, for the same reason an apportionment uses it.
 */
export function convertBalanced(
  lines: readonly UnitPair[],
  rate: ExactDecimal,
  quantum: bigint,
): UnitPair[] {
  if (isRateOne(rate)) return lines.map((l) => ({ d: l.d, c: l.c }));
  // Worked in whole quanta of the functional currency: a step is one of its minor units, so the
  // result is a whole number of them and the move below changes a leg by exactly one minor unit.
  const divisor = 10n ** BigInt(rate.scale) * quantum;
  const rateUnits = rate.units;
  interface Leg {
    value: bigint;
    floor: bigint;
    remainder: bigint;
    moved: boolean;
  }
  const leg = (amount: bigint): Leg => {
    const product = amount * rateUnits;
    // `bigint` division truncates toward zero, so a negative product needs the floor taken by hand:
    // otherwise its "floor" is a ceiling, its remainder is negative, and a move can step a leg away
    // from its exact product instead of to its other rounding.
    let floor = product / divisor;
    let remainder = product % divisor;
    if (remainder < 0n) {
      floor -= 1n;
      remainder += divisor;
    }
    // Half away from zero, `convertUnits`' rule: a positive half rounds up and a negative half
    // rounds down. `remainder * 2n >= divisor` alone rounded every half up, so a negative half went
    // toward +∞ — −0.5 to 0 where `convertUnits` answers −1 — and the two helpers disagreed by a
    // cent on exactly the values a reversal or a refund feeds them.
    const twice = remainder * 2n;
    const nearest = twice > divisor || (twice === divisor && product >= 0n) ? floor + 1n : floor;
    return { value: nearest, floor, remainder, moved: false };
  };
  const debits = lines.map((l) => leg(l.d));
  const credits = lines.map((l) => leg(l.c));
  const total = (legs: readonly Leg[]): bigint => legs.reduce((a, l) => a + l.value, 0n);
  let gap = total(debits) - total(credits);
  // Each move changes one leg by one unit toward its other rounding. Its cost is how much further
  // from the exact product that leaves it: (2r − 1) for a leg rounded up and moved down, (1 − 2r)
  // for one rounded down and moved up, in units of `divisor`.
  while (gap !== 0n) {
    let best: { leg: Leg; delta: bigint; cost: bigint } | null = null;
    const consider = (l: Leg, delta: bigint): void => {
      if (l.moved || l.remainder === 0n) return;
      const roundedUp = l.value === l.floor + 1n;
      if (delta < 0n && !roundedUp) return;
      if (delta > 0n && roundedUp) return;
      const cost = roundedUp ? 2n * l.remainder - divisor : divisor - 2n * l.remainder;
      if (best === null || cost < best.cost) best = { leg: l, delta, cost };
    };
    // A surplus of debits is closed by lowering a debit or raising a credit, and the reverse.
    for (const l of debits) consider(l, gap > 0n ? -1n : 1n);
    for (const l of credits) consider(l, gap > 0n ? 1n : -1n);
    const chosen = best as { leg: Leg; delta: bigint } | null;
    if (chosen === null) throw new Error("functional amounts cannot be balanced at this rate");
    chosen.leg.value += chosen.delta;
    chosen.leg.moved = true;
    gap = total(debits) - total(credits);
  }
  return lines.map((_, i) => ({ d: debits[i]!.value * quantum, c: credits[i]!.value * quantum }));
}
