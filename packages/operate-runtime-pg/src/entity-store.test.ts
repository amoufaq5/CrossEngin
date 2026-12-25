import type { PgConnection } from "@crossengin/kernel-pg";
import {
  ListSurfaceUnserveable,
  type EntityRecord,
  type ListValueType,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { PostgresEntityStore } from "./entity-store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";

interface BackingRow {
  tenant_id: string;
  entity: string;
  record_id: string;
  document: EntityRecord;
  seq: number;
}

/**
 * A fake `PgConnection` backed by an in-memory array that interprets the exact
 * SQL the store emits. It also enforces the RLS contract: a data query only
 * sees rows for the tenant set via `set_config` (the transaction context), so a
 * test that forgets to scope leaks nothing.
 */
function fakePg(): { conn: PgConnection; calls: string[] } {
  const backing: BackingRow[] = [];
  const calls: string[] = [];
  let seq = 0;
  let tenantCtx: string | null = null;

  const run = async (sql: string, params?: readonly unknown[]) => {
    calls.push(sql);
    const p = params ?? [];
    if (sql.includes("set_config")) {
      tenantCtx = String(p[0]);
      return { rows: [], rowCount: 0 };
    }
    const visible = backing.filter((r) => tenantCtx !== null && r.tenant_id === tenantCtx);
    if (sql.includes("count(*)")) {
      const n = visible.filter((r) => r.tenant_id === p[0] && r.entity === p[1]).length;
      return { rows: [{ n: String(n) }], rowCount: 1 };
    }
    if (sql.includes("SELECT document")) {
      let matched = visible.filter((r) => r.tenant_id === p[0] && r.entity === p[1]);
      if (p[2] !== undefined) matched = matched.filter((r) => r.record_id === p[2]);
      matched.sort((a, b) => a.seq - b.seq || a.record_id.localeCompare(b.record_id));
      return { rows: matched.map((r) => ({ document: r.document })), rowCount: matched.length };
    }
    if (sql.includes("INSERT INTO")) {
      backing.push({
        tenant_id: String(p[0]),
        entity: String(p[1]),
        record_id: String(p[2]),
        document: JSON.parse(String(p[3])) as EntityRecord,
        seq: seq++,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE")) {
      const row = backing.find(
        (r) => r.tenant_id === p[0] && r.entity === p[1] && r.record_id === p[2],
      );
      if (row !== undefined) row.document = JSON.parse(String(p[3])) as EntityRecord;
      return { rows: [], rowCount: row === undefined ? 0 : 1 };
    }
    if (sql.includes("DELETE")) {
      const idx = backing.findIndex(
        (r) => r.tenant_id === p[0] && r.entity === p[1] && r.record_id === p[2],
      );
      if (idx >= 0) {
        backing.splice(idx, 1);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  const conn: PgConnection = {
    query: run as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      const before = tenantCtx;
      try {
        return await fn(conn);
      } finally {
        tenantCtx = before; // is_local => true: context resets at tx end
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, calls };
}

const PRODUCT: EntityRecord = { id: "prod-1", sku: "SKU-1", name: "Milk", unit_price: 2 };

describe("PostgresEntityStore — CRUD round-trips", () => {
  it("create then get returns the stored document", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    const created = await store.create(TENANT, "Product", PRODUCT);
    expect(created).toMatchObject({ id: "prod-1", sku: "SKU-1" });
    expect(await store.get(TENANT, "Product", "prod-1")).toEqual(PRODUCT);
  });

  it("mints an id when the record has none", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    const created = await store.create(TENANT, "Product", { sku: "S2" });
    expect(typeof created["id"]).toBe("string");
    expect(created["id"]).toMatch(/^rec_/);
    expect(await store.get(TENANT, "Product", created["id"] as string)).toMatchObject({
      sku: "S2",
    });
  });

  it("get returns null for a missing record", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    expect(await store.get(TENANT, "Product", "nope")).toBeNull();
  });

  it("list returns all records for the (tenant, entity), ordered", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", { id: "a", sku: "A" });
    await store.create(TENANT, "Product", { id: "b", sku: "B" });
    const rows = await store.list(TENANT, "Product");
    expect(rows.map((r) => r["id"])).toEqual(["a", "b"]);
  });

  it("update merges the patch and pins the id", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", PRODUCT);
    const updated = await store.update(TENANT, "Product", "prod-1", { name: "Bread", id: "evil" });
    expect(updated).toMatchObject({ id: "prod-1", name: "Bread", sku: "SKU-1" });
    expect(await store.get(TENANT, "Product", "prod-1")).toMatchObject({ name: "Bread" });
  });

  it("update returns null for a missing record", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    expect(await store.update(TENANT, "Product", "nope", { name: "x" })).toBeNull();
  });

  it("updateIf writes while the precondition holds on the row it locked, and only then", async () => {
    const { conn, calls } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", { ...PRODUCT, state: "draft" });
    const sent = await store.updateIf(
      TENANT,
      "Product",
      "prod-1",
      { state: "sent" },
      { state: "draft" },
    );
    expect(sent).toMatchObject({
      kind: "updated",
      record: { id: "prod-1", state: "sent", sku: "SKU-1" },
    });
    // The comparison is made against the row this statement holds, not one read earlier.
    expect(calls.some((sql) => sql.includes("SELECT document") && sql.includes("FOR UPDATE"))).toBe(
      true,
    );
    const updatesBefore = calls.filter((sql) => sql.startsWith("UPDATE")).length;
    expect(
      await store.updateIf(TENANT, "Product", "prod-1", { state: "void" }, { state: "draft" }),
    ).toEqual({
      kind: "precondition_failed",
    });
    // A refused precondition issues no UPDATE at all.
    expect(calls.filter((sql) => sql.startsWith("UPDATE")).length).toBe(updatesBefore);
    expect((await store.get(TENANT, "Product", "prod-1"))?.["state"]).toBe("sent");
    expect(await store.updateIf(TENANT, "Product", "nope", { state: "x" }, {})).toEqual({
      kind: "not_found",
    });
  });

  it("updateIf inside a transaction shares it and stays tenant-bound", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", { ...PRODUCT, state: "draft" });
    const out = await store.withTransaction(TENANT, (tx) =>
      tx.updateIf(TENANT, "Product", "prod-1", { state: "sent" }, { state: "draft" }),
    );
    expect(out.kind).toBe("updated");
    await expect(
      store.withTransaction(TENANT, (tx) => tx.updateIf(OTHER_TENANT, "Product", "prod-1", {}, {})),
    ).rejects.toThrow(/cross-tenant/);
  });

  it("removeIf deletes only while the precondition holds on the row it locked", async () => {
    const { conn, calls } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", { ...PRODUCT, state: "draft" });
    const deletesBefore = calls.filter((sql) => sql.startsWith("DELETE")).length;
    expect(await store.removeIf(TENANT, "Product", "prod-1", { state: "sent" })).toEqual({
      kind: "precondition_failed",
    });
    expect(calls.filter((sql) => sql.startsWith("DELETE")).length).toBe(deletesBefore);
    expect(calls.some((sql) => sql.includes("SELECT document") && sql.includes("FOR UPDATE"))).toBe(
      true,
    );
    expect(await store.removeIf(TENANT, "Product", "prod-1", { state: "draft" })).toEqual({
      kind: "removed",
    });
    expect(await store.get(TENANT, "Product", "prod-1")).toBeNull();
    expect(await store.removeIf(TENANT, "Product", "prod-1", {})).toEqual({ kind: "not_found" });
  });

  it("getLocked reads with FOR SHARE or FOR NO KEY UPDATE, and get with neither", async () => {
    const { conn, calls } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", PRODUCT);
    calls.length = 0;
    await store.get(TENANT, "Product", "prod-1");
    expect(calls.some((sql) => /FOR (SHARE|NO KEY UPDATE|UPDATE)/.test(sql))).toBe(false);
    const shared = await store.withTransaction(TENANT, (tx) =>
      tx.getLocked(TENANT, "Product", "prod-1", "share"),
    );
    expect(shared).toMatchObject({ id: "prod-1" });
    expect(
      calls.some((sql) => sql.includes("SELECT document") && sql.trimEnd().endsWith("FOR SHARE")),
    ).toBe(true);
    await store.withTransaction(TENANT, (tx) =>
      tx.getLocked(TENANT, "Product", "prod-1", "exclusive"),
    );
    expect(
      calls.some(
        (sql) => sql.includes("SELECT document") && sql.trimEnd().endsWith("FOR NO KEY UPDATE"),
      ),
    ).toBe(true);
    await expect(
      store.withTransaction(TENANT, (tx) =>
        tx.getLocked(OTHER_TENANT, "Product", "prod-1", "share"),
      ),
    ).rejects.toThrow(/cross-tenant/);
  });

  it("remove deletes and reports whether a row was removed", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", PRODUCT);
    expect(await store.remove(TENANT, "Product", "prod-1")).toBe(true);
    expect(await store.remove(TENANT, "Product", "prod-1")).toBe(false);
    expect(await store.get(TENANT, "Product", "prod-1")).toBeNull();
  });

  it("count reports the number of records for a (tenant, entity)", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", { id: "a" });
    await store.create(TENANT, "Product", { id: "b" });
    expect(await store.count(TENANT, "Product")).toBe(2);
  });
});

