import { describe, expect, it } from "vitest";

import {
  BUILTIN_USD_PEGS,
  buildEcbRatesSource,
  buildOpenExchangeRatesSource,
  composeUsdPegs,
  crossRate,
  ECB_DAILY_URL,
  FX_RATES_MAX_BYTES,
  FX_RATES_SOURCE_RECORD,
  FX_RATES_SOURCES,
  FxRatesUnavailable,
  NOT_USD_PEGGED,
  OPENEXCHANGERATES_APP_ID_VAR,
  orderFxRatesSources,
  parseEcbDaily,
  parseJsonNumberToken,
  parseOpenExchangeRates,
  parseQuotedRate,
  parseUsdPegSpec,
  pegDrift,
  readOpenExchangeRatesAppId,
  resolveFxRate,
  validateFxRatesUrl,
} from "./fx-rates.js";

const DOC = (cubes: string, time = "2026-12-11") => `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
	<gesmes:subject>Reference rates</gesmes:subject>
	<Cube>
		<Cube time='${time}'>
${cubes}
		</Cube>
	</Cube>
</gesmes:Envelope>`;

const USUAL = DOC(`			<Cube currency='USD' rate='1.0820'/>
			<Cube currency='JPY' rate='174.42'/>
			<Cube currency='GBP' rate='0.83505'/>
			<Cube currency='IDR' rate='19898.95'/>`);

describe("parseEcbDaily", () => {
  it("reads the date and every quote as an exact decimal", () => {
    const s = parseEcbDaily(USUAL);
    expect(s).toMatchObject({ source: "ecb", base: "EUR", date: "2026-12-11" });
    expect(s.rates.get("USD")).toEqual({ units: 10820n, scale: 4 });
    expect(s.rates.get("IDR")).toEqual({ units: 1989895n, scale: 2 });
    expect(s.rates.size).toBe(4);
  });

  it("accepts double quotes as well as single", () => {
    expect(parseEcbDaily(DOC(`<Cube currency="USD" rate="1.0820"/>`)).rates.get("USD")).toEqual({
      units: 10820n,
      scale: 4,
    });
  });

  it("refuses a document it can only read in part", () => {
    const refuse = (xml: string) => expect(() => parseEcbDaily(xml)).toThrow(FxRatesUnavailable);
    refuse(DOC(`<Cube currency='USD' rate='1.08'/>`, "2026-02-30"));
    refuse(DOC(`<Cube currency='USD' rate='1.08'/><Cube currency='USD' rate='1.09'/>`));
    refuse(DOC(`<Cube currency='EUR' rate='1'/>`));
    refuse(DOC(`<Cube currency='usd' rate='1.08'/>`));
    refuse(DOC(`<Cube currency='USD' rate='-1.08'/>`));
    refuse(DOC(`<Cube currency='USD' rate='0'/>`));
    refuse(DOC(``));
    refuse("<html>maintenance</html>");
    refuse(USUAL + USUAL);
  });
});

describe("parseQuotedRate", () => {
  it("is a positive decimal or nothing", () => {
    expect(parseQuotedRate("136.80")).toEqual({ units: 13680n, scale: 2 });
    for (const bad of ["", "1e3", "1.", ".5", "0.0", "NaN", "1,2"])
      expect(parseQuotedRate(bad)).toBeNull();
  });
});

describe("crossRate", () => {
  const s = parseEcbDaily(USUAL);

  it("is the euro quote itself into or out of the base", () => {
    expect(crossRate(s, "EUR", "USD")).toBe("1.0820000000");
    expect(crossRate(s, "USD", "EUR")).toBe("0.9242144177");
  });

  it("crosses two quotes exactly, rounding half away from zero at ten places", () => {
    // 1.0820 / 0.83505 = 1.295730794563199...
    expect(crossRate(s, "GBP", "USD")).toBe("1.2957307946");
    // 1.0820 / 19898.95 = 0.0000543747...
    expect(crossRate(s, "IDR", "USD")).toBe("0.0000543747");
    expect(crossRate(s, "USD", "USD")).toBe("1.0000000000");
  });

  it("answers nothing for an unquoted currency or a rate that rounds to zero", () => {
    expect(crossRate(s, "AED", "USD")).toBeNull();
    expect(crossRate(s, "USD", "AED")).toBeNull();
    expect(crossRate(s, "IDR", "USD", 2)).toBeNull();
  });
});

