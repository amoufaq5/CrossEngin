import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { pepperRingOf } from "@crossengin/crypto";

import {
  PHONE_CLEARED_OPERATION,
  PHONE_CODE_TEMPLATE_ID,
  PHONE_CONFIRMED_OPERATION,
  PHONE_SET_OPERATION,
  buildAccountPhoneRoutes,
  decidePhoneBody,
  normalizePhoneInput,
  phoneCodeText,
  type AccountPhoneAuditEvent,
  type AccountPhoneRoutesContext,
  type AccountPhoneStore,
  type PhoneVerificationStoreLike,
} from "./account-phone-routes.js";
import type { ChannelSender, SendRequest } from "./delivery-senders.js";
import {
  PHONE_CODE_MAX_ATTEMPTS,
  PHONE_CODE_RESEND_INTERVAL_MS,
  PHONE_CODE_SENDS_PER_WINDOW,
  PHONE_CODE_TTL_MS,
  PHONE_CODE_WINDOW_MS,
  type PhoneVerificationRecord,
} from "./phone-verification.js";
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

const RING = pepperRingOf("p".repeat(16) + "abcdefghijklmnopqrstuvwxyz0123456789");

/** The verification row in memory, applying the same predicates the SQL does. */
interface FakeVerification {
  readonly store: PhoneVerificationStoreLike;
  row: PhoneVerificationRecord | null;
}

function fakeVerification(initial: PhoneVerificationRecord | null = null): FakeVerification {
  const fake: FakeVerification = {
    row: initial,
    store: {
      get: async () => fake.row,
      recordCodeSent: async ({ userId, phoneE164, codeHash, now }) => {
        const t = fake.row;
        const nowMs = now.getTime();
        if (t !== null) {
          const resendOk =
            t.phoneE164 !== phoneE164 || t.lastSentAt === null || Date.parse(t.lastSentAt) <= nowMs - PHONE_CODE_RESEND_INTERVAL_MS;
          const windowReset = t.sendWindowStartedAt === null || Date.parse(t.sendWindowStartedAt) <= nowMs - PHONE_CODE_WINDOW_MS;
          if (!resendOk || (!windowReset && t.sendsInWindow >= PHONE_CODE_SENDS_PER_WINDOW)) return null;
          fake.row = {
            userId,
            phoneE164,
            codeHash,
            codeExpiresAt: new Date(nowMs + PHONE_CODE_TTL_MS).toISOString(),
            failedAttempts: 0,
            lastSentAt: now.toISOString(),
            sendsInWindow: windowReset ? 1 : t.sendsInWindow + 1,
            sendWindowStartedAt: windowReset ? now.toISOString() : t.sendWindowStartedAt,
            confirmedAt: null,
          };
          return fake.row;
        }
        fake.row = {
          userId,
          phoneE164,
          codeHash,
          codeExpiresAt: new Date(nowMs + PHONE_CODE_TTL_MS).toISOString(),
          failedAttempts: 0,
          lastSentAt: now.toISOString(),
          sendsInWindow: 1,
          sendWindowStartedAt: now.toISOString(),
          confirmedAt: null,
        };
        return fake.row;
      },
      reserveAttempt: async ({ phoneE164, now }) => {
        const t = fake.row;
        if (
          t === null ||
          t.phoneE164 !== phoneE164 ||
          t.codeHash === null ||
          t.codeExpiresAt === null ||
          Date.parse(t.codeExpiresAt) <= now.getTime() ||
          t.failedAttempts >= PHONE_CODE_MAX_ATTEMPTS
        ) {
          return null;
        }
        fake.row = { ...t, failedAttempts: t.failedAttempts + 1 };
        return fake.row;
      },
      confirm: async ({ phoneE164, codeHash, now }) => {
        const t = fake.row;
        if (t === null || t.phoneE164 !== phoneE164 || t.codeHash !== codeHash) return null;
        fake.row = { ...t, confirmedAt: now.toISOString(), codeHash: null, codeExpiresAt: null, failedAttempts: 0 };
        return fake.row;
      },
    },
  };
  return fake;
}

/** An SMS sender that records what it was asked to send. */
function fakeSms(outcome: "delivered" | "failed" = "delivered"): { sender: ChannelSender; sent: SendRequest[] } {
  const sent: SendRequest[] = [];
  return {
    sent,
    sender: {
      channel: "sms",
      provider: "twilio",
      send: async (req) => {
        sent.push(req);
        return {
          outcome,
          provider: "twilio",
          providerMessageId: outcome === "delivered" ? "SM1" : null,
          httpStatus: outcome === "delivered" ? 201 : 400,
          bytesSent: null,
          errorCode: outcome === "delivered" ? null : "twilio_21610",
          errorMessage: null,
        };
      },
    },
  };
}

/** The six digits of the last code the fake sender texted. */
function lastCode(sent: readonly SendRequest[]): string {
  const m = /\b(\d{6})\b/.exec(sent.at(-1)?.content?.body ?? "");
  if (m === null) throw new Error("no code was texted");
  return m[1] ?? "";
}

