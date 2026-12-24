import { pepperRingOf, type PepperRing } from "@crossengin/crypto";
import { describe, expect, it } from "vitest";

import {
  CONSOLE_UNSUBSCRIBE_PATH,
  UNSUBSCRIBE_PATH,
  buildUnsubscribeInterceptor,
  isOneClickBody,
  openUnsubscribeToken,
  sealUnsubscribeToken,
  unsubscribeLink,
  type UnsubscribeTarget,
} from "./notification-unsubscribe.js";
import type { PreferenceSubject, PreferenceWrite } from "./preference-store.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const USER = "44444444-4444-4444-4444-444444444444";
const RING = pepperRingOf("p".repeat(16) + "abcdefghijklmnopqrstuvwxyz0123456789");
const TARGET: UnsubscribeTarget = {
  tenantId: TENANT,
  userId: USER,
  category: "system_notice",
  channel: "email",
};
const ONE_CLICK = new TextEncoder().encode("List-Unsubscribe=One-Click");

function sealed(ring: PepperRing = RING, target: UnsubscribeTarget = TARGET): string {
  const token = sealUnsubscribeToken(ring, target);
  if (token === null) throw new Error("no token");
  return token;
}

describe("the unsubscribe token", () => {
  it("round-trips the one person, category and channel it was sealed for", () => {
    expect(openUnsubscribeToken(RING, sealed())).toEqual(TARGET);
  });

  it("carries neither the tenant nor the person in the clear", () => {
    const token = sealed();
    expect(token).not.toContain(TENANT);
    expect(token).not.toContain(USER);
    expect(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("latin1")).not.toContain(
      "system_notice",
    );
  });

  it("is refused when tampered with, sealed under another pepper, or malformed", () => {
    const token = sealed();
    const body = token.split(".")[1] ?? "";
    const flipped = `${token.split(".")[0] ?? ""}.${body.slice(0, -2)}${body.endsWith("AA") ? "AB" : "AA"}`;
    expect(openUnsubscribeToken(RING, flipped)).toBeNull();
    const other = pepperRingOf("q".repeat(16) + "abcdefghijklmnopqrstuvwxyz0123456789");
    expect(openUnsubscribeToken(other, token)).toBeNull();
    expect(openUnsubscribeToken(RING, "garbage")).toBeNull();
    expect(openUnsubscribeToken(RING, "")).toBeNull();
  });

  it("still opens after a pepper rotation that keeps the old version retired", () => {
    const token = sealed();
    const rotated: PepperRing = {
      version: 2,
      pepper: "r".repeat(48),
      retired: new Map([[1, RING.pepper]]),
    };
    expect(openUnsubscribeToken(rotated, token)).toEqual(TARGET);
  });

  it("is not made for a category nobody may switch off", () => {
    expect(sealUnsubscribeToken(RING, { ...TARGET, category: "security_alert" })).toBeNull();
    expect(sealUnsubscribeToken(RING, { ...TARGET, category: "transactional" })).toBeNull();
  });

  it("names the console's own handler", () => {
    const link = unsubscribeLink("https://erp.example.com/", "1.abc");
    expect(link).toBe(`https://erp.example.com${CONSOLE_UNSUBSCRIBE_PATH}?t=1.abc`);
  });
});

describe("isOneClickBody", () => {
  it("accepts RFC 8058's body and nothing else", () => {
    expect(isOneClickBody(ONE_CLICK)).toBe(true);
    expect(isOneClickBody(new TextEncoder().encode("List-Unsubscribe=One-Click&x=1"))).toBe(true);
    expect(isOneClickBody(new TextEncoder().encode("List-Unsubscribe=Two-Click"))).toBe(false);
    expect(isOneClickBody(null)).toBe(false);
  });
});

