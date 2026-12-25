import { foreignKeyBaseName, qualifyTable, quoteIdent } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  applyStatementStop,
  ensurePgcryptoExtension,
  isoCalendarDate,
  isoInstant,
  pgpSymDecryptExpr,
  pgpSymEncryptExpr,
  readRowsWithUnreadable,
  SNAPSHOT_READ_ONLY,
  textIdentity,
  type ApplyStatementStop,
  type PgConnection,
  type PgQueryResult,
  type PgTransactionOptions,
} from "@crossengin/kernel-pg";
import {
  encodeKeyset,
  keysetOf,
  ListRowUnreadable,
  ListSurfaceUnserveable,
  RecordIdConflict,
  ReferencedRecordInUse,
  ReferenceNotFound,
  UniqueViolation,
  toDateWire,
  toDecimalWire,
  toTimeWire,
  type ConditionalRemove,
  type ConditionalUpdate,
  type DecimalSpec,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type EntityAggregator,
  type EntityRecord,
  type EntityStore,
  type KeysetCursor,
  type ListPage,
  type ListQuery,
  type ListSort,
  type ListValueType,
  type RowLock,
  type ReadSnapshotStore,
  type TransactionalEntityStore,
  type UpdatePrecondition,
} from "@crossengin/operate-runtime";

import type { OnDelete } from "@crossengin/types/meta-schema";

import {
  buildListSql,
  columnUnavailable,
  isSqlSafeNumericText,
  nullDroppedSortComponents,
  refusableSurfaces,
  sqlColumn,
  guardedNumericCast,
  type ColumnExpr,
  type ListSqlAdapter,
} from "./list-sql.js";
import {
  buildAggregateSql,
  guardedTimeText,
  runAggregateSql,
  type AggregateFieldSqlAdapter,
} from "./aggregate-sql.js";
import { lockKeyOp, ROW_LOCK_CLAUSE } from "./entity-ops.js";
import { guardedTimestamptzCast, isDatetimeComparable } from "./temporal-sql.js";
import {
  columnIndex,
  columnPlansForManifest,
  joinTablePlansForManifest,
  plansRequirePgcrypto,
  relationDeleteIndex,
  type ColumnMapping,
  type EntityTablePlan,
  type JoinTablePlan,
} from "./column-plan.js";
import {
  emitManifestSchemaDdl,
  emitUniqueIndexDdl,
  MILLISECOND_NOW_SQL,
  uniqueIndexFields,
  uniqueWithheldFor,
  type UniqueWithheld,
} from "./entity-ddl.js";
import { resolveRecordId } from "./records.js";
import {
  applyBootStatement,
  indexValidity,
  renderMillisecondNowDefault,
  renderTenantIsolationQual,
  type BootDdlOptions,
} from "./boot-ddl.js";
import {
  ensureDeclaredIndexes,
  planColumnStoreIndexes,
  type DeclaredIndexPlan,
} from "./declared-indexes.js";
import {
  SEARCH_FUNCTION_ADMITS_INDEX,
  ensureSearchFunction,
  searchFunctionCall,
  searchFunctionLine,
} from "./search-function.js";
import { withTenantContext } from "./tenant-context.js";
import {
  ColumnSchemaNotProvisioned,
  columnSchemaGrantSql,
  probeColumnSchemaAuthority,
  verifyColumnSchema,
  verifyUniqueIndexes,
  type UniqueIndexShortfall,
} from "./column-schema-provisioning.js";
import {
  isLosslessNumericWidening,
  NumericColumnsNarrowerThanPlanned,
  numericNarrowerThanPlanned,
  numericTypmod,
  numericWideningSql,
} from "./numeric-widening.js";

/**
 * What `ensureSchema` did: applied the DDL (this session may), or verified a schema an owner had
 * already provisioned (this session may not, and the schema passed). `role` is the verifying role
 * and `null` on the applying arm, which reads no role.
 */
export interface ColumnSchemaEnsured {
  readonly mode: "applied" | "verified";
  readonly role: string | null;
  readonly schema: string | null;
  /**
   * On the verifying arm, the declared unique indexes the schema lacks or holds invalid; always empty
   * on the applying arm, whose refusals reach `onUniqueIndexRefused` as they happen.
   */
  readonly uniqueIndexes: readonly UniqueIndexShortfall[];
}

/**
 * Provisions the database-wide extensions this store's DDL depends on: `pgcrypto`
 * only when some column is stored as ciphertext, and `unaccent` + `pg_trgm`
 * always — the `contains` (substring) filter folds accents through `unaccent()`
 * and is accelerated by the per-text-column trigram GIN indexes the entity DDL
 * emits.
 *
 * Separate from the schema DDL because installing an extension is a
 * database-wide act, not part of any one schema, and because the per-tenant
 * applier runs its schema DDL inside a transaction while extension provisioning
 * is shared ground that must not be rolled back with one tenant's refusal.
 */
export async function ensureColumnStoreExtensions(
  conn: PgConnection,
  needsPgcrypto: boolean,
): Promise<void> {
  if (needsPgcrypto) await ensurePgcryptoExtension(conn);
  await conn.query("CREATE EXTENSION IF NOT EXISTS unaccent;");
  await conn.query("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
  // The IMMUTABLE wrapper is a prerequisite of this store's **DDL**, not only of its query builder:
  // `emitEntityTableDdl`'s trigram index expression names `public.ce_unaccent(text)`, so in a state
  // the function cannot back an index every `CREATE INDEX … gin (…)` raises — uncaught in
  // `ensureSchema`'s loop on this path, and inside one transaction on the per-tenant path, where an
  // abort routes the tenant to the JSONB fallback and ADR-0314's "their data is in a different place
  // than they think".
  //
  // Here and deliberately **not** in `ensureSearchFunction`: that function takes a connection and
  // nothing else, so a throw inside it could not be conditioned on the store and would refuse
  // `--store pg`, which names `ce_unaccent` nowhere (ADR-0352's refusing-a-deployment-that-works).
  // This is also the one place **both** column-store call sites pass through —
  // `applyTenantManifestSchema` calls this and never `ensureSearchExtension` — and it runs outside
  // that function's transaction, which is what makes this a refusal rather than an abort.
  //
  // `=== false` and not `!== true`, which is the one decision here. `false` is the three **measured**
  // states where the `CREATE INDEX` raises (`absent`, `volatility_differs`, `dictionary_absent`);
  // `null` is `unreadable`, which `SEARCH_FUNCTION_ADMITS_INDEX` documents as *nothing was
  // established, so nothing is claimed* (ADR-0331), and collapsing it into `false` would discard the
  // distinction that map exists to encode and refuse on an unestablished fact — ADR-0334's
  // `missing`-versus-`unreachable`, as `proof-version-probe.ts` applies it. It costs little either
  // way: the probe reaches `unreadable` only when the catalog read *throws*, and the next statement
  // is this store's own DDL on the same connection. `body_differs` is `true` here on purpose — an
  // index *can* be built from a replaced body, and that it would be built from the wrong output is
  // `SEARCH_FUNCTION_ANSWERS_TRUSTED`'s finding rather than a DDL refusal.
  const search = await ensureSearchFunction(conn);
  if (SEARCH_FUNCTION_ADMITS_INDEX[search.state] === false) {
    throw new Error(searchFunctionLine(search, "pg-columns"));
  }
}

/**
 * The default SQL *reference* yielding the column-encryption key — never the raw
 * key text. Overridable via `encryptionKeyRef`; matches the kernel-pg
 * `crossengin-pg encrypt` default.
 */
export const DEFAULT_ENCRYPTION_KEY_REF = "current_setting('app.column_encryption_key')";

/**
 * The transaction-local GUC `DEFAULT_ENCRYPTION_KEY_REF` reads the pgcrypto key
 * out of. Named here rather than spelled a second time inside the ref, so the
 * setter and the reader cannot drift — ADR-0332's `FEATURE_FLAG_COLUMN_NAMES`
 * defect is exactly two spellings of one name.
 */
export const COLUMN_ENCRYPTION_KEY_SETTING = "app.column_encryption_key";

/**
 * Resolves the pgcrypto key *value* for one tenant. The key travels as a bound
 * transaction-local GUC, never in SQL text.
 *
 * A function rather than a string because the key is a per-tenant fact a
 * deployment may have to fetch (a KMS unwrap, a per-tenant DEK row), and because
 * a captured string would pin whatever was true at construction — see the note
 * on `TenantColumnStoreRegistry`'s cache.
 */
export type ColumnEncryptionKeySource = (tenantId: string) => string | Promise<string>;

/**
 * No route can supply the pgcrypto key this store's encrypted columns need, so
 * nothing it serves for those entities could be written or read.
 *
 * Raised at **construction**, which is the whole point: before this, a manifest
 * declaring a `phi`/`regulated` field provisioned its `BYTEA` column, served
 * every other field, and answered **500** on the first PHI write
 * (`unrecognized configuration parameter "app.column_encryption_key"`), because
 * `DEFAULT_ENCRYPTION_KEY_REF` reads a GUC nothing in the workspace ever set.
 * ADR-0334 made the same conversion for an unservable `duration` column: a
 * failure that is certain at plan time belongs at plan time, where it names the
 * entity and the field instead of arriving as one route's 500.
 */
export class ColumnEncryptionUnavailable extends Error {
  /** `Entity.field (classification)` for each column that cannot be served. */
  readonly columns: readonly string[];

  constructor(message: string, columns: readonly string[]) {
    super(message);
    this.name = "ColumnEncryptionUnavailable";
    this.columns = columns;
  }
}

/**
 * Raised by `ensureSchema` when a column the plan encrypts at rest already exists with another
 * type — a field reclassified `phi`/`regulated` after its table was created.
 *
 * `ADD COLUMN IF NOT EXISTS` leaves such a column as it was, so the plan says `BYTEA` and the
 * database says `TEXT`: every write stores the ciphertext's text rendering and every read raises
 * `function pgp_sym_decrypt(text, text) does not exist`, a 500 per request on that entity. Refused
 * at boot by name, ADR-0334's conversion, because no per-request answer can be right.
 *
 * The remedy is stated narrowly because the obvious one is wrong: `crossengin-pg encrypt` rewrites
 * a whole column under **one** key with no tenant predicate, while this store reads each tenant's
 * rows under that tenant's own derived key — so it is correct only for a table every row of which
 * belongs to the one tenant whose key it is given. No per-tenant conversion ships.
 */
export class EncryptedColumnNotCiphertext extends Error {
  /** `schema.table.column (type)` for each column the plan encrypts and the database does not. */
  readonly columns: readonly string[];

  constructor(columns: readonly string[]) {
    super(
      `${columns.length.toString()} column(s) this manifest encrypts at rest are not BYTEA in the ` +
        `database, so their entity cannot be read or written: ${columns.join(", ")}. The field was ` +
        "classified phi/regulated after its column was created, and an additive migration does not " +
        "change a column's type. A column holding no rows can be converted with ALTER TABLE … " +
        "ALTER COLUMN … TYPE bytea USING NULL; a populated one must be re-encrypted per tenant under " +
        "that tenant's own key, which no shipped command does (crossengin-pg encrypt uses one key " +
        "for every row, so it is correct only where every row belongs to one tenant).",
    );
    this.name = "EncryptedColumnNotCiphertext";
    this.columns = columns;
  }
}

/**
 * The catalog read behind `EncryptedColumnNotCiphertext`. Exported so a fake can recognise it.
 * `pg_catalog` is readable by every role, so a non-owner serving session answers it too.
 */
export const ENCRYPTED_COLUMN_TYPE_SQL =
  "SELECT c.relname AS table_name, a.attname AS column_name, " +
  "format_type(a.atttypid, a.atttypmod) AS column_type " +
  "FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid " +
  "JOIN pg_namespace n ON n.oid = c.relnamespace " +
  "WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped";

/**
 * The live type of every `numeric` column of the named tables (ADR-0528) — the widening's own read,
 * kept apart from {@link ENCRYPTED_COLUMN_TYPE_SQL} so each probe is asked only when its question is.
 */
export const NUMERIC_COLUMN_TYPE_SQL =
  "SELECT c.relname AS table_name, a.attname AS column_name, " +
  "format_type(a.atttypid, a.atttypmod) AS column_type " +
  "FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid " +
  "JOIN pg_namespace n ON n.oid = c.relnamespace " +
  "WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND a.attnum > 0 AND NOT a.attisdropped " +
  "AND a.atttypid = 'numeric'::regtype";

/** Postgres's unique-violation SQLSTATE. One spelling, named rather than inline. */
const PG_UNIQUE_VIOLATION = "23505";
/** Postgres's foreign-key-violation SQLSTATE: a dangling reference on write, a referenced row on delete. */
const PG_FOREIGN_KEY_VIOLATION = "23503";

/** Postgres's identifier limit, which it truncates a derived constraint name to. */
const PG_IDENTIFIER_MAX = 63;

/**
 * The name Postgres gives the unnamed `PRIMARY KEY ("tenant_id", "id")` `emitEntityTableDdl`
 * writes: `<table>_pkey`, with the table name truncated so the whole fits 63 bytes. Table names
 * here are ASCII identifiers, so bytes and characters agree.
 */
export function entityPrimaryKeyConstraintName(table: string): string {
  return `${table.slice(0, PG_IDENTIFIER_MAX - "_pkey".length)}_pkey`;
}

/**
 * Whether `err` is a `23505` on this table's own primary key — i.e. a second create of an id the
 * tenant already holds. The pre-flight `get` in the create handler cannot see a row a concurrent
 * transaction has not committed, so two creates of one new id both pass it and the loser arrives
 * here; before `RecordIdConflict` it escaped as the handler's fixed 500 (ADR-0417 Q2).
 */
export function isPrimaryKeyViolation(err: unknown, table: string): boolean {
  return (
    (err as { readonly code?: unknown } | null)?.code === PG_UNIQUE_VIOLATION &&
    (err as { readonly constraint?: unknown }).constraint === entityPrimaryKeyConstraintName(table)
  );
}

/**
 * Why a unique index could not be built. Three members and not a free string, because the remedy
 * differs and an operator acts on the remedy: `duplicates` is the rows (deduplicate, then re-run),
 * `timed_out` is another session or the table's size (find the lock or raise the bound, then
 * re-run), and `other` is neither (read the detail). Before ADR-0474 every refusal was reported as
 * the first, so a boot that lost a lock race told an operator to deduplicate a table holding no
 * duplicates.
 */
export const UNIQUE_INDEX_REFUSAL_CAUSES = ["duplicates", "timed_out", "other"] as const;
export type UniqueIndexRefusalCause = (typeof UNIQUE_INDEX_REFUSAL_CAUSES)[number];

/** Decided by SQLSTATE: `23505` is duplicates, a lock or statement timeout is `timed_out`. */
export function uniqueIndexRefusalCause(err: unknown): UniqueIndexRefusalCause {
  if ((err as { readonly code?: unknown } | null)?.code === PG_UNIQUE_VIOLATION)
    return "duplicates";
  if (applyStatementStop(err) !== null) return "timed_out";
  return "other";
}

/** What `onUniqueIndexRefused` is told beside the statement: the field the index enforces, and why. */
export interface UniqueIndexRefusalFacts {
  readonly field: string;
  readonly cause: UniqueIndexRefusalCause;
}

/**
 * A boot DDL statement stopped by `lock_timeout` or `statement_timeout` after `applyBootStatement`'s
 * retries, re-raised naming **the table and the act**.
 *
 * Without it a boot behind another session's `ACCESS EXCLUSIVE` lock failed with Postgres's own
 * `canceling statement due to lock timeout`, which names neither the table nor the statement — so an
 * operator could not tell which of the 1,274 statements an `erp-core` boot issues was waiting, nor
 * on what (ADR-0444 Q6). The tables come from the statement itself, restricted to the ones this
 * store plans, which every statement it emits names at least one of (measured on `erp-core`: 1,274
 * of 1,274; 75 name two, a foreign key locking both its tables, and both are named).
 */
export class BootDdlStopped extends Error {
  readonly stop: ApplyStatementStop;
  readonly tables: readonly string[];
  readonly action: string;
  override readonly cause: unknown;

  constructor(stop: ApplyStatementStop, tables: readonly string[], action: string, cause: unknown) {
    const on = tables.length === 0 ? "a table this store plans" : tables.join(" and ");
    // The lookup names the tables themselves, so it can be pasted as it stands — the first draft
    // printed a `'<table>'` placeholder beside the very table name it had just named (found live).
    const relations =
      tables.length === 0
        ? "l.relation = '<table>'::regclass"
        : `l.relation IN (${tables.map((t) => `'${t.replace(/'/g, "''")}'::regclass`).join(", ")})`;
    const remedy =
      stop === "lock_timeout"
        ? `another session holds a lock on ${on} that this statement needs; find it with ` +
          `SELECT l.pid, l.mode, a.query FROM pg_locks l JOIN pg_stat_activity a USING (pid) ` +
          `WHERE ${relations} AND l.granted, then end that session or let it finish, and restart`
        : // Not "raise it": the bound is `applyBootStatement`'s `SET LOCAL`, which overrides the
          // session's `--pg-statement-timeout-ms` and which no flag reaches, so that remedy could
          // not be followed (found in review).
          `the statement ran past the boot DDL's fixed statement timeout, which no flag raises; ` +
          `run that ${action} on ${on} by hand as the table's owner while it is quiet, then restart`;
    super(`schema DDL stopped by ${stop} on ${on} (${action}): ${remedy}`);
    this.name = "BootDdlStopped";
    this.stop = stop;
    this.tables = tables;
    this.action = action;
    this.cause = cause;
  }
}

