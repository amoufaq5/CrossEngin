import { StripeClient } from "@crossengin/billing-stripe";
import { ACCEPTED_MODULE_CATALOG } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  formatCatalogSetupReport,
  parseStripeCatalogArgs,
  resolveStripeApiBaseUrl,
  resolveStripeCatalogKey,
  runStripeCatalogCommand,
  setUpStripeCatalog,
} from "./stripe-catalog.js";

/**
 * A fake of the Stripe API's HTTP surface — products, prices, coupons and meters — driven through
 * the real `StripeClient`, so the test covers the form encoding and the response mapping as well as
 * the set-up logic.
 */
class FakeStripeApi {
  readonly products = new Map<string, Record<string, unknown>>();
  readonly prices: Record<string, unknown>[] = [];
  readonly coupons = new Map<string, Record<string, unknown>>();
  readonly meters: Record<string, unknown>[] = [];
  readonly requests: { method: string; path: string; body: string }[] = [];
  readonly idempotencyKeys: string[] = [];

  fetch = async (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ) => {
    const u = new URL(url);
    const body = new URLSearchParams(init.body ?? "");
    this.requests.push({ method: init.method, path: u.pathname, body: init.body ?? "" });
    if (init.headers["idempotency-key"] !== undefined)
      this.idempotencyKeys.push(init.headers["idempotency-key"]);
    const ok = (json: unknown) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(json),
    });
    const notFound = () => ({
      ok: false,
      status: 404,
      text: async () =>
        JSON.stringify({ error: { type: "invalid_request_error", message: "No such object" } }),
    });
    if (init.method === "GET" && u.pathname.startsWith("/v1/products/")) {
      const p = this.products.get(decodeURIComponent(u.pathname.slice("/v1/products/".length)));
      return p === undefined ? notFound() : ok(p);
    }
    if (init.method === "POST" && u.pathname === "/v1/products") {
      const p = { id: body.get("id"), name: body.get("name") };
      this.products.set(String(p.id), p);
      return ok(p);
    }
    if (init.method === "GET" && u.pathname === "/v1/prices") {
      const keys = u.searchParams.getAll("lookup_keys[]");
      return ok({ data: this.prices.filter((p) => keys.includes(String(p["lookup_key"]))) });
    }
    if (init.method === "POST" && u.pathname === "/v1/prices") {
      const p = {
        id: `price_${this.prices.length.toString()}`,
        lookup_key: body.get("lookup_key"),
        product: body.get("product"),
        unit_amount: Number(body.get("unit_amount")),
        currency: body.get("currency"),
        active: true,
        recurring: {
          interval: body.get("recurring[interval]"),
          usage_type: body.get("recurring[usage_type]"),
          meter: body.get("recurring[meter]"),
        },
      };
      this.prices.push(p);
      return ok(p);
    }
    if (init.method === "GET" && u.pathname.startsWith("/v1/coupons/")) {
      const c = this.coupons.get(decodeURIComponent(u.pathname.slice("/v1/coupons/".length)));
      if (c === undefined) return notFound();
      // Stripe answers `applies_to` only when it is expanded; a fake that always answered it would
      // pass a client that forgot the expand.
      const { applies_to, ...rest } = c;
      return ok(u.searchParams.getAll("expand[]").includes("applies_to") ? c : rest);
    }
    if (init.method === "POST" && u.pathname === "/v1/coupons") {
      const products = [...body.keys()]
        .filter((k) => k.startsWith("applies_to[products]"))
        .map((k) => body.get(k));
      const metadata = Object.fromEntries(
        [...body.keys()]
          .filter((k) => k.startsWith("metadata["))
          .map((k) => [k.slice(9, -1), body.get(k)]),
      );
      const c: Record<string, unknown> = {
        id: body.get("id"),
        name: body.get("name"),
        percent_off: Number(body.get("percent_off")),
        duration: body.get("duration"),
        duration_in_months: body.has("duration_in_months")
          ? Number(body.get("duration_in_months"))
          : null,
        metadata,
        ...(products.length > 0 ? { applies_to: { products } } : {}),
      };
      this.coupons.set(String(c["id"]), c);
      return ok(c);
    }
    if (init.method === "GET" && u.pathname === "/v1/billing/meters")
      return ok({ data: this.meters });
    if (init.method === "POST" && u.pathname === "/v1/billing/meters") {
      const m = {
        id: `mtr_${this.meters.length.toString()}`,
        event_name: body.get("event_name"),
        status: "active",
      };
      this.meters.push(m);
      return ok(m);
    }
    throw new Error(`unexpected ${init.method} ${u.pathname}`);
  };

  client(): StripeClient {
    return new StripeClient({
      apiKey: "sk_test_x",
      fetchImpl: this.fetch,
      baseUrl: "http://stripe.test",
    });
  }
}

