import {
  readRows,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { PostmortemSchema, type Postmortem } from "@crossengin/incident-response";

/** Serializes postmortem id allocation; `incident-store.ts`' sequence lock is the one beside it. */
const POSTMORTEM_SEQUENCE_LOCK = 8_675_312n;

/** `PM-YYYY-NNNN`, the shape the table's own CHECK and `POSTMORTEM_ID_REGEX` admit. */
export function formatPostmortemId(year: number, sequence: number): string {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) throw new Error("invalid year");
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 99_999_999) {
    throw new Error("invalid sequence");
  }
  return `PM-${String(year)}-${String(sequence).padStart(4, "0")}`;
}

const SCHEMA = "meta";
const TABLE = "incident_postmortems";

/**
 * The columns of `meta.incident_postmortems` in the order `postmortemRowValues` supplies them.
 * Every statement derives its column list, its placeholders and its UPDATE assignments from this
 * one array, so a column added in the middle cannot leave two statements disagreeing about which
 * `$n` means what.
 */
export const POSTMORTEM_COLUMN_NAMES: readonly string[] = Object.freeze([
  "postmortem_id",
  "incident_id",
  "title",
  "severity",
  "status",
  "summary",
  "root_cause",
  "contributing_factors",
  "detection",
  "response",
  "impact",
  "what_went_well",
  "what_went_wrong",
  "lessons_learned",
  "action_items",
  "timeline_summary",
  "author_user_id",
  "reviewers",
  "created_at",
  "published_at",
  "amended_at",
  "blameless_attested",
  "confidentiality_class",
  "storage_uri",
  "storage_sha256",
  "revision",
  "updated_at",
]);

export const POSTMORTEM_JSONB_COLUMNS: ReadonlySet<string> = new Set([
  "contributing_factors",
  "what_went_well",
  "what_went_wrong",
  "lessons_learned",
  "action_items",
  "reviewers",
]);

export const POSTMORTEM_COLUMNS = POSTMORTEM_COLUMN_NAMES.join(", ");

/** `$1, $8::jsonb, …` positionally matching `POSTMORTEM_COLUMN_NAMES`. */
export function postmortemPlaceholders(): string {
  return POSTMORTEM_COLUMN_NAMES.map(
    (col, i) => `$${i + 1}${POSTMORTEM_JSONB_COLUMNS.has(col) ? "::jsonb" : ""}`,
  ).join(", ");
}

/** `col = $n` for every column except the first, which is the key an UPDATE matches on. */
export function postmortemUpdateAssignments(): string {
  return POSTMORTEM_COLUMN_NAMES.slice(1)
    .map(
      (col, i) => `${col} = $${i + 2}${POSTMORTEM_JSONB_COLUMNS.has(col) ? "::jsonb" : ""}`,
    )
    .join(", ");
}

export interface StoredPostmortem {
  readonly record: Postmortem;
  /** The revision that was read; pass it back to write, or the update is refused. */
  readonly revision: number;
  readonly updatedAt: string;
}

/** The row values for a `Postmortem`, positionally matching the column array. */
export function postmortemRowValues(
  record: Postmortem,
  revision: number,
  updatedAt: string,
): readonly unknown[] {
  const valid = PostmortemSchema.parse(record);
  return [
    valid.id,
    valid.incidentId,
    valid.title,
    valid.severity,
    valid.status,
    valid.summary,
    valid.rootCause,
    JSON.stringify(valid.contributingFactors),
    valid.detection,
    valid.response,
    valid.impact,
    JSON.stringify(valid.whatWentWell),
    JSON.stringify(valid.whatWentWrong),
    JSON.stringify(valid.lessonsLearned),
    JSON.stringify(valid.actionItems),
    valid.timelineSummary,
    valid.authorUserId,
    JSON.stringify(valid.reviewers),
    valid.createdAt,
    valid.publishedAt,
    valid.amendedAt,
    valid.blamelessAttested,
    valid.confidentialityClass,
    valid.storageUri ?? null,
    valid.storageSha256 ?? null,
    revision,
    updatedAt,
  ];
}

function asString(value: unknown): string {
  return String(value);
}

function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function asIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : asString(value);
}

function asNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return asIso(value);
}

function asJson(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}

/**
 * `storageUri` and `storageSha256` are `.optional()` rather than `.nullable()`, so a NULL column
 * must come back as an omitted key and not an explicit null.
 */
function maybe(key: string, value: string | null): Record<string, string> {
  return value === null ? {} : { [key]: value };
}

