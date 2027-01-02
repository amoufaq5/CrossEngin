import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  BANK_FEED_AUDITED_OPERATIONS,
  BANK_FEED_OPERATIONS,
  bankFeedRouteRefusals,
  buildBankFeedRoutes,
  type BankFeedAuditEvent,
  type BankFeedRoutesContext,
} from "./bank-feed-routes.js";
import { BankFeedRefusal, type BankFeedService } from "./bank-feed-service.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONN = "bfc_0123456789abcdef0123456789abcdef";
const NOW = new Date("2026-12-29T12:00:00.000Z");

const person = (role: string): ResolvedPrincipal =>
  ({
    principalId: ALICE,
    principalKind: "user",
    tenantId: TENANT,
    grantedScopes: [role],
  }) as unknown as ResolvedPrincipal;

/** Every service call the routes make, in order, so a test can tell whether the act was made. */
function fakeService(calls: string[]): BankFeedService {
  const done = (name: string, value: unknown) => async (): Promise<never> => {
    calls.push(name);
    return value as never;
  };
  return {
    overview: done("overview", { connections: [], links: [] }),
    connect: done("connect", { connection: { connectionId: CONN } }),
    complete: done("complete", { connectionId: CONN }),
    accounts: done("accounts", []),
    reconnect: done("reconnect", { connection: { connectionId: CONN } }),
    disconnect: done("disconnect", { connection: { connectionId: CONN } }),
    stopRevocation: done("stopRevocation", { connectionId: CONN }),
    refreshConsent: done("refreshConsent", { connectionId: CONN }),
    link: done("link", { linkId: "bfl_1" }),
    unlink: done("unlink", undefined),
    syncNow: done("syncNow", { linkId: "bfl_1" }),
    setSyncInterval: done("setSyncInterval", { linkId: "bfl_1" }),
  } as unknown as BankFeedService;
}

function harness(over: Partial<BankFeedRoutesContext> = {}) {
  const events: BankFeedAuditEvent[] = [];
  const calls: string[] = [];
  const ctx: BankFeedRoutesContext = {
    service: fakeService(calls),
    providers: [],
    adminRoles: new Set(["erp_admin"]),
    principalRoles: (p) => ({ primaryRole: (p?.grantedScopes[0] as string) ?? "anonymous" }),
    readBankAccount: async () => ({ id: "ba_1", account_number: "55667788" }),
    audit: async (e) => {
      events.push(e);
    },
    now: () => NOW,
    ...over,
  };
  const routes = buildBankFeedRoutes(ctx);
  const call = async (
    op: string,
    body: Record<string, unknown> | null = null,
    params: Record<string, string> = {},
    principal: ResolvedPrincipal | null = person("erp_admin"),
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = routes.find((x) => x.route.operationId === op)!;
    const out = (await r.handler({
      principal,
      parsedBody: body,
      params,
      route: r.route,
    } as unknown as HandlerInput)) as Extract<HandlerOutput, { kind: "json" }>;
    return { status: out.status, body: out.body as Record<string, unknown> };
  };
  return { call, events, calls };
}

const O = BANK_FEED_OPERATIONS;

