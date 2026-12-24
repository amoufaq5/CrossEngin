/**
 * Daily exchange rates from outside sources (ADR-0503, ADR-0529), for `erp-core-fx-rate-refresh`.
 *
 * Two market sources, in a fixed precedence that argv order never changes:
 *
 * 1. **`ecb`** — the European Central Bank's euro foreign-exchange reference rates: published once per
 *    TARGET business day at about 16:00 CET, free, no credential. About thirty currencies against
 *    the euro; it quotes none of the Gulf or Middle East currencies (AED, SAR, QAR, KWD, BHD, OMR,
 *    JOD, EGP).
 * 2. **`openexchangerates`** — Open Exchange Rates' `latest.json`: a documented JSON format, stable
 *    since 2012, about 170 currencies against the US dollar including every one ECB omits. It needs an
 *    app id, which is read from the environment (`OPENEXCHANGERATES_APP_ID`) and sent in a header,
 *    never in the URL. Stored as `source: "provider"`.
 *
 * Beside them, an operator may declare **US-dollar pegs** (`--fx-usd-pegs builtin`, `--fx-usd-peg`):
 * a currency its central bank holds at a fixed rate to the dollar is then derived from a market
 * source's USD quote and the peg. A peg is a policy statement, not an observation, so such a rate is
 * stored as `source: "peg"` with its inputs in `basis`, and a market quote for the same pair always
 * wins over it. KWD (a basket peg) and EGP (floating) cannot be pegged here.
 *
 * A reference rate is what a source observed, not a rate anybody traded at. That is the right input
 * for revaluation and for booking a document at the day's rate; it is not a dealing rate.
 */

export const FX_RATES_SOURCES = ["ecb", "openexchangerates"] as const;
export type FxRatesSourceName = (typeof FX_RATES_SOURCES)[number];

/** The `ExchangeRate.source` value a rate read from each market source is stored under. */
export const FX_RATES_SOURCE_RECORD: Readonly<Record<FxRatesSourceName, string>> = Object.freeze({
  ecb: "ecb",
  openexchangerates: "provider",
});

/** The `ExchangeRate.source` value of a rate derived through a declared peg. */
export const PEG_SOURCE_RECORD = "peg";

/** Market sources in precedence order: the first whose quotes answer a pair is the one used. */
export function orderFxRatesSources(names: Iterable<FxRatesSourceName>): FxRatesSourceName[] {
  const wanted = new Set(names);
  return FX_RATES_SOURCES.filter((n) => wanted.has(n));
}

export const ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

/** A positive decimal as integer units at its own scale: `1.0820` is `{units: 10820n, scale: 4}`. */
export interface QuotedRate {
  readonly units: bigint;
  readonly scale: number;
}

/** One day's quotes: `rates.get(X)` units of X buy one unit of `base`. */
export interface FxRatesSnapshot {
  readonly source: FxRatesSourceName;
  readonly base: string;
  /** The date the rates are for, `YYYY-MM-DD` — the source's own date, never the day it was read. */
  readonly date: string;
  /** The source's own instant, when it states one finer than a date (an ISO timestamp). */
  readonly asOf?: string;
  readonly rates: ReadonlyMap<string, QuotedRate>;
}

export interface FxRatesSource {
  readonly name: FxRatesSourceName;
  readonly url: string;
  latest(): Promise<FxRatesSnapshot>;
}

