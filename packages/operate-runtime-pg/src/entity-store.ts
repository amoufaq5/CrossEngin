import type { Manifest } from "@crossengin/kernel/manifest";
import { SNAPSHOT_READ_ONLY, type PgConnection } from "@crossengin/kernel-pg";
import {
  type AssociationCounter,
  type AssociationReader,
  type AssociationWriter,
  type ConditionalRemove,
  type ConditionalUpdate,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type EntityAggregator,
  type EntityRecord,
  type EntityStore,
  type ListPage,
  type ListQuery,
  type ReadSnapshotStore,
  type RowLock,
  type TransactionalEntityStore,
  type UpdatePrecondition,
} from "@crossengin/operate-runtime";

import {
  aggregateOp,
  createOp,
  getLockedOp,
  lockKeyOp,
  getOp,
  listOp,
  listPageOp,
  removeIfOp,
  removeOp,
  updateIfOp,
  updateOp,
} from "./entity-ops.js";
import {
  ensureDocumentUniqueIndexes,
  planDocumentIntegrity,
  type DocumentIndexEnsureReport,
  type DocumentIntegrityPlan,
  type UniqueByLockOptions,
} from "./document-integrity.js";
import {
  ensureDeclaredIndexes,
  planDocumentStoreIndexes,
  type DeclaredIndexPlan,
  type DeclaredIndexResult,
} from "./declared-indexes.js";
import { planLinkPrune } from "./link-integrity.js";
import { withTenantContext } from "./tenant-context.js";

/** Outcome of a dangling-link prune sweep over one relation. */
export interface LinkPruneResult {
  readonly pruned: number;
  readonly kept: number;
}

/** Options for `pruneDanglingLinks`. */
export interface PruneDanglingLinksOptions {
  /** Report what would be pruned without deleting anything (`pruned` is the would-be count). */
  readonly dryRun?: boolean;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

export interface PostgresEntityStoreOptions {
  /** Schema holding `operate_entity_records` (default `meta`). */
  readonly schema?: string;
  /**
   * The manifest whose `unique` and `reference` fields this store enforces. Absent, the store
   * enforces neither — which is what every caller got before, and what a manifest-agnostic use
   * (a per-tenant fallback, an admin tool) still gets.
   */
  readonly manifest?: Manifest;
  /**
   * `false` keeps a dangling reference storable and a referenced record deletable, which is
   * `--allow-dangling-references`. Default `true`. Uniqueness is not affected by it.
   */
  readonly enforceReferences?: boolean;
  /**
   * Enforce every declared unique field that no index on the shared table covers by lock-and-check
   * in the write's own transaction (ADR-0540) — what a store serving a tenant's own activated design,
   * or an industry pack, needs, since the owner's indexes follow the deployment's manifest. Absent,
   * the store relies on the indexes alone, which is the deployment's boot store.
   */
  readonly uniqueByLock?: UniqueByLockOptions;
  /** Other indexes on the shared table whose `23505` this store should answer as a 409 (ADR-0540). */
  readonly attributeIndexes?: ReadonlyMap<
    string,
    { readonly entity: string; readonly field: string }
  >;
}

/**
 * The association statements on an open connection, shared by the store (which opens its own
 * tenant-scoped transaction per call) and the transaction-bound store (ADR-0621), so a per-person
 * erasure's unlink commits or rolls back with the rest of its unit.
 */
async function linkOn(
  tx: PgConnection,
  schema: string,
  tenantId: string,
  leftEntity: string,
  rightEntity: string,
  leftId: string,
  rightId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO ${schema}.operate_entity_links (tenant_id, left_entity, right_entity, left_id, right_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [tenantId, leftEntity, rightEntity, leftId, rightId],
  );
}

async function unlinkOn(
  tx: PgConnection,
  schema: string,
  tenantId: string,
  leftEntity: string,
  rightEntity: string,
  leftId: string,
  rightId: string,
): Promise<boolean> {
  const res = await tx.query(
    `DELETE FROM ${schema}.operate_entity_links
      WHERE tenant_id = $1 AND left_entity = $2 AND right_entity = $3 AND left_id = $4 AND right_id = $5`,
    [tenantId, leftEntity, rightEntity, leftId, rightId],
  );
  return res.rowCount > 0;
}

async function listLinksOn(
  tx: PgConnection,
  schema: string,
  tenantId: string,
  leftEntity: string,
  rightEntity: string,
  opts: { readonly leftId?: string; readonly rightId?: string },
): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
  const params: unknown[] = [tenantId, leftEntity, rightEntity];
  const where = ["tenant_id = $1", "left_entity = $2", "right_entity = $3"];
  if (opts.leftId !== undefined) {
    params.push(opts.leftId);
    where.push(`left_id = $${params.length.toString()}`);
  }
  if (opts.rightId !== undefined) {
    params.push(opts.rightId);
    where.push(`right_id = $${params.length.toString()}`);
  }
  const res = await tx.query<{ left_id: string; right_id: string }>(
    `SELECT left_id, right_id FROM ${schema}.operate_entity_links
      WHERE ${where.join(" AND ")}
      ORDER BY created_at, left_id, right_id`,
    params,
  );
  return res.rows.map((r) => ({ leftId: String(r.left_id), rightId: String(r.right_id) }));
}

