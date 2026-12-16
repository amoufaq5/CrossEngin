/**
 * Daily exchange rates from an outside source (ADR-0503), for `erp-core-fx-rate-refresh`.
 *
 * The one source is the European Central Bank's euro foreign-exchange reference rates: published
 * once per TARGET business day at about 16:00 CET, free, needing no credential, and the `ecb`
 * member `ExchangeRate.source` has declared since Phase 1. It quotes about thirty currencies
 * against the euro; a currency it does not quote (AED, SAR and EGP among them) is reported by the
 * run and never guessed — an invented rate is a wrong figure that balances (ADR-0378).
 *
 * A reference rate is what the ECB observed, not a rate anybody traded at. That is the right input
 * for revaluation and for booking a document at the day's rate; it is not a dealing rate.
 */

export const FX_RATES_SOURCES = ["ecb"] as const;
export type FxRatesSourceName = (typeof FX_RATES_SOURCES)[number];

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
    throw new FxRatesUnavailable(`the ECB document carries ${times.length.toString()} dated rate sets, not one`, true);
  }
  const date = times[0] ?? "";
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    throw new FxRatesUnavailable("the ECB document's date is not a calendar date", false);
  }
  const rates = new Map<string, QuotedRate>();
  for (const m of xml.matchAll(RATE_CUBE_RE)) {
    const code = m[2] ?? "";
    const raw = m[4] ?? "";
    if (!CODE_RE.test(code)) throw new FxRatesUnavailable("the ECB document names a currency that is not a three-letter code", false);
    if (code === "EUR") throw new FxRatesUnavailable("the ECB document quotes the euro against itself", false);
    if (rates.has(code)) throw new FxRatesUnavailable(`the ECB document quotes ${code} twice`, false);
    const rate = parseQuotedRate(raw);
    if (rate === null) throw new FxRatesUnavailable(`the ECB document's rate for ${code} is not a positive decimal`, false);
    rates.set(code, rate);
  }
  if (rates.size === 0) throw new FxRatesUnavailable("the ECB document quotes no currency", true);
  return { source: "ecb", base: "EUR", date, rates };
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
  const quote = (code: string): QuotedRate | null => (code === snapshot.base ? one : (snapshot.rates.get(code) ?? null));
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
  return scale === 0 ? text : `${text.slice(0, text.length - scale)}.${text.slice(text.length - scale)}`;
}

/** Largest response read before refusing: the daily document is about 1.5 KB. */
export const FX_RATES_MAX_BYTES = 256 * 1024;

export interface EcbRatesSourceOptions {
  readonly url?: string;
  readonly fetch?: typeof fetch;
  /** How long one successful read is reused, across tenants and runs. Default one hour. */
  readonly cacheMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Plain `http` is accepted only for a loopback host, which is how a test or a local mirror is
 * pointed at; anything else must be `https`, because a rates document read over plain HTTP could
 * be rewritten in transit into a rate every foreign document then posts at.
 */
export function validateFxRatesUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--fx-rates-url is not a URL: ${raw}`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && loopback) return url;
  throw new Error("--fx-rates-url must be https (plain http is accepted for a loopback host only)");
}

export function buildEcbRatesSource(options: EcbRatesSourceOptions = {}): FxRatesSource {
  const url = validateFxRatesUrl(options.url ?? ECB_DAILY_URL).toString();
  const doFetch = options.fetch ?? fetch;
  const cacheMs = options.cacheMs ?? 60 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  let cached: { readonly at: number; readonly snapshot: FxRatesSnapshot } | null = null;
  let inFlight: Promise<FxRatesSnapshot> | null = null;

  const read = async (): Promise<FxRatesSnapshot> => {
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { accept: "application/xml, text/xml" },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      throw new FxRatesUnavailable("the ECB rates document could not be reached", true);
    }
    if (!res.ok) {
      throw new FxRatesUnavailable(`the ECB rates document answered HTTP ${res.status.toString()}`, res.status >= 500 || res.status === 429);
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > FX_RATES_MAX_BYTES) throw new FxRatesUnavailable("the ECB rates document is larger than expected", false);
    const text = await res.text();
    if (text.length > FX_RATES_MAX_BYTES) throw new FxRatesUnavailable("the ECB rates document is larger than expected", false);
    return parseEcbDaily(text);
  };

  return {
    name: "ecb",
    url,
    latest(): Promise<FxRatesSnapshot> {
      if (cached !== null && now() - cached.at < cacheMs) return Promise.resolve(cached.snapshot);
      if (inFlight !== null) return inFlight;
      // One read for every tenant whose run lands in the window, and a failure is not remembered:
      // the next run asks again rather than being refused by a fault that may have passed.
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
