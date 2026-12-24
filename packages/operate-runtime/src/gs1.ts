/**
 * GS1 element strings as a pharmaceutical pack carries them in its DataMatrix (ADR-0533).
 *
 * Four Application Identifiers matter to a distributor and every Gulf and Egyptian track-and-trace
 * scheme names the same four: (01) GTIN, (21) serial, (10) batch and (17) expiry — and a fifth on a
 * case or pallet label: (00) SSCC, the shipping container code (ADR-0549). A scanner
 * delivers the symbol one of two ways, and both are read here:
 *
 * - **raw**: the AIs run together, a variable-length element ends at an FNC1, which a scanner
 *   transmits as the ASCII group separator (`\x1d`) — and some scanners prefix the whole string with
 *   the symbology identifier `]d2`, which is dropped;
 * - **human-readable**: `(01)06291100012345(17)270630(10)B123(21)SN1`, the text printed under the
 *   symbol.
 *
 * Refusals are named, never guessed past: a GTIN whose check digit is wrong is refused (a misread),
 * an unknown AI is refused rather than skipped (its length is unknown, so everything after it would
 * be misparsed), and an AI given twice is refused (GS1 forbids two (10)s in one symbol).
 *
 * **Day `00`.** The GS1 General Specifications read an expiry day of `00` as the last day of the
 * month, and GS1 has required regulated healthcare items to print a real day since 1 January 2025.
 * Packs printed before then are still in the market, so `00` is accepted, read as the month's last
 * day, and reported as `expiryDayDefaulted` so the receiving clerk can check the pack.
 */

export const GS1_GROUP_SEPARATOR = "\u001d";

interface AiSpec {
  readonly field: "gtin" | "serial" | "batch" | "expiry" | "sscc";
  /** Fixed length of the data, or null for variable. */
  readonly fixed: number | null;
  readonly max: number;
  readonly pattern: RegExp;
}

