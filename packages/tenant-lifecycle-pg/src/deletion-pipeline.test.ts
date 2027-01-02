import type { PgConnection } from "@crossengin/kernel-pg";
import {
  PIPELINE_ERASES_UNCONDITIONALLY,
  SELF_EXEMPTION_BY_DISPOSITION,
  readRecordStorage,
  tenantWideErasureRefusal,
  verifyTombstoneHashes,
  type DeletionAttestation,
  type DeletionCapabilities,
  type TombstoneRecordStorageDeclaration,
} from "@crossengin/tenant-lifecycle";
import { describe, expect, it } from "vitest";

import {
  DeletionPipelineAborted,
  PIPELINE_PERFORMED_SUBSYSTEMS,
  PIPELINE_REFUSAL_STAGES,
  deleteTenantAtomically,
  isAnchoredByChain,
  type BootSchemaDeletionInput,
  type ObjectStorageEraser,
  type ObjectStorageErasure,
  type SchemaEraserWithin,
} from "./deletion-pipeline.js";
import { deletionRefusalDisposition } from "./deletion-retry.js";
import { PostgresLifecycleEventStore } from "./lifecycle-event-store.js";
import { RETAINED_SHARED_TABLES, type BootSchemaErasureTarget } from "./shared-table-erasure.js";
import { PostgresTombstoneStore, type TombstoneAnchorer } from "./tombstone-store.js";

const TENANT = "3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8";
const AT = "2026-10-03T13:00:00.000Z";
const ENTRY_HASH = "d".repeat(64);
const ALICE = "alice@example.test";
const BOB = "bob@example.test";

/** Both subsystems this pipeline performs are declared, because `absent` is now refused for them. */
const CAPABILITIES: DeletionCapabilities = {
  tenant_schema: "erases",
  shared_tables: "erases",
  object_storage: "absent",
  backups: "absent",
  search_indexes: "absent",
  caches: "absent",
};

/**
 * What a `--store pg-columns` deployment declares about where it keeps the tenant's own records
 * (ADR-0351) — and **without** `relationCount`, which is the whole shape of the seam: the pipeline
 * derives the figure from the target list, so the number the v4 bytes commit to and the number of
 * relations the erasure was handed cannot disagree.
 *
 * One shared value so the addition reads as one decision, and so a test varying the model is
 * visibly varying it.
 */
const BOOT_RECORD_STORAGE: Omit<TombstoneRecordStorageDeclaration, "relationCount"> = {
  model: "typed_tables",
  schema: "public",
};

const RELATION_RE = /"([a-z_]+)"\."([a-z_]+)"/;

function relationOf(sql: string): string {
  const match = RELATION_RE.exec(sql);
  return match === null ? "" : `${match[1] ?? ""}.${match[2] ?? ""}`;
}

interface Harness {
  readonly conn: PgConnection;
  readonly store: PostgresTombstoneStore;
  readonly erase: SchemaEraserWithin;
  readonly sql: () => string[];
  readonly calls: { sql: string; params: readonly unknown[] }[];
}

