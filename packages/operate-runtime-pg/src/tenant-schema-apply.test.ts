import type { PgConnection } from "@crossengin/kernel-pg";
import type { Manifest } from "@crossengin/kernel/manifest";
import type { Entity, Relation } from "@crossengin/types/meta-schema";
import { describe, expect, it } from "vitest";

import {
  applyTenantManifestSchema,
  applyTenantManifestSchemaWithin,
  prepareTenantManifestSchema,
  resolveTenantSchema,
  TENANT_SCHEMA_LOCK_SQL,
  tenantSchemaServingGrants,
} from "./tenant-schema-apply.js";
import { SEARCH_FUNCTION_PRESENT_ROW, SEARCH_FUNCTION_PROBE_MATCH } from "./search-function.js";
import { tenantSchemaName } from "./tenant-schema.js";

const TENANT = "3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8";
const SCHEMA = tenantSchemaName(TENANT);

const ACCOUNT: Entity = {
  name: "Account",
  fields: [{ name: "name", type: { kind: "text" }, required: true }],
};

const TICKET: Entity = {
  name: "Ticket",
  fields: [
    { name: "subject", type: { kind: "text" }, required: true },
    { name: "account", type: { kind: "reference", target: "Account" } },
    { name: "mrn", type: { kind: "text" }, classification: "phi" },
  ],
};

const RELATION: Relation = {
  kind: "many_to_one",
  from: "Ticket",
  to: "Account",
  field: "account",
  onDelete: "cascade",
};

function manifestOf(entities: readonly Entity[], relations: readonly Relation[] = []): Manifest {
  return { entities, relations } as unknown as Manifest;
}

interface Captured {
  readonly conn: PgConnection;
  readonly calls: { sql: string; params: readonly unknown[] }[];
  readonly sql: () => string[];
}

/**
 * A fake `PgConnection` that answers the one introspection query from
 * `introspectRows` and records everything else, so the test asserts on the SQL
 * and bound parameters a real apply would send.
 *
 * `failOn` makes one statement raise, and the fake then **models the abort**: in a real
 * transaction a raise leaves every later command answering `25P02` until a
 * `ROLLBACK TO SAVEPOINT` arrives. Without that, a fake that went on cheerfully answering would
 * assert the unique indexes are savepointed whether they are or not — a fake answering a statement
 * it could not really serve is a test asserting the wrong thing. With `failOn` absent nothing ever
 * fails, so the abort state is unreachable and every other test here is served exactly as before.
 */
function capturePg(
  introspectRows: readonly Record<string, unknown>[] = [],
  failOn: (sql: string) => Error | null = () => null,
): Captured {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  let aborted = false;
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      // Checked before the abort guard, because it is the one command a real aborted transaction
      // still accepts — which is the entire mechanism under test.
      if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
        aborted = false;
        return { rows: [], rowCount: 0 };
      }
      if (aborted) {
        throw Object.assign(
          new Error(
            "current transaction is aborted, commands ignored until end of transaction block",
          ),
          { code: "25P02" },
        );
      }
      const failure = failOn(sql);
      if (failure !== null) {
        aborted = true;
        throw failure;
      }
      if (sql.includes("pg_catalog.format_type")) {
        return { rows: introspectRows, rowCount: introspectRows.length };
      }
      // The search-function probe, matched on `to_regprocedure`, which no other statement on this
      // path names. Answered as `matches`, which is the state a second activation is in.
      //
      // Needed because the fallback below is `{rows: []}`, and that is precisely how a real database
      // reports *the function does not exist* — `to_regprocedure` answers NULL rather than raising.
      // Without this arm `ensureColumnStoreExtensions` refuses before the transaction opens, so every
      // test here would be exercising that refusal rather than the application it is about: a fake
      // answering a statement it cannot really serve (ADR-0363). It sits after `failOn`, so a test
      // that wants the refusal can still produce it.
      if (sql.includes(SEARCH_FUNCTION_PROBE_MATCH)) {
        return { rows: [SEARCH_FUNCTION_PRESENT_ROW], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      calls.push({ sql: "BEGIN", params: [] });
      const out = await fn(conn);
      calls.push({ sql: "COMMIT", params: [] });
      return out;
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, calls, sql: () => calls.map((c) => c.sql) };
}

