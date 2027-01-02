import { randomBytes } from "node:crypto";

import type { TenantEntityAccess } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  BankFeedError,
  type BankFeedConnectContext,
  type BankFeedProvider,
  type BankFeedSyncPage,
  type CredentialHolder,
  type FeedAccount,
  type ProviderCredentials,
} from "./bank-feed-model.js";
import {
  BankFeedRefusal,
  BankFeedService,
  consentDatesStated,
  latestBalanceReadings,
  type RevocationTimerPort,
} from "./bank-feed-service.js";
import {
  BankFeedLinkTaken,
  type BankFeedConnection,
  type BankFeedConnectionInsert,
  type BankFeedConnectionPatch,
  type BankFeedLink,
  type BankFeedLinkInsert,
  type BankFeedLinkRelease,
  type BankFeedStorePort,
} from "./bank-feed-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SECRET = randomBytes(32);
const NOW = new Date("2026-12-20T09:00:00Z");

class MemoryStore implements BankFeedStorePort {
  /** The store's clock, for the revocation claim (the database's `now()` in Postgres). */
  clock: () => Date = () => NOW;
  readonly conns = new Map<string, BankFeedConnection>();
  readonly links_ = new Map<string, BankFeedLink>();
  async insertConnection(i: BankFeedConnectionInsert): Promise<BankFeedConnection> {
    const c: BankFeedConnection = {
      ...i,
      consentExpiresAt: null,
      statusReason: null,
      statusChangedAt: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      consentReconfirmBy: null,
      consentStatedAt: null,
      revocationStatus: null,
      revocationAttempts: 0,
      revocationNextAt: null,
      revocationLastError: null,
    };
    this.conns.set(i.connectionId, c);
    return c;
  }
  async connection(_t: string, id: string): Promise<BankFeedConnection | null> {
    return this.conns.get(id) ?? null;
  }
  async connections(): Promise<readonly BankFeedConnection[]> {
    return [...this.conns.values()];
  }
  async connectionByDigest(
    _t: string,
    provider: string,
    digest: string,
  ): Promise<BankFeedConnection | null> {
    return (
      [...this.conns.values()].find(
        (c) => c.provider === provider && c.lookupDigest === digest && c.status !== "disabled",
      ) ?? null
    );
  }
  async updateConnection(
    _t: string,
    id: string,
    p: BankFeedConnectionPatch,
  ): Promise<BankFeedConnection | null> {
    const c = this.conns.get(id);
    if (c === undefined) return null;
    if (p.onlyWhileRevocationPending === true && c.revocationStatus !== "pending") return null;
    const { onlyWhileRevocationPending: _only, consentStated, ...patch } = p;
    const next: BankFeedConnection = {
      ...c,
      ...patch,
      ...(p.status !== undefined ? { statusChangedAt: NOW.toISOString() } : {}),
      ...(consentStated === true ? { consentStatedAt: this.clock().toISOString() } : {}),
    } as BankFeedConnection;
    this.conns.set(id, next);
    return next;
  }
  async claimRevocation(
    _t: string,
    id: string,
    leaseMs: number,
  ): Promise<BankFeedConnection | null> {
    const c = this.conns.get(id);
    const at = this.clock().getTime();
    if (
      c === undefined ||
      c.revocationStatus !== "pending" ||
      c.revocationNextAt === null ||
      Date.parse(c.revocationNextAt) > at
    )
      return null;
    const next = { ...c, revocationNextAt: new Date(at + leaseMs).toISOString() };
    this.conns.set(id, next);
    return next;
  }
  async insertLink(i: BankFeedLinkInsert): Promise<BankFeedLink> {
    for (const l of this.links_.values()) {
      if (l.bankAccountId === i.bankAccountId) throw new BankFeedLinkTaken("bank_account");
      if (l.providerAccountDigest === i.providerAccountDigest)
        throw new BankFeedLinkTaken("provider_account");
    }
    const l: BankFeedLink = {
      ...i,
      status: "active",
      stopReason: null,
      syncState: null,
      syncLeaseUntil: null,
      lastSyncedAt: null,
      lastResult: null,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      syncIntervalMinutes: null,
    };
    this.links_.set(i.linkId, l);
    return l;
  }
  async link(_t: string, id: string): Promise<BankFeedLink | null> {
    return this.links_.get(id) ?? null;
  }
  async links(): Promise<readonly BankFeedLink[]> {
    return [...this.links_.values()];
  }
  async deleteLink(_t: string, id: string): Promise<boolean> {
    return this.links_.delete(id);
  }
  async setLinksStatus(
    _t: string,
    connectionId: string,
    status: "active" | "stopped",
    stopReason: string | null,
  ): Promise<number> {
    let n = 0;
    for (const [id, l] of this.links_) {
      if (l.connectionId === connectionId) {
        this.links_.set(id, { ...l, status, stopReason });
        n += 1;
      }
    }
    return n;
  }
  async claimLink(_t: string, id: string): Promise<BankFeedLink | null> {
    const l = this.links_.get(id);
    if (l === undefined || l.syncLeaseUntil !== null) return null;
    const leased = { ...l, syncLeaseUntil: "leased" };
    this.links_.set(id, leased);
    return leased;
  }
  async renewLink(): Promise<boolean> {
    return true;
  }
  async setLinkSyncInterval(
    _t: string,
    id: string,
    minutes: number | null,
  ): Promise<BankFeedLink | null> {
    const l = this.links_.get(id);
    if (l === undefined) return null;
    const next = { ...l, syncIntervalMinutes: minutes };
    this.links_.set(id, next);
    return next;
  }
  async releaseLink(_t: string, id: string, r: BankFeedLinkRelease): Promise<void> {
    const l = this.links_.get(id);
    if (l === undefined) return;
    this.links_.set(id, {
      ...l,
      syncLeaseUntil: null,
      lastResult: r.lastResult,
      ...(r.syncState !== undefined ? { syncState: r.syncState } : {}),
      ...(r.synced ? { lastSyncedAt: NOW.toISOString() } : {}),
      ...(r.status !== undefined ? { status: r.status, stopReason: r.stopReason ?? null } : {}),
    });
  }
}

