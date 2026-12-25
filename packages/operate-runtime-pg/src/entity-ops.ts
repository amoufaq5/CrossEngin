import type { PgConnection } from "@crossengin/kernel-pg";
import {
  encodeKeyset,
  keysetOf,
  ListSurfaceUnserveable,
  RecordIdConflict,
  preconditionHolds,
  withoutNullFields,
  type ConditionalRemove,
  type ConditionalUpdate,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type EntityRecord,
  type ListPage,
  type ListQuery,
  type ListValueType,
  type RowLock,
  type UpdatePrecondition,
} from "@crossengin/operate-runtime";

import {
  buildAggregateSql,
  guardedDateText,
  guardedTimeText,
  runAggregateSql,
  type AggregateFieldSqlAdapter,
} from "./aggregate-sql.js";
import {
  buildListSql,
  columnUnavailable,
  guardedNumericCast,
  refusableSurfaces,
  sqlColumn,
  type ColumnExpr,
  type ListSqlAdapter,
} from "./list-sql.js";
import { rawFoldCall } from "./search-function.js";
import { guardedTimestamptzCast } from "./temporal-sql.js";
import { documentRecord, mergeRecord, resolveRecordId, type DocumentRow } from "./records.js";
import {
  checkReferences,
  enforceLockedUnique,
  removeWithReferences,
  rethrowDocumentUniqueViolation,
  type DocumentIntegrityPlan,
} from "./document-integrity.js";

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The JSONB-document entity operations, each parameterized by the transaction
 * connection (`tx`) they run on. The standalone `PostgresEntityStore` wraps each
 * in its own `withTenantContext`; the transaction-bound store passes a shared
 * `tx`, so a whole handler unit (guard → write → effect) commits atomically.
 */

