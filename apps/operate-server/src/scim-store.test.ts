import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  digestsEqual,
  mintScimToken,
  parseScimToken,
  PostgresScimStore,
  ScimUniquenessConflict,
  scimTokenDigest,
} from "./scim-store.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "11111111-1111-4111-8111-111111111111";

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly inTx: boolean;
}

/** A recording connection whose `transaction` runs its callback (ADR-0389), answering by statement shape. */
function fakeConn(answer: (sql: string, params: readonly unknown[]) => PgQueryResult<Record<string, unknown>> | Error = () => ({ rows: [], rowCount: 0 })) {
  const calls: Call[] = [];
  let depth = 0;
  const conn: PgConnection = {
    query: (async (sql: string, params: readonly unknown[] = []) => {
      assertBindArity(sql, params);
      calls.push({ sql, params, inTx: depth > 0 });
      if (/^\s*SELECT set_config/i.test(sql)) return { rows: [], rowCount: 1 };
      const out = answer(sql, params);
      if (out instanceof Error) throw out;
      return out;
    }) as PgConnection["query"],
    transaction: (async <T,>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => {
      depth += 1;
      try {
        return await fn(conn);
      } finally {
        depth -= 1;
      }
    }) as PgConnection["transaction"],
    close: async () => undefined,
  } as PgConnection;
  return { conn, calls };
}

const userStore = (conn: PgConnection) => ({
  provisionWithin: async (tx: PgConnection) => {
    await tx.query("INSERT INTO meta.users (email) VALUES ($1)", ["x"]);
    return { user: { id: USER } as never, membership: null };
  },
  grantMembershipWithin: async (tx: PgConnection) => {
    await tx.query("INSERT INTO meta.user_tenant_membership (user_id) VALUES ($1)", [USER]);
    return {} as never;
  },
  transitionMembershipStatusWithin: async (tx: PgConnection, _t: string, _u: string, to: string) => {
    await tx.query("UPDATE meta.user_tenant_membership SET status = $1", [to]);
    return { status: to } as never;
  },
  membershipFor: async () => {
    void conn;
    return null;
  },
});

const desired = {
  userName: "ada@example.com",
  email: "ada@example.com",
  displayName: "Ada",
  givenName: "Ada",
  familyName: null,
  externalId: "e1",
  active: true,
};

describe("the token", () => {
  it("names its tenant and is stored only as a digest", () => {
    const minted = mintScimToken(TENANT);
    expect(minted.token.startsWith(`ces_${TENANT}_`)).toBe(true);
    expect(parseScimToken(minted.token)).toEqual({ tenantId: TENANT });
    expect(minted.sha256).toBe(scimTokenDigest(minted.token));
    expect(digestsEqual(minted.sha256, scimTokenDigest(minted.token))).toBe(true);
    expect(digestsEqual(minted.sha256, scimTokenDigest(`${minted.token}x`))).toBe(false);
    expect(parseScimToken("ces_not-a-token")).toBe(null);
    expect(parseScimToken(`cea_${TENANT}_${"a".repeat(43)}`)).toBe(null);
  });
});

describe("PostgresScimStore", () => {
  it("reads the connection under the tenant's own context", async () => {
    const { conn, calls } = fakeConn();
    const store = new PostgresScimStore(conn, userStore(conn));
    expect(await store.connection(TENANT)).toBe(null);
    expect(calls[0]?.sql).toMatch(/set_config/);
    expect(calls[1]?.sql).toMatch(/FROM meta\.scim_connections WHERE tenant_id = \$1::uuid/);
    expect(calls[1]?.inTx).toBe(true);
  });

  it("creates a person, their membership and the link in one transaction", async () => {
    const { conn, calls } = fakeConn();
    const store = new PostgresScimStore(conn, userStore(conn));
    const out = await store.apply(TENANT, { kind: "create_user", desired, role: "employee" });
    expect(out).toEqual({ userId: USER, activated: true });
    const writes = calls.filter((c) => !/set_config/.test(c.sql));
    expect(writes.map((c) => c.inTx)).toEqual([true, true]);
    expect(writes[1]?.sql).toMatch(/INSERT INTO meta\.scim_users/);
    expect(writes[1]?.params).toEqual([TENANT, USER, "ada@example.com", "e1", "Ada", null]);
  });

  it("deprovisions by revoking the membership and removing the link, deleting no person", async () => {
    const { conn, calls } = fakeConn();
    const store = new PostgresScimStore(conn, userStore(conn));
    await store.apply(TENANT, { kind: "deprovision", userId: USER });
    const sqls = calls.map((c) => c.sql).join("\n");
    expect(sqls).toMatch(/UPDATE meta\.user_tenant_membership SET status/);
    expect(sqls).toMatch(/DELETE FROM meta\.scim_users WHERE tenant_id = \$1::uuid AND user_id = \$2::uuid/);
    expect(sqls).not.toMatch(/DELETE FROM meta\.users/);
  });

  it("writes the person's address and name only when told to", async () => {
    const { conn, calls } = fakeConn();
    const store = new PostgresScimStore(conn, userStore(conn));
    await store.apply(TENANT, { kind: "adopt", userId: USER, desired, grantRole: null, writeUserFields: false });
    expect(calls.some((c) => /UPDATE meta\.users/.test(c.sql))).toBe(false);
    await store.apply(TENANT, { kind: "adopt", userId: USER, desired, grantRole: null, writeUserFields: true });
    expect(calls.some((c) => /UPDATE meta\.users SET email = \$2, display_name = \$3/.test(c.sql))).toBe(true);
  });

  it("turns a unique violation into a uniqueness conflict naming the field", async () => {
    const violation = (constraint: string) =>
      Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505", constraint });
    const link = fakeConn((sql) => (/scim_users/.test(sql) ? violation("scim_users_tenant_user_name_key") : { rows: [], rowCount: 0 }));
    await expect(
      new PostgresScimStore(link.conn, userStore(link.conn)).apply(TENANT, { kind: "adopt", userId: USER, desired, grantRole: null, writeUserFields: false }),
    ).rejects.toMatchObject({ field: "userName" });
    const email = fakeConn((sql) => (/UPDATE meta\.users/.test(sql) ? violation("users_email_key") : { rows: [], rowCount: 0 }));
    await expect(
      new PostgresScimStore(email.conn, userStore(email.conn)).apply(TENANT, { kind: "adopt", userId: USER, desired, grantRole: null, writeUserFields: true }),
    ).rejects.toBeInstanceOf(ScimUniquenessConflict);
  });

  it("lists the visible members with a count and a page, both scoped to the tenant", async () => {
    const { conn, calls } = fakeConn((sql) =>
      /count\(\*\)/.test(sql) ? { rows: [{ n: 0 }], rowCount: 1 } : { rows: [], rowCount: 0 },
    );
    const store = new PostgresScimStore(conn, userStore(conn));
    const out = await store.listMembers(TENANT, { attribute: "userName", value: "a@b.co" }, 0, 10);
    expect(out).toEqual({ total: 0, members: [] });
    const page = calls.find((c) => /LIMIT/.test(c.sql));
    expect(page?.sql).toMatch(/m\.tenant_id = \$1::uuid AND \(s\.user_id IS NOT NULL OR m\.status <> 'revoked'\)/);
    expect(page?.params).toEqual([TENANT, "a@b.co", 10, 0]);
  });
});