function harness(
  erasureOver: Partial<Awaited<ReturnType<SchemaEraserWithin>>> = {},
  opts: {
    readonly insertThrows?: boolean;
    readonly eraseThrows?: boolean;
    /** Qualified shared table → rows the tenant holds there. */
    readonly sharedRows?: Readonly<Record<string, number>>;
    /** Qualified names the shared probe reports `row_security_active` for. */
    readonly confined?: readonly string[];
    /**
     * Qualified names the probe reports **no** `tenant_id` column for. Everything else answers
     * `scoped: true`, because the probe reads anything short of an affirmative yes as absent — so a
     * fake omitting the column refuses every target and asserts nothing about the real statement.
     */
    readonly unscoped?: readonly string[];
    /**
     * Qualified names the boot-schema census finds in the schemas the targets name — i.e. tables
     * this emitter plainly created. Anything here the target list does not claim is undeclared.
     */
    readonly bootSchemaCensus?: readonly string[];
    /**
     * Qualified table → rows a `count(*)` still sees. Drives both passes: the confirm-absence check
     * over the erasable tables (where a non-zero throws) and the statutory census (where a non-zero
     * is the retention being claimed).
     */
    readonly remaining?: Readonly<Record<string, number>>;
    /** Qualified table → the distinct obligation-column values the tenant still holds (ADR-0538). */
    readonly kinds?: Readonly<Record<string, readonly string[]>>;
    /**
     * What `meta.tenants.status` holds, for the lifecycle event's `fromState`. `null` means the row
     * is absent, which is the refusal rather than a substituted state.
     */
    readonly tenantStatus?: string | null;
    readonly lifecycleInsertThrows?: boolean;
    /** The company's members, read before the erasure (ADR-0610). */
    readonly members?: readonly string[];
    /** Of those, the ones holding a membership row in another company after the erasure. */
    readonly membersElsewhere?: readonly string[];
    /** Users whose `DELETE` a retained reference refuses `23503`, so they are anonymised. */
    readonly referencedUsers?: readonly string[];
    /** Phone-verification rows the identity step deletes. */
    readonly phoneRows?: number;
    /** `schema.table[.column] (PRIVILEGE)` the pipeline's privilege probe reports ungranted. */
    readonly ungranted?: readonly string[];
    /** Whether `meta.tenants` holds the company row the pipeline locks; true by default. */
    readonly tenantRow?: boolean;
  } = {},
): Harness {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      if (
        opts.lifecycleInsertThrows === true &&
        sql.startsWith("INSERT INTO") &&
        sql.includes("tenant_lifecycle_events")
      ) {
        throw new Error("lifecycle insert exploded");
      }
      if (opts.insertThrows === true && sql.startsWith("INSERT INTO")) {
        throw new Error("insert exploded");
      }
      if (sql.includes("AS q(table_name, privilege, column_name)")) {
        const schema = String(params?.[0] ?? "");
        const tables = (params?.[1] ?? []) as readonly string[];
        const privileges = (params?.[2] ?? []) as readonly string[];
        const columns = (params?.[3] ?? []) as readonly (string | null)[];
        const rows = tables.map((table, i) => {
          const column = columns[i] ?? null;
          const name = `${schema}.${table}${column === null ? "" : `.${column}`} (${privileges[i] ?? ""})`;
          return {
            table_name: table,
            privilege: privileges[i],
            column_name: column,
            present: true,
            granted: !(opts.ungranted ?? []).includes(name),
          };
        });
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith("SELECT id FROM meta.tenants")) {
        return opts.tenantRow === false
          ? { rows: [], rowCount: 0 }
          : { rows: [{ id: TENANT }], rowCount: 1 };
      }
      if (sql.startsWith("UPDATE meta.tenants SET status = 'deleted'")) {
        return opts.tenantRow === false
          ? { rows: [], rowCount: 0 }
          : { rows: [{ id: TENANT }], rowCount: 1 };
      }
      if (
        sql.startsWith("SELECT DISTINCT user_id FROM meta.user_tenant_membership WHERE tenant_id")
      ) {
        const rows = (opts.members ?? []).map((user_id) => ({ user_id }));
        return { rows, rowCount: rows.length };
      }
      if (
        sql.startsWith("SELECT DISTINCT user_id FROM meta.user_tenant_membership WHERE user_id")
      ) {
        const asked = (params?.[0] ?? []) as readonly string[];
        const rows = (opts.membersElsewhere ?? [])
          .filter((u) => asked.includes(u))
          .map((user_id) => ({ user_id }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith("SELECT id FROM meta.users")) {
        const asked = (params?.[0] ?? []) as readonly string[];
        return { rows: asked.map((id) => ({ id })), rowCount: asked.length };
      }
      if (sql.startsWith("WITH d AS (DELETE FROM meta.user_phone_verifications")) {
        return { rows: [{ n: opts.phoneRows ?? 0 }], rowCount: 1 };
      }
      if (sql.startsWith("WITH d AS (DELETE FROM meta.users")) {
        if ((opts.referencedUsers ?? []).includes(String(params?.[0]))) {
          throw Object.assign(new Error("update or delete violates foreign key"), {
            code: "23503",
          });
        }
        return { rows: [{ n: 1 }], rowCount: 1 };
      }
      if (sql.startsWith("UPDATE meta.users SET email")) {
        return { rows: [{ id: params?.[0] }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT status FROM")) {
        const status = opts.tenantStatus;
        return status === undefined || status === null
          ? { rows: [], rowCount: 0 }
          : { rows: [{ status }], rowCount: 1 };
      }
      if (sql.includes("row_security_active")) {
        // Keyed on `schema.table`, because the target list spans the platform's schema and the one
        // the boot manifest's entity tables are served from.
        const probed = String(params?.[0] ?? "");
        const requested = (params?.[1] ?? []) as readonly string[];
        const rows = requested.map((name) => ({
          table_name: name,
          confined: (opts.confined ?? []).includes(`${probed}.${name}`),
          scoped: !(opts.unscoped ?? []).includes(`${probed}.${name}`),
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("p.polname = c.relname")) {
        const schemas = (params?.[0] ?? []) as readonly string[];
        const rows = (opts.bootSchemaCensus ?? [])
          .filter((q) => schemas.some((s) => q.startsWith(`${s}.`)))
          .map((qualified) => ({ qualified }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith("WITH deleted AS (DELETE FROM")) {
        const n = opts.sharedRows?.[relationOf(sql)] ?? 0;
        return { rows: [{ n, bytes: n * 100 }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT count(*) AS n FROM")) {
        return { rows: [{ n: opts.remaining?.[relationOf(sql)] ?? 0 }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT DISTINCT")) {
        const kinds = opts.kinds?.[relationOf(sql)] ?? [];
        return { rows: kinds.map((v) => ({ v })), rowCount: kinds.length };
      }
      return { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      calls.push({ sql: "BEGIN", params: [] });
      try {
        const out = await fn(conn);
        calls.push({ sql: "COMMIT", params: [] });
        return out;
      } catch (err) {
        calls.push({ sql: "ROLLBACK", params: [] });
        throw err;
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  const anchorer: TombstoneAnchorer = {
    appendWithin: async (tx, input) => {
      await tx.query("-- chain append", [input.payload]);
      return { sequenceNumber: 42, entryHash: ENTRY_HASH };
    },
  };
  const erase: SchemaEraserWithin = async (tx) => {
    if (opts.eraseThrows === true) throw new Error("drop exploded");
    await tx.query('DROP SCHEMA "t_abc" CASCADE;');
    return {
      schema: "t_abc",
      erased: true,
      alreadyAbsent: false,
      refusals: [],
      erasedRelations: [
        { table: "account", rowCount: 1, storageBytes: 32768 },
        { table: "invoice", rowCount: 25, storageBytes: 32768 },
      ],
      rowCount: 26,
      storageBytes: 65536,
      erasedAt: AT,
      ...erasureOver,
    };
  };
  return {
    conn,
    store: new PostgresTombstoneStore(conn, anchorer),
    erase,
    calls,
    sql: () => calls.map((c) => c.sql),
  };
}

function inputOf(
  over: Partial<Parameters<typeof deleteTenantAtomically>[3]> = {},
): Parameters<typeof deleteTenantAtomically>[3] {
  return {
    tenantId: TENANT,
    tombstoneId: "tomb_pipeline0001",
    kind: "tenant_deletion",
    executedBy: ALICE,
    approvedBy: BOB,
    capabilities: CAPABILITIES,
    clock: () => new Date(AT),
    // Empty by default, so every pre-ADR-0350 assertion below pins exactly what it pinned. Empty is
    // what a `--store pg` deployment passes: its entity records are the catalogued
    // `meta.operate_entity_records`, which the shared erasure already reaches.
    bootSchema: bootSchemaOf([]),
    ...over,
  };
}

/**
 * The seam as one object, so a call site naming targets does not restate the cycle verdict.
 *
 * The three travel together because most of the pairings that can be formed apart are silently
 * wrong, and a helper defaulting the other two is the test-side version of that: no call site below
 * can accidentally omit the verdict and have the pipeline read `undefined` as "an order exists", or
 * omit the declaration and have the assembler refuse for a reason the test was not about.
 */
function bootSchemaOf(
  targets: readonly BootSchemaErasureTarget[],
  blockingCycle: readonly string[] = [],
  recordStorage: Omit<TombstoneRecordStorageDeclaration, "relationCount"> = BOOT_RECORD_STORAGE,
): BootSchemaDeletionInput {
  return { targets, blockingCycle, recordStorage };
}

const SHARED_ROWS = { "meta.operate_entity_records": 7, "meta.operate_sequences": 2 } as const;

/** What a `--store pg-columns` boot manifest hands over, join table first. */
const BOOT_TARGETS = [
  { schema: "public", table: "encounter" },
  { schema: "public", table: "patient" },
] as const;

describe("deleteTenantAtomically", () => {
  it("erases shared rows and the schema, attests, assembles, anchors and stores in ONE transaction", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    const order = h.sql();
    // One BEGIN: every destructive statement, the chain append and the insert share it, so the data
    // and its proof cannot disagree.
    expect(order.filter((s) => s === "BEGIN")).toHaveLength(1);
    const begin = order.indexOf("BEGIN");
    const probe = order.findIndex((s) => s.includes("row_security_active"));
    const sharedDelete = order.findIndex((s) => s.startsWith("WITH deleted AS (DELETE FROM"));
    const drop = order.findIndex((s) => s.startsWith("DROP SCHEMA"));
    const append = order.indexOf("-- chain append");
    const insert = order.findIndex((s) => s.startsWith("INSERT INTO"));
    const commit = order.indexOf("COMMIT");
    expect(begin).toBeLessThan(probe);
    expect(probe).toBeLessThan(sharedDelete);
    // The shared erasure runs first: all of its refusals land before it writes anything, which is
    // what keeps "a returned refusal means nothing was destroyed" true for both erasures.
    expect(sharedDelete).toBeLessThan(drop);
    expect(drop).toBeLessThan(append);
    expect(append).toBeLessThan(insert);
    expect(insert).toBeLessThan(commit);
  });

  it("never deletes from a retained table", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    for (const retained of RETAINED_SHARED_TABLES) {
      expect(h.sql().some((s) => s.includes(`DELETE FROM "meta"."${retained}"`))).toBe(false);
    }
  });

  it("produces a record anchored by the chain, not by the placeholder", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.anchors).toEqual([
      { kind: "internal_audit_log", reference: ENTRY_HASH, anchoredAt: AT },
    ]);
    expect(JSON.stringify(out.stored.record.anchors)).not.toContain("pending-chain-append");
    expect(isAnchoredByChain(out.stored)).toBe(true);
    expect(verifyTombstoneHashes(out.stored.record)).toEqual({
      contentManifestOk: true,
      proofOk: true,
    });
  });

  it("declares the subsystems it performs, derived from the attesters it actually has", () => {
    expect([...PIPELINE_PERFORMED_SUBSYSTEMS]).toEqual(["tenant_schema", "shared_tables"]);
  });

  it("refuses a caller's tenant_schema attestation rather than silently dropping it", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const lie: DeletionAttestation = {
      subsystem: "tenant_schema",
      outcome: "erased",
      scope: { schemas: ["t_abc"], tables: ["t_abc.account"], rowCount: 1, storageBytes: 1 },
      attestedBy: "a-caller-who-guessed",
      attestedAt: AT,
    };
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ attestations: [lie] }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals).toEqual([
      {
        stage: "input",
        reason: "performed_subsystem_attested",
        detail: expect.stringContaining("tenant_schema") as unknown as string,
      },
    ]);
    // Settled before the transaction opened, so not a single statement ran.
    expect(h.calls).toEqual([]);
  });

  it("refuses a caller's shared_tables attestation — the subsystem that had no protection at all", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const claim: DeletionAttestation = {
      subsystem: "shared_tables",
      outcome: "erased",
      scope: { tables: ["meta.operate_entity_records"], rowCount: 1, storageBytes: 1 },
      attestedBy: "a-caller-who-declared-erases",
      attestedAt: AT,
    };
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ attestations: [claim] }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.reason)).toEqual(["performed_subsystem_attested"]);
    expect(h.calls).toEqual([]);
  });

  it("refuses a declaration that calls a performed subsystem present_not_erased, at the input stage", async () => {
    // The half-widened predicate. This check was `capabilities[subsystem] !== "absent"`, written
    // when `absent` was the only self-exempting disposition — so the fourth one passed it and the
    // refusal moved to `assemble`, where the assembler re-parses the declaration and refuses it for
    // the same reason. Never a hole, and a stage regression is not nothing: the input stage is
    // settled before the transaction opens, so a refusal there costs no statement and no lock, and
    // `inputRefusals`' own doc claims both.
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ capabilities: { ...CAPABILITIES, tenant_schema: "present_not_erased" } }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.stage)).toEqual(["input"]);
    expect(out.refusals.map((r) => r.reason)).toEqual(["performed_subsystem_self_exempted"]);
    // The claim clause comes from the contracts map, so this sentence and the schema's parse issue
    // cannot disagree about what the disposition asserts.
    expect(out.refusals[0]?.detail).toContain(
      SELF_EXEMPTION_BY_DISPOSITION.present_not_erased ?? "",
    );
    expect(h.calls).toEqual([]);
  });

  it("settles the whole 2 × 2 at the input stage, so neither half can be the wired one", async () => {
    // Two performed subsystems against two self-exempting dispositions. The defect was one cell of
    // four reaching a different stage, so asserting a cell is what let three pass for one.
    for (const subsystem of PIPELINE_PERFORMED_SUBSYSTEMS) {
      for (const disposition of ["absent", "present_not_erased"] as const) {
        const h = harness({}, { sharedRows: SHARED_ROWS });
        const out = await deleteTenantAtomically(
          h.conn,
          h.store,
          h.erase,
          inputOf({ capabilities: { ...CAPABILITIES, [subsystem]: disposition } }),
        );
        const label = `${subsystem}=${disposition}`;
        expect(out.ok, label).toBe(false);
        if (out.ok) continue;
        expect(
          out.refusals.map((r) => r.stage),
          label,
        ).toEqual(["input"]);
        expect(
          out.refusals.map((r) => r.reason),
          label,
        ).toEqual(["performed_subsystem_self_exempted"]);
        // Nothing ran: the whole claim `inputRefusals` makes about itself.
        expect(h.calls, label).toEqual([]);
      }
    }
  });

  it("refuses a kind a tenant-wide erasure cannot perform, before a statement runs", async () => {
    // The live defect: the asynchronous runner hardcoded this kind, so every verified Article 17
    // request destroyed the whole tenant under a signed proof saying one person's data was erased.
    // Nothing could catch it downstream — the kind's only refinement is that it reference a
    // deletion request, which it did, so the proof parsed, verified and anchored.
    for (const kind of [
      "data_subject_erasure",
      "user_deletion",
      "abandoned_export_purge",
    ] as const) {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf({ kind }));
      expect(out.ok, kind).toBe(false);
      if (out.ok) continue;
      expect(
        out.refusals.map((r) => r.stage),
        kind,
      ).toEqual(["input"]);
      expect(
        out.refusals.map((r) => r.reason),
        kind,
      ).toEqual(["kind_claims_a_narrower_subject"]);
      // The sentence comes from the contracts map, so the refusal and the contract cannot
      // disagree about why the claim is wrong.
      expect(out.refusals[0]?.detail, kind).toContain(tenantWideErasureRefusal(kind) ?? "");
      // Returned, not thrown, and before the transaction opened — which is what makes it
      // deterministic for the runner, which files a return as `rejected` and strands a throw.
      expect(h.calls, kind).toEqual([]);
    }
  });

  it("admits both kinds a tenant-wide erasure does perform", async () => {
    // The complement, so the refusal above cannot be a blanket one: a fence that refused every
    // kind would pass the test above and break every deletion.
    for (const kind of ["tenant_deletion", "scheduled_purge"] as const) {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf({ kind }));
      expect(out.ok, kind).toBe(true);
    }
  });

  it("refuses a subject named on a tenant-wide erasure — the wrong fix for the refusal above", async () => {
    // Nobody passes this field today. It is fenced because it is the shape a future reader reaches
    // for on seeing `subjectIdentifier?` unsupplied: naming a subject on a proof whose scope is
    // every table would make the record read as a per-subject erasure that *verifies*, where the
    // unlabelled one at least lets a reader see that scope and claim disagree (ADR-0337).
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ kind: "tenant_deletion", subjectIdentifier: "subject-42" }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.stage)).toEqual(["input"]);
    expect(out.refusals.map((r) => r.reason)).toEqual(["subject_named_on_a_tenant_wide_erasure"]);
    // It must not echo the subject it refused: the value is a data subject's identifier and the
    // refusal reaches a log line and an HTTP body (ADR-0373's rule for `unreadableDetail`).
    expect(out.refusals[0]?.detail).not.toContain("subject-42");
    expect(h.calls).toEqual([]);
  });

  it("names the performed subsystems the same way the contracts package does", () => {
    // The fence across the cycle: `PIPELINE_ERASES_UNCONDITIONALLY` is a second hand-written spelling
    // of this derivation, in the package the pipeline imports, so it cannot read the derivation and
    // nothing but a test on this side can compare them. Same relationship `pg-column-coverage.ts`
    // has to `META_TABLES` (ADR-0333).
    const declaredPerformed = Object.entries(PIPELINE_ERASES_UNCONDITIONALLY)
      .filter(([, because]) => because !== null)
      .map(([subsystem]) => subsystem);
    expect([...declaredPerformed].sort()).toEqual([...PIPELINE_PERFORMED_SUBSYSTEMS].sort());
  });

  it("refuses a declaration that calls a performed subsystem absent", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ capabilities: { ...CAPABILITIES, shared_tables: "absent" } }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    // The pipeline erases it whatever the declaration says, so a proof silent about it would be
    // ADR-0317's defect with a configuration file in front of it.
    expect(out.refusals).toEqual([
      {
        stage: "input",
        reason: "performed_subsystem_self_exempted",
        detail: expect.stringContaining("shared_tables") as unknown as string,
      },
    ]);
    expect(h.calls).toEqual([]);
  });

  it("measures both scopes from its own erasures", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // 26 from the tenant's own schema plus 9 from the shared tables, and the table list carries both
    // provenances without either subsystem naming the other's.
    expect(out.stored.record.scope.rowCount).toBe(35);
    expect(out.stored.record.scope.schemas).toEqual(["t_abc"]);
    expect(out.stored.record.scope.tables).toEqual([
      "meta.operate_entity_records",
      "meta.operate_sequences",
      "t_abc.account",
      "t_abc.invoice",
    ]);
  });

  it("attests shared_tables with the rows it actually deleted", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shared = out.stored.attestations.find((a) => a.subsystem === "shared_tables");
    expect(shared?.outcome).toBe("erased");
    expect(shared?.scope).toEqual({
      // Deletion order — reverse catalog order — which is the order they were destroyed in. The
      // record's own `scope.tables` is sorted, because `composeDeletionScope` sorts it.
      tables: ["meta.operate_sequences", "meta.operate_entity_records"],
      rowCount: 9,
      storageBytes: 900,
    });
    expect(shared?.attestedBy).toContain(ALICE);
  });

  it("attests shared_tables as nothing to erase when the tenant held no shared rows", async () => {
    const h = harness();
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shared = out.stored.attestations.find((a) => a.subsystem === "shared_tables");
    expect(shared?.outcome).toBe("nothing_to_erase");
    expect(shared?.scope).toBeUndefined();
  });

  it("completes a deletion whose only data was in the shared tables", async () => {
    const h = harness(
      { erased: false, alreadyAbsent: true, erasedRelations: [], rowCount: 0, storageBytes: 0 },
      { sharedRows: SHARED_ROWS },
    );
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    // Before the shared erasure existed this was a `scope_empty` abort: a tenant that never
    // activated a manifest had nothing erasable at all, while 112 tables held its rows.
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.scope.rowCount).toBe(9);
    expect(out.erasedSharedTables.rowCount).toBe(9);
  });

  it("refuses an unattested required subsystem before the transaction opens (ADR-0477)", async () => {
    // A **behaviour change**: this was `assemble/subsystem_unattested`, raised after both erasures
    // as a throw, so the shared rows were deleted and rolled back and the request rejected — for a
    // fact the capability declaration and the attestation list settle before anything opens.
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ capabilities: { ...CAPABILITIES, object_storage: "erases", backups: "erases" } }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => `${r.stage}/${r.reason}`)).toEqual([
      "input/declared_subsystem_unattested",
    ]);
    expect(out.refusals[0]?.detail).toContain("object_storage, backups");
    // Nothing at all reached the connection: no BEGIN, so no DELETE.
    expect(h.sql()).toEqual([]);
    expect(deletionRefusalDisposition(out.refusals)).toBe("retry");
  });

  it("accepts another subsystem that attested it found nothing", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({
        capabilities: { ...CAPABILITIES, caches: "erases" },
        attestations: [
          {
            subsystem: "caches",
            outcome: "nothing_to_erase",
            attestedBy: "cache-op",
            attestedAt: AT,
          },
        ],
      }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.attestations).toHaveLength(3);
  });

  it("returns a shared-table refusal rather than throwing, since nothing was destroyed", async () => {
    const h = harness({}, { confined: ["meta.operate_entity_records"] });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals).toEqual([
      {
        stage: "erase",
        reason: "rls_would_confine_this_session",
        detail: expect.stringContaining("meta.operate_entity_records") as unknown as string,
      },
    ]);
    // Not one destructive statement, and the tenant's own schema was not even trial-dropped.
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("DROP SCHEMA"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("INSERT INTO"))).toBe(false);
  });

  it("aborts on a schema-erase refusal, because the shared deletes already ran", async () => {
    const h = harness(
      {
        erased: false,
        refusals: [{ reason: "external_dependents", detail: "would also drop view public.x" }],
        erasedRelations: [],
        rowCount: 0,
        storageBytes: 0,
      },
      { sharedRows: SHARED_ROWS },
    );
    const err = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DeletionPipelineAborted);
    expect((err as DeletionPipelineAborted).refusals).toEqual([
      { stage: "erase", reason: "external_dependents", detail: "would also drop view public.x" },
    ]);
    expect(h.sql()).toContain("ROLLBACK");
    expect(h.sql().some((s) => s.startsWith("INSERT INTO"))).toBe(false);
  });

  it("rolls everything back when the insert fails", async () => {
    const h = harness({}, { insertThrows: true, sharedRows: SHARED_ROWS });
    await expect(deleteTenantAtomically(h.conn, h.store, h.erase, inputOf())).rejects.toThrow(
      /insert exploded/,
    );
    // The guarantee: no outcome destroys data without a stored tombstone describing it.
    expect(h.sql()).toContain("ROLLBACK");
    expect(h.sql().some((s) => s === "COMMIT")).toBe(false);
  });

  it("rolls back when the schema erase itself throws", async () => {
    const h = harness({}, { eraseThrows: true, sharedRows: SHARED_ROWS });
    await expect(deleteTenantAtomically(h.conn, h.store, h.erase, inputOf())).rejects.toThrow(
      /drop exploded/,
    );
    expect(h.sql()).toContain("ROLLBACK");
  });

  it("refuses four-eyes before destroying anything", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ approvedBy: ALICE }),
    );
    // The shared erasure checks it first, so it refuses rather than aborting — and nothing was
    // deleted, which is what makes a return correct here.
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.reason)).toEqual(["four_eyes_violated"]);
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS"))).toBe(false);
  });

  it("still refuses a deletion with nothing to delete anywhere", async () => {
    const h = harness({
      erased: false,
      alreadyAbsent: true,
      refusals: [],
      erasedRelations: [],
      rowCount: 0,
      storageBytes: 0,
    });
    const err = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf()).catch(
      (e: unknown) => e,
    );
    // Nothing erased and nothing retained is not a deletion, and the assembler says so (ADR-0317).
    expect(err).toBeInstanceOf(DeletionPipelineAborted);
    expect((err as DeletionPipelineAborted).refusals.map((r) => r.reason)).toContain("scope_empty");
  });

  it("stores both performed attestations beside the record", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.attestations.map((a) => a.subsystem)).toEqual([
      "tenant_schema",
      "shared_tables",
    ]);
    expect(out.stored.attestations.every((a) => a.attestedBy.includes(ALICE))).toBe(true);
  });

  it("reports what it destroyed on both sides, schema-qualified", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.erased).toEqual({
      schema: "t_abc",
      tables: ["t_abc.account", "t_abc.invoice"],
      rowCount: 26,
      storageBytes: 65536,
      alreadyAbsent: false,
    });
    expect(out.erasedSharedTables.schema).toBe("meta");
    expect(out.erasedSharedTables.tables).toEqual([
      "meta.operate_sequences",
      "meta.operate_entity_records",
    ]);
    expect(out.erasedSharedTables.rowCount).toBe(9);
    // Coverage, which the scope deliberately does not carry: 97 of the catalog's 115 tenant-scoped
    // tables examined, 18 left — 16 as the platform's record of the deletion and 2 under a statutory
    // obligation. The 97th is ADR-0347's `meta.tenant_data_keys`: the wrapped per-tenant column key
    // is a tenant's row like any other, so the erasure that already walks this set destroys it, and
    // the crypto-shred is a consequence of the existing pipeline rather than a new step in it.
    // 99 since ADR-0490's two single sign-on tables, both erased with the tenant; 102 since
    // ADR-0501/ADR-0502's agents, agent_proposals and agent_runs, which are the tenant's own; 103
    // since ADR-0523's `meta.tenant_industry_packs` (the assignment is the company's own row). 105
    // since ADR-0530's `meta.einvoice_units` (sealed keys and credentials, shredded with the tenant)
    // and `meta.einvoice_documents` (the issued e-invoices, erased like the tenant's own invoices).
    // 104 since ADR-0538, which retains the documents under the Saudi and UAE tax-record rules: the
    // law keeps the invoice, so the erasure examines the unit (and its sealed key) and not them. 106
    // since ADR-0543's track-and-trace connection (sealed credentials, shredded with the tenant) and
    // its reporting outbox (the authority holds the official copy of what was reported). 109 since
    // ADR-0566's team chat: a company's channels, members and messages are its own; ADR-0574 indexes each message's words for search. 117 since
    // ADR-0575's SCIM connection and provisioning links, which are the company's own; and ADR-0578's saved reports.
    // ADR-0576's three SAML sign-in tables, the tenant's own configuration and records. 120 since
    // ADR-0582's saved-report schedules, runs and deliveries. 123 since ADR-0580's SCIM groups, their
    // members and the company's group-to-role mappings. 124 since ADR-0587's
    // `meta.tenant_message_senders`, a company's own sender (its sealed Twilio token is shredded with it).
    // 125 since ADR-0592's `meta.scim_group_children`, which of the company's groups sit inside which.
    // 126 since ADR-0604's `meta.tenant_payment_gateways` (the company's sealed Stripe key goes with it).
    // 128 since ADR-0616's bank feeds: a company's connections (sealed credentials) and its feed links.
    // 130 since ADR-0610's `meta.users` and `meta.user_phone_verifications`, where the members the
    // company leaves behind are examined. 131 since ADR-0621's `meta.subject_erasure_retentions`, and
    // one more with ADR-0624's `meta.notification_device_tokens`. 133 since ADR-0629's
    // `meta.subject_erasure_retention_periods`, a company's own retention periods.
    // Plus ADR-0630's `meta.payment_gateway_disputes`.
    // Plus ADR-0628's `meta.declared_report_slots` and `meta.declared_report_deliveries`.
    expect(out.erasedSharedTables.examinedTables).toHaveLength(136);
    expect(out.erasedSharedTables.retainedTables).toHaveLength(RETAINED_SHARED_TABLES.length);
  });

  it("routes the shared erasure at the schema it is told to", async () => {
    const h = harness({}, { sharedRows: { "platform.operate_entity_records": 4 } });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ schema: "platform" }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.erasedSharedTables.tables).toEqual(["platform.operate_entity_records"]);
  });

  /**
   * The combined claim reaching the stored proof: `shared_tables` destroys most of the catalog's
   * tenant-scoped tables and lawfully keeps the statutory ones, and since the fourth outcome exists
   * the tombstone says both in one attestation with one provenance.
   */
  it("attests erased_and_retained when the statutory tables still hold rows", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, remaining: { "meta.invoices": 3 } });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shared = out.stored.attestations.find((a) => a.subsystem === "shared_tables");
    expect(shared?.outcome).toBe("erased_and_retained");
    expect(shared?.retainedObligations).toEqual(["tax_records_7y"]);
    expect(shared?.retainedDataReference).toBe("meta.invoices");
    // The figures are still only what was destroyed, and the record's scope still verifies.
    expect(shared?.scope?.rowCount).toBe(9);
    expect(verifyTombstoneHashes(out.stored.record)).toEqual({
      contentManifestOk: true,
      proofOk: true,
    });
  });

  /**
   * ADR-0538 end to end through the pipeline: a Saudi tenant's issued e-invoices stay, and the stored,
   * hashed proof names the Saudi rule — not the UAE one, and not the platform's billing rule.
   */
  it("keeps a Saudi tenant's e-invoices and names the Saudi rule in the stored proof", async () => {
    const h = harness(
      {},
      { sharedRows: SHARED_ROWS, kinds: { "meta.einvoice_documents": ["zatca_standard"] } },
    );
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shared = out.stored.attestations.find((a) => a.subsystem === "shared_tables");
    expect(shared?.outcome).toBe("erased_and_retained");
    expect(shared?.retainedObligations).toEqual(["ksa_vat_einvoices_6y"]);
    expect(shared?.retainedDataReference).toBe("meta.einvoice_documents");
    expect(out.stored.record.retainedReason).toBe(
      "retained under legal obligation — shared_tables: ksa_vat_einvoices_6y",
    );
    // The unit, which holds the sealed signing key, is erased with the tenant; the documents are not.
    expect(out.erasedSharedTables.examinedTables).toContain("meta.einvoice_units");
    expect(out.erasedSharedTables.examinedTables).not.toContain("meta.einvoice_documents");
    expect(verifyTombstoneHashes(out.stored.record)).toEqual({
      contentManifestOk: true,
      proofOk: true,
    });
  });

  it("derives the record's retention prose from that attestation rather than a caller", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, remaining: { "meta.invoices": 3 } });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.retainedReason).toBe(
      "retained under legal obligation — shared_tables: tax_records_7y",
    );
    expect(out.stored.record.retainedDataReference).toBe("meta.invoices");
  });

  it("attests plain erased when the tenant held nothing under an obligation", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shared = out.stored.attestations.find((a) => a.subsystem === "shared_tables");
    expect(shared?.outcome).toBe("erased");
    expect(out.stored.record.retainedReason).toBeUndefined();
  });

  it("reports the lawful retention on the outcome, as obligations and a pointer", async () => {
    const h = harness(
      {},
      { sharedRows: SHARED_ROWS, remaining: { "meta.invoices": 3, "meta.tenant_credits": 1 } },
    );
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.erasedSharedTables.statutoryRetained).toEqual({
      obligations: ["tax_records_7y"],
      dataReference: "meta.invoices, meta.tenant_credits",
    });
    // No count: the figures in a proof describe what was destroyed, and the 200 body obeys the
    // same rule the attestation does.
    expect(Object.keys(out.erasedSharedTables.statutoryRetained ?? {}).sort()).toEqual([
      "dataReference",
      "obligations",
    ]);
  });

  it("reports null rather than an empty retention when nothing is kept", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.erasedSharedTables.statutoryRetained).toBeNull();
  });

  it("returns connect/owner_connection_unavailable when the transaction never opens (ADR-0477)", async () => {
    // What `pool.connect()` does with a wrong password: it rejects before `BEGIN`, so the callback
    // never runs. Before, that escaped as an unknown throw and the runner stranded the request.
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const failing: PgConnection = {
      ...h.conn,
      transaction: (async () => {
        throw Object.assign(
          new Error('password authentication failed for user "crossengin_eraser"'),
          {
            code: "28P01",
          },
        );
      }) as PgConnection["transaction"],
    };
    const out = await deleteTenantAtomically(failing, h.store, h.erase, inputOf());
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => `${r.stage}/${r.reason}`)).toEqual([
      "connect/owner_connection_unavailable",
    ]);
    // The SQLSTATE and never the message, which names the role.
    expect(out.refusals[0]?.detail).toContain("SQLSTATE 28P01");
    expect(out.refusals[0]?.detail).not.toContain("crossengin_eraser");
    expect(deletionRefusalDisposition(out.refusals)).toBe("retry");
  });

  it("re-raises a throw once the transaction has opened, which proves nothing about destruction", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, eraseThrows: true });
    const err = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DeletionPipelineAborted);
    expect((err as Error).message).toBe("drop exploded");
  });

  it("asks the preflight before the first DELETE and returns its refusal having deleted nothing (ADR-0477)", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const asked: string[] = [];
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({
        preflight: async (tx, tenantId) => {
          asked.push(tenantId);
          await tx.query("-- preflight probe");
          return [{ reason: "schema_not_droppable", detail: "role cannot drop t_abc" }];
        },
      }),
    );
    expect(asked).toEqual([TENANT]);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals).toEqual([
      { stage: "preflight", reason: "schema_not_droppable", detail: "role cannot drop t_abc" },
    ]);
    // The recorded statements are the whole proof: the preflight ran, and no DELETE and no DROP
    // followed it. Mutation-checked: moving the preflight below the shared erasure fails here.
    const order = h.sql();
    expect(order).toContain("-- preflight probe");
    expect(order.some((s) => s.startsWith("WITH deleted AS (DELETE FROM"))).toBe(false);
    expect(order.some((s) => s.startsWith("DROP SCHEMA"))).toBe(false);
    expect(order.some((s) => s.includes("row_security_active"))).toBe(false);
    expect(deletionRefusalDisposition(out.refusals)).toBe("retry");
  });

  it("converts a preflight throw into a proven rollback, never a stranded unknown", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const err = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({
        preflight: async () => {
          throw Object.assign(new Error('permission denied for schema "t_abc"'), { code: "42501" });
        },
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeletionPipelineAborted);
    const refusals = (err as DeletionPipelineAborted).refusals;
    expect(refusals.map((r) => `${r.stage}/${r.reason}`)).toEqual(["preflight/preflight_failed"]);
    expect(refusals[0]?.detail).toContain("SQLSTATE 42501");
    expect(refusals[0]?.detail).not.toContain("t_abc");
    expect(h.sql()).toContain("ROLLBACK");
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS (DELETE FROM"))).toBe(false);
    expect(deletionRefusalDisposition(refusals)).toBe("retry");
  });

  it("goes on to erase when the preflight answers nothing", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ preflight: async () => [] }),
    );
    expect(out.ok).toBe(true);
  });

  describe("the object-storage erasure (ADR-0487)", () => {
    const OBJECT_CAPS: DeletionCapabilities = { ...CAPABILITIES, object_storage: "erases" };
    const UNVERSIONED = {
      bucketVersioning: "unversioned",
      versionsDeleted: 0,
      deleteMarkersDeleted: 0,
    } as const;
    /**
     * An eraser over one erasure function, answering every location reachable unless told otherwise,
     * and reporting the configured bucket as its one location when the function names none
     * (ADR-0663).
     */
    const eraser = (
      erase: (
        tenantId: string,
      ) => Promise<Omit<ObjectStorageErasure, "locations"> & Partial<ObjectStorageErasure>>,
      reach: ObjectStorageEraser["reach"] = async () => [],
    ): ObjectStorageEraser =>
      Object.assign(
        async (tenantId: string): Promise<ObjectStorageErasure> => {
          const r = await erase(tenantId);
          return {
            ...r,
            locations: r.locations ?? [
              {
                bucket: r.bucket,
                keyPrefix: "",
                current: true,
                ...r.versioning,
                objectsRemoved: r.fileCount,
              },
            ],
          };
        },
        { reach },
      );

    it("records on the attestation whether the bucket was versioned and the versions it removed (ADR-0657)", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async () => ({
            bucket: "crossengin-files",
            fileCount: 2,
            storageBytes: 30,
            erasedAt: AT,
            versioning: {
              bucketVersioning: "enabled",
              versionsDeleted: 5,
              deleteMarkersDeleted: 1,
            },
          })),
        }),
      );
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      const objects = out.stored.attestations.find((a) => a.subsystem === "object_storage");
      expect(objects?.outcome).toBe("erased");
      expect(objects?.objectStorageVersioning).toEqual({
        bucketVersioning: "enabled",
        versionsDeleted: 5,
        deleteMarkersDeleted: 1,
      });
      // The block composes into nothing, so the signed scope is unchanged by it.
      expect(out.stored.record.scope.fileCount).toBe(2);
      expect(verifyTombstoneHashes(out.stored.record).proofOk).toBe(true);
    });

    it("attests an erasure, not nothing to erase, when only earlier versions were stored (ADR-0657)", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async () => ({
            bucket: "crossengin-files",
            fileCount: 0,
            storageBytes: 0,
            erasedAt: AT,
            versioning: {
              bucketVersioning: "suspended",
              versionsDeleted: 2,
              deleteMarkersDeleted: 2,
            },
          })),
        }),
      );
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      const objects = out.stored.attestations.find((a) => a.subsystem === "object_storage");
      expect(objects?.outcome).toBe("erased");
      expect(out.stored.record.scope.objectStorageBuckets).toEqual(["crossengin-files"]);
    });

    it("erases the objects after both database erasures and signs what it removed", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const seenAt: number[] = [];
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async (tenantId) => {
            expect(tenantId).toBe(TENANT);
            seenAt.push(h.sql().length);
            return {
              bucket: "crossengin-files",
              fileCount: 3,
              storageBytes: 4096,
              erasedAt: AT,
              versioning: UNVERSIONED,
            };
          }),
        }),
      );
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      // Called once, and after the shared erasure's DELETEs and the schema DROP were issued.
      expect(seenAt).toHaveLength(1);
      const before = h.sql().slice(0, seenAt[0]);
      expect(before.some((s) => s.startsWith("WITH deleted AS (DELETE FROM"))).toBe(true);
      expect(before.some((s) => s.startsWith("DROP SCHEMA"))).toBe(true);
      expect(out.stored.record.scope.objectStorageBuckets).toEqual(["crossengin-files"]);
      expect(out.stored.record.scope.fileCount).toBe(3);
      expect(verifyTombstoneHashes(out.stored.record).proofOk).toBe(true);
    });

    it("attests nothing_to_erase for a tenant with no objects, which a declared `erases` admits", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async () => ({
            bucket: "bkt",
            fileCount: 0,
            storageBytes: 0,
            erasedAt: AT,
            versioning: UNVERSIONED,
          })),
        }),
      );
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      expect(out.stored.record.scope.fileCount).toBe(0);
      expect(out.stored.record.scope.objectStorageBuckets).toEqual([]);
    });

    it("refuses by name, with nothing destroyed, when a declared location cannot be reached (ADR-0663)", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      let erased = false;
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(
            async () => {
              erased = true;
              return {
                bucket: "bkt",
                fileCount: 0,
                storageBytes: 0,
                erasedAt: AT,
                versioning: UNVERSIONED,
              };
            },
            async () => [
              {
                location: "bucket old-files, key prefix none",
                detail: "S3RequestFailed 403 AccessDenied",
              },
            ],
          ),
        }),
      );
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.refusals.map((r) => `${r.stage}/${r.reason}`)).toEqual([
        "preflight/object_storage_unreachable",
      ]);
      expect(out.refusals[0]?.detail).toContain("old-files");
      expect(out.refusals[0]?.detail).toContain("nothing was destroyed");
      expect(erased).toBe(false);
      expect(h.sql().some((s) => s.startsWith("WITH deleted AS (DELETE FROM"))).toBe(false);
      expect(deletionRefusalDisposition(out.refusals)).toBe("retry");
    });

    it("signs every location it emptied as v6, and names each bucket it removed from (ADR-0663)", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async () => ({
            bucket: "files-now",
            fileCount: 3,
            storageBytes: 30,
            erasedAt: AT,
            versioning: UNVERSIONED,
            // Given out of order; the pipeline sorts them, which is the one order v6 accepts.
            locations: [
              {
                bucket: "files-now",
                keyPrefix: "",
                current: true,
                ...UNVERSIONED,
                objectsRemoved: 2,
              },
              {
                bucket: "files-before",
                keyPrefix: "old/",
                current: false,
                bucketVersioning: "enabled",
                versionsDeleted: 2,
                deleteMarkersDeleted: 0,
                objectsRemoved: 1,
              },
              {
                bucket: "files-empty",
                keyPrefix: "",
                current: false,
                ...UNVERSIONED,
                objectsRemoved: 0,
              },
            ],
          })),
        }),
      );
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      expect(out.stored.record.proofVersion).toBe("v6");
      expect(out.stored.record.objectStorageCoverage?.locations.map((l) => l.bucket)).toEqual([
        "files-before",
        "files-empty",
        "files-now",
      ]);
      // A bucket examined and found empty is in the coverage and not in the scope.
      expect(out.stored.record.scope.objectStorageBuckets).toEqual(["files-before", "files-now"]);
      expect(verifyTombstoneHashes(out.stored.record)).toEqual({
        contentManifestOk: true,
        proofOk: true,
      });
    });

    it("rolls the database back and releases the request when the store fails, naming no message", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const err = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async () => {
            throw Object.assign(new Error("https://bucket.test/t_abc?X-Amz-Signature=secret"), {
              name: "S3RequestFailed",
              status: 503,
              code: "SlowDown",
            });
          }),
        }),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DeletionPipelineAborted);
      const refusals = (err as DeletionPipelineAborted).refusals;
      expect(refusals.map((r) => `${r.stage}/${r.reason}`)).toEqual([
        "objects/object_erasure_failed",
      ]);
      expect(refusals[0]?.detail).toContain("S3RequestFailed 503 SlowDown");
      expect(refusals[0]?.detail).not.toContain("Signature");
      expect(h.sql()).toContain("ROLLBACK");
      expect(deletionRefusalDisposition(refusals)).toBe("retry");
    });

    it("refuses a caller's object_storage attestation once the pipeline performs that erasure", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: OBJECT_CAPS,
          objectStorage: eraser(async () => ({
            bucket: "bkt",
            fileCount: 0,
            storageBytes: 0,
            erasedAt: AT,
            versioning: UNVERSIONED,
          })),
          attestations: [
            {
              subsystem: "object_storage",
              outcome: "nothing_to_erase",
              attestedBy: "x",
              attestedAt: AT,
            },
          ],
        }),
      );
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.refusals.map((r) => r.reason)).toEqual(["performed_subsystem_attested"]);
    });

    it("refuses a declaration that object storage is absent while an eraser is supplied", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      let called = false;
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({
          capabilities: { ...CAPABILITIES, object_storage: "absent" },
          objectStorage: eraser(async () => {
            called = true;
            return {
              bucket: "bkt",
              fileCount: 0,
              storageBytes: 0,
              erasedAt: AT,
              versioning: UNVERSIONED,
            };
          }),
        }),
      );
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.refusals.map((r) => r.reason)).toEqual(["performed_subsystem_self_exempted"]);
      expect(called).toBe(false);
    });

    it("leaves a declared `erases` with no eraser refused before the transaction, as before", async () => {
      const h = harness({}, { sharedRows: SHARED_ROWS });
      const out = await deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({ capabilities: OBJECT_CAPS }),
      );
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.refusals.map((r) => r.reason)).toEqual(["declared_subsystem_unattested"]);
    });
  });

  it("declares its seven stages, `objects` (ADR-0487) after the database erasures and before the assembly", () => {
    expect([...PIPELINE_REFUSAL_STAGES]).toEqual([
      "input",
      "connect",
      "preflight",
      "erase",
      "objects",
      "assemble",
      "store",
    ]);
  });
});