function interceptorWith(over: { ring?: PepperRing | null; fails?: "fk" | "down" } = {}) {
  const writes: Array<{ subject: PreferenceSubject; write: PreferenceWrite }> = [];
  const audited: unknown[] = [];
  const intercept = buildUnsubscribeInterceptor({
    ring: over.ring === undefined ? RING : over.ring,
    store: {
      put: async (subject, write) => {
        if (over.fails === "fk") throw Object.assign(new Error("fk"), { code: "23503" });
        if (over.fails === "down") throw new Error("down");
        writes.push({ subject, write });
        return { kind: "written", preference: {} } as never;
      },
    },
    audit: async (e) => {
      audited.push(e);
    },
    clock: () => new Date("2026-06-01T12:00:00.000Z"),
  });
  return { intercept, writes, audited };
}

function req(
  method: string,
  token: string | null,
): { method: string; url: string; headers: Record<string, string> } {
  return {
    method,
    url: token === null ? UNSUBSCRIBE_PATH : `${UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}`,
    headers: {},
  };
}

function json(res: { body: Uint8Array | null } | null): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(res?.body ?? new Uint8Array())) as Record<
    string,
    unknown
  >;
}

describe("POST /v1/public/notifications/unsubscribe", () => {
  it("opts exactly that person out of exactly that category on that channel", async () => {
    const { intercept, writes, audited } = interceptorWith();
    const res = await intercept(req("POST", sealed()), ONE_CLICK);
    expect(res?.status).toBe(200);
    expect(json(res)).toEqual({ status: "unsubscribed" });
    expect(writes).toEqual([
      {
        subject: { tenantId: TENANT, userId: USER },
        write: {
          category: "system_notice",
          channel: "email",
          optedIn: false,
          source: "user_set",
          at: "2026-06-01T12:00:00.000Z",
          updatedBy: USER,
        },
      },
    ]);
    expect(audited).toHaveLength(1);
  });

  it("answers a forged token exactly as a valid one, and writes nothing", async () => {
    const { intercept, writes } = interceptorWith();
    const valid = await intercept(req("POST", sealed()), ONE_CLICK);
    const forged = await intercept(req("POST", "1." + "A".repeat(60)), ONE_CLICK);
    const missing = await intercept(req("POST", null), ONE_CLICK);
    expect(forged?.status).toBe(valid?.status);
    expect(json(forged)).toEqual(json(valid));
    expect(json(missing)).toEqual(json(valid));
    expect(writes).toHaveLength(1);
  });

  it("never acts on a GET, which a link scanner makes", async () => {
    const { intercept, writes } = interceptorWith();
    const res = await intercept(req("GET", sealed()), null);
    expect(res?.status).toBe(405);
    expect(res?.headers["allow"]).toBe("POST");
    expect(writes).toEqual([]);
  });

  it("refuses a body that is not the one-click body", async () => {
    const { intercept, writes } = interceptorWith();
    const res = await intercept(req("POST", sealed()), new TextEncoder().encode("unsubscribe=yes"));
    expect(res?.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("answers done for a person who no longer exists, and 503 for a refused write", async () => {
    expect(
      (await interceptorWith({ fails: "fk" }).intercept(req("POST", sealed()), ONE_CLICK))?.status,
    ).toBe(200);
    const down = await interceptorWith({ fails: "down" }).intercept(
      req("POST", sealed()),
      ONE_CLICK,
    );
    expect(down?.status).toBe(503);
    expect(json(down)["error"]).toBe("unsubscribe_unavailable");
  });

  it("503s every POST when there is no pepper to check a token with", async () => {
    const res = await interceptorWith({ ring: null }).intercept(req("POST", sealed()), ONE_CLICK);
    expect(res?.status).toBe(503);
  });

  it("falls through for every other path", async () => {
    const { intercept } = interceptorWith();
    expect(
      await intercept({ method: "POST", url: "/v1/notifications", headers: {} }, ONE_CLICK),
    ).toBeNull();
    expect(
      await intercept({ method: "POST", url: `${UNSUBSCRIBE_PATH}x`, headers: {} }, ONE_CLICK),
    ).toBeNull();
  });
});
