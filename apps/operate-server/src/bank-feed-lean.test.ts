import { describe, expect, it } from "vitest";

import { LeanProvider } from "./bank-feed-lean.js";
import {
  BankFeedError,
  type BankFeedConnectContext,
  type BankFeedFetch,
  type CredentialHolder,
} from "./bank-feed-model.js";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

function fakeLean(routes: (url: URL, init: Seen) => { status: number; body: unknown } | null): {
  fetch: BankFeedFetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  const fetch: BankFeedFetch = async (url, init) => {
    const s: Seen = {
      method: init.method,
      url,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    };
    seen.push(s);
    const u = new URL(url);
    if (u.pathname === "/oauth2/token") {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            access_token: `tok-${new URLSearchParams(init.body).get("scope") ?? ""}`,
            expires_in: 3600,
          }),
      };
    }
    const r = routes(u, s);
    return { status: r?.status ?? 404, text: async () => JSON.stringify(r?.body ?? {}) };
  };
  return { fetch, seen };
}

function holder(c: Readonly<Record<string, unknown>>): CredentialHolder {
  let cur = c;
  return { current: () => cur, replace: async (n) => void (cur = n) };
}

const ctx: BankFeedConnectContext = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  connectionId: "bfc_00000000000000000000000000000001",
  tenantToken: "TOKEN",
  returnUrl: "https://erp.example/bank/feeds/return",
  reconnecting: null,
  input: {},
};

const base = {
  clientId: "cid",
  clientSecret: "csecret",
  environment: "sandbox" as const,
  authUrl: "http://auth.test",
  apiUrl: "http://api.test",
};

