import { quoteIdent } from "@crossengin/kernel/ddl";
import type { PgConnection } from "@crossengin/kernel-pg";
import type { Manifest } from "@crossengin/kernel/manifest";

import { bootSchemaErasurePlan } from "./boot-schema-targets.js";
import { columnPlansForManifest } from "./column-plan.js";

/**
 * Moving one tenant's column-store records between two schemas (ADR-0523).
 *
 * A company on the shared boot schema that is given an industry pack has to be served the pack from
 * its own schema: the pack redefines some entities (retail's `SalesOrder`, construction's `WorkOrder`
 * and `Project`) whose tables share a name with the deployment's and have an incompatible column
 * set, so they cannot live beside them. Serving the company from its own schema without its existing
 * rows would strand every record it holds, so the rows move with it — inside the transaction that
 * records the assignment, so a company is never served from one schema while its rows sit in the
 * other.
 *
 * The caller's transaction must carry the tenant's RLS context: every statement here names the
 * tenant explicitly as well (`tenant_id = $1`), which is the only confinement on a session RLS does
 * not confine (ADR-0349's reason for the predicate on the rekey).
 */

export interface RelocationSide {
  readonly schema: string;
  readonly manifest: Manifest;
}

export interface RelocatedTable {
  readonly table: string;
  readonly rows: number;
}

export interface RelocationReport {
  readonly moved: readonly RelocatedTable[];
  readonly movedRows: number;
}

/** Why a relocation refused before writing anything. */
export const RELOCATION_REFUSALS = [
  "shape_differs_and_holds_rows",
  "table_absent_and_holds_rows",
] as const;
export type RelocationRefusalReason = (typeof RELOCATION_REFUSALS)[number];

export class RelocationRefused extends Error {
  constructor(
    readonly reason: RelocationRefusalReason,
    readonly tables: readonly RelocatedTable[],
  ) {
    super(
      `${reason}: ${tables.map((t) => `${t.table} (${t.rows.toString()})`).join(", ")} ` +
        "cannot move between the two schemas because their tables do not have one shape",
    );
    this.name = "RelocationRefused";
  }
}

/** A relocation whose copied and removed counts disagree: thrown so the transaction rolls back. */
export class RelocationIncomplete extends Error {
  constructor(
    readonly table: string,
    readonly expected: number,
    readonly copied: number,
  ) {
    super(`relocating ${table}: ${expected.toString()} rows held, ${copied.toString()} copied`);
    this.name = "RelocationIncomplete";
  }
}

interface ColumnShape {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
}

const COLUMN_SHAPE_SQL =
  "SELECT n.nspname AS schema, c.relname AS table, a.attname AS column," +
  " format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null" +
  " FROM pg_catalog.pg_attribute a" +
  " JOIN pg_catalog.pg_class c ON c.oid = a.attrelid" +
  " JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace" +
  " WHERE n.nspname = ANY($1::text[]) AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped" +
  " ORDER BY n.nspname, c.relname, a.attnum";

async function tableShapes(
  tx: PgConnection,
  schemas: readonly string[],
): Promise<ReadonlyMap<string, readonly ColumnShape[]>> {
  const result = await tx.query<{
    schema: unknown;
    table: unknown;
    column: unknown;
    type: unknown;
    not_null: unknown;
  }>(COLUMN_SHAPE_SQL, [schemas]);
  const out = new Map<string, ColumnShape[]>();
  for (const row of result.rows) {
    const key = `${String(row.schema)}.${String(row.table)}`;
    const list = out.get(key) ?? [];
    list.push({ name: String(row.column), type: String(row.type), notNull: row.not_null === true });
    out.set(key, list);
  }
  return out;
}

function sameShape(a: readonly ColumnShape[], b: readonly ColumnShape[]): boolean {
  if (a.length !== b.length) return false;
  const byName = new Map(b.map((c) => [c.name, c] as const));
  return a.every((c) => {
    const other = byName.get(c.name);
    return other !== undefined && other.type === c.type && other.notNull === c.notNull;
  });
}

