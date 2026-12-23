import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  PHONE_CLEARED_OPERATION,
  PHONE_SET_OPERATION,
  buildAccountPhoneRoutes,
  decidePhoneBody,
  normalizePhoneInput,
  type AccountPhoneAuditEvent,
  type AccountPhoneRoutesContext,
  type AccountPhoneStore,
} from "./account-phone-routes.js";
import type { UserRecord } from "./platform-users.js";
import { EVERY_PERSON } from "./preference-routes.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const USER = "44444444-4444-4444-4444-444444444444";
const NOW = new Date("2026-06-01T12:00:00.000Z");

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

function user(over: Partial<UserRecord> = {}): UserRecord {
  return {
    id: USER,
    email: "ada@example.test",
    displayName: "Ada",
    phoneE164: null,
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastLoginAt: null,
    ...over,
  };
}

interface Fake {
  readonly store: AccountPhoneStore;
  readonly writes: Array<{ expected: string | null; next: string | null }>;
  row: UserRecord | null;
}

/** A row in memory whose conditional write behaves as the SQL predicate does. */
function fakeStore(initial: UserRecord | null, over: { readonly throws?: boolean } = {}): Fake {
  const fake: Fake = {
    row: initial,
    writes: [],
    store: {
      getById: async () => {
        if (over.throws === true) throw new Error("db down");
        return fake.row;
      },
      setPhoneIfUnchanged: async (_id, expected, next) => {
        fake.writes.push({ expected, next });
        const r = fake.row;
        if (r === null || r.status !== "active" || r.phoneE164 !== expected) return null;
        fake.row = { ...r, phoneE164: next };
        return fake.row;
      },
    },
  };
  return fake;
}

function ctxFor(
  fake: Fake,
  over: Partial<AccountPhoneRoutesContext> = {},
): { ctx: AccountPhoneRoutesContext; events: AccountPhoneAuditEvent[] } {
  const events: AccountPhoneAuditEvent[] = [];
  return {
    events,
    ctx: {
      store: fake.store,
      principalRoles: () => ({ primaryRole: "sales_rep", secondaryRoles: [] }),
      allowedRoles: EVERY_PERSON,
      audit: async (e) => {
        events.push(e);
      },
      clock: () => NOW,
      ...over,
    },
  };
}

