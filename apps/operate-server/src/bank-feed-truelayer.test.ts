import { describe, expect, it } from "vitest";

import {
  type BankFeedConnectContext,
  type BankFeedFetch,
  type CredentialHolder,
  type ProviderCredentials,
} from "./bank-feed-model.js";
import { TrueLayerProvider } from "./bank-feed-truelayer.js";

const NOW = new Date("2026-12-10T12:00:00Z");

const ctx: BankFeedConnectContext = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  connectionId: "bfc_00000000000000000000000000000002",
  tenantToken: "T",
  returnUrl: "https://erp.example/bank/feeds/return",
  reconnecting: null,
  input: {},
};

/** A TrueLayer-shaped stand-in that rotates the refresh token on every refresh. */
function standIn(
  opts: { dataStatus?: number; dataError?: string; rejectFirstAccess?: boolean } = {},
) {
  let generation = 0;
  const tokenForms: URLSearchParams[] = [];
  const valid = new Set<string>();
  let rejected = false;
  const fetch: BankFeedFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, body: unknown) => ({
      status,
      text: async () => JSON.stringify(body),
    });
    if (u.pathname === "/connect/token") {
      const form = new URLSearchParams(init.body);
      tokenForms.push(form);
      if (
        form.get("grant_type") === "refresh_token" &&
        form.get("refresh_token") !== `refresh-${generation.toString()}`
      ) {
        return reply(400, { error: "invalid_grant" });
      }
      generation += 1;
      const access = `access-${generation.toString()}`;
      valid.add(access);
      return reply(200, {
        access_token: access,
        refresh_token: `refresh-${generation.toString()}`,
        expires_in: 3600,
      });
    }
    const auth = init.headers["authorization"]?.replace(/^Bearer /, "") ?? "";
    if (opts.rejectFirstAccess === true && !rejected) {
      rejected = true;
      return reply(401, { error: "invalid_token" });
    }
    if (!valid.has(auth)) return reply(401, { error: "invalid_token" });
    if (opts.dataStatus !== undefined) return reply(opts.dataStatus, { error: opts.dataError });
    if (u.pathname === "/data/v1/me")
      return reply(200, { results: [{ consent_expires_at: "2027-03-01T00:00:00Z" }] });
    if (u.pathname === "/data/v1/accounts") {
      return reply(200, {
        results: [
          {
            account_id: "a1",
            display_name: "Current",
            currency: "gbp",
            account_number: { iban: "GB33BUKB20201555555555" },
          },
        ],
      });
    }
    if (u.pathname.endsWith("/transactions")) {
      return reply(200, {
        results: [
          {
            transaction_id: "volatile-1",
            normalised_provider_transaction_id: "np-1",
            timestamp: "2026-12-08T00:00:00+00:00",
            amount: -12.5,
            currency: "GBP",
            description: "Coffee",
            merchant_name: "Cafe",
          },
          {
            transaction_id: "volatile-2",
            provider_transaction_id: "pp-2",
            timestamp: "2026-12-09T00:00:00+00:00",
            amount: 300,
            currency: "GBP",
            description: "Invoice 42",
          },
        ],
      });
    }
    return reply(404, {});
  };
  return { fetch, tokenForms, generation: () => generation };
}

function holder(
  initial: ProviderCredentials,
): CredentialHolder & { stored: ProviderCredentials[] } {
  let cur = initial;
  const stored: ProviderCredentials[] = [];
  return {
    stored,
    current: () => cur,
    replace: async (n) => {
      cur = n;
      stored.push(n);
    },
  };
}

const opts = {
  clientId: "cid",
  clientSecret: "secret",
  environment: "sandbox" as const,
  authUrl: "http://auth.test",
  apiUrl: "http://api.test",
  now: () => NOW,
};