/** A provider whose next answer the test decides. */
class ScriptedProvider implements BankFeedProvider {
  readonly name = "truelayer" as const;
  readonly baseUrl = "http://tl.test";
  readonly environment = "sandbox" as const;
  accountsList: FeedAccount[] = [
    {
      providerAccountId: "a1",
      name: "Current",
      currency: "GBP",
      identifiers: { iban: "GB33BUKB20201555555555" },
    },
  ];
  next: (state: string | null) => BankFeedSyncPage = () => ({
    transactions: [],
    balances: [],
    state: null,
    more: false,
  });
  async start(ctx: BankFeedConnectContext) {
    return {
      credentials: { started: ctx.connectionId },
      lookupHandle: "handle-1",
      action: { kind: "redirect" as const, url: "http://bank.test/consent" },
    };
  }
  async complete(pending: ProviderCredentials, returned: Readonly<Record<string, string>>) {
    if (returned["code"] !== "good") throw new BankFeedError("rejected", "bad_code", "bad code");
    return {
      credentials: { ...pending, token: "t" },
      lookupHandle: "handle-1",
      consentExpiresAt: "2027-03-20T00:00:00Z",
    };
  }
  async accounts(_c: CredentialHolder) {
    return this.accountsList;
  }
  async sync(_c: CredentialHolder, _a: unknown, state: string | null) {
    return this.next(state);
  }
}

/** The company's bank lines and balances, as the system writer would keep them. */
function fakeAccess(bankAccounts: Record<string, Record<string, unknown>>) {
  const lines: Record<string, unknown>[] = [];
  const balances: Record<string, unknown>[] = [];
  let refuseWith: { status: number; error: string } | null = null;
  const access = {
    tenantId: TENANT,
    assertWritable: async () => undefined,
    read: async (entity: string, id: string) =>
      entity === "BankAccount" ? (bankAccounts[id] ?? null) : null,
    readAll: async (entity: string) => (entity === "BankStatementLine" ? lines : balances),
    create: async (entity: string, body: Record<string, unknown>) => {
      if (refuseWith !== null)
        return { kind: "refused" as const, ...refuseWith, detail: "refused" };
      if (entity === "BankStatementLine") {
        if (lines.some((l) => l["external_id"] === body["external_id"]))
          return {
            kind: "refused" as const,
            status: 409,
            error: "unique_violation",
            detail: "dup",
          };
        lines.push(body);
        return {
          kind: "written" as const,
          status: 201,
          record: { id: `r${lines.length.toString()}`, ...body },
        };
      }
      const row = { id: `bal${balances.length.toString()}`, ...body };
      balances.push(row);
      return { kind: "written" as const, status: 201, record: row };
    },
    update: async (entity: string, id: string, patch: Record<string, unknown>) => {
      const row = entity === "BankStatementBalance" ? balances.find((b) => b["id"] === id) : null;
      if (row === undefined || row === null)
        return { kind: "refused" as const, status: 404, error: "not_found", detail: "none" };
      Object.assign(row, patch);
      return { kind: "written" as const, status: 200, record: row };
    },
  } as unknown as TenantEntityAccess;
  return {
    access,
    lines,
    balances,
    refuse: (r: { status: number; error: string } | null) => void (refuseWith = r),
  };
}

function setup(
  clock: { now: Date } = { now: NOW },
  extra: Partial<ConstructorParameters<typeof BankFeedService>[0]> = {},
) {
  const store = new MemoryStore();
  store.clock = () => clock.now;
  const provider = new ScriptedProvider();
  const notices: Record<string, unknown>[] = [];
  const bank = fakeAccess({
    ba1: { id: "ba1", currency: "GBP", account_identifier: "GB33 BUKB 2020 1555 5555 55" },
    ba2: { id: "ba2", currency: "EUR" },
  });
  const service = new BankFeedService({
    store,
    secret: SECRET,
    providers: new Map([["truelayer", provider]]),
    returnUrl: "https://erp.example/bank/feeds/return",
    accessFor: async () => ({ kind: "access", access: bank.access }),
    notices: { record: async (d: Record<string, unknown>) => void notices.push(d) } as never,
    adminRoles: ["erp_admin"],
    now: () => clock.now,
    log: () => undefined,
    ...extra,
  });
  return { store, provider, notices, bank, service };
}

async function connectedLink(s: ReturnType<typeof setup>): Promise<string> {
  const { connection } = await s.service.connect(TENANT, "truelayer", {}, "person-1");
  await s.service.complete(TENANT, connection.connectionId, { code: "good" });
  const link = await s.service.link({
    tenantId: TENANT,
    connectionId: connection.connectionId,
    providerAccountId: "a1",
    bankAccountId: "ba1",
    bankAccount: { currency: "GBP", account_identifier: "GB33BUKB20201555555555" },
    createdBy: "person-1",
  });
  return link.linkId;
}

const tx = (id: string, amount: string, date = "2026-12-18") => ({
  externalId: id,
  bookingDate: date,
  valueDate: null,
  amount,
  currency: "GBP",
  description: "x",
  counterparty: null,
  reference: null,
});

