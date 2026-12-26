import type { PgConnection } from "@crossengin/kernel-pg";
import { manifestHash, type Manifest } from "@crossengin/kernel/manifest";
import {
  isAssociationCounter,
  isAssociationReader,
  isAssociationWriter,
  isTransactional,
  type ConditionalRemove,
  type ConditionalUpdate,
  type EntityRecord,
  type EntityStore,
  type ListPage,
  type ListQuery,
} from "@crossengin/operate-runtime";
import type { Entity } from "@crossengin/types/meta-schema";
import { describe, expect, it } from "vitest";

import {
  COLUMN_ENCRYPTION_KEY_SETTING,
  ColumnEncryptionUnavailable,
  ColumnMappedEntityStore,
  encryptedEntityNames,
} from "./column-store.js";
import { SEARCH_FUNCTION_PRESENT_ROW, SEARCH_FUNCTION_PROBE_MATCH } from "./search-function.js";
import { tenantSchemaName } from "./tenant-schema.js";
import type { TenantSchemaApplication } from "./tenant-schema-apply.js";
import {
  PlaintextFallbackRefused,
  TenantColumnStoreRegistry,
  TenantColumnStoreRouter,
  TenantSchemaStranded,
  type RefusedServing,
} from "./tenant-store-registry.js";

const TENANT = "3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8";
const OTHER = "11111111-2222-4333-8444-555555555555";

const WIDGET: Entity = {
  name: "Widget",
  fields: [{ name: "sku", type: { kind: "text" }, required: true }],
};

const V1 = { entities: [WIDGET] } as unknown as Manifest;
const V2 = {
  entities: [{ ...WIDGET, fields: [...WIDGET.fields, { name: "note", type: { kind: "text" } }] }],
} as unknown as Manifest;

interface Captured {
  readonly conn: PgConnection;
  readonly sqls: string[];
  /** Every statement with its bound parameters, so a bound key is observable. */
  readonly calls: { sql: string; params: readonly unknown[] }[];
  /** Rows the introspection query answers with, settable per test. */
  setLive: (rows: readonly Record<string, unknown>[]) => void;
}