/** The source could not be read or did not say something this module can read. */
export class FxRatesUnavailable extends Error {
  override readonly name = "FxRatesUnavailable";
  constructor(
    message: string,
    /** A network failure or a 5xx is retried; a document we cannot read is not worth re-reading at once. */
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_RE = /^[A-Z]{3}$/;
const RATE_RE = /^(\d{1,12})(?:\.(\d{1,10}))?$/;
const TIME_CUBE_RE = /<Cube\s+time\s*=\s*(["'])([^"']*)\1\s*>/g;
const RATE_CUBE_RE = /<Cube\s+currency\s*=\s*(["'])([^"']*)\1\s+rate\s*=\s*(["'])([^"']*)\3\s*\/>/g;

/** A decimal string as integer units, or null when it is not a positive decimal. */
export function parseQuotedRate(text: string): QuotedRate | null {
  const m = RATE_RE.exec(text);
  if (m === null) return null;
  const frac = m[2] ?? "";
  const units = BigInt(`${m[1] ?? ""}${frac}`);
  if (units <= 0n) return null;
  return { units, scale: frac.length };
}

/**
 * The ECB's daily document. Strict: exactly one dated cube, a real calendar date, every currency a
 * three-letter code appearing once, every rate a positive decimal, and the euro itself absent —
 * a document breaking any of these is refused whole rather than read in part, because a partly
 * read rate table writes some rows and silently omits others.
 */
export function parseEcbDaily(xml: string): FxRatesSnapshot {
  const times = [...xml.matchAll(TIME_CUBE_RE)].map((m) => m[2] ?? "");
  if (times.length !== 1) {
    throw new FxRatesUnavailable(
      `the ECB document carries ${times.length.toString()} dated rate sets, not one`,
      true,
    );
  }
  const date = times[0] ?? "";
  if (!isCalendarDate(date)) {
    throw new FxRatesUnavailable("the ECB document's date is not a calendar date", false);
  }
  const rates = readEcbRateCubes(xml, "the ECB document");
  if (rates.size === 0) throw new FxRatesUnavailable("the ECB document quotes no currency", true);
  return { source: "ecb", base: "EUR", date, rates };
}

/** A `YYYY-MM-DD` that names a real day: `2026-02-30` is refused rather than rolled into March. */
export function isCalendarDate(date: string): boolean {
  return (
    DATE_RE.test(date) &&
    !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) &&
    new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date
  );
}

/** Every `<Cube currency rate/>` in `text`, refusing the whole text on one it cannot read. */
function readEcbRateCubes(text: string, label: string): Map<string, QuotedRate> {
  const rates = new Map<string, QuotedRate>();
  for (const m of text.matchAll(RATE_CUBE_RE)) {
    const code = m[2] ?? "";
    const raw = m[4] ?? "";
    if (!CODE_RE.test(code))
      throw new FxRatesUnavailable(
        `${label} names a currency that is not a three-letter code`,
        false,
      );
    if (code === "EUR")
      throw new FxRatesUnavailable(`${label} quotes the euro against itself`, false);
    if (rates.has(code)) throw new FxRatesUnavailable(`${label} quotes ${code} twice`, false);
    const rate = parseQuotedRate(raw);
    if (rate === null)
      throw new FxRatesUnavailable(`${label}'s rate for ${code} is not a positive decimal`, false);
    rates.set(code, rate);
  }
  return rates;
}

/** The ECB's history documents (ADR-0537): the last ninety days, and every day since 4 January 1999. */
export const ECB_HISTORY_90D_URL =
  "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml";
export const ECB_HISTORY_FULL_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.xml";

/**
 * The longest history document read before refusing. The full history is about 8 MB (8,249,798 bytes, 7,160 days, on 2026-12-17) and grows
 * by roughly 1 KB a working day; this leaves room for decades of growth while still bounding a hostile
 * or mistaken URL.
 */
export const ECB_HISTORY_MAX_BYTES = 64 * 1024 * 1024;

const ANY_CUBE_OPEN_RE = /<Cube\b/g;

/**
 * An ECB history document: one dated rate set per working day, newest first (ADR-0537). As strict as
 * the daily document and strict about one more thing a multi-day document can get wrong: **every**
 * `<Cube` element must be the envelope, a dated set, or a rate inside a dated set. A rate before the
 * first date, an element neither regular expression reads, a date that is not a calendar day, a day
 * twice, a day quoting nothing, or one rate this module cannot read refuses the whole document —
 * a history read in part writes some days and silently omits others, which is what the backfill
 * exists to stop. Returned oldest first.
 */
export function parseEcbHistory(xml: string): readonly FxRatesSnapshot[] {
  const times = [...xml.matchAll(TIME_CUBE_RE)];
  if (times.length === 0)
    throw new FxRatesUnavailable("the ECB history document carries no dated rate set", true);
  const rateCubes = [...xml.matchAll(RATE_CUBE_RE)].length;
  const anyCubes = [...xml.matchAll(ANY_CUBE_OPEN_RE)].length;
  // The one envelope `<Cube>` around the dated sets, plus every set and every rate: nothing else.
  if (anyCubes !== 1 + times.length + rateCubes) {
    throw new FxRatesUnavailable(
      `the ECB history document carries ${(anyCubes - 1 - times.length - rateCubes).toString()} Cube element(s) that are neither a dated set nor a rate`,
      false,
    );
  }
  if ([...xml.slice(0, times[0]?.index ?? 0).matchAll(RATE_CUBE_RE)].length > 0) {
    throw new FxRatesUnavailable(
      "the ECB history document quotes a rate before its first date",
      false,
    );
  }
  const seen = new Set<string>();
  const out: FxRatesSnapshot[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const m = times[i] as RegExpMatchArray;
    const date = m[2] ?? "";
    if (!isCalendarDate(date)) {
      throw new FxRatesUnavailable(
        `the ECB history document's date ${JSON.stringify(date.slice(0, 20))} is not a calendar date`,
        false,
      );
    }
    if (seen.has(date))
      throw new FxRatesUnavailable(`the ECB history document carries ${date} twice`, false);
    seen.add(date);
    const start = (m.index ?? 0) + m[0].length;
    const end = times[i + 1]?.index ?? xml.length;
    const rates = readEcbRateCubes(xml.slice(start, end), `the ECB history document's ${date} set`);
    if (rates.size === 0)
      throw new FxRatesUnavailable(
        `the ECB history document's ${date} set quotes no currency`,
        false,
      );
    out.push({ source: "ecb", base: "EUR", date, rates });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Scale the rate field `ExchangeRate.rate` carries (`decimal(20,10)`). */
export const EXCHANGE_RATE_SCALE = 10;

/**
 * Units of `to` per one unit of `from`, from a snapshot quoted against its base, at `scale` decimal
 * places rounded half away from zero, computed exactly — a cross rate through doubles is off in the
 * last places for about one pair in three. Null when either currency is not quoted, or when the
 * rate rounds to zero at `scale` (it would read as "no rate" and convert every amount to nothing).
 */
export function crossRate(
  snapshot: FxRatesSnapshot,
  from: string,
  to: string,
  scale: number = EXCHANGE_RATE_SCALE,
): string | null {
  const one: QuotedRate = { units: 1n, scale: 0 };
  const quote = (code: string): QuotedRate | null =>
    code === snapshot.base ? one : (snapshot.rates.get(code) ?? null);
  const f = quote(from);
  const t = quote(to);
  if (f === null || t === null) return null;
  // (t.units / 10^t.scale) / (f.units / 10^f.scale), times 10^scale.
  const num = t.units * 10n ** BigInt(f.scale + scale);
  const den = f.units * 10n ** BigInt(t.scale);
  const q = num / den;
  const units = (num % den) * 2n >= den ? q + 1n : q;
  if (units <= 0n) return null;
  const text = units.toString().padStart(scale + 1, "0");
  return scale === 0
    ? text
    : `${text.slice(0, text.length - scale)}.${text.slice(text.length - scale)}`;
}

/** Largest response read before refusing: the ECB document is about 1.5 KB, Open Exchange Rates' about 4 KB. */
export const FX_RATES_MAX_BYTES = 256 * 1024;

export interface HttpRatesSourceOptions {
  readonly url?: string;
  readonly fetch?: typeof fetch;
  /** How long one successful read is reused, across tenants and runs. Default one hour. */
  readonly cacheMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** @deprecated name kept for ADR-0503's callers; the options are those of every HTTP source. */
export type EcbRatesSourceOptions = HttpRatesSourceOptions;

/**
 * Plain `http` is accepted only for a loopback host, which is how a test or a local mirror is
 * pointed at; anything else must be `https`, because a rates document read over plain HTTP could
 * be rewritten in transit into a rate every foreign document then posts at.
 */
export function validateFxRatesUrl(raw: string, flag = "--fx-rates-url"): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${flag} is not a URL: ${raw}`);
  }
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && loopback) return url;
  throw new Error(`${flag} must be https (plain http is accepted for a loopback host only)`);
}

interface HttpRatesSourceSpec {
  readonly name: FxRatesSourceName;
  /** How the source is named in a refusal ("the ECB rates document"). */
  readonly noun: string;
  readonly url: string;
  readonly accept: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly parse: (text: string) => FxRatesSnapshot;
}

/**
 * One bounded read of a rates document: no redirect followed, a timeout, a size ceiling checked
 * against the declared length and again against the body. A network failure, a 5xx and a 429 are
 * retryable; anything else is a fact about the document. Shared by the daily sources and the history
 * read (ADR-0537), so both refuse alike.
 */
async function fetchRatesText(input: {
  readonly url: string;
  readonly noun: string;
  readonly accept: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}): Promise<string> {
  let res: Response;
  try {
    res = await input.fetch(input.url, {
      headers: { accept: input.accept, ...(input.headers ?? {}) },
      signal: AbortSignal.timeout(input.timeoutMs),
      redirect: "error",
    });
  } catch {
    throw new FxRatesUnavailable(`${input.noun} could not be reached`, true);
  }
  if (!res.ok) {
    throw new FxRatesUnavailable(
      `${input.noun} answered HTTP ${res.status.toString()}`,
      res.status >= 500 || res.status === 429,
    );
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > input.maxBytes)
    throw new FxRatesUnavailable(`${input.noun} is larger than expected`, false);
  const text = await res.text();
  if (text.length > input.maxBytes)
    throw new FxRatesUnavailable(`${input.noun} is larger than expected`, false);
  return text;
}

/** Reads and parses an ECB history document (ADR-0537); `url` is validated as every rates URL is. */
export async function fetchEcbHistory(input: {
  readonly url: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<readonly FxRatesSnapshot[]> {
  return parseEcbHistory(
    await fetchRatesText({
      url: validateFxRatesUrl(input.url, "--ecb-history-url").toString(),
      noun: "the ECB history document",
      accept: "application/xml, text/xml",
      fetch: input.fetch ?? fetch,
      timeoutMs: input.timeoutMs ?? 120_000,
      maxBytes: ECB_HISTORY_MAX_BYTES,
    }),
  );
}

/**
 * One read for every tenant whose run lands in the cache window; concurrent reads collapse into one;
 * a failure is not remembered, so the next run asks again rather than being refused by a fault that
 * may have passed. No redirect is followed: a rates document that moved is a configuration change.
 */
function buildHttpRatesSource(
  spec: HttpRatesSourceSpec,
  options: HttpRatesSourceOptions,
): FxRatesSource {
  const doFetch = options.fetch ?? fetch;
  const cacheMs = options.cacheMs ?? 60 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  let cached: { readonly at: number; readonly snapshot: FxRatesSnapshot } | null = null;
  let inFlight: Promise<FxRatesSnapshot> | null = null;

  const read = async (): Promise<FxRatesSnapshot> =>
    spec.parse(
      await fetchRatesText({
        url: spec.url,
        noun: spec.noun,
        accept: spec.accept,
        ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
        fetch: doFetch,
        timeoutMs,
        maxBytes: FX_RATES_MAX_BYTES,
      }),
    );

  return {
    name: spec.name,
    url: spec.url,
    latest(): Promise<FxRatesSnapshot> {
      if (cached !== null && now() - cached.at < cacheMs) return Promise.resolve(cached.snapshot);
      if (inFlight !== null) return inFlight;
      const p = read().then(
        (snapshot) => {
          cached = { at: now(), snapshot };
          inFlight = null;
          return snapshot;
        },
        (err: unknown) => {
          inFlight = null;
          throw err;
        },
      );
      inFlight = p;
      return p;
    },
  };
}

export function buildEcbRatesSource(options: HttpRatesSourceOptions = {}): FxRatesSource {
  return buildHttpRatesSource(
    {
      name: "ecb",
      noun: "the ECB rates document",
      url: validateFxRatesUrl(options.url ?? ECB_DAILY_URL).toString(),
      accept: "application/xml, text/xml",
      parse: parseEcbDaily,
    },
    options,
  );
}

// ---- Open Exchange Rates (ADR-0529) --------------------------------------------------------------

export const OPENEXCHANGERATES_LATEST_URL = "https://openexchangerates.org/api/latest.json";

/** The environment variable the Open Exchange Rates app id is read from. There is no flag for it. */
export const OPENEXCHANGERATES_APP_ID_VAR = "OPENEXCHANGERATES_APP_ID";

const APP_ID_RE = /^[A-Za-z0-9]{16,64}$/;

/**
 * The app id, refused rather than guessed: absent or malformed, the source cannot authenticate and
 * every run would fail, so the deployment is refused at boot naming the variable. The value is never
 * printed.
 */
export function readOpenExchangeRatesAppId(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const raw = env[OPENEXCHANGERATES_APP_ID_VAR]?.trim() ?? "";
  if (raw === "") {
    throw new Error(
      `--fx-rates-source openexchangerates needs ${OPENEXCHANGERATES_APP_ID_VAR} in the environment (the app id from openexchangerates.org); it is never taken from argv`,
    );
  }
  if (!APP_ID_RE.test(raw)) {
    throw new Error(
      `${OPENEXCHANGERATES_APP_ID_VAR} is not an app id (16 to 64 letters and digits)`,
    );
  }
  return raw;
}

const NUMBER_TOKEN_RE = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const UPPER_KEY_RE = /"[A-Z]{3}"\s*:/g;

/** A JSON number's own source text as an exact positive decimal, or null. Exponents are applied exactly. */
export function parseJsonNumberToken(token: string): QuotedRate | null {
  const m = NUMBER_TOKEN_RE.exec(token);
  if (m === null || m[1] === "-") return null;
  const intPart = m[2] ?? "";
  const frac = m[3] ?? "";
  const exp = m[4] === undefined ? 0 : Number(m[4]);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 30 || intPart.length + frac.length > 40)
    return null;
  let units = BigInt(`${intPart}${frac}`);
  let scale = frac.length - exp;
  if (scale < 0) {
    units *= 10n ** BigInt(-scale);
    scale = 0;
  }
  if (units <= 0n) return null;
  return { units, scale };
}

interface RawNumber {
  readonly __raw: string;
}

function isRawNumber(v: unknown): v is RawNumber {
  return (
    typeof v === "object" && v !== null && typeof (v as { __raw?: unknown }).__raw === "string"
  );
}

/**
 * Open Exchange Rates' `latest.json`. Strict, like the ECB parser: a JSON object carrying a
 * three-letter `base`, a positive integer `timestamp` and a `rates` object in which every key is a
 * three-letter code appearing once, every value a positive number, and the base, when present, exactly
 * 1. Each rate is read from its own **source text** rather than from the double `JSON.parse` makes of
 * it, so `0.000017` is not read back as `1.7e-5` rounded. A document breaking any of these is
 * refused whole. Its `{error: true}` body (a rejected app id, a plan that does not allow the call) is
 * refused by its own message, which carries no key.
 */
export function parseOpenExchangeRates(text: string): FxRatesSnapshot {
  let doc: unknown;
  try {
    doc = JSON.parse(text, function reviver(
      this: unknown,
      _key: string,
      value: unknown,
      ...rest: unknown[]
    ) {
      const context = rest[0] as { source?: unknown } | undefined;
      if (typeof value !== "number") return value;
      if (context === undefined || typeof context.source !== "string") {
        throw new FxRatesUnavailable(
          "this runtime cannot read a JSON number's source text, so rates cannot be read exactly",
          false,
        );
      }
      return { __raw: context.source } satisfies RawNumber;
    } as (this: unknown, key: string, value: unknown) => unknown);
  } catch (err) {
    if (err instanceof FxRatesUnavailable) throw err;
    throw new FxRatesUnavailable("the Open Exchange Rates document is not JSON", false);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new FxRatesUnavailable("the Open Exchange Rates document is not an object", false);
  }
  const o = doc as Record<string, unknown>;
  if (o["error"] === true) {
    const message = typeof o["message"] === "string" ? o["message"].slice(0, 80) : "unspecified";
    throw new FxRatesUnavailable(`Open Exchange Rates refused the request (${message})`, false);
  }
  const base = o["base"];
  if (typeof base !== "string" || !CODE_RE.test(base)) {
    throw new FxRatesUnavailable(
      "the Open Exchange Rates document has no three-letter base",
      false,
    );
  }
  const tsRaw = o["timestamp"];
  const ts = isRawNumber(tsRaw) && /^\d{1,12}$/.test(tsRaw.__raw) ? Number(tsRaw.__raw) : NaN;
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    throw new FxRatesUnavailable(
      "the Open Exchange Rates document's timestamp is not a whole number of seconds",
      false,
    );
  }
  const asOf = new Date(ts * 1000).toISOString();
  const rawRates = o["rates"];
  if (typeof rawRates !== "object" || rawRates === null || Array.isArray(rawRates)) {
    throw new FxRatesUnavailable("the Open Exchange Rates document has no rates object", false);
  }
  const entries = Object.entries(rawRates as Record<string, unknown>);
  const rates = new Map<string, QuotedRate>();
  for (const [code, raw] of entries) {
    if (!CODE_RE.test(code)) {
      throw new FxRatesUnavailable(
        "the Open Exchange Rates document names a currency that is not a three-letter code",
        false,
      );
    }
    const rate = isRawNumber(raw) ? parseJsonNumberToken(raw.__raw) : null;
    if (rate === null)
      throw new FxRatesUnavailable(
        `the Open Exchange Rates rate for ${code} is not a positive number`,
        false,
      );
    if (code === base) {
      if (rate.units !== 10n ** BigInt(rate.scale)) {
        throw new FxRatesUnavailable(
          `the Open Exchange Rates document quotes its base ${base} at other than 1`,
          false,
        );
      }
      continue;
    }
    rates.set(code, rate);
  }
  // JSON.parse keeps the last of two equal keys silently; counting the code keys in the text is what
  // catches a currency quoted twice. No other key in the document is three capital letters.
  const keysInText = (text.match(UPPER_KEY_RE) ?? []).length;
  if (keysInText !== entries.length) {
    throw new FxRatesUnavailable("the Open Exchange Rates document quotes a currency twice", false);
  }
  if (rates.size === 0)
    throw new FxRatesUnavailable("the Open Exchange Rates document quotes no currency", true);
  return { source: "openexchangerates", base, date: asOf.slice(0, 10), asOf, rates };
}

export interface OpenExchangeRatesSourceOptions extends HttpRatesSourceOptions {
  readonly appId: string;
}

/**
 * The app id travels in `Authorization: Token …`, which Open Exchange Rates accepts in place of the
 * `app_id` query parameter, so it is in no URL, no access log and no boot line.
 */
export function buildOpenExchangeRatesSource(
  options: OpenExchangeRatesSourceOptions,
): FxRatesSource {
  if (!APP_ID_RE.test(options.appId))
    throw new Error(`${OPENEXCHANGERATES_APP_ID_VAR} is not an app id`);
  return buildHttpRatesSource(
    {
      name: "openexchangerates",
      noun: "the Open Exchange Rates document",
      url: validateFxRatesUrl(
        options.url ?? OPENEXCHANGERATES_LATEST_URL,
        "--fx-rates-openexchangerates-url",
      ).toString(),
      accept: "application/json",
      headers: { authorization: `Token ${options.appId}` },
      parse: parseOpenExchangeRates,
    },
    options,
  );
}

// ---- US-dollar pegs (ADR-0529) -------------------------------------------------------------------

/** A currency its central bank holds at a fixed number of units per US dollar. */
export interface UsdPeg {
  readonly code: string;
  /** Units of `code` per one US dollar. */
  readonly perUsd: QuotedRate;
  /** The decimal as declared, for `basis` and the boot line. */
  readonly text: string;
  /** Who fixes it, or `declared by the operator` for a `--fx-usd-peg` value. */
  readonly authority: string;
}

function builtinPeg(code: string, text: string, authority: string): UsdPeg {
  const perUsd = parseQuotedRate(text);
  if (perUsd === null) throw new Error(`built-in peg ${code} is not a positive decimal`);
  return { code, perUsd, text, authority };
}

/**
 * The built-in table, adopted only by `--fx-usd-pegs builtin`. Each figure is the rate the issuing
 * central bank states it holds; ADR-0529 cites the page for each and records which could not be
 * fetched from the build container and so still need confirming against that page. A peg can change
 * by decision of its central bank: `--fx-usd-peg <CODE>=<rate>` overrides one without a release.
 */
export const BUILTIN_USD_PEGS: ReadonlyMap<string, UsdPeg> = new Map(
  [
    builtinPeg("AED", "3.6725", "Central Bank of the UAE"),
    builtinPeg("SAR", "3.75", "Saudi Central Bank (SAMA)"),
    builtinPeg("QAR", "3.64", "Qatar Central Bank"),
    builtinPeg("BHD", "0.376", "Central Bank of Bahrain"),
    builtinPeg("OMR", "0.3845", "Central Bank of Oman"),
    builtinPeg("JOD", "0.709", "Central Bank of Jordan"),
  ].map((p) => [p.code, p]),
);

/**
 * Currencies that cannot be declared pegged to the dollar, with why. Refused by name, because a
 * single fixed figure for either would post a wrong amount that balances (ADR-0378).
 */
export const NOT_USD_PEGGED: Readonly<Record<string, string>> = Object.freeze({
  USD: "is the dollar itself",
  KWD: "is pegged to an undisclosed basket of currencies, not to the dollar alone, so no fixed figure derives it",
  EGP: "floats, so no fixed figure derives it",
});

/** `CODE=rate` from `--fx-usd-peg`: units of CODE per US dollar, a positive decimal. */
export function parseUsdPegSpec(raw: string): UsdPeg {
  const eq = raw.indexOf("=");
  const code = (eq < 0 ? raw : raw.slice(0, eq)).trim();
  const text = eq < 0 ? "" : raw.slice(eq + 1).trim();
  if (eq < 0 || !CODE_RE.test(code)) {
    throw new Error(
      `--fx-usd-peg must be <CODE>=<units per US dollar> with a three-letter code, got '${raw}'`,
    );
  }
  const notPegged = NOT_USD_PEGGED[code];
  if (notPegged !== undefined) throw new Error(`--fx-usd-peg ${code}: ${code} ${notPegged}`);
  const perUsd = parseQuotedRate(text);
  if (perUsd === null) throw new Error(`--fx-usd-peg ${code}: '${text}' is not a positive decimal`);
  return { code, perUsd, text, authority: "declared by the operator" };
}

/** The built-in table if adopted, then each `--fx-usd-peg`, which replaces a built-in figure. */
export function composeUsdPegs(
  builtin: boolean,
  declared: readonly UsdPeg[],
): ReadonlyMap<string, UsdPeg> {
  const pegs = new Map<string, UsdPeg>(builtin ? BUILTIN_USD_PEGS : []);
  for (const p of declared) pegs.set(p.code, p);
  return pegs;
}

// ---- resolving one pair across sources and pegs (ADR-0529) ---------------------------------------

/** What the rate refresh reads: the market sources it may ask, and the pegs it may derive through. */
export interface FxRatesPlan {
  /** In precedence order (`orderFxRatesSources`). */
  readonly sources: readonly FxRatesSource[];
  readonly pegs: ReadonlyMap<string, UsdPeg>;
}

export interface ResolvedFxRate {
  /** Units of `to` per one unit of `from`, at {@link EXCHANGE_RATE_SCALE} places. */
  readonly rate: string;
  /** The `ExchangeRate.source` value: a market source's record name, or `peg`. */
  readonly source: string;
  /** The market source whose quotes (and date) the rate rests on. */
  readonly market: FxRatesSourceName;
  readonly date: string;
  /** Every input, readable: the market quotes used and any peg. */
  readonly basis: string;
}

function snapshotStamp(s: FxRatesSnapshot): string {
  return `${s.source} ${s.asOf ?? s.date}`;
}

function quoteText(q: QuotedRate): string {
  const text = q.units.toString().padStart(q.scale + 1, "0");
  return q.scale === 0
    ? text
    : `${text.slice(0, text.length - q.scale)}.${text.slice(text.length - q.scale)}`;
}

/**
 * The rate from `from` into `to`, decided by one rule: **a market quote beats a peg**, and among
 * market sources the earlier in `plan.sources` wins. So every source is asked for the pair natively
 * before any is asked through a peg. A peg is applied by multiplying it into the source's own US-dollar
 * quote — a pegged currency is just one more column of that source's table — so a rate between two
 * pegged currencies comes out as the ratio of the two pegs, exactly. No pair is ever crossed between two
 * sources: their dates and observations differ, and a figure resting on both would be traceable to
 * neither. Null when nothing answers; the caller reports the currency as unquoted.
 */
export function resolveFxRate(
  snapshots: readonly FxRatesSnapshot[],
  pegs: ReadonlyMap<string, UsdPeg>,
  from: string,
  to: string,
  scale: number = EXCHANGE_RATE_SCALE,
): ResolvedFxRate | null {
  const native = (s: FxRatesSnapshot, code: string): QuotedRate | null =>
    code === s.base ? { units: 1n, scale: 0 } : (s.rates.get(code) ?? null);
  for (const s of snapshots) {
    const f = native(s, from);
    const t = native(s, to);
    if (f === null || t === null) continue;
    const rate = crossRate(s, from, to, scale);
    if (rate === null) continue;
    const legs = [from, to].filter((c, i, a) => c !== s.base && a.indexOf(c) === i);
    const quotes = legs.map((c) => `${c} ${quoteText(native(s, c) as QuotedRate)}`).join(", ");
    return {
      rate,
      source: FX_RATES_SOURCE_RECORD[s.source],
      market: s.source,
      date: s.date,
      basis: `${snapshotStamp(s)} per ${s.base}: ${quotes === "" ? "same currency" : quotes}`,
    };
  }
  for (const s of snapshots) {
    const usd = native(s, "USD");
    const pegged = (code: string): QuotedRate | null => {
      const n = native(s, code);
      if (n !== null) return n;
      const peg = pegs.get(code);
      if (peg === undefined || usd === null) return null;
      return { units: peg.perUsd.units * usd.units, scale: peg.perUsd.scale + usd.scale };
    };
    const f = pegged(from);
    const t = pegged(to);
    if (f === null || t === null) continue;
    const rates = new Map(s.rates);
    if (from !== s.base) rates.set(from, f);
    if (to !== s.base) rates.set(to, t);
    const augmented: FxRatesSnapshot = { ...s, rates };
    const rate = crossRate(augmented, from, to, scale);
    if (rate === null) continue;
    const pegLegs = [from, to].filter((c, i, a) => native(s, c) === null && a.indexOf(c) === i);
    const marketLegs = [from, to].filter(
      (c, i, a) => native(s, c) !== null && c !== s.base && a.indexOf(c) === i,
    );
    // Two pegged currencies cancel the source's dollar quote exactly, so it is not one of the inputs.
    const marketQuotes = [
      ...marketLegs,
      ...(marketLegs.length === 0 && pegLegs.length === 2 ? [] : s.base === "USD" ? [] : ["USD"]),
    ]
      .filter((c, i, a) => a.indexOf(c) === i)
      .map((c) => `${c} ${quoteText(native(s, c) as QuotedRate)}`);
    const pegText = pegLegs
      .map((c) => {
        const p = pegs.get(c) as UsdPeg;
        return `peg ${c} ${p.text} per USD (${p.authority})`;
      })
      .join("; ");
    return {
      rate,
      source: PEG_SOURCE_RECORD,
      market: s.source,
      date: s.date,
      basis:
        marketQuotes.length === 0
          ? `${pegText}; dated by ${snapshotStamp(s)}`
          : `${pegText}; ${snapshotStamp(s)} per ${s.base}: ${marketQuotes.join(", ")}`,
    };
  }
  return null;
}

/**
 * Pegged currencies a market source also quotes against the dollar, at more than `tolerance` away
 * from the declared peg. The market rate is the one written either way; this names a peg table that
 * may have gone stale, which is the one thing a derived rate cannot say about itself.
 */
export function pegDrift(
  snapshots: readonly FxRatesSnapshot[],
  pegs: ReadonlyMap<string, UsdPeg>,
  tolerance = 0.01,
): string[] {
  const drifted = new Set<string>();
  for (const s of snapshots) {
    for (const peg of pegs.values()) {
      const market = crossRate(s, "USD", peg.code);
      if (market === null) continue;
      const declared = Number(quoteText(peg.perUsd));
      if (Math.abs(Number(market) - declared) / declared > tolerance) drifted.add(peg.code);
    }
  }
  return [...drifted].sort();
}