/**
 * EntityStore bound to a single open transaction (`tx`) and tenant. The tenant
 * RLS context is already set by `withTransaction`, so each op runs on the shared
 * connection without opening a new transaction — letting a handler's guard →
 * write → effect sequence commit (or roll back) as one unit. A call for a
 * different tenant than the bound one is rejected (RLS would deny it anyway).
 */
class TxEntityStore implements EntityStore, EntityAggregator {
  constructor(
    private readonly tx: PgConnection,
    private readonly table: string,
    private readonly boundTenant: string,
    private readonly integrity: DocumentIntegrityPlan | null,
    private readonly schema: string,
  ) {}

  link(t: string, left: string, right: string, leftId: string, rightId: string): Promise<void> {
    this.assertTenant(t);
    return linkOn(this.tx, this.schema, t, left, right, leftId, rightId);
  }

  unlink(t: string, left: string, right: string, leftId: string, rightId: string): Promise<boolean> {
    this.assertTenant(t);
    return unlinkOn(this.tx, this.schema, t, left, right, leftId, rightId);
  }

  listLinks(
    t: string,
    left: string,
    right: string,
    opts: { readonly leftId?: string; readonly rightId?: string } = {},
  ): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
    this.assertTenant(t);
    return listLinksOn(this.tx, this.schema, t, left, right, opts);
  }

  private assertTenant(tenantId: string): void {
    if (tenantId !== this.boundTenant) {
      throw new Error("cross-tenant access inside a transaction is not allowed");
    }
  }

  list(tenantId: string, entity: string): Promise<readonly EntityRecord[]> {
    this.assertTenant(tenantId);
    return listOp(this.tx, this.table, tenantId, entity);
  }

  listPage(tenantId: string, entity: string, query: ListQuery): Promise<ListPage> {
    this.assertTenant(tenantId);
    return listPageOp(this.tx, this.table, tenantId, entity, query);
  }

  get(tenantId: string, entity: string, id: string): Promise<EntityRecord | null> {
    this.assertTenant(tenantId);
    return getOp(this.tx, this.table, tenantId, entity, id);
  }

  create(tenantId: string, entity: string, record: EntityRecord): Promise<EntityRecord> {
    this.assertTenant(tenantId);
    return createOp(this.tx, this.table, tenantId, entity, record, this.integrity);
  }

  update(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
  ): Promise<EntityRecord | null> {
    this.assertTenant(tenantId);
    return updateOp(this.tx, this.table, tenantId, entity, id, patch, this.integrity);
  }

  updateIf(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
    expected: UpdatePrecondition,
  ): Promise<ConditionalUpdate> {
    this.assertTenant(tenantId);
    return updateIfOp(this.tx, this.table, tenantId, entity, id, patch, expected, this.integrity);
  }

  remove(tenantId: string, entity: string, id: string): Promise<boolean> {
    this.assertTenant(tenantId);
    return removeOp(this.tx, this.table, tenantId, entity, id, this.integrity);
  }

  removeIf(
    tenantId: string,
    entity: string,
    id: string,
    expected: UpdatePrecondition,
  ): Promise<ConditionalRemove> {
    this.assertTenant(tenantId);
    return removeIfOp(this.tx, this.table, tenantId, entity, id, expected, this.integrity);
  }

  getLocked(
    tenantId: string,
    entity: string,
    id: string,
    lock: RowLock,
  ): Promise<EntityRecord | null> {
    this.assertTenant(tenantId);
    return getLockedOp(this.tx, this.table, tenantId, entity, id, lock);
  }

  lockKey(tenantId: string, key: string): Promise<void> {
    this.assertTenant(tenantId);
    return lockKeyOp(this.tx, tenantId, key);
  }

  /** The aggregate over this transaction's snapshot (ADR-0620), as the store's own reads it. */
  aggregateRecords(
    tenantId: string,
    entity: string,
    query: EntityAggregateQuery,
  ): Promise<EntityAggregateResult> {
    this.assertTenant(tenantId);
    return aggregateOp(this.tx, this.table, tenantId, entity, query);
  }
}