describe("BankFeedService", () => {
  it("connects, completes and never shows a credential", async () => {
    const s = setup();
    const started = await s.service.connect(TENANT, "truelayer", {}, "p");
    expect(started.connection.status).toBe("pending");
    await expect(
      s.service.complete(TENANT, started.connection.connectionId, { code: "bad" }),
    ).rejects.toMatchObject({ code: "bank_feed_consent_failed" });
    const done = await s.service.complete(TENANT, started.connection.connectionId, {
      code: "good",
    });
    expect(done).toMatchObject({ status: "active", consentExpiresAt: "2027-03-20T00:00:00Z" });
    expect(JSON.stringify(await s.service.overview(TENANT))).not.toContain('"token"');
    await expect(s.service.connect(TENANT, "plaid", {}, "p")).rejects.toMatchObject({
      code: "bank_feed_provider_unknown",
    });
  });

  it("links one feed account to one bank account whose currency and identifier match", async () => {
    const s = setup();
    const { connection } = await s.service.connect(TENANT, "truelayer", {}, "p");
    await s.service.complete(TENANT, connection.connectionId, { code: "good" });
    const base = {
      tenantId: TENANT,
      connectionId: connection.connectionId,
      providerAccountId: "a1",
      createdBy: null,
    };
    await expect(
      s.service.link({ ...base, bankAccountId: "ba2", bankAccount: { currency: "EUR" } }),
    ).rejects.toMatchObject({ code: "bank_feed_currency_mismatch" });
    await expect(
      s.service.link({ ...base, bankAccountId: "ba1", bankAccount: { currency: "GBP" } }),
    ).rejects.toMatchObject({ code: "bank_feed_account_identifier_unset" });
    await expect(
      s.service.link({
        ...base,
        bankAccountId: "ba1",
        bankAccount: { currency: "GBP", account_identifier: "GB00OTHER" },
      }),
    ).rejects.toMatchObject({ code: "bank_feed_account_mismatch" });
    await expect(
      s.service.link({
        ...base,
        providerAccountId: "nope",
        bankAccountId: "ba1",
        bankAccount: { currency: "GBP" },
      }),
    ).rejects.toMatchObject({ code: "bank_feed_account_unknown" });
    await s.service.link({
      ...base,
      bankAccountId: "ba1",
      bankAccount: { currency: "GBP", account_identifier: "gb33 bukb 2020 1555 5555 55" },
    });
    const again = await s.service
      .link({
        ...base,
        bankAccountId: "ba3",
        bankAccount: { currency: "GBP", account_identifier: "GB33BUKB20201555555555" },
      })
      .catch((e: unknown) => e);
    expect(again).toBeInstanceOf(BankFeedRefusal);
    expect((again as BankFeedRefusal).code).toBe("bank_feed_account_linked");
  });

  it("writes booked lines once, keeps the cursor, and writes nothing on a re-sync", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => ({
      transactions: [tx("tl:1", "10.00"), tx("tl:2", "-3.00")],
      balances: [
        {
          statementReference: "tl:closing:2026-12-18",
          closingDate: "2026-12-18",
          closingBalance: "7.00",
          currency: "GBP",
        },
      ],
      state: "2026-12-20",
      more: false,
    });
    const first = await s.service.syncNow(TENANT, linkId);
    expect(first.lastResult).toMatchObject({
      outcome: "synced",
      imported: 2,
      alreadyImported: 0,
      balancesRecorded: 1,
    });
    expect(s.bank.lines.map((l) => [l["external_id"], l["amount"], l["currency"]])).toEqual([
      ["tl:1", "10.00", "GBP"],
      ["tl:2", "-3.00", "GBP"],
    ]);
    expect(s.bank.balances[0]).toMatchObject({
      statement_reference: "tl:closing:2026-12-18",
      file_format: "open_banking",
    });
    expect(s.store.links_.get(linkId)?.syncState).toBe("2026-12-20");
    const second = await s.service.syncNow(TENANT, linkId);
    expect(second.lastResult).toMatchObject({
      outcome: "no_change",
      imported: 0,
      alreadyImported: 2,
      balancesRecorded: 0,
    });
    expect(s.bank.lines).toHaveLength(2);
  });

  it("keeps the cursor where it was when every line is refused for a shared reason", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => ({
      transactions: [tx("tl:9", "1.00")],
      balances: [],
      state: "2026-12-20",
      more: false,
    });
    s.bank.refuse({ status: 403, error: "forbidden" });
    const out = await s.service.syncNow(TENANT, linkId);
    expect(out.lastResult).toMatchObject({
      imported: 0,
      refused: [{ externalId: "tl:9", error: "forbidden" }],
    });
    expect(s.store.links_.get(linkId)?.syncState).toBeNull();
  });

  it("reports removed and modified lines and never deletes one", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => ({
      transactions: [],
      balances: [],
      state: "c2",
      more: false,
      removedExternalIds: ["plaid:old"],
      modifiedExternalIds: ["plaid:changed"],
    });
    const out = await s.service.syncNow(TENANT, linkId);
    expect(out.lastResult).toMatchObject({
      removedReported: ["plaid:old"],
      modifiedReported: ["plaid:changed"],
    });
  });

  it("stops the connection and its links when the consent ends, and tells the admins once", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => {
      throw new BankFeedError("consent_ended", "truelayer_access_denied", "consent ended");
    };
    const out = await s.service.syncNow(TENANT, linkId);
    expect(out).toMatchObject({ status: "stopped" });
    expect(out.lastResult).toMatchObject({ outcome: "consent_ended" });
    const c = [...s.store.conns.values()][0];
    expect(c?.status).toBe("consent_ended");
    expect(s.notices).toHaveLength(1);
    expect(s.notices[0]).toMatchObject({ templateId: "automation.bank_feed" });
    // A second run finds nothing active and tells nobody again.
    const summary = await s.service.syncTenant(s.bank.access, "schedule");
    expect(summary.links).toBe(0);
    expect(s.notices).toHaveLength(1);
  });

  it("treats a consent past its stored expiry as ended without asking the provider", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    await s.store.updateConnection(TENANT, c.connectionId, {
      consentExpiresAt: "2026-12-01T00:00:00Z",
    });
    let asked = false;
    s.provider.next = () => {
      asked = true;
      return { transactions: [], balances: [], state: null, more: false };
    };
    const out = await s.service.syncNow(TENANT, linkId);
    expect(asked).toBe(false);
    expect(out.lastResult).toMatchObject({
      outcome: "consent_ended",
      error: { code: "consent_expired" },
    });
  });

  it("records a retryable provider failure without stopping the link", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => {
      throw new BankFeedError("retryable", "truelayer_http_503", "down");
    };
    const out = await s.service.syncNow(TENANT, linkId);
    expect(out).toMatchObject({ status: "active" });
    expect(out.lastResult).toMatchObject({
      outcome: "failed",
      error: { code: "truelayer_http_503" },
    });
  });

  it("reconnects an ended consent and gives its links their sync back", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    s.provider.next = () => {
      throw new BankFeedError("consent_ended", "truelayer_access_denied", "consent ended");
    };
    await s.service.syncNow(TENANT, linkId);
    expect(s.store.links_.get(linkId)?.status).toBe("stopped");
    const again = await s.service.reconnect(TENANT, c.connectionId);
    expect(again.action).toMatchObject({ kind: "redirect" });
    await s.service.complete(TENANT, c.connectionId, { code: "good" });
    expect(s.store.conns.get(c.connectionId)?.status).toBe("active");
    expect(s.store.links_.get(linkId)?.status).toBe("active");
    s.provider.next = () => ({
      transactions: [tx("tl:5", "5.00")],
      balances: [],
      state: null,
      more: false,
    });
    expect((await s.service.syncNow(TENANT, linkId)).lastResult).toMatchObject({
      outcome: "synced",
      imported: 1,
    });
  });

  it("disconnects by forgetting the credentials and stopping the links, and refuses to reconnect it", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    const out = await s.service.disconnect(TENANT, c.connectionId);
    expect(out.connection.status).toBe("disabled");
    // The scripted provider documents no revocation call, so there is nothing to revoke.
    expect(out.revocation).toEqual({ outcome: "not_supported" });
    expect(s.store.links_.get(linkId)?.status).toBe("stopped");
    expect(s.store.conns.get(c.connectionId)?.lookupDigest).toBeNull();
    await expect(s.service.accounts(TENANT, c.connectionId)).rejects.toMatchObject({
      code: "bank_feed_connection_not_active",
    });
    await expect(s.service.reconnect(TENANT, c.connectionId)).rejects.toMatchObject({
      code: "bank_feed_connection_not_active",
    });
    expect((await s.service.syncNow(TENANT, linkId)).lastResult).toMatchObject({
      outcome: "skipped",
    });
  });

  it("unlinks, leaving the lines written, so the feed account can be linked again", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => ({
      transactions: [tx("tl:7", "7.00")],
      balances: [],
      state: null,
      more: false,
    });
    await s.service.syncNow(TENANT, linkId);
    await s.service.unlink(TENANT, linkId);
    await expect(s.service.unlink(TENANT, linkId)).rejects.toMatchObject({
      code: "bank_feed_link_unknown",
    });
    expect(s.bank.lines).toHaveLength(1);
    const c = [...s.store.conns.values()][0]!;
    const relinked = await s.service.link({
      tenantId: TENANT,
      connectionId: c.connectionId,
      providerAccountId: "a1",
      bankAccountId: "ba1",
      bankAccount: { currency: "GBP", account_identifier: "GB33BUKB20201555555555" },
      createdBy: null,
    });
    expect(relinked.status).toBe("active");
  });

  it("refuses a second sync while one holds the lease", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    await s.store.claimLink(TENANT, linkId);
    await expect(s.service.syncNow(TENANT, linkId)).rejects.toMatchObject({
      code: "bank_feed_sync_in_progress",
    });
  });

  it("tells the admins once per refused statement file, and once again only when the file changes", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    const file = {
      name: "bad.xml",
      size: 10,
      mtime: 1,
      outcome: "refused" as const,
      detail: "unreadable",
    };
    s.provider.next = () => ({
      transactions: [],
      balances: [],
      state: "s",
      more: false,
      files: [file],
    });
    await s.service.syncNow(TENANT, linkId);
    await s.service.syncNow(TENANT, linkId);
    const keys = new Set(s.notices.map((n) => n["idempotencyKey"]));
    expect(keys.size).toBe(1);
    s.provider.next = () => ({
      transactions: [],
      balances: [],
      state: "s",
      more: false,
      files: [{ ...file, mtime: 2 }],
    });
    await s.service.syncNow(TENANT, linkId);
    expect(new Set(s.notices.map((n) => n["idempotencyKey"])).size).toBe(2);
  });

  it("routes a provider event to its connection by the handle's digest and syncs or stops it", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    s.provider.next = () => ({
      transactions: [tx("tl:w", "5.00")],
      balances: [],
      state: "w",
      more: false,
    });
    expect(
      await s.service.onProviderEvent(TENANT, "truelayer", "someone-else", "changed", "x"),
    ).toBe("unknown");
    expect(await s.service.onProviderEvent(TENANT, "truelayer", "handle-1", "changed", "x")).toBe(
      "accepted",
    );
    expect(s.bank.lines.map((l) => l["external_id"])).toContain("tl:w");
    await s.service.onProviderEvent(TENANT, "truelayer", "handle-1", "consent_ended", "revoked");
    expect(s.store.links_.get(linkId)?.status).toBe("stopped");
  });

  describe("ADR-0619", () => {
    it("revokes at the provider on disconnect, then forgets the credentials", async () => {
      const s = setup();
      const revoked: string[] = [];
      Object.assign(s.provider, {
        revoke: async (c: CredentialHolder, ctx: { connectionId: string }) => {
          revoked.push(`${String(c.current()["token"])}:${ctx.connectionId}`);
        },
      });
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      const out = await s.service.disconnect(TENANT, c.connectionId);
      expect(out.revocation).toEqual({ outcome: "revoked" });
      expect(revoked).toEqual([`t:${c.connectionId}`]);
      expect(out.connection.statusReason).toBe("disconnected by a person");
      // A second disconnect holds nothing to revoke and asks the provider nothing.
      const again = await s.service.disconnect(TENANT, c.connectionId);
      expect(again.revocation).toEqual({ outcome: "nothing_held" });
      expect(revoked).toHaveLength(1);
    });

    it("reports a failed revocation and stops reading at once, whatever the provider said", async () => {
      const s = setup();
      Object.assign(s.provider, {
        revoke: async () => {
          throw new BankFeedError("retryable", "provider_unreachable", "down");
        },
      });
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      const out = await s.service.disconnect(TENANT, c.connectionId);
      expect(out.revocation).toMatchObject({ outcome: "failed", code: "provider_unreachable" });
      expect(out.connection.status).toBe("disabled");
      expect(out.connection.statusReason).toContain("revocation failed (provider_unreachable)");
      expect(s.store.conns.get(c.connectionId)?.lookupDigest).toBeNull();
      await expect(s.service.accounts(TENANT, c.connectionId)).rejects.toMatchObject({
        code: "bank_feed_connection_not_active",
      });
    });

    it("calls a consent the provider no longer holds already ended", async () => {
      const s = setup();
      Object.assign(s.provider, {
        revoke: async () => {
          throw new BankFeedError("consent_ended", "gone", "gone");
        },
      });
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      expect((await s.service.disconnect(TENANT, c.connectionId)).revocation).toEqual({
        outcome: "already_ended",
      });
    });

    it("shows a connection whose stated expiry has passed as needing a new consent", async () => {
      const s = setup();
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      expect((await s.service.overview(TENANT)).connections[0]?.needsReconsent).toBe(false);
      await s.store.updateConnection(TENANT, c.connectionId, {
        consentExpiresAt: "2026-12-19T00:00:00Z",
      });
      const view = (await s.service.overview(TENANT)).connections[0];
      expect(view).toMatchObject({ status: "active", needsReconsent: true });
    });

    it("defers a scheduled sync until the link's own interval has passed, never Sync now", async () => {
      const s = setup();
      const linkId = await connectedLink(s);
      await expect(s.service.setSyncInterval(TENANT, linkId, 30)).rejects.toMatchObject({
        code: "bank_feed_source_invalid",
      });
      await expect(s.service.setSyncInterval(TENANT, "bfl_nope", 60)).rejects.toMatchObject({
        code: "bank_feed_link_unknown",
      });
      expect((await s.service.setSyncInterval(TENANT, linkId, 360)).syncIntervalMinutes).toBe(360);
      // Never synced: the first scheduled run reads it.
      expect((await s.service.syncTenant(s.bank.access, "schedule")).deferredLinks).toBe(0);
      // Synced at NOW: a scheduled run at NOW is deferred, Sync now is not.
      expect(await s.service.syncTenant(s.bank.access, "schedule")).toMatchObject({
        links: 1,
        deferredLinks: 1,
      });
      expect((await s.service.syncNow(TENANT, linkId)).lastResult).toMatchObject({
        reason: "sync_now",
      });
      await s.service.setSyncInterval(TENANT, linkId, null);
      expect((await s.service.syncTenant(s.bank.access, "schedule")).deferredLinks).toBe(0);
    });

    it("writes an interim balance with its type and a closing one without", async () => {
      const s = setup();
      const linkId = await connectedLink(s);
      s.provider.next = () => ({
        transactions: [],
        balances: [
          {
            statementReference: "tl:closing:2026-12-19",
            closingDate: "2026-12-19",
            closingBalance: "10.00",
            currency: "GBP",
          },
          {
            balanceType: "interim_available",
            statementReference: "tl:interim_available:2026-12-20",
            closingDate: "2026-12-20",
            closingBalance: "12.50",
            currency: "GBP",
          },
        ],
        state: null,
        more: false,
        balanceProblem: "x: nope",
      });
      const view = await s.service.syncNow(TENANT, linkId);
      expect(view.lastResult).toMatchObject({ balancesRecorded: 2, balanceSkipped: "x: nope" });
      expect(s.bank.balances[0]).not.toHaveProperty("balance_type");
      expect(s.bank.balances[1]).toMatchObject({ balance_type: "interim_available" });
    });
  });

  describe("ADR-0631", () => {
    const ADR0631_TOKEN_FIELD = "token";

    function failingRevoke(s: ReturnType<typeof setup>, script: () => Error | null) {
      const calls: string[] = [];
      Object.assign(s.provider, {
        revoke: async (c: CredentialHolder) => {
          calls.push(String(c.current()[ADR0631_TOKEN_FIELD]));
          const err = script();
          if (err !== null) throw err;
        },
      });
      return calls;
    }

    it("retries a failed revocation on the scheduled run with growing waits, then forgets", async () => {
      const clock = { now: NOW };
      const s = setup(clock);
      let failures = 2;
      const calls = failingRevoke(s, () =>
        failures-- > 0 ? new BankFeedError("retryable", "provider_http_503", "down") : null,
      );
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      const out = await s.service.disconnect(TENANT, c.connectionId);
      expect(out.revocation).toMatchObject({ outcome: "failed", code: "provider_http_503" });
      expect(out.connection.revocation).toEqual({
        status: "pending",
        attempts: 1,
        maxAttempts: 8,
        nextAttemptAt: "2026-12-20T10:00:00.000Z",
        lastError: "provider_http_503",
      });
      expect(out.connection.statusReason).toContain("is being retried");
      // Nothing can be read from it meanwhile.
      await expect(s.service.accounts(TENANT, c.connectionId)).rejects.toMatchObject({
        code: "bank_feed_connection_not_active",
      });
      // Not yet due: nothing is asked; a webhook-driven run never retries.
      expect(await s.service.syncTenant(s.bank.access, "schedule")).toMatchObject({
        revocationsRetried: 0,
      });
      clock.now = new Date("2026-12-20T10:00:00Z");
      expect(await s.service.syncTenant(s.bank.access, "webhook")).toMatchObject({
        revocationsRetried: 0,
      });
      // Due: retried with the credentials kept, fails again, waits twice as long.
      expect(await s.service.syncTenant(s.bank.access, "schedule")).toMatchObject({
        revocationsRetried: 1,
        revocationsCompleted: 0,
      });
      expect(calls).toEqual(["t", "t"]);
      let view = (await s.service.overview(TENANT)).connections[0];
      expect(view?.revocation).toMatchObject({
        attempts: 2,
        nextAttemptAt: "2026-12-20T12:00:00.000Z",
      });
      clock.now = new Date("2026-12-20T12:00:00Z");
      expect(await s.service.syncTenant(s.bank.access, "schedule")).toMatchObject({
        revocationsRetried: 1,
        revocationsCompleted: 1,
      });
      view = (await s.service.overview(TENANT)).connections[0];
      expect(view?.revocation).toBeNull();
      expect(view?.statusReason).toContain("confirmed the revocation on attempt 3");
      // The credentials are gone: a later run has nothing to retry.
      clock.now = new Date("2026-12-25T12:00:00Z");
      expect((await s.service.syncTenant(s.bank.access, "schedule")).revocationsRetried).toBe(0);
      expect(calls).toHaveLength(3);
      expect(s.notices).toHaveLength(0);
    });

    it("gives up after the last attempt, forgets the credentials, and tells the admins once", async () => {
      const clock = { now: NOW };
      const s = setup(clock);
      const calls = failingRevoke(
        s,
        () => new BankFeedError("retryable", "provider_unreachable", "down"),
      );
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      await s.service.disconnect(TENANT, c.connectionId);
      for (let i = 0; i < 20; i += 1) {
        clock.now = new Date(clock.now.getTime() + 24 * 3_600_000);
        await s.service.syncTenant(s.bank.access, "schedule");
      }
      expect(calls).toHaveLength(8);
      const view = (await s.service.overview(TENANT)).connections[0];
      expect(view?.revocation).toEqual({
        status: "given_up",
        attempts: 8,
        maxAttempts: 8,
        nextAttemptAt: null,
        lastError: "provider_unreachable",
      });
      expect(view?.statusReason).toContain("revoke it with the bank");
      expect(s.notices.map((n) => n["correlationId"])).toEqual([
        `truelayer:revocation_failed:${c.connectionId}`,
      ]);
      // Nothing is kept: the sealed credentials open to all-null.
      expect(JSON.stringify(await s.service.overview(TENANT))).not.toContain('"token"');
    });

    it("ends the retry, saying so, when the provider reports the consent already gone", async () => {
      const clock = { now: NOW };
      const s = setup(clock);
      let first = true;
      failingRevoke(s, () => {
        if (first) {
          first = false;
          return new BankFeedError("retryable", "provider_http_503", "down");
        }
        return new BankFeedError("consent_ended", "provider_consent_gone", "gone");
      });
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      await s.service.disconnect(TENANT, c.connectionId);
      clock.now = new Date("2026-12-20T10:00:00Z");
      expect(await s.service.syncTenant(s.bank.access, "schedule")).toMatchObject({
        revocationsRetried: 1,
        revocationsCompleted: 1,
      });
      const view = (await s.service.overview(TENANT)).connections[0];
      expect(view?.revocation).toBeNull();
      expect(view?.statusReason).toContain("already ended");
      expect(view?.statusReason).not.toContain("confirmed the revocation");
      expect(s.notices).toHaveLength(0);
    });

    it("gives up at once on a refusal a retry would meet again", async () => {
      const s = setup();
      const calls = failingRevoke(
        s,
        () => new BankFeedError("rejected", "provider_http_400", "no"),
      );
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      const out = await s.service.disconnect(TENANT, c.connectionId);
      expect(out.connection.revocation).toMatchObject({ status: "given_up", attempts: 1 });
      expect(s.notices).toHaveLength(1);
      expect(calls).toHaveLength(1);
    });

    it("does not cancel a pending retry when disconnect is pressed again", async () => {
      const s = setup();
      failingRevoke(s, () => new BankFeedError("retryable", "provider_unreachable", "down"));
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      await s.service.disconnect(TENANT, c.connectionId);
      const again = await s.service.disconnect(TENANT, c.connectionId);
      expect(again.revocation).toEqual({ outcome: "nothing_held" });
      expect(again.connection.revocation?.status).toBe("pending");
    });

    it("stops retrying and forgets the credentials when a person asks", async () => {
      const clock = { now: NOW };
      const s = setup(clock);
      const calls = failingRevoke(
        s,
        () => new BankFeedError("retryable", "provider_unreachable", "down"),
      );
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      await s.service.disconnect(TENANT, c.connectionId);
      const stopped = await s.service.stopRevocation(TENANT, c.connectionId);
      expect(stopped.revocation).toMatchObject({ status: "abandoned", nextAttemptAt: null });
      expect(stopped.statusReason).toContain("was stopped");
      clock.now = new Date("2026-12-22T00:00:00Z");
      expect((await s.service.syncTenant(s.bank.access, "schedule")).revocationsRetried).toBe(0);
      expect(calls).toHaveLength(1);
      // Asking again changes nothing; an unknown connection is refused.
      expect((await s.service.stopRevocation(TENANT, c.connectionId)).revocation?.status).toBe(
        "abandoned",
      );
      await expect(s.service.stopRevocation(TENANT, "bfc_nope")).rejects.toMatchObject({
        code: "bank_feed_connection_unknown",
      });
    });

    it("does not reopen a retry a person stopped while an attempt was running", async () => {
      const clock = { now: NOW };
      const s = setup(clock);
      let stopDuringNext = false;
      let id = "";
      Object.assign(s.provider, {
        revoke: async () => {
          if (stopDuringNext) await s.service.stopRevocation(TENANT, id);
          throw new BankFeedError("retryable", "provider_unreachable", "down");
        },
      });
      await connectedLink(s);
      id = [...s.store.conns.values()][0]!.connectionId;
      await s.service.disconnect(TENANT, id);
      stopDuringNext = true;
      clock.now = new Date("2026-12-20T11:00:00Z");
      await s.service.syncTenant(s.bank.access, "schedule");
      expect(s.store.conns.get(id)?.revocationStatus).toBe("abandoned");
    });

    it("keeps the latest interim reading of the day and leaves a closing balance as first written", async () => {
      const s = setup();
      const linkId = await connectedLink(s);
      const page = (interim: string, closing: string) => () => ({
        transactions: [],
        balances: [
          {
            statementReference: "tl:closing:2026-12-19",
            closingDate: "2026-12-19",
            closingBalance: closing,
            currency: "GBP",
          },
          {
            balanceType: "interim_booked" as const,
            statementReference: "tl:interim_booked:2026-12-20",
            closingDate: "2026-12-20",
            closingBalance: interim,
            currency: "GBP",
          },
        ],
        state: null,
        more: false,
      });
      s.provider.next = page("12.50", "10.00");
      await s.service.syncNow(TENANT, linkId);
      s.provider.next = page("12.5", "10.00");
      const same = await s.service.syncNow(TENANT, linkId);
      expect(same.lastResult?.["balancesRefreshed"]).toBeUndefined();
      s.provider.next = page("15.25", "99.00");
      const later = await s.service.syncNow(TENANT, linkId);
      expect(later.lastResult).toMatchObject({ balancesRefreshed: 1 });
      expect(s.bank.balances.map((b) => [b["statement_reference"], b["closing_balance"]])).toEqual([
        ["tl:closing:2026-12-19", "10.00"],
        ["tl:interim_booked:2026-12-20", "15.25"],
      ]);
    });

    it("keeps a consent's reconfirmation date apart from its expiry", async () => {
      const clock = { now: NOW };
      const s = setup(clock);
      const linkId = await connectedLink(s);
      s.provider.next = () => ({
        transactions: [],
        balances: [],
        state: null,
        more: false,
        consentState: { expiresAt: null, reconfirmBy: "2026-12-21T00:00:00.000Z" },
      });
      await s.service.syncNow(TENANT, linkId);
      let view = (await s.service.overview(TENANT)).connections[0];
      expect(view).toMatchObject({
        consentExpiresAt: null,
        consentReconfirmBy: "2026-12-21T00:00:00.000Z",
        needsReconfirm: false,
        needsReconsent: false,
      });
      // Past the reconfirmation date the person is told, and the sync still runs.
      clock.now = new Date("2026-12-22T00:00:00Z");
      view = (await s.service.overview(TENANT)).connections[0];
      expect(view).toMatchObject({ needsReconfirm: true, needsReconsent: false });
      expect((await s.service.syncNow(TENANT, linkId)).lastResult?.["outcome"]).not.toBe(
        "consent_ended",
      );
    });
  });
});