describe("setUpStripeCatalog", () => {
  it("plans without writing: everything would be created on an empty account", async () => {
    const api = new FakeStripeApi();
    const report = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, {
      apply: false,
    });
    expect(report.applied).toBe(false);
    expect(api.requests.filter((r) => r.method === "POST")).toEqual([]);
    const counts = report.actions.reduce<Record<string, number>>(
      (acc, a) => ({ ...acc, [`${a.kind}:${a.state}`]: (acc[`${a.kind}:${a.state}`] ?? 0) + 1 }),
      {},
    );
    expect(counts).toEqual({
      "product:would_create": 4,
      "meter:would_create": 1,
      "price:would_create": 32,
      "coupon:would_create": 2,
    });
  });

  it("creates four products, one meter, thirty-two prices and the two coupons, and a second run creates nothing", async () => {
    const api = new FakeStripeApi();
    const first = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    expect(first.ok).toBe(true);
    expect(api.products.size).toBe(4);
    expect(api.meters).toHaveLength(1);
    expect(api.prices).toHaveLength(32);
    expect(api.coupons.get("crossengin_nonprofit_30")).toMatchObject({
      percent_off: 30,
      duration: "forever",
    });
    expect(api.coupons.get("crossengin_nonprofit_30")?.["applies_to"]).toBeUndefined();
    expect(api.coupons.get("crossengin_crm_pharma_first_month_free")).toMatchObject({
      percent_off: 100,
      duration: "once",
      applies_to: { products: ["crossengin_crm_pharma"] },
      metadata: { crossengin_module: "crm_pharma", crossengin_offer: "first_month_free" },
    });
    // The restriction names a product this run created, so --apply never makes a coupon that points
    // at nothing.
    expect(api.products.has("crossengin_crm_pharma")).toBe(true);
    const posts = api.requests.filter((r) => r.method === "POST").length;
    const second = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    expect(api.requests.filter((r) => r.method === "POST").length).toBe(posts);
    expect(second.actions.every((a) => a.state === "exists")).toBe(true);
  });

  it("prices a year at ten months, and the AI overage at one cent a unit on the meter", async () => {
    const api = new FakeStripeApi();
    await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    const byKey = new Map(api.prices.map((p) => [String(p["lookup_key"]), p]));
    expect(byKey.get("crossengin_erp_core_u10_month")).toMatchObject({
      unit_amount: 14_900,
      currency: "usd",
    });
    expect(byKey.get("crossengin_erp_core_u10_year")).toMatchObject({ unit_amount: 149_000 });
    expect(byKey.get("crossengin_erp_industry_pack_u200_month")).toMatchObject({
      unit_amount: 59_000,
    });
    expect(byKey.get("crossengin_crm_pharma_u100_year")).toMatchObject({ unit_amount: 1_199_000 });
    expect(byKey.get("crossengin_ai_overage_month")).toMatchObject({
      unit_amount: 1,
      recurring: { interval: "month", usage_type: "metered", meter: "mtr_0" },
    });
    expect(api.idempotencyKeys).toContain("crossengin-price-crossengin_erp_core_u10_month");
  });

  it("reports a price that exists with another amount and leaves it alone", async () => {
    const api = new FakeStripeApi();
    api.prices.push({
      id: "price_old",
      lookup_key: "crossengin_erp_core_u10_month",
      unit_amount: 12_900,
      currency: "usd",
      active: true,
      recurring: { interval: "month", usage_type: "licensed" },
    } satisfies Record<string, unknown>);
    const report = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    expect(report.ok).toBe(false);
    expect(report.actions.find((a) => a.key === "crossengin_erp_core_u10_month")).toMatchObject({
      state: "mismatch",
      detail: "price_old: amount 12900 ≠ 14900",
    });
    expect(
      api.prices.filter((p) => p["lookup_key"] === "crossengin_erp_core_u10_month"),
    ).toHaveLength(1);
    expect(formatCatalogSetupReport(report)).toContain("mismatch");
  });
});