function capturePg(): Captured {
  const sqls: string[] = [];
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  let live: readonly Record<string, unknown>[] = [];
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]) => {
      sqls.push(sql);
      calls.push({ sql, params: params ?? [] });
      if (sql.includes("pg_catalog.format_type")) return { rows: live, rowCount: live.length };
      // Models the search function as present. Needed because the fallback below is `{rows: []}`,
      // which is how a real database reports *this function does not exist*, so without it
      // `ensureColumnStoreExtensions` refuses and every test here exercises that refusal rather than
      // the registry (ADR-0363). One shared row and matcher, not a third hand-written pair.
      if (sql.includes(SEARCH_FUNCTION_PROBE_MATCH)) {
        return { rows: [SEARCH_FUNCTION_PRESENT_ROW], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, sqls, calls, setLive: (rows) => (live = rows) };
}

function driftedWidget(): readonly Record<string, unknown>[] {
  return [
    { table_name: "widget", column_name: "tenant_id", formatted_type: "uuid", not_null: true },
    { table_name: "widget", column_name: "id", formatted_type: "text", not_null: true },
    // declared TEXT, live integer → a blocking type change
    { table_name: "widget", column_name: "sku", formatted_type: "integer", not_null: true },
  ];
}

describe("TenantColumnStoreRegistry", () => {
  it("names the tenant's schema from the tenant id", () => {
    const registry = new TenantColumnStoreRegistry(capturePg().conn);
    expect(registry.schemaFor(TENANT)).toBe(tenantSchemaName(TENANT));
  });

  it("applies on the first ensure and returns a store bound to that schema", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    const application = await registry.ensure(TENANT, V1);
    expect(application.applied).toBe(true);
    expect(cap.sqls.join("\n")).toContain(
      `CREATE TABLE IF NOT EXISTS "${tenantSchemaName(TENANT)}"."widget"`,
    );
    expect(registry.storeFor(TENANT)).toBeInstanceOf(ColumnMappedEntityStore);
  });

  it("creates the schema as a declared owner and says so, and as itself when none is (ADR-0491)", async () => {
    const owned = capturePg();
    const registry = new TenantColumnStoreRegistry(owned.conn, {
      schemaOwnerRole: "crossengin_tenant_schemas",
    });
    expect(registry.schemaOwnerRole).toBe("crossengin_tenant_schemas");
    await registry.ensure(TENANT, V1);
    expect(owned.sqls).toContain('SET LOCAL ROLE "crossengin_tenant_schemas"');
    const own = capturePg();
    const plain = new TenantColumnStoreRegistry(own.conn);
    expect(plain.schemaOwnerRole).toBeNull();
    await plain.ensure(TENANT, V1);
    expect(own.sqls.some((s) => s.startsWith("SET LOCAL ROLE"))).toBe(false);
  });

  it("memoises on the manifest hash: a second ensure sends no SQL", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    const sent = cap.sqls.length;
    const again = await registry.ensure(TENANT, V1);
    expect(cap.sqls.length).toBe(sent);
    expect(again.applied).toBe(true);
  });

  it("re-applies when the manifest changes, so a second activation gains its fields", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    const before = cap.sqls.length;
    await registry.ensure(TENANT, V2);
    const added = cap.sqls.slice(before).join("\n");
    expect(added).toContain('ADD COLUMN IF NOT EXISTS "note" TEXT;');
  });

  it("rebuilds the store for the new manifest, so the new field is served", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    const first = registry.storeFor(TENANT);
    await registry.ensure(TENANT, V2);
    expect(registry.storeFor(TENANT)).not.toBe(first);
  });

  it("keeps each tenant in its own schema", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    await registry.ensure(OTHER, V1);
    expect(cap.sqls.join("\n")).toContain(`"${tenantSchemaName(TENANT)}"."widget"`);
    expect(cap.sqls.join("\n")).toContain(`"${tenantSchemaName(OTHER)}"."widget"`);
    expect(registry.schemaFor(TENANT)).not.toBe(registry.schemaFor(OTHER));
  });

  it("reports a refusal and exposes no store for it", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    const seen: TenantSchemaApplication[] = [];
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      onApplication: (a) => seen.push(a),
    });
    const application = await registry.ensure(TENANT, V1);
    expect(application.applied).toBe(false);
    expect(registry.storeFor(TENANT)).toBeNull();
    expect(seen.map((a) => a.applied)).toEqual([false]);
  });

  it("memoises a refusal so every request does not re-introspect", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    const registry = new TenantColumnStoreRegistry(cap.conn, { now: () => 1_000 });
    await registry.ensure(TENANT, V1);
    const sent = cap.sqls.length;
    await registry.ensure(TENANT, V1);
    expect(cap.sqls.length).toBe(sent);
  });

  it("retries a refusal once it expires, so a hand-reconciled schema is picked up without a restart", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    let now = 1_000;
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      refusalRetryMs: 500,
      now: () => now,
    });
    expect((await registry.ensure(TENANT, V1)).applied).toBe(false);
    now = 2_000;
    cap.setLive([]); // operator ran the reported ALTER; the column now matches
    expect((await registry.ensure(TENANT, V1)).applied).toBe(true);
    expect(registry.storeFor(TENANT)).not.toBeNull();
  });

  it("does not expose a store for a tenant whose refusal has expired", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    let now = 1_000;
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      refusalRetryMs: 500,
      now: () => now,
    });
    await registry.ensure(TENANT, V1);
    now = 2_000;
    expect(registry.storeFor(TENANT)).toBeNull();
  });

  it("exposes no store for a tenant that was never ensured", () => {
    const registry = new TenantColumnStoreRegistry(capturePg().conn);
    expect(registry.storeFor(TENANT)).toBeNull();
    expect(registry.applicationFor(TENANT)).toBeNull();
  });

  it("collapses concurrent first ensures for one tenant into one application", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    const [a, b] = await Promise.all([registry.ensure(TENANT, V1), registry.ensure(TENANT, V1)]);
    expect(a).toBe(b);
    expect(cap.sqls.filter((s) => s.startsWith("CREATE SCHEMA"))).toHaveLength(1);
  });

  it("forget() makes the next ensure re-apply", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    const sent = cap.sqls.length;
    registry.forget(TENANT);
    expect(registry.storeFor(TENANT)).toBeNull();
    await registry.ensure(TENANT, V1);
    expect(cap.sqls.length).toBeGreaterThan(sent);
  });

  it("clear() drops every tenant", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    await registry.ensure(OTHER, V1);
    registry.clear();
    expect(registry.storeFor(TENANT)).toBeNull();
    expect(registry.storeFor(OTHER)).toBeNull();
  });

  it("passes the encryption key reference through to each tenant's store", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      encryptionKeyRef: "current_setting('app.k')",
    });
    await registry.ensure(TENANT, V1);
    const store = registry.storeFor(TENANT);
    expect(store).not.toBeNull();
    await store?.get(TENANT, "Widget", "w1");
    expect(cap.sqls.join("\n")).toContain("SELECT");
  });

  it("uses a resolveSchema override, so a tenant does not own two schema names", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      resolveSchema: async (tenantId) => `t_slug_${tenantId.slice(0, 4)}`,
    });
    const application = await registry.ensure(TENANT, V1);
    expect(application.schema).toBe("t_slug_3f2a");
    expect(cap.sqls.join("\n")).toContain('CREATE TABLE IF NOT EXISTS "t_slug_3f2a"."widget"');
    // schemaFor() still reports the id-derived default it replaced.
    expect(registry.schemaFor(TENANT)).toBe(tenantSchemaName(TENANT));
    expect(registry.applicationFor(TENANT)?.schema).toBe("t_slug_3f2a");
  });

  it("refuses a non-uuid tenant id", async () => {
    const registry = new TenantColumnStoreRegistry(capturePg().conn);
    await expect(registry.ensure("acme", V1)).rejects.toThrow(/canonical UUID/);
    expect(() => registry.schemaFor("acme")).toThrow(/canonical UUID/);
  });
});

