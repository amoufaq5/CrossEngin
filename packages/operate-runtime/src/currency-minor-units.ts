/**
 * How many decimal places a currency's amounts have — its ISO 4217 minor unit.
 *
 * The ledger stores every money amount at three decimals (`LEDGER_MONEY_SCALE`), which is the widest
 * minor unit a circulating currency has, and every figure a posting computes is rounded to **its own
 * currency's** minor unit: a fils for KWD, a cent for USD, a whole yen for JPY. This table is what says
 * which; it is the ISO 4217 list one "minor unit" column, and not the tenant's `Currency` row, because
 * a currency's minor unit is a fact about the currency rather than a choice a tenant makes. The
 * `Currency` row is held to agree with it (`currencyPrecisionGuard`).
 *
 * A code this table does not know keeps the two decimals every amount had before (ADR-0528), so a
 * deployment that books in a private code goes on working exactly as it did.
 */

/** Currencies whose minor unit is not hundredths. Everything else ISO lists has two decimals. */
const NOT_TWO: Readonly<Record<string, number>> = {
  // No minor unit in use.
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  // Thousandths: the Gulf and Levant dinars and rials, and the Tunisian and Libyan dinars.
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  // Ten-thousandths: two units of account (Chile's Unidad de Fomento, Uruguay's wage index unit).
  CLF: 4,
  UYW: 4,
};

/** ISO 4217 codes with a two-decimal minor unit — current list one, plus codes withdrawn recently enough to still be on stored records. */
const TWO = [
  "AED",
  "AFN",
  "ALL",
  "AMD",
  "ANG",
  "AOA",
  "ARS",
  "AUD",
  "AWG",
  "AZN",
  "BAM",
  "BBD",
  "BDT",
  "BGN",
  "BMD",
  "BND",
  "BOB",
  "BOV",
  "BRL",
  "BSD",
  "BTN",
  "BWP",
  "BYN",
  "BZD",
  "CAD",
  "CDF",
  "CHE",
  "CHF",
  "CHW",
  "CNY",
  "COP",
  "COU",
  "CRC",
  "CUC",
  "CUP",
  "CVE",
  "CZK",
  "DKK",
  "DOP",
  "DZD",
  "EGP",
  "ERN",
  "ETB",
  "EUR",
  "FJD",
  "FKP",
  "GBP",
  "GEL",
  "GHS",
  "GIP",
  "GMD",
  "GTQ",
  "GYD",
  "HKD",
  "HNL",
  "HRK",
  "HTG",
  "HUF",
  "IDR",
  "ILS",
  "INR",
  "IRR",
  "JMD",
  "KES",
  "KGS",
  "KHR",
  "KPW",
  "KYD",
  "KZT",
  "LAK",
  "LBP",
  "LKR",
  "LRD",
  "LSL",
  "MAD",
  "MDL",
  "MGA",
  "MKD",
  "MMK",
  "MNT",
  "MOP",
  "MRU",
  "MUR",
  "MVR",
  "MWK",
  "MXN",
  "MXV",
  "MYR",
  "MZN",
  "NAD",
  "NGN",
  "NIO",
  "NOK",
  "NPR",
  "NZD",
  "PAB",
  "PEN",
  "PGK",
  "PHP",
  "PKR",
  "PLN",
  "QAR",
  "RON",
  "RSD",
  "RUB",
  "SAR",
  "SBD",
  "SCR",
  "SDG",
  "SEK",
  "SGD",
  "SHP",
  "SLE",
  "SLL",
  "SOS",
  "SRD",
  "SSP",
  "STN",
  "SVC",
  "SYP",
  "SZL",
  "THB",
  "TJS",
  "TMT",
  "TOP",
  "TRY",
  "TTD",
  "TWD",
  "TZS",
  "UAH",
  "USD",
  "USN",
  "UYU",
  "UZS",
  "VED",
  "VES",
  "WST",
  "XCD",
  "XCG",
  "YER",
  "ZAR",
  "ZMW",
  "ZWG",
  "ZWL",
] as const;

/**
 * ISO 4217 codes that have no minor unit at all ("N.A." in the standard): precious metals, the SDR,
 * the bond-market units and the testing codes. They are not currencies a document can be priced in.
 */
export const ISO_4217_NO_MINOR_UNIT: ReadonlySet<string> = new Set([
  "XAG",
  "XAU",
  "XBA",
  "XBB",
  "XBC",
  "XBD",
  "XDR",
  "XPD",
  "XPT",
  "XSU",
  "XTS",
  "XUA",
  "XXX",
]);

/** Every ISO 4217 code with a minor unit, mapped to it. */
export const ISO_4217_MINOR_UNITS: ReadonlyMap<string, number> = new Map<string, number>([
  ...TWO.map((code) => [code, 2] as const),
  ...Object.entries(NOT_TWO),
]);

/** The minor unit a code this table does not know is booked in: the two decimals every amount had before. */
export const UNKNOWN_CURRENCY_MINOR_UNITS = 2;

/** The widest minor unit the ledger can hold, which is the scale every money column is stored at. */
export const MAX_SUPPORTED_MINOR_UNITS = 3;

/** A code as the table keys it: trimmed and upper-cased. */
function normaliseCode(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const trimmed = code.trim().toUpperCase();
  return trimmed.length === 0 ? null : trimmed;
}

/** The ISO 4217 minor unit of `code`, or null when ISO does not list it (or lists it with none). */
export function isoMinorUnits(code: unknown): number | null {
  const c = normaliseCode(code);
  return c === null ? null : (ISO_4217_MINOR_UNITS.get(c) ?? null);
}

/**
 * The decimal places an amount in `code` is posted to: ISO's minor unit when ISO lists one, else
 * {@link UNKNOWN_CURRENCY_MINOR_UNITS}. A four-decimal ISO code (CLF, UYW) answers 4 here — the
 * ledger cannot hold it, which is why `currencyPrecisionGuard` refuses declaring one; a figure that
 * reaches the ledger in one anyway is rounded to the ledger's three decimals by the store, never finer.
 */
export function currencyMinorUnits(code: unknown): number {
  return isoMinorUnits(code) ?? UNKNOWN_CURRENCY_MINOR_UNITS;
}

/** Whether a document in `code` can be stored and posted exactly at its own minor unit. */
export function currencyMinorUnitsSupported(code: unknown): boolean {
  return currencyMinorUnits(code) <= MAX_SUPPORTED_MINOR_UNITS;
}