describe("the stripe-catalog command's inputs", () => {
  it("parses --apply, --plan-catalog and --format, and refuses anything else", () => {
    expect(parseStripeCatalogArgs(["--apply", "--format", "json"])).toEqual({
      help: false,
      apply: true,
      planCatalogFile: null,
      format: "json",
    });
    expect(() => parseStripeCatalogArgs(["--key", "sk"])).toThrow(/unknown argument/);
  });

  it("reads the key from the environment, refusing two that differ", () => {
    expect(resolveStripeCatalogKey({ STRIPE_SECRET_KEY: "sk_a" })).toBe("sk_a");
    expect(resolveStripeCatalogKey({ STRIPE_API_KEY: "sk_a", STRIPE_SECRET_KEY: "sk_a" })).toBe(
      "sk_a",
    );
    expect(() =>
      resolveStripeCatalogKey({ STRIPE_API_KEY: "sk_a", STRIPE_SECRET_KEY: "sk_b" }),
    ).toThrow(/differ/);
    expect(() => resolveStripeCatalogKey({})).toThrow(/needs STRIPE_API_KEY/);
  });

  it("admits https anywhere and plain http only on loopback", () => {
    expect(resolveStripeApiBaseUrl(undefined)).toBeNull();
    expect(resolveStripeApiBaseUrl("http://127.0.0.1:12111/")).toBe("http://127.0.0.1:12111");
    expect(resolveStripeApiBaseUrl("https://stripe-mock.internal")).toBe(
      "https://stripe-mock.internal",
    );
    expect(() => resolveStripeApiBaseUrl("http://stripe.example.com")).toThrow(/loopback/);
  });
});

describe("the stripe-catalog command end to end", () => {
  function io(env: Record<string, string | undefined>, fetchImpl?: FakeStripeApi["fetch"]) {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        env,
        stdout: (t: string) => out.push(t),
        stderr: (t: string) => err.push(t),
        ...(fetchImpl !== undefined ? { fetchImpl: fetchImpl as never } : {}),
      },
    };
  }

  it("plans without --apply, creates with it, and creates nothing on a second run", async () => {
    const api = new FakeStripeApi();
    const plan = io({ STRIPE_API_KEY: "sk_test_x" }, api.fetch);
    expect(await runStripeCatalogCommand([], plan.io)).toBe(0);
    expect(plan.out.join("")).toContain("would_create");
    expect(api.prices).toHaveLength(0);

    const apply = io({ STRIPE_API_KEY: "sk_test_x" }, api.fetch);
    expect(await runStripeCatalogCommand(["--apply"], apply.io)).toBe(0);
    expect(api.prices).toHaveLength(32);

    const again = io({ STRIPE_API_KEY: "sk_test_x" }, api.fetch);
    expect(await runStripeCatalogCommand(["--apply", "--format", "json"], again.io)).toBe(0);
    const report = JSON.parse(again.out.join("")) as { actions: { state: string }[] };
    expect(report.actions.every((a) => a.state === "exists")).toBe(true);
    expect(api.prices).toHaveLength(32);
  });

  it("is a usage error with no key, names no key, and never calls Stripe", async () => {
    const api = new FakeStripeApi();
    const run = io({}, api.fetch);
    expect(await runStripeCatalogCommand(["--apply"], run.io)).toBe(2);
    expect(run.err.join("")).toContain("needs STRIPE_API_KEY");
    expect(api.requests).toHaveLength(0);

    const secret = io(
      { STRIPE_API_KEY: "sk_live_secret_value", STRIPE_API_BASE_URL: "http://stripe.example.com" },
      api.fetch,
    );
    expect(await runStripeCatalogCommand([], secret.io)).toBe(2);
    expect(secret.err.join("")).not.toContain("sk_live_secret_value");
  });

  it("prints its help", async () => {
    const run = io({});
    expect(await runStripeCatalogCommand(["--help"], run.io)).toBe(0);
    expect(run.out.join("")).toContain("operate-server stripe-catalog");
  });
});