describe("validateFxRatesUrl", () => {
  it("takes https anywhere and plain http only for a loopback host", () => {
    expect(validateFxRatesUrl(ECB_DAILY_URL).host).toBe("www.ecb.europa.eu");
    expect(validateFxRatesUrl("http://127.0.0.1:9/x.xml").port).toBe("9");
    expect(() => validateFxRatesUrl("http://rates.example.com/x.xml")).toThrow(/https/);
    expect(() => validateFxRatesUrl("ftp://localhost/x")).toThrow(/https/);
    expect(() => validateFxRatesUrl("not a url")).toThrow(/not a URL/);
  });
});

describe("buildEcbRatesSource", () => {
  function server(responses: (() => Response)[]) {
    let calls = 0;
    const fetchImpl = (async () => {
      const next = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      if (next === undefined) throw new Error("no response");
      return next();
    }) as unknown as typeof fetch;
    return { fetchImpl, calls: () => calls };
  }

  it("reads once for every caller within the cache window, and again after it", async () => {
    let clock = 0;
    const s = server([() => new Response(USUAL, { status: 200 })]);
    const src = buildEcbRatesSource({ fetch: s.fetchImpl, now: () => clock, cacheMs: 1000 });
    const [a, b] = await Promise.all([src.latest(), src.latest()]);
    expect(a.date).toBe("2026-12-11");
    expect(b).toBe(a);
    expect(s.calls()).toBe(1);
    clock = 1500;
    await src.latest();
    expect(s.calls()).toBe(2);
  });

  it("does not remember a failure, and calls a 5xx retryable and a 4xx not", async () => {
    const s = server([
      () => new Response("down", { status: 503 }),
      () => new Response(USUAL, { status: 200 }),
    ]);
    const src = buildEcbRatesSource({ fetch: s.fetchImpl });
    await expect(src.latest()).rejects.toMatchObject({ retryable: true });
    expect((await src.latest()).date).toBe("2026-12-11");
    const gone = buildEcbRatesSource({
      fetch: server([() => new Response("no", { status: 404 })]).fetchImpl,
    });
    await expect(gone.latest()).rejects.toMatchObject({ retryable: false });
  });

  it("refuses an unreachable source and an oversized body", async () => {
    const unreachable = buildEcbRatesSource({
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    await expect(unreachable.latest()).rejects.toMatchObject({ retryable: true });
    const big = buildEcbRatesSource({
      fetch: server([() => new Response("x".repeat(FX_RATES_MAX_BYTES + 1), { status: 200 })])
        .fetchImpl,
    });
    await expect(big.latest()).rejects.toThrow(/larger than expected/);
  });
});

// ---- ADR-0529: Open Exchange Rates, US-dollar pegs, and resolving a pair across them -------------

const OXR = (rates: string, extra = "") => `{
  "disclaimer": "Usage subject to terms: https://openexchangerates.org/terms",
  "license": "https://openexchangerates.org/license",
  "timestamp": 1781690400,${extra}
  "base": "USD",
  "rates": {
${rates}
  }
}`;
// 1781690400 is 2026-06-17T10:00:00Z.
const OXR_LIMITED = OXR(`    "EGP": 48.6125,
    "EUR": 0.924214,
    "KWD": 0.307512,
    "USD": 1`);
const OXR_FULL = OXR(`    "AED": 3.6729,
    "EGP": 48.6125,
    "EUR": 0.924214,
    "KWD": 0.307512,
    "SAR": 3.7505,
    "USD": 1`);

describe("parseJsonNumberToken", () => {
  it("reads a JSON number's own text exactly, exponents included", () => {
    expect(parseJsonNumberToken("3.6725")).toEqual({ units: 36725n, scale: 4 });
    expect(parseJsonNumberToken("1.7e-5")).toEqual({ units: 17n, scale: 6 });
    expect(parseJsonNumberToken("2E3")).toEqual({ units: 2000n, scale: 0 });
    expect(parseJsonNumberToken("1")).toEqual({ units: 1n, scale: 0 });
    for (const bad of ["0", "-1.2", "0.0", "1e999", "x", ""])
      expect(parseJsonNumberToken(bad)).toBeNull();
  });
});

describe("parseOpenExchangeRates", () => {
  it("reads base, the timestamp's UTC date and every quote from its source text", () => {
    const s = parseOpenExchangeRates(OXR_LIMITED);
    expect(s).toMatchObject({
      source: "openexchangerates",
      base: "USD",
      date: "2026-06-17",
      asOf: "2026-06-17T10:00:00.000Z",
    });
    expect(s.rates.get("EGP")).toEqual({ units: 486125n, scale: 4 });
    // The base's own 1 is not a quote.
    expect(s.rates.has("USD")).toBe(false);
    expect(s.rates.size).toBe(3);
    // A long fraction is read as written, not through a double.
    expect(
      parseOpenExchangeRates(OXR(`"BTC": 0.000017123456789012345, "USD": 1`)).rates.get("BTC"),
    ).toEqual({
      units: 17123456789012345n,
      scale: 21,
    });
  });

  it("refuses a document it can only read in part", () => {
    const refuse = (text: string, re: RegExp) =>
      expect(() => parseOpenExchangeRates(text)).toThrow(re);
    refuse("not json", /not JSON/);
    refuse("[1,2]", /not an object/);
    refuse(
      `{"error": true, "status": 401, "message": "invalid_app_id"}`,
      /refused the request \(invalid_app_id\)/,
    );
    refuse(OXR(`"EGP": 48.6, "EGP": 49.1`), /twice/);
    refuse(OXR(`"egp": 48.6`), /three-letter/);
    refuse(OXR(`"EGP": -48.6`), /EGP is not a positive number/);
    refuse(OXR(`"EGP": 0`), /EGP is not a positive number/);
    refuse(OXR(`"EGP": "48.6"`), /EGP is not a positive number/);
    refuse(OXR(`"EGP": 48.6, "USD": 1.01`), /base USD at other than 1/);
    refuse(OXR(``), /quotes no currency/);
    refuse(OXR_LIMITED.replace('"base": "USD"', '"base": "usd"'), /three-letter base/);
    refuse(OXR_LIMITED.replace("1781690400", "1781690400.5"), /timestamp/);
    refuse(
      OXR_LIMITED.replace('"rates": {', '"rates": [').replace(/}\n}$/, "]\n}"),
      /rates object|not JSON/,
    );
  });
});

