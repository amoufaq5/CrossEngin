import { randomBytes } from "node:crypto";

import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  TRACK_TRACE_AUTHORITIES,
  TRACK_TRACE_CONNECTION_STATUSES,
  TRACK_TRACE_ENVIRONMENTS,
  TRACK_TRACE_EVENT_KINDS,
  TRACK_TRACE_EVENT_STATUSES,
  TRACK_TRACE_SUBMISSION_RANK,
  type TrackTraceAuthority,
  type TrackTraceConnection,
  type TrackTraceConnectionStatus,
  type TrackTraceEnvironment,
  type TrackTraceEvent,
  type TrackTraceEventKind,
  type TrackTraceEventStatus,
  type TrackTraceMessage,
} from "./track-trace-model.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const CONNECTION_COLUMNS =
  "tenant_id, authority, environment, endpoint, sender_gln, credentials_sealed, status, created_by, created_at, updated_at";

const EVENT_COLUMNS =
  "tenant_id, event_id, authority, event_kind, dedupe_key, source_entity, source_id, occurred_at, pack_count, payload," +
  " content_type, status, attempts, next_attempt_at, last_attempt_at, authority_reference, messages, created_at";

interface TrackTraceConnectionRow {
  readonly tenant_id: unknown;
  readonly authority: unknown;
  readonly environment: unknown;
  readonly endpoint: unknown;
  readonly sender_gln: unknown;
  readonly credentials_sealed: unknown;
  readonly status: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

interface TrackTraceEventRow {
  readonly tenant_id: unknown;
  readonly event_id: unknown;
  readonly authority: unknown;
  readonly event_kind: unknown;
  readonly dedupe_key: unknown;
  readonly source_entity: unknown;
  readonly source_id: unknown;
  readonly occurred_at: unknown;
  readonly pack_count: unknown;
  readonly payload: unknown;
  readonly content_type: unknown;
  readonly status: unknown;
  readonly attempts: unknown;
  readonly next_attempt_at: unknown;
  readonly last_attempt_at: unknown;
  readonly authority_reference: unknown;
  readonly messages: unknown;
  readonly created_at: unknown;
}

/** A stored row this binary cannot read, named by the field and never by a value. */
export class TrackTraceRowUnreadable extends Error {
  constructor(
    readonly table: string,
    readonly field: string,
  ) {
    super(`meta.${table} row is unreadable at ${field}`);
    this.name = "TrackTraceRowUnreadable";
  }
}

function member<T extends string>(
  table: string,
  field: string,
  domain: readonly T[],
  value: unknown,
): T {
  if (typeof value === "string" && (domain as readonly string[]).includes(value)) return value as T;
  throw new TrackTraceRowUnreadable(table, field);
}

function text(table: string, field: string, value: unknown): string {
  if (typeof value === "string") return value;
  throw new TrackTraceRowUnreadable(table, field);
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function integer(table: string, field: string, value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n === "number" && Number.isSafeInteger(n)) return n;
  throw new TrackTraceRowUnreadable(table, field);
}

function scalar(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function messagesOf(value: unknown): readonly TrackTraceMessage[] {
  if (!Array.isArray(value)) throw new TrackTraceRowUnreadable("track_trace_events", "messages");
  return value.map((m: unknown) => {
    const o = (m ?? {}) as Record<string, unknown>;
    const level =
      o["level"] === "error" || o["level"] === "warning" || o["level"] === "info"
        ? o["level"]
        : "info";
    return { level, code: scalar(o["code"]), message: scalar(o["message"]) };
  });
}

function rowToConnection(row: TrackTraceConnectionRow): TrackTraceConnection {
  const t = "track_trace_connections";
  return {
    tenantId: text(t, "tenant_id", row.tenant_id),
    authority: member(t, "authority", TRACK_TRACE_AUTHORITIES, row.authority),
    environment: member(t, "environment", TRACK_TRACE_ENVIRONMENTS, row.environment),
    endpoint: text(t, "endpoint", row.endpoint),
    senderGln: text(t, "sender_gln", row.sender_gln),
    credentialsSealed: text(t, "credentials_sealed", row.credentials_sealed),
    status: member(t, "status", TRACK_TRACE_CONNECTION_STATUSES, row.status),
    createdBy: optionalText(row.created_by),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
  };
}

function rowToEvent(row: TrackTraceEventRow): TrackTraceEvent {
  const t = "track_trace_events";
  return {
    tenantId: text(t, "tenant_id", row.tenant_id),
    eventId: text(t, "event_id", row.event_id),
    authority: member(t, "authority", TRACK_TRACE_AUTHORITIES, row.authority),
    eventKind: member(t, "event_kind", TRACK_TRACE_EVENT_KINDS, row.event_kind),
    dedupeKey: text(t, "dedupe_key", row.dedupe_key),
    sourceEntity: text(t, "source_entity", row.source_entity),
    sourceId: text(t, "source_id", row.source_id),
    occurredAt: requireIsoInstant(row.occurred_at, "occurred_at"),
    packCount: integer(t, "pack_count", row.pack_count),
    payload: text(t, "payload", row.payload),
    contentType: text(t, "content_type", row.content_type),
    status: member(t, "status", TRACK_TRACE_EVENT_STATUSES, row.status),
    attempts: integer(t, "attempts", row.attempts),
    nextAttemptAt: requireIsoInstant(row.next_attempt_at, "next_attempt_at"),
    lastAttemptAt:
      row.last_attempt_at === null || row.last_attempt_at === undefined
        ? null
        : requireIsoInstant(row.last_attempt_at, "last_attempt_at"),
    authorityReference: optionalText(row.authority_reference),
    messages: messagesOf(row.messages),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
  };
}

/** What connecting an authority writes. */
export interface TrackTraceConnectionUpsert {
  readonly tenantId: string;
  readonly authority: TrackTraceAuthority;
  readonly environment: TrackTraceEnvironment;
  readonly endpoint: string;
  readonly senderGln: string;
  readonly credentialsSealed: string;
  readonly createdBy: string | null;
}

/** What queueing one event writes; counters are the store's. */
export interface TrackTraceEventInsert {
  readonly tenantId: string;
  readonly eventId: string;
  readonly authority: TrackTraceAuthority;
  readonly eventKind: TrackTraceEventKind;
  readonly dedupeKey: string;
  readonly sourceEntity: string;
  readonly sourceId: string;
  readonly occurredAt: string;
  readonly packCount: number;
  readonly payload: string;
  readonly contentType: string;
  /** `pending`, or `rejected` for a payload the builder could not encode (with its message). */
  readonly status: TrackTraceEventStatus;
  readonly messages: readonly TrackTraceMessage[];
}

/** A claimed event: the row and the token that proves this drainer holds it. */
export interface TrackTraceClaim {
  readonly event: TrackTraceEvent;
  readonly claimToken: string;
}

/** What one submission attempt learned. */
export interface TrackTraceOutcome {
  readonly status: TrackTraceEventStatus;
  readonly attempts: number;
  /** When a still-pending event is next tried. Ignored for a final status. */
  readonly nextAttemptInMs: number;
  readonly authorityReference: string | null;
  readonly messages: readonly TrackTraceMessage[];
}

export interface TrackTraceEventFilter {
  readonly status?: TrackTraceEventStatus;
  readonly authority?: TrackTraceAuthority;
  readonly limit: number;
}

export interface TrackTraceCount {
  readonly authority: TrackTraceAuthority;
  readonly status: TrackTraceEventStatus;
  readonly count: number;
}

/** What the service needs of a store, so its tests can hold the rows in memory. */
export type TrackTraceStorePort = Pick<
  PostgresTrackTraceStore,
  | "upsertConnection"
  | "connection"
  | "connections"
  | "setConnectionStatus"
  | "activeConnections"
  | "enqueue"
  | "claimDue"
  | "recordOutcome"
  | "releaseClaims"
  | "events"
  | "event"
  | "counts"
  | "requeue"
  | "tenantIds"
>;

/**
 * The submission rank as SQL, built from {@link TRACK_TRACE_SUBMISSION_RANK} so the claim's order and
 * the drain's order cannot come to disagree (ADR-0562). Over an alias, so it reads the outer row or the
 * blocking one.
 */
export function submissionRankSql(alias: string): string {
  if (!/^[a-z]$/.test(alias)) throw new Error(`invalid alias: ${alias}`);
  const arms = Object.entries(TRACK_TRACE_SUBMISSION_RANK).map(
    ([kind, rank]) => `WHEN '${kind}' THEN ${rank.toString()}`,
  );
  return `(CASE ${alias}.event_kind ${arms.join(" ")} ELSE 9 END)`;
}

/**
 * The per-tenant lock every write that changes which events are claimable takes first (ADR-0562): a
 * claim, and an outcome being recorded. Without it a claim reading a row another drainer is mid-way
 * through recording could take a later event of that authority while the earlier one goes back to
 * waiting — the out-of-order submission this exists to prevent. Transaction-scoped, so a crash frees it.
 */
const CLAIM_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('crossengin.track_trace.claim:' || $1::text, 0))";

export function newTrackTraceEventId(): string {
  return `tte_${randomBytes(16).toString("hex")}`;
}

/**
 * `meta.track_trace_connections` and `meta.track_trace_events` (ADR-0543).
 *
 * Every statement runs under the row's own tenant context, because both tables' isolation policy is
 * their only arm, so the confined serving role could otherwise neither read nor write a row
 * (ADR-0335's class). The one cross-tenant question — which tenants have work due — is asked of
 * `meta.tenants`, which carries no RLS, and then per tenant (ADR-0440's claim shape).
 */
export class PostgresTrackTraceStore {
  private readonly conn: PgConnection;
  private readonly schema: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    conn: PgConnection,
    opts: { readonly schema?: string; readonly onUnreadable: UnreadableRowReporter },
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.schema = schema;
    this.onUnreadable = opts.onUnreadable;
  }

