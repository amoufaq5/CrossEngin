import { describe, expect, it } from "vitest";

import {
  type BankFeedConnectContext,
  type BankFeedFetch,
  type CredentialHolder,
} from "./bank-feed-model.js";
import { PLAID_COUNTRY_CODES, PlaidProvider } from "./bank-feed-plaid.js";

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
});