/** What V1 left in the tenant's schema: `sku` is TEXT, as V1 declared it. */
// ADR-0557: the caller-held entry points an industry-pack assignment provisions through. They must
// remember nothing, because the caller's transaction may yet roll back.
describe("TenantColumnStoreRegistry — prepare and applyWithin remember nothing (ADR-0557)", () => {
  it("prepare creates nothing in the schema and memoises nothing", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      schemaOwnerRole: "crossengin_tenant_schemas",
    });
    expect(await registry.prepare(TENANT, V1)).toBeNull();
    expect(cap.sqls.some((s) => s.includes(tenantSchemaName(TENANT)))).toBe(false);
    expect(registry.applicationFor(TENANT)).toBeNull();
    expect(registry.storeFor(TENANT)).toBeNull();
  });

  it("applyWithin applies into the registry's schema as its owner, on the given transaction, and memoises nothing", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      schemaOwnerRole: "crossengin_tenant_schemas",
    });
    const tx = capturePg();
    const application = await registry.applyWithin(tx.conn, TENANT, V1);
    expect(application.applied).toBe(true);
    expect(application.schema).toBe(registry.schemaFor(TENANT));
    expect(tx.sqls[0]).toBe('SET LOCAL ROLE "crossengin_tenant_schemas"');
    expect(tx.sqls.at(-1)).toBe("SET LOCAL ROLE NONE");
    // Nothing went through the registry's own connection, and nothing was remembered: a store bound
    // to tables a rolled-back transaction never committed would fail every request.
    expect(cap.sqls).toEqual([]);
    expect(registry.applicationFor(TENANT)).toBeNull();
    expect(registry.storeFor(TENANT)).toBeNull();
    // The next ensure applies for itself rather than reading a memo.
    await registry.ensure(TENANT, V1);
    expect(cap.sqls.some((s) => s.startsWith("CREATE SCHEMA"))).toBe(true);
  });
});

function appliedV1Live(): readonly Record<string, unknown>[] {
  return [
    { table_name: "widget", column_name: "tenant_id", formatted_type: "uuid", not_null: true },
    { table_name: "widget", column_name: "id", formatted_type: "text", not_null: true },
    { table_name: "widget", column_name: "sku", formatted_type: "text", not_null: true },
  ];
}

/** A re-activation the live schema refuses: `sku` declared INTEGER over V1's TEXT column. */
const V3_RETYPED = {
  entities: [{ ...WIDGET, fields: [{ name: "sku", type: { kind: "integer" }, required: true }] }],
} as unknown as Manifest;