describe("PostgresEntityStore — tenant isolation (RLS context)", () => {
  it("a record created in one tenant is invisible to another", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", PRODUCT);
    expect(await store.get(OTHER_TENANT, "Product", "prod-1")).toBeNull();
    expect(await store.list(OTHER_TENANT, "Product")).toEqual([]);
  });

  it("sets the tenant RLS context before every data query", async () => {
    const { conn, calls } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.get(TENANT, "Product", "prod-1");
    expect(calls[0]).toContain("set_config");
    expect(calls[1]).toContain("SELECT document");
  });
});

describe("PostgresEntityStore — configuration", () => {
  it("targets meta.operate_entity_records by default", async () => {
    const { conn, calls } = fakePg();
    const store = new PostgresEntityStore(conn);
    await store.list(TENANT, "Product");
    expect(calls.some((c) => c.includes("meta.operate_entity_records"))).toBe(true);
  });

  it("honors a custom schema", async () => {
    const { conn, calls } = fakePg();
    const store = new PostgresEntityStore(conn, { schema: "tenant_app" });
    await store.list(TENANT, "Product");
    expect(calls.some((c) => c.includes("tenant_app.operate_entity_records"))).toBe(true);
  });

  it("rejects an invalid schema name", () => {
    const { conn } = fakePg();
    expect(() => new PostgresEntityStore(conn, { schema: "meta; DROP" })).toThrow(/invalid schema/);
  });

  it("rejects a malformed tenant id (RLS guard)", async () => {
    const { conn } = fakePg();
    const store = new PostgresEntityStore(conn);
    await expect(store.get("not-a-uuid!!", "Product", "x")).rejects.toThrow(/invalid tenantId/);
  });
});