/** The live shape of a table that already matches what the plan would create. */
function row(
  table: string,
  column: string,
  type: string,
  notNull = false,
): Record<string, unknown> {
  return { table_name: table, column_name: column, formatted_type: type, not_null: notNull };
}

const TICKET_LIVE: readonly Record<string, unknown>[] = [
  row("account", "tenant_id", "uuid", true),
  row("account", "id", "text", true),
  row("account", "name", "text", true),
  row("ticket", "tenant_id", "uuid", true),
  row("ticket", "id", "text", true),
  row("ticket", "subject", "text", true),
  row("ticket", "account_id", "text"),
  row("ticket", "mrn", "bytea"),
];

describe("resolveTenantSchema", () => {
  it("derives from the tenant id by default", () => {
    expect(resolveTenantSchema(TENANT)).toBe(SCHEMA);
  });

  it("honours an explicit schema — e.g. the tenant's recorded meta.tenants.schema_name", () => {
    expect(resolveTenantSchema(TENANT, { schema: "t_acme" })).toBe("t_acme");
  });

  it("validates an explicit schema, because it reaches DDL unparameterised", () => {
    expect(() => resolveTenantSchema(TENANT, { schema: 'x"; DROP SCHEMA public; --' })).toThrow(
      /invalid tenant schema name/,
    );
    expect(() => resolveTenantSchema(TENANT, { schema: "a".repeat(64) })).toThrow(
      /invalid tenant schema name/,
    );
  });

  it("still requires a UUID tenant id with an explicit schema — the RLS predicate casts to UUID", () => {
    expect(() => resolveTenantSchema("acme", { schema: "t_acme" })).toThrow(/canonical UUID/);
  });
});

