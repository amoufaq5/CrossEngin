import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  anonymisedUserEmail,
  eraseFormerMembersWithin,
  lockTenantRowWithin,
  memberUserIdsWithin,
  retireTenantWithin,
} from "./identity-erasure.js";

const A = "0193a0f1-0000-7000-8000-00000000000a";
const B = "0193a0f1-0000-7000-8000-00000000000b";

/**
 * A recorder whose fallback **throws**: an identity statement this module did not issue before would
 * otherwise answer `{rows: []}` and every assertion about what it found would pass vacuously.
 */
function fake(
  answer: (sql: string, params: readonly unknown[]) => { rows: Record<string, unknown>[] } | Error,
) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const conn = {
    query: async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      if (
        sql.startsWith("SAVEPOINT") ||
        sql.startsWith("RELEASE") ||
        sql.startsWith("ROLLBACK TO")
      ) {
        return { rows: [], rowCount: 0 };
      }
      const out = answer(sql, params ?? []);
      if (out instanceof Error) throw out;
      return { rows: out.rows, rowCount: out.rows.length };
    },
  } as unknown as PgConnection;
  return { conn, calls };
}

describe("lockTenantRowWithin / retireTenantWithin", () => {
  it("issues no statement for an id that is not a uuid", async () => {
    const h = fake(() => new Error("unexpected"));
    expect(await lockTenantRowWithin(h.conn, "not-a-uuid")).toBe(false);
    expect(await retireTenantWithin(h.conn, "not-a-uuid")).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("locks FOR UPDATE and reports whether the row exists", async () => {
    const h = fake((sql) => (sql.includes("FOR UPDATE") ? { rows: [{ id: A }] } : new Error(sql)));
    expect(await lockTenantRowWithin(h.conn, A)).toBe(true);
    expect(h.calls[0]?.sql).toBe("SELECT id FROM meta.tenants WHERE id = $1::uuid FOR UPDATE");
  });

  it("refuses an unsafe schema identifier rather than interpolating it", async () => {
    const h = fake(() => ({ rows: [] }));
    await expect(lockTenantRowWithin(h.conn, A, { schema: "meta; DROP" })).rejects.toThrow(
      /invalid schema/,
    );
  });
});

describe("eraseFormerMembersWithin", () => {
  it("does nothing, and issues nothing, for a company with no members", async () => {
    const h = fake(() => new Error("unexpected"));
    const out = await eraseFormerMembersWithin(h.conn, [], { actors: [] });
    expect(out.examined).toBe(0);
    expect(h.calls).toEqual([]);
  });

  it("drops ids that are not uuids before any statement names them", async () => {
    const h = fake((sql) => {
      if (sql.includes("FOR UPDATE")) return { rows: [] };
      if (sql.includes("user_tenant_membership")) return { rows: [] };
      if (sql.includes("user_phone_verifications")) return { rows: [{ n: 0 }] };
      if (sql.includes("DELETE FROM meta.users")) return { rows: [{ n: 1 }] };
      return new Error(sql);
    });
    const out = await eraseFormerMembersWithin(h.conn, [A, "garbage", A.toUpperCase()], {
      actors: [],
    });
    expect(out.examined).toBe(1);
    expect(out.deleted).toBe(1);
    expect(h.calls[0]?.params).toEqual([[A]]);
  });

  it("rethrows anything but a 23503, so the pipeline rolls the whole deletion back", async () => {
    const h = fake((sql) => {
      if (sql.includes("FOR UPDATE")) return { rows: [] };
      if (sql.includes("user_tenant_membership")) return { rows: [] };
      if (sql.includes("user_phone_verifications")) return { rows: [{ n: 0 }] };
      if (sql.includes("DELETE FROM meta.users"))
        return Object.assign(new Error("boom"), { code: "42501" });
      return new Error(sql);
    });
    await expect(eraseFormerMembersWithin(h.conn, [A, B], { actors: [] })).rejects.toThrow("boom");
    expect(h.calls.some((c) => c.sql.startsWith("UPDATE"))).toBe(false);
  });

  it("reads the members of one company only", async () => {
    const h = fake((sql) =>
      sql.includes("tenant_id = $1") ? { rows: [{ user_id: B }, { user_id: A }] } : new Error(sql),
    );
    expect(await memberUserIdsWithin(h.conn, A)).toEqual([A, B]);
  });
});

describe("anonymisedUserEmail", () => {
  it("names the row's own id under a reserved domain nothing can be sent to", () => {
    expect(anonymisedUserEmail(A.toUpperCase())).toBe(`erased+${A}@erased.invalid`);
  });
});
