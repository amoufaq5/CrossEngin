import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  DEVICE_REGISTER_ATTEMPTS,
  DEVICE_REGISTERED_OPERATION,
  DEVICE_REMOVED_OPERATION,
  buildDeviceTokenRoutes,
  decideDeviceTokenBody,
  type DeviceTokenAuditEvent,
  type DeviceTokenRoutesContext,
} from "./device-token-routes.js";
import {
  DeviceTokenContended,
  type DeviceTokenInput,
  type OwnDeviceTokenStore,
} from "./device-token-store.js";
import { EVERY_PERSON } from "./preference-routes.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const USER = "44444444-4444-4444-4444-444444444444";
const NOW = new Date("2026-12-25T12:00:00.000Z");
const EXPO = "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]";
const APNS = "a".repeat(64);
const DEVICE_ID = "00000000-0000-4000-8000-00000000000a";
const OTHER = "55555555-5555-5555-5555-555555555555";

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

interface Fake {
  readonly store: OwnDeviceTokenStore;
  readonly registered: DeviceTokenInput[];
  readonly removed: string[];
  readonly order: string[];
}

function fakeStore(
  over: { readonly throws?: boolean; readonly heldBy?: string; contendedTimes?: number } = {},
): Fake {
  const fake: Fake = {
    registered: [],
    removed: [],
    order: [],
    store: {
      listFor: async (_t, _u, provider) => {
        if (over.throws === true) throw new Error("db down");
        return fake.registered
          .filter((r) => r.provider === provider)
          .map((r, i) => ({
            id: `00000000-0000-4000-8000-00000000000${i.toString()}`,
            tenantId: TENANT,
            userId: USER,
            provider: r.provider,
            token: r.token,
            label: r.label,
            createdAt: NOW.toISOString(),
            updatedAt: NOW.toISOString(),
          }));
      },
      register: async (_t, _u, input, onTakenOver) => {
        if (over.throws === true) throw new Error("db down");
        if ((over.contendedTimes ?? 0) > 0) {
          over.contendedTimes = (over.contendedTimes ?? 0) - 1;
          fake.order.push("contended");
          throw new DeviceTokenContended();
        }
        fake.order.push("write");
        fake.registered.push(input);
        if (over.heldBy !== undefined) {
          await onTakenOver?.({} as never, {
            tenantId: TENANT,
            deviceId: DEVICE_ID,
            provider: input.provider,
            token: input.token,
            previousUserId: over.heldBy,
          });
          return { outcome: "refreshed", evicted: 0, movedFromAnotherPerson: true };
        }
        return { outcome: "registered", evicted: 0, movedFromAnotherPerson: false };
      },
      remove: async (_t, _u, _p, token) => {
        fake.removed.push(token);
        return token === EXPO;
      },
      removeById: async (_t, _u, id) => {
        fake.removed.push(id);
        return id === DEVICE_ID ? "expo" : null;
      },
    },
  };
  return fake;
}

function ctxFor(
  fake: Fake,
  over: Partial<DeviceTokenRoutesContext> = {},
): { ctx: DeviceTokenRoutesContext; events: DeviceTokenAuditEvent[] } {
  const events: DeviceTokenAuditEvent[] = [];
  return {
    events,
    ctx: {
      store: fake.store,
      principalRoles: () => ({ primaryRole: "sales_rep", secondaryRoles: [] }),
      allowedRoles: EVERY_PERSON,
      provider: "expo",
      userStatus: async () => "active",
      audit: async (e) => {
        fake.order.push(`audit:${e.operation}`);
        events.push(e);
      },
      testSend: async () => ({ devices: 1, delivered: 1, gone: 0, failed: 0 }),
      onTakenOver: null,
      clock: () => NOW,
      ...over,
    },
  };
}