function ctxFor(
  fake: Fake,
  over: Partial<AccountPhoneRoutesContext> = {},
  verification: FakeVerification = fakeVerification(),
  sms: ChannelSender | null = fakeSms().sender,
): { ctx: AccountPhoneRoutesContext; events: AccountPhoneAuditEvent[] } {
  const events: AccountPhoneAuditEvent[] = [];
  return {
    events,
    ctx: {
      store: fake.store,
      verification: {
        store: verification.store,
        ring: RING,
        sms: () => sms,
        localeOf: async () => null,
      },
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
    expect(body(out)).toEqual({
      phoneE164: "+971501234567",
      confirmed: false,
      pendingCode: null,
      verification: "available",
    });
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
    expect(body(out)).toMatchObject({
      phoneE164: "+971501234567",
      outcome: "set",
      confirmed: false,
      code: { state: "sent" },
    });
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
    expect(body(out)).toMatchObject({ phoneE164: null, outcome: "cleared", confirmed: false });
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
    expect(body(out)).toMatchObject({ phoneE164: "+971501234567", outcome: "unchanged" });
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
      "POST account.phone.code.send",
      "POST account.phone.confirm",
    ]);
    for (const r of routes) {
      expect(r.route.pathSegments.every((s) => s.kind === "literal")).toBe(true);
    }
  });
});

