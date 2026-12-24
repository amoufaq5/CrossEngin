import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  buildAccountLanguageRoutes,
  decideLanguageBody,
  type AccountLanguageRoutesContext,
} from "./account-language-routes.js";
import { EVERY_PERSON } from "./preference-routes.js";

const USER = "44444444-4444-4444-4444-444444444444";

function principal(over: Partial<ResolvedPrincipal> = {}): ResolvedPrincipal {
  return {
    principalId: USER,
    tenantId: "11111111-1111-1111-1111-111111111111",
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function ctxFor(state: {
  locale: string | null | undefined;
  active: boolean;
  throws?: boolean;
}): AccountLanguageRoutesContext {
  return {
    store: {
      preferredLocaleOf: async () => {
        if (state.throws === true) throw new Error("down");
        return state.locale;
      },
      setPreferredLocale: async (_id, locale) => {
        if (!state.active) return false;
        state.locale = locale;
        return true;
      },
    },
    principalRoles: () => ({ primaryRole: "sales_rep", secondaryRoles: [] }),
    allowedRoles: EVERY_PERSON,
  };
}

async function call(
  ctx: AccountLanguageRoutesContext,
  op: string,
  over: Partial<HandlerInput> = {},
): Promise<HandlerOutput> {
  const route = buildAccountLanguageRoutes(ctx).find((r) => r.route.operationId === op);
  if (route === undefined) throw new Error(op);
  return route.handler({
    request: {} as HandlerInput["request"],
    route: {} as HandlerInput["route"],
    principal: principal(),
    params: {},
    parsedBody: null,
    ...over,
  });
}

const status = (o: HandlerOutput): number => (o as { status: number }).status;
const body = (o: HandlerOutput): Record<string, unknown> =>
  (o as { body: Record<string, unknown> }).body;

describe("decideLanguageBody", () => {
  it("admits the languages a notice is written in, and null for the workspace's", () => {
    expect(decideLanguageBody({ locale: "ar" })).toEqual({ kind: "ok", locale: "ar" });
    expect(decideLanguageBody({ locale: "en" })).toEqual({ kind: "ok", locale: "en" });
    expect(decideLanguageBody({ locale: null })).toEqual({ kind: "ok", locale: null });
  });

  it("refuses a language no notice is written in, rather than storing a choice it cannot honour", () => {
    expect(decideLanguageBody({ locale: "fr" })).toMatchObject({
      kind: "invalid",
      code: "language_unsupported",
    });
    expect(decideLanguageBody({ locale: "ar-EG" })).toMatchObject({
      kind: "invalid",
      code: "language_unsupported",
    });
  });

  it("refuses a body naming a subject, and a body with no locale", () => {
    expect(decideLanguageBody({ locale: "ar", userId: USER })).toMatchObject({
      code: "invalid_request",
    });
    expect(decideLanguageBody({})).toMatchObject({ code: "invalid_request" });
    expect(decideLanguageBody(null)).toMatchObject({ code: "invalid_request" });
  });
});

describe("/v1/account/language", () => {
  it("reads and writes the caller's own language", async () => {
    const state = { locale: null as string | null | undefined, active: true };
    const ctx = ctxFor(state);
    expect(body(await call(ctx, "account.language.read"))).toMatchObject({
      locale: null,
      languages: ["en", "ar"],
    });
    const put = await call(ctx, "account.language.set", { parsedBody: { locale: "ar" } });
    expect(status(put)).toBe(200);
    expect(state.locale).toBe("ar");
    expect(body(await call(ctx, "account.language.read"))["locale"]).toBe("ar");
  });

  it("refuses a credential naming nobody, and an inactive account", async () => {
    const out = await call(ctxFor({ locale: null, active: true }), "account.language.set", {
      principal: principal({ principalKind: "agent" }),
      parsedBody: { locale: "ar" },
    });
    expect(body(out)["error"]).toBe("not_a_person");
    const inactive = await call(ctxFor({ locale: null, active: false }), "account.language.set", {
      parsedBody: { locale: "ar" },
    });
    expect(status(inactive)).toBe(403);
    expect(body(inactive)["error"]).toBe("user_not_active");
  });

  it("404s a credential whose user is gone and 503s an unreadable store", async () => {
    expect(
      status(await call(ctxFor({ locale: undefined, active: true }), "account.language.read")),
    ).toBe(404);
    expect(
      status(
        await call(ctxFor({ locale: null, active: true, throws: true }), "account.language.read"),
      ),
    ).toBe(503);
  });

  it("400s an unsupported language by its own code", async () => {
    const out = await call(ctxFor({ locale: null, active: true }), "account.language.set", {
      parsedBody: { locale: "de" },
    });
    expect(status(out)).toBe(400);
    expect(body(out)["error"]).toBe("language_unsupported");
  });
});