describe("ADR-0641 follow-ups", () => {
  describe("a stored consent expiry the provider can be asked about", () => {
    async function pastExpiry(read: (() => Promise<unknown>) | undefined) {
      const s = setup();
      const linkId = await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      // A Yapily row written before ADR-0631: the reconfirm-by date was stored as the expiry.
      await s.store.updateConnection(TENANT, c.connectionId, {
        consentExpiresAt: "2026-12-01T00:00:00Z",
      });
      if (read !== undefined) Object.assign(s.provider, { readConsentState: read });
      let synced = false;
      s.provider.next = () => {
        synced = true;
        return { transactions: [], balances: [], state: null, more: false };
      };
      const out = await s.service.syncNow(TENANT, linkId);
      return { s, out, synced: () => synced, connectionId: c.connectionId };
    }

    it("restates both dates and syncs when the provider states the consent live", async () => {
      const { s, out, synced, connectionId } = await pastExpiry(async () => ({
        expiresAt: "2027-06-01T00:00:00.000Z",
        reconfirmBy: "2026-11-30T00:00:00.000Z",
      }));
      expect(synced()).toBe(true);
      expect(out.lastResult?.["outcome"]).not.toBe("consent_ended");
      expect(out.lastResult?.["consentRestated"]).toEqual({
        storedExpiry: "2026-12-01T00:00:00Z",
        expiresAt: "2027-06-01T00:00:00.000Z",
        reconfirmBy: "2026-11-30T00:00:00.000Z",
      });
      expect(s.store.conns.get(connectionId)).toMatchObject({
        consentExpiresAt: "2027-06-01T00:00:00.000Z",
        consentReconfirmBy: "2026-11-30T00:00:00.000Z",
        status: "active",
      });
    });

    it("ends the feed when the provider confirms the expiry passed or knows no consent", async () => {
      for (const read of [
        async () => ({ expiresAt: "2026-12-10T00:00:00.000Z", reconfirmBy: null }),
        async () => null,
        async () => {
          throw new BankFeedError("consent_ended", "provider_consent_gone", "gone");
        },
      ]) {
        const { out, synced } = await pastExpiry(read);
        expect(synced()).toBe(false);
        expect(out.lastResult?.["outcome"]).toBe("consent_ended");
      }
    });

    it("fails this sync without ending the consent when the read itself fails", async () => {
      const { s, out, synced, connectionId } = await pastExpiry(async () => {
        throw new BankFeedError("retryable", "provider_unreachable", "down");
      });
      expect(synced()).toBe(false);
      expect(out.lastResult?.["outcome"]).not.toBe("consent_ended");
      expect(s.store.conns.get(connectionId)?.status).toBe("active");
    });

    it("does not ask a provider whose consent cannot be read, and ends as before", async () => {
      const { out } = await pastExpiry(undefined);
      expect(out.lastResult).toMatchObject({
        outcome: "consent_ended",
        error: { code: "consent_expired" },
      });
    });
  });

  describe("interim readings read twice", () => {
    const reading = (ref: string, value: string, interim: boolean) => ({
      ...(interim ? { balanceType: "interim_booked" as const } : {}),
      statementReference: ref,
      closingDate: "2026-12-20",
      closingBalance: value,
      currency: "GBP",
    });

    it("keeps the first closing balance and the last interim reading of a reference", () => {
      const out = latestBalanceReadings([
        reading("c", "1.00", false),
        reading("i", "5.00", true),
        reading("c", "2.00", false),
        reading("i", "7.00", true),
        reading("j", "9.00", true),
      ]);
      expect(out.map((b) => [b.statementReference, b.closingBalance])).toEqual([
        ["c", "1.00"],
        ["i", "7.00"],
        ["j", "9.00"],
      ]);
    });

    it("stores the later of two interim readings in one page, whichever order", async () => {
      const s = setup();
      const linkId = await connectedLink(s);
      s.provider.next = () => ({
        transactions: [],
        balances: [
          reading("tl:interim_booked:2026-12-20", "12.00", true),
          reading("tl:interim_booked:2026-12-20", "14.50", true),
        ],
        state: null,
        more: false,
      });
      await s.service.syncNow(TENANT, linkId);
      expect(s.bank.balances.map((b) => b["closing_balance"])).toEqual(["14.50"]);
    });

    it("refreshes an interim reading a later page of the same sync reads again", async () => {
      const s = setup();
      const linkId = await connectedLink(s);
      s.provider.next = (state) =>
        state === null
          ? {
              transactions: [],
              balances: [reading("tl:interim_booked:2026-12-20", "12.00", true)],
              state: "p2",
              more: true,
            }
          : {
              transactions: [],
              balances: [reading("tl:interim_booked:2026-12-20", "13.00", true)],
              state: null,
              more: false,
            };
      await s.service.syncNow(TENANT, linkId);
      expect(s.bank.balances.map((b) => b["closing_balance"])).toEqual(["13.00"]);
    });
  });

  describe("revocation timers", () => {
    function recordingTimers() {
      const armed = new Map<string, string>();
      const port: RevocationTimerPort = {
        arm: (_t, id, at) => void armed.set(id, at),
        disarm: (id) => void armed.delete(id),
      };
      return { port, armed };
    }

    it("arms a timer when a disconnect leaves a retry pending, and drops it when stopped", async () => {
      const t = recordingTimers();
      const s = setup({ now: NOW }, { revocationTimers: t.port });
      Object.assign(s.provider, {
        revoke: async () => {
          throw new BankFeedError("retryable", "provider_unreachable", "down");
        },
      });
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      await s.service.disconnect(TENANT, c.connectionId);
      const pending = s.store.conns.get(c.connectionId)!;
      expect(t.armed.get(c.connectionId)).toBe(pending.revocationNextAt);
      await s.service.stopRevocation(TENANT, c.connectionId);
      expect(t.armed.has(c.connectionId)).toBe(false);
    });

    it("re-arms for the next attempt after a retry, and disarms once it succeeds", async () => {
      const clock = { now: NOW };
      const t = recordingTimers();
      const s = setup(clock, { revocationTimers: t.port });
      let fail = true;
      Object.assign(s.provider, {
        revoke: async () => {
          if (fail) throw new BankFeedError("retryable", "provider_unreachable", "down");
        },
      });
      await connectedLink(s);
      const c = [...s.store.conns.values()][0]!;
      await s.service.disconnect(TENANT, c.connectionId);
      const first = t.armed.get(c.connectionId)!;
      clock.now = new Date(Date.parse(first) + 1000);
      await s.service.retryRevocations(TENANT);
      const second = t.armed.get(c.connectionId)!;
      expect(Date.parse(second)).toBeGreaterThan(Date.parse(first));
      fail = false;
      clock.now = new Date(Date.parse(second) + 1000);
      expect(await s.service.retryRevocations(TENANT)).toMatchObject({ completed: 1 });
      expect(t.armed.has(c.connectionId)).toBe(false);
    });
  });
});