function handler(ctx: DeviceTokenRoutesContext, operationId: string): Handler {
  const found = buildDeviceTokenRoutes(ctx).find((r) => r.route.operationId === operationId);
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

describe("decideDeviceTokenBody (ADR-0624)", () => {
  const code = (b: Record<string, unknown> | null): string => {
    const d = decideDeviceTokenBody(b);
    return d.kind === "ok" ? "ok" : String(body(d.refusal)["error"]);
  };

  it("accepts each provider's own token shape and trims a label", () => {
    expect(decideDeviceTokenBody({ provider: "expo", token: EXPO, label: " Phone " })).toEqual({
      kind: "ok",
      provider: "expo",
      token: EXPO,
      label: "Phone",
    });
    expect(code({ provider: "apns", token: APNS })).toBe("ok");
    expect(code({ provider: "fcm", token: "f".repeat(140) })).toBe("ok");
  });

  it("refuses a token shaped for another provider, an unknown provider and a bad label", () => {
    expect(code({ provider: "apns", token: EXPO })).toBe("device_token_invalid");
    expect(code({ provider: "expo", token: APNS })).toBe("device_token_invalid");
    expect(code({ provider: "web_push", token: EXPO })).toBe("invalid_request");
    expect(code({ provider: "expo", token: "" })).toBe("invalid_request");
    expect(code({ provider: "expo", token: EXPO, label: "a\nb" })).toBe("invalid_request");
    expect(code(null)).toBe("invalid_request");
  });

  it("never echoes the token in a refusal", () => {
    const d = decideDeviceTokenBody({ provider: "apns", token: EXPO });
    expect(JSON.stringify(d.kind === "invalid" ? body(d.refusal) : {})).not.toContain(EXPO);
  });
});

describe("the phone device routes (ADR-0624)", () => {
  it("lists a person's devices by their last six characters, never the token", async () => {
    const fake = fakeStore();
    fake.registered.push({ provider: "expo", token: EXPO, label: "Phone" });
    const out = await handler(ctxFor(fake).ctx, "account.devices.read")(input());
    expect(status(out)).toBe(200);
    expect(body(out)["configured"]).toBe("expo");
    const devices = body(out)["devices"] as readonly Record<string, unknown>[];
    expect(devices).toHaveLength(1);
    expect(devices[0]?.["tokenEnding"]).toBe(EXPO.slice(-6));
    expect(JSON.stringify(body(out))).not.toContain(EXPO);
    const off = await handler(
      ctxFor(fake, { provider: null }).ctx,
      "account.devices.read",
    )(input());
    expect(body(off)).toEqual({ configured: null, devices: [] });
  });

  it("records the registration before writing it, naming the provider and never the token", async () => {
    const fake = fakeStore();
    const { ctx, events } = ctxFor(fake);
    const out = await handler(
      ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(out)).toBe(200);
    expect(body(out)).toEqual({ outcome: "registered", evicted: 0 });
    expect(fake.order).toEqual([`audit:${DEVICE_REGISTERED_OPERATION}`, "write"]);
    expect(events[0]).toMatchObject({ provider: "expo", tenantId: TENANT, userId: USER });
    expect(JSON.stringify(events)).not.toContain(EXPO);
  });

  it("refuses to register when the registration cannot be recorded, and writes nothing", async () => {
    const fake = fakeStore();
    const out = await handler(
      ctxFor(fake, {
        audit: async () => {
          throw new Error("audit down");
        },
      }).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(out)).toBe(503);
    expect(body(out)["error"]).toBe("audit_unavailable");
    expect(fake.registered).toEqual([]);
  });

  it("refuses a token for a provider this deployment does not send through", async () => {
    const fake = fakeStore();
    const other = await handler(
      ctxFor(fake).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "apns", token: APNS } }));
    expect(status(other)).toBe(409);
    expect(body(other)["error"]).toBe("push_provider_not_served");
    const none = await handler(
      ctxFor(fake, { provider: null }).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(none)).toBe(409);
    expect(fake.registered).toEqual([]);
  });

  it("refuses a credential naming no person, a body naming a subject, and a retired account", async () => {
    const fake = fakeStore();
    const { ctx } = ctxFor(fake);
    for (const kind of ["service_account", "agent"] as const) {
      const out = await handler(
        ctx,
        "account.devices.register",
      )(
        input({
          principal: principal({ principalKind: kind }),
          parsedBody: { provider: "expo", token: EXPO },
        }),
      );
      expect(status(out)).toBe(403);
      expect(body(out)["error"]).toBe("not_a_person");
    }
    const subject = await handler(
      ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO, userId: USER } }));
    expect(status(subject)).toBe(400);
    const retired = await handler(
      ctxFor(fake, { userStatus: async () => "suspended" }).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(retired)).toBe(403);
    expect(body(retired)["error"]).toBe("user_not_active");
    expect(status(await handler(ctx, "account.devices.read")(input({ principal: null })))).toBe(
      401,
    );
    expect(fake.registered).toEqual([]);
  });

  it("removes a person's own token whatever is configured, and records only a real removal", async () => {
    const fake = fakeStore();
    const { ctx, events } = ctxFor(fake, { provider: null });
    const removed = await handler(
      ctx,
      "account.devices.remove",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(body(removed)).toEqual({ outcome: "removed" });
    const absent = await handler(
      ctx,
      "account.devices.remove",
    )(input({ parsedBody: { provider: "expo", token: "ExponentPushToken[yyyyyyyyyyyy]" } }));
    expect(body(absent)).toEqual({ outcome: "absent" });
    expect(events.map((e) => e.operation)).toEqual([DEVICE_REMOVED_OPERATION]);
  });

  it("removes a device by the id its listing shows, and refuses an id beside a token (ADR-0633)", async () => {
    const fake = fakeStore();
    const { ctx, events } = ctxFor(fake);
    const h = handler(ctx, "account.devices.remove");
    expect(body(await h(input({ parsedBody: { id: DEVICE_ID.toUpperCase() } })))).toEqual({
      outcome: "removed",
    });
    expect(fake.removed).toEqual([DEVICE_ID]);
    expect(events).toMatchObject([{ operation: DEVICE_REMOVED_OPERATION, provider: "expo" }]);
    expect(
      body(await h(input({ parsedBody: { id: "00000000-0000-4000-8000-0000000000ff" } }))),
    ).toEqual({ outcome: "absent" });
    const both = await h(input({ parsedBody: { id: DEVICE_ID, provider: "expo", token: EXPO } }));
    expect(status(both)).toBe(400);
    expect(status(await h(input({ parsedBody: { id: "not-a-uuid" } })))).toBe(400);
    expect(events).toHaveLength(1);
  });

  it("tells the previous holder through the takeover hook, and answers the caller refreshed (ADR-0633)", async () => {
    const fake = fakeStore({ heldBy: OTHER });
    const told: unknown[] = [];
    const { ctx } = ctxFor(fake, {
      onTakenOver: async () => async (_tx, move) => {
        told.push(move);
      },
    });
    const out = await handler(
      ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(out)).toBe(200);
    expect(body(out)).toEqual({ outcome: "refreshed", evicted: 0 });
    expect(JSON.stringify(body(out))).not.toContain(OTHER);
    expect(told).toEqual([
      {
        tenantId: TENANT,
        deviceId: DEVICE_ID,
        provider: "expo",
        token: EXPO,
        previousUserId: OTHER,
      },
    ]);
  });

  it("answers 503 when the previous holder cannot be told, because the move rolls back with it", async () => {
    const fake = fakeStore({ heldBy: OTHER });
    const { ctx } = ctxFor(fake, {
      onTakenOver: async () => async () => {
        throw new Error("notice store down");
      },
    });
    const out = await handler(
      ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(out)).toBe(503);
  });

  it("tries a registration that raced removals again, and answers it by name if it never settles (ADR-0641)", async () => {
    const settles = fakeStore({ contendedTimes: 2 });
    const once = await handler(
      ctxFor(settles).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(once)).toBe(200);
    expect(settles.order.filter((o) => o === "contended")).toHaveLength(2);
    expect(settles.registered).toHaveLength(1);
    const never = fakeStore({ contendedTimes: DEVICE_REGISTER_ATTEMPTS + 5 });
    const out = await handler(
      ctxFor(never).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(out)).toBe(409);
    expect(body(out)["error"]).toBe("device_token_contended");
    expect(never.order.filter((o) => o === "contended")).toHaveLength(DEVICE_REGISTER_ATTEMPTS);
    // Any other failure is still the store being unavailable.
    const down = await handler(
      ctxFor(fakeStore({ throws: true })).ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(status(down)).toBe(503);
  });

  it("prepares the takeover hook once per registration, before the store is asked (ADR-0641)", async () => {
    const fake = fakeStore({ heldBy: OTHER, contendedTimes: 1 });
    const prepared: string[] = [];
    const { ctx } = ctxFor(fake, {
      onTakenOver: async (tenantId) => {
        prepared.push(tenantId);
        fake.order.push("prepare");
        return async () => undefined;
      },
    });
    await handler(
      ctx,
      "account.devices.register",
    )(input({ parsedBody: { provider: "expo", token: EXPO } }));
    expect(prepared).toEqual([TENANT]);
    expect(fake.order.indexOf("prepare")).toBeLessThan(fake.order.indexOf("contended"));
  });

  it("sends a test notification at most once per half minute", async () => {
    let now = NOW.getTime();
    const { ctx } = ctxFor(fakeStore(), { clock: () => new Date(now) });
    const h = handler(ctx, "account.devices.test");
    expect(status(await h(input({ parsedBody: {} })))).toBe(200);
    expect(body(await h(input({ parsedBody: {} })))["error"]).toBe("push_test_too_soon");
    now += 31_000;
    expect(status(await h(input({ parsedBody: {} })))).toBe(200);
  });
});
