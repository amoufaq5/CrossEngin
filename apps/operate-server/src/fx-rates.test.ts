import { describe, expect, it } from "vitest";

import {
  buildEcbRatesSource,
  crossRate,
  ECB_DAILY_URL,
  FX_RATES_MAX_BYTES,
  FxRatesUnavailable,
  parseEcbDaily,
  parseQuotedRate,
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
    expect(parseEcbDaily(DOC(`<Cube currency="USD" rate="1.0820"/>`)).rates.get("USD")).toEqual({ units: 10820n, scale: 4 });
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
    for (const bad of ["", "1e3", "1.", ".5", "0.0", "NaN", "1,2"]) expect(parseQuotedRate(bad)).toBeNull();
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
    const s = server([() => new Response("down", { status: 503 }), () => new Response(USUAL, { status: 200 })]);
    const src = buildEcbRatesSource({ fetch: s.fetchImpl });
    await expect(src.latest()).rejects.toMatchObject({ retryable: true });
    expect((await src.latest()).date).toBe("2026-12-11");
    const gone = buildEcbRatesSource({ fetch: server([() => new Response("no", { status: 404 })]).fetchImpl });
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
      fetch: server([() => new Response("x".repeat(FX_RATES_MAX_BYTES + 1), { status: 200 })]).fetchImpl,
    });
    await expect(big.latest()).rejects.toThrow(/larger than expected/);
  });
});