/**
 * Postgres-backed `EntityStore` over `meta.operate_entity_records` — a
 * tenant-scoped JSONB document table under row-level security. Every operation
 * runs through `withTenantContext`, so the RLS policy (not just the `WHERE
 * tenant_id = $1` clause) confines the query to the caller's tenant. Records are
 * stored as a `document` JSONB blob keyed by `(tenant_id, entity, record_id)`.
 * Implements `TransactionalEntityStore`, so the serving runtime can run a write
 * + its guards + its effects (e.g. an auto-reversal) atomically.
 */
export class PostgresEntityStore
  implements
    TransactionalEntityStore,
    AssociationReader,
    AssociationWriter,
    AssociationCounter,
    EntityAggregator,
    ReadSnapshotStore
{
  private readonly conn: PgConnection;
  private readonly table: string;
  private readonly linksTable: string;
  private readonly schema: string;
  private readonly integrity: DocumentIntegrityPlan | null;
  private readonly lookup: DeclaredIndexPlan | null;

  constructor(conn: PgConnection, opts: PostgresEntityStoreOptions = {}) {
    this.conn = conn;
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) {
      throw new Error(`invalid schema name: ${JSON.stringify(schema)}`);
    }
    this.schema = schema;
    this.table = `${schema}.operate_entity_records`;
    this.linksTable = `${schema}.operate_entity_links`;
    this.integrity =
      opts.manifest === undefined
        ? null
        : planDocumentIntegrity(opts.manifest, this.table, {
            ...(opts.enforceReferences !== undefined
              ? { enforceReferences: opts.enforceReferences }
              : {}),
            ...(opts.uniqueByLock !== undefined ? { uniqueByLock: opts.uniqueByLock } : {}),
            ...(opts.attributeIndexes !== undefined
              ? { attributeIndexes: opts.attributeIndexes }
              : {}),
          });
    this.lookup =
      opts.manifest === undefined ? null : planDocumentStoreIndexes(opts.manifest, schema);
  }

  /** The manifest's declared lookup indexes on the shared table, or `null` with no manifest. */
  lookupIndexPlan(): DeclaredIndexPlan | null {
    return this.lookup;
  }

  /**
   * Builds the declared lookup indexes `CONCURRENTLY`, or with `build: false` only reports which
   * are present — what the API does at boot, since it owns nothing and building them is the owner's
   * one-shot (`document-indexes`).
   */
  async ensureLookupIndexes(opts: {
    readonly build: boolean;
  }): Promise<readonly DeclaredIndexResult[]> {
    if (this.lookup === null) return [];
    return ensureDeclaredIndexes(this.conn, this.lookup.indexes, opts);
  }

  /** What this store enforces, or `null` for a store constructed without a manifest. */
  integrityPlan(): DocumentIntegrityPlan | null {
    return this.integrity;
  }

  /**
   * Creates the manifest's unique indexes on the shared table and reports, per declared field,
   * whether it is enforced. Called once at boot; a store with no manifest has nothing to create.
   */
  async ensureUniqueIndexes(): Promise<DocumentIndexEnsureReport> {
    if (this.integrity === null) return { results: [], stale: [] };
    return ensureDocumentUniqueIndexes(
      this.conn,
      this.integrity,
      this.schema,
      new Set((this.lookup?.indexes ?? []).map((i) => i.name)),
    );
  }

  list(tenantId: string, entity: string): Promise<readonly EntityRecord[]> {
    return withTenantContext(this.conn, tenantId, (tx) => listOp(tx, this.table, tenantId, entity));
  }

  listPage(tenantId: string, entity: string, query: ListQuery): Promise<ListPage> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      listPageOp(tx, this.table, tenantId, entity, query),
    );
  }

  /**
   * Groups and totals one entity's documents in one statement (ADR-0591), under the tenant's context
   * and an explicit `tenant_id` predicate, exactly as a list page is read.
   */
  aggregateRecords(
    tenantId: string,
    entity: string,
    query: EntityAggregateQuery,
  ): Promise<EntityAggregateResult> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      aggregateOp(tx, this.table, tenantId, entity, query),
    );
  }

  get(tenantId: string, entity: string, id: string): Promise<EntityRecord | null> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      getOp(tx, this.table, tenantId, entity, id),
    );
  }

  create(tenantId: string, entity: string, record: EntityRecord): Promise<EntityRecord> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      createOp(tx, this.table, tenantId, entity, record, this.integrity),
    );
  }

  update(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
  ): Promise<EntityRecord | null> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      updateOp(tx, this.table, tenantId, entity, id, patch, this.integrity),
    );
  }

  updateIf(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
    expected: UpdatePrecondition,
  ): Promise<ConditionalUpdate> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      updateIfOp(tx, this.table, tenantId, entity, id, patch, expected, this.integrity),
    );
  }

  remove(tenantId: string, entity: string, id: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      removeOp(tx, this.table, tenantId, entity, id, this.integrity),
    );
  }

  removeIf(
    tenantId: string,
    entity: string,
    id: string,
    expected: UpdatePrecondition,
  ): Promise<ConditionalRemove> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      removeIfOp(tx, this.table, tenantId, entity, id, expected, this.integrity),
    );
  }

  /** Outside `withTransaction` the lock ends with this call's own transaction. */
  getLocked(
    tenantId: string,
    entity: string,
    id: string,
    lock: RowLock,
  ): Promise<EntityRecord | null> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      getLockedOp(tx, this.table, tenantId, entity, id, lock),
    );
  }

  /** Outside `withTransaction` the lock ends with this call's own transaction, as `getLocked`'s. */
  lockKey(tenantId: string, key: string): Promise<void> {
    return withTenantContext(this.conn, tenantId, (tx) => lockKeyOp(tx, tenantId, key));
  }

  /** Runs `fn` in one tenant-scoped transaction; every op on the supplied store shares it. */
  withTransaction<T>(tenantId: string, fn: (tx: EntityStore) => Promise<T>): Promise<T> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      fn(new TxEntityStore(tx, this.table, tenantId, this.integrity, this.schema)),
    );
  }

  /**
   * Runs `fn` in one tenant-scoped `REPEATABLE READ READ ONLY` transaction (ADR-0620): its list
   * pages, records and aggregates all read one snapshot, and a write inside it is refused.
   */
  withReadSnapshot<T>(
    tenantId: string,
    fn: (tx: EntityStore & EntityAggregator) => Promise<T>,
  ): Promise<T> {
    return withTenantContext(
      this.conn,
      tenantId,
      (tx) => fn(new TxEntityStore(tx, this.table, tenantId, this.integrity, this.schema)),
      undefined,
      SNAPSHOT_READ_ONLY,
    );
  }

  /**
   * Links two rows across a `many_to_many` relation, idempotent via the unique
   * `(tenant_id, left_entity, right_entity, left_id, right_id)` constraint +
   * `ON CONFLICT DO NOTHING`. The (leftEntity, rightEntity) pair arrives in the
   * relation's canonical order, so a link and a later `listLinks` for the same
   * relation address the same rows. RLS confines the write to the tenant.
   */
  async link(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<void> {
    await withTenantContext(this.conn, tenantId, (tx) =>
      linkOn(tx, this.schema, tenantId, leftEntity, rightEntity, leftId, rightId),
    );
  }

  /** Removes an association link; returns whether a link existed. */
  async unlink(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      unlinkOn(tx, this.schema, tenantId, leftEntity, rightEntity, leftId, rightId),
    );
  }

  /**
   * Lists the association links for a relation, optionally narrowed to one side
   * (`{ leftId }` → all rights for a left, `{ rightId }` → all lefts for a
   * right). Returns `{ leftId, rightId }` pairs.
   */
  async listLinks(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: { readonly leftId?: string; readonly rightId?: string } = {},
  ): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
    return withTenantContext(this.conn, tenantId, (tx) =>
      listLinksOn(tx, this.schema, tenantId, leftEntity, rightEntity, opts),
    );
  }

  /** Reports whether two rows are linked across the relation. */
  async isLinked(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `SELECT 1 FROM ${this.linksTable}
          WHERE tenant_id = $1 AND left_entity = $2 AND right_entity = $3 AND left_id = $4 AND right_id = $5
          LIMIT 1`,
        [tenantId, leftEntity, rightEntity, leftId, rightId],
      );
      return res.rowCount > 0;
    });
  }

  /**
   * Counts the association links for a relation, optionally narrowed to one side
   * (`{ leftId }` → number of rights for a left, `{ rightId }` → number of lefts
   * for a right). Mirrors `listLinks`' predicate build; RLS confines the count.
   */
  async countLinks(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: { readonly leftId?: string; readonly rightId?: string } = {},
  ): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const params: unknown[] = [tenantId, leftEntity, rightEntity];
      const where = ["tenant_id = $1", "left_entity = $2", "right_entity = $3"];
      if (opts.leftId !== undefined) {
        params.push(opts.leftId);
        where.push(`left_id = $${params.length.toString()}`);
      }
      if (opts.rightId !== undefined) {
        params.push(opts.rightId);
        where.push(`right_id = $${params.length.toString()}`);
      }
      const res = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${this.linksTable}
          WHERE ${where.join(" AND ")}`,
        params,
      );
      return Number(res.rows[0]?.n ?? "0");
    });
  }

  /**
   * Prunes dangling association links for one `many_to_many` relation — links
   * whose `left_id` no longer names a `leftEntity` record or whose `right_id`
   * no longer names a `rightEntity` record. Unlike the column store (whose join
   * tables carry `ON DELETE CASCADE` FKs), the generic `operate_entity_links`
   * table has no FK to the document rows, so a deleted record leaves its links
   * behind; this is the sweep that removes them. Loads the relation's links +
   * both sides' surviving record ids, decides via the pure `planLinkPrune`, and
   * deletes the dropped set — all in one tenant-scoped transaction (RLS-confined,
   * so it only ever touches the caller's tenant). Intended for a scheduled
   * maintenance job iterating the manifest's m2m relations. With
   * `{dryRun: true}` it computes the same plan but deletes nothing (the
   * transaction is read-only), so `pruned` is the would-be count.
   */
  async pruneDanglingLinks(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: PruneDanglingLinksOptions = {},
  ): Promise<LinkPruneResult> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const linkRows = await tx.query<{ left_id: string; right_id: string }>(
        `SELECT left_id, right_id FROM ${this.linksTable}
          WHERE tenant_id = $1 AND left_entity = $2 AND right_entity = $3`,
        [tenantId, leftEntity, rightEntity],
      );
      const idsFor = async (entity: string): Promise<Set<string>> => {
        const res = await tx.query<{ record_id: string }>(
          `SELECT record_id FROM ${this.table} WHERE tenant_id = $1 AND entity = $2`,
          [tenantId, entity],
        );
        return new Set(res.rows.map((r) => String(r.record_id)));
      };
      const existingLeftIds = await idsFor(leftEntity);
      const existingRightIds =
        leftEntity === rightEntity ? existingLeftIds : await idsFor(rightEntity);
      const plan = planLinkPrune({
        links: linkRows.rows.map((r) => ({
          leftId: String(r.left_id),
          rightId: String(r.right_id),
        })),
        existingLeftIds,
        existingRightIds,
      });
      if (opts.dryRun !== true) {
        for (const link of plan.drop) {
          await tx.query(
            `DELETE FROM ${this.linksTable}
              WHERE tenant_id = $1 AND left_entity = $2 AND right_entity = $3 AND left_id = $4 AND right_id = $5`,
            [tenantId, leftEntity, rightEntity, link.leftId, link.rightId],
          );
        }
      }
      return { pruned: plan.drop.length, kept: plan.keep.length };
    });
  }

  /** Admin/audit count of records for one entity in a tenant (not part of `EntityStore`). */
  async count(tenantId: string, entity: string): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${this.table} WHERE tenant_id = $1 AND entity = $2`,
        [tenantId, entity],
      );
      return Number(res.rows[0]?.n ?? "0");
    });
  }
}