describe("applyTenantManifestSchema", () => {
  it("applies into an explicitly supplied schema", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]), {
      schema: "t_acme",
    });
    expect(result.schema).toBe("t_acme");
    expect(result.statements.join("\n")).toContain('CREATE TABLE IF NOT EXISTS "t_acme"."account"');
  });

  it("applies into the tenant's own schema, derived from the tenant id", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.schema).toBe(SCHEMA);
    expect(result.applied).toBe(true);
    expect(result.statements.join("\n")).toContain(
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ticket"`,
    );
    expect(result.statements.join("\n")).not.toContain('"public".');
  });

  it("honours a custom schema prefix", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]), {
      prefix: "tenant_",
    });
    expect(result.schema).toBe(tenantSchemaName(TENANT, "tenant_"));
  });

  it("takes a per-tenant advisory xact lock before touching the schema", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]));
    const lock = cap.calls.findIndex((c) => c.sql === TENANT_SCHEMA_LOCK_SQL);
    const create = cap.calls.findIndex((c) => c.sql.startsWith("CREATE SCHEMA"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(cap.calls[lock]?.params).toEqual([SCHEMA]);
    expect(lock).toBeLessThan(create);
    expect(cap.calls[lock - 1]?.sql).toBe("BEGIN");
  });

  it("runs every DDL statement inside one transaction, so RLS is never briefly unpoliced", async () => {
    const cap = capturePg();
    const sqls = cap.sql();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]));
    const all = cap.sql();
    const begin = all.indexOf("BEGIN");
    const commit = all.indexOf("COMMIT");
    const policy = all.findIndex((s) => s.includes("CREATE POLICY"));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(policy).toBeGreaterThan(begin);
    expect(policy).toBeLessThan(commit);
    expect(sqls).not.toBe(all);
  });

  it("provisions the extensions outside the transaction — shared ground, not one tenant's", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([TICKET, ACCOUNT]));
    const all = cap.sql();
    const trgm = all.findIndex((s) => s.includes("pg_trgm"));
    const pgcrypto = all.findIndex((s) => s.includes("pgcrypto"));
    const begin = all.indexOf("BEGIN");
    expect(pgcrypto).toBeGreaterThanOrEqual(0); // Ticket.mrn is phi → ciphertext
    expect(trgm).toBeLessThan(begin);
    expect(pgcrypto).toBeLessThan(begin);
  });

  it("skips pgcrypto when no column is stored as ciphertext", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]));
    expect(cap.sql().some((s) => s.includes("pgcrypto"))).toBe(false);
  });

  it("creates a referenced table before the one referencing it, then adds the tenant-scoped FK", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    const account = result.statements.findIndex((s) => s.includes(`"${SCHEMA}"."account" (`));
    const ticket = result.statements.findIndex((s) => s.includes(`"${SCHEMA}"."ticket" (`));
    const fk = result.statements.findIndex((s) =>
      s.includes('ADD CONSTRAINT "fk_ticket_account_id"'),
    );
    expect(account).toBeLessThan(ticket);
    expect(ticket).toBeLessThan(fk);
    expect(result.statements[fk]).toContain(
      `FOREIGN KEY ("tenant_id", "account_id") REFERENCES "${SCHEMA}"."account" ("tenant_id", "id") ON DELETE CASCADE`,
    );
  });

  it("gives every tenant table tenant_id, the composite key and the standard RLS policy", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]));
    const all = result.statements.join("\n");
    expect(all).toContain('"tenant_id" UUID NOT NULL');
    expect(all).toContain('PRIMARY KEY ("tenant_id", "id")');
    expect(all).toContain(`ALTER TABLE "${SCHEMA}"."account" ENABLE ROW LEVEL SECURITY;`);
    expect(all).toContain(
      "USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::UUID)",
    );
  });

  it("is a clean no-op on a second run: the same statements, all idempotent", async () => {
    const first = capturePg();
    const a = await applyTenantManifestSchema(
      first.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    const second = capturePg(TICKET_LIVE);
    const b = await applyTenantManifestSchema(
      second.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(b.applied).toBe(true);
    expect(b.changes).toEqual([]);
    expect(b.statements).toEqual(a.statements);
    // Every CREATE is guarded, and the two that are not (`CREATE POLICY`,
    // `ADD CONSTRAINT`) each sit in one `DO` block behind their own `DROP … IF EXISTS`, so the
    // pair is one statement and never two.
    for (const stmt of b.statements) {
      if (/^CREATE (SCHEMA|TABLE|INDEX)\b/.test(stmt) || stmt.includes("ADD COLUMN")) {
        expect(stmt, stmt).toContain("IF NOT EXISTS");
      }
    }
    for (const stmt of b.statements) {
      if (stmt.includes("CREATE POLICY")) {
        expect(stmt).toMatch(/^DO \$ce_policy\$/);
        expect(stmt.indexOf("DROP POLICY IF EXISTS")).toBeLessThan(stmt.indexOf("CREATE POLICY"));
      }
      if (stmt.includes("ADD CONSTRAINT")) {
        expect(stmt).toMatch(/^DO \$ce_fk\$/);
        expect(stmt.indexOf("DROP CONSTRAINT IF EXISTS")).toBeLessThan(
          stmt.indexOf("ADD CONSTRAINT"),
        );
      }
    }
  });

  it("adds a field added by a later manifest, additively", async () => {
    const cap = capturePg(TICKET_LIVE);
    const v2: Entity = {
      ...TICKET,
      fields: [...TICKET.fields, { name: "triage_level", type: { kind: "integer" } }],
    };
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([v2, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(true);
    expect(result.statements.join("\n")).toContain(
      `ALTER TABLE "${SCHEMA}"."ticket" ADD COLUMN IF NOT EXISTS "triage_level" INTEGER;`,
    );
  });

  it("refuses the whole application on a changed column type and executes nothing", async () => {
    const drifted = TICKET_LIVE.map((r) =>
      r["column_name"] === "subject" ? { ...r, formatted_type: "integer" } : r,
    );
    const cap = capturePg(drifted);
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(false);
    expect(result.statements).toEqual([]);
    expect(result.changes.map((c) => c.kind)).toContain("column_type_change");
    // Nothing but the lock, the schema guard and the introspection was sent.
    expect(cap.sql().filter((s) => s.startsWith("CREATE TABLE"))).toEqual([]);
    expect(cap.sql().filter((s) => s.startsWith("ALTER TABLE"))).toEqual([]);
  });

  it("refuses when a field's classification moved it between plaintext and ciphertext", async () => {
    const plaintext = TICKET_LIVE.map((r) =>
      r["column_name"] === "mrn" ? { ...r, formatted_type: "text" } : r,
    );
    const cap = capturePg(plaintext);
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(false);
    expect(result.changes.map((c) => c.kind)).toEqual(["column_encryption_change"]);
  });

  it("applies but reports a non-blocking change", async () => {
    const extra = [...TICKET_LIVE, row("ticket", "legacy_code", "text")];
    const cap = capturePg(extra);
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(true);
    expect(result.statements.length).toBeGreaterThan(0);
    expect(result.changes.map((c) => c.kind)).toEqual(["undeclared_column"]);
  });

  it("emits a tenant-scoped join table for a many_to_many relation", async () => {
    const cap = capturePg();
    const m2m: Relation = { kind: "many_to_many", left: "Ticket", right: "Account" } as Relation;
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [m2m]),
    );
    const all = result.statements.join("\n");
    expect(all).toContain(`CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ticket_account"`);
    expect(all).toContain(
      `FOREIGN KEY ("tenant_id", "ticket_id") REFERENCES "${SCHEMA}"."ticket" ("tenant_id", "id") ON DELETE CASCADE`,
    );
    // Join tables come last: both of their FK targets must already exist.
    const join = result.statements.findIndex((s) => s.includes('"ticket_account"'));
    const ticket = result.statements.findIndex((s) => s.includes(`"${SCHEMA}"."ticket" (`));
    expect(ticket).toBeLessThan(join);
  });

  it("reports the manifest hash it applied, so a caller can memoise on it", async () => {
    const cap = capturePg();
    const manifest = manifestOf([ACCOUNT]);
    const a = await applyTenantManifestSchema(cap.conn, TENANT, manifest);
    const b = await applyTenantManifestSchema(capturePg().conn, TENANT, manifest);
    expect(a.manifestHash).toBe(b.manifestHash);
    expect(a.manifestHash.length).toBeGreaterThan(0);
  });

  it("refuses a non-uuid tenant id before issuing any SQL", async () => {
    const cap = capturePg();
    await expect(
      applyTenantManifestSchema(cap.conn, "acme", manifestOf([ACCOUNT])),
    ).rejects.toThrow(/canonical UUID/);
    expect(cap.calls).toEqual([]);
  });

  it("creates the schema even for a manifest with no entities", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([]));
    expect(result.applied).toBe(true);
    expect(cap.sql()).toContain(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}";`);
  });
});