export async function listOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
): Promise<readonly EntityRecord[]> {
  const res = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE tenant_id = $1 AND entity = $2 ORDER BY created_at, record_id`,
    [tenantId, entity],
  );
  return res.rows.map((r) => documentRecord(r.document));
}

/**
 * The JSONB store's list adapter, shared by the list page and the aggregate (ADR-0591) so a filter
 * means one thing through either door.
 */
export function documentListAdapter(valueTypes: ListQuery["valueTypes"]): ListSqlAdapter {
  // `document ->> 'f'` is TEXT whichever way the JSON held the value, so a field the manifest
  // declares numeric is compared through a guarded cast rather than byte-wise — otherwise
  // `"100.00"` sorts before `"9.00"` and `"10"` before `"9"`, and the keyset cursor built from
  // that order skips and repeats rows. A field with no declared type (an admin query, a store
  // used without a manifest) keeps the text comparison it had.
  const valueTypeOf = (field: string): ListValueType => valueTypes?.get(field) ?? "text";
  return {
    // No trigram index exists on `meta.operate_entity_records` — it declares one btree on
    // `(tenant_id, entity)` and no GIN index of any kind — and `pg_trgm` is created nowhere for this
    // store, so the wrapper's per-row call would be pure cost: measured 170.1 ms -> 715.5 ms for a
    // 4-field `?q=` matching nothing over 200,000 rows. `rawFoldCall` is still the pinned
    // two-argument form, and is itself faster than the one-argument `unaccent` it replaces
    // (42.4 ms against 58.0 ms single-field). Whatever gives this store an index must delete this
    // line in the same increment, because it is what makes the predicate unindexable.
    foldText: (sql) => rawFoldCall(sql),
    columnExpr: (field) => {
      // The JSONB store holds plaintext, so there is no encryption arm here: a field it cannot
      // express is one whose name cannot be interpolated into a JSON path at all. Note what it
      // deliberately does NOT answer `not_a_column` for — a field the entity does not declare is a
      // perfectly valid JSON path that yields NULL, which is why this store answered such a filter
      // with *zero* rows where the column store answered with every row. One request, two
      // opposite wrong answers; the kernel refuses the manifest that produces it now, and the
      // honest answer from here is still the SQL, because `document ->> 'nope' = $1` is a real
      // predicate over a real document.
      if (!FIELD_RE.test(field)) return columnUnavailable("unsafe_field_name");
      // The record's own id is its key column, not a path into the document (ADR-0599): `insertOp`
      // writes `record_id` and `document.id` from one `resolveRecordId`, so the two hold one value,
      // and only the column is indexed — through the `(tenant_id, entity, record_id)` unique key —
      // so `?id[in]=…` is an index probe per id rather than a scan of every document of the entity.
      if (field === "id") return sqlColumn("record_id");
      const json = `document ->> '${field}'`;
      switch (valueTypeOf(field)) {
        case "numeric":
          return sqlColumn(`(${guardedNumericCast(json)})`);
        // A `datetime` field is compared as an instant, not as bytes, because the spellings a
        // document can hold are not all the canonical one: a legacy `2026-01-31T19:00:00+09:00` is
        // the same instant as `2026-01-31T10:00:00.000Z` and sorts nine hours away from it as
        // text. Measured live over eight rows, the JSONB store placed such a row five positions
        // from where `ColumnMappedEntityStore` placed it. `date` and `time` get no cast — their
        // canonical spellings are fixed-width and zero-padded, so byte order *is* chronological,
        // and `date_in`/`time_in` are STABLE (so a cast would also be unindexable and
        // `DateStyle`-dependent: `'01/02/2026'::date` is January 2nd under MDY and February 1st
        // under DMY, measured).
        case "timestamptz":
          return sqlColumn(`(${guardedTimestamptzCast(json)})`);
        default:
          return sqlColumn(json);
      }
    },
    castSuffix: (field) => {
      switch (valueTypeOf(field)) {
        case "numeric":
          return "::numeric";
        case "timestamptz":
          return "::timestamptz";
        default:
          return "";
      }
    },
    valueType: valueTypeOf,
    idExpr: "record_id",
  };
}

/**
 * How the JSONB store reads a field for an aggregate (ADR-0591): the document's own text, a numeral
 * and an instant through the same guarded casts the list orders by, so a malformed stored value is
 * NULL — counted as unreadable — rather than an error that fails the whole report.
 */
export function documentAggregateFields(): AggregateFieldSqlAdapter {
  const raw = (field: string): ColumnExpr =>
    FIELD_RE.test(field)
      ? sqlColumn(`(document ->> '${field}')`)
      : columnUnavailable("unsafe_field_name");
  const map = (field: string, f: (json: string) => string): ColumnExpr => {
    const r = raw(field);
    return r.kind === "sql" ? sqlColumn(f(r.sql)) : r;
  };
  return {
    present: (field) => map(field, (j) => `(${j} IS NOT NULL AND ${j} <> '')`),
    text: (field) => raw(field),
    // The canonical `date` spelling is the document's text (ADR-0334), read through a guard so a
    // stored word is no date (ADR-0598); no `::date` cast, which would be `DateStyle`-dependent.
    dateText: (field) => map(field, (j) => `(${guardedDateText(j)})`),
    instant: (field) => map(field, (j) => `(${guardedTimestamptzCast(j)})`),
    numeric: (field) => map(field, (j) => `(${guardedNumericCast(j)})`),
    // A document holds whatever text the write put in it; the guarded cast reads it as the wire
    // form the store's time decorator serves, and a word as no time (ADR-0598).
    timeText: (field) => map(field, (j) => `(${guardedTimeText(j)})`),
  };
}

/** One aggregate over the tenant's documents of one entity, on a connection under its context. */
export async function aggregateOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  query: EntityAggregateQuery,
): Promise<EntityAggregateResult> {
  const built = buildAggregateSql(
    query,
    documentListAdapter(query.valueTypes),
    documentAggregateFields(),
    table,
    [`tenant_id = $1`, `entity = $2`],
    [tenantId, entity],
  );
  return runAggregateSql(tx, query, built);
}

export async function listPageOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  query: ListQuery,
): Promise<ListPage> {
  const params: unknown[] = [tenantId, entity];
  const adapter = documentListAdapter(query.valueTypes);
  const { where, orderBy, unserveable } = buildListSql(
    query,
    adapter,
    [`tenant_id = $1`, `entity = $2`],
    params,
  );
  // `column-store.ts`'s reason: the SQL beside it is the query minus what could not be expressed,
  // so issuing it answers a question the caller did not ask.
  const refusable = refusableSurfaces(unserveable);
  if (refusable.length > 0) throw new ListSurfaceUnserveable(entity, refusable);
  const limitParam = `$${(params.push(query.limit + 1), params.length).toString()}`;
  const res = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE ${where} ORDER BY ${orderBy} LIMIT ${limitParam}`,
    params,
  );
  const rows = res.rows.map((r) => documentRecord(r.document));
  const hasMore = rows.length > query.limit;
  const records = hasMore ? rows.slice(0, query.limit) : rows;
  const last = records[records.length - 1];
  const nextCursor =
    hasMore && last !== undefined ? encodeKeyset(keysetOf(last, query.sort)) : null;
  return { records, nextCursor };
}