function handler(ctx: AccountPhoneRoutesContext, operationId: string): Handler {
  const found = buildAccountPhoneRoutes(ctx).find((r) => r.route.operationId === operationId);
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

function status(out: HandlerOutput): number {
  return (out as { status: number }).status;
}
function body(out: HandlerOutput): Record<string, unknown> {
  return (out as { body: Record<string, unknown> }).body;
}

describe("normalizePhoneInput", () => {
  it("folds the separators people type and the 00 international prefix", () => {
    expect(normalizePhoneInput("+971 50 123 4567")).toBe("+971501234567");
    expect(normalizePhoneInput("00971-50-123-4567")).toBe("+971501234567");
    expect(normalizePhoneInput("(+1) 415.555.0100")).toBe("+14155550100");
  });

  it("refuses a national number rather than guessing its country", () => {
    expect(normalizePhoneInput("050 123 4567")).toBeNull();
    expect(normalizePhoneInput("+0123456789")).toBeNull();
    expect(normalizePhoneInput("+97150123x4567")).toBeNull();
    expect(normalizePhoneInput("+1234")).toBeNull();
    expect(normalizePhoneInput("+1234567890123456")).toBeNull();
  });
});

describe("decidePhoneBody", () => {
  it("requires both fields, null meaning no number", () => {
    expect(decidePhoneBody(null).kind).toBe("invalid");
    expect(decidePhoneBody({ phoneE164: "+971501234567" }).kind).toBe("invalid");
    expect(decidePhoneBody({ expected: null }).kind).toBe("invalid");
    expect(decidePhoneBody({ phoneE164: null, expected: "+971501234567" })).toEqual({
      kind: "ok",
      phoneE164: null,
      expected: "+971501234567",
    });
  });

  it("refuses a body naming a subject, as the preference routes do", () => {
    const d = decidePhoneBody({ phoneE164: null, expected: null, userId: USER });
    expect(d).toMatchObject({ kind: "invalid", code: "invalid_request" });
  });

  it("names an unusable number with its own code", () => {
    expect(decidePhoneBody({ phoneE164: "0501234567", expected: null })).toMatchObject({
      kind: "invalid",
      code: "phone_number_invalid",
    });
  });
});

describe("GET /v1/account/phone", () => {
  it("answers the caller's own number", async () => {
    const fake = fakeStore(user({ phoneE164: "+971501234567" }));
    const out = await handler(ctxFor(fake).ctx, "account.phone.read")(input());
    expect(status(out)).toBe(200);
    expect(body(out)).toEqual({ phoneE164: "+971501234567" });
  });

  it("refuses a credential that names nobody", async () => {
    for (const kind of ["service_account", "agent"] as const) {
      const out = await handler(ctxFor(fakeStore(user())).ctx, "account.phone.read")(
        input({ principal: principal({ principalKind: kind }) }),
      );
      expect(status(out), kind).toBe(403);
      expect(body(out)["error"], kind).toBe("not_a_person");
    }
  });

  it("honours a role-list grant, failing closed on a role outside it", async () => {
    const { ctx } = ctxFor(fakeStore(user()), { allowedRoles: new Set(["erp_admin"]) });
    const out = await handler(ctx, "account.phone.read")(input());
    expect(status(out)).toBe(403);
    expect(body(out)["error"]).toBe("forbidden");
  });

  it("503s rather than answering no number when the store cannot be read", async () => {
    const out = await handler(ctxFor(fakeStore(user(), { throws: true })).ctx, "account.phone.read")(
      input(),
    );
    expect(status(out)).toBe(503);
    expect(body(out)["error"]).toBe("account_unavailable");
  });
});

describe("PUT /v1/account/phone", () => {
  it("sets a number, recording it before the write and without the digits", async () => {
    const fake = fakeStore(user());
    const order: string[] = [];
    const { ctx, events } = ctxFor(fake);
    const wrapped: AccountPhoneRoutesContext = {
      ...ctx,
      audit: async (e) => {
        order.push(`audit:${fake.writes.length.toString()}`);
        await ctx.audit(e);
      },
    };
    const out = await handler(wrapped, "account.phone.set")(
      input({ parsedBody: { phoneE164: "+971 50 123 4567", expected: null } }),
    );
    expect(status(out)).toBe(200);
    expect(body(out)).toEqual({ phoneE164: "+971501234567", outcome: "set" });
    expect(fake.row?.phoneE164).toBe("+971501234567");
    expect(order).toEqual(["audit:0"]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operation: PHONE_SET_OPERATION,
      tenantId: TENANT,
      userId: USER,
      hadNumber: false,
    });
    expect(JSON.stringify(events[0])).not.toContain("971");
  });

  it("refuses to set a number it cannot record, and writes nothing", async () => {
    const fake = fakeStore(user());
    const { ctx } = ctxFor(fake, {
      audit: async () => {
        throw new Error("audit down");
      },
    });
    const out = await handler(ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: "+971501234567", expected: null } }),
    );
    expect(status(out)).toBe(503);
    expect(body(out)["error"]).toBe("audit_unavailable");
    expect(fake.writes).toEqual([]);
    expect(fake.row?.phoneE164).toBeNull();
  });

  it("clears a number even when the clearance cannot be recorded", async () => {
    const fake = fakeStore(user({ phoneE164: "+971501234567" }));
    const { ctx } = ctxFor(fake, {
      audit: async () => {
        throw new Error("audit down");
      },
    });
    const out = await handler(ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: null, expected: "+971501234567" } }),
    );
    expect(status(out)).toBe(200);
    expect(body(out)).toEqual({ phoneE164: null, outcome: "cleared" });
    expect(fake.row?.phoneE164).toBeNull();
  });

  it("records a clearance after the write, naming that a number was held", async () => {
    const fake = fakeStore(user({ phoneE164: "+971501234567" }));
    const { ctx, events } = ctxFor(fake);
    await handler(ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: null, expected: "+971501234567" } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ operation: PHONE_CLEARED_OPERATION, hadNumber: true });
  });

  it("409s when the number on record is not the one the person was shown", async () => {
    const fake = fakeStore(user({ phoneE164: "+971509999999" }));
    const { ctx, events } = ctxFor(fake);
    const out = await handler(ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: "+971501234567", expected: null } }),
    );
    expect(status(out)).toBe(409);
    expect(body(out)).toMatchObject({ error: "phone_number_changed", phoneE164: "+971509999999" });
    expect(fake.writes).toEqual([]);
    expect(events).toEqual([]);
  });

  it("409s when the number changes between the read and the conditional write", async () => {
    const fake = fakeStore(user());
    const { ctx } = ctxFor(fake, {
      audit: async () => {
        // Another tab lands its number after this request read the row.
        fake.row = user({ phoneE164: "+971508888888" });
      },
    });
    const out = await handler(ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: "+971501234567", expected: null } }),
    );
    expect(status(out)).toBe(409);
    expect(body(out)["phoneE164"]).toBe("+971508888888");
    expect(fake.row?.phoneE164).toBe("+971508888888");
  });

  it("answers unchanged with no write and no record when the number is already stored", async () => {
    const fake = fakeStore(user({ phoneE164: "+971501234567" }));
    const { ctx, events } = ctxFor(fake);
    const out = await handler(ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: "+971501234567", expected: "+971501234567" } }),
    );
    expect(body(out)).toEqual({ phoneE164: "+971501234567", outcome: "unchanged" });
    expect(fake.writes).toEqual([]);
    expect(events).toEqual([]);
  });

  it("refuses a suspended account", async () => {
    const fake = fakeStore(user({ status: "suspended" }));
    const out = await handler(ctxFor(fake).ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: "+971501234567", expected: null } }),
    );
    expect(status(out)).toBe(403);
    expect(body(out)["error"]).toBe("user_not_active");
    expect(fake.writes).toEqual([]);
  });

  it("404s a credential whose user row is gone", async () => {
    const out = await handler(ctxFor(fakeStore(null)).ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: null, expected: null } }),
    );
    expect(status(out)).toBe(404);
    expect(body(out)["error"]).toBe("user_unknown");
  });

  it("400s an unusable number before reading anything", async () => {
    const fake = fakeStore(user(), { throws: true });
    const out = await handler(ctxFor(fake).ctx, "account.phone.set")(
      input({ parsedBody: { phoneE164: "0501234567", expected: null } }),
    );
    expect(status(out)).toBe(400);
    expect(body(out)["error"]).toBe("phone_number_invalid");
  });
});

describe("buildAccountPhoneRoutes", () => {
  it("mounts the read and the write on one path, with no subject in it", () => {
    const routes = buildAccountPhoneRoutes(ctxFor(fakeStore(user())).ctx);
    expect(routes.map((r) => `${r.route.method} ${r.route.operationId}`)).toEqual([
      "GET account.phone.read",
      "PUT account.phone.set",
    ]);
    for (const r of routes) {
      expect(r.route.pathSegments.every((s) => s.kind === "literal")).toBe(true);
    }
  });
});