/**
 * The boot manifest's own entity tables, which until ADR-0350 nothing erased on
 * `--store pg-columns` — `shared_tables` reached `meta.*` alone and the schema erasure only ever
 * drops a `t_<hex>` schema a boot-manifest tenant does not have, so both subsystems attested
 * truthfully and the proof was signed over records still on disk.
 */
describe("the boot-schema target seam", () => {
  it("erases them and names them in the stored proof's scope", async () => {
    const h = harness({}, { sharedRows: { ...SHARED_ROWS, "public.patient": 1 } });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.scope.tables).toContain("public.patient");
    expect(out.stored.record.scope.rowCount).toBe(36);
    // And the proof still verifies over the widened scope, which is the whole point: the figures
    // the digest commits to are now figures about data that is actually gone.
    expect(verifyTombstoneHashes(out.stored.record)).toEqual({
      contentManifestOk: true,
      proofOk: true,
    });
  });

  it("keeps one shared_tables attestation, folding both groups' figures into it", async () => {
    const h = harness({}, { sharedRows: { ...SHARED_ROWS, "public.patient": 1 } });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // One subsystem doing what its vocabulary always said, so `duplicate_attestation` is never in
    // play and `ATTESTERS` stays at two keys.
    const shared = out.stored.attestations.filter((a) => a.subsystem === "shared_tables");
    expect(shared).toHaveLength(1);
    expect(shared[0]?.outcome).toBe("erased");
    expect(shared[0]?.scope).toEqual({
      tables: ["public.patient", "meta.operate_sequences", "meta.operate_entity_records"],
      rowCount: 10,
      storageBytes: 1000,
    });
    expect([...PIPELINE_PERFORMED_SUBSYSTEMS]).toEqual(["tenant_schema", "shared_tables"]);
  });

  it("deletes the tenant's own records before the catalogued rows and before the DROP", async () => {
    const h = harness({}, { sharedRows: { "public.patient": 1, ...SHARED_ROWS } });
    await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    const deleted = h.calls
      .filter((c) => c.sql.startsWith("WITH deleted AS (DELETE FROM"))
      .map((c) => relationOf(c.sql));
    expect(deleted.slice(0, 2)).toEqual(["public.encounter", "public.patient"]);
    const drop = h.sql().findIndex((s) => s.startsWith("DROP SCHEMA"));
    const lastSharedDelete = h
      .sql()
      .reduce((acc, s, i) => (s.startsWith("WITH deleted AS") ? i : acc), -1);
    expect(drop).toBeGreaterThan(lastSharedDelete);
  });

  it("completes a deletion whose only data was in the boot manifest's own tables", async () => {
    // The reproduced defect, from the other side: a `pg-columns` boot-manifest tenant has no
    // `t_<hex>` schema, so `tenant_schema` attests `nothing_to_erase` and these tables are the only
    // place the tenant's records ever were.
    const h = harness(
      { erased: false, alreadyAbsent: true, erasedRelations: [], rowCount: 0, storageBytes: 0 },
      { sharedRows: { "public.patient": 42 } },
    );
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.scope).toMatchObject({ tables: ["public.patient"], rowCount: 42 });
    const tenantSchema = out.stored.attestations.find((a) => a.subsystem === "tenant_schema");
    expect(tenantSchema?.outcome).toBe("nothing_to_erase");
  });

  it("returns a refusal — destroying nothing — when a boot target is confined by RLS", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, confined: ["public.patient"] });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.reason)).toEqual(["rls_would_confine_this_session"]);
    expect(out.refusals[0]?.detail).toContain("public.patient");
    // One refusal pass over the merged list, so the catalogued half was not touched either.
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("DROP SCHEMA"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("INSERT INTO"))).toBe(false);
  });

  it("returns a refusal when a boot target collides with a catalogued table", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf([{ schema: "meta", table: "audit_log" }]) }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.reason)).toEqual(["target_collides_with_catalog"]);
    // Settled before the probe, so not one statement of either erasure ran.
    expect(h.sql().some((s) => s.includes("row_security_active"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS"))).toBe(false);
  });

  it("reports the boot targets as coverage beside the catalogued ones", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // 128 catalogued (ADR-0538, ADR-0543, ADR-0566, ADR-0574, ADR-0575, ADR-0576, ADR-0578, ADR-0579,
    // ADR-0580, ADR-0582, ADR-0587, ADR-0592, ADR-0604, ADR-0616) plus the two handed over, in deletion
    // order — the only list in which a boot target this tenant had no rows in is visible at all.
    // Plus ADR-0610's two identity tables, examined last, ADR-0624's device tokens and ADR-0629's
    // retention periods.
    // Plus ADR-0630's `meta.payment_gateway_disputes`.
    // Plus ADR-0628's `meta.declared_report_slots` and `meta.declared_report_deliveries`.
    expect(out.erasedSharedTables.examinedTables).toHaveLength(138);
    expect(out.erasedSharedTables.examinedTables.slice(-2)).toEqual([
      "meta.user_phone_verifications",
      "meta.users",
    ]);
    expect(out.erasedSharedTables.examinedTables.slice(0, 2)).toEqual([
      "public.encounter",
      "public.patient",
    ]);
  });

  it("threads the target list through verbatim, in the order the caller handed it over", async () => {
    // Deliberately neither sorted nor reverse-sorted: the group arrives in the order its own
    // delete-blocking references require, and nothing between the caller and the DELETE may resort
    // it — the catalogued half's reverse-catalog order is not a rule this group shares.
    const targets: readonly BootSchemaErasureTarget[] = [
      { schema: "public", table: "visit_participant" },
      { schema: "public", table: "encounter" },
      { schema: "public", table: "patient" },
    ];
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(targets) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const deleted = h.calls
      .filter((c) => c.sql.startsWith("WITH deleted AS (DELETE FROM"))
      .map((c) => relationOf(c.sql));
    expect(deleted.slice(0, 3)).toEqual([
      "public.visit_participant",
      "public.encounter",
      "public.patient",
    ]);
    // The one statement that sees the whole group before anything is destroyed saw the same list:
    // a probe over a different set than the DELETEs would be a refusal pass about other rows.
    const probe = h.calls.find(
      (c) => c.sql.includes("row_security_active") && c.params[0] === "public",
    );
    expect(probe?.params[1]).toEqual(["visit_participant", "encounter", "patient"]);
    expect(out.erasedSharedTables.examinedTables.slice(0, 3)).toEqual([
      "public.visit_participant",
      "public.encounter",
      "public.patient",
    ]);
  });

  it("refuses an unrunnable order without reaching the schema eraser at all", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    let eraserCalls = 0;
    const erase: SchemaEraserWithin = async (tx, tenantId, authority) => {
      eraserCalls += 1;
      return h.erase(tx, tenantId, authority);
    };
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS, ["Encounter", "Patient"]) }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals).toEqual([
      {
        // `erase` and not `input`: the verdict is the erasure's own, about its own target list.
        stage: "erase",
        reason: "boot_schema_order_unrunnable",
        detail: expect.stringContaining("Encounter, Patient") as unknown as string,
      },
    ]);
    // The load-bearing part. The shared erasure runs first and this is one of its cheap refusals,
    // so the tenant's schema is not dropped even provisionally inside the rollback — the seam was
    // never called, which is a stronger claim than a `DROP SCHEMA` that was undone.
    expect(eraserCalls).toBe(0);
    // And not one statement of either erasure ran: a cheap refusal needs no database, so the
    // transaction opens, decides, and commits having destroyed nothing. It is a *return* and not a
    // throw — an exception here would be indistinguishable from an unknown failure, which ADR-0321's
    // runner files `aborted` and leaves `in_progress`, where a deterministic refusal is `rejected`
    // with the remedy named. The three reads before it are the pipeline's own (ADR-0610): the
    // privilege probe, the company row's lock and the member list — none of them writes.
    expect(h.sql().map((q) => q.split(" ").slice(0, 2).join(" "))).toEqual([
      "BEGIN",
      "SELECT q.table_name,",
      "SELECT id",
      "SELECT DISTINCT",
      "COMMIT",
    ]);
  });

  it("returns a refusal — destroying nothing — when a boot target has no tenant_id column", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, unscoped: ["public.patient"] });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.reason)).toEqual(["target_lacks_tenant_scope"]);
    expect(out.refusals[0]?.detail).toContain("public.patient");
    // Every statement this erasure issues scopes by that column, so the DELETE would have raised
    // partway through — rolling the data back and stranding the request. Established by the probe
    // instead, which is why the catalogued half was not touched either.
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("DROP SCHEMA"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("INSERT INTO"))).toBe(false);
  });

  it("returns a refusal when the boot schema holds a table the manifest no longer declares", async () => {
    // The original defect's own shape, one manifest later: a previous manifest's entity table
    // survives, the derived target list cannot name it, and nothing would examine it. Refused
    // rather than reported, because the alternative here is signing a proof over live records.
    const h = harness(
      {},
      {
        sharedRows: SHARED_ROWS,
        bootSchemaCensus: ["public.encounter", "public.legacy_appointment", "public.patient"],
      },
    );
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => r.reason)).toEqual(["boot_schema_table_undeclared"]);
    expect(out.refusals[0]?.detail).toContain("public.legacy_appointment");
    // The two tables the list does claim are not findings.
    expect(out.refusals[0]?.detail).not.toContain("public.patient");
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("DROP SCHEMA"))).toBe(false);
  });

  it("changes no outcome when the group is empty, and censuses no schema for it", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf([]) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // Identical to what a deployment with no entity tables of its own always got: 97 catalogued
    // tables examined and a scope naming only the catalogued rows and the dropped schema's (and,
    // since ADR-0610, the two identity tables; since ADR-0624, the device tokens; since ADR-0629, the
    // company's retention periods).
    // Plus ADR-0630's `meta.payment_gateway_disputes`.
    // Plus ADR-0628's `meta.declared_report_slots` and `meta.declared_report_deliveries`.
    expect(out.erasedSharedTables.examinedTables).toHaveLength(136);
    expect(out.stored.record.scope.tables).toEqual([
      "meta.operate_entity_records",
      "meta.operate_sequences",
      "t_abc.account",
      "t_abc.invoice",
    ]);
    expect(verifyTombstoneHashes(out.stored.record)).toEqual({
      contentManifestOk: true,
      proofOk: true,
    });
    // An empty group names no schema, so the undeclared-table census is not asked rather than
    // asked and empty — the detector's stated limit: a deployment that moved off `--store
    // pg-columns` passes `[]` and still has those tables on disk.
    expect(h.sql().some((s) => s.includes("pg_policy"))).toBe(false);
    // The negative control, so the assertion above cannot pass because nothing ever censuses.
    const named = harness({}, { sharedRows: SHARED_ROWS });
    await deleteTenantAtomically(
      named.conn,
      named.store,
      named.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(named.sql().some((s) => s.includes("pg_policy"))).toBe(true);
  });
});