export async function getOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
): Promise<EntityRecord | null> {
  const res = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE tenant_id = $1 AND entity = $2 AND record_id = $3 LIMIT 1`,
    [tenantId, entity, id],
  );
  const document = res.rows[0]?.document;
  return document === undefined ? null : documentRecord(document);
}

/**
 * The row-lock clause for each mode. `exclusive` is `FOR NO KEY UPDATE` rather than `FOR UPDATE`:
 * it is the lock the transition's own `UPDATE` takes, it conflicts with `FOR SHARE`, and unlike
 * `FOR UPDATE` it does not block the `FOR KEY SHARE` another transaction's reference check takes —
 * a payment naming an invoice need not wait for that invoice's transition.
 */
export const ROW_LOCK_CLAUSE: Readonly<Record<RowLock, string>> = {
  share: "FOR SHARE",
  exclusive: "FOR NO KEY UPDATE",
};

export async function getLockedOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
  lock: RowLock,
): Promise<EntityRecord | null> {
  const res = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE tenant_id = $1 AND entity = $2 AND record_id = $3 ${ROW_LOCK_CLAUSE[lock]}`,
    [tenantId, entity, id],
  );
  const document = res.rows[0]?.document;
  return document === undefined ? null : documentRecord(document);
}

/**
 * `EntityStore.lockKey` on Postgres (ADR-0617): a transaction-scoped advisory lock on the tenant and
 * the key, which every store flavour takes the same way so a deployment moving between them keeps
 * one lock space. Released when the transaction ends; hashed, so two keys colliding only costs an
 * extra wait, never a missed one.
 */
export const ENTITY_KEY_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtext('operate_entity_key'), hashtext($1))";

export async function lockKeyOp(tx: PgConnection, tenantId: string, key: string): Promise<void> {
  await tx.query(ENTITY_KEY_LOCK_SQL, [`${tenantId}:${key}`]);
}

export async function createOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  record: EntityRecord,
  integrity: DocumentIntegrityPlan | null = null,
): Promise<EntityRecord> {
  const id = resolveRecordId(record);
  const stored: EntityRecord = withoutNullFields({ ...record, id });
  await checkReferences(tx, table, integrity, tenantId, entity, stored, null);
  try {
    await tx.query(
      `INSERT INTO ${table} (tenant_id, entity, record_id, document) VALUES ($1, $2, $3, $4::jsonb)`,
      [tenantId, entity, id, JSON.stringify(stored)],
    );
  } catch (err) {
    if (isDocumentRecordKeyViolation(err)) throw new RecordIdConflict(entity, id);
    rethrowDocumentUniqueViolation(integrity, err);
  }
  await enforceLockedUnique(tx, table, integrity, tenantId, entity, id, stored, null);
  return stored;
}

/**
 * The catalog's unique constraint on `(tenant_id, entity, record_id)` — the record's own key on this
 * store, since `meta.operate_entity_records`' primary key is a surrogate `id` that no caller names.
 * Spelled here because this package does not import the catalog at runtime; `entity-ops.test.ts`
 * asserts it against `META_OPERATE_ENTITY_RECORDS`, so a rename there fails a test rather than
 * turning the race's 409 back into a 500.
 */
export const DOCUMENT_RECORD_KEY_CONSTRAINT = "operate_entity_records_tenant_entity_record_key";

/**
 * Whether `err` is a `23505` on the record key: a second create of an id the tenant already holds
 * for this entity. The create handler's pre-flight `get` cannot see an uncommitted row, so the loser
 * of two concurrent creates arrives here (ADR-0417 Q2) and is told `id_conflict` rather than 500.
 */
