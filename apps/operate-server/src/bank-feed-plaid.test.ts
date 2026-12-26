import { describe, expect, it } from "vitest";

import {
  type BankFeedConnectContext,
  type BankFeedFetch,
  type CredentialHolder,
} from "./bank-feed-model.js";
import {
  PLAID_ACCOUNT_CURSOR_PREFIX,
  PLAID_COUNTRY_CODES,
  PlaidProvider,
  plaidAccountCursor,
} from "./bank-feed-plaid.js";

const NOW = new Date("2026-12-10T12:00:00Z");

const ctx: BankFeedConnectContext = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  connectionId: "bfc_00000000000000000000000000000004",
  tenantToken: "TOKENTOKENTOKENTOKEN",
  returnUrl: "https://erp.example/bank/feeds/return",
  reconnecting: null,
  input: {},
};

/** A Plaid-shaped stand-in from its public API reference, recording each request body. */
function standIn(opts: { removeError?: string } = {}) {
  const bodies: { path: string; body: Record<string, unknown> }[] = [];
  const fetch: BankFeedFetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
    bodies.push({ path, body });
    const reply = (s: number, b: unknown) => ({ status: s, text: async () => JSON.stringify(b) });
    if (path === "/link/token/create") return reply(200, { link_token: "link-sandbox-1" });
    if (path === "/item/remove")
      return opts.removeError !== undefined
        ? reply(400, { error_code: opts.removeError, error_type: "ITEM_ERROR" })
        : reply(200, { request_id: "r1" });
    if (path === "/transactions/sync")
      return reply(200, {
        added: [],
        modified: [],
        removed: [],
        next_cursor: "c1",
        has_more: false,
      });
    if (path === "/accounts/get")
      return reply(200, {
        item: { item_id: "item-1" },
        accounts: [
          {
            account_id: "acc-dep",
            type: "depository",
            balances: { current: 110.5, available: 100, iso_currency_code: "USD" },
          },
          {
            account_id: "acc-card",
            type: "credit",
            balances: { current: 410.2, available: 89.8, iso_currency_code: "USD" },
          },
        ],
      });
    return reply(404, { error_code: "NOT_FOUND" });
  };
  return { fetch, bodies };
}

function holder(c: Readonly<Record<string, unknown>>): CredentialHolder {
  let cur = c;
  return { current: () => cur, replace: async (n) => void (cur = n) };
}

const opts = {
  clientId: "cid",
  secret: "sec",
  environment: "sandbox" as const,
  apiUrl: "http://plaid.test",
  webhookBaseUrl: null,
};