/**
 * A tenant serving their own activated manifest (ADR-0314) got every table, column, foreign key,
 * join table and RLS policy and **no unique index**, while the deployment's own pack got them from
 * `ColumnMappedEntityStore.ensureSchema` — so `unique: true` was enforced for one and not the
 * other, which is the increment's own class one applier over.
 */
describe("applyTenantManifestSchema — a declared schema owner (ADR-0491)", () => {
  it("becomes the owner first thing in the transaction, so the schema and every table are its", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([TICKET, ACCOUNT], [RELATION]), {
      ownerRole: "crossengin_tenant_schemas",
    });
    const all = cap.sql();
    const begin = all.indexOf("BEGIN");
    // SET LOCAL, so the role ends with the transaction and cannot leak onto a pooled connection.
    expect(all[begin + 1]).toBe('SET LOCAL ROLE "crossengin_tenant_schemas"');
    expect(all.indexOf('SET LOCAL ROLE "crossengin_tenant_schemas"')).toBeLessThan(
      all.findIndex((s) => s.startsWith("CREATE SCHEMA")),
    );
  });

  it("grants the session role what the store issues, after every table and index, inside the transaction", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
      {
        ownerRole: "crossengin_tenant_schemas",
      },
    );
    const all = cap.sql();
    const grants = tenantSchemaServingGrants(SCHEMA);
    expect(grants).toEqual([
      `GRANT USAGE ON SCHEMA "${SCHEMA}" TO SESSION_USER;`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${SCHEMA}" TO SESSION_USER;`,
    ]);
    const first = all.indexOf(grants[0] ?? "");
    expect(first).toBeGreaterThan(all.findIndex((s) => s.includes("CREATE POLICY")));
    expect(first).toBeLessThan(all.indexOf("COMMIT"));
    expect(all.indexOf(grants[1] ?? "")).toBe(first + 1);
    // What ran is what an operator reads back, so the grants are in it.
    expect(result.statements.slice(-2)).toEqual(grants);
  });

  it("issues neither the role change nor the grants without one — the serving role owns, as before", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]));
    expect(cap.sql().some((s) => s.startsWith("SET LOCAL ROLE"))).toBe(false);
    expect(cap.sql().some((s) => s.includes("TO SESSION_USER"))).toBe(false);
  });

  it("refuses an owner name it would have to quote into nonsense, before any statement", async () => {
    const cap = capturePg();
    await expect(
      applyTenantManifestSchema(cap.conn, TENANT, manifestOf([ACCOUNT]), { ownerRole: 'x"; DROP' }),
    ).rejects.toThrow();
    expect(cap.sql()).toEqual([]);
  });
});

