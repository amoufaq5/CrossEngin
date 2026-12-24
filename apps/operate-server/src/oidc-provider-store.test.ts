import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { PostgresOidcProviderStore } from "./oidc-provider-store.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const USER_A = "0190f000-0000-7000-8000-0000000000a1";
const USER_B = "0190f000-0000-7000-8000-0000000000b2";

interface Recorded {
  readonly sql: string;
  readonly params: readonly unknown[];
  /** The tenant context in force when the statement ran, or null for none. */
  readonly tenant: string | null;
}

/**
 * Models the two tables' isolation policy rather than recording blindly: a statement issued with no
 * tenant context sees no row and may write none, which is what the confined serving role gets, so a
 * store that forgot `withTenantContext` fails here instead of passing against a recorder.
 */
function fakeConn(): {
  conn: PgConnection;
  log: Recorded[];
  rows: Map<string, Record<string, unknown>>;
  links: { tenant: string; issuer: string; subject: string; user: string }[];
} {
  const log: Recorded[] = [];
  const rows = new Map<string, Record<string, unknown>>();
  const links: { tenant: string; issuer: string; subject: string; user: string }[] = [];
  let context: string | null = null;
  const query = async <T>(text: string, params: readonly unknown[] = []) => {
    assertBindArity(text, params);
    if (text.includes("set_config")) {
      context = String(params[0]);
      return { rows: [] as T[], rowCount: 1 };
    }
    log.push({ sql: text, params, tenant: context });
    const visible = context === params[0];
    if (/^INSERT INTO meta\.tenant_oidc_providers/.test(text)) {
      if (!visible) throw new Error("42501 new row violates row-level security policy");
      const row = {
        tenant_id: params[0],
        issuer: params[1],
        client_id: params[2],
        client_secret_sealed: params[3],
        allowed_email_domains: params[4],
        scopes: params[5],
        enabled: params[6],
        updated_at: new Date("2026-12-12T12:00:00Z"),
        updated_by: params[7],
      };
      rows.set(String(params[0]), row);
      return { rows: [row] as unknown as T[], rowCount: 1 };
    }
    if (/^SELECT tenant_id, issuer/.test(text)) {
      const row = visible ? rows.get(String(params[0])) : undefined;
      return {
        rows: (row === undefined ? [] : [row]) as unknown as T[],
        rowCount: row === undefined ? 0 : 1,
      };
    }
    if (/^DELETE FROM meta\.tenant_oidc_providers/.test(text)) {
      const had = visible && rows.delete(String(params[0]));
      return { rows: [] as T[], rowCount: had ? 1 : 0 };
    }
    if (/^INSERT INTO meta\.tenant_oidc_subjects/.test(text)) {
      if (!visible) throw new Error("42501");
      const [tenant, issuer, subject, user] = params.map(String) as [
        string,
        string,
        string,
        string,
      ];
      const conflict = links.some(
        (l) =>
          l.tenant === tenant && l.issuer === issuer && (l.subject === subject || l.user === user),
      );
      if (!conflict) links.push({ tenant, issuer, subject, user });
      return { rows: [] as T[], rowCount: conflict ? 0 : 1 };
    }
    if (/^SELECT user_id FROM meta\.tenant_oidc_subjects/.test(text)) {
      const hit = visible
        ? links.find(
            (l) => l.tenant === params[0] && l.issuer === params[1] && l.subject === params[2],
          )
        : undefined;
      return {
        rows: (hit === undefined ? [] : [{ user_id: hit.user }]) as unknown as T[],
        rowCount: hit === undefined ? 0 : 1,
      };
    }
    throw new Error(`unexpected statement: ${text}`);
  };
  const conn: PgConnection = {
    query,
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      try {
        return await fn(conn);
      } finally {
        context = null;
      }
    },
    withAdvisoryLock: async () => {
      throw new Error("not used");
    },
    close: async () => undefined,
  };
  return { conn, log, rows, links };
}

const write = {
  tenantId: TENANT,
  issuer: "https://idp.example.test",
  clientId: "client",
  clientSecretSealed: "a".repeat(48),
  allowedEmailDomains: ["example.test"],
  scopes: ["openid", "email"],
  enabled: true,
  updatedBy: USER_A,
};

describe("PostgresOidcProviderStore", () => {
  it("writes and reads under the row's own tenant context, never unscoped", async () => {
    const { conn, log } = fakeConn();
    const store = new PostgresOidcProviderStore(conn);
    const stored = await store.put(write);
    expect(stored).toMatchObject({
      tenantId: TENANT,
      clientSecretSealed: "a".repeat(48),
      enabled: true,
    });
    expect(await store.get(TENANT)).toMatchObject({
      issuer: "https://idp.example.test",
      scopes: ["openid", "email"],
    });
    expect(await store.remove(TENANT)).toBe(true);
    expect(await store.get(TENANT)).toBeNull();
    expect(log.every((r) => r.tenant === TENANT)).toBe(true);
  });

  it("links a subject once and refuses a second subject for the same user", async () => {
    const { conn } = fakeConn();
    const store = new PostgresOidcProviderStore(conn);
    const iss = "https://idp.example.test";
    expect(await store.linkedUser(TENANT, iss, "sub-1")).toBeNull();
    expect(await store.linkSubject(TENANT, iss, "sub-1", USER_A)).toEqual({
      kind: "linked",
      userId: USER_A,
    });
    expect(await store.linkedUser(TENANT, iss, "sub-1")).toBe(USER_A);
    // A second subject whose verified address names the same user: the account does not move.
    expect(await store.linkSubject(TENANT, iss, "sub-2", USER_A)).toEqual({
      kind: "user_linked_elsewhere",
    });
    // The same subject signing in concurrently with itself reads back as linked.
    expect(await store.linkSubject(TENANT, iss, "sub-1", USER_A)).toEqual({
      kind: "linked",
      userId: USER_A,
    });
    expect(await store.linkSubject(TENANT, iss, "sub-3", USER_B)).toEqual({
      kind: "linked",
      userId: USER_B,
    });
  });

  it("refuses a row of the wrong shape rather than coercing it", async () => {
    const { conn, rows } = fakeConn();
    const store = new PostgresOidcProviderStore(conn);
    await store.put(write);
    rows.set(TENANT, { ...(rows.get(TENANT) as Record<string, unknown>), scopes: "openid email" });
    await expect(store.get(TENANT)).rejects.toThrow(/text array/);
  });

  it("refuses an invalid schema identifier", () => {
    expect(() => new PostgresOidcProviderStore(fakeConn().conn, { schema: "meta; drop" })).toThrow(
      /invalid schema/,
    );
  });
});
