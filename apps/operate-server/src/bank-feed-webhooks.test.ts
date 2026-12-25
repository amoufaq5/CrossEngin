import { createHmac, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  openBankFeedValue,
  openTenantToken,
  resolveBankFeedSecret,
  sealBankFeedValue,
  sealTenantToken,
  bankFeedDigest,
  negateDecimal,
  decimalOf,
  windowStart,
} from "./bank-feed-model.js";
import { tinkExternalUserId } from "./bank-feed-tink.js";
import {
  bankFeedWebhookTarget,
  buildBankFeedWebhookInterceptor,
  verifyLeanSignature,
} from "./bank-feed-webhooks.js";

const SECRET = randomBytes(32);
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LEAN_SECRET = "lean-webhook-secret";
const WHEN = new Date(1_800_000_000_000).toISOString();

/** Deliveries remembered in memory, as the table remembers them. */
function memoryDeliveries() {
  const seen = new Set<string>();
  return {
    seen,
    rememberOnce: async (provider: string, digest: string) => {
      const key = `${provider}:${digest}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  };
}

describe("bank feed sealing", () => {
  it("opens a value only under the tenant, connection and field it was sealed for", () => {
    const sealed = sealBankFeedValue(SECRET, TENANT, "bfc_a", "credentials", { refreshToken: "r" });
    expect(openBankFeedValue(SECRET, TENANT, "bfc_a", "credentials", sealed)).toEqual({
      refreshToken: "r",
    });
    expect(openBankFeedValue(SECRET, OTHER, "bfc_a", "credentials", sealed)).toBeNull();
    expect(openBankFeedValue(SECRET, TENANT, "bfc_b", "credentials", sealed)).toBeNull();
    expect(openBankFeedValue(SECRET, TENANT, "bfc_a", "account", sealed)).toBeNull();
    expect(openBankFeedValue(randomBytes(32), TENANT, "bfc_a", "credentials", sealed)).toBeNull();
    expect(sealed).not.toContain("refreshToken");
  });

  it("seals the tenant into an opaque token a webhook can route by", () => {
    const token = sealTenantToken(SECRET, TENANT);
    expect(token).not.toContain(TENANT);
    expect(openTenantToken(SECRET, token)).toBe(TENANT);
    expect(openTenantToken(randomBytes(32), token)).toBeNull();
    expect(openTenantToken(SECRET, `${token}x`)).toBeNull();
  });

  it("digests a handle per provider", () => {
    expect(bankFeedDigest(SECRET, "plaid", "item")).not.toBe(
      bankFeedDigest(SECRET, "tink", "item"),
    );
    expect(bankFeedDigest(SECRET, "plaid", "item")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses an absent or weak secret", () => {
    expect(resolveBankFeedSecret({})).toMatchObject({ ok: false, refusal: "secret_absent" });
    expect(resolveBankFeedSecret({ BANK_FEED_SECRET: "short" })).toMatchObject({
      ok: false,
      refusal: "secret_refused",
    });
    expect(resolveBankFeedSecret({ BANK_FEED_SECRET: randomBytes(32).toString("base64") }).ok).toBe(
      true,
    );
  });

  it("handles decimals as text and starts a first sync 90 days back", () => {
    expect(decimalOf(100.5)).toBe("100.5");
    expect(decimalOf("1e3")).toBeNull();
    expect(negateDecimal("12.50")).toBe("-12.50");
    expect(negateDecimal("-3")).toBe("3");
    expect(windowStart(null, new Date("2026-12-31T00:00:00Z"))).toBe("2026-10-02");
    expect(windowStart("2026-12-20", new Date("2026-12-31T00:00:00Z"))).toBe("2026-12-17");
  });
});

describe("bank feed webhooks", () => {
  const events: unknown[][] = [];
  const service = {
    onProviderEvent: async (...args: unknown[]) => {
      events.push(args);
    },
  };
  const pending: Promise<void>[] = [];
  const intercept = buildBankFeedWebhookInterceptor({
    service: service as never,
    secret: SECRET,
    lean: {
      webhookSecret: LEAN_SECRET,
      appUserIdOf: async (c) => (c === "cust-1" ? sealTenantToken(SECRET, TENANT) : null),
    },
    tink: { webhookSecret: "tink-secret" },
    plaid: {
      verify: async (jwt) => (jwt === "good" ? { ok: true } : { ok: false, reason: "bad token" }),
    },
    now: () => new Date(1_800_000_000_000),
    defer: (work) => void pending.push(work()),
  });
  const req = (url: string, headers: Record<string, string>) => ({ method: "POST", url, headers });
  const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

  it("recognises only its own paths", () => {
    expect(bankFeedWebhookTarget("/v1/webhooks/bank-feeds/lean")).toEqual({
      provider: "lean",
      token: null,
    });
    expect(
      bankFeedWebhookTarget("/v1/webhooks/bank-feeds/plaid/abcdefghijklmnopqrstuvwxyz")?.provider,
    ).toBe("plaid");
    expect(bankFeedWebhookTarget("/v1/webhooks/bank-feeds/truelayer")).toBeNull();
    expect(bankFeedWebhookTarget("/v1/invoices")).toBeNull();
  });

  it("verifies Lean's signature over the raw body and refuses a bad one", async () => {
    const body = json({
      type: "results.ready",
      event_id: "ev-1",
      timestamp: WHEN,
      payload: { customer_id: "cust-1" },
    });
    const sig = `sha512=${createHmac("sha512", LEAN_SECRET).update(body).digest("hex")}`;
    expect(verifyLeanSignature(body, sig, LEAN_SECRET)).toBe(true);
    const bad = await intercept(
      req("/v1/webhooks/bank-feeds/lean", { "lean-signature": `sha512=${"0".repeat(128)}` }),
      body,
    );
    expect(bad?.status).toBe(401);
    const unsigned = await intercept(req("/v1/webhooks/bank-feeds/lean", {}), body);
    expect(unsigned?.status).toBe(401);
    const ok = await intercept(
      req("/v1/webhooks/bank-feeds/lean", { "lean-signature": sig }),
      body,
    );
    expect(ok?.status).toBe(200);
    await Promise.all(pending.splice(0));
    expect(events.pop()).toEqual([TENANT, "lean", "cust-1", "changed", "results.ready"]);
  });

  it("reads a revoked Lean consent as an ended consent", async () => {
    const body = json({
      type: "entity.updated",
      event_id: "ev-2",
      timestamp: WHEN,
      payload: { customer_id: "cust-1", consents: [{ status: "REVOKED" }] },
    });
    const sig = `sha512=${createHmac("sha512", LEAN_SECRET).update(body).digest("hex")}`;
    await intercept(req("/v1/webhooks/bank-feeds/lean", { "lean-signature": sig }), body);
    await Promise.all(pending.splice(0));
    expect(events.pop()).toEqual([
      TENANT,
      "lean",
      "cust-1",
      "consent_ended",
      "lean_consent_revoked",
    ]);
  });

  it("verifies Tink's timestamped signature and routes by the external user id", async () => {
    const ext = tinkExternalUserId(sealTenantToken(SECRET, TENANT));
    const body = json({
      context: { userId: "u1", externalUserId: ext },
      content: { credentialsStatus: "SESSION_EXPIRED" },
      event: "refresh:finished",
    });
    const t = "1800000000";
    const sig = createHmac("sha256", "tink-secret").update(`${t}.`).update(body).digest("hex");
    const ok = await intercept(
      req("/v1/webhooks/bank-feeds/tink", { "x-tink-signature": `t=${t},v1=${sig}` }),
      body,
    );
    expect(ok?.status).toBe(200);
    await Promise.all(pending.splice(0));
    expect(events.pop()).toEqual([TENANT, "tink", "u1", "consent_ended", "tink_session_expired"]);
    const stale = await intercept(
      req("/v1/webhooks/bank-feeds/tink", { "x-tink-signature": `t=1700000000,v1=${sig}` }),
      body,
    );
    expect(stale?.status).toBe(401);
  });

  it("refuses a forged Plaid webhook and routes a verified one by its path token", async () => {
    const token = sealTenantToken(SECRET, TENANT);
    const body = json({
      item_id: "item-1",
      webhook_type: "ITEM",
      webhook_code: "ERROR",
      error: { error_code: "ITEM_LOGIN_REQUIRED" },
    });
    const forged = await intercept(
      req(`/v1/webhooks/bank-feeds/plaid/${token}`, { "plaid-verification": "forged" }),
      body,
    );
    expect(forged?.status).toBe(401);
    const ok = await intercept(
      req(`/v1/webhooks/bank-feeds/plaid/${token}`, { "plaid-verification": "good" }),
      body,
    );
    expect(ok?.status).toBe(200);
    await Promise.all(pending.splice(0));
    expect(events.pop()).toEqual([TENANT, "plaid", "item-1", "consent_ended", "plaid_error"]);
  });

  it("answers 405 to a GET and passes other paths through", async () => {
    expect(
      (await intercept({ method: "GET", url: "/v1/webhooks/bank-feeds/lean", headers: {} }, null))
        ?.status,
    ).toBe(405);
    expect(await intercept(req("/v1/invoices", {}), null)).toBeNull();
  });
});

describe("bank feed webhook replays (ADR-0619)", () => {
  const leanSig = (body: Uint8Array) =>
    `sha512=${createHmac("sha512", LEAN_SECRET).update(body).digest("hex")}`;
  const json = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const req = (url: string, headers: Record<string, string>) => ({ method: "POST", url, headers });
  function build(deliveries: { rememberOnce: (p: never, d: string) => Promise<boolean> }) {
    const events: unknown[][] = [];
    const pending: Promise<void>[] = [];
    const intercept = buildBankFeedWebhookInterceptor({
      service: { onProviderEvent: async (...a: unknown[]) => void events.push(a) } as never,
      secret: SECRET,
      deliveries: deliveries as never,
      lean: {
        webhookSecret: LEAN_SECRET,
        appUserIdOf: async () => sealTenantToken(SECRET, TENANT),
      },
      tink: { webhookSecret: "tink-secret" },
      now: () => new Date(1_800_000_000_000),
      defer: (work) => void pending.push(work()),
      onError: () => undefined,
    });
    return { intercept, events, pending };
  }

  it("acts on a Lean event once, answering a repeat of its event_id 200 without acting", async () => {
    const d = memoryDeliveries();
    const h = build(d);
    const body = json({
      type: "results.ready",
      event_id: "ev-9",
      timestamp: WHEN,
      payload: { customer_id: "cust-1" },
    });
    const first = await h.intercept(
      req("/v1/webhooks/bank-feeds/lean", { "lean-signature": leanSig(body) }),
      body,
    );
    expect(first?.status).toBe(200);
    const again = await h.intercept(
      req("/v1/webhooks/bank-feeds/lean", { "lean-signature": leanSig(body) }),
      body,
    );
    expect(again?.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(again?.body))).toEqual({
      received: true,
      duplicate: true,
    });
    await Promise.all(h.pending.splice(0));
    expect(h.events).toHaveLength(1);
    // What is remembered is a keyed digest, never the event id itself.
    expect([...d.seen][0]).toMatch(/^lean:[0-9a-f]{64}$/);
    expect([...d.seen][0]).not.toContain("ev-9");
  });

  it("refuses a Lean event older than four hours, ahead of the clock, or naming no time", async () => {
    const h = build(memoryDeliveries());
    for (const timestamp of [
      new Date(1_800_000_000_000 - 4 * 3_600_000 - 1000).toISOString(),
      new Date(1_800_000_000_000 + 6 * 60_000).toISOString(),
      undefined,
      "not a time",
    ]) {
      const body = json({
        type: "results.ready",
        event_id: "ev-x",
        timestamp,
        payload: { customer_id: "cust-1" },
      });
      const r = await h.intercept(
        req("/v1/webhooks/bank-feeds/lean", { "lean-signature": leanSig(body) }),
        body,
      );
      expect(r?.status).toBe(400);
      expect(JSON.parse(new TextDecoder().decode(r?.body))).toMatchObject({
        error: "webhook_stale",
      });
    }
    // Within the window (three hours old, as Lean's last retry would be) it is accepted.
    const late = json({
      type: "results.ready",
      event_id: "ev-late",
      timestamp: new Date(1_800_000_000_000 - 3 * 3_600_000).toISOString(),
      payload: { customer_id: "cust-1" },
    });
    expect(
      (
        await h.intercept(
          req("/v1/webhooks/bank-feeds/lean", { "lean-signature": leanSig(late) }),
          late,
        )
      )?.status,
    ).toBe(200);
  });

  it("drops a repeated Tink delivery: the same signed timestamp and body", async () => {
    const h = build(memoryDeliveries());
    const ext = tinkExternalUserId(sealTenantToken(SECRET, TENANT));
    const body = json({
      context: { userId: "u1", externalUserId: ext },
      content: {},
      event: "refresh:finished",
    });
    const t = "1800000000";
    const sig = createHmac("sha256", "tink-secret").update(`${t}.`).update(body).digest("hex");
    const headers = { "x-tink-signature": `t=${t},v1=${sig}` };
    expect((await h.intercept(req("/v1/webhooks/bank-feeds/tink", headers), body))?.status).toBe(
      200,
    );
    const again = await h.intercept(req("/v1/webhooks/bank-feeds/tink", headers), body);
    expect(JSON.parse(new TextDecoder().decode(again?.body))).toEqual({
      received: true,
      duplicate: true,
    });
    // A new delivery of the same event, signed at another second, is a new delivery.
    const t2 = "1800000010";
    const sig2 = createHmac("sha256", "tink-secret").update(`${t2}.`).update(body).digest("hex");
    expect(
      JSON.parse(
        new TextDecoder().decode(
          (
            await h.intercept(
              req("/v1/webhooks/bank-feeds/tink", { "x-tink-signature": `t=${t2},v1=${sig2}` }),
              body,
            )
          )?.body,
        ),
      ),
    ).toEqual({ received: true });
    await Promise.all(h.pending.splice(0));
    expect(h.events).toHaveLength(2);
  });

  it("answers 503 when the deliveries cannot be checked, so the provider sends it again", async () => {
    const h = build({
      rememberOnce: async () => {
        throw new Error("database down");
      },
    });
    const body = json({
      type: "results.ready",
      event_id: "ev-5",
      timestamp: WHEN,
      payload: { customer_id: "cust-1" },
    });
    const r = await h.intercept(
      req("/v1/webhooks/bank-feeds/lean", { "lean-signature": leanSig(body) }),
      body,
    );
    expect(r?.status).toBe(503);
    await Promise.all(h.pending.splice(0));
    expect(h.events).toHaveLength(0);
  });
});