/** A mock that captures the last data SQL + params and returns canned document rows. */
function capturePg(rows: EntityRecord[]): {
  conn: PgConnection;
  last: { sql: string; params: readonly unknown[] };
  /** Every statement, for a case asserting that something was NOT issued. */
  calls: Array<{ sql: string; params: readonly unknown[] }>;
} {
  const last = { sql: "", params: [] as readonly unknown[] };
  const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  const query = (async (sql: string, params?: readonly unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    if (sql.includes("set_config")) return { rows: [], rowCount: 0 };
    last.sql = sql;
    last.params = params ?? [];
    return { rows: rows.map((document) => ({ document })), rowCount: rows.length };
  }) as PgConnection["query"];
  const conn: PgConnection = {
    query,
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, last, calls };
}

interface LinkRow {
  tenant_id: string;
  left_entity: string;
  right_entity: string;
  left_id: string;
  right_id: string;
}

/**
 * A fake `PgConnection` for the `operate_entity_links` join table. Interprets
 * the store's link / unlink / listLinks SQL against an in-memory array, honoring
 * the unique 5-tuple (idempotent link) and the tenant RLS context.
 */
function fakeLinksPg(): { conn: PgConnection; calls: string[] } {
  const backing: LinkRow[] = [];
  const calls: string[] = [];
  let tenantCtx: string | null = null;

  const same = (r: LinkRow, p: readonly unknown[]): boolean =>
    r.tenant_id === p[0] &&
    r.left_entity === p[1] &&
    r.right_entity === p[2] &&
    r.left_id === p[3] &&
    r.right_id === p[4];

  const run = async (sql: string, params?: readonly unknown[]) => {
    calls.push(sql);
    const p = params ?? [];
    if (sql.includes("set_config")) {
      tenantCtx = String(p[0]);
      return { rows: [], rowCount: 0 };
    }
    const visible = backing.filter((r) => tenantCtx !== null && r.tenant_id === tenantCtx);
    if (sql.includes("INSERT INTO") && sql.includes("operate_entity_links")) {
      if (!backing.some((r) => same(r, p))) {
        backing.push({
          tenant_id: String(p[0]),
          left_entity: String(p[1]),
          right_entity: String(p[2]),
          left_id: String(p[3]),
          right_id: String(p[4]),
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("DELETE") && sql.includes("operate_entity_links")) {
      const idx = backing.findIndex((r) => same(r, p));
      if (idx >= 0) {
        backing.splice(idx, 1);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("SELECT 1") && sql.includes("operate_entity_links")) {
      const found = visible.some((r) => same(r, p));
      return { rows: found ? [{ "?column?": 1 }] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes("count(*)") && sql.includes("operate_entity_links")) {
      let matched = visible.filter((r) => r.left_entity === p[1] && r.right_entity === p[2]);
      let idxc = 3;
      if (sql.includes("left_id = $")) {
        const want = p[idxc++];
        matched = matched.filter((r) => r.left_id === want);
      }
      if (sql.includes("right_id = $")) {
        const want = p[idxc++];
        matched = matched.filter((r) => r.right_id === want);
      }
      return { rows: [{ n: String(matched.length) }], rowCount: 1 };
    }
    if (sql.includes("SELECT left_id")) {
      let matched = visible.filter((r) => r.left_entity === p[1] && r.right_entity === p[2]);
      let idx = 3;
      if (sql.includes("left_id = $")) {
        const want = p[idx++];
        matched = matched.filter((r) => r.left_id === want);
      }
      if (sql.includes("right_id = $")) {
        const want = p[idx++];
        matched = matched.filter((r) => r.right_id === want);
      }
      matched.sort(
        (a, b) => a.left_id.localeCompare(b.left_id) || a.right_id.localeCompare(b.right_id),
      );
      return {
        rows: matched.map((r) => ({ left_id: r.left_id, right_id: r.right_id })),
        rowCount: matched.length,
      };
    }
    return { rows: [], rowCount: 0 };
  };

  const conn: PgConnection = {
    query: run as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      const before = tenantCtx;
      try {
        return await fn(conn);
      } finally {
        tenantCtx = before;
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, calls };
}

describe("PostgresEntityStore — associations (join table)", () => {
  it("link then listLinks returns the pair; link is idempotent", async () => {
    const { conn } = fakeLinksPg();
    const store = new PostgresEntityStore(conn);
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    const links = await store.listLinks(TENANT, "Product", "Tag", {});
    expect(links).toEqual([{ leftId: "p1", rightId: "t1" }]);
  });

  it("listLinks narrows by leftId and by rightId", async () => {
    const { conn } = fakeLinksPg();
    const store = new PostgresEntityStore(conn);
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    await store.link(TENANT, "Product", "Tag", "p1", "t2");
    await store.link(TENANT, "Product", "Tag", "p2", "t1");
    expect(await store.listLinks(TENANT, "Product", "Tag", { leftId: "p1" })).toEqual([
      { leftId: "p1", rightId: "t1" },
      { leftId: "p1", rightId: "t2" },
    ]);
    expect(await store.listLinks(TENANT, "Product", "Tag", { rightId: "t1" })).toEqual([
      { leftId: "p1", rightId: "t1" },
      { leftId: "p2", rightId: "t1" },
    ]);
  });

  it("unlink removes the pair and reports whether one existed", async () => {
    const { conn } = fakeLinksPg();
    const store = new PostgresEntityStore(conn);
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    expect(await store.unlink(TENANT, "Product", "Tag", "p1", "t1")).toBe(true);
    expect(await store.unlink(TENANT, "Product", "Tag", "p1", "t1")).toBe(false);
    expect(await store.listLinks(TENANT, "Product", "Tag", {})).toEqual([]);
  });

  it("links are tenant-isolated (RLS context)", async () => {
    const { conn } = fakeLinksPg();
    const store = new PostgresEntityStore(conn);
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    expect(await store.listLinks(OTHER_TENANT, "Product", "Tag", {})).toEqual([]);
  });

  it("targets the operate_entity_links table under a custom schema", async () => {
    const { conn, calls } = fakeLinksPg();
    const store = new PostgresEntityStore(conn, { schema: "tenant_app" });
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    expect(calls.some((c) => c.includes("tenant_app.operate_entity_links"))).toBe(true);
  });

  it("isLinked is true when linked and false otherwise", async () => {
    const { conn } = fakeLinksPg();
    const store = new PostgresEntityStore(conn);
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    expect(await store.isLinked(TENANT, "Product", "Tag", "p1", "t1")).toBe(true);
    expect(await store.isLinked(TENANT, "Product", "Tag", "p1", "t2")).toBe(false);
  });

  it("countLinks totals, narrows by leftId, narrows by rightId, and is tenant-isolated", async () => {
    const { conn } = fakeLinksPg();
    const store = new PostgresEntityStore(conn);
    await store.link(TENANT, "Product", "Tag", "p1", "t1");
    await store.link(TENANT, "Product", "Tag", "p1", "t2");
    await store.link(TENANT, "Product", "Tag", "p2", "t1");
    expect(await store.countLinks(TENANT, "Product", "Tag", {})).toBe(3);
    expect(await store.countLinks(TENANT, "Product", "Tag", { leftId: "p1" })).toBe(2);
    expect(await store.countLinks(TENANT, "Product", "Tag", { rightId: "t1" })).toBe(2);
    expect(await store.countLinks(OTHER_TENANT, "Product", "Tag", {})).toBe(0);
  });
});

describe("PostgresEntityStore.listPage — pushdown", () => {
  it("pushes ORDER BY + keyset LIMIT(+1) and sets nextCursor when more rows exist", async () => {
    // limit 2 → query asks for 3; 3 returned ⇒ hasMore
    const { conn, last } = capturePg([{ id: "a" }, { id: "b" }, { id: "c" }]);
    const store = new PostgresEntityStore(conn);
    const page = await store.listPage(TENANT, "Product", {
      limit: 2,
      cursor: null,
      sort: [{ field: "name", direction: "desc" }],
      filters: [],
    });
    expect(last.sql).toContain("ORDER BY document ->> 'name' DESC NULLS LAST, record_id ASC");
    expect(last.sql).toContain("LIMIT $3");
    expect(last.sql).not.toContain("OFFSET");
    expect(last.params).toEqual([TENANT, "Product", 3]);
    expect(page.records.map((r) => r["id"])).toEqual(["a", "b"]);
    expect(page.nextCursor).not.toBeNull();
  });

  it("returns nextCursor=null when the page is not full", async () => {
    const { conn } = capturePg([{ id: "a" }]);
    const store = new PostgresEntityStore(conn);
    const page = await store.listPage(TENANT, "Product", {
      limit: 5,
      cursor: null,
      sort: [],
      filters: [],
    });
    expect(page.records).toHaveLength(1);
    expect(page.nextCursor).toBeNull();
  });

  it("pushes equality filters as document ->> 'field' = $n with bound params", async () => {
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [],
      filters: [{ field: "status", value: "active" }],
    });
    expect(last.sql).toContain("document ->> 'status' = $3");
    expect(last.params).toEqual([TENANT, "Product", "active", 11]);
  });

  it("refuses a filter/sort field that isn't a safe identifier, and interpolates nothing", async () => {
    // The interpolation guard is unchanged and still the thing that matters — neither word reaches
    // any SQL. What changed is that the surface is no longer *dropped*: the old assertion was
    // `last.params` equalling the base parameters, i.e. a statement issued with the filter gone,
    // which answers with every row of the entity.
    const { conn, calls } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    const err = await store
      .listPage(TENANT, "Product", {
        limit: 10,
        cursor: null,
        sort: [{ field: "name; DROP", direction: "asc" }],
        filters: [{ field: "x'; DELETE", value: "v" }],
      })
      .then(
        () => null,
        (e: unknown) => e as ListSurfaceUnserveable,
      );
    expect(err).toBeInstanceOf(ListSurfaceUnserveable);
    // The filter alone; the unsafe sort name degrades, and the interpolation guard is what keeps
    // it out of the SQL either way.
    expect(err!.surfaces.map((x) => x.reason)).toEqual(["unsafe_field_name"]);
    for (const c of calls) {
      expect(c.sql).not.toContain("DROP");
      expect(c.sql).not.toContain("DELETE");
    }
  });

  it("serves a filter on a field the entity does not declare, which is a real JSON path", async () => {
    // The document store's arm, and deliberately NOT a refusal: `document ->> 'nope'` is a valid
    // path over a real document that yields NULL, so the predicate is honest and matches nothing.
    // That is the opposite of what the column store answers for the same request — it has no
    // column at all — and the disagreement is why the kernel now refuses a manifest that declares
    // a surface over a field no entity has.
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [],
      filters: [{ field: "nope", value: "v" }],
    });
    expect(last.sql).toContain("document ->> 'nope'");
    expect(last.params).toEqual([TENANT, "Product", "v", 11]);
  });
});

describe("PostgresEntityStore.listPage — declared numeric fields", () => {
  /** What `withListValueTypes` attaches from a manifest declaring `price` a `decimal`. */
  const numeric = new Map<string, ListValueType>([["price", "numeric"]]);

  it("orders a declared numeric field through a guarded cast, NULLS LAST", async () => {
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [{ field: "price", direction: "asc" }],
      filters: [],
      valueTypes: numeric,
    });
    expect(last.sql).toContain("ORDER BY (CASE WHEN length(document ->> 'price')");
    expect(last.sql).toContain(
      "THEN (document ->> 'price')::numeric ELSE NULL END) ASC NULLS LAST",
    );
    // the cast is guarded, not bare: one row holding 'n/a' must not fail every page of the entity
    expect(last.sql).not.toContain("ORDER BY (document ->> 'price')::numeric");
  });

  it("keeps the text ORDER BY for a field the manifest does not declare numeric", async () => {
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [{ field: "name", direction: "asc" }],
      filters: [],
      valueTypes: numeric,
    });
    expect(last.sql).toContain("ORDER BY document ->> 'name' ASC NULLS LAST, record_id ASC");
    expect(last.sql).not.toContain("CASE WHEN");
  });

  it("falls back to a text comparison with no declared types at all", async () => {
    // A store used without a manifest — an admin query, a test — behaves exactly as before.
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [{ field: "price", direction: "asc" }],
      filters: [],
    });
    expect(last.sql).toContain("ORDER BY document ->> 'price' ASC NULLS LAST, record_id ASC");
  });

  it("binds a numeric filter with a numeric cast", async () => {
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [],
      filters: [{ field: "price", op: "gte", value: "0.5" }],
      valueTypes: numeric,
    });
    expect(last.sql).toContain("$3::numeric");
    expect(last.params).toEqual([TENANT, "Product", "0.5", 11]);
  });

  it("answers a non-numeric comparand with a constant instead of a value that would raise", async () => {
    const { conn, last } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [],
      filters: [{ field: "price", op: "eq", value: "n/a" }],
      valueTypes: numeric,
    });
    expect(last.sql).toContain("AND FALSE");
    expect(last.params).toEqual([TENANT, "Product", 11]);
  });

  it("keeps the guarded expression away from the field name interpolation guard", async () => {
    // The numeric path builds three copies of `document ->> 'field'`, so the identifier check has
    // to hold for all of them — and the name now REFUSES rather than being dropped, so the three
    // copies are never built at all. The guard is still what this pins: no statement contains it.
    const { conn, calls } = capturePg([]);
    const store = new PostgresEntityStore(conn);
    // A sort-only unsafe name degrades rather than refusing, so the statement IS issued — and the
    // guard is what this pins: none of it reaches any SQL.
    await store.listPage(TENANT, "Product", {
      limit: 10,
      cursor: null,
      sort: [{ field: "price'; DROP TABLE x; --", direction: "asc" }],
      filters: [],
      valueTypes: new Map<string, ListValueType>([["price'; DROP TABLE x; --", "numeric"]]),
    });
    for (const c of calls) expect(c.sql).not.toContain("DROP");
    expect(calls.some((c) => c.sql.includes("ORDER BY record_id ASC"))).toBe(true);
  });
});