describe("PlaidProvider (ADR-0619)", () => {
  it("asks Link for the deployment's countries, GB when none are named", async () => {
    const a = standIn();
    await new PlaidProvider({ ...opts, fetch: a.fetch }).start(ctx);
    expect(a.bodies[0]?.body["country_codes"]).toEqual(["GB"]);
    const b = standIn();
    const p = new PlaidProvider({ ...opts, countryCodes: ["US", "CA"], fetch: b.fetch });
    const start = await p.start(ctx);
    expect(b.bodies[0]?.body["country_codes"]).toEqual(["US", "CA"]);
    expect(start.credentials).toEqual({ countryCodes: ["US", "CA"] });
  });

  it("narrows to a connection's own countries, refusing one the deployment does not offer", async () => {
    const s = standIn();
    const p = new PlaidProvider({ ...opts, countryCodes: ["US", "CA"], fetch: s.fetch });
    await p.start({ ...ctx, input: { countryCodes: ["CA"] } });
    expect(s.bodies[0]?.body["country_codes"]).toEqual(["CA"]);
    for (const bad of [["GB"], [], "US", ["us"]]) {
      await expect(p.start({ ...ctx, input: { countryCodes: bad } })).rejects.toMatchObject({
        code: "bank_feed_source_invalid",
      });
    }
    // A reconnection keeps the countries its connection was made with.
    await p.start({
      ...ctx,
      reconnecting: { accessToken: "a", itemId: "i", countryCodes: ["CA"] },
    });
    expect(s.bodies.at(-1)?.body["country_codes"]).toEqual(["CA"]);
  });

  it("lists Plaid's documented country codes", () => {
    expect(PLAID_COUNTRY_CODES).toHaveLength(20);
    expect(PLAID_COUNTRY_CODES).toContain("US");
  });

  it("records a depository account's current and available balances as interim ones, never a card's", async () => {
    const s = standIn();
    const p = new PlaidProvider({ ...opts, fetch: s.fetch });
    const dep = await p.sync(
      holder({ accessToken: "a" }),
      {
        connectionId: ctx.connectionId,
        providerAccountId: "acc-dep",
        currency: "USD",
        bankAccountIdentifier: null,
      },
      null,
      NOW,
    );
    expect(dep.balances).toEqual([
      {
        balanceType: "interim_booked",
        statementReference: "plaid:interim_booked:2026-12-10",
        closingDate: "2026-12-10",
        closingBalance: "110.5",
        currency: "USD",
        fileFormat: "open_banking",
      },
      {
        balanceType: "interim_available",
        statementReference: "plaid:interim_available:2026-12-10",
        closingDate: "2026-12-10",
        closingBalance: "100",
        currency: "USD",
        fileFormat: "open_banking",
      },
    ]);
    const card = await p.sync(
      holder({ accessToken: "a" }),
      {
        connectionId: ctx.connectionId,
        providerAccountId: "acc-card",
        currency: "USD",
        bankAccountIdentifier: null,
      },
      null,
      NOW,
    );
    expect(card.balances).toEqual([]);
  });

  it("removes the item on revoke, and reads an item Plaid no longer knows as already ended", async () => {
    const s = standIn();
    await new PlaidProvider({ ...opts, fetch: s.fetch }).revoke(
      holder({ accessToken: "access-1" }),
    );
    expect(s.bodies.find((b) => b.path === "/item/remove")?.body).toMatchObject({
      access_token: "access-1",
      client_id: "cid",
    });
    const gone = standIn({ removeError: "ITEM_NOT_FOUND" });
    await expect(
      new PlaidProvider({ ...opts, fetch: gone.fetch }).revoke(holder({ accessToken: "x" })),
    ).rejects.toMatchObject({ kind: "consent_ended" });
  });

  it("reads each account's own stream with its own cursor (ADR-0631)", async () => {
    // A stand-in holding one stream per account_id, as `/transactions/sync` does when it is named:
    // each cursor is an offset into that account's own list, and naming no account is refused.
    const streams: Record<string, { transaction_id: string; date: string; amount: number }[]> = {
      "acc-a": [
        { transaction_id: "a1", date: "2026-12-01", amount: 10 },
        { transaction_id: "a2", date: "2026-12-02", amount: 20 },
      ],
      "acc-b": [{ transaction_id: "b1", date: "2026-12-03", amount: 5 }],
    };
    const bodies: Record<string, unknown>[] = [];
    const fetch: BankFeedFetch = async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
      const reply = (st: number, b: unknown) => ({
        status: st,
        text: async () => JSON.stringify(b),
      });
      if (path === "/accounts/get") return reply(200, { accounts: [] });
      if (path !== "/transactions/sync") return reply(404, {});
      bodies.push(body);
      const accountId = (body["options"] as Record<string, unknown> | undefined)?.["account_id"];
      if (typeof accountId !== "string") return reply(400, { error_code: "INVALID_FIELD" });
      const list = streams[accountId];
      if (list === undefined) return reply(400, { error_code: "INVALID_ACCOUNT_ID" });
      const from = typeof body["cursor"] === "string" ? Number(body["cursor"].slice(1)) : 0;
      return reply(200, {
        added: list.slice(from).map((t) => ({ ...t, account_id: accountId, pending: false })),
        modified: [],
        removed: [],
        next_cursor: `n${list.length.toString()}`,
        has_more: false,
      });
    };
    const p = new PlaidProvider({ ...opts, fetch });
    const acct = (id: string) => ({
      connectionId: ctx.connectionId,
      providerAccountId: id,
      currency: "USD",
      bankAccountIdentifier: null,
    });
    const first = await p.sync(holder({ accessToken: "a" }), acct("acc-a"), null, NOW);
    expect(bodies[0]).toMatchObject({ options: { account_id: "acc-a" } });
    expect(bodies[0]?.["cursor"]).toBeUndefined();
    expect(first.transactions.map((t) => t.externalId)).toEqual(["plaid:a1", "plaid:a2"]);
    expect(first.state).toBe(`${PLAID_ACCOUNT_CURSOR_PREFIX}n2`);

    // A new transaction on account A, and account B linked later: B's first sync reads only B's,
    // and A's next sync starts from its own cursor, reading only what is new.
    streams["acc-a"]?.push({ transaction_id: "a3", date: "2026-12-04", amount: 30 });
    const b = await p.sync(holder({ accessToken: "a" }), acct("acc-b"), null, NOW);
    expect(b.transactions.map((t) => t.externalId)).toEqual(["plaid:b1"]);
    const again = await p.sync(holder({ accessToken: "a" }), acct("acc-a"), first.state, NOW);
    expect(bodies.at(-1)).toMatchObject({ cursor: "n2", options: { account_id: "acc-a" } });
    expect(again.transactions.map((t) => t.externalId)).toEqual(["plaid:a3"]);

    // An item-wide cursor stored before is set aside: the account's stream starts afresh.
    await p.sync(holder({ accessToken: "a" }), acct("acc-a"), "item-wide-cursor", NOW);
    expect(bodies.at(-1)?.["cursor"]).toBeUndefined();

    // An account taken out of the item is named as such.
    await expect(
      p.sync(holder({ accessToken: "a" }), acct("acc-gone"), null, NOW),
    ).rejects.toMatchObject({ kind: "rejected", code: "plaid_account_not_in_item" });
  });

  it("reads only a prefixed cursor as the account's own", () => {
    expect(plaidAccountCursor(null)).toBeNull();
    expect(plaidAccountCursor("old-item-cursor")).toBeNull();
    expect(plaidAccountCursor(PLAID_ACCOUNT_CURSOR_PREFIX)).toBeNull();
    expect(plaidAccountCursor(`${PLAID_ACCOUNT_CURSOR_PREFIX}abc`)).toBe("abc");
  });
});