/** The five AIs read. A total map, so a sixth is a compile error until it says its length. */
export const GS1_AIS: Readonly<Record<"00" | "01" | "10" | "17" | "21", AiSpec>> = Object.freeze({
  // A logistic unit's label: 18 digits, the last a mod-10 check digit (ADR-0549).
  "00": { field: "sscc", fixed: 18, max: 18, pattern: /^\d{18}$/ },
  "01": { field: "gtin", fixed: 14, max: 14, pattern: /^\d{14}$/ },
  "17": { field: "expiry", fixed: 6, max: 6, pattern: /^\d{6}$/ },
  // GS1 character set 82: printable ASCII less a few; a batch or serial is up to 20 of them.
  "10": { field: "batch", fixed: null, max: 20, pattern: /^[!%-?A-Z_a-z"]{1,20}$/ },
  "21": { field: "serial", fixed: null, max: 20, pattern: /^[!%-?A-Z_a-z"]{1,20}$/ },
});

export interface Gs1Element {
  readonly gtin: string | null;
  readonly serial: string | null;
  readonly batch: string | null;
  /** `YYYY-MM-DD`. */
  readonly expiry: string | null;
  /** The printed day was `00`, read as the month's last day. */
  readonly expiryDayDefaulted: boolean;
  /** A case or pallet label's SSCC (AI 00), 18 digits. */
  readonly sscc: string | null;
}

export const GS1_REFUSALS = [
  "gs1_empty",
  "gs1_unknown_ai",
  "gs1_ai_repeated",
  "gs1_value_malformed",
  "gs1_gtin_check_digit",
  "gs1_sscc_check_digit",
  "gs1_expiry_invalid",
] as const;
export type Gs1Refusal = (typeof GS1_REFUSALS)[number];

export type Gs1Parse =
  | { readonly ok: true; readonly element: Gs1Element }
  | { readonly ok: false; readonly refusal: Gs1Refusal; readonly detail: string };

/** True when the GTIN's last digit is the GS1 mod-10 check digit of the others. */
export function gtinCheckDigitValid(gtin: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(gtin)) return false;
  const digits = gtin.split("").map(Number);
  const check = digits.pop() as number;
  let sum = 0;
  // From the right, the digit next to the check digit is weighted 3.
  for (let i = digits.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3)
    sum += (digits[i] as number) * w;
  return (10 - (sum % 10)) % 10 === check;
}

/** True when an 18-digit SSCC's last digit is the GS1 mod-10 check digit of the others. */
export function ssccCheckDigitValid(sscc: string): boolean {
  if (!/^\d{18}$/.test(sscc)) return false;
  const digits = sscc.split("").map(Number);
  const check = digits.pop() as number;
  let sum = 0;
  for (let i = digits.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3)
    sum += (digits[i] as number) * w;
  return (10 - (sum % 10)) % 10 === check;
}

/** A GTIN-8/12/13 left-padded to the 14 digits AI (01) and `PharmaProduct.gtin` carry. */
export function normaliseGtin(gtin: string): string {
  return gtin.padStart(14, "0");
}

function expiryOf(yymmdd: string): { iso: string; defaulted: boolean } | null {
  const yy = Number(yymmdd.slice(0, 2));
  const mm = Number(yymmdd.slice(2, 4));
  const dd = Number(yymmdd.slice(4, 6));
  if (mm < 1 || mm > 12) return null;
  // GS1's century rule over a 50-year window is not needed for an expiry, which is never decades
  // in the past: the 2000s.
  const year = 2000 + yy;
  const last = new Date(Date.UTC(year, mm, 0)).getUTCDate();
  if (dd > last) return null;
  const day = dd === 0 ? last : dd;
  const iso = `${year.toString()}-${String(mm).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { iso, defaulted: dd === 0 };
}

function fail(refusal: Gs1Refusal, detail: string): Gs1Parse {
  return { ok: false, refusal, detail };
}

/** Splits a human-readable `(AI)value…` string into pairs, or null when it is not one. */
function humanReadablePairs(text: string): [string, string][] | null {
  if (!text.startsWith("(")) return null;
  const re = /\((\d{2,4})\)([^(]*)/g;
  const out: [string, string][] = [];
  let consumed = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index !== consumed) return null;
    out.push([m[1] as string, m[2] as string]);
    consumed = m.index + m[0].length;
  }
  return consumed === text.length ? out : null;
}

/** Reads a raw FNC1-separated string into pairs, refusing an AI it does not know the length of. */
function rawPairs(text: string): [string, string][] | Gs1Parse {
  const out: [string, string][] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === GS1_GROUP_SEPARATOR) {
      i++;
      continue;
    }
    const ai = text.slice(i, i + 2) as keyof typeof GS1_AIS;
    const spec = GS1_AIS[ai] as AiSpec | undefined;
    if (spec === undefined) {
      return fail(
        "gs1_unknown_ai",
        `the code carries an application identifier this reader does not know ('${text.slice(i, i + 4)}…'), so nothing after it can be read`,
      );
    }
    i += 2;
    if (spec.fixed !== null) {
      out.push([ai, text.slice(i, i + spec.fixed)]);
      i += spec.fixed;
    } else {
      const end = text.indexOf(GS1_GROUP_SEPARATOR, i);
      const stop = end === -1 ? text.length : end;
      out.push([ai, text.slice(i, stop)]);
      i = stop;
    }
  }
  return out;
}

/** Parses one scanned GS1 element string. */
export function parseGs1(input: string): Gs1Parse {
  let text = input.trim();
  if (text.startsWith("]d2") || text.startsWith("]C1") || text.startsWith("]Q3"))
    text = text.slice(3);
  if (text.length === 0) return fail("gs1_empty", "nothing was scanned");
  const pairs = humanReadablePairs(text) ?? rawPairs(text);
  if (!Array.isArray(pairs)) return pairs;
  const found: Partial<Record<AiSpec["field"], string>> = {};
  for (const [ai, value] of pairs) {
    const spec = GS1_AIS[ai as keyof typeof GS1_AIS] as AiSpec | undefined;
    if (spec === undefined)
      return fail("gs1_unknown_ai", `application identifier (${ai}) is not one this reader knows`);
    if (found[spec.field] !== undefined)
      return fail("gs1_ai_repeated", `application identifier (${ai}) appears twice`);
    if (!spec.pattern.test(value))
      return fail("gs1_value_malformed", `the value of (${ai}) is not a valid ${spec.field}`);
    found[spec.field] = value;
  }
  if (found.gtin !== undefined && !gtinCheckDigitValid(found.gtin)) {
    return fail(
      "gs1_gtin_check_digit",
      "the GTIN's check digit is wrong, so the code was misread or is not genuine; scan it again",
    );
  }
  if (found.sscc !== undefined && !ssccCheckDigitValid(found.sscc)) {
    return fail(
      "gs1_sscc_check_digit",
      "the SSCC's check digit is wrong, so the label was misread or is not genuine; scan it again",
    );
  }
  let expiry: { iso: string; defaulted: boolean } | null = null;
  if (found.expiry !== undefined) {
    expiry = expiryOf(found.expiry);
    if (expiry === null) return fail("gs1_expiry_invalid", "the expiry (17) is not a date");
  }
  return {
    ok: true,
    element: {
      gtin: found.gtin ?? null,
      serial: found.serial ?? null,
      batch: found.batch ?? null,
      expiry: expiry?.iso ?? null,
      expiryDayDefaulted: expiry?.defaulted ?? false,
      sscc: found.sscc ?? null,
    },
  };
}