/**
 * A fake `PgConnection` backing BOTH the links table and the records table,
 * seeded directly. Interprets the `pruneDanglingLinks` reads/deletes: the links
 * SELECT (`SELECT left_id, right_id`), the surviving-id SELECT (`SELECT
 * record_id`), and the link DELETE (5 params). Honors the tenant RLS context.
 */
function fakePrunePg(seed: {
  links: ReadonlyArray<LinkRow>;
  records: ReadonlyArray<{ tenant_id: string; entity: string; record_id: string }>;
}): { conn: PgConnection; remainingLinks: () => ReadonlyArray<LinkRow> } {
  const links: LinkRow[] = seed.links.map((l) => ({ ...l }));
  const records = seed.records.map((r) => ({ ...r }));
  let tenantCtx: string | null = null;

  const run = async (sql: string, params?: readonly unknown[]) => {
    const p = params ?? [];
    if (sql.includes("set_config")) {
      tenantCtx = String(p[0]);
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("SELECT left_id") && sql.includes("operate_entity_links")) {
      const matched = links.filter(
        (r) =>
          tenantCtx !== null &&
          r.tenant_id === tenantCtx &&
          r.left_entity === p[1] &&
          r.right_entity === p[2],
      );
      return {
        rows: matched.map((r) => ({ left_id: r.left_id, right_id: r.right_id })),
        rowCount: matched.length,
      };
    }
    if (sql.includes("SELECT record_id")) {
      const matched = records.filter(
        (r) => tenantCtx !== null && r.tenant_id === tenantCtx && r.entity === p[1],
      );
      return { rows: matched.map((r) => ({ record_id: r.record_id })), rowCount: matched.length };
    }
    if (sql.includes("DELETE") && sql.includes("operate_entity_links")) {
      const idx = links.findIndex(
        (r) =>
          r.tenant_id === p[0] &&
          r.left_entity === p[1] &&
          r.right_entity === p[2] &&
          r.left_id === p[3] &&
          r.right_id === p[4],
      );
      if (idx >= 0) {
        links.splice(idx, 1);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  const conn: PgConnection = {
    query: run as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      const before = tenantCtx;
      try {
        return await fn(conn);
      } finally {
        tenantCtx = before;
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, remainingLinks: () => links };
}

function link(leftId: string, rightId: string): LinkRow {
  return {
    tenant_id: TENANT,
    left_entity: "Product",
    right_entity: "Tag",
    left_id: leftId,
    right_id: rightId,
  };
}
function rec(
  entity: string,
  record_id: string,
): { tenant_id: string; entity: string; record_id: string } {
  return { tenant_id: TENANT, entity, record_id };
}

describe("PostgresEntityStore.pruneDanglingLinks", () => {
  it("drops links whose left or right endpoint no longer exists, keeps the rest", async () => {
    const { conn, remainingLinks } = fakePrunePg({
      links: [link("p1", "t1"), link("p1", "t2"), link("pX", "t1"), link("p1", "tX")],
      records: [rec("Product", "p1"), rec("Tag", "t1"), rec("Tag", "t2")],
    });
    const store = new PostgresEntityStore(conn);
    const result = await store.pruneDanglingLinks(TENANT, "Product", "Tag");
    // pX (missing Product) and tX (missing Tag) dangle; p1/t1 and p1/t2 survive.
    expect(result).toEqual({ pruned: 2, kept: 2 });
    expect(
      remainingLinks()
        .map((l) => `${l.left_id}/${l.right_id}`)
        .sort(),
    ).toEqual(["p1/t1", "p1/t2"]);
  });

  it("dry-run reports the would-be prune count without deleting", async () => {
    const { conn, remainingLinks } = fakePrunePg({
      links: [link("p1", "t1"), link("pX", "t1"), link("p1", "tX")],
      records: [rec("Product", "p1"), rec("Tag", "t1")],
    });
    const store = new PostgresEntityStore(conn);
    const result = await store.pruneDanglingLinks(TENANT, "Product", "Tag", { dryRun: true });
    expect(result).toEqual({ pruned: 2, kept: 1 });
    // Nothing was actually deleted.
    expect(remainingLinks()).toHaveLength(3);
  });

  it("is a no-op when every link's endpoints exist", async () => {
    const { conn, remainingLinks } = fakePrunePg({
      links: [link("p1", "t1"), link("p2", "t2")],
      records: [rec("Product", "p1"), rec("Product", "p2"), rec("Tag", "t1"), rec("Tag", "t2")],
    });
    const store = new PostgresEntityStore(conn);
    expect(await store.pruneDanglingLinks(TENANT, "Product", "Tag")).toEqual({
      pruned: 0,
      kept: 2,
    });
    expect(remainingLinks()).toHaveLength(2);
  });

  it("prunes only within the caller's tenant (RLS context)", async () => {
    const { conn, remainingLinks } = fakePrunePg({
      links: [link("p1", "t1")],
      records: [rec("Product", "p1"), rec("Tag", "t1")],
    });
    const store = new PostgresEntityStore(conn);
    // Under a different tenant, the RLS context sees no links/records → nothing to prune, nothing dropped.
    const result = await store.pruneDanglingLinks(OTHER_TENANT, "Product", "Tag");
    expect(result).toEqual({ pruned: 0, kept: 0 });
    expect(remainingLinks()).toHaveLength(1);
  });
});

describe("PostgresEntityStore.listPage — declared datetime fields", () => {
  const typed = new Map<string, ListValueType>([["occurred", "timestamptz"]]);

  it("compares a datetime through the guarded instant cast, not byte-wise", async () => {
    const cap = capturePg([]);
    await new PostgresEntityStore(cap.conn).listPage(TENANT, "Evt", {
      limit: 5,
      cursor: null,
      sort: [{ field: "occurred", direction: "asc" }],
      filters: [],
      valueTypes: typed,
    });
    const sql = cap.last.sql;
    // The spellings a document can hold are not all the canonical one: a legacy
    // `2026-01-31T19:00:00+09:00` is the same instant as `2026-01-31T10:00:00.000Z` and sorts nine
    // hours away from it as text. Measured live over eight rows, this store placed such a row five
    // positions from where `ColumnMappedEntityStore` placed it.
    expect(sql).toContain("::timestamptz");
    expect(sql).toContain("make_date(");
    expect(sql).toContain("ASC NULLS LAST");
  });

  it("binds a filter value as an instant and folds an uncomparable one to a constant", async () => {
    const cap = capturePg([]);
    const store = new PostgresEntityStore(cap.conn);
    await store.listPage(TENANT, "Evt", {
      limit: 5,
      cursor: null,
      sort: [],
      filters: [{ field: "occurred", op: "gt", value: "2026-01-31T00:00:00.000Z" }],
      valueTypes: typed,
    });
    expect(cap.last.sql).toContain("> $3::timestamptz");
    await store.listPage(TENANT, "Evt", {
      limit: 5,
      cursor: null,
      sort: [],
      filters: [{ field: "occurred", op: "gt", value: "soon" }],
      valueTypes: typed,
    });
    // `'soon'::timestamptz` raises, and no instant compares to a word, so `gt` matches nothing.
    // Binding it would answer 500 for a query that should answer an empty page.
    expect(cap.last.sql).toContain("FALSE");
    expect(cap.last.params).not.toContain("soon");
  });

  it("leaves a date and a time field comparing as text", async () => {
    const cap = capturePg([]);
    await new PostgresEntityStore(cap.conn).listPage(TENANT, "Evt", {
      limit: 5,
      cursor: null,
      sort: [{ field: "day", direction: "asc" }],
      filters: [],
      valueTypes: new Map<string, ListValueType>([["day", "text"]]),
    });
    // `YYYY-MM-DD` is fixed-width and zero-padded, so byte order *is* chronological, and `date_in`
    // is STABLE — a cast would be unindexable and `DateStyle`-dependent (`'01/02/2026'::date` is
    // January 2nd under MDY and February 1st under DMY, measured) for no ordering gain.
    expect(cap.last.sql).not.toContain("::date");
    expect(cap.last.sql).toContain("ORDER BY document ->> 'day' ASC NULLS LAST");
  });
});

describe("PostgresEntityStore.withReadSnapshot (ADR-0620)", () => {
  it("opens the read-only snapshot, and its list page and aggregate run on that one transaction", async () => {
    const { conn, calls } = fakePg();
    const opened: unknown[] = [];
    const inner = conn.transaction.bind(conn);
    conn.transaction = (async <T>(
      fn: (tx: PgConnection) => Promise<T>,
      options?: unknown,
    ): Promise<T> => {
      opened.push(options ?? "read_write");
      return inner(fn);
    }) as PgConnection["transaction"];
    const store = new PostgresEntityStore(conn);
    await store.create(TENANT, "Product", PRODUCT);
    calls.length = 0;
    opened.length = 0;
    await store.withReadSnapshot(TENANT, async (tx) => {
      await tx.listPage(TENANT, "Product", { limit: 5, cursor: null, sort: [], filters: [] });
      await tx.aggregateRecords(TENANT, "Product", {
        filters: [],
        groups: [],
        measures: [],
        currencyField: null,
        groupCeiling: 1,
      });
      expect(() =>
        tx.listPage(OTHER_TENANT, "Product", { limit: 5, cursor: null, sort: [], filters: [] }),
      ).toThrow("cross-tenant");
    });
    // One transaction, opened as the snapshot; the tenant context first, then both reads.
    expect(opened).toEqual([{ mode: "snapshot_read_only" }]);
    expect(calls[0]).toContain("set_config");
    expect(calls.some((s) => s.includes("WITH src AS MATERIALIZED"))).toBe(true);
  });
});