describe("TenantColumnStoreRegistry — a refused re-activation keeps the last applied pair", () => {
  async function appliedThenRefused(): Promise<{
    cap: Captured;
    registry: TenantColumnStoreRegistry;
    first: ColumnMappedEntityStore | null;
    seen: { applied: boolean; retained: string | null }[];
  }> {
    const cap = capturePg();
    const seen: { applied: boolean; retained: string | null }[] = [];
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      onApplication: (a, refusal) =>
        seen.push({
          applied: a.applied,
          retained: refusal?.kind === "retained" ? refusal.retained.manifestHash : null,
        }),
    });
    expect((await registry.ensure(TENANT, V1)).applied).toBe(true);
    const first = registry.storeFor(TENANT);
    cap.setLive(appliedV1Live());
    return { cap, registry, first, seen };
  }

  it("keeps serving the last applied store when a re-activation is refused, instead of null", async () => {
    const { registry, first } = await appliedThenRefused();
    expect(first).not.toBeNull();
    expect((await registry.ensure(TENANT, V3_RETYPED)).applied).toBe(false);
    expect(registry.storeFor(TENANT)).toBe(first);
  });

  it("answers `retained` with the LAST APPLIED manifest, so a gateway is compiled against the store's schema", async () => {
    const { registry } = await appliedThenRefused();
    const serving = await registry.ensureServing(TENANT, V3_RETYPED);
    expect(serving.kind).toBe("retained");
    expect(serving.manifest).toBe(V1);
    expect(serving.application.applied).toBe(false);
    if (serving.kind === "retained") {
      expect(serving.retained.manifestHash).toBe(manifestHash(V1));
      expect(serving.retained.schema).toBe(tenantSchemaName(TENANT));
    }
  });

  it("tells the logger which manifest is still being served, and nothing for a first refusal", async () => {
    const { registry, seen } = await appliedThenRefused();
    await registry.ensure(TENANT, V3_RETYPED);
    expect(seen.map((x) => x.applied)).toEqual([true, false]);
    expect(seen[0]?.retained).toBeNull();
    expect(seen[1]?.retained).not.toBeNull();

    const cap = capturePg();
    cap.setLive(driftedWidget());
    const firstSeen: (RefusedServing | null)[] = [];
    const fresh = new TenantColumnStoreRegistry(cap.conn, {
      onApplication: (_a, refusal) => firstSeen.push(refusal),
    });
    await fresh.ensure(TENANT, V1);
    expect(firstSeen).toEqual([{ kind: "fallback" }]);
  });

  it("answers `refused` with the REQUESTED manifest when nothing was ever applied (ADR-0314's fallback)", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    const registry = new TenantColumnStoreRegistry(cap.conn);
    const serving = await registry.ensureServing(TENANT, V1);
    expect(serving.kind).toBe("refused");
    expect(serving.manifest).toBe(V1);
    expect(registry.storeFor(TENANT)).toBeNull();
  });

  it("answers `stranded` when nothing was applied HERE but the schema already holds the tenant's tables", async () => {
    // A restart, or another replica: this process applied nothing, the stored manifest is the
    // refused re-activation, and the rows are in the tenant's own tables. The fallback would be
    // the flip — so this arm exists for the caller to refuse instead.
    const cap = capturePg();
    cap.setLive(driftedWidget());
    const conn: PgConnection = {
      ...cap.conn,
      query: (async (sql: string, params?: readonly unknown[]) =>
        sql.includes("pg_catalog.pg_tables")
          ? { rows: [{ occupied: true }], rowCount: 1 }
          : cap.conn.query(sql, params as unknown[])) as PgConnection["query"],
    };
    const told: (RefusedServing | null)[] = [];
    const registry = new TenantColumnStoreRegistry(conn, {
      onApplication: (_a, refusal) => told.push(refusal),
    });
    const serving = await registry.ensureServing(TENANT, V1);
    expect(serving.kind).toBe("stranded");
    expect(registry.storeFor(TENANT)).toBeNull();
    // The log is told the same answer the gateway gets. It used to be told `null`, and the line
    // printed for `null` named the JSONB fallback beside a 503 `tenant_schema_stranded`.
    expect(told).toEqual([{ kind: "stranded", schema: tenantSchemaName(TENANT) }]);
  });

  it("probes occupancy once per fresh refusal, so the logged answer and the served one are one read", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    let probes = 0;
    const conn: PgConnection = {
      ...cap.conn,
      query: (async (sql: string, params?: readonly unknown[]) => {
        if (!sql.includes("pg_catalog.pg_tables")) return cap.conn.query(sql, params as unknown[]);
        probes += 1;
        // A first answer of "occupied" and a later one of "empty": an answer read twice could
        // disagree with itself, which is what a log naming one arm beside a response naming the
        // other was.
        return { rows: [{ occupied: probes === 1 }], rowCount: 1 };
      }) as PgConnection["query"],
    };
    const told: (RefusedServing | null)[] = [];
    const registry = new TenantColumnStoreRegistry(conn, {
      onApplication: (_a, refusal) => told.push(refusal),
    });
    expect((await registry.ensureServing(TENANT, V1)).kind).toBe("stranded");
    expect((await registry.ensureServing(TENANT, V1)).kind).toBe("stranded");
    expect(probes).toBe(1);
    expect(told.map((r) => r?.kind)).toEqual(["stranded"]);
  });

  it("asks the probe the tenant's own schema, and only on a refusal with nothing applied", async () => {
    const cap = capturePg();
    cap.setLive(driftedWidget());
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensureServing(TENANT, V1);
    const probe = cap.calls.find((c) => c.sql.includes("pg_catalog.pg_tables"));
    expect(probe?.params).toEqual([tenantSchemaName(TENANT)]);

    const clean = capturePg();
    await new TenantColumnStoreRegistry(clean.conn).ensureServing(TENANT, V1);
    expect(clean.sqls.some((q) => q.includes("pg_catalog.pg_tables"))).toBe(false);
  });

  it("names the tenant and the schema in TenantSchemaStranded, and carries its own name", () => {
    const err = new TenantSchemaStranded(TENANT, "t_abc");
    expect(err.name).toBe("TenantSchemaStranded");
    expect(err.message).toContain(TENANT);
    expect(err.message).toContain("t_abc");
  });

  it("answers `applied` with the requested manifest when the application succeeds", async () => {
    const registry = new TenantColumnStoreRegistry(capturePg().conn);
    const serving = await registry.ensureServing(TENANT, V1);
    expect(serving.kind).toBe("applied");
    expect(serving.manifest).toBe(V1);
  });

  it("replaces the retained pair once the re-activation is applied", async () => {
    const { cap, registry, first } = await appliedThenRefused();
    await registry.ensure(TENANT, V3_RETYPED);
    // The operator ran the reported ALTER; the re-activation is noticed and retried.
    cap.setLive([]);
    registry.forgetApplication(TENANT);
    const serving = await registry.ensureServing(TENANT, V3_RETYPED);
    expect(serving.kind).toBe("applied");
    expect(registry.storeFor(TENANT)).not.toBe(first);
    expect(registry.storeFor(TENANT)).not.toBeNull();
  });

  it("forgetApplication() re-applies on the next ensure and keeps the store in service meanwhile", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await registry.ensure(TENANT, V1);
    const store = registry.storeFor(TENANT);
    const sent = cap.sqls.length;
    registry.forgetApplication(TENANT);
    expect(registry.storeFor(TENANT)).toBe(store);
    await registry.ensure(TENANT, V1);
    expect(cap.sqls.length).toBeGreaterThan(sent);
  });

  it("forget() drops the retained store too, because the erasure that calls it dropped the schema", async () => {
    const { registry } = await appliedThenRefused();
    await registry.ensure(TENANT, V3_RETYPED);
    registry.forget(TENANT);
    expect(registry.storeFor(TENANT)).toBeNull();
    expect((await registry.ensureServing(TENANT, V3_RETYPED)).kind).toBe("refused");
  });

  it("clear() drops the retained stores too", async () => {
    const { registry } = await appliedThenRefused();
    await registry.ensure(TENANT, V3_RETYPED);
    registry.clear();
    expect(registry.storeFor(TENANT)).toBeNull();
  });

  it("routes a refused re-activation to the tenant's own tables and never the fallback", async () => {
    const { registry } = await appliedThenRefused();
    const fallback = new RecordingStore("fallback");
    const router = new TenantColumnStoreRouter({ registry, fallback });
    await registry.ensure(TENANT, V3_RETYPED);
    await router.list(TENANT, "Widget");
    expect(fallback.calls).toEqual([]);
    expect(router.isTenantScoped(TENANT)).toBe(true);
  });
});

