/**
 * Exact decimal arithmetic for the amounts an e-invoice states.
 *
 * Every figure is an integer count of `10^-scale` units held in a bigint, so a VAT amount is the
 * product the specification describes and never a double that happens to round to it (ADR-0378's
 * finding was a wrong figure that balanced). Rounding is **half away from zero**, which for the
 * non-negative amounts an invoice carries is the "half-up" rule ZATCA's XML Implementation Standard
 * §10 prescribes ("123.4951 will be rounded to 123.50").
 */

export interface Dec {
  readonly units: bigint;
  readonly scale: number;
}

const DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;

/** A decimal from a string or a finite number; null when it is not a plain decimal numeral. */
export function parseDec(value: unknown): Dec | null {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    text = String(value);
    if (/e/i.test(text)) return null;
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    return null;
  }
  const m = DECIMAL_RE.exec(text);
  if (m === null) return null;
  const frac = m[3] ?? "";
  const units = BigInt(`${m[2] ?? "0"}${frac}`);
  return { units: m[1] === "-" ? -units : units, scale: frac.length };
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

function divRoundHalfAway(a: bigint, b: bigint): bigint {
  const negative = a < 0n !== b < 0n;
  const aa = a < 0n ? -a : a;
  const bb = b < 0n ? -b : b;
  const q = aa / bb;
  const r = aa % bb;
  const rounded = r * 2n >= bb ? q + 1n : q;
  return negative ? -rounded : rounded;
}

/** `d` at `scale`, rounding half away from zero when the scale shrinks. */
export function rescale(d: Dec, scale: number): Dec {
  if (d.scale === scale) return d;
  if (d.scale < scale) return { units: d.units * pow10(scale - d.scale), scale };
  return { units: divRoundHalfAway(d.units, pow10(d.scale - scale)), scale };
}

export function dec(value: string | number | bigint, scale = 2): Dec {
  if (typeof value === "bigint") return { units: value, scale };
  const p = parseDec(value);
  if (p === null) throw new Error(`not a decimal: ${String(value)}`);
  return rescale(p, scale);
}

export function add(a: Dec, b: Dec): Dec {
  const s = Math.max(a.scale, b.scale);
  return { units: rescale(a, s).units + rescale(b, s).units, scale: s };
}

export function sub(a: Dec, b: Dec): Dec {
  const s = Math.max(a.scale, b.scale);
  return { units: rescale(a, s).units - rescale(b, s).units, scale: s };
}

/** The exact product, at the sum of the scales. */
export function mul(a: Dec, b: Dec): Dec {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

/** `a * pct / 100`, rounded to `scale`. */
export function percentOf(a: Dec, pct: Dec, scale = 2): Dec {
  const exact = mul(a, pct);
  return rescale({ units: exact.units, scale: exact.scale + 2 }, scale);
}

export function eq(a: Dec, b: Dec): boolean {
  const s = Math.max(a.scale, b.scale);
  return rescale(a, s).units === rescale(b, s).units;
}

export function isZero(a: Dec): boolean {
  return a.units === 0n;
}

export function isNegative(a: Dec): boolean {
  return a.units < 0n;
}

/** `d` rendered at exactly its own scale: `dec("5", 2)` → `"5.00"`. */
export function render(d: Dec): string {
  const negative = d.units < 0n;
  const abs = (negative ? -d.units : d.units).toString().padStart(d.scale + 1, "0");
  const body =
    d.scale === 0
      ? abs
      : `${abs.slice(0, abs.length - d.scale)}.${abs.slice(abs.length - d.scale)}`;
  return negative ? `-${body}` : body;
}

/** `d` rendered with trailing fractional zeros removed (a rate or a quantity: `15.00` → `15`). */
export function renderTrimmed(d: Dec): string {
  const r = render(d);
  if (!r.includes(".")) return r;
  return r.replace(/0+$/, "").replace(/\.$/, "");
}

/** How many fractional digits a numeral is written with (`"10.500"` → 3). */
export function writtenScale(text: string): number {
  const i = text.indexOf(".");
  return i < 0 ? 0 : text.length - i - 1;
}
