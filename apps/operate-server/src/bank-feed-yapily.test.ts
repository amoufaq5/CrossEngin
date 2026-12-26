import { describe, expect, it } from "vitest";

import {
  type BankFeedConnectContext,
  type BankFeedFetch,
  type CredentialHolder,
  type ProviderCredentials,
} from "./bank-feed-model.js";
import { YapilyProvider } from "./bank-feed-yapily.js";

const NOW = new Date("2026-12-10T12:00:00Z");
const CONSENT_ID = "56a42244-414a-4b52-8c4f-4ad2a50e82fe";

const ctx: BankFeedConnectContext = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  connectionId: "bfc_00000000000000000000000000000003",
  tenantToken: "T",
  returnUrl: "https://erp.example/bank/feeds/return",
  reconnecting: null,
  input: { institutionId: "modelo-sandbox" },
};

const account = {
  connectionId: ctx.connectionId,
  providerAccountId: "acc-1",
  currency: "GBP",
  bankAccountIdentifier: null,
};

interface Call {
  readonly method: string;
  readonly path: string;
  readonly consent: string | undefined;
}

/** A Yapily-shaped stand-in from its public API reference; the consent's state is the test's to set. */
function standIn(consent: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  let status = (consent["status"] as string | undefined) ?? "AUTHORIZED";
  const fetch: BankFeedFetch = async (url, init) => {
    const u = new URL(url);
    calls.push({
      method: init.method,
      path: u.pathname + u.search,
      consent: init.headers["consent"],
    });
    const reply = (s: number, body: unknown) => ({
      status: s,
      text: async () => JSON.stringify(body),
    });
    if (u.pathname === "/account-auth-requests")
      return reply(201, {
        data: {
          id: CONSENT_ID,
          status: "AWAITING_AUTHORIZATION",
          authorisationUrl: "https://bank.test/a",
        },
      });
    if (u.pathname === `/consents/${CONSENT_ID}` && init.method === "GET") {
      if (status === "GONE") return reply(404, { error: { status: "NOT_FOUND" } });
      return reply(200, {
        data: {
          id: CONSENT_ID,
          status,
          consentToken: "tok-1",
          expiresAt:
            consent["expiresAt"] === undefined ? "2027-03-01T00:00:00Z" : consent["expiresAt"],
          reconfirmBy:
            consent["reconfirmBy"] === undefined
              ? "2027-02-01T10:00:00.000Z"
              : consent["reconfirmBy"],
        },
      });
    }
    if (u.pathname === "/consents" && init.method === "GET")
      return reply(200, {
        data: [
          { id: "00000000-0000-4000-8000-000000000000", consentToken: "other" },
          { id: CONSENT_ID, consentToken: "tok-1" },
        ],
      });
    if (u.pathname === `/consents/${CONSENT_ID}` && init.method === "DELETE") {
      status = "GONE";
      return reply(200, { data: { id: CONSENT_ID, deleteStatus: "SUCCESS" } });
    }
    if (u.pathname === "/accounts") return reply(200, { data: [] });
    if (u.pathname === "/accounts/acc-1/transactions") return reply(200, { data: [] });
    if (u.pathname === "/accounts/acc-1/balances") return reply(200, { data: { balances: [] } });
    return reply(404, {});
  };
  return { fetch, calls, setStatus: (s: string) => void (status = s) };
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

const opts = { applicationKey: "k", applicationSecret: "s", apiUrl: "http://yapily.test" };

describe("YapilyProvider (ADR-0619)", () => {
  it("keeps the consent id the authorisation request answers and reads the expiry from the consent", async () => {
    const s = standIn();
    const p = new YapilyProvider({ ...opts, fetch: s.fetch });
    const start = await p.start(ctx);
    expect(start.credentials).toEqual({ institutionId: "modelo-sandbox", consentId: CONSENT_ID });
    const done = await p.complete(start.credentials, { consent: "tok-1" }, ctx);
    expect(done.credentials).toMatchObject({ consent: "tok-1", consentId: CONSENT_ID });
    // The two are kept apart (ADR-0631): the expiry is `expiresAt`, the reconfirmation date its own.
    expect(done.consentExpiresAt).toBe("2027-03-01T00:00:00.000Z");
    expect(done.consentReconfirmBy).toBe("2027-02-01T10:00:00.000Z");
  });

  it("states a missing instant as null rather than borrowing the other one (ADR-0631)", async () => {
    const s = standIn({ expiresAt: null });
    const p = new YapilyProvider({ ...opts, fetch: s.fetch });
    const page = await p.sync(
      holder({ consent: "tok-1", consentId: CONSENT_ID }),
      account,
      null,
      NOW,
    );
    expect(page.consentState).toEqual({ expiresAt: null, reconfirmBy: "2027-02-01T10:00:00.000Z" });
  });

  it("finds an older connection's consent id among the user's consents, once", async () => {
    const s = standIn();
    const p = new YapilyProvider({ ...opts, fetch: s.fetch });
    const h = holder({ institutionId: "modelo-sandbox", consent: "tok-1" });
    const page = await p.sync(h, account, null, NOW);
    expect(page.consentState).toEqual({
      expiresAt: "2027-03-01T00:00:00.000Z",
      reconfirmBy: "2027-02-01T10:00:00.000Z",
    });
    expect(page.consentExpiresAt).toBeUndefined();
    expect(h.stored).toEqual([
      { institutionId: "modelo-sandbox", consent: "tok-1", consentId: CONSENT_ID },
    ]);
    expect(s.calls.find((c) => c.path.startsWith("/consents?"))?.path).toBe(
      `/consents?filter%5BapplicationUserId%5D=${ctx.connectionId}`,
    );
    await p.sync(h, account, null, NOW);
    expect(s.calls.filter((c) => c.path.startsWith("/consents?"))).toHaveLength(1);
  });

  it("stops the sync when the consent resource says it can no longer read data", async () => {
    for (const status of ["EXPIRED", "REVOKED", "AWAITING_RE_AUTHORIZATION", "GONE"]) {
      const s = standIn({ status });
      const p = new YapilyProvider({ ...opts, fetch: s.fetch });
      await expect(
        p.sync(holder({ consent: "tok-1", consentId: CONSENT_ID }), account, null, NOW),
      ).rejects.toMatchObject({ kind: "consent_ended" });
    }
  });

  it("deletes the consent on revoke, and calls a second delete already ended", async () => {
    const s = standIn();
    const p = new YapilyProvider({ ...opts, fetch: s.fetch });
    const h = holder({ consent: "tok-1", consentId: CONSENT_ID });
    await p.revoke(h, { connectionId: ctx.connectionId });
    expect(s.calls.find((c) => c.method === "DELETE")?.path).toBe(
      `/consents/${CONSENT_ID}?forceDelete=true`,
    );
    s.setStatus("GONE");
    const ended = standIn({ status: "GONE" });
    const q = new YapilyProvider({
      ...opts,
      fetch: async (url, init) =>
        init.method === "DELETE" ? { status: 404, text: async () => "{}" } : ended.fetch(url, init),
    });
    await expect(q.revoke(h, { connectionId: ctx.connectionId })).rejects.toMatchObject({
      kind: "consent_ended",
    });
  });
});