/**
 * Rebuilds the `Postmortem` from a row, and **re-validates it** on the way out.
 *
 * This is the load-bearing reason ADR-0289 gives for re-parsing rather than trusting the row. A
 * CHECK constraint can say `status` is one of four values; it cannot say that a published
 * postmortem has at least two reviewers, that **none of them is its author** — the four-eyes rule
 * this record carries — that a sev1 declared an action item, or that `blamelessAttested` is true.
 * Those live in `superRefine`, so a row edited by hand into a state the contract forbids is only
 * detectable here.
 */
export function rowToPostmortem(row: Record<string, unknown>): StoredPostmortem {
  const record = PostmortemSchema.parse({
    id: asString(row["postmortem_id"]),
    incidentId: asString(row["incident_id"]),
    title: asString(row["title"]),
    severity: asString(row["severity"]),
    status: asString(row["status"]),
    summary: asString(row["summary"]),
    rootCause: asString(row["root_cause"]),
    contributingFactors: asJson(row["contributing_factors"]),
    detection: asString(row["detection"]),
    response: asString(row["response"]),
    impact: asString(row["impact"]),
    whatWentWell: asJson(row["what_went_well"]),
    whatWentWrong: asJson(row["what_went_wrong"]),
    lessonsLearned: asJson(row["lessons_learned"]),
    actionItems: asJson(row["action_items"]),
    timelineSummary: asString(row["timeline_summary"]),
    authorUserId: asString(row["author_user_id"]),
    reviewers: asJson(row["reviewers"]),
    createdAt: asIso(row["created_at"]),
    publishedAt: asNullableIso(row["published_at"]),
    amendedAt: asNullableIso(row["amended_at"]),
    blamelessAttested: row["blameless_attested"] === true,
    confidentialityClass: asString(row["confidentiality_class"]),
    ...maybe("storageUri", asNullableString(row["storage_uri"])),
    ...maybe("storageSha256", asNullableString(row["storage_sha256"])),
  });
  return {
    record,
    revision: Number(row["revision"] ?? 1),
    updatedAt: asIso(row["updated_at"]),
  };
}

/**
 * The handle a refused postmortem row is reported under, for both list reads.
 *
 * `postmortem_id` is TEXT NOT NULL UNIQUE with `check: postmortem_id ~ '^PM-[0-9]{4}-[0-9]{4,8}$'`,
 * so the handle a finding names is always well-formed and always resolves to one row. What the rows
 * this identifies have in common is worth knowing before reading a finding: `rowToPostmortem`
 * parses the four-eyes rule, so a refused row is frequently a *tampered attestation* rather than a
 * mangled field — which is exactly the row a sweep must report rather than drop.
 */
function postmortemIdentity(row: Record<string, unknown>): string | null {
  return textIdentity(row, "postmortem_id");
}

export class PostmortemRevisionConflictError extends Error {
  constructor(
    readonly postmortemId: string,
    readonly expectedRevision: number,
  ) {
    super(
      `postmortem '${postmortemId}' was not at revision ${expectedRevision} — ` +
        "another writer changed it first",
    );
    this.name = "PostmortemRevisionConflictError";
  }
}

const PLACEHOLDERS = postmortemPlaceholders();
const UPDATE_ASSIGNMENTS = postmortemUpdateAssignments();
/** The revision guard binds after every column value, so it is always the next placeholder. */
const REVISION_GUARD_PARAM = POSTMORTEM_COLUMN_NAMES.length + 1;

/**
 * Persists postmortems in `meta.incident_postmortems`.
 *
 * Platform-wide, like the incident it belongs to: no `withTenantContext` wrapper and no RLS, since
 * an incident may name many tenants or none.
 *
 * **Optimistic concurrency, failing closed.** A postmortem is edited by humans over days, which
 * makes it the likeliest of these three records to be held by two writers at once: both open a
 * `drafting` postmortem, both save, and without a guard the second's write silently discards the
 * first's lessons and action items. Every write states the revision it read, and a zero-row update
 * raises `PostmortemRevisionConflictError` so the losing editor is told rather than ignored.
 *
 * **Constructed by the incident routes since ADR-0486, and it had to land with them.**
 * `IncidentRecordSchema` refuses `closed` for a severity whose profile sets `postmortemRequired`
 * (sev1 and sev2) unless `postmortemId` is set, so this store is a prerequisite of closing such an
 * incident: a close route without it gives an operator a sev1 they can resolve and never close, and
 * a postmortem route without a close route mints a record no incident points at. Publishing needs two
 * reviewers with the author excluded, which the contract enforces on every write here.
 */
export class PostgresPostmortemStore {
  private readonly conn: PgConnection;

  constructor(conn: PgConnection) {
    this.conn = conn;
  }