function qualified(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

async function countRows(
  tx: PgConnection,
  schema: string,
  table: string,
  tenantId: string,
): Promise<number> {
  const result = await tx.query<{ n: unknown }>(
    `SELECT count(*) AS n FROM ${qualified(schema, table)} WHERE tenant_id = $1`,
    [tenantId],
  );
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * The tenant's record count in each named entity's table in `side`, `0` where the table does not
 * exist. Store-specific counterpart of the document store's `entity`-keyed count, so the two stores
 * answer "does this company hold records of X" from where each keeps them.
 */
export async function countTenantColumnRecords(
  tx: PgConnection,
  side: RelocationSide,
  tenantId: string,
  entities: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const plans = columnPlansForManifest(side.manifest, { schema: side.schema });
  const shapes = await tableShapes(tx, [side.schema]);
  const out = new Map<string, number>();
  for (const entity of entities) {
    const plan = plans.get(entity);
    if (plan === undefined || !shapes.has(`${side.schema}.${plan.table}`)) {
      out.set(entity, 0);
      continue;
    }
    out.set(entity, await countRows(tx, side.schema, plan.table, tenantId));
  }
  return out;
}

/**
 * Moves every row `tenantId` holds in `from`'s tables into the same-named tables of `to`, then
 * removes them from `from`.
 *
 * A table moves when it exists on both sides with **one shape** (same columns, types and
 * nullability) — every table the pack inherits unchanged. A table whose shape differs, or that `to`
 * lacks, is left alone when the tenant holds nothing in it, and **refuses the whole relocation**
 * before any write when it does: those rows have nowhere to go that would not re-read them under a
 * definition they were not written in.
 *
 * Inserts follow `to`'s create order (the reverse of its deletion order), with each reference the
 * deletion order had to give up inserted `NULL` and filled after every row is in; deletes follow
 * `from`'s deletion order. A copied count that is not the held count throws, so the transaction
 * rolls back rather than half-moving a company. There is no `ON CONFLICT`: a row that collides in
 * `to` raises, because silently dropping one copy is the loss this exists to prevent.
 */
export async function relocateTenantRecords(
  tx: PgConnection,
  input: { readonly tenantId: string; readonly from: RelocationSide; readonly to: RelocationSide },
): Promise<RelocationReport> {
  const { tenantId, from, to } = input;
  const fromPlan = bootSchemaErasurePlan(from.manifest, { schema: from.schema });
  const toPlan = bootSchemaErasurePlan(to.manifest, { schema: to.schema });
  const shapes = await tableShapes(tx, [...new Set([from.schema, to.schema])]);
  const fromTables = fromPlan.targets.map((t) => t.table);
  const toTables = new Set(toPlan.targets.map((t) => t.table));

  const movable: string[] = [];
  const held = new Map<string, number>();
  const shapeDiffers: RelocatedTable[] = [];
  const absent: RelocatedTable[] = [];
  for (const table of fromTables) {
    const source = shapes.get(`${from.schema}.${table}`);
    if (source === undefined) continue;
    const rows = await countRows(tx, from.schema, table, tenantId);
    held.set(table, rows);
    const target = shapes.get(`${to.schema}.${table}`);
    if (!toTables.has(table) || target === undefined) {
      if (rows > 0) absent.push({ table, rows });
      continue;
    }
    if (!sameShape(source, target)) {
      if (rows > 0) shapeDiffers.push({ table, rows });
      continue;
    }
    movable.push(table);
  }
  if (shapeDiffers.length > 0)
    throw new RelocationRefused("shape_differs_and_holds_rows", shapeDiffers);
  if (absent.length > 0) throw new RelocationRefused("table_absent_and_holds_rows", absent);

  // References the target's order gave up, by table: inserted NULL, then filled from the source.
  const relaxedByTable = new Map<string, string[]>();
  const toPlans = columnPlansForManifest(to.manifest, { schema: to.schema });
  for (const relaxed of toPlan.relaxed) {
    const [entity, field] = relaxed.reference.split(".");
    const plan = entity === undefined ? undefined : toPlans.get(entity);
    const column = plan?.columns.find((c) => c.field === field)?.column;
    if (plan === undefined || column === undefined) continue;
    const list = relaxedByTable.get(plan.table) ?? [];
    list.push(column);
    relaxedByTable.set(plan.table, list);
  }

  const movableSet = new Set(movable);
  const insertOrder = [...toPlan.targets]
    .reverse()
    .map((t) => t.table)
    .filter((t) => movableSet.has(t));
  const moved: RelocatedTable[] = [];
  for (const table of insertOrder) {
    const expected = held.get(table) ?? 0;
    if (expected === 0) continue;
    const columns = (shapes.get(`${from.schema}.${table}`) ?? []).map((c) => c.name);
    const relaxed = new Set(relaxedByTable.get(table) ?? []);
    const list = columns.map(quoteIdent).join(", ");
    const select = columns.map((c) => (relaxed.has(c) ? "NULL" : quoteIdent(c))).join(", ");
    const inserted = await tx.query(
      `INSERT INTO ${qualified(to.schema, table)} (${list}) SELECT ${select} FROM ${qualified(from.schema, table)}` +
        " WHERE tenant_id = $1",
      [tenantId],
    );
    const copied = inserted.rowCount ?? 0;
    if (copied !== expected) throw new RelocationIncomplete(table, expected, copied);
    moved.push({ table, rows: copied });
  }
  for (const [table, columns] of relaxedByTable) {
    if ((held.get(table) ?? 0) === 0 || !movableSet.has(table)) continue;
    const assignments = columns.map((c) => `${quoteIdent(c)} = s.${quoteIdent(c)}`).join(", ");
    await tx.query(
      `UPDATE ${qualified(to.schema, table)} AS d SET ${assignments} FROM ${qualified(from.schema, table)} AS s` +
        " WHERE d.tenant_id = $1 AND s.tenant_id = $1 AND d.id = s.id",
      [tenantId],
    );
  }
  for (const table of fromTables) {
    if (!movableSet.has(table) || (held.get(table) ?? 0) === 0) continue;
    await tx.query(`DELETE FROM ${qualified(from.schema, table)} WHERE tenant_id = $1`, [tenantId]);
  }
  for (const { table, rows } of moved) {
    const left = await countRows(tx, from.schema, table, tenantId);
    if (left !== 0) throw new RelocationIncomplete(table, rows, rows - left);
  }
  return { moved, movedRows: moved.reduce((n, t) => n + t.rows, 0) };
}

/**
 * Whether `tenantId` holds any row in `schema`'s tables of `manifest`, in one statement: the cheap
 * probe a straggler sweep runs before deciding there is anything to move.
 */
export async function tenantHoldsColumnRecords(
  tx: PgConnection,
  side: RelocationSide,
  tenantId: string,
): Promise<boolean> {
  const plan = bootSchemaErasurePlan(side.manifest, { schema: side.schema });
  const shapes = await tableShapes(tx, [side.schema]);
  const present = plan.targets.filter((t) => shapes.has(`${side.schema}.${t.table}`));
  if (present.length === 0) return false;
  const probes = present.map(
    (t) => `(SELECT 1 FROM ${qualified(side.schema, t.table)} WHERE tenant_id = $1 LIMIT 1)`,
  );
  const result = await tx.query(
    `SELECT 1 AS held FROM (${probes.join(" UNION ALL ")}) AS p LIMIT 1`,
    [tenantId],
  );
  return result.rows.length > 0;
}