describe("confirming a number by a code (ADR-0572)", () => {
  async function setNumber(ctx: AccountPhoneRoutesContext): Promise<HandlerOutput> {
    return handler(ctx, "account.phone.set")(input({ parsedBody: { phoneE164: "+971501234567", expected: null } }));
  }

  it("texts a six-digit code to a new number and stores only its hash", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms();
    const { ctx } = ctxFor(fake, {}, v, sms.sender);
    await setNumber(ctx);
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]).toMatchObject({
      channel: "sms",
      templateId: PHONE_CODE_TEMPLATE_ID,
      recipientAddress: "+971501234567",
      tenantId: TENANT,
    });
    const code = lastCode(sms.sent);
    expect(v.row?.codeHash).toMatch(/^1\.[0-9a-f]{64}$/);
    expect(v.row?.codeHash).not.toContain(code);
    expect(v.row?.confirmedAt).toBeNull();
  });

  it("confirms with the right code, recording it before the write and without the number", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms();
    const { ctx, events } = ctxFor(fake, {}, v, sms.sender);
    await setNumber(ctx);
    const out = await handler(ctx, "account.phone.confirm")(input({ parsedBody: { code: lastCode(sms.sent).replace(/(\d{3})/, "$1 ") } }));
    expect(status(out)).toBe(200);
    expect(body(out)).toMatchObject({ phoneE164: "+971501234567", confirmed: true, pendingCode: null });
    expect(events.map((e) => e.operation)).toEqual([PHONE_SET_OPERATION, PHONE_CONFIRMED_OPERATION]);
    expect(JSON.stringify(events)).not.toContain("971");
    const read = await handler(ctx, "account.phone.read")(input());
    expect(body(read)["confirmed"]).toBe(true);
  });

  it("refuses a wrong code, counting tries, and spends the code at the limit", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms();
    const { ctx } = ctxFor(fake, {}, v, sms.sender);
    await setNumber(ctx);
    const right = lastCode(sms.sent);
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 1; i <= PHONE_CODE_MAX_ATTEMPTS; i += 1) {
      const out = await handler(ctx, "account.phone.confirm")(input({ parsedBody: { code: wrong } }));
      expect(status(out), `try ${i.toString()}`).toBe(422);
      expect(body(out)).toMatchObject({ error: "phone_code_wrong", attemptsLeft: PHONE_CODE_MAX_ATTEMPTS - i });
    }
    // The right code no longer works: every try was spent.
    const late = await handler(ctx, "account.phone.confirm")(input({ parsedBody: { code: right } }));
    expect(status(late)).toBe(409);
    expect(body(late)["error"]).toBe("phone_code_absent");
    expect(v.row?.confirmedAt).toBeNull();
  });

  it("refuses an expired code", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms();
    let now = NOW;
    const { ctx } = ctxFor(fake, { clock: () => now }, v, sms.sender);
    await setNumber(ctx);
    now = new Date(NOW.getTime() + PHONE_CODE_TTL_MS + 1);
    const out = await handler(ctx, "account.phone.confirm")(input({ parsedBody: { code: lastCode(sms.sent) } }));
    expect(status(out)).toBe(409);
    expect(body(out)["error"]).toBe("phone_code_absent");
  });

  it("rate-limits a re-send to once a minute, and five a day", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms();
    let now = NOW;
    const { ctx } = ctxFor(fake, { clock: () => now }, v, sms.sender);
    await setNumber(ctx);
    const soon = await handler(ctx, "account.phone.code.send")(input({ parsedBody: {} }));
    expect(status(soon)).toBe(429);
    expect(body(soon)).toMatchObject({ error: "phone_code_rate_limited", retryAfterSeconds: 60 });
    expect((soon as { headers?: Record<string, string> }).headers?.["retry-after"]).toBe("60");
    for (let i = 2; i <= PHONE_CODE_SENDS_PER_WINDOW; i += 1) {
      now = new Date(now.getTime() + PHONE_CODE_RESEND_INTERVAL_MS);
      const out = await handler(ctx, "account.phone.code.send")(input({ parsedBody: {} }));
      expect(status(out), `send ${i.toString()}`).toBe(202);
    }
    now = new Date(now.getTime() + PHONE_CODE_RESEND_INTERVAL_MS);
    const sixth = await handler(ctx, "account.phone.code.send")(input({ parsedBody: {} }));
    expect(status(sixth)).toBe(429);
    expect(sms.sent).toHaveLength(PHONE_CODE_SENDS_PER_WINDOW);
  });

  it("does not let an old code confirm a number changed since", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms();
    let now = NOW;
    const { ctx } = ctxFor(fake, { clock: () => now }, v, sms.sender);
    await setNumber(ctx);
    const old = lastCode(sms.sent);
    now = new Date(now.getTime() + 5_000);
    await handler(ctx, "account.phone.set")(input({ parsedBody: { phoneE164: "+971509999999", expected: "+971501234567" } }));
    const out = await handler(ctx, "account.phone.confirm")(input({ parsedBody: { code: old } }));
    // A new number gets a new code at once (the minute applies to the same number only), so the old
    // code is simply wrong for it — unless the two happen to match, which is one in a million.
    if (old !== lastCode(sms.sent)) expect(status(out)).toBe(422);
    expect(v.row?.phoneE164).toBe("+971509999999");
  });

  it("unconfirms a confirmed number the moment it changes", async () => {
    const confirmed: PhoneVerificationRecord = {
      userId: USER,
      phoneE164: "+971501234567",
      codeHash: null,
      codeExpiresAt: null,
      failedAttempts: 0,
      lastSentAt: null,
      sendsInWindow: 0,
      sendWindowStartedAt: null,
      confirmedAt: NOW.toISOString(),
    };
    const fake = fakeStore(user({ phoneE164: "+971509999999" }));
    const out = await handler(ctxFor(fake, {}, fakeVerification(confirmed)).ctx, "account.phone.read")(input());
    expect(body(out)["confirmed"]).toBe(false);
  });

  it("keeps the number unconfirmed and says why when no SMS sender is configured", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const { ctx } = ctxFor(fake, {}, v, null);
    const out = await setNumber(ctx);
    expect(status(out)).toBe(200);
    expect(body(out)).toMatchObject({
      phoneE164: "+971501234567",
      confirmed: false,
      verification: "sms_not_configured",
      code: { state: "not_available", reason: "sms_not_configured" },
    });
    expect(v.row).toBeNull();
    const resend = await handler(ctx, "account.phone.code.send")(input({ parsedBody: {} }));
    expect(status(resend)).toBe(503);
    expect(body(resend)["error"]).toBe("phone_sms_not_configured");
  });

  it("keeps the number unconfirmed when there is no pepper to hash a code under", async () => {
    const fake = fakeStore(user({ phoneE164: "+971501234567" }));
    const base = ctxFor(fake).ctx;
    const ctx: AccountPhoneRoutesContext = { ...base, verification: { ...base.verification, ring: null } };
    const read = await handler(ctx, "account.phone.read")(input());
    expect(body(read)["verification"]).toBe("unavailable");
    const out = await handler(ctx, "account.phone.confirm")(input({ parsedBody: { code: "123456" } }));
    expect(status(out)).toBe(503);
    expect(body(out)["error"]).toBe("phone_verification_unavailable");
  });

  it("keeps the number and reports a text the provider refused", async () => {
    const fake = fakeStore(user());
    const v = fakeVerification();
    const sms = fakeSms("failed");
    const { ctx } = ctxFor(fake, {}, v, sms.sender);
    const out = await setNumber(ctx);
    expect(status(out)).toBe(200);
    expect(body(out)).toMatchObject({ phoneE164: "+971501234567", code: { state: "send_failed" } });
    expect(fake.row?.phoneE164).toBe("+971501234567");
  });

  it("refuses a malformed code before reading anything, and a code with no number", async () => {
    const malformed = await handler(ctxFor(fakeStore(user(), { throws: true })).ctx, "account.phone.confirm")(
      input({ parsedBody: { code: "12a456" } }),
    );
    expect(status(malformed)).toBe(400);
    expect(body(malformed)["error"]).toBe("phone_code_malformed");
    const none = await handler(ctxFor(fakeStore(user())).ctx, "account.phone.confirm")(input({ parsedBody: { code: "123456" } }));
    expect(status(none)).toBe(409);
    expect(body(none)["error"]).toBe("phone_number_absent");
  });

  it("writes the code text in the person's language", () => {
    expect(phoneCodeText("123456", "en")).toContain("123456");
    expect(phoneCodeText("123456", "ar")).toMatch(/[\u0600-\u06FF]/);
    expect(phoneCodeText("123456", "ar")).toContain("123456");
  });
});