/**
 * The record-storage declaration the v4 bytes sign (ADR-0351).
 *
 * ADR-0350 made the target list a required parameter, so "nobody looked" became unrepresentable in
 * the code — and a stored proof still could not tell a deployment with no typed relations from one
 * whose list came out empty, because both compose byte-identical bytes. `relationCount` is what
 * separates them, which is why the pipeline derives it rather than accepting it.
 */
describe("the record-storage declaration", () => {
  it("derives a relation count of zero from an empty target list", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf([]) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // `typed_tables` counting zero is the third case the version exists to express — a column store
    // serving a manifest that declares no entity — and a claim rather than a placeholder.
    expect(out.stored.record.recordStorage).toEqual({
      model: "typed_tables",
      schema: "public",
      relationCount: 0,
    });
    expect(verifyTombstoneHashes(out.stored.record)).toEqual({
      contentManifestOk: true,
      proofOk: true,
    });
  });

  it("derives the count from the list the erasure was handed, for a group of three", async () => {
    // The figure the digest commits to is the number of relations this deletion actually targeted.
    // A caller-supplied count could disagree with it — and a proof whose count is larger than the
    // list says the erasure left relations alone, which is exactly the claim ADR-0350's gap made.
    const targets: readonly BootSchemaErasureTarget[] = [
      { schema: "public", table: "visit_participant" },
      { schema: "public", table: "encounter" },
      { schema: "public", table: "patient" },
    ];
    const h = harness({}, { sharedRows: { ...SHARED_ROWS, "public.patient": 1 } });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(targets) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.recordStorage?.relationCount).toBe(3);
    expect(out.stored.record.recordStorage?.relationCount).toBe(targets.length);
  });

  it("signs it (as v5 since ADR-0610), and the proof reads back as covering it", async () => {
    const h = harness({}, { sharedRows: { ...SHARED_ROWS, "public.patient": 1 } });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ bootSchema: bootSchemaOf(BOOT_TARGETS) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.stored.record.proofVersion).toBe("v5");
    expect(readRecordStorage(out.stored.record)).toEqual({
      declarationState: "covered_by_proof",
      recordStorage: { model: "typed_tables", schema: "public", relationCount: 2 },
    });
  });

  it("hands the erasure only the targets and the order verdict, not the storage model", async () => {
    // The erasure has no use for what the proof *says* about a group and must not start reading it:
    // which relations to empty is a different question from how to describe them. A declaration
    // naming a schema no target is in makes the separation observable — if the value reached the
    // erasure and it probed or censused by it, a statement before the proof would name it.
    const h = harness({}, { sharedRows: { ...SHARED_ROWS, "public.patient": 1 } });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({
        bootSchema: bootSchemaOf(BOOT_TARGETS, [], {
          model: "typed_tables",
          schema: "declared_in_the_proof_only",
        }),
      }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const insertAt = h.sql().findIndex((s) => s.includes("tenant_tombstones"));
    expect(insertAt).toBeGreaterThan(0);
    const beforeTheProof = h.calls
      .slice(0, insertAt)
      .map((c) => `${c.sql} ${JSON.stringify(c.params)}`)
      .join("\n");
    expect(beforeTheProof).not.toContain("declared_in_the_proof_only");
    expect(beforeTheProof).not.toContain("typed_tables");
    // The positive control, so the two assertions above cannot pass because the value went nowhere.
    expect(out.stored.record.recordStorage?.schema).toBe("declared_in_the_proof_only");
  });

  it("aborts when the declared model cannot hold the derived count", async () => {
    // The one incoherence deriving the figure cannot prevent: `document_rows` asserts there are no
    // typed per-entity relations, and a non-empty target list is 54 relations this deletion is
    // about to empty. The declaration schema refuses it, the assembler reports
    // `record_storage_invalid`, and because the erasure has already run it throws rather than
    // returning — so nothing is committed.
    const h = harness({}, { sharedRows: { ...SHARED_ROWS, "public.patient": 1 } });
    const err = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({
        bootSchema: bootSchemaOf(BOOT_TARGETS, [], { model: "document_rows", schema: null }),
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeletionPipelineAborted);
    const refusals = (err as DeletionPipelineAborted).refusals;
    expect(refusals.map((r) => r.reason)).toEqual(["record_storage_invalid"]);
    expect(refusals[0]?.stage).toBe("assemble");
    expect(refusals[0]?.detail).toContain("relationCount");
    expect(h.sql()).toContain("ROLLBACK");
    expect(h.sql().some((s) => s === "COMMIT")).toBe(false);
    // And the erasure got on with its job regardless, which is the separation the test above pins
    // read from the other side: an incoherent declaration did not stop it emptying a single row.
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS (DELETE FROM"))).toBe(true);
  });
});

describe("isAnchoredByChain", () => {
  it("is false for a record whose anchors do not name its chain entry", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(isAnchoredByChain({ ...out.stored, chainEntryHash: null })).toBe(false);
    expect(isAnchoredByChain({ ...out.stored, chainEntryHash: "e".repeat(64) })).toBe(false);
  });
});