/** The DDL act a boot statement performs, read off its first DDL clause — for a refusal's sentence. */
const BOOT_DDL_ACTIONS: readonly (readonly [RegExp, string])[] = [
  [/\bCREATE TABLE\b/, "CREATE TABLE"],
  [/\bCREATE (?:UNIQUE )?INDEX\b/, "CREATE INDEX"],
  [/\bCREATE POLICY\b|\bDROP POLICY\b/, "policy"],
  [/\bADD CONSTRAINT\b[^;]*\bFOREIGN KEY\b/, "ADD FOREIGN KEY"],
  [/\bADD CONSTRAINT\b/, "ADD CONSTRAINT"],
  [/\bADD COLUMN\b/, "ADD COLUMN"],
  [/\bALTER COLUMN\b/, "ALTER COLUMN"],
  [/\b(?:ENABLE|FORCE) ROW LEVEL SECURITY\b/, "row level security"],
  [/\bCOMMENT ON\b/, "COMMENT ON"],
];

/** The planned tables a statement names, in order of first appearance, and its act. */
export function describeBootDdlStatement(
  sql: string,
  schema: string,
  plannedTables: ReadonlySet<string>,
): { readonly tables: readonly string[]; readonly action: string } {
  const prefix = `${quoteIdent(schema)}.`;
  const tables: string[] = [];
  for (const m of sql.matchAll(/"((?:[^"]|"")+)"\."((?:[^"]|"")+)"/g)) {
    const qualified = `"${m[1]!}".`;
    const table = m[2]!.replaceAll('""', '"');
    if (qualified !== prefix || !plannedTables.has(table)) continue;
    const named = `${schema}.${table}`;
    if (!tables.includes(named)) tables.push(named);
  }
  const action = BOOT_DDL_ACTIONS.find(([re]) => re.test(sql))?.[1] ?? "DDL";
  return { tables, action };
}

export interface ColumnMappedEntityStoreOptions {
  readonly schema?: string;
  /** SQL expression yielding the pgcrypto key (a reference, never the raw key). */
  readonly encryptionKeyRef?: string;
  /**
   * Resolves the pgcrypto key *value* for one tenant. The key travels as a bound
   * transaction-local GUC, never in SQL text.
   */
  readonly encryptionKey?: ColumnEncryptionKeySource;
  /**
   * Called once per unique index `ensureSchema` could not create, with the SQL.
   *
   * It exists because these statements are the one class in this emitter whose outcome depends on
   * **existing data**: adding a unique index to a populated table holding duplicates raises
   * `23505`, and no `IF NOT EXISTS` helps because the condition is in the rows. Taking the
   * deployment down over rows this code cannot deduplicate would be the wrong trade — the table
   * serves perfectly well without the index, minus the guarantee — so the failure is reported and
   * the boot goes on. Absent, a failure is swallowed, which is why `node.ts` always supplies it.
   *
   * The fourth argument says **which field** and **why** (ADR-0474). Every refusal used to be
   * reported as duplicates — "Deduplicate, then run" — while the statement can equally fail on a
   * lock it waited for and did not get, or on a statement timeout over a large table, where
   * deduplicating is a remedy that cannot work (ADR-0334). `cause` is decided from the SQLSTATE, so
   * only a `23505` is called duplicates.
   */
  readonly onUniqueIndexRefused?: (
    entity: string,
    sql: string,
    detail: string,
    facts: UniqueIndexRefusalFacts,
  ) => void;
  /**
   * Called once per declared lookup index `ensureSchema` could not build. A lookup index changes
   * how fast a query is answered and never what it answers, so a failure is reported and the boot
   * goes on — the same trade as a refused unique index, for a weaker reason to stop.
   */
  readonly onLookupIndexRefused?: (entity: string, sql: string, detail: string) => void;
  /** Lock and statement bounds for the DDL `ensureSchema` applies; `kernel-pg`'s defaults if absent. */
  readonly ddl?: BootDdlOptions;
}

/**
 * A Postgres `EntityStore` over **column-mapped per-entity tables** — the
 * typed-storage sibling of the JSONB `PostgresEntityStore`. Each manifest entity
 * gets its own tenant-scoped table (typed columns, `(tenant_id, id)` PK, RLS,
 * classification/encryption comments) derived from the entity's fields. Records
 * map field ↔ column on every op; `listPage` sorts on the **native** column type
 * (a real `ORDER BY <column>`, not JSONB text) and filters by safe text-cast
 * equality. A `phi`/`regulated` column is stored as a pgcrypto-encrypted `BYTEA`
 * (`pgp_sym_encrypt` on write, `pgp_sym_decrypt` on read) with the key supplied
 * by SQL reference; encrypted columns are excluded from sort/filter (you can't
 * meaningfully order ciphertext).
 */