describe("bank-feed routes record each change before making it (ADR-0660)", () => {
  it("records connect with the provider's name and nothing from its input", async () => {
    const h = harness();
    const out = await h.call(O.connect, {
      provider: "sftp",
      input: { accountNumber: "55667788", sortCode: "40-00-00", privateKey: "PRIVATE" },
    });
    expect(out.status).toBe(201);
    expect(h.events).toEqual([
      {
        tenantId: TENANT,
        personId: ALICE,
        operation: "finance.bank_feed.connect_requested",
        entity: "BankFeedConnection",
        entityId: "sftp",
        detail: { provider: "sftp" },
        at: NOW.toISOString(),
      },
    ]);
    expect(JSON.stringify(h.events)).not.toMatch(/55667788|40-00-00|PRIVATE/);
    expect(h.calls).toEqual(["connect"]);
  });

  it("records disconnect, sync now and the consent check against their ids", async () => {
    const h = harness();
    expect((await h.call(O.disconnect, null, { connectionId: CONN })).status).toBe(200);
    expect((await h.call(O.sync, null, { linkId: "bfl_1" })).status).toBe(200);
    expect((await h.call(O.refreshConsent, null, { connectionId: CONN })).status).toBe(200);
    expect(h.events.map((e) => [e.operation, e.entity, e.entityId])).toEqual([
      ["finance.bank_feed.disconnect_requested", "BankFeedConnection", CONN],
      ["finance.bank_feed.sync_requested", "BankFeedLink", "bfl_1"],
      ["finance.bank_feed.consent_checked", "BankFeedConnection", CONN],
    ]);
    expect(h.calls).toEqual(["disconnect", "syncNow", "refreshConsent"]);
  });

  it("does not record the consent token a bank returned, nor the provider's account id", async () => {
    const h = harness();
    await h.call(
      O.complete,
      { returned: { consent: "TOKEN-SECRET", code: "C0DE" } },
      {
        connectionId: CONN,
      },
    );
    await h.call(O.link, {
      connectionId: CONN,
      providerAccountId: "GB33BUKB20201555555555",
      bankAccountId: "ba_1",
    });
    const recorded = JSON.stringify(h.events);
    expect(recorded).not.toMatch(/TOKEN-SECRET|C0DE|GB33BUKB20201555555555|55667788/);
    expect(
      h.events.find((e) => e.operation === "finance.bank_feed.account_linked")?.detail,
    ).toEqual({ bankAccountId: "ba_1" });
  });

  it("refuses 503 and makes no change when the record cannot be written", async () => {
    const h = harness({
      audit: async () => {
        throw new Error("audit store down");
      },
    });
    for (const [op, body, params] of [
      [O.connect, { provider: "sftp", input: {} }, {}],
      [O.disconnect, null, { connectionId: CONN }],
      [O.sync, null, { linkId: "bfl_1" }],
      [O.refreshConsent, null, { connectionId: CONN }],
      [O.unlink, null, { linkId: "bfl_1" }],
      [O.interval, { minutes: 60 }, { linkId: "bfl_1" }],
    ] as const) {
      const out = await h.call(op, body, params);
      expect(out.status, op).toBe(503);
      expect(out.body["error"], op).toBe("audit_unavailable");
    }
    expect(h.calls).toEqual([]);
  });

  it("records nothing for a read, and nothing for a request refused before the act", async () => {
    const h = harness();
    expect((await h.call(O.overview)).status).toBe(200);
    expect((await h.call(O.accounts, null, { connectionId: CONN })).status).toBe(200);
    expect((await h.call(O.connect, { provider: "nope" })).status).toBe(400);
    expect((await h.call(O.sync, null, { linkId: "bfl_1" }, person("erp_viewer"))).status).toBe(
      403,
    );
    expect(h.events).toEqual([]);
  });

  it("records the attempt and answers the service's own refusal when the act is refused", async () => {
    const h = harness({
      service: {
        ...fakeService([]),
        syncNow: async () => {
          throw new BankFeedRefusal(404, "bank_feed_link_unknown", "no such link");
        },
      } as unknown as BankFeedService,
    });
    const out = await h.call(O.sync, null, { linkId: "bfl_1" });
    expect(out.status).toBe(404);
    expect(h.events.map((e) => e.operation)).toEqual(["finance.bank_feed.sync_requested"]);
  });

  it("says, for every route, whether it is recorded — and records only the ones that change something", () => {
    expect(Object.keys(BANK_FEED_AUDITED_OPERATIONS).sort()).toEqual(
      Object.keys(BANK_FEED_OPERATIONS).sort(),
    );
    const unrecorded = Object.entries(BANK_FEED_AUDITED_OPERATIONS)
      .filter(([, op]) => op === null)
      .map(([k]) => k)
      .sort();
    expect(unrecorded).toEqual(["accounts", "overview"]);
  });

  it("declares the 503 audit_unavailable on exactly the routes that record before acting (ADR-0664)", () => {
    const routes = buildBankFeedRoutes({
      service: fakeService([]),
      providers: [],
      adminRoles: new Set(["erp_admin"]),
      principalRoles: () => ({ primaryRole: "anonymous" }),
      readBankAccount: async () => null,
      audit: async () => undefined,
    });
    const keyOf = new Map(Object.entries(O).map(([k, op]) => [op as string, k]));
    const declaring = routes
      .filter((r) =>
        (r.refusals ?? []).some((x) => x.code === "audit_unavailable" && x.status === "503"),
      )
      .map((r) => keyOf.get(r.route.operationId))
      .sort();
    const recorded = Object.entries(BANK_FEED_AUDITED_OPERATIONS)
      .filter(([, op]) => op !== null)
      .map(([k]) => k)
      .sort();
    expect(declaring).toEqual(recorded);
    expect(declaring.length).toBeGreaterThanOrEqual(8);
    // The two reads declare nothing, and the declaration is the one shared body.
    expect(routes.find((r) => r.route.operationId === O.overview)?.refusals).toBeUndefined();
    expect(bankFeedRouteRefusals("sync")).toEqual(bankFeedRouteRefusals("connect"));
  });
});