describe("TrueLayerProvider", () => {
  it("builds an auth link whose state names the connection and keeps only the state's digest", async () => {
    const p = new TrueLayerProvider({ ...opts, fetch: standIn().fetch });
    const start = await p.start(ctx);
    expect(start.action.kind).toBe("redirect");
    if (start.action.kind !== "redirect") return;
    const url = new URL(start.action.url);
    expect(url.searchParams.get("scope")).toBe("accounts balance transactions offline_access");
    expect(url.searchParams.get("redirect_uri")).toBe(ctx.returnUrl);
    const state = url.searchParams.get("state") ?? "";
    expect(state.startsWith(`${ctx.connectionId}.`)).toBe(true);
    expect(JSON.stringify(start.credentials)).not.toContain(state);
    expect(url.toString()).not.toContain("secret");
  });

  it("exchanges the code for tokens, reads the consent expiry, and refuses a forged state", async () => {
    const s = standIn();
    const p = new TrueLayerProvider({ ...opts, fetch: s.fetch });
    const start = await p.start(ctx);
    const state =
      start.action.kind === "redirect"
        ? (new URL(start.action.url).searchParams.get("state") ?? "")
        : "";
    await expect(
      p.complete(start.credentials, { code: "c", state: `${ctx.connectionId}.forged` }, ctx),
    ).rejects.toMatchObject({ code: "truelayer_state_mismatch" });
    const done = await p.complete(start.credentials, { code: "c", state }, ctx);
    expect(done.consentExpiresAt).toBe("2027-03-01T00:00:00Z");
    expect(done.credentials["refreshToken"]).toBe("refresh-1");
  });

  it("returns the rotated credentials when reading the consent expiry refreshed during completion", async () => {
    const s = standIn({ rejectFirstAccess: true });
    const p = new TrueLayerProvider({ ...opts, fetch: s.fetch });
    const start = await p.start(ctx);
    const state =
      start.action.kind === "redirect"
        ? (new URL(start.action.url).searchParams.get("state") ?? "")
        : "";
    const done = await p.complete(start.credentials, { code: "c", state }, ctx);
    // The code gave refresh-1; the rejected /me forced a refresh, which TrueLayer rotated to refresh-2.
    expect(s.generation()).toBe(2);
    expect(done.credentials["refreshToken"]).toBe("refresh-2");
    // And what is stored is usable: a later call refreshes from refresh-2, not the spent refresh-1.
    const h = holder({ ...done.credentials, accessExpiresAt: 0 });
    await expect(p.accounts(h)).resolves.toHaveLength(1);
  });

  it("refreshes an expired access token and stores the rotated refresh token before using it", async () => {
    const s = standIn();
    const p = new TrueLayerProvider({ ...opts, fetch: s.fetch });
    // Generation 1 issued; its access token has expired.
    await s.fetch("http://auth.test/connect/token", {
      method: "POST",
      headers: {},
      body: "grant_type=authorization_code&code=x",
    });
    const h = holder({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: NOW.getTime() - 1,
    });
    const page = await p.sync(
      h,
      { providerAccountId: "a1", currency: "GBP", bankAccountIdentifier: null },
      null,
      NOW,
    );
    expect(h.stored.map((c) => c["refreshToken"])).toEqual(["refresh-2"]);
    expect(page.transactions.map((t) => [t.externalId, t.amount])).toEqual([
      ["tl:np-1", "-12.5"],
      ["tl:pp-2", "300"],
    ]);
    expect(page.consentExpiresAt).toBe("2027-03-01T00:00:00Z");
    expect(page.balances).toEqual([]);
    // The old refresh token is spent: using it again is an ended consent, not a silent success.
    const stale = holder({ accessToken: "x", refreshToken: "refresh-1", accessExpiresAt: 0 });
    await expect(p.accounts(stale)).rejects.toMatchObject({
      kind: "consent_ended",
      code: "truelayer_invalid_grant",
    });
  });

  it("refreshes once when an access token is rejected early", async () => {
    const s = standIn({ rejectFirstAccess: true });
    const p = new TrueLayerProvider({ ...opts, fetch: s.fetch });
    await s.fetch("http://auth.test/connect/token", {
      method: "POST",
      headers: {},
      body: "grant_type=authorization_code&code=x",
    });
    const h = holder({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: NOW.getTime() + 3_600_000,
    });
    const accounts = await p.accounts(h);
    expect(accounts).toEqual([
      {
        providerAccountId: "a1",
        name: "Current",
        currency: "GBP",
        identifiers: { iban: "GB33BUKB20201555555555" },
      },
    ]);
    expect(h.stored).toHaveLength(1);
  });

  it("reads a 403 or an access_denied as an ended consent", async () => {
    for (const [status, error] of [
      [403, "forbidden"],
      [400, "sca_exceeded"],
    ] as const) {
      const s = standIn({ dataStatus: status, dataError: error });
      const p = new TrueLayerProvider({ ...opts, fetch: s.fetch });
      await s.fetch("http://auth.test/connect/token", {
        method: "POST",
        headers: {},
        body: "grant_type=authorization_code&code=x",
      });
      await expect(
        p.accounts(
          holder({
            accessToken: "access-1",
            refreshToken: "refresh-1",
            accessExpiresAt: NOW.getTime() + 3_600_000,
          }),
        ),
      ).rejects.toMatchObject({
        kind: "consent_ended",
      });
    }
  });
});
