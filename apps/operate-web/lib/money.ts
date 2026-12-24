/**
 * Exact money arithmetic for the browser.
 *
 * A ledger amount arrives as a canonical decimal string (or, from a report, a JS number), and the
 * sums this app shows are sums of those. Adding them as doubles is wrong in the last unit at the
 * top of a `NUMERIC(17, 3)` column and, more commonly, makes a balance check need a tolerance — so
 * they are added here as integer thousandths, which is what the server's `money.ts` does too: every
 * money column is stored to three decimals so a KWD fils fits (ADR-0528).
 */

/** Fraction digits every ledger amount column declares. */
export const LEDGER_MONEY_SCALE = 3;

const UNIT = 10n ** BigInt(LEDGER_MONEY_SCALE);

/** A money value as exact ledger units (rounded half away from zero), or null when it is not a decimal. */
export function moneyUnits(value: unknown): bigint | null {
  const text =
    typeof value === "string"
      ? value.trim()
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : "";
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (m === null) return null;
  const [, sign, whole, frac = ""] = m;
  const padded = frac.padEnd(LEDGER_MONEY_SCALE + 1, "0");
  let units = BigInt(whole!) * UNIT + BigInt(padded.slice(0, LEDGER_MONEY_SCALE) || "0");
  // Half away from zero: the first dropped digit decides, as NUMERIC(_, 3) does.
  if (Number(padded[LEDGER_MONEY_SCALE]) >= 5) units += 1n;
  return sign === "-" && units !== 0n ? -units : units;
}

/**
 * Ledger units as canonical decimal text: two places for a whole cent (`-12.30`), three otherwise
 * (`1.234`) — the server's `renderMoney` rule, so a two-decimal amount reads exactly as it always did.
 */
export function unitsText(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const places = abs % 10n === 0n ? 2 : LEDGER_MONEY_SCALE;
  const scaled = (places === 2 ? abs / 10n : abs).toString().padStart(places + 1, "0");
  const text = `${scaled.slice(0, scaled.length - places)}.${scaled.slice(scaled.length - places)}`;
  return negative ? `-${text}` : text;
}

/** The exact sum of money values; an unreadable value is skipped, as a blank column is. */
export function sumMoney(values: Iterable<unknown>): bigint {
  let total = 0n;
  for (const v of values) total += moneyUnits(v) ?? 0n;
  return total;
}