// ADR-0536: a product-limited coupon is created with its restriction and metadata, and an existing
// coupon whose terms differ is reported, never changed.
describe("setUpStripeCatalog — coupons", () => {
  const CRM = "crossengin_crm_pharma_first_month_free";
  const posts = (api: FakeStripeApi): number =>
    api.requests.filter((r) => r.method === "POST").length;

  it("plans the CRM coupon with its terms and the product it is limited to", async () => {
    const api = new FakeStripeApi();
    const report = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, {
      apply: false,
    });
    expect(report.actions.find((a) => a.key === CRM)).toEqual({
      kind: "coupon",
      key: CRM,
      state: "would_create",
      detail: "100% off, once, on crossengin_crm_pharma",
    });
  });

  it.each([
    [
      "an unrestricted coupon",
      { applies_to: undefined },
      "applies to every product ≠ crossengin_crm_pharma",
    ],
    [
      "another product",
      { applies_to: { products: ["crossengin_erp_core"] } },
      "applies to crossengin_erp_core ≠ crossengin_crm_pharma",
    ],
    ["another duration", { duration: "forever" }, "duration forever ≠ once"],
    ["another percentage", { percent_off: 50 }, "percent off 50 ≠ 100"],
    [
      "other declared metadata",
      { metadata: { crossengin_module: "erp_core", crossengin_offer: "first_month_free" } },
      'metadata crossengin_module "erp_core" ≠ "crm_pharma"',
    ],
  ])("reports %s and changes nothing", async (_label, over, detail) => {
    const api = new FakeStripeApi();
    await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    const stored = { ...api.coupons.get(CRM), ...over } as Record<string, unknown>;
    if (stored["applies_to"] === undefined) delete stored["applies_to"];
    api.coupons.set(CRM, stored);
    const before = posts(api);
    const report = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    expect(report.ok).toBe(false);
    expect(report.actions.find((a) => a.key === CRM)).toMatchObject({ state: "mismatch", detail });
    expect(posts(api)).toBe(before);
    expect(formatCatalogSetupReport(report)).toContain("a coupon's terms cannot be changed");
  });

  it("does not compare the name or metadata keys the catalog does not declare, which the dashboard may edit", async () => {
    const api = new FakeStripeApi();
    await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    const stored = api.coupons.get(CRM) ?? {};
    api.coupons.set(CRM, {
      ...stored,
      name: "Renamed in the dashboard",
      metadata: { ...(stored["metadata"] as Record<string, string>), note: "launch offer" },
    });
    const report = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, { apply: true });
    expect(report.actions.find((a) => a.key === CRM)?.state).toBe("exists");
  });

  it("finds the non-profit coupon an earlier version created, with no metadata, as matching", async () => {
    const api = new FakeStripeApi();
    api.coupons.set("crossengin_nonprofit_30", {
      id: "crossengin_nonprofit_30",
      percent_off: 30,
      duration: "forever",
    });
    const report = await setUpStripeCatalog(api.client(), ACCEPTED_MODULE_CATALOG, {
      apply: false,
    });
    expect(report.actions.find((a) => a.key === "crossengin_nonprofit_30")?.state).toBe("exists");
  });
});