/** Records which store a call landed on, so the router's routing is observable. */
class RecordingStore implements EntityStore {
  readonly calls: string[] = [];
  constructor(private readonly label: string) {}
  async list(): Promise<readonly EntityRecord[]> {
    this.calls.push(`${this.label}:list`);
    return [];
  }
  async listPage(_t: string, _e: string, _q: ListQuery): Promise<ListPage> {
    this.calls.push(`${this.label}:listPage`);
    return { records: [], nextCursor: null };
  }
  async get(): Promise<EntityRecord | null> {
    this.calls.push(`${this.label}:get`);
    return null;
  }
  async create(_t: string, _e: string, record: EntityRecord): Promise<EntityRecord> {
    this.calls.push(`${this.label}:create`);
    return record;
  }
  async update(): Promise<EntityRecord | null> {
    this.calls.push(`${this.label}:update`);
    return null;
  }
  async updateIf(): Promise<ConditionalUpdate> {
    this.calls.push(`${this.label}:updateIf`);
    return { kind: "not_found" };
  }
  async remove(): Promise<boolean> {
    this.calls.push(`${this.label}:remove`);
    return false;
  }
  async removeIf(): Promise<ConditionalRemove> {
    this.calls.push(`${this.label}:removeIf`);
    return { kind: "not_found" };
  }
  async getLocked(): Promise<EntityRecord | null> {
    this.calls.push(`${this.label}:getLocked`);
    return null;
  }
}

describe("TenantColumnStoreRouter", () => {
  async function routed(): Promise<{
    router: TenantColumnStoreRouter;
    registry: TenantColumnStoreRegistry;
    fallback: RecordingStore;
    cap: Captured;
  }> {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    const fallback = new RecordingStore("fallback");
    await registry.ensure(TENANT, V1);
    return { router: new TenantColumnStoreRouter({ registry, fallback }), registry, fallback, cap };
  }

  it("sends an ensured tenant to their own schema", async () => {
    const { router, cap } = await routed();
    cap.sqls.length = 0;
    await router.get(TENANT, "Widget", "w1");
    expect(cap.sqls.join("\n")).toContain(`FROM "${tenantSchemaName(TENANT)}"."widget"`);
  });

  it("sends a tenant with no ensured manifest to the fallback", async () => {
    const { router, fallback } = await routed();
    await router.get(OTHER, "Widget", "w1");
    expect(fallback.calls).toEqual(["fallback:get"]);
  });

  it("reports which tenants are served from their own tables", async () => {
    const { router } = await routed();
    expect(router.isTenantScoped(TENANT)).toBe(true);
    expect(router.isTenantScoped(OTHER)).toBe(false);
  });

  it("follows a re-activation immediately: routing is per call, not per gateway", async () => {
    const { router, registry, cap } = await routed();
    await registry.ensure(TENANT, V2);
    cap.sqls.length = 0;
    await router.get(TENANT, "Widget", "w1");
    // V2's `note` column is selected only if the router picked up the new store.
    expect(cap.sqls.join("\n")).toContain('"note"');
  });

  it("falls back after forget(), rather than failing the request", async () => {
    const { router, registry, fallback } = await routed();
    registry.forget(TENANT);
    await router.list(TENANT, "Widget");
    expect(fallback.calls).toEqual(["fallback:list"]);
  });

  it("routes every EntityStore method", async () => {
    const { router, fallback } = await routed();
    await router.list(OTHER, "Widget");
    await router.listPage(OTHER, "Widget", { limit: 10, cursor: null, sort: [], filters: [] });
    await router.get(OTHER, "Widget", "w");
    await router.create(OTHER, "Widget", { id: "w" });
    await router.update(OTHER, "Widget", "w", {});
    await router.remove(OTHER, "Widget", "w");
    await router.removeIf(OTHER, "Widget", "w", {});
    await router.getLocked(OTHER, "Widget", "w", "share");
    expect(fallback.calls).toEqual([
      "fallback:list",
      "fallback:listPage",
      "fallback:get",
      "fallback:create",
      "fallback:update",
      "fallback:remove",
      "fallback:removeIf",
      "fallback:getLocked",
    ]);
  });

  it("satisfies every capability check a handler makes, so no route silently narrows", async () => {
    const { router } = await routed();
    expect(isTransactional(router)).toBe(true);
    expect(isAssociationReader(router)).toBe(true);
    expect(isAssociationWriter(router)).toBe(true);
    expect(isAssociationCounter(router)).toBe(true);
  });

  it("runs an atomic unit on the tenant's own store", async () => {
    const { router, cap } = await routed();
    cap.sqls.length = 0;
    await router.withTransaction(TENANT, async (tx) => {
      await tx.get(TENANT, "Widget", "w1");
    });
    expect(cap.sqls.join("\n")).toContain(`FROM "${tenantSchemaName(TENANT)}"."widget"`);
  });

  it("still runs the unit when the fallback offers no transaction", async () => {
    const { router, fallback } = await routed();
    const seen: string[] = [];
    await router.withTransaction(OTHER, async (tx) => {
      await tx.get(OTHER, "Widget", "w");
      seen.push("ran");
    });
    expect(seen).toEqual(["ran"]);
    expect(fallback.calls).toEqual(["fallback:get"]);
  });

  it("refuses an association call the serving store cannot answer, instead of answering wrongly", async () => {
    const { router } = await routed();
    await expect(router.listLinks(OTHER, "Widget", "Gadget")).rejects.toThrow(/association reads/);
    await expect(router.countLinks(OTHER, "Widget", "Gadget")).rejects.toThrow(
      /association counts/,
    );
    await expect(router.link(OTHER, "Widget", "Gadget", "a", "b")).rejects.toThrow(
      /association writes/,
    );
    await expect(router.unlink(OTHER, "Widget", "Gadget", "a", "b")).rejects.toThrow(
      /association writes/,
    );
    await expect(router.isLinked(OTHER, "Widget", "Gadget", "a", "b")).rejects.toThrow(
      /association checks/,
    );
  });

  it("refuses an unensured tenant outright when there is no fallback", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    const router = new TenantColumnStoreRouter({ registry });
    await expect(router.get(TENANT, "Widget", "w")).rejects.toThrow(
      /no fallback store is configured/,
    );
  });
});

