import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { applyGroupChange, ScimGroupNameTaken } from "./scim-groups.js";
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

describe("PostgresScimStore groups (ADR-0580)", () => {
  const GROUP = "33333333-3333-4333-8333-333333333333";
  const at = new Date("2026-01-01T00:00:00.000Z");

  it("runs a group change in one transaction, locked, granting the mapped role and recording it owned", async () => {
    const { conn, calls } = fakeConn((sql) => {
      if (/FOR UPDATE$/.test(sql) && /scim_connections/.test(sql)) return { rows: [{ id: "c1" }], rowCount: 1 };
      if (/FROM meta\.scim_group_roles/.test(sql)) {
        return {
          rows: [
            { id: "m1", match_kind: "display_name", match_value: "Finance", role: "controller", created_by: "a", updated_by: "a", created_at: at, updated_at: at },
          ],
          rowCount: 1,
        };
      }
      if (/u\.id = ANY/.test(sql)) return { rows: [{ id: USER, email: "ada@example.com", user_name: "ada@example.com" }], rowCount: 1 };
      if (/SELECT m\.user_id, m\.primary_role/.test(sql)) {
        return { rows: [{ user_id: USER, primary_role: "employee", secondary_roles: [], group_roles: [] }], rowCount: 1 };
      }
      if (/INSERT INTO meta\.scim_groups/.test(sql)) {
        return { rows: [{ id: GROUP, display_name: "Finance", external_id: null, created_at: at, updated_at: at }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const store = new PostgresScimStore(conn, userStore(conn));
    const audited: unknown[] = [];
    const out = await store.inGroupTransaction(TENANT, (tx) =>
      applyGroupChange(
        tx,
        { kind: "create", id: GROUP, desired: { displayName: "Finance", externalId: null, members: [{ id: USER, type: null }] } },
        { grantable: new Set(["controller"]), audit: async (plan) => void audited.push(plan) },
      ),
    );
    expect(out.ok).toBe(true);
    expect(audited).toHaveLength(1);
    const work = calls.filter((c) => !/set_config/.test(c.sql));
    expect(work.every((c) => c.inTx)).toBe(true);
    expect(work[0]?.sql).toMatch(/FROM meta\.scim_connections WHERE tenant_id = \$1::uuid FOR UPDATE/);
    expect(work.find((c) => /INSERT INTO meta\.scim_groups/.test(c.sql))?.params).toEqual([GROUP, TENANT, "Finance", null]);
    expect(work.find((c) => /INSERT INTO meta\.scim_group_members/.test(c.sql))?.params).toEqual([TENANT, GROUP, [USER]]);
    expect(work.find((c) => /UPDATE meta\.user_tenant_membership SET secondary_roles/.test(c.sql))?.params).toEqual([
      TENANT,
      USER,
      ["controller"],
    ]);
    expect(work.find((c) => /UPDATE meta\.scim_users SET group_roles/.test(c.sql))?.params).toEqual([TENANT, USER, ["controller"]]);
    // Nothing was taken away, so no session ends.
    expect(work.some((c) => /session_epoch/.test(c.sql))).toBe(false);
  });

  it("turns a display name another group took into ScimGroupNameTaken", async () => {
    const { conn } = fakeConn((sql) =>
      /INSERT INTO meta\.scim_groups/.test(sql)
        ? Object.assign(new Error("duplicate"), { code: "23505", constraint: "scim_groups_tenant_display_name_key" })
        : /FOR UPDATE$/.test(sql)
          ? { rows: [{ id: "c1" }], rowCount: 1 }
          : { rows: [], rowCount: 0 },
    );
    const store = new PostgresScimStore(conn, userStore(conn));
    await expect(
      store.inGroupTransaction(TENANT, (tx) =>
        applyGroupChange(tx, { kind: "create", id: GROUP, desired: { displayName: "Dup", externalId: null, members: [] } }, {
          grantable: new Set(),
          audit: async () => undefined,
        }),
      ),
    ).rejects.toBeInstanceOf(ScimGroupNameTaken);
  });

  it("takes a deprovisioned person out of every group under the lock, dropping only group-given roles", async () => {
    const { conn, calls } = fakeConn((sql) =>
      /SELECT m\.user_id, m\.primary_role/.test(sql)
        ? { rows: [{ user_id: USER, primary_role: "employee", secondary_roles: ["hand", "controller"], group_roles: ["controller"] }], rowCount: 1 }
        : { rows: [], rowCount: 0 },
    );
    const store = new PostgresScimStore(conn, userStore(conn));
    await store.apply(TENANT, { kind: "deprovision", userId: USER });
    const sqls = calls.map((c) => c.sql);
    expect(sqls.some((q) => /scim_connections WHERE tenant_id = \$1::uuid FOR UPDATE/.test(q))).toBe(true);
    expect(calls.find((c) => /SET secondary_roles/.test(c.sql))?.params).toEqual([TENANT, USER, ["hand"]]);
    expect(sqls.some((q) => /DELETE FROM meta\.scim_group_members WHERE tenant_id = \$1::uuid AND user_id = \$2::uuid/.test(q))).toBe(true);
  });

  it("links a group inside another, reading both ends from this company's groups (ADR-0592)", async () => {
    const INNER = "44444444-4444-4444-8444-444444444444";
    const { conn, calls } = fakeConn((sql) => {
      if (/FOR UPDATE$/.test(sql) && /scim_connections/.test(sql)) return { rows: [{ id: "c1" }], rowCount: 1 };
      if (/SELECT id FROM meta\.scim_groups WHERE tenant_id = \$1::uuid AND id = ANY/.test(sql)) return { rows: [{ id: INNER }], rowCount: 1 };
      if (/INSERT INTO meta\.scim_groups /.test(sql)) {
        return { rows: [{ id: GROUP, display_name: "Outer", external_id: null, created_at: at, updated_at: at }], rowCount: 1 };
      }
      if (/INSERT INTO meta\.scim_group_children/.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const store = new PostgresScimStore(conn, userStore(conn));
    const out = await store.inGroupTransaction(TENANT, (tx) =>
      applyGroupChange(
        tx,
        { kind: "create", id: GROUP, desired: { displayName: "Outer", externalId: null, members: [{ id: INNER, type: null }] } },
        { grantable: new Set(), audit: async () => undefined },
      ),
    );
    expect(out.ok && out.members).toEqual({ users: [], groups: [INNER] });
    expect(calls.some((c) => /SELECT parent_group_id, child_group_id FROM meta\.scim_group_children WHERE tenant_id = \$1::uuid/.test(c.sql))).toBe(
      true,
    );
    const link = calls.find((c) => /INSERT INTO meta\.scim_group_children/.test(c.sql));
    expect(link?.sql).toMatch(/FROM meta\.scim_groups p JOIN meta\.scim_groups c ON c\.tenant_id = p\.tenant_id/);
    expect(link?.sql).toMatch(/p\.tenant_id = \$1::uuid AND p\.id = \$2::uuid AND c\.id = ANY\(\$3::uuid\[\]\)/);
    expect(link?.params).toEqual([TENANT, GROUP, [INNER]]);
    expect(link?.inTx).toBe(true);
  });

  it("refuses to write a link the confined insert could not make, rolling the change back", async () => {
    const INNER = "44444444-4444-4444-8444-444444444444";
    const { conn } = fakeConn((sql) => {
      if (/FOR UPDATE$/.test(sql) && /scim_connections/.test(sql)) return { rows: [{ id: "c1" }], rowCount: 1 };
      if (/SELECT id FROM meta\.scim_groups WHERE tenant_id = \$1::uuid AND id = ANY/.test(sql)) return { rows: [{ id: INNER }], rowCount: 1 };
      if (/INSERT INTO meta\.scim_groups /.test(sql)) {
        return { rows: [{ id: GROUP, display_name: "Outer", external_id: null, created_at: at, updated_at: at }], rowCount: 1 };
      }
      // The join found no company group to link: another company's id, which the check above missed.
      return { rows: [], rowCount: 0 };
    });
    const store = new PostgresScimStore(conn, userStore(conn));
    await expect(
      store.inGroupTransaction(TENANT, (tx) =>
        applyGroupChange(
          tx,
          { kind: "create", id: GROUP, desired: { displayName: "Outer", externalId: null, members: [{ id: INNER, type: "Group" }] } },
          { grantable: new Set(), audit: async () => undefined },
        ),
      ),
    ).rejects.toThrow(/not this company's/);
  });

  it("deletes a group's links at both ends with its members", async () => {
    const { conn, calls } = fakeConn((sql) => {
      if (/FOR UPDATE$/.test(sql) && /scim_connections/.test(sql)) return { rows: [{ id: "c1" }], rowCount: 1 };
      if (/FROM meta\.scim_groups WHERE tenant_id = \$1::uuid AND id = \$2::uuid/.test(sql)) {
        return { rows: [{ id: GROUP, display_name: "Gone", external_id: null, created_at: at, updated_at: at }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const store = new PostgresScimStore(conn, userStore(conn));
    await store.inGroupTransaction(TENANT, (tx) =>
      applyGroupChange(tx, { kind: "delete", groupId: GROUP }, { grantable: new Set(), audit: async () => undefined }),
    );
    const del = calls.find((c) => /DELETE FROM meta\.scim_group_children/.test(c.sql));
    expect(del?.sql).toMatch(/tenant_id = \$1::uuid AND \(parent_group_id = \$2::uuid OR child_group_id = \$2::uuid\)/);
    expect(del?.params).toEqual([TENANT, GROUP]);
  });

  it("lists groups with members in one more statement, scoped to the tenant", async () => {
    const { conn, calls } = fakeConn((sql) =>
      /count\(\*\)/.test(sql)
        ? { rows: [{ n: 1 }], rowCount: 1 }
        : /FROM meta\.scim_groups g/.test(sql)
          ? { rows: [{ id: GROUP, display_name: "Finance", external_id: "e", created_at: at, updated_at: at }], rowCount: 1 }
          : /FROM meta\.scim_group_members WHERE tenant_id = \$1::uuid AND group_id = ANY/.test(sql)
            ? { rows: [{ group_id: GROUP, user_id: USER }], rowCount: 1 }
            : { rows: [], rowCount: 0 },
    );
    const store = new PostgresScimStore(conn, userStore(conn));
    const out = await store.listGroups(TENANT, { attribute: "displayName", value: "Finance" }, 0, 10, true);
    expect(out.total).toBe(1);
    expect(out.groups[0]?.members).toEqual({ users: [USER], groups: [] });
    expect(out.groups[0]?.group.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(calls.find((c) => /LIMIT/.test(c.sql))?.params).toEqual([TENANT, "Finance", 10, 0]);
  });
});