export function isDocumentRecordKeyViolation(err: unknown): boolean {
  return (
    (err as { readonly code?: unknown } | null)?.code === "23505" &&
    (err as { readonly constraint?: unknown }).constraint === DOCUMENT_RECORD_KEY_CONSTRAINT
  );
}

export async function updateOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
  patch: EntityRecord,
  integrity: DocumentIntegrityPlan | null = null,
): Promise<EntityRecord | null> {
  const existing = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE tenant_id = $1 AND entity = $2 AND record_id = $3 FOR UPDATE`,
    [tenantId, entity, id],
  );
  const current = existing.rows[0]?.document;
  if (current === undefined) return null;
  return writeMerged(tx, table, tenantId, entity, id, current, patch, integrity);
}

/**
 * `updateOp` with a precondition, compared against the document this statement holds `FOR UPDATE`.
 * Under READ COMMITTED a `SELECT … FOR UPDATE` that waited on a concurrent writer returns that
 * writer's committed version, not the one this transaction saw earlier — so the comparison is
 * against the newest row and the write cannot interleave with another, which is the whole point.
 */
export async function updateIfOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
  patch: EntityRecord,
  expected: UpdatePrecondition,
  integrity: DocumentIntegrityPlan | null = null,
): Promise<ConditionalUpdate> {
  const existing = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE tenant_id = $1 AND entity = $2 AND record_id = $3 FOR UPDATE`,
    [tenantId, entity, id],
  );
  const current = existing.rows[0]?.document;
  if (current === undefined) return { kind: "not_found" };
  if (!preconditionHolds(current, expected)) return { kind: "precondition_failed" };
  return {
    kind: "updated",
    record: await writeMerged(tx, table, tenantId, entity, id, current, patch, integrity),
  };
}

async function writeMerged(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
  current: EntityRecord,
  patch: EntityRecord,
  integrity: DocumentIntegrityPlan | null,
): Promise<EntityRecord> {
  const merged = mergeRecord(current, patch, id);
  await checkReferences(tx, table, integrity, tenantId, entity, merged, current);
  try {
    await tx.query(
      `UPDATE ${table} SET document = $4::jsonb, updated_at = now() WHERE tenant_id = $1 AND entity = $2 AND record_id = $3`,
      [tenantId, entity, id, JSON.stringify(merged)],
    );
  } catch (err) {
    rethrowDocumentUniqueViolation(integrity, err);
  }
  await enforceLockedUnique(tx, table, integrity, tenantId, entity, id, merged, current);
  return merged;
}

/**
 * `removeOp` with a precondition, compared against the document held `FOR UPDATE` — `updateIfOp`'s
 * shape, and for its reason: a `SELECT … FOR UPDATE` that waited on a concurrent writer returns that
 * writer's committed version, so a delete decided on a state another transaction has since moved
 * matches nothing.
 */
export async function removeIfOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
  expected: UpdatePrecondition,
  integrity: DocumentIntegrityPlan | null = null,
): Promise<ConditionalRemove> {
  const existing = await tx.query<DocumentRow>(
    `SELECT document FROM ${table} WHERE tenant_id = $1 AND entity = $2 AND record_id = $3 FOR UPDATE`,
    [tenantId, entity, id],
  );
  const current = existing.rows[0]?.document;
  if (current === undefined) return { kind: "not_found" };
  if (!preconditionHolds(current, expected)) return { kind: "precondition_failed" };
  const removed = await removeOp(tx, table, tenantId, entity, id, integrity);
  return removed ? { kind: "removed" } : { kind: "not_found" };
}

export async function removeOp(
  tx: PgConnection,
  table: string,
  tenantId: string,
  entity: string,
  id: string,
  integrity: DocumentIntegrityPlan | null = null,
): Promise<boolean> {
  if (integrity !== null && integrity.enforceReferences) {
    return removeWithReferences(tx, table, integrity, tenantId, entity, id);
  }
  const res = await tx.query(
    `DELETE FROM ${table} WHERE tenant_id = $1 AND entity = $2 AND record_id = $3`,
    [tenantId, entity, id],
  );
  return res.rowCount > 0;
}
