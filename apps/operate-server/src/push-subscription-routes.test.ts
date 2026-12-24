import { createECDH } from "node:crypto";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { EVERY_PERSON } from "./preference-routes.js";
import {
  PUSH_SUBSCRIBED_OPERATION,
  PUSH_UNSUBSCRIBED_OPERATION,
  buildPushSubscriptionRoutes,
  decidePushSubscriptionBody,
  type PushSubscriptionAuditEvent,
  type PushSubscriptionRoutesContext,
} from "./push-subscription-routes.js";
import type { OwnPushSubscriptionStore, PushSubscriptionInput } from "./push-subscription-store.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const USER = "44444444-4444-4444-4444-444444444444";
const NOW = new Date("2026-12-23T12:00:00.000Z");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";

function keys(): { p256dh: string; auth: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: Buffer.alloc(16, 7).toString("base64url"),
  };
}

function principal(over: Partial<ResolvedPrincipal> = {}): ResolvedPrincipal {
  return {
    principalId: USER,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

interface FakeStore {
  readonly store: OwnPushSubscriptionStore;
  readonly subscribed: PushSubscriptionInput[];
  readonly removed: string[];
  count: number;
}

function fakeStore(over: { readonly throws?: boolean } = {}): FakeStore {
  const fake: FakeStore = {
    subscribed: [],
    removed: [],
    count: 0,
    store: {
      countFor: async () => {
        if (over.throws === true) throw new Error("db down");
        return fake.count;
      },
      subscribe: async (_t, _u, input) => {
        if (over.throws === true) throw new Error("db down");
        fake.subscribed.push(input);
        fake.count += 1;
        return { outcome: "subscribed", evicted: 0 };
      },
      unsubscribe: async (_t, _u, endpoint) => {
        fake.removed.push(endpoint);
        return true;
      },
    },
  };
  return fake;
}

function ctxFor(
  fake: FakeStore,
  over: Partial<PushSubscriptionRoutesContext> = {},
): { ctx: PushSubscriptionRoutesContext; events: PushSubscriptionAuditEvent[]; tests: string[] } {
  const events: PushSubscriptionAuditEvent[] = [];
  const tests: string[] = [];
  return {
    events,
    tests,
    ctx: {
      store: fake.store,
      principalRoles: () => ({ primaryRole: "sales_rep", secondaryRoles: [] }),
      allowedRoles: EVERY_PERSON,
      applicationServerKey: "BKey",
      allowLoopbackEndpoints: false,
      userStatus: async () => "active",
      audit: async (e) => {
        events.push(e);
      },
      testSend: async (_t, _u, locale) => {
        tests.push(String(locale));
        return { devices: 1, delivered: 1, gone: 0, failed: 0 };
      },
      clock: () => NOW,
      ...over,
    },
  };
}

function handler(ctx: PushSubscriptionRoutesContext, operationId: string): Handler {
  const found = buildPushSubscriptionRoutes(ctx).find((r) => r.route.operationId === operationId);
  if (found === undefined) throw new Error(`no route ${operationId}`);
  return found.handler;
}

function input(over: Partial<HandlerInput> = {}): HandlerInput {
  return {
    request: {} as HandlerInput["request"],
    route: {} as HandlerInput["route"],
    principal: principal(),
    params: {},
    parsedBody: null,
    ...over,
  };
}

const status = (out: HandlerOutput): number => (out as { status: number }).status;
const body = (out: HandlerOutput): Record<string, unknown> =>
  (out as { body: Record<string, unknown> }).body;

describe("decidePushSubscriptionBody", () => {
  const decide = (b: Record<string, unknown> | null, allowLoopback = false) =>
    decidePushSubscriptionBody(b, { allowLoopback });
  const code = (d: ReturnType<typeof decide>): string => (d.kind === "invalid" ? d.code : "ok");

  it("accepts a browser's subscription and canonicalises its keys to base64url", () => {
    const k = keys();
    const std = Buffer.from(k.p256dh, "base64url").toString("base64");
    const d = decide({ endpoint: ENDPOINT, keys: { p256dh: std, auth: k.auth } });
    expect(d).toEqual({
      kind: "ok",
      endpoint: ENDPOINT,
      p256dh: k.p256dh,
      authSecret: k.auth,
      pushService: "fcm.googleapis.com",
    });
  });

  it("refuses an endpoint off the allow-list, keys that are not a point, and a malformed body", () => {
    const k = keys();
    expect(code(decide({ endpoint: "https://evil.test/x", keys: k }))).toBe(
      "push_endpoint_refused",
    );
    expect(code(decide({ endpoint: "http://127.0.0.1:9/x", keys: k }))).toBe(
      "push_endpoint_refused",
    );
    expect(code(decide({ endpoint: "http://127.0.0.1:9/x", keys: k }, true))).toBe("ok");
    expect(code(decide({ endpoint: ENDPOINT, keys: { p256dh: "AAAA", auth: k.auth } }))).toBe(
      "push_subscription_invalid",
    );
    expect(code(decide({ endpoint: ENDPOINT }))).toBe("invalid_request");
    expect(code(decide(null))).toBe("invalid_request");
  });
});

describe("the device routes", () => {
  it("reads whether push is configured, with the key and the count", async () => {
    const fake = fakeStore();
    fake.count = 2;
    const { ctx } = ctxFor(fake);
    const out = await handler(ctx, "account.push.read")(input());
    expect(status(out)).toBe(200);
    expect(body(out)).toEqual({ configured: true, applicationServerKey: "BKey", subscriptions: 2 });
    const off = await handler(
      ctxFor(fake, { applicationServerKey: null }).ctx,
      "account.push.read",
    )(input());
    expect(body(off)).toMatchObject({ configured: false, applicationServerKey: null });
  });

  it("refuses a credential naming no person, and one with no sign-in", async () => {
    const { ctx } = ctxFor(fakeStore());
    for (const kind of ["service_account", "agent"] as const) {
      const out = await handler(
        ctx,
        "account.push.subscribe",
      )(input({ principal: principal({ principalKind: kind }) }));
      expect(status(out)).toBe(403);
    }
    expect(status(await handler(ctx, "account.push.read")(input({ principal: null })))).toBe(401);
  });

  it("records the subscription before writing it, naming the push service and never the endpoint", async () => {
    const fake = fakeStore();
    const order: string[] = [];
    const { ctx, events } = ctxFor(fake, {
      audit: async (e) => {
        order.push(`audit:${e.operation}`);
        events.push(e);
      },
    });
    const store = fake.store;
    const wrapped: OwnPushSubscriptionStore = {
      ...store,
      subscribe: async (...args) => {
        order.push("write");
        return store.subscribe(...args);
      },
    };
    const k = keys();
    const out = await handler(
      { ...ctx, store: wrapped },
      "account.push.subscribe",
    )(input({ parsedBody: { endpoint: ENDPOINT, keys: k } }));
    expect(status(out)).toBe(200);
    expect(order).toEqual([`audit:${PUSH_SUBSCRIBED_OPERATION}`, "write"]);
    expect(events[0]).toMatchObject({
      tenantId: TENANT,
      userId: USER,
      pushService: "fcm.googleapis.com",
    });
    expect(JSON.stringify(events)).not.toContain("/fcm/send/abc");
  });

  it("refuses to subscribe when the record cannot be written, and writes nothing", async () => {
    const fake = fakeStore();
    const { ctx } = ctxFor(fake, {
      audit: async () => {
        throw new Error("audit down");
      },
    });
    const out = await handler(
      ctx,
      "account.push.subscribe",
    )(input({ parsedBody: { endpoint: ENDPOINT, keys: keys() } }));
    expect(status(out)).toBe(503);
    expect(body(out)["error"]).toBe("audit_unavailable");
    expect(fake.subscribed).toEqual([]);
  });

  it("refuses to subscribe without a configured key, a foreign endpoint, and an inactive account", async () => {
    const fake = fakeStore();
    const sub = (ctx: PushSubscriptionRoutesContext, endpoint = ENDPOINT) =>
      handler(ctx, "account.push.subscribe")(input({ parsedBody: { endpoint, keys: keys() } }));
    expect(body(await sub(ctxFor(fake, { applicationServerKey: null }).ctx))["error"]).toBe(
      "web_push_not_configured",
    );
    expect(body(await sub(ctxFor(fake).ctx, "https://example.com/push"))["error"]).toBe(
      "push_endpoint_refused",
    );
    expect(
      body(await sub(ctxFor(fake, { userStatus: async () => "suspended" }).ctx))["error"],
    ).toBe("user_not_active");
    expect(body(await sub(ctxFor(fake, { userStatus: async () => null }).ctx))["error"]).toBe(
      "user_unknown",
    );
    expect(fake.subscribed).toEqual([]);
  });

  it("removes a subscription even when push is no longer configured, and records it", async () => {
    const fake = fakeStore();
    const { ctx, events } = ctxFor(fake, { applicationServerKey: null });
    const out = await handler(
      ctx,
      "account.push.unsubscribe",
    )(input({ parsedBody: { endpoint: ENDPOINT } }));
    expect(status(out)).toBe(200);
    expect(fake.removed).toEqual([ENDPOINT]);
    expect(events.map((e) => e.operation)).toEqual([PUSH_UNSUBSCRIBED_OPERATION]);
  });

  it("sends a test at most every half minute per person, in the caller's language", async () => {
    let now = NOW.getTime();
    const { ctx, tests } = ctxFor(fakeStore(), { clock: () => new Date(now) });
    const test = handler(ctx, "account.push.test");
    expect(status(await test(input({ parsedBody: { locale: "ar" } })))).toBe(200);
    const again = await test(input({ parsedBody: { locale: "ar" } }));
    expect(status(again)).toBe(429);
    expect(body(again)["error"]).toBe("push_test_too_soon");
    now += 30_001;
    expect(status(await test(input({})))).toBe(200);
    expect(tests).toEqual(["ar", "null"]);
  });

  it("refuses to build without an auditor", () => {
    const { ctx } = ctxFor(fakeStore());
    expect(() => buildPushSubscriptionRoutes({ ...ctx, audit: undefined as never })).toThrow(
      /auditor/,
    );
  });
});