/**
 * The `… -> deleted` transition, written inside the same transaction as the erasure and the proof.
 *
 * What these pin is the *ordering*, which is the load-bearing part: the state is read before the
 * first destructive statement (so an unresolvable one is a returned refusal), and the event is
 * appended after the tombstone (so a trail never points at a proof the assembler refused).
 */
describe("the lifecycle event", () => {
  const LIFECYCLE_EVENT_ID = "0193a0f1-9999-7888-8777-666655554444";

  function lifecycleOf(
    store: PostgresLifecycleEventStore,
    over: Record<string, unknown> = {},
  ): NonNullable<Parameters<typeof deleteTenantAtomically>[3]["lifecycle"]> {
    return {
      store,
      eventId: LIFECYCLE_EVENT_ID,
      trigger: "customer_request",
      reason: "article 17 right to erasure",
      ...over,
    } as NonNullable<Parameters<typeof deleteTenantAtomically>[3]["lifecycle"]>;
  }

  it("is not written when no lifecycle block is supplied, and says so", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // Reported rather than assumed: a trail that is silently not written is indistinguishable from
    // a tenant that never existed, which is this table's whole purpose.
    expect(out.lifecycleEvent).toBeNull();
    expect(h.sql().some((s) => s.includes("tenant_lifecycle_events"))).toBe(false);
  });

  it("records the transition with fromState read from meta.tenants", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ lifecycle: lifecycleOf(events) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.lifecycleEvent).toEqual({
      id: LIFECYCLE_EVENT_ID,
      fromState: "pending_deletion",
      toState: "deleted",
      transitionLegal: true,
    });
  });

  it("reads the tenant state before the first destructive statement", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ lifecycle: lifecycleOf(events) }),
    );
    const statusAt = h.sql().findIndex((s) => s.startsWith("SELECT status FROM"));
    const firstDelete = h.sql().findIndex((s) => s.startsWith("WITH deleted AS (DELETE FROM"));
    expect(statusAt).toBeGreaterThanOrEqual(0);
    expect(firstDelete).toBeGreaterThan(statusAt);
  });

  it("appends the event after the tombstone, in the same transaction", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ lifecycle: lifecycleOf(events) }),
    );
    const sql = h.sql();
    const tombstoneAt = sql.findIndex((s) => s.includes("tenant_tombstones"));
    const eventAt = sql.findIndex((s) => s.includes("tenant_lifecycle_events"));
    expect(tombstoneAt).toBeGreaterThanOrEqual(0);
    expect(eventAt).toBeGreaterThan(tombstoneAt);
    // One transaction, and it committed.
    expect(sql.filter((s) => s === "BEGIN")).toHaveLength(1);
    expect(sql[sql.length - 1]).toBe("COMMIT");
  });

  it("returns a refusal — destroying nothing — when the tenant row is absent", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: null });
    const events = new PostgresLifecycleEventStore(h.conn);
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ lifecycle: lifecycleOf(events) }),
    );
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals[0]?.stage).toBe("input");
    expect(out.refusals[0]?.reason).toBe("tenant_state_unresolvable");
    // The refusal is a *return*, so nothing was deleted and nothing was dropped.
    expect(h.sql().some((s) => s.startsWith("WITH deleted AS (DELETE FROM"))).toBe(false);
    expect(h.sql().some((s) => s.startsWith("DROP SCHEMA"))).toBe(false);
  });

  it("flags active -> deleted as an illegal transition and records it anyway", async () => {
    // The synchronous deletion route still deletes straight from `active`: ADR-0334 moved the
    // tenant to `pending_deletion` on the asynchronous route's verify only. Recording it silently
    // would hide the gap; refusing it would drop the only record of a deletion that happened.
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "active" });
    const events = new PostgresLifecycleEventStore(h.conn);
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ lifecycle: lifecycleOf(events) }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.lifecycleEvent?.fromState).toBe("active");
    expect(out.lifecycleEvent?.transitionLegal).toBe(false);
    expect(h.sql().some((s) => s.includes("tenant_lifecycle_events"))).toBe(true);
  });

  it("rolls the whole deletion back when the event cannot be written", async () => {
    // The opposite of ADR-0320's `tenantRetired: false`: nothing has committed yet, so a failed
    // append must not leave a destruction whose trail the caller was told would exist.
    const h = harness(
      {},
      { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion", lifecycleInsertThrows: true },
    );
    const events = new PostgresLifecycleEventStore(h.conn);
    await expect(
      deleteTenantAtomically(h.conn, h.store, h.erase, inputOf({ lifecycle: lifecycleOf(events) })),
    ).rejects.toThrow(/lifecycle insert exploded/);
    expect(h.sql()).toContain("ROLLBACK");
    expect(h.sql()).not.toContain("COMMIT");
  });

  it("carries the executor and the approver, which the tombstone store already forced to differ", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ lifecycle: lifecycleOf(events) }),
    );
    const insert = h.calls.find(
      (c) => c.sql.startsWith("INSERT INTO") && c.sql.includes("tenant_lifecycle_events"),
    );
    expect(insert?.params).toContain(ALICE);
    expect(insert?.params).toContain(BOB);
    // `execute_deletion` always requires four-eyes approval, by contract.
    expect(insert?.params).toContain(true);
  });

  it("refuses the whole deletion when the event id is not a uuid", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    await expect(
      deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({ lifecycle: lifecycleOf(events, { eventId: "evt_1" }) }),
      ),
    ).rejects.toThrow(/must be a uuid/);
    expect(h.sql()).toContain("ROLLBACK");
  });

  it("requires an incident id for a protected trigger, and refuses without one", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    await expect(
      deleteTenantAtomically(
        h.conn,
        h.store,
        h.erase,
        inputOf({ lifecycle: lifecycleOf(events, { trigger: "compliance_directive" }) }),
      ),
    ).rejects.toThrow(/relatedIncidentId/);
  });

  it("accepts a protected trigger that names its incident", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantStatus: "pending_deletion" });
    const events = new PostgresLifecycleEventStore(h.conn);
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({
        lifecycle: lifecycleOf(events, {
          trigger: "compliance_directive",
          relatedIncidentId: "INC-2026-0042",
        }),
      }),
    );
    expect(out.ok).toBe(true);
  });
});

