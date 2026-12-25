import { describe, expect, it } from "vitest";

import { type BankFeedFetch, type CredentialHolder } from "./bank-feed-model.js";
import { TinkProvider, tinkSignatureTimestamp } from "./bank-feed-tink.js";

const NOW = new Date("2026-12-10T12:00:00Z");

/** A Tink-shaped stand-in from its public documentation: client token, user grant, user token, data. */
function standIn(opts: { userGone?: boolean } = {}) {
  const grants: string[] = [];
  const deletes: string[] = [];
  const fetch: BankFeedFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (s: number, b: unknown) => ({ status: s, text: async () => JSON.stringify(b) });
    const form = new URLSearchParams(init.body ?? "");
    if (u.pathname === "/api/v1/oauth/token") {
      if (form.get("grant_type") === "client_credentials")
        return reply(200, { access_token: "client" });
      return reply(200, { access_token: `user:${form.get("code") ?? ""}` });
    }
    if (u.pathname === "/api/v1/oauth/authorization-grant") {
      grants.push(form.get("scope") ?? "");
      if (opts.userGone === true) return reply(404, { errorCode: "user_not_found" });
      return reply(200, { code: form.get("scope") ?? "" });
    }
    if (u.pathname === "/api/v1/user/delete") {
      deletes.push(init.headers["authorization"] ?? "");
      return reply(204, null);
    }
    if (u.pathname === "/api/v1/provider-consents")
      return reply(200, {
        providerConsents: [
          { credentialsId: "cred-1", status: "UPDATED", sessionExpiryDate: 1798761600000 },
        ],
      });
    if (u.pathname === "/data/v2/transactions") return reply(200, { transactions: [] });
    if (u.pathname === "/data/v2/accounts")
      return reply(200, {
        accounts: [
          {
            id: "acc-1",
            balances: {
              booked: {
                amount: { currencyCode: "EUR", value: { scale: "2", unscaledValue: "12345" } },
              },
              available: {
                amount: { currencyCode: "EUR", value: { scale: "1", unscaledValue: "1000" } },
              },
            },
            dates: { lastRefreshed: "2026-12-09T08:00:00Z" },
          },
        ],
      });
    return reply(404, {});
  };
  return { fetch, grants, deletes };
}

function holder(c: Readonly<Record<string, unknown>>): CredentialHolder {
  let cur = c;
  return { current: () => cur, replace: async (n) => void (cur = n) };
}

const opts = { clientId: "cid", clientSecret: "sec", apiUrl: "http://tink.test" };

describe("TinkProvider (ADR-0619)", () => {
  it("records the booked and available balances as interim ones, dated by the last refresh", async () => {
    const s = standIn();
    const page = await new TinkProvider({ ...opts, fetch: s.fetch }).sync(
      holder({ userId: "u1", credentialsId: "cred-1" }),
      {
        connectionId: "bfc_x",
        providerAccountId: "acc-1",
        currency: "EUR",
        bankAccountIdentifier: null,
      },
      null,
      NOW,
    );
    expect(
      page.balances.map((b) => [b.balanceType, b.statementReference, b.closingBalance]),
    ).toEqual([
      ["interim_booked", "tink:interim_booked:2026-12-09", "123.45"],
      ["interim_available", "tink:interim_available:2026-12-09", "100"],
    ]);
  });

  it("deletes the connection's Tink user on revoke, with a user:delete token", async () => {
    const s = standIn();
    await new TinkProvider({ ...opts, fetch: s.fetch }).revoke(
      holder({ userId: "u1", credentialsId: "c" }),
    );
    expect(s.grants).toEqual(["user:delete"]);
    expect(s.deletes).toEqual(["Bearer user:user:delete"]);
    const gone = standIn({ userGone: true });
    await expect(
      new TinkProvider({ ...opts, fetch: gone.fetch }).revoke(holder({ userId: "u1" })),
    ).rejects.toMatchObject({ kind: "consent_ended" });
  });

  it("reads the signed timestamp out of a signature header", () => {
    expect(tinkSignatureTimestamp("t=1620198421,v1=ab")).toBe("1620198421");
    expect(tinkSignatureTimestamp("v1=ab")).toBeNull();
    expect(tinkSignatureTimestamp(null)).toBeNull();
  });
});