/** A manifest declaring one `phi` field, so its entity needs a key and ciphertext. */
const PHI_WIDGET: Entity = {
  name: "Widget",
  fields: [
    { name: "sku", type: { kind: "text" }, required: true },
    { name: "mrn", type: { kind: "text" }, classification: "phi" },
  ],
};
const PHI_V1 = { entities: [PHI_WIDGET] } as unknown as Manifest;

describe("TenantColumnStoreRegistry — the per-tenant column key", () => {
  it("passes the resolver through, so the tenant's store binds that tenant's key", async () => {
    const cap = capturePg();
    const seen: string[] = [];
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      encryptionKey: (tenantId) => {
        seen.push(tenantId);
        return `key-${tenantId}`;
      },
    });
    await registry.ensure(TENANT, PHI_V1);
    const store = registry.storeFor(TENANT);
    expect(store).toBeInstanceOf(ColumnMappedEntityStore);
    await store?.get(TENANT, "Widget", "w1");
    // The resolver is called with the tenant the store serves, and its answer is bound — never in
    // the SQL text, which is what keeps a key out of `log_statement` and `pg_stat_statements`.
    expect(seen).toEqual([TENANT]);
    const keySet = cap.calls.find((c) => c.params[0] === COLUMN_ENCRYPTION_KEY_SETTING);
    expect(keySet?.params).toEqual([COLUMN_ENCRYPTION_KEY_SETTING, `key-${TENANT}`]);
    expect(cap.sqls.join("\n")).not.toContain(`key-${TENANT}`);
  });

  it("resolves per tenant, so two tenants' stores carry two keys", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      encryptionKey: (tenantId) => `key-${tenantId}`,
    });
    await registry.ensure(TENANT, PHI_V1);
    await registry.ensure(OTHER, PHI_V1);
    await registry.storeFor(TENANT)?.get(TENANT, "Widget", "w1");
    await registry.storeFor(OTHER)?.get(OTHER, "Widget", "w1");
    expect(
      cap.calls
        .filter((c) => c.params[0] === COLUMN_ENCRYPTION_KEY_SETTING)
        .map((c) => c.params[1]),
    ).toEqual([`key-${TENANT}`, `key-${OTHER}`]);
  });

  it("refuses a PHI manifest with no key and no custom ref, rather than applying a schema it cannot serve", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn);
    await expect(registry.ensure(TENANT, PHI_V1)).rejects.toThrow(ColumnEncryptionUnavailable);
  });

  it("keeps encryptionKeyRef working on its own, unchanged", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, { encryptionKeyRef: "$$kref$$" });
    await registry.ensure(TENANT, PHI_V1);
    await registry.storeFor(TENANT)?.get(TENANT, "Widget", "w1");
    expect(cap.sqls.join("\n")).toContain("$$kref$$");
    // The custom route owns the key, so this registry sets no key GUC — only the tenant context.
    expect(cap.calls.filter((c) => c.params[0] === COLUMN_ENCRYPTION_KEY_SETTING)).toHaveLength(0);
  });

  it("does not disturb a manifest with no encrypted column", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, { encryptionKey: () => "k" });
    await registry.ensure(TENANT, V1);
    await registry.storeFor(TENANT)?.get(TENANT, "Widget", "w1");
    expect(cap.calls.filter((c) => c.params[0] === COLUMN_ENCRYPTION_KEY_SETTING)).toHaveLength(0);
  });

  it("re-reads the resolver on the next application, which is what forget() is for", async () => {
    const cap = capturePg();
    let generation = 1;
    const registry = new TenantColumnStoreRegistry(cap.conn, {
      encryptionKey: () => `gen-${generation.toString()}`,
    });
    await registry.ensure(TENANT, PHI_V1);
    generation = 2;
    // An applied entry's `validUntil` is Infinity, so `ensure` is a map hit and builds no new
    // store — but `encryptionKey` is a *function* the store calls per op, so the new answer is
    // picked up anyway. What `forget` buys is a store built around a *different resolver*.
    await registry.ensure(TENANT, PHI_V1);
    await registry.storeFor(TENANT)?.get(TENANT, "Widget", "w1");
    expect(cap.calls.find((c) => c.params[0] === COLUMN_ENCRYPTION_KEY_SETTING)?.params[1]).toBe(
      "gen-2",
    );
  });
});