describe("ADR-0652: an expiry never stated under the two-date model is unconfirmed, and can be checked", () => {
  /** A connection whose provider reads its consent, holding a stored expiry it never stated. */
  async function legacy(read: () => Promise<unknown>, expiry = "2026-12-01T00:00:00Z") {
    const s = setup();
    Object.assign(s.provider, { readConsentState: read });
    await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    await s.store.updateConnection(TENANT, c.connectionId, { consentExpiresAt: expiry });
    return { s, connectionId: c.connectionId };
  }

  it("says the passed date is unconfirmed rather than that access has expired", async () => {
    const { s } = await legacy(async () => null);
    const view = (await s.service.overview(TENANT)).connections[0]!;
    expect(view).toMatchObject({ consentExpiryUnconfirmed: true, needsReconsent: false });
  });

  it("reads a row stored before ADR-0652 as stated when it holds a reconfirm-by date (ADR-0660)", async () => {
    // Between ADR-0631 and ADR-0652 every write of the reconfirm-by date was one read of the consent
    // resource, both dates together, with no instant recorded. The fact is read; no instant is written.
    let asked = 0;
    const { s, connectionId } = await legacy(async () => {
      asked += 1;
      return null;
    }, "2027-06-01T00:00:00Z");
    await s.store.updateConnection(TENANT, connectionId, {
      consentReconfirmBy: "2026-12-01T00:00:00Z",
    });
    expect(s.store.conns.get(connectionId)?.consentStatedAt).toBeNull();
    const view = (await s.service.overview(TENANT)).connections[0]!;
    expect(view).toMatchObject({
      consentExpiryUnconfirmed: false,
      needsReconsent: false,
      needsReconfirm: true,
    });
    expect(s.store.conns.get(connectionId)?.consentStatedAt).toBeNull();
    expect(asked).toBe(0);
  });

  it("still calls a row with no reconfirm-by date unconfirmed: it may predate ADR-0631", async () => {
    const { s } = await legacy(async () => null, "2027-06-01T00:00:00Z");
    const view = (await s.service.overview(TENANT)).connections[0]!;
    expect(view).toMatchObject({ consentExpiryUnconfirmed: true });
  });

  it("asks once at boot about a never-stated consent, so it reads correctly before any sync (ADR-0664)", async () => {
    let asked = 0;
    const { s, connectionId } = await legacy(async () => {
      asked += 1;
      return { expiresAt: "2027-06-01T00:00:00.000Z", reconfirmBy: null };
    }, "2027-06-01T00:00:00Z");
    const c = s.store.conns.get(connectionId)!;
    expect(s.service.consentDatesUnconfirmed(c)).toBe(true);
    const got = await s.service.restateUnconfirmedConsents(
      [{ tenantId: TENANT, connectionId }],
      10,
    );
    expect(got).toEqual({ restated: 1, ended: 0, failed: 0, failureCodes: [], deferred: 0 });
    expect(asked).toBe(1);
    const view = (await s.service.overview(TENANT)).connections[0]!;
    // A non-UK consent has no reconfirm-by date: nothing is derived, and the row now reads stated.
    expect(view).toMatchObject({ consentExpiryUnconfirmed: false, consentReconfirmBy: null });
    expect(s.store.conns.get(connectionId)?.consentStatedAt).toBe(NOW.toISOString());
    expect(s.service.consentDatesUnconfirmed(s.store.conns.get(connectionId)!)).toBe(false);
  });

  it("counts a boot restatement that ends, fails or is past the limit, and changes nothing on failure", async () => {
    const ended = await legacy(async () => null, "2027-06-01T00:00:00Z");
    expect(
      await ended.s.service.restateUnconfirmedConsents(
        [{ tenantId: TENANT, connectionId: ended.connectionId }],
        10,
      ),
    ).toEqual({ restated: 0, ended: 1, failed: 0, failureCodes: [], deferred: 0 });
    const down = await legacy(async () => {
      throw new BankFeedError("retryable", "provider_unreachable", "down");
    }, "2027-06-01T00:00:00Z");
    const item = { tenantId: TENANT, connectionId: down.connectionId };
    expect(await down.s.service.restateUnconfirmedConsents([item, item, item], 2)).toEqual({
      restated: 0,
      ended: 0,
      failed: 2,
      failureCodes: ["bank_feed_provider_unavailable"],
      deferred: 1,
    });
    expect(down.s.store.conns.get(down.connectionId)).toMatchObject({
      status: "active",
      consentStatedAt: null,
    });
  });

  it("consentDatesStated answers from the stamp or the reconfirm-by date, and nothing else", () => {
    expect(consentDatesStated({ consentStatedAt: null, consentReconfirmBy: null })).toBe(false);
    expect(
      consentDatesStated({ consentStatedAt: null, consentReconfirmBy: "2026-12-01T00:00:00.000Z" }),
    ).toBe(true);
    expect(
      consentDatesStated({ consentStatedAt: "2026-12-29T00:00:00.000Z", consentReconfirmBy: null }),
    ).toBe(true);
  });

  it("is answered from the stored date for a provider that keeps one date", async () => {
    const s = setup();
    await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    await s.store.updateConnection(TENANT, c.connectionId, {
      consentExpiresAt: "2026-12-01T00:00:00Z",
    });
    const view = (await s.service.overview(TENANT)).connections[0]!;
    expect(view).toMatchObject({ consentExpiryUnconfirmed: false, needsReconsent: true });
  });

  it("a check stores both dates the provider states and clears the flag", async () => {
    const { s, connectionId } = await legacy(async () => ({
      expiresAt: "2027-06-01T00:00:00.000Z",
      reconfirmBy: "2026-12-01T00:00:00.000Z",
    }));
    const view = await s.service.refreshConsent(TENANT, connectionId);
    expect(view).toMatchObject({
      status: "active",
      consentExpiresAt: "2027-06-01T00:00:00.000Z",
      consentReconfirmBy: "2026-12-01T00:00:00.000Z",
      consentExpiryUnconfirmed: false,
      needsReconsent: false,
      needsReconfirm: true,
    });
    expect(s.store.conns.get(connectionId)?.consentStatedAt).toBe(NOW.toISOString());
  });

  it("a check that finds the consent ended, gone or expired ends the feed as a sync would", async () => {
    for (const read of [
      async () => null,
      async () => ({ expiresAt: "2026-12-10T00:00:00.000Z", reconfirmBy: null }),
      async () => {
        throw new BankFeedError("consent_ended", "provider_consent_gone", "gone");
      },
    ]) {
      const { s, connectionId } = await legacy(read);
      const view = await s.service.refreshConsent(TENANT, connectionId);
      expect(view).toMatchObject({ status: "consent_ended", needsReconsent: true });
      expect(s.notices).toHaveLength(1);
    }
  });

  it("a check whose read fails is refused and changes nothing", async () => {
    const { s, connectionId } = await legacy(async () => {
      throw new BankFeedError("retryable", "provider_unreachable", "down");
    });
    await expect(s.service.refreshConsent(TENANT, connectionId)).rejects.toMatchObject({
      status: 503,
      code: "bank_feed_provider_unavailable",
    });
    expect(s.store.conns.get(connectionId)).toMatchObject({
      status: "active",
      consentStatedAt: null,
    });
  });

  it("refuses a check on a provider that cannot state its dates", async () => {
    const s = setup();
    await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    await expect(s.service.refreshConsent(TENANT, c.connectionId)).rejects.toMatchObject({
      status: 409,
      code: "bank_feed_consent_not_readable",
    });
  });

  it("a sync that reads the consent stamps it even when the dates did not change", async () => {
    const s = setup();
    const linkId = await connectedLink(s);
    const c = [...s.store.conns.values()][0]!;
    await s.store.updateConnection(TENANT, c.connectionId, {
      consentExpiresAt: "2027-06-01T00:00:00.000Z",
    });
    s.provider.next = () => ({
      transactions: [],
      balances: [],
      state: null,
      more: false,
      consentState: { expiresAt: "2027-06-01T00:00:00.000Z", reconfirmBy: null },
    });
    await s.service.syncNow(TENANT, linkId);
    expect(s.store.conns.get(c.connectionId)?.consentStatedAt).toBe(NOW.toISOString());
  });

  it("connecting stamps the dates only when the provider stated them", async () => {
    const s = setup();
    await connectedLink(s);
    expect([...s.store.conns.values()][0]?.consentStatedAt).toBeNull();
    const t = setup();
    const original = t.provider.complete.bind(t.provider);
    t.provider.complete = async (p, r) => ({ ...(await original(p, r)), consentReconfirmBy: null });
    await connectedLink(t);
    expect([...t.store.conns.values()][0]?.consentStatedAt).toBe(NOW.toISOString());
  });
});