describe("buildOpenExchangeRatesSource", () => {
  it("sends the app id in a header and never in the URL", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const src = buildOpenExchangeRatesSource({
      appId: "a".repeat(32),
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, auth: new Headers(init.headers).get("authorization") });
        return new Response(OXR_LIMITED, { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(src.url).toBe("https://openexchangerates.org/api/latest.json");
    expect((await src.latest()).date).toBe("2026-06-17");
    expect(seen).toEqual([
      { url: "https://openexchangerates.org/api/latest.json", auth: `Token ${"a".repeat(32)}` },
    ]);
    expect(src.url).not.toContain("a".repeat(32));
  });

  it("calls a rejected app id not retryable and a 429 retryable", async () => {
    const answer = (status: number) =>
      buildOpenExchangeRatesSource({
        appId: "b".repeat(32),
        fetch: (async () =>
          new Response(`{"error":true,"status":${String(status)}}`, {
            status,
          })) as unknown as typeof fetch,
      });
    await expect(answer(401).latest()).rejects.toMatchObject({ retryable: false });
    await expect(answer(429).latest()).rejects.toMatchObject({ retryable: true });
  });

  it("takes the app id from the environment only, refusing an absent or malformed one by name", () => {
    expect(
      readOpenExchangeRatesAppId({ [OPENEXCHANGERATES_APP_ID_VAR]: ` ${"c".repeat(32)} ` }),
    ).toBe("c".repeat(32));
    expect(() => readOpenExchangeRatesAppId({})).toThrow(/OPENEXCHANGERATES_APP_ID/);
    expect(() =>
      readOpenExchangeRatesAppId({ [OPENEXCHANGERATES_APP_ID_VAR]: "has spaces and; stuff" }),
    ).toThrow(/not an app id/);
    expect(() => buildOpenExchangeRatesSource({ appId: "short" })).toThrow(/not an app id/);
    expect(() =>
      buildOpenExchangeRatesSource({ appId: "d".repeat(32), url: "http://rates.example.com/x" }),
    ).toThrow(/--fx-rates-openexchangerates-url must be https/);
  });
});

describe("US-dollar pegs", () => {
  it("ship the six currencies whose central banks fix them to the dollar, and refuse KWD, EGP and USD", () => {
    expect(Object.fromEntries([...BUILTIN_USD_PEGS.values()].map((p) => [p.code, p.text]))).toEqual(
      {
        AED: "3.6725",
        SAR: "3.75",
        QAR: "3.64",
        BHD: "0.376",
        OMR: "0.3845",
        JOD: "0.709",
      },
    );
    for (const code of Object.keys(NOT_USD_PEGGED)) {
      expect(BUILTIN_USD_PEGS.has(code)).toBe(false);
      expect(() => parseUsdPegSpec(`${code}=1.5`)).toThrow(new RegExp(code));
    }
  });

  it("parse a declared peg strictly", () => {
    expect(parseUsdPegSpec("AED=3.6730")).toMatchObject({
      code: "AED",
      text: "3.6730",
      authority: "declared by the operator",
    });
    for (const bad of ["AED", "aed=3.6725", "AED=0", "AED=-1", "AED=3,67", "AEDX=3"])
      expect(() => parseUsdPegSpec(bad)).toThrow();
  });

  it("let a declared figure override the built-in one", () => {
    const pegs = composeUsdPegs(true, [parseUsdPegSpec("AED=3.6730"), parseUsdPegSpec("XCD=2.70")]);
    expect(pegs.get("AED")?.text).toBe("3.6730");
    expect(pegs.get("SAR")?.text).toBe("3.75");
    expect(pegs.get("XCD")?.text).toBe("2.70");
    expect(composeUsdPegs(false, []).size).toBe(0);
  });
});

describe("resolveFxRate", () => {
  const ecb = parseEcbDaily(USUAL);
  const oxrLimited = parseOpenExchangeRates(OXR_LIMITED);
  const oxrFull = parseOpenExchangeRates(OXR_FULL);
  const pegs = composeUsdPegs(true, []);

  it("derives every pegged currency from the ECB's dollar quote, recorded as a peg dated the ECB's day", () => {
    const expected: Record<string, string> = {
      AED: "3.6725000000",
      SAR: "3.7500000000",
      QAR: "3.6400000000",
      BHD: "0.3760000000",
      OMR: "0.3845000000",
      JOD: "0.7090000000",
    };
    for (const [code, rate] of Object.entries(expected)) {
      const r = resolveFxRate([ecb], pegs, "USD", code);
      expect(r).toMatchObject({ rate, source: "peg", market: "ecb", date: "2026-12-11" });
      expect(r?.basis).toContain(`peg ${code} ${BUILTIN_USD_PEGS.get(code)?.text ?? ""} per USD`);
    }
    expect(resolveFxRate([ecb], pegs, "AED", "USD")?.rate).toBe("0.2722940776");
  });

  it("crosses a pegged currency through the euro, the dollar, or another peg", () => {
    // 1.0820 × 3.6725
    const eur = resolveFxRate([ecb], pegs, "EUR", "AED");
    expect(eur).toMatchObject({ rate: "3.9736450000", source: "peg", market: "ecb" });
    expect(eur?.basis).toBe(
      "peg AED 3.6725 per USD (Central Bank of the UAE); ecb 2026-12-11 per EUR: USD 1.0820",
    );
    // 1.0820 × 3.6725 / 0.83505
    expect(resolveFxRate([ecb], pegs, "GBP", "AED")?.rate).toBe("4.7585713430");
    // Two pegs: the ECB's dollar quote cancels exactly, and is not listed as an input.
    const sar = resolveFxRate([ecb], pegs, "SAR", "AED");
    expect(sar).toMatchObject({ rate: "0.9793333333", source: "peg" });
    expect(sar?.basis).toBe(
      "peg SAR 3.75 per USD (Saudi Central Bank (SAMA)); peg AED 3.6725 per USD (Central Bank of the UAE); dated by ecb 2026-12-11",
    );
    expect(resolveFxRate([ecb], pegs, "AED", "SAR")?.rate).toBe("1.0211027910");
    expect(resolveFxRate([ecb], pegs, "QAR", "AED")?.rate).toBe("1.0089285714");
    expect(resolveFxRate([ecb], pegs, "BHD", "AED")?.rate).toBe("9.7672872340");
    // A peg through a dollar-based source: its base is the dollar, so no dollar quote is an input.
    const egp = resolveFxRate([oxrLimited], pegs, "AED", "EGP");
    expect(egp).toMatchObject({
      rate: "13.2368958475",
      source: "peg",
      market: "openexchangerates",
      date: "2026-06-17",
    });
    expect(egp?.basis).toBe(
      "peg AED 3.6725 per USD (Central Bank of the UAE); openexchangerates 2026-06-17T10:00:00.000Z per USD: EGP 48.6125",
    );
    expect(resolveFxRate([oxrLimited], pegs, "EGP", "AED")?.rate).toBe("0.0755464130");
    expect(resolveFxRate([oxrLimited], pegs, "KWD", "AED")?.rate).toBe("11.9426233773");
  });

  it("serves a floating currency from the market source, crossed through its dollar base", () => {
    const r = resolveFxRate([ecb, oxrLimited], pegs, "EUR", "EGP");
    expect(r).toMatchObject({
      rate: "52.5987487746",
      source: "provider",
      market: "openexchangerates",
    });
    expect(r?.basis).toBe(
      "openexchangerates 2026-06-17T10:00:00.000Z per USD: EUR 0.924214, EGP 48.6125",
    );
    expect(resolveFxRate([ecb, oxrLimited], pegs, "USD", "EGP")?.rate).toBe("48.6125000000");
  });

  it("takes a market quote over a peg, and the ECB over a later source, whatever order they come in", () => {
    // The provider quotes AED itself, so the peg is not used for it…
    expect(resolveFxRate([ecb, oxrFull], pegs, "USD", "AED")).toMatchObject({
      rate: "3.6729000000",
      source: "provider",
    });
    // …and a pair the ECB quotes is the ECB's even though the provider quotes it too.
    expect(resolveFxRate([ecb, oxrFull], pegs, "EUR", "USD")).toMatchObject({
      rate: "1.0820000000",
      source: "ecb",
    });
    // With only the ECB the peg answers, recorded as one.
    expect(resolveFxRate([ecb], pegs, "USD", "AED")).toMatchObject({ source: "peg" });
    expect(orderFxRatesSources(["openexchangerates", "ecb"])).toEqual(["ecb", "openexchangerates"]);
    expect(FX_RATES_SOURCES).toEqual(["ecb", "openexchangerates"]);
    expect(FX_RATES_SOURCE_RECORD).toEqual({ ecb: "ecb", openexchangerates: "provider" });
  });

  it("never crosses a pair between two sources, and derives nothing for an unpegged, unquoted currency", () => {
    // GBP is the ECB's alone and EGP the provider's alone: no figure rests on both.
    expect(resolveFxRate([ecb, oxrLimited], pegs, "GBP", "EGP")).toBeNull();
    expect(resolveFxRate([ecb], pegs, "KWD", "USD")).toBeNull();
    expect(resolveFxRate([ecb], composeUsdPegs(false, []), "AED", "USD")).toBeNull();
  });
});

describe("pegDrift", () => {
  const pegs = composeUsdPegs(true, []);
  it("names a peg a market source quotes more than 1% away from it, and nothing within", () => {
    expect(pegDrift([parseOpenExchangeRates(OXR_FULL)], pegs)).toEqual([]);
    expect(pegDrift([parseOpenExchangeRates(OXR(`"SAR": 3.95, "AED": 3.6729`))], pegs)).toEqual([
      "SAR",
    ]);
    expect(pegDrift([parseEcbDaily(USUAL)], pegs)).toEqual([]);
  });
});