describe("encryptedEntityNames", () => {
  it("names the entities carrying an at-rest-encrypted column", () => {
    expect([...encryptedEntityNames(PHI_V1)]).toEqual(["Widget"]);
  });

  it("is empty for a manifest with no classified field", () => {
    expect(encryptedEntityNames(V1).size).toBe(0);
  });

  it("leaves a non-encrypted classification out", () => {
    const manifest = {
      entities: [
        {
          name: "Product",
          fields: [
            {
              name: "unit_cost",
              type: { kind: "decimal", precision: 12, scale: 2 },
              classification: "commercial_sensitive",
            },
          ],
        },
      ],
    } as unknown as Manifest;
    // `requiresEncryptionAtRest` is the one rule; this asserts the helper reads it rather than
    // treating every classification as ciphertext, which would refuse the retail pack outright.
    expect(encryptedEntityNames(manifest).size).toBe(0);
  });
});

describe("TenantColumnStoreRouter — the plaintext fallback and PHI", () => {
  async function phiRouted(opts: { readonly declare: boolean }): Promise<{
    router: TenantColumnStoreRouter;
    registry: TenantColumnStoreRegistry;
    fallback: RecordingStore;
  }> {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, { encryptionKey: () => "k" });
    const fallback = new RecordingStore("fallback");
    await registry.ensure(TENANT, PHI_V1);
    const router = new TenantColumnStoreRouter({
      registry,
      fallback,
      ...(opts.declare ? { encryptedEntities: encryptedEntityNames(PHI_V1) } : {}),
    });
    return { router, registry, fallback };
  }

  it("is a no-op when encryptedEntities is absent: every existing deployment unchanged", async () => {
    const { router, fallback } = await phiRouted({ declare: false });
    await router.get(OTHER, "Widget", "w1");
    await router.create(OTHER, "Widget", { id: "w1", mrn: "MRN-1" });
    expect(fallback.calls).toEqual(["fallback:get", "fallback:create"]);
  });

  it("refuses a write of an encrypted entity to the plaintext fallback", async () => {
    const { router, fallback } = await phiRouted({ declare: true });
    // Verified live: the JSONB fallback accepts this write, answers 201, and
    // `document->>'mrn'` reads the plaintext back. A silent downgrade from ciphertext to
    // plaintext is the compliance failure itself, so the router denies — CLAUDE.md's "fail closed".
    await expect(router.create(OTHER, "Widget", { id: "w1", mrn: "MRN-1" })).rejects.toThrow(
      PlaintextFallbackRefused,
    );
    expect(fallback.calls).toEqual([]);
  });

  it("refuses a READ too, because the fallback cannot hold what was written encrypted", async () => {
    const { router, fallback } = await phiRouted({ declare: true });
    // Not a degraded answer but a wrong one: the row lives in the tenant's own schema, so the
    // fallback answers absent for data that exists. ADR-0336's `IdempotencyStore.get` rule — not
    // knowing must not be reported as knowing.
    await expect(router.get(OTHER, "Widget", "w1")).rejects.toThrow(PlaintextFallbackRefused);
    await expect(router.list(OTHER, "Widget")).rejects.toThrow(PlaintextFallbackRefused);
    await expect(
      router.listPage(OTHER, "Widget", { limit: 10, cursor: null, sort: [], filters: [] }),
    ).rejects.toThrow(PlaintextFallbackRefused);
    expect(fallback.calls).toEqual([]);
  });

  it("refuses update, updateIf, remove, removeIf and getLocked as well, so every method is covered", async () => {
    const { router, fallback } = await phiRouted({ declare: true });
    await expect(router.update(OTHER, "Widget", "w1", { mrn: "x" })).rejects.toThrow(
      PlaintextFallbackRefused,
    );
    await expect(
      router.updateIf(OTHER, "Widget", "w1", { mrn: "x" }, { mrn: "y" }),
    ).rejects.toThrow(PlaintextFallbackRefused);
    await expect(
      router.withTransaction(OTHER, async (tx) =>
        tx.updateIf(OTHER, "Widget", "w1", { mrn: "x" }, {}),
      ),
    ).rejects.toThrow(PlaintextFallbackRefused);
    await expect(router.remove(OTHER, "Widget", "w1")).rejects.toThrow(PlaintextFallbackRefused);
    await expect(router.removeIf(OTHER, "Widget", "w1", {})).rejects.toThrow(
      PlaintextFallbackRefused,
    );
    await expect(router.getLocked(OTHER, "Widget", "w1", "exclusive")).rejects.toThrow(
      PlaintextFallbackRefused,
    );
    await expect(
      router.withTransaction(OTHER, async (tx) => tx.removeIf(OTHER, "Widget", "w1", {})),
    ).rejects.toThrow(PlaintextFallbackRefused);
    await expect(
      router.withTransaction(OTHER, async (tx) => tx.getLocked(OTHER, "Widget", "w1", "share")),
    ).rejects.toThrow(PlaintextFallbackRefused);
    expect(fallback.calls).toEqual([]);
  });

  it("routes updateIf to the fallback for an entity with no encrypted column", async () => {
    const { router, fallback } = await phiRouted({ declare: true });
    expect(await router.updateIf(OTHER, "Gadget", "g1", { label: "x" }, {})).toEqual({
      kind: "not_found",
    });
    expect(fallback.calls).toEqual(["fallback:updateIf"]);
  });

  it("names the tenant and the entity, and carries no field value", async () => {
    const { router } = await phiRouted({ declare: true });
    let caught: unknown = null;
    try {
      await router.create(OTHER, "Widget", { id: "w1", mrn: "MRN-SECRET" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PlaintextFallbackRefused);
    const err = caught as PlaintextFallbackRefused;
    expect(err.name).toBe("PlaintextFallbackRefused");
    expect(err.tenantId).toBe(OTHER);
    expect(err.entity).toBe("Widget");
    expect(err.message).toContain(OTHER);
    expect(err.message).toContain("Widget");
    // ADR-0310's rule: a refusal about PHI must not quote the PHI. The record travelled past this
    // code and nothing of it is in the message.
    expect(err.message).not.toContain("MRN-SECRET");
  });

  it("still routes an UNencrypted entity to the fallback", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, { encryptionKey: () => "k" });
    const fallback = new RecordingStore("fallback");
    const mixed = {
      entities: [
        PHI_WIDGET,
        { name: "Gadget", fields: [{ name: "label", type: { kind: "text" } }] },
      ],
    } as unknown as Manifest;
    await registry.ensure(TENANT, mixed);
    const router = new TenantColumnStoreRouter({
      registry,
      fallback,
      encryptedEntities: encryptedEntityNames(mixed),
    });
    // The fallback is correct for an unplanned *ordinary* entity — ADR-0314's trade — and the
    // refusal must not widen into it.
    await router.get(OTHER, "Gadget", "g1");
    expect(fallback.calls).toEqual(["fallback:get"]);
  });

  it("routes an encrypted entity normally once the tenant's schema is applied", async () => {
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, { encryptionKey: () => "k" });
    const fallback = new RecordingStore("fallback");
    await registry.ensure(TENANT, PHI_V1);
    const router = new TenantColumnStoreRouter({
      registry,
      fallback,
      encryptedEntities: encryptedEntityNames(PHI_V1),
    });
    cap.sqls.length = 0;
    await router.get(TENANT, "Widget", "w1");
    expect(cap.sqls.join("\n")).toContain(`FROM "${tenantSchemaName(TENANT)}"."widget"`);
    expect(fallback.calls).toEqual([]);
  });

  it("refuses inside withTransaction, where the callback holds the underlying store", async () => {
    const { router, fallback } = await phiRouted({ declare: true });
    // The callback is handed the *underlying* store, so its ops do not pass back through the
    // router — a guard only on the router's own seven methods would be bypassed by every handler
    // running its guard → write → effect unit in a transaction, i.e. the ordinary write path.
    await expect(
      router.withTransaction(OTHER, async (tx) =>
        tx.create(OTHER, "Widget", { id: "w1", mrn: "x" }),
      ),
    ).rejects.toThrow(PlaintextFallbackRefused);
    expect(fallback.calls).toEqual([]);
  });

  it("leaves an unencrypted entity usable inside withTransaction on the fallback", async () => {
    const { router, fallback } = await phiRouted({ declare: true });
    await router.withTransaction(OTHER, async (tx) => tx.get(OTHER, "Gadget", "g1"));
    expect(fallback.calls).toEqual(["fallback:get"]);
  });

  it("passes the association calls through the guarded transaction store (ADR-0629)", async () => {
    // A transactional fallback with link methods: the unit of work looks for them on the store a
    // transaction hands out, and the guard used to drop them, so an erasure's unlink ran outside it.
    class LinkingFallback extends RecordingStore {
      async withTransaction<T>(_t: string, fn: (tx: EntityStore) => Promise<T>): Promise<T> {
        this.calls.push("fallback:begin");
        return fn(this);
      }
      async listLinks(): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
        this.calls.push("fallback:listLinks");
        return [{ leftId: "c1", rightId: "p1" }];
      }
      async link(): Promise<void> {
        this.calls.push("fallback:link");
      }
      async unlink(): Promise<boolean> {
        this.calls.push("fallback:unlink");
        return true;
      }
    }
    const cap = capturePg();
    const registry = new TenantColumnStoreRegistry(cap.conn, { encryptionKey: () => "k" });
    const fallback = new LinkingFallback("fallback");
    await registry.ensure(TENANT, PHI_V1);
    const router = new TenantColumnStoreRouter({
      registry,
      fallback,
      encryptedEntities: encryptedEntityNames(PHI_V1),
    });
    await router.withTransaction(OTHER, async (tx) => {
      const links = tx as EntityStore & {
        listLinks?: (...a: unknown[]) => Promise<unknown>;
        unlink?: (...a: unknown[]) => Promise<unknown>;
      };
      expect(typeof links.listLinks).toBe("function");
      expect(typeof links.unlink).toBe("function");
      await links.listLinks?.(OTHER, "Club", "Patron", { leftId: "c1" });
      await links.unlink?.(OTHER, "Club", "Patron", "c1", "p1");
      // The entity guard still refuses an encrypted entity on the same store.
      await expect(
        (async () => tx.create(OTHER, "Widget", { id: "w1", mrn: "x" }))(),
      ).rejects.toThrow(PlaintextFallbackRefused);
    });
    expect(fallback.calls).toEqual(["fallback:begin", "fallback:listLinks", "fallback:unlink"]);
  });
});