export class ColumnMappedEntityStore
  implements TransactionalEntityStore, EntityAggregator, ReadSnapshotStore
{
  private readonly conn: PgConnection;
  private readonly plans: ReadonlyMap<string, EntityTablePlan>;
  private readonly indexes: Map<string, ReadonlyMap<string, ColumnMapping>> = new Map();
  private readonly keyRef: string;
  private readonly encryptionKey: ColumnEncryptionKeySource | null;
  /** Whether any planned column is stored as ciphertext — `plansRequirePgcrypto`, asked once. */
  private readonly encryptsAtRest: boolean;
  private readonly deletePolicies: ReadonlyMap<string, OnDelete>;
  private readonly joinPlans: readonly JoinTablePlan[];
  private readonly joinIndex: ReadonlyMap<string, JoinTablePlan>;
  private readonly onUniqueIndexRefused:
    | ColumnMappedEntityStoreOptions["onUniqueIndexRefused"]
    | null;
  private readonly onLookupIndexRefused:
    | ((entity: string, sql: string, detail: string) => void)
    | null;
  private readonly declaredIndexes: DeclaredIndexPlan;
  private readonly ddl: BootDdlOptions;

  constructor(conn: PgConnection, manifest: Manifest, opts: ColumnMappedEntityStoreOptions = {}) {
    this.conn = conn;
    const schema = opts.schema ?? "public";
    this.plans = columnPlansForManifest(manifest, { schema });
    this.deletePolicies = relationDeleteIndex(manifest);
    this.joinPlans = joinTablePlansForManifest(manifest, { schema });
    this.joinIndex = new Map(this.joinPlans.map((p) => [`${p.leftEntity}|${p.rightEntity}`, p]));
    this.declaredIndexes = planColumnStoreIndexes(manifest, this.plans);
    this.ddl = opts.ddl ?? {};
    const keyRef = opts.encryptionKeyRef ?? DEFAULT_ENCRYPTION_KEY_REF;
    if (keyRef.trim().length === 0)
      throw new Error("encryptionKeyRef must be a non-empty SQL reference");
    this.keyRef = keyRef;
    this.encryptionKey = opts.encryptionKey ?? null;
    this.encryptsAtRest = plansRequirePgcrypto(this.plans);
    this.onUniqueIndexRefused = opts.onUniqueIndexRefused ?? null;
    this.onLookupIndexRefused = opts.onLookupIndexRefused ?? null;
    // A caller that supplied its own *reference* is arranging the key by a route this store cannot
    // see — a session-level GUC set by a pooler, a `pgp_sym_encrypt` wrapper function, a literal in
    // a test — so it is taking responsibility and is not refused. The exemption is exactly that
    // narrow: `encryptionKeyRef` left at `DEFAULT_ENCRYPTION_KEY_REF` names a GUC whose only setter
    // is `scoped` below, so with no `encryptionKey` to set it there is nobody who could.
    const refIsOurs = keyRef === DEFAULT_ENCRYPTION_KEY_REF;
    if (this.encryptsAtRest && this.encryptionKey === null && refIsOurs) {
      const columns = encryptedColumnLabels(this.plans);
      throw new ColumnEncryptionUnavailable(
        `cannot serve ${columns.length.toString()} at-rest-encrypted column(s) — ` +
          `${columns.join(", ")} — because no column-encryption key is available: ` +
          `${DEFAULT_ENCRYPTION_KEY_REF} reads a transaction-local setting and nothing sets it. ` +
          `Supply 'encryptionKey' (a per-tenant key resolver, bound into the transaction) or an ` +
          `explicit 'encryptionKeyRef' naming a reference this deployment arranges itself.`,
        columns,
      );
    }
  }

  /**
   * Opens the tenant-scoped transaction every op runs in, carrying the pgcrypto
   * key when this store has a column that needs one.
   *
   * One method rather than eleven `withTenantContext` call sites, because the key
   * and the tenant context have to be established by the *same* transaction —
   * both are `is_local = true`, so a key set anywhere else is already discarded
   * by the time the statement that reads it runs. (That is not theoretical: a
   * bare `conn.query` setter is ADR-0335's `tenant-context.ts` defect, where
   * `set_config(…, true)` was discarded with the implicit single-statement
   * transaction before the statement it was set for.)
   *
   * A store with no encrypted column passes **no** settings and so issues no
   * extra statement — the overwhelming majority of manifests, which must not pay
   * a round trip for a column they do not have.
   */
  private async scoped<T>(
    tenantId: string,
    fn: (tx: PgConnection) => Promise<T>,
    transactionOptions?: PgTransactionOptions,
  ): Promise<T> {
    if (!this.encryptsAtRest || this.encryptionKey === null) {
      return withTenantContext(this.conn, tenantId, fn, undefined, transactionOptions);
    }
    const key = await this.encryptionKey(tenantId);
    // Measured on PG 16, and the reason this is a refusal rather than a pass-through:
    // `pgp_sym_encrypt(x, '')` **raises** `Illegal argument to function`, so an empty key would
    // surface as an opaque write failure from inside pgcrypto. Named here, it says whose resolver
    // answered nothing.
    if (key.length === 0) {
      throw new ColumnEncryptionUnavailable(
        `the column-encryption key resolver returned an empty key for tenant ${tenantId}; ` +
          `pgcrypto refuses an empty key, so no at-rest-encrypted column can be read or written`,
        encryptedColumnLabels(this.plans),
      );
    }
    return withTenantContext(
      this.conn,
      tenantId,
      fn,
      new Map([[COLUMN_ENCRYPTION_KEY_SETTING, key]]),
      transactionOptions,
    );
  }

  private planFor(entity: string): EntityTablePlan {
    const plan = this.plans.get(entity);
    if (plan === undefined) throw new Error(`no column plan for entity '${entity}'`);
    return plan;
  }

  private indexFor(entity: string): ReadonlyMap<string, ColumnMapping> {
    let idx = this.indexes.get(entity);
    if (idx === undefined) {
      idx = columnIndex(this.planFor(entity));
      this.indexes.set(entity, idx);
    }
    return idx;
  }

  /**
   * Applies idempotent DDL for every entity table — the extensions the plans
   * need, then `emitManifestSchemaDdl`'s single ordered sequence (schema →
   * tables in topological reference order → foreign keys → join tables).
   *
   * The sequence is a shared function rather than a loop here because
   * `applyTenantManifestSchema` applies the same one to a tenant's own schema:
   * two call sites, one order, so a tenant-owned table cannot drift from a
   * shared one.
   */
  async ensureSchema(): Promise<ColumnSchemaEnsured> {
    const schema = [...this.plans.values()][0]?.schema ?? this.joinPlans[0]?.schema;
    if (schema !== undefined) {
      // A session that cannot apply this DDL verifies instead, and refuses by name when the schema
      // is not the one this manifest plans — see `column-schema-provisioning.ts` for the measurement
      // that rules out skipping the already-satisfied statements.
      const probe = await probeColumnSchemaAuthority(this.conn, schema);
      await this.refuseUnencryptedColumns(schema);
      // A money column the manifest now declares at a finer scale (ADR-0528) is widened here by the
      // owner, losslessly, before anything else — or, for a session that only verifies, refused by
      // name: serving it unwidened would round a fils to a cent on every write, silently.
      const widenings = await this.numericWidenings(schema);
      if (widenings.length > 0) {
        if (probe.authority === "verifies") {
          throw new NumericColumnsNarrowerThanPlanned(
            widenings.map((w) => w.column),
            widenings.map((w) => w.sql),
          );
        }
        for (const w of widenings) await this.applyNamingStop(schema, w.sql);
      }
      if (probe.authority === "verifies") {
        const shortfalls = await verifyColumnSchema(this.conn, this.plans, this.joinPlans);
        if (shortfalls.length > 0) throw new ColumnSchemaNotProvisioned(probe, schema, shortfalls);
        const uniqueIndexes = await verifyUniqueIndexes(this.conn, this.plans);
        return { mode: "verified", role: probe.role, schema, uniqueIndexes };
      }
      await this.conn.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)};`);
    }
    await ensureColumnStoreExtensions(this.conn, plansRequirePgcrypto(this.plans));
    // Asked once, so each table's policy is replaced only when it differs from what this server
    // would write — see `isolationPolicyStmt`. `null` (no TEMP privilege) replaces every policy.
    const isolationQualRendering = await renderTenantIsolationQual(this.conn);
    // And every statement that would change nothing is guarded by the catalog, so a boot over an
    // unchanged schema takes no table lock at all — see `SchemaDdlOptions.catalogGuards`.
    const catalogGuards = { millisecondNowRendering: await renderMillisecondNowDefault(this.conn) };
    for (const stmt of emitManifestSchemaDdl(this.plans, this.joinPlans, this.deletePolicies, {
      isolationQualRendering,
      catalogGuards,
    })) {
      await this.applyNamingStop(schema, stmt);
    }
    // Last, and each in its own try, because this is the only statement class here whose outcome
    // depends on existing **data**: a unique index over a populated table holding duplicates raises
    // `23505` and nothing in the catalog can make it succeed. Running them with the rest would make
    // one tenant's duplicate rows stop the whole deployment booting, over a guarantee the table was
    // serving without until now — so the failure is reported and the remaining indexes are still
    // attempted, which is `kernel-pg`'s continue-past-a-failure rule (ADR-0295) for the same reason.
    for (const plan of this.plans.values()) {
      // Zipped by position: both read `enforceableUniqueColumns` in one order.
      const byName = uniqueIndexFields(plan);
      const names = [...byName.keys()];
      const fields = [...byName.values()];
      for (const [i, stmt] of emitUniqueIndexDdl(plan).entries()) {
        try {
          // A valid index of this name is left alone without the `CREATE`, which would take a
          // `SHARE` lock on the table before deciding it had nothing to do.
          const qualifiedIndex = `${quoteIdent(plan.schema)}.${quoteIdent(names[i]!)}`;
          if ((await indexValidity(this.conn, qualifiedIndex)) === true) continue;
          await applyBootStatement(this.conn, stmt, this.ddl);
        } catch (err) {
          this.onUniqueIndexRefused?.(
            plan.entity,
            stmt,
            err instanceof Error ? err.message : String(err),
            { field: fields[i]!, cause: uniqueIndexRefusalCause(err) },
          );
        }
      }
    }
    // After the unique indexes, because the plan drops a lookup a unique index already serves.
    // `CONCURRENTLY`, so a table already holding rows keeps taking writes while each one builds.
    for (const r of await ensureDeclaredIndexes(this.conn, this.declaredIndexes.indexes, {
      build: true,
    })) {
      if (r.outcome === "built" || r.outcome === "present") continue;
      this.onLookupIndexRefused?.(r.index.entity, r.index.sql, r.detail ?? r.outcome);
    }
    return { mode: "applied", role: null, schema: schema ?? null, uniqueIndexes: [] };
  }

  /**
   * `applyBootStatement`, re-raising a lock or statement timeout as a `BootDdlStopped` naming the
   * table and the act. Every other failure propagates untouched: only a stop has a remedy that
   * depends on knowing *where* it happened.
   */
  private async applyNamingStop(schema: string | undefined, stmt: string): Promise<void> {
    try {
      await applyBootStatement(this.conn, stmt, this.ddl);
    } catch (err) {
      const stop = applyStatementStop(err);
      if (stop === null || schema === undefined) throw err;
      const planned = new Set(
        [...this.plans.values()].map((p) => p.table).concat(this.joinPlans.map((j) => j.table)),
      );
      const { tables, action } = describeBootDdlStatement(stmt, schema, planned);
      throw new BootDdlStopped(stop, tables, action, err);
    }
  }

  /** The manifest's declared lookup indexes this store builds, and those it does not, with why. */
  declaredIndexPlan(): DeclaredIndexPlan {
    return this.declaredIndexes;
  }

  /**
   * The planned decimal columns whose live type holds fewer decimals than the plan declares, with the
   * statement that widens each (ADR-0528). Only a lossless widening is offered; a live column that
   * is narrower in its integer digits as well is left to the additive migration's report, since
   * widening it is not this function's decision. No query when nothing is planned as `NUMERIC`.
   */
  private async numericWidenings(schema: string): Promise<{ column: string; sql: string }[]> {
    const wanted = new Map<string, Map<string, string>>();
    for (const plan of this.plans.values()) {
      const cols = plan.columns.filter(
        (c) => !c.encryptAtRest && numericTypmod(c.sqlType) !== null,
      );
      if (cols.length > 0) wanted.set(plan.table, new Map(cols.map((c) => [c.column, c.sqlType])));
    }
    if (wanted.size === 0) return [];
    const res = await this.conn.query<{
      table_name: unknown;
      column_name: unknown;
      column_type: unknown;
    }>(NUMERIC_COLUMN_TYPE_SQL, [schema, [...wanted.keys()]]);
    // The live types first, keyed by table and column; the comparison then walks the plan, so no
    // step past this line can throw on a row (every value is a `String`).
    const liveTypes = new Map(
      res.rows.map(
        (r) =>
          [`${String(r.table_name)}\u0000${String(r.column_name)}`, String(r.column_type)] as const,
      ),
    );
    const out: { column: string; sql: string }[] = [];
    for (const [table, columns] of wanted) {
      for (const [column, want] of columns) {
        const live = liveTypes.get(`${table}\u0000${column}`);
        if (live === undefined) continue;
        if (!numericNarrowerThanPlanned(live, want) || !isLosslessNumericWidening(live, want))
          continue;
        out.push({
          column: `${schema}.${table}.${column} (${live} → ${want})`,
          sql: numericWideningSql(`${quoteIdent(schema)}.${quoteIdent(table)}`, column, want),
        });
      }
    }
    return out.sort((a, b) => a.column.localeCompare(b.column));
  }

  /**
   * Refuses when a column the plan encrypts exists with a non-`BYTEA` type. Asked before either
   * arm of `ensureSchema`, because neither the applying DDL (additive) nor the verifying probe
   * (presence only) looks at a column's type. No query at all when nothing is encrypted.
   */
  private async refuseUnencryptedColumns(schema: string): Promise<void> {
    const encrypted = new Map<string, Set<string>>();
    for (const plan of this.plans.values()) {
      const cols = plan.columns.filter((c) => c.encryptAtRest).map((c) => c.column);
      if (cols.length > 0) encrypted.set(plan.table, new Set(cols));
    }
    if (encrypted.size === 0) return;
    const res = await this.conn.query<{
      table_name: unknown;
      column_name: unknown;
      column_type: unknown;
    }>(ENCRYPTED_COLUMN_TYPE_SQL, [schema, [...encrypted.keys()]]);
    const wrong: string[] = [];
    for (const row of res.rows) {
      const table = String(row.table_name);
      const column = String(row.column_name);
      if (encrypted.get(table)?.has(column) !== true) continue;
      if (row.column_type === "bytea") continue;
      wrong.push(`${schema}.${table}.${column} (${String(row.column_type)})`);
    }
    if (wrong.length > 0) throw new EncryptedColumnNotCiphertext(wrong.sort());
  }

  /**
   * Grants a serving role the DML this store issues over every table it plans, for the owner's
   * one-shot to run after `ensureSchema` has applied the DDL. Returns the statements it ran.
   */
  async grantServingRole(role: string): Promise<readonly string[]> {
    const statements = columnSchemaGrantSql(this.plans, this.joinPlans, role);
    for (const stmt of statements) await this.conn.query(stmt);
    return statements;
  }

  /**
   * Re-throws a Postgres unique violation as a `UniqueViolation` naming the field.
   *
   * `23505` arrives carrying the **constraint name** and nothing else a caller could act on, and an
   * uncaught one becomes the handler's opaque 500 — so without this the increment would have traded
   * one silence for another: uniqueness enforced, and the refusal undiagnosable for the one party
   * who can fix it by sending a different value. The name resolves through `uniqueIndexFields`,
   * which is derived from the same function that generated it rather than parsed back out of it.
   *
   * A `23505` from an index this store did **not** emit — a catalogued constraint, a hand-made
   * index — is re-thrown untouched. Claiming a field for a constraint we cannot attribute would be
   * a guess in an error message, and an unattributable duplicate is exactly as opaque as it was
   * before, which is honest rather than improved.
   */
  private rethrowUniqueViolation(entity: string, err: unknown): never {
    const code = (err as { readonly code?: unknown }).code;
    if (code === PG_UNIQUE_VIOLATION) {
      const constraint = (err as { readonly constraint?: unknown }).constraint;
      const plan = this.plans.get(entity);
      if (typeof constraint === "string" && plan !== undefined) {
        const field = uniqueIndexFields(plan).get(constraint);
        if (field !== undefined) throw new UniqueViolation(entity, field);
      }
    }
    // The document store refuses the same write by lookup, so both stores answer one request the
    // same way: a `23503` on *this* entity's own key is a dangling reference it was asked to write.
    if (code === PG_FOREIGN_KEY_VIOLATION) {
      const owner = this.foreignKeyOwner((err as { readonly constraint?: unknown }).constraint);
      if (owner !== null && owner.entity === entity) {
        throw new ReferenceNotFound(owner.entity, owner.field, owner.target);
      }
    }
    throw err;
  }

  /**
   * The (entity, field, target) a foreign-key constraint this store emitted belongs to, by the name
   * `emitForeignKeyDdl` gave it — truncated as Postgres truncates an identifier, since that is the
   * name a `23503` reports.
   */
  private foreignKeyOwner(
    constraint: unknown,
  ): { readonly entity: string; readonly field: string; readonly target: string } | null {
    if (typeof constraint !== "string") return null;
    for (const plan of this.plans.values()) {
      for (const col of plan.columns) {
        if (col.referenceTarget === null) continue;
        if (foreignKeyBaseName(plan.table, col.column).slice(0, 63) === constraint) {
          return { entity: plan.entity, field: col.field, target: col.referenceTarget };
        }
      }
    }
    return null;
  }

  /**
   * Every field whose declared `unique: true` this store will not enforce, with its reason.
   *
   * Asked by the boot survey rather than at request time: it is a property of the manifest and the
   * store kind, so it is knowable before a row is written, and the answer is a guarantee withheld
   * rather than a request to refuse.
   */
  uniqueWithheld(): readonly UniqueWithheld[] {
    return [...this.plans.values()].flatMap((plan) => uniqueWithheldFor(plan));
  }

  async list(tenantId: string, entity: string): Promise<readonly EntityRecord[]> {
    const page = await this.listPage(tenantId, entity, {
      limit: 1_000_000,
      cursor: null,
      sort: [],
      filters: [],
    });
    return page.records;
  }

  /**
   * This store's list adapter, shared by the list page and the aggregate (ADR-0591) so a filter
   * means one thing through either door.
   */
  private listAdapter(idx: ReadonlyMap<string, ColumnMapping>): ListSqlAdapter {
    // Compare on the native column type (typed cast); an unknown or encrypted
    // column is dropped from filter/sort (can't order ciphertext).
    return {
      columnExpr: (field) => {
        const m = idx.get(field);
        // Two different facts, and collapsing them to one `null` is what let both be dropped
        // silently. `encrypted_at_rest` is the live member: `pgp_sym_encrypt` is non-deterministic,
        // so no comparison can be pushed into SQL against the stored bytes. `not_a_column` means
        // the manifest declared a surface over a field this entity does not have — one measured
        // member before the kernel started refusing it, where the *other* store answered the same
        // request with zero rows while this one answered with every row.
        // `id` first, because the column plan indexes the entity's *domain* fields and `id` is a
        // system column this store types for itself. It used to resolve to nothing and be dropped,
        // and the drop was invisible because `buildListSql` appends the id tiebreaker to every
        // ORDER BY anyway — so `?sort=id` produced the right order for the wrong reason, and
        // `?id=<value>` was a filter that silently matched every row. The JSONB store has always
        // answered `document ->> 'id'` for it.
        if (field === "id") return sqlColumn(quoteIdent("id"));
        if (m === undefined) return columnUnavailable("not_a_column");
        if (m.encryptAtRest) return columnUnavailable("encrypted_at_rest");
        return sqlColumn(quoteIdent(m.column));
      },
      castSuffix: (field) => {
        const m = idx.get(field);
        return m === undefined ? "" : `::${m.sqlType}`;
      },
      // Derived from the column's own type rather than from `query.valueTypes`, because the
      // column *is* the declaration here — but answered at all so the two stores order one field
      // the same way.
      valueType: (field) => columnValueType(idx.get(field)),
      // The column's own type is a *finer* answer than its `ListValueType` for the one question
      // binding asks: a `DATE` or `TIME` column's value type is `text` (its canonical spelling
      // orders correctly as bytes), yet `castSuffix` still appends `::DATE`/`::TIME` and `''::DATE`
      // raises. So this answers from the SQL type, which is what keeps a cursor component of `""`
      // — and a forged one — a page rather than a 500.
      comparableValue: (field, text) => columnComparableValue(idx.get(field), text),
      idExpr: quoteIdent("id"),
      // The IMMUTABLE wrapper, because `emitEntityTableDdl` builds this store's trigram indexes over
      // exactly this call and an index is matched only when the query presents the expression it
      // stores (ADR-0383). Declared rather than defaulted since ADR-0474.
      foldText: (sql) => searchFunctionCall(sql),
    };
  }

  private async listPageOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    query: ListQuery,
  ): Promise<ListPage> {
    const plan = this.planFor(entity);
    const idx = this.indexFor(entity);
    const qualified = qualifyTable(plan.schema, plan.table);
    const params: unknown[] = [tenantId];
    const adapter = this.listAdapter(idx);
    const { where, orderBy, unserveable, searchNarrowedBy } = buildListSql(
      query,
      adapter,
      [`${quoteIdent("tenant_id")} = $1`],
      params,
    );
    // Before the statement, because `where` is the query minus whatever could not be expressed and
    // running it is the whole defect: a dropped filter leaves `tenant_id = $1` alone and the page
    // comes back holding every row the caller asked to exclude, under a 200.
    const refusable = refusableSurfaces(unserveable);
    if (refusable.length > 0) throw new ListSurfaceUnserveable(entity, refusable);
    const limitParam = `$${(params.push(query.limit + 1), params.length).toString()}`;
    // ?fields pushdown: SELECT only the requested columns + the sort columns
    // (needed to build the keyset cursor). The handler re-projects to the
    // exact requested set, so selecting sort columns isn't visible to clients.
    const only = this.projectionColumns(query, idx);
    const cursorExprs = fullPrecisionCursorColumns(query.sort, idx);
    const res = await tx.query<Record<string, unknown>>(
      `SELECT ${this.selectList(plan, only)}${cursorExprs.selectSuffix}
         FROM ${qualified}
        WHERE ${where}
        ORDER BY ${orderBy}
        LIMIT ${limitParam}`,
      params,
    );
    // A row this store cannot represent refuses the **page**, naming the row, rather than either
    // dropping it or escaping as an unclassified throw. Dropping it would hand back a short page with
    // a cursor that walks past a record nobody was told existed; the throw it used to be became the
    // gateway's opaque 500 with nothing saying which row (ADR-0405 Q1). **No value node-postgres
    // returns makes `rowToRecord` throw today** — measured: a `TIMESTAMPTZ` past year 275760 parses
    // into an invalid `Date` that `isoInstant` renders as the string "Invalid Date" rather than
    // raising, and the wire-type decorator one layer up is what refuses it — so this arm is a fence
    // for a mapper guard that does not exist yet, not the live producer (an earlier version of this
    // comment named that timestamp as the live member; it is the decorator's). The handler answers
    // `page_unreadable` for either, and the ids go to the operator's log only. All rows are read
    // first, so the refusal names every unreadable row on the page and not merely the first.
    const read = readRowsWithUnreadable(
      res.rows,
      (r) => rowToRecord(plan, r),
      (r) => textIdentity(r, "id"),
    );
    if (read.unreadable.length > 0) throw new ListRowUnreadable(entity, read.unreadable);
    const rows = read.records;
    const hasMore = rows.length > query.limit;
    const records = hasMore ? rows.slice(0, query.limit) : rows;
    const lastRow = res.rows[records.length - 1];
    const last = records[records.length - 1];
    const nextCursor =
      hasMore && last !== undefined && lastRow !== undefined
        ? encodeKeyset(
            // A sort key this store could not express contributes no clause to the seek, so its
            // component is read by nothing — and on this store the inexpressible keys are exactly
            // the `encryptAtRest` ones, so leaving the record's value in it put decrypted PHI in a
            // token handed to a caller whose body the gateway had just redacted (ADR-0376).
            nullDroppedSortComponents(
              cursorExprs.keyset(last, lastRow, query.sort),
              query.sort,
              unserveable,
            ),
          )
        : null;
    return searchNarrowedBy.length > 0
      ? { records, nextCursor, searchNarrowedBy }
      : { records, nextCursor };
  }

  /**
   * How this store reads a field for an aggregate (ADR-0591): the typed column itself. A column held
   * as ciphertext (`encryptAtRest`) is answered `encrypted_at_rest` for every use, because
   * `pgp_sym_encrypt` is non-deterministic — no group, sum or comparison over the stored bytes means
   * anything — and the caller then reads the records, which this store decrypts.
   */
  private aggregateFields(idx: ReadonlyMap<string, ColumnMapping>): AggregateFieldSqlAdapter {
    const column = (
      field: string,
    ): { readonly sql: string; readonly sqlType: string } | ColumnExpr => {
      if (field === "id") return { sql: quoteIdent("id"), sqlType: "TEXT" };
      const m = idx.get(field);
      if (m === undefined) return columnUnavailable("not_a_column");
      if (m.encryptAtRest) return columnUnavailable("encrypted_at_rest");
      return { sql: quoteIdent(m.column), sqlType: m.sqlType.toUpperCase() };
    };
    const map = (
      field: string,
      f: (c: { readonly sql: string; readonly sqlType: string }) => string,
    ): ColumnExpr => {
      const c = column(field);
      return "kind" in c ? c : sqlColumn(f(c));
    };
    return {
      // Only a text column can hold the empty string the record reader treats as absent; any other
      // typed column is present exactly when it is not NULL, with no text rendering per row.
      present: (field) =>
        map(field, (c) =>
          /^(TEXT|VARCHAR|CHARACTER|CHAR)\b/.test(c.sqlType)
            ? `(${c.sql} IS NOT NULL AND ${c.sql} <> '')`
            : `(${c.sql} IS NOT NULL)`,
        ),
      text: (field) => map(field, (c) => `${c.sql}::text`),
      // `to_char`, not `::text`: a `DATE`'s text output follows the session's `DateStyle`.
      dateText: (field) =>
        map(field, (c) =>
          c.sqlType === "DATE" ? `to_char(${c.sql}, 'YYYY-MM-DD')` : `${c.sql}::text`,
        ),
      instant: (field) =>
        map(field, (c) =>
          c.sqlType.startsWith("TIMESTAMP")
            ? c.sql
            : `(${guardedTimestamptzCast(`${c.sql}::text`)})`,
        ),
      numeric: (field) =>
        map(field, (c) =>
          /^(NUMERIC|INTEGER|BIGINT|SMALLINT)\b/.test(c.sqlType)
            ? `${c.sql}::numeric`
            : `(${guardedNumericCast(`${c.sql}::text`)})`,
        ),
      // A `TIME` column's text output is the wire spelling itself; any other column is read through
      // the same guard the document store uses (ADR-0598).
      timeText: (field) =>
        map(field, (c) =>
          /^TIME\b(?!STAMP)/.test(c.sqlType)
            ? `${c.sql}::text`
            : `(${guardedTimeText(`${c.sql}::text`)})`,
        ),
    };
  }

  /**
   * Groups and totals one entity's rows in one statement (ADR-0591), under the tenant's context and
   * an explicit `tenant_id` predicate, exactly as a list page is read.
   */
  async aggregateRecords(
    tenantId: string,
    entity: string,
    query: EntityAggregateQuery,
  ): Promise<EntityAggregateResult> {
    return this.scoped(tenantId, (tx) => this.aggregateOn(tx, tenantId, entity, query));
  }

  /** `aggregateRecords` on a transaction the caller already holds under the tenant's context. */
  private aggregateOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    query: EntityAggregateQuery,
  ): Promise<EntityAggregateResult> {
    const plan = this.planFor(entity);
    const idx = this.indexFor(entity);
    const built = buildAggregateSql(
      query,
      this.listAdapter(idx),
      this.aggregateFields(idx),
      qualifyTable(plan.schema, plan.table),
      [`${quoteIdent("tenant_id")} = $1`],
      [tenantId],
    );
    return runAggregateSql(tx, query, built);
  }

  async listPage(tenantId: string, entity: string, query: ListQuery): Promise<ListPage> {
    return this.scoped(tenantId, (tx) => this.listPageOn(tx, tenantId, entity, query));
  }

  private async getOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    id: string,
    lock: RowLock | null = null,
  ): Promise<EntityRecord | null> {
    const plan = this.planFor(entity);
    const qualified = qualifyTable(plan.schema, plan.table);
    const res = await tx.query<Record<string, unknown>>(
      `SELECT ${this.selectList(plan)}
         FROM ${qualified}
        WHERE ${quoteIdent("tenant_id")} = $1 AND ${quoteIdent("id")} = $2
        LIMIT 1${lock === null ? "" : ` ${ROW_LOCK_CLAUSE[lock]}`}`,
      [tenantId, id],
    );
    const row = res.rows[0];
    return row === undefined ? null : rowToRecord(plan, row);
  }

  async get(tenantId: string, entity: string, id: string): Promise<EntityRecord | null> {
    return this.scoped(tenantId, (tx) => this.getOn(tx, tenantId, entity, id));
  }

  /** Outside `withTransaction` the lock ends with this call's own transaction. */
  async getLocked(
    tenantId: string,
    entity: string,
    id: string,
    lock: RowLock,
  ): Promise<EntityRecord | null> {
    return this.scoped(tenantId, (tx) => this.getOn(tx, tenantId, entity, id, lock));
  }

  /** Outside `withTransaction` the lock ends with this call's own transaction, as `getLocked`'s. */
  async lockKey(tenantId: string, key: string): Promise<void> {
    await this.scoped(tenantId, (tx) => lockKeyOp(tx, tenantId, key));
  }

  private async createOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    record: EntityRecord,
  ): Promise<EntityRecord> {
    const plan = this.planFor(entity);
    const qualified = qualifyTable(plan.schema, plan.table);
    const id = resolveRecordId(record);
    const columns = [quoteIdent("tenant_id"), quoteIdent("id")];
    const placeholders = ["$1", "$2"];
    const values: unknown[] = [tenantId, id];
    const stored: EntityRecord = { id };
    for (const mapping of plan.columns) {
      const v = record[mapping.field];
      if (v === undefined) continue;
      columns.push(quoteIdent(mapping.column));
      placeholders.push(this.writePlaceholder(mapping, v, values));
      // The echo goes through the same reader a SELECT does. `create` does not round-trip the
      // row, so returning `v` verbatim made this store disagree with *itself*: a create answered
      // `price: 10.25` and the following `get` answered `"10.25"`. A `null` is bound and not
      // echoed, for the same reason: the row holds SQL NULL, which `rowToRecord` reads as absent.
      if (v !== null) stored[mapping.field] = readColumn(mapping, v);
    }
    try {
      await tx.query(
        `INSERT INTO ${qualified} (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`,
        values,
      );
    } catch (err) {
      if (isPrimaryKeyViolation(err, plan.table)) throw new RecordIdConflict(entity, id);
      this.rethrowUniqueViolation(entity, err);
    }
    return stored;
  }

  async create(tenantId: string, entity: string, record: EntityRecord): Promise<EntityRecord> {
    return this.scoped(tenantId, (tx) => this.createOn(tx, tenantId, entity, record));
  }

  private async updateOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
  ): Promise<EntityRecord | null> {
    return this.updateWhere(tx, tenantId, entity, id, patch, null);
  }

  /**
   * `updateOn` with the precondition in the `UPDATE`'s own `WHERE`. Under READ COMMITTED a row a
   * concurrent transaction has updated is waited on and then re-checked against the predicate on
   * its newest committed version, so a write whose precondition the winner invalidated matches no
   * row — the compare and the set are one statement. A zero-row answer is then told apart from a
   * missing record by one existence read, which is current as of that statement and so sees the
   * winner's row.
   */
  private async updateIfOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
    expected: UpdatePrecondition,
  ): Promise<ConditionalUpdate> {
    const record = await this.updateWhere(tx, tenantId, entity, id, patch, expected);
    if (record !== null) return { kind: "updated", record };
    const plan = this.planFor(entity);
    const exists = await tx.query(
      `SELECT 1 FROM ${qualifyTable(plan.schema, plan.table)}
        WHERE ${quoteIdent("tenant_id")} = $1 AND ${quoteIdent("id")} = $2`,
      [tenantId, id],
    );
    return exists.rows.length > 0 ? { kind: "precondition_failed" } : { kind: "not_found" };
  }

  /**
   * One `IS NOT DISTINCT FROM` per expected field, so an absent value (`null`, or a key the record
   * omits) matches only a NULL column. A field the store cannot compare in SQL is refused rather
   * than skipped: an encrypted column holds ciphertext, which no plaintext equals, and a field with
   * no column has nothing to compare — dropping either would make the precondition silently weaker
   * than the caller asked for.
   */
  private preconditionClauses(
    entity: string,
    expected: UpdatePrecondition,
    params: unknown[],
  ): string[] {
    const idx = this.indexFor(entity);
    const clauses: string[] = [];
    for (const [field, value] of Object.entries(expected)) {
      const mapping = idx.get(field);
      if (mapping === undefined) {
        throw new Error(
          `cannot compare '${entity}.${field}' in a conditional update: it has no column`,
        );
      }
      if (mapping.encryptAtRest) {
        throw new Error(
          `cannot compare '${entity}.${field}' in a conditional update: it is encrypted at rest`,
        );
      }
      // An instant is compared as this store serves it — truncated to the millisecond — because the
      // expected value was read through `get`, and a row whose column holds microseconds (written by
      // a pre-ADR-0334 `now()` default) would otherwise fail every conditional update on it for good:
      // the 409 hands back the same truncated value, so a client retrying with it loops.
      const column =
        mapping.sqlType === "TIMESTAMPTZ"
          ? `date_trunc('milliseconds', ${quoteIdent(mapping.column)})`
          : quoteIdent(mapping.column);
      if (value === undefined || value === null) {
        clauses.push(`${column} IS NULL`);
        continue;
      }
      const bound = readColumn(mapping, value);
      const json = jsonbBinding(mapping, bound);
      if (json !== null) {
        params.push(json.param);
        clauses.push(`${column} IS NOT DISTINCT FROM $${params.length.toString()}::${json.cast}`);
      } else {
        params.push(bound);
        clauses.push(
          `${column} IS NOT DISTINCT FROM $${params.length.toString()}::${mapping.sqlType}`,
        );
      }
    }
    return clauses;
  }

  private async updateWhere(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
    expected: UpdatePrecondition | null,
  ): Promise<EntityRecord | null> {
    const plan = this.planFor(entity);
    const qualified = qualifyTable(plan.schema, plan.table);
    const sets: string[] = [];
    const params: unknown[] = [tenantId, id];
    let stampsUpdatedAt = false;
    for (const mapping of plan.columns) {
      const v = patch[mapping.field];
      if (v === undefined) continue;
      // On an `auditable` entity `updated_at` is a planned column, so a patch naming it
      // would otherwise assign the same column twice in one UPDATE.
      if (mapping.column === "updated_at") stampsUpdatedAt = true;
      sets.push(`${quoteIdent(mapping.column)} = ${this.writePlaceholder(mapping, v, params)}`);
    }
    // Millisecond-truncated for `MILLISECOND_NOW_SQL`'s reason: a microsecond `updated_at` is a
    // value this store serves truncated, so a keyset cursor on it cannot round-trip and the page
    // walk does not terminate. Measured live.
    if (!stampsUpdatedAt) sets.push(`${quoteIdent("updated_at")} = ${MILLISECOND_NOW_SQL}`);
    const where = [`${quoteIdent("tenant_id")} = $1`, `${quoteIdent("id")} = $2`];
    if (expected !== null) where.push(...this.preconditionClauses(entity, expected, params));
    let res;
    try {
      res = await tx.query<Record<string, unknown>>(
        `UPDATE ${qualified}
          SET ${sets.join(", ")}
        WHERE ${where.join(" AND ")}
        RETURNING ${this.selectList(plan)}`,
        params,
      );
    } catch (err) {
      // The update path too, and it is the one a caller is likelier to hit: a create usually
      // supplies a fresh business key, while an update is where somebody re-types one that is
      // already taken.
      this.rethrowUniqueViolation(entity, err);
    }
    const row = res.rows[0];
    return row === undefined ? null : rowToRecord(plan, row);
  }

  async update(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
  ): Promise<EntityRecord | null> {
    return this.scoped(tenantId, (tx) => this.updateOn(tx, tenantId, entity, id, patch));
  }

  async updateIf(
    tenantId: string,
    entity: string,
    id: string,
    patch: EntityRecord,
    expected: UpdatePrecondition,
  ): Promise<ConditionalUpdate> {
    return this.scoped(tenantId, (tx) =>
      this.updateIfOn(tx, tenantId, entity, id, patch, expected),
    );
  }

  private async removeOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    id: string,
  ): Promise<boolean> {
    return this.removeWhere(
      tx,
      entity,
      [`${quoteIdent("tenant_id")} = $1`, `${quoteIdent("id")} = $2`],
      [tenantId, id],
    );
  }

  private async removeWhere(
    tx: PgConnection,
    entity: string,
    where: readonly string[],
    params: readonly unknown[],
  ): Promise<boolean> {
    const plan = this.planFor(entity);
    const qualified = qualifyTable(plan.schema, plan.table);
    let res: PgQueryResult;
    try {
      res = await tx.query(`DELETE FROM ${qualified} WHERE ${where.join(" AND ")}`, [...params]);
    } catch (err) {
      // On a delete the violated key is the *referencing* table's `ON DELETE RESTRICT`.
      if ((err as { readonly code?: unknown }).code === PG_FOREIGN_KEY_VIOLATION) {
        const owner = this.foreignKeyOwner((err as { readonly constraint?: unknown }).constraint);
        if (owner !== null) throw new ReferencedRecordInUse(entity, owner.entity, owner.field);
      }
      throw err;
    }
    return res.rowCount > 0;
  }

  async remove(tenantId: string, entity: string, id: string): Promise<boolean> {
    return this.scoped(tenantId, (tx) => this.removeOn(tx, tenantId, entity, id));
  }

  /**
   * `removeOn` with the precondition in the `DELETE`'s own `WHERE` — `updateIfOn`'s shape, and for
   * its reason: under READ COMMITTED a row a concurrent transaction updated is waited on and the
   * predicate re-checked against its newest committed version, so a delete decided on a state the
   * winner moved matches nothing.
   */
  private async removeIfOn(
    tx: PgConnection,
    tenantId: string,
    entity: string,
    id: string,
    expected: UpdatePrecondition,
  ): Promise<ConditionalRemove> {
    const plan = this.planFor(entity);
    const params: unknown[] = [tenantId, id];
    const where = [
      `${quoteIdent("tenant_id")} = $1`,
      `${quoteIdent("id")} = $2`,
      ...this.preconditionClauses(entity, expected, params),
    ];
    const removed = await this.removeWhere(tx, entity, where, params);
    if (removed) return { kind: "removed" };
    const exists = await tx.query(
      `SELECT 1 FROM ${qualifyTable(plan.schema, plan.table)}
        WHERE ${quoteIdent("tenant_id")} = $1 AND ${quoteIdent("id")} = $2`,
      [tenantId, id],
    );
    return exists.rows.length > 0 ? { kind: "precondition_failed" } : { kind: "not_found" };
  }

  async removeIf(
    tenantId: string,
    entity: string,
    id: string,
    expected: UpdatePrecondition,
  ): Promise<ConditionalRemove> {
    return this.scoped(tenantId, (tx) => this.removeIfOn(tx, tenantId, entity, id, expected));
  }

  /**
   * Runs `fn` in one tenant-scoped transaction; every EntityStore op on the
   * supplied store shares it (so a handler's guard → write → effect unit commits
   * or rolls back atomically). A cross-tenant call inside is rejected.
   */
  withTransaction<T>(tenantId: string, fn: (tx: EntityStore) => Promise<T>): Promise<T> {
    return this.scoped(tenantId, (tx) => fn(this.boundTo(tx, tenantId)));
  }

  /**
   * Runs `fn` in one tenant-scoped `REPEATABLE READ READ ONLY` transaction (ADR-0620), carrying the
   * column key as every op does: its list pages, records and aggregates all read one snapshot, and a
   * write inside it is refused.
   */
  withReadSnapshot<T>(
    tenantId: string,
    fn: (tx: EntityStore & EntityAggregator) => Promise<T>,
  ): Promise<T> {
    return this.scoped(tenantId, (tx) => fn(this.boundTo(tx, tenantId)), SNAPSHOT_READ_ONLY);
  }

  /** A store whose every op runs on `tx`; a cross-tenant call is rejected. */
  private boundTo(tx: PgConnection, tenantId: string): EntityStore & EntityAggregator {
    {
      const assertTenant = (t: string): void => {
        if (t !== tenantId)
          throw new Error("cross-tenant access inside a transaction is not allowed");
      };
      const bound: EntityStore & EntityAggregator = {
        aggregateRecords: (t, entity, query) => {
          assertTenant(t);
          return this.aggregateOn(tx, t, entity, query);
        },
        list: (t, entity) => {
          assertTenant(t);
          return this.listPageOn(tx, t, entity, {
            limit: 1_000_000,
            cursor: null,
            sort: [],
            filters: [],
          }).then((p) => p.records);
        },
        listPage: (t, entity, query) => {
          assertTenant(t);
          return this.listPageOn(tx, t, entity, query);
        },
        get: (t, entity, id) => {
          assertTenant(t);
          return this.getOn(tx, t, entity, id);
        },
        create: (t, entity, record) => {
          assertTenant(t);
          return this.createOn(tx, t, entity, record);
        },
        update: (t, entity, id, patch) => {
          assertTenant(t);
          return this.updateOn(tx, t, entity, id, patch);
        },
        updateIf: (t, entity, id, patch, expected) => {
          assertTenant(t);
          return this.updateIfOn(tx, t, entity, id, patch, expected);
        },
        remove: (t, entity, id) => {
          assertTenant(t);
          return this.removeOn(tx, t, entity, id);
        },
        removeIf: (t, entity, id, expected) => {
          assertTenant(t);
          return this.removeIfOn(tx, t, entity, id, expected);
        },
        getLocked: (t, entity, id, lock) => {
          assertTenant(t);
          return this.getOn(tx, t, entity, id, lock);
        },
        lockKey: (t, key) => {
          assertTenant(t);
          return lockKeyOp(tx, t, key);
        },
      };
      // The association calls too (ADR-0621), so a link removed inside a unit of work commits or
      // rolls back with the rest of it. Kept off `EntityStore`'s type: a reader asks for them by
      // shape, as it does of the store itself.
      const withLinks = Object.assign(bound, {
        link: (t: string, l: string, r: string, li: string, ri: string): Promise<void> => {
          assertTenant(t);
          return this.linkOn(tx, t, l, r, li, ri);
        },
        unlink: (t: string, l: string, r: string, li: string, ri: string): Promise<boolean> => {
          assertTenant(t);
          return this.unlinkOn(tx, t, l, r, li, ri);
        },
        listLinks: (
          t: string,
          l: string,
          r: string,
          opts: { readonly leftId?: string; readonly rightId?: string } = {},
        ): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> => {
          assertTenant(t);
          return this.listLinksOn(tx, t, l, r, opts);
        },
      });
      return withLinks;
    }
  }

  // ----- many_to_many association links -------------------------------------

  private joinPlanFor(leftEntity: string, rightEntity: string): JoinTablePlan {
    const plan = this.joinIndex.get(`${leftEntity}|${rightEntity}`);
    if (plan === undefined) {
      throw new Error(`no many_to_many join table for ${leftEntity} ↔ ${rightEntity}`);
    }
    return plan;
  }

  /**
   * Links two rows across a `many_to_many` relation (idempotent — a repeated
   * link is a no-op via `ON CONFLICT DO NOTHING`). The composite FK enforces
   * that both ids exist *in the same tenant*; a dangling id raises.
   */
  async link(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<void> {
    await this.scoped(tenantId, (tx) =>
      this.linkOn(tx, tenantId, leftEntity, rightEntity, leftId, rightId),
    );
  }

  /** The link statement on an open connection, shared with the transaction-bound store (ADR-0621). */
  private async linkOn(
    tx: PgConnection,
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<void> {
    const plan = this.joinPlanFor(leftEntity, rightEntity);
    const qualified = qualifyTable(plan.schema, plan.table);
    await tx.query(
      `INSERT INTO ${qualified} (${quoteIdent("tenant_id")}, ${quoteIdent(plan.leftColumn)}, ${quoteIdent(plan.rightColumn)})
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [tenantId, leftId, rightId],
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
    return this.scoped(tenantId, (tx) =>
      this.unlinkOn(tx, tenantId, leftEntity, rightEntity, leftId, rightId),
    );
  }

  private async unlinkOn(
    tx: PgConnection,
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    const plan = this.joinPlanFor(leftEntity, rightEntity);
    const qualified = qualifyTable(plan.schema, plan.table);
    const res = await tx.query(
      `DELETE FROM ${qualified}
        WHERE ${quoteIdent("tenant_id")} = $1 AND ${quoteIdent(plan.leftColumn)} = $2 AND ${quoteIdent(plan.rightColumn)} = $3`,
      [tenantId, leftId, rightId],
    );
    return res.rowCount > 0;
  }

  /** Reports whether two rows are linked across the relation. */
  async isLinked(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    leftId: string,
    rightId: string,
  ): Promise<boolean> {
    const plan = this.joinPlanFor(leftEntity, rightEntity);
    const qualified = qualifyTable(plan.schema, plan.table);
    return this.scoped(tenantId, async (tx) => {
      const res = await tx.query(
        `SELECT 1 FROM ${qualified}
          WHERE ${quoteIdent("tenant_id")} = $1 AND ${quoteIdent(plan.leftColumn)} = $2 AND ${quoteIdent(plan.rightColumn)} = $3
          LIMIT 1`,
        [tenantId, leftId, rightId],
      );
      return res.rowCount > 0;
    });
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
    return this.scoped(tenantId, (tx) =>
      this.listLinksOn(tx, tenantId, leftEntity, rightEntity, opts),
    );
  }

  private async listLinksOn(
    tx: PgConnection,
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: { readonly leftId?: string; readonly rightId?: string },
  ): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
    const plan = this.joinPlanFor(leftEntity, rightEntity);
    const qualified = qualifyTable(plan.schema, plan.table);
    const params: unknown[] = [tenantId];
    const where = [`${quoteIdent("tenant_id")} = $1`];
    if (opts.leftId !== undefined) {
      params.push(opts.leftId);
      where.push(`${quoteIdent(plan.leftColumn)} = $${params.length.toString()}`);
    }
    if (opts.rightId !== undefined) {
      params.push(opts.rightId);
      where.push(`${quoteIdent(plan.rightColumn)} = $${params.length.toString()}`);
    }
    const res = await tx.query<Record<string, unknown>>(
      `SELECT ${quoteIdent(plan.leftColumn)} AS left_id, ${quoteIdent(plan.rightColumn)} AS right_id
         FROM ${qualified}
        WHERE ${where.join(" AND ")}
        ORDER BY ${quoteIdent("created_at")}, left_id, right_id`,
      params,
    );
    return res.rows.map((r) => ({
      leftId: String(r["left_id"]),
      rightId: String(r["right_id"]),
    }));
  }

  /**
   * Counts the association links for a relation, optionally narrowed to one side
   * (`{ leftId }` → number of rights for a left, `{ rightId }` → number of lefts
   * for a right). Mirrors `listLinks`' predicate build over the join table.
   */
  async countLinks(
    tenantId: string,
    leftEntity: string,
    rightEntity: string,
    opts: { readonly leftId?: string; readonly rightId?: string } = {},
  ): Promise<number> {
    const plan = this.joinPlanFor(leftEntity, rightEntity);
    const qualified = qualifyTable(plan.schema, plan.table);
    return this.scoped(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const where = [`${quoteIdent("tenant_id")} = $1`];
      if (opts.leftId !== undefined) {
        params.push(opts.leftId);
        where.push(`${quoteIdent(plan.leftColumn)} = $${params.length.toString()}`);
      }
      if (opts.rightId !== undefined) {
        params.push(opts.rightId);
        where.push(`${quoteIdent(plan.rightColumn)} = $${params.length.toString()}`);
      }
      const res = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${qualified}
          WHERE ${where.join(" AND ")}`,
        params,
      );
      return Number(res.rows[0]?.n ?? "0");
    });
  }

  /**
   * Resolves a `query.fields` projection to the column-name set to SELECT —
   * the requested fields' columns plus the sort fields' columns (needed for the
   * keyset cursor). Returns undefined when there's no projection (select all).
   */
  private projectionColumns(
    query: ListQuery,
    idx: ReadonlyMap<string, ColumnMapping>,
  ): ReadonlySet<string> | undefined {
    if (query.fields === undefined) return undefined;
    const cols = new Set<string>();
    for (const f of query.fields) {
      const m = idx.get(f);
      if (m !== undefined) cols.add(m.column);
    }
    for (const s of query.sort) {
      const m = idx.get(s.field);
      if (m !== undefined) cols.add(m.column);
    }
    return cols;
  }

  /**
   * The SELECT list: `id` + each domain column (decrypting encrypted columns).
   * When `only` is given (a set of column names), only those columns are
   * selected — the `?fields` projection pushed into SQL, so unselected (large /
   * encrypted) columns are never fetched. `id` is always included.
   */
  private selectList(plan: EntityTablePlan, only?: ReadonlySet<string>): string {
    const cols = [quoteIdent("id")];
    for (const c of plan.columns) {
      if (only !== undefined && !only.has(c.column)) continue;
      cols.push(
        c.encryptAtRest
          ? `${pgpSymDecryptExpr(quoteIdent(c.column), this.keyRef)} AS ${quoteIdent(c.column)}`
          : quoteIdent(c.column),
      );
    }
    return cols.join(", ");
  }

  /**
   * Appends a write value to `params` and returns its SQL placeholder. An
   * encrypted column binds the plaintext as text and wraps it in
   * `pgp_sym_encrypt(…::text, keyRef)`; a plaintext column binds the raw value.
   */
  private writePlaceholder(mapping: ColumnMapping, value: unknown, params: unknown[]): string {
    // Bound through the same reader the echo uses, so the value this store claims to have stored
    // and the value it actually bound are one value — for an encrypted decimal column that is the
    // only thing that keeps the ciphertext's text form canonical, since nothing casts it back
    // through `numeric` on the way out.
    const bound = readColumn(mapping, value);
    if (mapping.encryptAtRest) {
      params.push(encryptedPlaintext(mapping, bound));
      return pgpSymEncryptExpr(`$${params.length.toString()}::text`, this.keyRef);
    }
    const json = jsonbBinding(mapping, bound);
    if (json !== null) {
      params.push(json.param);
      return `$${params.length.toString()}::${json.cast}`;
    }
    params.push(bound);
    return `$${params.length.toString()}`;
  }
}

/**
 * How a value is bound into a plaintext `JSONB` or `JSONB[]` column, or `null` when the column is
 * neither or the value is SQL NULL.
 *
 * node-postgres serialises a parameter by its JS type, not by the column's: an object becomes JSON
 * text, but a string is sent as bare text and an array as a Postgres array literal — so against a
 * `JSONB` column `"a"`, `""` and `["a", 1]` all raised `22P02` (measured on PG 16 through this store
 * and through `POST /v1/expenses` as a 500), while JSON-shaped string text such as `'{"a":1}'` was
 * silently re-read as an object. The document store accepts all of them and hands each back
 * unchanged. Serialising every value as JSON text is what makes a JSON value round-trip whatever its
 * shape; a JSONB array column binds one JSON text per element so a string element survives too.
 * A JS `null` stays SQL NULL rather than becoming JSON `null`, which is what it bound to before.
 */
function jsonbBinding(
  mapping: ColumnMapping,
  bound: unknown,
): { readonly param: unknown; readonly cast: "jsonb" | "jsonb[]" } | null {
  if (bound === null) return null;
  if (mapping.sqlType === JSONB_SQL_TYPE) return { param: JSON.stringify(bound), cast: "jsonb" };
  if (mapping.sqlType === `${JSONB_SQL_TYPE}[]` && Array.isArray(bound)) {
    return { param: bound.map((element: unknown) => JSON.stringify(element)), cast: "jsonb[]" };
  }
  return null;
}

/** The SQL type the kernel's `fieldTypeToPostgresType` emits for `json`, `file` and `currency_amount`. */
const JSONB_SQL_TYPE = "JSONB";

/**
 * Whether an encrypted column's plaintext travels as JSON text. Ciphertext is `pgp_sym_encrypt` over
 * TEXT, so the value has to become one string and come back as the value it was. `String()` is
 * invertible for every scalar column type except these: `String({a: 1})` is `"[object Object]"`,
 * `String(["x"])` is `"x"` and `String(7)` reads back as `"7"` (ADR-0414 Q1, measured live). For a
 * JSONB kind or an array the text is JSON; for the scalar types it stays `String()`, which is what
 * every ciphertext already stored was written as — so no stored text changes meaning.
 */
function encryptsAsJson(mapping: ColumnMapping): boolean {
  return mapping.sqlType === JSONB_SQL_TYPE || mapping.sqlType.endsWith("[]");
}

/**
 * The text an encrypted column's value is encrypted as — see `encryptsAsJson`. A field with no value
 * binds SQL NULL, which `pgp_sym_encrypt` (a strict function) keeps NULL: encrypting the text
 * `"null"` instead stored a ciphertext that read back as a value — the string `"null"` on a text
 * field, a JSON `null` on a json one — where every other column reads as absent.
 */
function encryptedPlaintext(mapping: ColumnMapping, bound: unknown): string | null {
  if (bound === null || bound === undefined) return null;
  return encryptsAsJson(mapping) ? JSON.stringify(bound) : String(bound);
}

/**
 * A decrypted column's text back as the value `encryptedPlaintext` was given. `INTEGER` and
 * `BOOLEAN` are rebuilt from their `String()` form, which is what the plaintext column store hands
 * back for them. Text that does not parse — a value an earlier binary encrypted with `String()`,
 * such as `"[object Object]"` — is returned as the text it is: the value it stood for is not
 * recoverable from it, and inventing one would be worse than showing what is stored.
 */
function decryptedValue(mapping: ColumnMapping, text: unknown): unknown {
  if (typeof text !== "string") return text;
  if (encryptsAsJson(mapping)) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if (mapping.sqlType === "INTEGER" && /^-?\d+$/.test(text)) return Number(text);
  if (mapping.sqlType === "BOOLEAN" && (text === "true" || text === "false"))
    return text === "true";
  return text;
}

/**
 * `Entity.field (classification)` for every planned column stored as ciphertext,
 * in plan order — the evidence a `ColumnEncryptionUnavailable` carries.
 *
 * Both halves are read off the `ColumnMapping` rather than re-derived from the
 * manifest: `encryptAtRest` is what actually decided the column is `BYTEA`, and
 * `classification` is why, so an operator reading a boot refusal gets the two
 * facts that tell them whether to supply a key or reclassify the field.
 */
function encryptedColumnLabels(plans: ReadonlyMap<string, EntityTablePlan>): readonly string[] {
  const out: string[] = [];
  for (const [entity, plan] of plans) {
    for (const column of plan.columns) {
      if (!column.encryptAtRest) continue;
      out.push(`${entity}.${column.field} (${column.classification ?? "unclassified"})`);
    }
  }
  return out;
}

/**
 * The entity names carrying at least one encrypt-at-rest column, for a manifest.
 *
 * Exists so a caller wiring `TenantColumnStoreRouter` can hand it
 * `encryptedEntities` without writing the reduction, and without the router
 * learning what a manifest is — it routes per call and holds no manifest, and
 * one encryption check is not a reason to give it one.
 */
export function encryptedEntityNames(
  manifest: Manifest,
  opts: { readonly schema?: string } = {},
): ReadonlySet<string> {
  const plans = columnPlansForManifest(manifest, { schema: opts.schema ?? "public" });
  const names = new Set<string>();
  for (const [entity, plan] of plans) {
    if (plan.columns.some((c) => c.encryptAtRest)) names.add(entity);
  }
  return names;
}

/**
 * A column's `decimal` declaration recovered from the `NUMERIC(p, s)` the kernel's
 * `fieldTypeToPostgresType` emitted for it. The plan already carries the only thing needed, so
 * this store learns a field's precision and scale without a second pass over the manifest — and
 * cannot disagree with the DDL it applied, because it is reading that DDL's own type string.
 */
export function decimalSpecFromSqlType(sqlType: string): DecimalSpec | null {
  const m = /^NUMERIC\((\d+),\s*(\d+)\)(\[\])?$/.exec(sqlType);
  return m === null ? null : { precision: Number(m[1]), scale: Number(m[2]) };
}

/**
 * A keyset cursor must be rendered from the value the row **stores**, not from the value this
 * store **serves** — and for an instant column those are not the same value.
 *
 * `TIMESTAMPTZ` holds microseconds; node-postgres builds a JS `Date`, which holds milliseconds; so
 * `isoInstant` serves a truncated instant and `keysetOf` renders the cursor from it. The seek
 * predicate then compares a truncated cursor against an untruncated column, and the row the cursor
 * was *built from* satisfies `col > cursor`. Measured live, before this: six rows spaced 100
 * microseconds apart, walked with `limit 2`, returned `us-0 us-1 us-1 us-2 us-1 us-2 …` and **never
 * terminated** — the cursor could not advance past the second row, while the same query in one page
 * answered correctly. `created_at` and `updated_at` are the columns this reaches, because `now()`
 * is microsecond-resolution.
 *
 * `MILLISECOND_NOW_SQL` stops the platform *creating* such rows. This is the other half: it makes
 * any row that already holds one paginate correctly, from any source, which is what keeps the fix
 * from resting on a convention. The ORDER BY is deliberately left on the raw column — truncating
 * *there* would make the sort pay for the precision on every row of every page and could never back
 * an index, where `to_char` in the SELECT list is one expression per returned row.
 *
 * The format is explicit rather than `(col)::text`: that spelling depends on `DateStyle` and
 * `TimeZone`, and `2026-01-31 10:00:00.0001+00` is not a spelling `isDatetimeComparable` admits, so
 * the component would read as the NULL tail and the walk would break differently. `AT TIME ZONE
 * 'UTC'` first, so the rendering is UTC regardless of the session.
 */
const FULL_PRECISION_INSTANT_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

interface CursorColumns {
  /** Extra `SELECT` items, each aliased, or `""` when no sort key needs one. */
  readonly selectSuffix: string;
  /** The keyset for one page's last row, preferring a full-precision alias where one exists. */
  keyset(
    record: EntityRecord,
    row: Record<string, unknown>,
    sort: readonly ListSort[],
  ): KeysetCursor;
}

function fullPrecisionCursorColumns(
  sort: readonly ListSort[],
  idx: ReadonlyMap<string, ColumnMapping>,
): CursorColumns {
  const aliases = new Map<string, string>();
  const items: string[] = [];
  // The alias shares a row object with the real columns, so a collision would make `rowToRecord`
  // read a `to_char` rendering as a field's value. Derived against the plan's own column names
  // rather than assumed unlikely: a field *can* be named `ck0`, and the column name is derived from
  // the field name.
  const taken = new Set([...idx.values()].map((m) => m.column));
  for (const [i, s] of sort.entries()) {
    const mapping = idx.get(s.field);
    if (mapping === undefined || mapping.encryptAtRest) continue;
    if (!INSTANT_SQL_BASES.has(mapping.sqlType)) continue;
    let alias = `__ck${i.toString()}`;
    while (taken.has(alias)) alias = `_${alias}`;
    taken.add(alias);
    aliases.set(s.field, alias);
    items.push(
      `to_char(${quoteIdent(mapping.column)} AT TIME ZONE 'UTC', ${FULL_PRECISION_INSTANT_FORMAT}) AS ${quoteIdent(alias)}`,
    );
  }
  return {
    selectSuffix: items.length === 0 ? "" : `, ${items.join(", ")}`,
    // `keysetOf` stays the one definition of what a cursor component is — including that a missing
    // value renders `null` — and only the instant keys are overridden. Reimplementing it here would
    // be a second spelling of a rule the in-memory store's `rowSortsAfter` reads from the first.
    keyset: (record, row, keys) => {
      const base = keysetOf(record, keys);
      if (aliases.size === 0) return base;
      return {
        k: keys.map((s, i) => {
          const alias = aliases.get(s.field);
          if (alias === undefined) return base.k[i] ?? null;
          const rendered = row[alias];
          // A NULL column renders NULL, which is exactly the component that names the NULL tail.
          return typeof rendered === "string" ? rendered : null;
        }),
        id: base.id,
      };
    },
  };
}

/** The scalar SQL types the kernel emits whose values compare as numbers. */
const NUMERIC_SQL_BASES: ReadonlySet<string> = new Set(["INTEGER", "BIGINT", "SMALLINT"]);

/** The instant-valued SQL types the kernel emits for a `datetime` field. */
const INSTANT_SQL_BASES: ReadonlySet<string> = new Set(["TIMESTAMPTZ", "TIMESTAMP"]);

/**
 * A column's comparison type, read off the SQL type the kernel emitted for it.
 *
 * `TIMESTAMPTZ`/`TIMESTAMP` answer `timestamptz` so that a `datetime` key is the same kind of key
 * in both stores — this store's column already compares as an instant, so the answer changes
 * nothing it emits except the cursor-component guard, which is the point: a component this store
 * produced is `isoInstant`'s output and a component the *other* store produced is the document's
 * own spelling, and one guard has to accept both.
 *
 * `DATE` and `TIME` stay `text`, following the manifest's own `ListValueType`: their canonical
 * spellings are fixed-width and zero-padded, so byte order is chronological and a cast would buy
 * nothing. Their binding guard is not text's, though — see `columnComparableValue`.
 *
 * An **array** column is `text` even when its element type is numeric or temporal: the keyset
 * cursor renders a value with `String()`, so an array's cursor component is already not a value
 * Postgres can compare back, and claiming a scalar type would only add a NULL-placement change to
 * an ordering that is wrong for a different reason.
 */
function columnValueType(mapping: ColumnMapping | undefined): ListValueType {
  if (mapping === undefined || mapping.sqlType.endsWith("[]")) return "text";
  if (INSTANT_SQL_BASES.has(mapping.sqlType)) return "timestamptz";
  return NUMERIC_SQL_BASES.has(mapping.sqlType) || decimalSpecFromSqlType(mapping.sqlType) !== null
    ? "numeric"
    : "text";
}

/**
 * Whether `text` can be bound against this column — i.e. whether `$n::<sqlType>` will not raise.
 *
 * One guard per SQL type, and each is the **wire form's own converter** rather than a second
 * regex: `parseInstant` for an instant column, `toDateWire` / `toTimeWire` for the other two. That
 * is deliberate — a guard written here would be a second spelling of a set `operate-runtime`
 * already defines, which is ADR-0332's `FEATURE_FLAG_COLUMN_NAMES` defect, and the consequence of
 * the two drifting is a cursor component one side calls comparable and the other maps to NULL,
 * which skips a row at a page boundary.
 *
 * A column whose type has no guard answers **true**: a `TEXT`, `BOOLEAN`, `UUID` or `JSONB` column
 * compares the string it is given, and `''::TEXT` is a value rather than an error. The asymmetry
 * is the right way round — a type that raises must be guarded, a type that does not must not be
 * narrowed, because narrowing would send a legitimate value to the NULL tail.
 */
function columnComparableValue(mapping: ColumnMapping | undefined, text: string): boolean {
  if (mapping === undefined || mapping.sqlType.endsWith("[]")) return true;
  if (INSTANT_SQL_BASES.has(mapping.sqlType)) return isDatetimeComparable(text);
  if (mapping.sqlType === "DATE") return toDateWire(text).ok;
  if (mapping.sqlType === "TIME") return toTimeWire(text).ok;
  if (NUMERIC_SQL_BASES.has(mapping.sqlType) || decimalSpecFromSqlType(mapping.sqlType) !== null) {
    return isSqlSafeNumericText(text);
  }
  return true;
}

/**
 * The temporal SQL types this store emits, keyed by the `sqlType` string `castSuffix` already
 * casts with — one source for "which columns are temporal", so a filter cast and a read conversion
 * cannot disagree. `TIME` is absent on purpose: node-postgres returns it as text already.
 */
const TEMPORAL_READERS: ReadonlyMap<string, (value: unknown) => string | null> = new Map([
  ["TIMESTAMPTZ", isoInstant],
  ["TIMESTAMP", isoInstant],
  ["DATE", isoCalendarDate],
]);

/**
 * One column's value as the `EntityRecord` contract holds it.
 *
 * node-postgres returns a `TIMESTAMPTZ` and a `DATE` as JS `Date`s, and handing one straight out
 * broke this store in a way the JSONB store was never broken in — measured live:
 * `keysetOf` renders a cursor component with `String(value)`, which for a `Date` is
 * `Fri Jan 02 2026 03:04:05 GMT+0000 (Coordinated Universal Time)`, and the next page binds that
 * back with a `::TIMESTAMPTZ` cast, which Postgres **refuses**. So listing an entity sorted by any
 * `datetime` or `date` field — `created_at` and `updated_at` among them, which the `auditable`
 * trait gives nearly every entity — raised `invalid input syntax` on page 2 and served page 1
 * forever. `PostgresEntityStore` reads the same value out of a JSONB document, where it is already
 * the ISO text the write put there, so the two implementations of one `EntityStore` disagreed about
 * what a `datetime` field *is*.
 */
function readColumn(mapping: ColumnMapping, value: unknown): unknown {
  const isArray = mapping.sqlType.endsWith("[]");
  const base = isArray ? mapping.sqlType.slice(0, -2) : mapping.sqlType;
  // No `INTERVAL` branch: `columnPlanForEntity` refuses to plan one, so a mapping holding that
  // type cannot reach here and a guard for it would be a branch nothing can call — see
  // `UNDECIDED_SQL_TYPES` for the decision and for why the refusal belongs at plan time.
  const decimal = decimalSpecFromSqlType(mapping.sqlType);
  if (decimal !== null) return convertDecimal(value, decimal, isArray);
  const reader = TEMPORAL_READERS.get(base);
  if (reader === undefined) return value;
  // Only a `Date` is rewritten. Text that is already a timestamp is left exactly as the write put
  // it — canonicalising it would make a round trip hand back a different spelling than the JSONB
  // store does, which is a parity gap of its own, and an encrypted temporal column decrypts to the
  // text it was stored as.
  const read = (element: unknown): unknown => (element instanceof Date ? reader(element) : element);
  return isArray && Array.isArray(value) ? value.map(read) : read(value);
}

/**
 * A `NUMERIC` column's value as the wire type holds it.
 *
 * node-postgres already hands back a string, and for a constrained `NUMERIC(p, s)` that string is
 * the canonical form — so on the read path this is almost always the identity. It runs anyway for
 * the two cases where it is not: an **encrypted** decimal column decrypts to whatever text was
 * stored rather than to Postgres's own rendering, and `createOn`/`writePlaceholder` echo the
 * caller's value back without a round trip. One function on all three paths, so one store cannot
 * disagree with itself about what it just stored.
 *
 * A value it cannot read as a decimal passes through untouched rather than raising. The refusal
 * belongs to `withDecimalWireType`, which owns the contract and can say whether the offending
 * value came from a caller or from the row — so there is one refusal with one message, not a
 * second one here that would fire first and know less.
 */
function convertDecimal(value: unknown, spec: DecimalSpec, isArray: boolean): unknown {
  const one = (element: unknown): unknown => {
    if (element === null || element === undefined) return element;
    const converted = toDecimalWire(element, spec);
    return converted.ok ? converted.wire : element;
  };
  return isArray && Array.isArray(value) ? value.map(one) : one(value);
}

/**
 * Reconstructs an `EntityRecord` from a DB row, mapping each column back to its field. A NULL
 * column is **absent**, not `null`: a column cannot tell a field nobody wrote from one written
 * `null`, so a contract promising that distinction would be false on this store. The document and
 * in-memory stores drop a written `null` for the same reason, so all three answer one shape.
 */
function rowToRecord(plan: EntityTablePlan, row: Record<string, unknown>): EntityRecord {
  const out: EntityRecord = { id: row["id"] };
  for (const mapping of plan.columns) {
    const v = row[mapping.column];
    if (v === undefined || v === null) continue;
    const value = mapping.encryptAtRest ? decryptedValue(mapping, v) : v;
    if (value !== null) out[mapping.field] = readColumn(mapping, value);
  }
  return out;
}