describe("the members a company leaves behind, and the company row (ADR-0610)", () => {
  const SOLE = "0193a0f1-0000-7000-8000-000000000001";
  const SHARED = "0193a0f1-0000-7000-8000-000000000002";
  const REFERENCED = "0193a0f1-0000-7000-8000-000000000003";
  const ACTOR = "0193a0f1-0000-7000-8000-000000000004";

  it("deletes a sole member, keeps one who belongs elsewhere, and names meta.users in the proof", async () => {
    const h = harness(
      {},
      {
        sharedRows: SHARED_ROWS,
        members: [SOLE, SHARED],
        membersElsewhere: [SHARED],
        phoneRows: 1,
      },
    );
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.identities).toEqual({
      examined: 2,
      deleted: 1,
      anonymised: 0,
      keptForOtherCompanies: 1,
      keptAsDeletionActor: 0,
      phoneVerificationsDeleted: 1,
    });
    // Only the sole member's row is deleted; the shared one is never addressed by a DELETE.
    const userDeletes = h.calls.filter((c) =>
      c.sql.startsWith("WITH d AS (DELETE FROM meta.users"),
    );
    expect(userDeletes.map((c) => c.params[0])).toEqual([SOLE]);
    // Named in the signed scope, so the proof says the person's row went.
    expect(out.stored.record.scope.tables).toContain("meta.users");
    expect(out.stored.record.scope.tables).toContain("meta.user_phone_verifications");
    expect(out.stored.record.proofVersion).toBe("v5");
    expect(out.stored.record.erasureCoverage?.examinedTables).toContain("meta.users");
    expect(verifyTombstoneHashes(out.stored.record).contentManifestOk).toBe(true);
  });

  it("anonymises a sole member a retained record references, inside a savepoint", async () => {
    const h = harness(
      {},
      { sharedRows: SHARED_ROWS, members: [REFERENCED], referencedUsers: [REFERENCED] },
    );
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.identities.anonymised).toBe(1);
    expect(out.identities.deleted).toBe(0);
    const at = h.sql().findIndex((q) => q.startsWith("WITH d AS (DELETE FROM meta.users"));
    expect(
      h
        .sql()
        .slice(at - 1, at + 4)
        .map((q) => q.split(" ").slice(0, 3).join(" ")),
    ).toEqual([
      "SAVEPOINT ce_identity_erasure",
      "WITH d AS",
      "ROLLBACK TO SAVEPOINT",
      "RELEASE SAVEPOINT ce_identity_erasure",
      "UPDATE meta.users SET",
    ]);
    const update = h.calls.find((c) => c.sql.startsWith("UPDATE meta.users SET"));
    expect(update?.params).toEqual([REFERENCED, `erased+${REFERENCED}@erased.invalid`]);
    expect(update?.sql).toContain("credential_hash = NULL");
    expect(update?.sql).toContain("status = 'deleted'");
    expect(out.stored.record.scope.tables).toContain("meta.users");
  });

  it("keeps a member who executed or approved this deletion", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, members: [ACTOR] });
    const out = await deleteTenantAtomically(
      h.conn,
      h.store,
      h.erase,
      inputOf({ executedBy: ACTOR }),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.identities.keptAsDeletionActor).toBe(1);
    expect(h.sql().some((q) => q.startsWith("WITH d AS (DELETE FROM meta.users"))).toBe(false);
    expect(out.stored.record.scope.tables).not.toContain("meta.users");
  });

  it("locks the company row first and retires it inside the transaction, after the tombstone", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.tenantRetiredWithin).toBe(true);
    const sql = h.sql();
    const lock = sql.indexOf("SELECT id FROM meta.tenants WHERE id = $1::uuid FOR UPDATE");
    const firstDelete = sql.findIndex((q) => q.startsWith("WITH deleted AS (DELETE FROM"));
    const tombstone = sql.findIndex(
      (q) => q.startsWith("INSERT INTO") && q.includes("tenant_tombstones"),
    );
    const retire = sql.findIndex((q) => q.startsWith("UPDATE meta.tenants SET status = 'deleted'"));
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(firstDelete);
    expect(retire).toBeGreaterThan(tombstone);
    expect(sql.at(-1)).toBe("COMMIT");
  });

  it("does not retire a company that has no row, and says so", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, tenantRow: false });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.tenantRetiredWithin).toBe(false);
    expect(h.sql().some((q) => q.startsWith("UPDATE meta.tenants"))).toBe(false);
  });

  it("refuses a missing column grant before locking anything, and destroys nothing", async () => {
    const h = harness({}, { sharedRows: SHARED_ROWS, ungranted: ["meta.users.email (UPDATE)"] });
    const out = await deleteTenantAtomically(h.conn, h.store, h.erase, inputOf());
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusals.map((r) => `${r.stage}/${r.reason}`)).toEqual([
      "erase/table_privilege_missing",
    ]);
    expect(out.refusals[0]?.detail).toContain("meta.users.email (UPDATE)");
    // Retryable: established before the first destructive statement.
    expect(deletionRefusalDisposition(out.refusals)).toBe("retry");
    expect(h.sql().map((q) => q.split(" ").slice(0, 2).join(" "))).toEqual([
      "BEGIN",
      "SELECT q.table_name,",
      "COMMIT",
    ]);
  });
});