  private get connectionsTable(): string {
    return `${this.schema}.track_trace_connections`;
  }

  private get eventsTable(): string {
    return `${this.schema}.track_trace_events`;
  }

  private get tenantsTable(): string {
    return `${this.schema}.tenants`;
  }

  async upsertConnection(input: TrackTraceConnectionUpsert): Promise<TrackTraceConnection> {
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      const r = await tx.query<TrackTraceConnectionRow>(
        `INSERT INTO ${this.connectionsTable}
           (tenant_id, authority, environment, endpoint, sender_gln, credentials_sealed, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', $7)
         ON CONFLICT (tenant_id, authority) DO UPDATE SET
           environment = EXCLUDED.environment, endpoint = EXCLUDED.endpoint, sender_gln = EXCLUDED.sender_gln,
           credentials_sealed = EXCLUDED.credentials_sealed, status = 'active', updated_at = now()
         RETURNING ${CONNECTION_COLUMNS}`,
        [
          input.tenantId,
          input.authority,
          input.environment,
          input.endpoint,
          input.senderGln,
          input.credentialsSealed,
          input.createdBy,
        ],
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("connecting the authority wrote no row");
      return rowToConnection(row);
    });
  }

  async connection(
    tenantId: string,
    authority: TrackTraceAuthority,
  ): Promise<TrackTraceConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<TrackTraceConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM ${this.connectionsTable} WHERE tenant_id = $1 AND authority = $2`,
        [tenantId, authority],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  async connections(tenantId: string): Promise<readonly TrackTraceConnection[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<TrackTraceConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM ${this.connectionsTable} WHERE tenant_id = $1 ORDER BY authority`,
        [tenantId],
      ),
    );
    return readRows(
      result.rows,
      rowToConnection,
      (r) => textIdentity(r, "authority"),
      this.onUnreadable,
    );
  }

  async setConnectionStatus(
    tenantId: string,
    authority: TrackTraceAuthority,
    status: TrackTraceConnectionStatus,
  ): Promise<TrackTraceConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<TrackTraceConnectionRow>(
        `UPDATE ${this.connectionsTable} SET status = $3, updated_at = now()
         WHERE tenant_id = $1 AND authority = $2 RETURNING ${CONNECTION_COLUMNS}`,
        [tenantId, authority, status],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  /**
   * The authorities this tenant reports to, each with the GLN it is registered under, read **inside the caller's transaction** when one is
   * given — the write effect asks this in the entity write's own transaction, so a second pooled
   * connection is never opened while that one holds locks (ADR-0422's deadlock).
   */
  async activeConnections(
    tenantId: string,
    tx: PgConnection | undefined,
  ): Promise<ReadonlyMap<TrackTraceAuthority, string>> {
    const read = async (c: PgConnection): Promise<ReadonlyMap<TrackTraceAuthority, string>> => {
      if (tx !== undefined) await setTenantContextWithin(c, tenantId);
      const r = await c.query<{ authority: unknown; sender_gln: unknown }>(
        `SELECT authority, sender_gln FROM ${this.connectionsTable} WHERE tenant_id = $1 AND status = 'active'`,
        [tenantId],
      );
      const out = new Map<TrackTraceAuthority, string>();
      for (const row of r.rows) {
        if (
          typeof row.authority === "string" &&
          (TRACK_TRACE_AUTHORITIES as readonly string[]).includes(row.authority) &&
          typeof row.sender_gln === "string"
        ) {
          out.set(row.authority as TrackTraceAuthority, row.sender_gln);
        }
      }
      return out;
    };
    return tx !== undefined ? read(tx) : withTenantContext(this.conn, tenantId, read);
  }

  /**
   * Queues events, in the caller's transaction when one is given. A replay of the same document's
   * same event is absorbed by the dedupe key, so this answers the rows it actually inserted.
   */
  async enqueue(
    tenantId: string,
    events: readonly TrackTraceEventInsert[],
    tx: PgConnection | undefined,
  ): Promise<number> {
    const write = async (c: PgConnection): Promise<number> => {
      if (tx !== undefined) await setTenantContextWithin(c, tenantId);
      let inserted = 0;
      for (const e of events) {
        const r = await c.query(
          `INSERT INTO ${this.eventsTable}
             (tenant_id, event_id, authority, event_kind, dedupe_key, source_entity, source_id, occurred_at,
              pack_count, payload, content_type, status, messages, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9, $10, $11, $12, $13::jsonb,
                   date_trunc('milliseconds', clock_timestamp()))
           ON CONFLICT (tenant_id, authority, dedupe_key) DO NOTHING`,
          [
            e.tenantId,
            e.eventId,
            e.authority,
            e.eventKind,
            e.dedupeKey,
            e.sourceEntity,
            e.sourceId,
            e.occurredAt,
            e.packCount,
            e.payload,
            e.contentType,
            e.status,
            JSON.stringify(e.messages),
          ],
        );
        inserted += r.rowCount ?? 0;
      }
      return inserted;
    };
    return tx !== undefined ? write(tx) : withTenantContext(this.conn, tenantId, write);
  }

  /**
   * Claims up to `limit` due events for one tenant, **in submission order and never past a waiting one**
   * (ADR-0562): a tenant's events reach each authority in the order they were queued — when queued, then
   * by kind ({@link TRACK_TRACE_SUBMISSION_RANK}), then by id, the drain's own order — so an event is
   * claimable only while every earlier `pending` event of the same tenant and authority is claimable
   * too, and is claimed with them. One waiting on its backoff, or held by another drainer, holds back
   * every later event of that authority, and of that authority only. An `accepted`, `rejected` or `dead`
   * event holds back nothing: it is final until a person queues it again, and a requeued one waits its
   * turn among what is still pending.
   *
   * A fresh claim token and a lease, so two drainers never submit one row at once; a lease that lapses
   * (a drainer that died mid-submission) makes the row claimable again. The per-tenant lock makes two
   * claims, and a claim and an outcome being recorded, take turns, so the blocking rule always reads
   * what the other committed.
   */
  async claimDue(
    tenantId: string,
    limit: number,
    leaseMs: number,
  ): Promise<readonly TrackTraceClaim[]> {
    const claimToken = randomBytes(16).toString("hex");
    const result = await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(CLAIM_LOCK_SQL, [tenantId]);
      return tx.query<TrackTraceEventRow>(
        `WITH claimed AS (
           UPDATE ${this.eventsTable} SET claim_token = $2, claimed_until = now() + ($3::int * interval '1 millisecond')
           WHERE tenant_id = $1 AND event_id IN (
             SELECT e.event_id FROM ${this.eventsTable} e
             WHERE e.tenant_id = $1 AND e.status = 'pending' AND e.next_attempt_at <= now()
               AND (e.claimed_until IS NULL OR e.claimed_until < now())
               AND NOT EXISTS (
                 SELECT 1 FROM ${this.eventsTable} p
                 WHERE p.tenant_id = e.tenant_id AND p.authority = e.authority AND p.status = 'pending'
                   AND (p.created_at, ${submissionRankSql("p")}, p.event_id) < (e.created_at, ${submissionRankSql("e")}, e.event_id)
                   AND (p.next_attempt_at > now() OR (p.claimed_until IS NOT NULL AND p.claimed_until >= now())))
             ORDER BY e.created_at, ${submissionRankSql("e")}, e.event_id
             LIMIT $4
             FOR UPDATE SKIP LOCKED)
           RETURNING ${EVENT_COLUMNS})
         SELECT * FROM claimed c ORDER BY c.created_at, ${submissionRankSql("c")}, c.event_id`,
        [tenantId, claimToken, leaseMs, limit],
      );
    });
    const events = readRows(
      result.rows,
      rowToEvent,
      (r) => textIdentity(r, "event_id"),
      this.onUnreadable,
    );
    return events.map((event) => ({ event, claimToken }));
  }

  /**
   * Gives back claimed rows unattempted (ADR-0562): the drain claimed a run of one authority's events
   * and an earlier one went back to waiting, so the later ones are not submitted this pass. No attempt
   * is counted. Guarded by the claim token, so a row another drainer has since taken is not touched.
   */
  async releaseClaims(
    tenantId: string,
    eventIds: readonly string[],
    claimToken: string,
  ): Promise<number> {
    if (eventIds.length === 0) return 0;
    const r = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query(
        `UPDATE ${this.eventsTable} SET claim_token = NULL, claimed_until = NULL
         WHERE tenant_id = $1 AND claim_token = $2 AND event_id = ANY($3::text[])`,
        [tenantId, claimToken, [...eventIds]],
      ),
    );
    return r.rowCount ?? 0;
  }

  /**
   * Records an attempt, guarded by the claim token so a drainer whose lease lapsed cannot overwrite
   * the answer another one got. Answers null when the claim was lost.
   */
  async recordOutcome(
    tenantId: string,
    eventId: string,
    claimToken: string,
    outcome: TrackTraceOutcome,
  ): Promise<TrackTraceEvent | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(CLAIM_LOCK_SQL, [tenantId]);
      const r = await tx.query<TrackTraceEventRow>(
        `UPDATE ${this.eventsTable}
         SET status = $4, attempts = $5, last_attempt_at = now(),
             next_attempt_at = CASE WHEN $4 = 'pending' THEN now() + ($6::int * interval '1 millisecond') ELSE next_attempt_at END,
             authority_reference = COALESCE($7, authority_reference), messages = $8::jsonb,
             claim_token = NULL, claimed_until = NULL
         WHERE tenant_id = $1 AND event_id = $2 AND claim_token = $3
         RETURNING ${EVENT_COLUMNS}`,
        [
          tenantId,
          eventId,
          claimToken,
          outcome.status,
          outcome.attempts,
          outcome.nextAttemptInMs,
          outcome.authorityReference,
          JSON.stringify(outcome.messages),
        ],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToEvent(row);
    });
  }

  async events(
    tenantId: string,
    filter: TrackTraceEventFilter,
  ): Promise<readonly TrackTraceEvent[]> {
    const where = ["tenant_id = $1"];
    const params: unknown[] = [tenantId];
    if (filter.status !== undefined) {
      params.push(filter.status);
      where.push(`status = $${params.length}`);
    }
    if (filter.authority !== undefined) {
      params.push(filter.authority);
      where.push(`authority = $${params.length}`);
    }
    params.push(filter.limit);
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<TrackTraceEventRow>(
        `SELECT ${EVENT_COLUMNS} FROM ${this.eventsTable} WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC, event_id DESC LIMIT $${params.length}`,
        params,
      ),
    );
    return readRows(result.rows, rowToEvent, (r) => textIdentity(r, "event_id"), this.onUnreadable);
  }

  async event(tenantId: string, eventId: string): Promise<TrackTraceEvent | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<TrackTraceEventRow>(
        `SELECT ${EVENT_COLUMNS} FROM ${this.eventsTable} WHERE tenant_id = $1 AND event_id = $2`,
        [tenantId, eventId],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToEvent(row);
    });
  }

  async counts(tenantId: string): Promise<readonly TrackTraceCount[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<{ authority: unknown; status: unknown; n: unknown }>(
        `SELECT authority, status, count(*) AS n FROM ${this.eventsTable} WHERE tenant_id = $1 GROUP BY authority, status`,
        [tenantId],
      ),
    );
    const out: TrackTraceCount[] = [];
    for (const row of result.rows) {
      if (
        typeof row.authority === "string" &&
        (TRACK_TRACE_AUTHORITIES as readonly string[]).includes(row.authority) &&
        typeof row.status === "string" &&
        (TRACK_TRACE_EVENT_STATUSES as readonly string[]).includes(row.status)
      ) {
        out.push({
          authority: row.authority as TrackTraceAuthority,
          status: row.status as TrackTraceEventStatus,
          count: Number(row.n),
        });
      }
    }
    return out;
  }

  /**
   * Queues a rejected or dead event again from attempt zero. A pending or accepted one is not
   * touched, so answers null for those as for an unknown id; the caller reads the row to say which.
   */
  async requeue(tenantId: string, eventId: string): Promise<TrackTraceEvent | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<TrackTraceEventRow>(
        `UPDATE ${this.eventsTable}
         SET status = 'pending', attempts = 0, next_attempt_at = now(), claim_token = NULL, claimed_until = NULL
         WHERE tenant_id = $1 AND event_id = $2 AND status IN ('rejected', 'dead')
         RETURNING ${EVENT_COLUMNS}`,
        [tenantId, eventId],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToEvent(row);
    });
  }

  /**
   * Every tenant id, the drain's candidates. `meta.tenants` carries no RLS, so this read works for the
   * confined role; each tenant's events are then read under its own context. Retired tenants are
   * included: their outbox still owes the authority what happened before retirement.
   */
  async tenantIds(): Promise<readonly string[]> {
    const r = await this.conn.query<{ id: unknown }>(
      `SELECT id FROM ${this.tenantsTable} ORDER BY id`,
      [],
    );
    return r.rows.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
  }
}