describe("LeanProvider", () => {
  it("creates a customer named by the tenant token and hands the Link SDK a customer-scoped token", async () => {
    const { fetch, seen } = fakeLean((u) =>
      u.pathname === "/customers/v1"
        ? { status: 200, body: { customer_id: "cust-1", app_user_id: "TOKEN" } }
        : null,
    );
    const p = new LeanProvider({ ...base, fetch });
    const start = await p.start(ctx);
    expect(start.credentials).toEqual({ customerId: "cust-1" });
    expect(start.action.kind).toBe("lean_sdk");
    if (start.action.kind !== "lean_sdk") return;
    expect(start.action.config["customer_id"]).toBe("cust-1");
    expect(start.action.config["access_token"]).toBe("tok-customer.cust-1");
    expect(start.action.config["sandbox"]).toBe(true);
    const created = seen.find((s) => s.url.endsWith("/customers/v1"));
    expect(JSON.parse(created?.body ?? "{}")).toEqual({ app_user_id: "TOKEN" });
    // The secret travels in the form body of the token call only, never in a URL.
    expect(seen.every((s) => !s.url.includes("csecret"))).toBe(true);
  });

  it("syncs booked transactions only, signs them by the indicator and keeps the closing booked balance", async () => {
    const { fetch } = fakeLean((u) => {
      if (u.pathname.endsWith("/transactions")) {
        return {
          status: 200,
          body: {
            data: {
              transactions: [
                {
                  transaction_id: "t1",
                  status: "BOOKED",
                  booking_date_time: "2026-12-01T10:00:00Z",
                  amount: { amount: 100.5, currency: "SAR" },
                  credit_debit_indicator: "CREDIT",
                  transaction_information: "Customer payment",
                  debtor_account: { name: "ACME" },
                },
                {
                  transaction_id: "t2",
                  status: "BOOKED",
                  booking_date_time: "2026-12-02T10:00:00Z",
                  amount: { amount: "25.000", currency: "SAR" },
                  credit_debit_indicator: "DEBIT",
                  creditor_account: { name: "Supplier" },
                },
                {
                  transaction_id: "t3",
                  status: "PENDING",
                  booking_date_time: "2026-12-03T10:00:00Z",
                  amount: { amount: 9, currency: "SAR" },
                  credit_debit_indicator: "DEBIT",
                },
              ],
              page: { number: 0, size: 100, total_pages: 1 },
            },
          },
        };
      }
      if (u.pathname.endsWith("/balances")) {
        return {
          status: 200,
          body: {
            data: {
              balances: [
                {
                  type: "INTERIM_AVAILABLE",
                  date_time: "2026-12-03T00:00:00Z",
                  amount: { amount: 1, currency: "SAR" },
                  credit_debit_indicator: "CREDIT",
                },
                {
                  type: "CLOSING_BOOKED",
                  date_time: "2026-12-02T23:59:59Z",
                  amount: { amount: 75.5, currency: "SAR" },
                  credit_debit_indicator: "CREDIT",
                },
              ],
              page: { total_pages: 1 },
            },
          },
        };
      }
      return null;
    });
    const p = new LeanProvider({ ...base, fetch });
    const page = await p.sync(
      holder({ customerId: "c", entityId: "e" }),
      {
        connectionId: "bfc_x",
        providerAccountId: "acc",
        currency: "SAR",
        bankAccountIdentifier: null,
      },
      null,
      new Date("2026-12-04T00:00:00Z"),
    );
    expect(page.transactions.map((t) => [t.externalId, t.amount, t.counterparty])).toEqual([
      ["lean:t1", "100.5", "ACME"],
      ["lean:t2", "-25.000", "Supplier"],
    ]);
    expect(page.balances).toEqual([
      {
        statementReference: "lean:closing:2026-12-02",
        closingDate: "2026-12-02",
        closingBalance: "75.5",
        currency: "SAR",
      },
    ]);
    expect(page.state).toBe("2026-12-04");
    expect(page.more).toBe(false);
  });

  it("reads CONSENT_EXPIRED as an ended consent and a pending retrieval as retryable", async () => {
    const expired = new LeanProvider({
      ...base,
      fetch: fakeLean(() => ({ status: 403, body: { status: "CONSENT_EXPIRED" } })).fetch,
    });
    await expect(expired.accounts(holder({ entityId: "e" }))).rejects.toMatchObject({
      kind: "consent_ended",
    });
    const pending = new LeanProvider({
      ...base,
      fetch: fakeLean(() => ({ status: 202, body: { status: "PENDING" } })).fetch,
    });
    const err = await pending.accounts(holder({ entityId: "e" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BankFeedError);
    expect((err as BankFeedError).kind).toBe("retryable");
  });

  it("caches the api token", async () => {
    const { fetch, seen } = fakeLean(() => ({
      status: 200,
      body: { data: { accounts: [], page: { total_pages: 1 } } },
    }));
    const p = new LeanProvider({ ...base, fetch });
    await p.accounts(holder({ entityId: "e" }));
    await p.accounts(holder({ entityId: "e" }));
    expect(seen.filter((s) => s.url.endsWith("/oauth2/token"))).toHaveLength(1);
  });

  it("finishes a connection only when Lean records an entity, and reports an inactive consent", async () => {
    const none = new LeanProvider({
      ...base,
      fetch: fakeLean(() => ({ status: 200, body: [] })).fetch,
    });
    await expect(none.complete({ customerId: "c" }, {})).rejects.toMatchObject({
      kind: "retryable",
    });
    const ok = new LeanProvider({
      ...base,
      fetch: fakeLean(() => ({
        status: 200,
        body: [
          {
            id: "ent-1",
            consents: [{ consent_status: "ACTIVE", expiration_date_time: "2027-03-01T00:00:00Z" }],
          },
        ],
      })).fetch,
    });
    await expect(ok.complete({ customerId: "c" }, {})).resolves.toMatchObject({
      credentials: { customerId: "c", entityId: "ent-1" },
      consentExpiresAt: "2027-03-01T00:00:00Z",
    });
    const revoked = new LeanProvider({
      ...base,
      fetch: fakeLean(() => ({
        status: 200,
        body: [{ id: "ent-1", consents: [{ consent_status: "REVOKED" }] }],
      })).fetch,
    });
    await expect(revoked.complete({ customerId: "c" }, {})).rejects.toMatchObject({
      kind: "consent_ended",
    });
  });

  it("deletes the entity on revoke, with Lean's USER_REQUESTED reason, and revokes nothing unconnected", async () => {
    const { fetch, seen } = fakeLean((u, init) =>
      init.method === "DELETE" && u.pathname === "/customers/v1/cust-1/entities/ent-1"
        ? { status: 200, body: {} }
        : init.method === "DELETE" && u.pathname === "/customers/v1/cust-1/entities/ent-gone"
          ? { status: 404, body: { status: "UNKNOWN_ENTITY" } }
          : null,
    );
    const p = new LeanProvider({ ...base, fetch });
    await p.revoke(holder({ customerId: "cust-1", entityId: "ent-1" }));
    const del = seen.find((x) => x.method === "DELETE");
    expect(del?.headers["authorization"]).toBe("Bearer tok-api");
    expect(JSON.parse(del?.body ?? "{}")).toEqual({ reason: "USER_REQUESTED" });
    await expect(
      p.revoke(holder({ customerId: "cust-1", entityId: "ent-gone" })),
    ).rejects.toMatchObject({ kind: "consent_ended" });
    const before = seen.length;
    await p.revoke(holder({ customerId: "cust-1" }));
    expect(seen.length).toBe(before);
  });
});