  /**
   * Allocates the next `PM-YYYY-NNNN` for a year from the rows that exist and writes the record it
   * names without releasing the lock in between — `insertAllocated` on the incident store, for the
   * reason recorded there. The table has no year/sequence columns, so the sequence is read back out
   * of the id; the column CHECK is what guarantees the third part is digits, and the UNIQUE
   * constraint on `postmortem_id` is the backstop for anything that bypasses the lock.
   */
  async insertAllocated(
    year: number,
    build: (postmortemId: string) => Postmortem,
    at: string,
  ): Promise<StoredPostmortem> {
    return this.conn.withAdvisoryLock(POSTMORTEM_SEQUENCE_LOCK, async () => {
      const result = await this.conn.query<{ next: string }>(
        `SELECT COALESCE(MAX(split_part(postmortem_id, '-', 3)::integer), 0) + 1 AS next
         FROM ${SCHEMA}.${TABLE}
         WHERE postmortem_id LIKE $1`,
        [`PM-${String(year)}-%`],
      );
      const row = result.rows[0];
      const next = row === undefined ? 1 : Number.parseInt(String(row.next), 10);
      const postmortemId = formatPostmortemId(year, next);
      const record = build(postmortemId);
      if (record.id !== postmortemId) {
        throw new Error(
          `postmortem builder returned id '${record.id}' for allocated id '${postmortemId}'`,
        );
      }
      return this.insert(record, at);
    });
  }

  async insert(record: Postmortem, at: string): Promise<StoredPostmortem> {
    await this.conn.query(
      `INSERT INTO ${SCHEMA}.${TABLE} (${POSTMORTEM_COLUMNS}) VALUES (${PLACEHOLDERS})`,
      postmortemRowValues(record, 1, at),
    );
    return { record, revision: 1, updatedAt: at };
  }

  /**
   * Writes a new version of a postmortem, but only if it is still at the revision the caller read.
   * A zero-row update is a conflict, not a success — the alternative is silently discarding
   * whatever the other editor did.
   */
  async update(
    record: Postmortem,
    expectedRevision: number,
    at: string,
  ): Promise<StoredPostmortem> {
    const nextRevision = expectedRevision + 1;
    const values = postmortemRowValues(record, nextRevision, at);
    const result = await this.conn.query(
      `UPDATE ${SCHEMA}.${TABLE} SET ${UPDATE_ASSIGNMENTS}
       WHERE postmortem_id = $1 AND revision = $${REVISION_GUARD_PARAM}`,
      [...values, expectedRevision],
    );
    if ((result.rowCount ?? 0) === 0) {
      throw new PostmortemRevisionConflictError(record.id, expectedRevision);
    }
    return { record, revision: nextRevision, updatedAt: at };
  }

  async load(postmortemId: string): Promise<StoredPostmortem | null> {
    const result = await this.conn.query<Record<string, unknown>>(
      `SELECT ${POSTMORTEM_COLUMNS} FROM ${SCHEMA}.${TABLE} WHERE postmortem_id = $1`,
      [postmortemId],
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToPostmortem(row);
  }

  /**
   * An incident's postmortems newest-first. A list and not a single row: `incident_id` carries no
   * unique constraint, and an amended postmortem may be superseded by a fresh one rather than
   * edited, so the caller sees every one rather than whichever the database happened to return.
   */
  async listForIncident(
    incidentId: string,
    onUnreadable: UnreadableRowReporter,
    limit = 100,
  ): Promise<readonly StoredPostmortem[]> {
    if (limit <= 0) throw new Error("limit must be positive");
    const result = await this.conn.query<Record<string, unknown>>(
      `SELECT ${POSTMORTEM_COLUMNS} FROM ${SCHEMA}.${TABLE}
       WHERE incident_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [incidentId, limit],
    );
    return readRows(result.rows, rowToPostmortem, postmortemIdentity, onUnreadable);
  }

  /**
   * Postmortems not yet published — the review queue, oldest first so the stalest surfaces.
   *
   * The predicate matches `idx_incident_postmortems_unpublished` exactly, which is partial on these
   * two statuses and ordered by `created_at`. Spelling it any other way leaves the index unusable
   * for the one query it exists for — so `onUnreadable` is the only thing this migration adds here,
   * and the `WHERE` is untouched by design.
   *
   * A reporter rather than the pair: a review queue is worked by a human, which is the route case.
   */
  async listUnpublished(
    onUnreadable: UnreadableRowReporter,
    limit = 100,
  ): Promise<readonly StoredPostmortem[]> {
    if (limit <= 0) throw new Error("limit must be positive");
    const result = await this.conn.query<Record<string, unknown>>(
      `SELECT ${POSTMORTEM_COLUMNS} FROM ${SCHEMA}.${TABLE}
       WHERE status IN ('drafting', 'review')
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit],
    );
    return readRows(result.rows, rowToPostmortem, postmortemIdentity, onUnreadable);
  }
}
