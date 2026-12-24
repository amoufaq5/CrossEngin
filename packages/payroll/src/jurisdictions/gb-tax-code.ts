/**
 * UK PAYE tax codes, parsed into the shape HMRC's "Specification for PAYE Tax Table Routines"
 * (version 24.0, February 2026) computes from. A code is refused rather than guessed when it does
 * not fit the grammar: a wrong code silently taxes a person at the wrong rate for a whole year.
 *
 * Grammar (after upper-casing and dropping spaces):
 *   [S|C] <number> (L|M|N|T)      suffix code; 0 is allowed only with T (`0T`)
 *   [S|C] K <number>               prefix K code; K0 does not exist
 *   [S|C] BR                       all pay at the basic rate
 *   [S|C] D <digit>                all pay at the rate D0 = first rate above basic, D1 the next...
 *   NT                             no tax; there is no SNT or CNT
 * followed optionally by `W1`, `M1` or `X`, meaning the code operates on the week 1 / month 1
 * (non-cumulative) basis. The suffix letter plays no part in the calculation (spec para 15).
 */

export type GbTaxRegime = "rUK" | "scotland" | "wales";

export type ParsedTaxCode =
  | {
      readonly kind: "suffix";
      readonly regime: GbTaxRegime;
      readonly number: number;
      readonly suffix: "L" | "M" | "N" | "T";
      readonly nonCumulative: boolean;
    }
  | {
      readonly kind: "k";
      readonly regime: GbTaxRegime;
      readonly number: number;
      readonly nonCumulative: boolean;
    }
  | { readonly kind: "br"; readonly regime: GbTaxRegime; readonly nonCumulative: boolean }
  | {
      readonly kind: "d";
      readonly regime: GbTaxRegime;
      readonly index: number;
      readonly nonCumulative: boolean;
    }
  | { readonly kind: "nt"; readonly nonCumulative: boolean };

/** Developers are told to allow codes of up to seven characters, e.g. 999999T (spec 3.3.2). */
const MAX_CODE_NUMBER = 999_999;

const BODY = /^(S|C)?(?:(BR)|D(\d)|K(\d{1,6})|(\d{1,6})([LMNT]))$/;

/** The parsed code, or `null` when the code is not one HMRC issues. */
export function parseTaxCode(raw: string): ParsedTaxCode | null {
  const compact = raw.toUpperCase().replace(/\s+/g, "");
  if (compact.length === 0 || compact.length > 12) return null;
  let body = compact;
  let nonCumulative = false;
  const basis = /(W1|M1|X)$/.exec(body);
  if (basis !== null) {
    nonCumulative = true;
    body = body.slice(0, body.length - basis[1]!.length);
  }
  if (body === "NT") return { kind: "nt", nonCumulative };
  const m = BODY.exec(body);
  if (m === null) return null;
  const regime: GbTaxRegime = m[1] === "S" ? "scotland" : m[1] === "C" ? "wales" : "rUK";
  if (m[2] !== undefined) return { kind: "br", regime, nonCumulative };
  if (m[3] !== undefined) return { kind: "d", regime, index: Number(m[3]), nonCumulative };
  if (m[4] !== undefined) {
    if (m[4].startsWith("0")) return null; // no K0, and no leading zeros
    const number = Number(m[4]);
    if (number > MAX_CODE_NUMBER) return null;
    return { kind: "k", regime, number, nonCumulative };
  }
  const digits = m[5]!;
  const suffix = m[6] as "L" | "M" | "N" | "T";
  if (digits.length > 1 && digits.startsWith("0")) return null;
  const number = Number(digits);
  if (number === 0 && suffix !== "T") return null; // 0L, 0M and 0N are not codes; 0T is
  return { kind: "suffix", regime, number, suffix, nonCumulative };
}

/** The code as HMRC writes it, for a payslip basis line. */
export function formatTaxCode(code: ParsedTaxCode): string {
  const prefix =
    code.kind === "nt" ? "" : code.regime === "scotland" ? "S" : code.regime === "wales" ? "C" : "";
  const body =
    code.kind === "nt"
      ? "NT"
      : code.kind === "br"
        ? "BR"
        : code.kind === "d"
          ? `D${code.index}`
          : code.kind === "k"
            ? `K${code.number}`
            : `${code.number}${code.suffix}`;
  return `${prefix}${body}${code.nonCumulative ? " (week 1/month 1 basis)" : ""}`;
}