// ADR-0557: an industry-pack assignment creates the company's schema inside the transaction that
// records it, so a refusal anywhere in that transaction leaves no schema behind. The two halves below
// are what make that possible: one outside any transaction that creates nothing, and one inside the
// caller's that creates everything and hands the session role back.
describe("prepareTenantManifestSchema / applyTenantManifestSchemaWithin (ADR-0557)", () => {
  const OWNER = { ownerRole: "crossengin_tenant_schemas" } as const;

  it("prepare installs the extensions and creates nothing in the tenant's schema", async () => {
    const cap = capturePg();
    const refused = await prepareTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
      OWNER,
    );
    expect(refused).toBeNull();
    const all = cap.sql();
    expect(all.some((s) => s.startsWith("CREATE EXTENSION"))).toBe(true);
    expect(all.some((s) => s.includes(SCHEMA))).toBe(false);
    expect(all).not.toContain("BEGIN");
  });

  it("prepare answers a manifest the store cannot plan as a refusal, having issued nothing", async () => {
    const cap = capturePg();
    const timed = manifestOf([
      { name: "Job", fields: [{ name: "every", type: { kind: "duration" } }] },
    ]);
    const refused = await prepareTenantManifestSchema(cap.conn, TENANT, timed);
    expect(refused?.applied).toBe(false);
    expect(refused?.changes.map((c) => c.kind)).toEqual(["unservable_field_type"]);
    expect(cap.sql()).toEqual([]);
  });

  it("within opens no transaction and installs no extension: both are the caller's", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchemaWithin(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(true);
    const all = cap.sql();
    expect(all).not.toContain("BEGIN");
    expect(all).not.toContain("COMMIT");
    expect(all.some((s) => s.startsWith("CREATE EXTENSION"))).toBe(false);
    expect(all.some((s) => s.startsWith(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`))).toBe(true);
  });

  it("within hands the session role back after the owner's DDL, so the caller's next statement is not the owner's", async () => {
    const cap = capturePg();
    await applyTenantManifestSchemaWithin(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
      OWNER,
    );
    const all = cap.sql();
    expect(all[0]).toBe('SET LOCAL ROLE "crossengin_tenant_schemas"');
    // Last, after the grants the session role needs to serve what the owner created.
    expect(all.at(-1)).toBe("SET LOCAL ROLE NONE");
    expect(all.indexOf("SET LOCAL ROLE NONE")).toBeGreaterThan(
      all.indexOf(tenantSchemaServingGrants(SCHEMA)[1] ?? ""),
    );
  });

  it("within hands the role back on a blocking refusal too, which it answers rather than throws", async () => {
    const drifted = TICKET_LIVE.map((r) =>
      r["column_name"] === "subject" ? { ...r, formatted_type: "integer" } : r,
    );
    const cap = capturePg(drifted);
    const result = await applyTenantManifestSchemaWithin(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
      OWNER,
    );
    expect(result.applied).toBe(false);
    expect(cap.sql().at(-1)).toBe("SET LOCAL ROLE NONE");
  });

  it("within issues no role change without an owner, and a transaction it opened still issues none", async () => {
    const within = capturePg();
    await applyTenantManifestSchemaWithin(within.conn, TENANT, manifestOf([ACCOUNT]));
    expect(within.sql().some((s) => s.startsWith("SET LOCAL ROLE"))).toBe(false);
    // The self-contained form ends the role with its own commit, so it never says NONE.
    const own = capturePg();
    await applyTenantManifestSchema(own.conn, TENANT, manifestOf([ACCOUNT]), OWNER);
    expect(own.sql()).not.toContain("SET LOCAL ROLE NONE");
  });

  it("applies the same statements either way, so the two forms cannot drift apart", async () => {
    const manifest = manifestOf([TICKET, ACCOUNT], [RELATION]);
    const own = await applyTenantManifestSchema(capturePg().conn, TENANT, manifest, OWNER);
    const within = await applyTenantManifestSchemaWithin(capturePg().conn, TENANT, manifest, OWNER);
    expect(within.statements).toEqual(own.statements);
  });
});

describe("applyTenantManifestSchema — declared uniqueness", () => {
  const PRODUCT: Entity = {
    name: "Product",
    fields: [
      { name: "sku", type: { kind: "text" }, required: true, unique: true },
      { name: "code", type: { kind: "text" }, unique: true },
      { name: "price", type: { kind: "decimal", precision: 12, scale: 2 } },
    ],
  } as unknown as Entity;

  const SECRET: Entity = {
    name: "Secret",
    fields: [{ name: "mrn", type: { kind: "text" }, classification: "phi", unique: true }],
  } as unknown as Entity;

  const DUPLICATES = Object.assign(new Error('could not create unique index "product_sku_uniq"'), {
    code: "23505",
    detail: "Key (tenant_id, sku)=(…, SKU-1) is duplicated.",
  });

  /** Fails whichever unique index is on `column`, leaving every other statement alone. */
  function failUniqueOn(column: string): (sql: string) => Error | null {
    return (sql) =>
      sql.startsWith("CREATE UNIQUE INDEX") && sql.includes(`"${column}"`) ? DUPLICATES : null;
  }

  const uniqueIndexes = (cap: Captured): string[] =>
    cap.sql().filter((s) => s.startsWith("CREATE UNIQUE INDEX"));

  it("issues a tenant-scoped unique index per declared unique field", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    expect(result.applied).toBe(true);
    expect(result.statements).toContain(
      `CREATE UNIQUE INDEX IF NOT EXISTS "product_sku_uniq" ON "${SCHEMA}"."product" ("tenant_id", "sku");`,
    );
    expect(uniqueIndexes(cap)).toHaveLength(2); // sku and code; price declares none
  });

  it("issues them after every schema statement, so an index can be on a just-added column", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    const all = cap.sql();
    // The real ordering constraint is `ADD COLUMN IF NOT EXISTS`, not `CREATE TABLE`: a unique
    // field added by a later manifest gets its column from the additive pass, so an index issued
    // before that pass would name a column that does not exist yet.
    const lastAddColumn = all.map((s) => s.includes("ADD COLUMN")).lastIndexOf(true);
    const lastPolicy = all.map((s) => s.includes("CREATE POLICY")).lastIndexOf(true);
    const firstUnique = all.findIndex((s) => s.startsWith("CREATE UNIQUE INDEX"));
    expect(lastAddColumn).toBeGreaterThanOrEqual(0);
    expect(firstUnique).toBeGreaterThan(lastAddColumn);
    expect(firstUnique).toBeGreaterThan(lastPolicy);
    expect(firstUnique).toBeLessThan(all.indexOf("COMMIT"));
  });

  it("wraps each index in its own savepoint and releases it when it succeeds", async () => {
    const cap = capturePg();
    await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    const all = cap.sql();
    const first = all.findIndex((s) => s.startsWith("CREATE UNIQUE INDEX"));
    expect(all[first - 1]).toMatch(/^SAVEPOINT /);
    expect(all[first + 1]).toMatch(/^RELEASE SAVEPOINT /);
    // One savepoint per index, never one around the batch: a batch savepoint would roll the
    // successful indexes back along with the refused one.
    expect(all.filter((s) => s.startsWith("SAVEPOINT "))).toHaveLength(2);
    expect(all.filter((s) => s.startsWith("ROLLBACK TO SAVEPOINT"))).toHaveLength(0);
  });

  it("reports a refused index instead of rejecting, and still applies", async () => {
    const cap = capturePg([], failUniqueOn("sku"));
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    expect(result.applied).toBe(true);
    expect(result.uniqueIndexRefusals).toHaveLength(1);
    expect(result.uniqueIndexRefusals[0]?.entity).toBe("Product");
    expect(result.uniqueIndexRefusals[0]?.sql).toContain('"product_sku_uniq"');
    expect(result.uniqueIndexRefusals[0]?.detail).toContain("could not create unique index");
    expect(result.uniqueIndexRefusals[0]?.field).toBe("sku");
    expect(result.uniqueIndexRefusals[0]?.cause).toBe("duplicates");
  });

  it("calls a lock or statement timeout timed_out and anything else other, never duplicates", async () => {
    // ADR-0474: every refusal used to be reported as duplicates, so an operator told to deduplicate
    // a table that holds none. The cause comes from the SQLSTATE and only `23505` is duplicates.
    const raising = (err: unknown) => (sql: string) =>
      sql.startsWith("CREATE UNIQUE INDEX") && sql.includes('"sku"') ? (err as Error) : null;
    const lock = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
    });
    const stmt = Object.assign(new Error("canceling statement due to statement timeout"), {
      code: "57014",
    });
    const other = Object.assign(new Error("permission denied for table product"), {
      code: "42501",
    });
    for (const [err, cause] of [
      [lock, "timed_out"],
      [stmt, "timed_out"],
      [other, "other"],
    ] as const) {
      const cap = capturePg([], raising(err));
      const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
      expect(result.uniqueIndexRefusals.map((r) => [r.field, r.cause])).toEqual([["sku", cause]]);
    }
  });

  it("rolls back to the savepoint, so the refusal does not abort the transaction", async () => {
    const cap = capturePg([], failUniqueOn("sku"));
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    const all = cap.sql();
    // The fake models a real transaction's `25P02`, so without the rollback every later statement
    // — including the COMMIT — would have raised and this application would have been a total
    // failure reported as a refusal. Reaching COMMIT *is* the assertion.
    expect(all.filter((s) => s.startsWith("ROLLBACK TO SAVEPOINT"))).toHaveLength(1);
    expect(all).toContain("COMMIT");
    expect(result.uniqueIndexRefusals[0]?.detail).not.toContain("transaction is aborted");
  });

  it("still attempts the next index after one is refused", async () => {
    const cap = capturePg([], failUniqueOn("sku"));
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    // ADR-0295's continue-past-a-failure rule: one field's duplicates must not cost another field
    // the guarantee it could have had.
    expect(uniqueIndexes(cap)).toHaveLength(2);
    expect(result.statements.join("\n")).toContain('"product_code_uniq"');
    expect(result.uniqueIndexRefusals.map((r) => r.sql.includes('"product_code_uniq"'))).toEqual([
      false,
    ]);
  });

  it("keeps a refused statement out of `statements` and in the refusal, which is what ran", async () => {
    const cap = capturePg([], failUniqueOn("sku"));
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    // `statements` is a record of what executed, so pasting it cannot re-run a statement already
    // known to raise — and the text an operator needs most is in the refusal, labelled as failed.
    expect(result.statements.join("\n")).not.toContain('"product_sku_uniq"');
    expect(result.uniqueIndexRefusals[0]?.sql).toContain("CREATE UNIQUE INDEX");
  });

  it("reports a non-Error throw rather than losing it", async () => {
    const cap = capturePg([], (sql) =>
      sql.startsWith("CREATE UNIQUE INDEX") ? ("deadlock" as unknown as Error) : null,
    );
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([PRODUCT]));
    expect(result.applied).toBe(true);
    expect(result.uniqueIndexRefusals.map((r) => r.detail)).toEqual(["deadlock", "deadlock"]);
  });

  it("emits no index for an encrypted unique field, converging with the emitter", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(cap.conn, TENANT, manifestOf([SECRET]));
    // `pgp_sym_encrypt` is non-deterministic, so a UNIQUE over ciphertext never fires; the applier
    // must not emit one here either, or a tenant schema would carry a constraint that cannot work.
    expect(uniqueIndexes(cap)).toEqual([]);
    expect(result.uniqueIndexRefusals).toEqual([]);
  });

  it("issues none and reports none for a manifest declaring no unique field", async () => {
    const cap = capturePg();
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(true);
    expect(uniqueIndexes(cap)).toEqual([]);
    expect(cap.sql().filter((s) => s.startsWith("SAVEPOINT "))).toEqual([]);
    // `[]` is the claim, not an absence: the field is required, so a reader can tell "every
    // declared uniqueness landed" from "nobody looked".
    expect(result.uniqueIndexRefusals).toEqual([]);
  });

  it("reports no refusal on a blocking change, because nothing ran", async () => {
    const drifted = TICKET_LIVE.map((r) =>
      r["column_name"] === "subject" ? { ...r, formatted_type: "integer" } : r,
    );
    const cap = capturePg(drifted);
    const result = await applyTenantManifestSchema(
      cap.conn,
      TENANT,
      manifestOf([TICKET, ACCOUNT], [RELATION]),
    );
    expect(result.applied).toBe(false);
    expect(result.uniqueIndexRefusals).toEqual([]);
    expect(uniqueIndexes(cap)).toEqual([]);
  });

  it("is idempotent across runs: the same indexes, all IF NOT EXISTS", async () => {
    const a = await applyTenantManifestSchema(capturePg().conn, TENANT, manifestOf([PRODUCT]));
    const b = await applyTenantManifestSchema(capturePg().conn, TENANT, manifestOf([PRODUCT]));
    expect(b.statements).toEqual(a.statements);
    for (const stmt of b.statements.filter((s) => s.startsWith("CREATE UNIQUE INDEX"))) {
      expect(stmt).toContain("IF NOT EXISTS");
    }
  });
});

describe("applyTenantManifestSchema — a field type with no wire form", () => {
  it("refuses the application instead of throwing, so the registry can degrade", async () => {
    const cap = capturePg();
    const manifest = {
      entities: [{ name: "Span", fields: [{ name: "elapsed", type: { kind: "duration" } }] }],
    } as unknown as Manifest;
    // A tenant's *authored* manifest arrives at runtime, and `TenantColumnStoreRegistry` is built
    // to degrade a refused application to the JSONB fallback (ADR-0314) — it cannot degrade an
    // exception. A deployment's own pack manifest still throws at boot, through
    // `ColumnMappedEntityStore`'s constructor, which is where a configuration error belongs.
    const application = await applyTenantManifestSchema(cap.conn, TENANT, manifest);
    expect(application.applied).toBe(false);
    expect(application.statements).toEqual([]);
    expect(application.changes).toEqual([
      {
        kind: "unservable_field_type",
        table: "Span",
        column: "elapsed",
        detail: "a 'duration' field has no decided wire type",
        blocking: true,
        sql: null,
      },
    ]);
  });

  it("refuses before it opens a transaction or touches the schema", async () => {
    const cap = capturePg();
    const manifest = {
      entities: [{ name: "Span", fields: [{ name: "elapsed", type: { kind: "duration" } }] }],
    } as unknown as Manifest;
    await applyTenantManifestSchema(cap.conn, TENANT, manifest);
    // Not even `CREATE SCHEMA IF NOT EXISTS`: the refusal is decided from the manifest alone, so a
    // manifest that can never be served leaves no schema behind to be cleaned up.
    expect(cap.calls.map((c) => c.sql).filter((s) => !s.includes("set_config"))).toEqual([]);
  });

  it("still propagates an error that is not a wire-form refusal", async () => {
    const cap = capturePg();
    const manifest = { entities: [{ name: "Span", fields: [] }] } as unknown as Manifest;
    // The catch is narrowed to `UndecidedColumnTypeError`; an invalid schema name is a programming
    // error and must not read as "this tenant's manifest needs a human".
    await expect(
      applyTenantManifestSchema(cap.conn, TENANT, manifest, { schema: "Not A Schema" }),
    ).rejects.toThrow(/invalid tenant schema name/);
  });
});
