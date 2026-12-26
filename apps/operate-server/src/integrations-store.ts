import { randomBytes } from "node:crypto";

import type { PgConnection } from "@crossengin/kernel-pg";
import { isoInstant, readRows, textIdentity, type UnreadableRow } from "@crossengin/kernel-pg";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";
import { WEBHOOK_DELIVERY_STATUSES, type WebhookDeliveryStatus } from "@crossengin/sdk";

import { INTEGRATION_ENDPOINT_KINDS, type IntegrationEndpointKind } from "./integrations-model.js";

/**
 * The Postgres half of outbound integrations (ADR-0567): `meta.webhook_endpoints` (one row per
 * destination) and `meta.webhook_deliveries` (the outbox and the delivery log in one row).
 *
 * Every statement runs under the row's own tenant context (ADR-0333): both tables carry the
 * isolation policy as their only arm, so an unscoped write raises `42501` and an unscoped read
 * matches nothing. The outbox insert runs in the **caller's** transaction when one is given — the
 * entity write's own — so the event commits or rolls back with the write that caused it.
 */
export interface WebhookEndpointRow {
  readonly endpoint_id: unknown;
  readonly tenant_id: unknown;
  readonly kind: unknown;
  readonly url: unknown;
  readonly url_sealed: unknown;
  readonly events: unknown;
  readonly signing_secret_sha256: unknown;
  readonly secret_sealed: unknown;
  readonly previous_secret_sealed: unknown;
  readonly previous_secret_until: unknown;
  readonly secret_rotated_at: unknown;
  readonly enabled: unknown;
  readonly description: unknown;
  readonly created_at: unknown;
  readonly created_by: unknown;
  readonly updated_at: unknown;
  readonly last_delivered_at: unknown;
  readonly last_failure_at: unknown;
  readonly consecutive_failures: unknown;
  readonly disabled_reason: unknown;
}

export interface WebhookEndpoint {
  readonly endpointId: string;
  readonly tenantId: string;
  readonly kind: IntegrationEndpointKind;
  /** The full URL for a webhook; a display form for Slack and Teams, whose real URL is sealed. */
  readonly url: string;
  readonly urlSealed: string | null;
  readonly events: readonly string[];
  readonly signingSecretSha256: string | null;
  readonly secretSealed: string | null;
  readonly previousSecretSealed: string | null;
  readonly previousSecretUntil: string | null;
  readonly secretRotatedAt: string | null;
  readonly enabled: boolean;
  readonly description: string | null;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly updatedAt: string;
  readonly lastDeliveredAt: string | null;
  readonly lastFailureAt: string | null;
  readonly consecutiveFailures: number;
  readonly disabledReason: string | null;
}

export interface WebhookDeliveryRow {
  readonly delivery_id: unknown;
  readonly tenant_id: unknown;
  readonly endpoint_id: unknown;
  readonly event: unknown;
  readonly payload: unknown;
  readonly payload_sha256: unknown;
  readonly source_entity: unknown;
  readonly source_id: unknown;
  readonly is_test: unknown;
  readonly signature: unknown;
  readonly signed_at: unknown;
  readonly status: unknown;
  readonly attempt: unknown;
  readonly max_attempts: unknown;
  readonly response_status: unknown;
  readonly created_at: unknown;
  readonly delivered_at: unknown;
  readonly failed_at: unknown;
  readonly failure_reason: unknown;
  readonly next_retry_at: unknown;
  readonly dropped_reason: unknown;
  readonly origin_traceparent?: unknown;
}

export interface WebhookDelivery {
  readonly deliveryId: string;
  readonly tenantId: string;
  readonly endpointId: string;
  readonly event: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadSha256: string;
  readonly sourceEntity: string | null;
  readonly sourceId: string | null;
  readonly isTest: boolean;
  readonly signature: string | null;
  readonly signedAt: string | null;
  readonly status: WebhookDeliveryStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly responseStatus: number | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly failedAt: string | null;
  readonly failureReason: string | null;
  readonly nextRetryAt: string | null;
  readonly droppedReason: string | null;
  /** The `traceparent` of the request that queued it (ADR-0632); `null` when it was queued outside one. */
  readonly originTraceparent: string | null;
}

export interface WebhookEndpointInsert {
  readonly tenantId: string;
  readonly endpointId: string;
  readonly kind: IntegrationEndpointKind;
  readonly url: string;
  readonly urlSealed: string | null;
  readonly events: readonly string[];
  readonly signingSecretSha256: string | null;
  readonly secretSealed: string | null;
  readonly description: string | null;
  readonly createdBy: string;
}

export interface WebhookEndpointPatch {
  readonly events?: readonly string[];
  readonly enabled?: boolean;
  readonly description?: string | null;
  readonly disabledReason?: string | null;
}

export interface WebhookDeliveryInsert {
  readonly tenantId: string;
  readonly deliveryId: string;
  readonly endpointId: string;
  readonly event: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadSha256: string;
  readonly sourceEntity: string | null;
  readonly sourceId: string | null;
  readonly isTest: boolean;
  readonly maxAttempts: number;
  /** ADR-0632: the trace the delivery is queued under; absent or `null` stores none. */
  readonly originTraceparent?: string | null;
}

/** What a delivery attempt ended as, recorded against the claim that made it. */
export interface WebhookDeliveryOutcome {
  /** One of `delivered`, `retrying`, `failed`, `dropped`: an attempt never leaves a row `pending` or `delivering`. */
  readonly status: WebhookDeliveryStatus;
  readonly signature: string | null;
  readonly signedAt: string | null;
  readonly responseStatus: number | null;
  readonly responseBodySha256: string | null;
  readonly failureReason: string | null;
  readonly nextRetryAt: string | null;
  readonly droppedReason: string | null;
}

export interface WebhookClaim {
  readonly delivery: WebhookDelivery;
  readonly claimToken: string;
}

export class IntegrationRowUnreadable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "IntegrationRowUnreadable";
  }
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const ENDPOINT_COLUMNS =
  "endpoint_id, tenant_id, kind, url, url_sealed, events, signing_secret_sha256, secret_sealed," +
  " previous_secret_sealed, previous_secret_until, secret_rotated_at, enabled, description, created_at," +
  " created_by, updated_at, last_delivered_at, last_failure_at, consecutive_failures, disabled_reason";

const DELIVERY_COLUMNS =
  "delivery_id, tenant_id, endpoint_id, event, payload, payload_sha256, source_entity, source_id, is_test," +
  " signature, signed_at, status, attempt, max_attempts, response_status, created_at, delivered_at, failed_at," +
  " failure_reason, next_retry_at, dropped_reason, origin_traceparent";

function text(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") throw new IntegrationRowUnreadable(`${what} is not text`);
  return v;
}

function textOrNull(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function instant(v: unknown, what: string): string {
  const iso = isoInstant(v);
  if (iso === null) throw new IntegrationRowUnreadable(`${what} is not an instant`);
  return iso;
}

function int(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isInteger(n)) throw new IntegrationRowUnreadable(`${what} is not an integer`);
  return n;
}

export function rowToEndpoint(row: WebhookEndpointRow): WebhookEndpoint {
  const kind = text(row.kind, "kind");
  if (!(INTEGRATION_ENDPOINT_KINDS as readonly string[]).includes(kind))
    throw new IntegrationRowUnreadable(`kind ${kind} is not one this binary knows`);
  if (!Array.isArray(row.events) || row.events.some((e) => typeof e !== "string"))
    throw new IntegrationRowUnreadable("events is not a list of names");
  if (typeof row.enabled !== "boolean")
    throw new IntegrationRowUnreadable("enabled is not a boolean");
  return {
    endpointId: text(row.endpoint_id, "endpoint_id"),
    tenantId: text(row.tenant_id, "tenant_id"),
    kind: kind as IntegrationEndpointKind,
    url: text(row.url, "url"),
    urlSealed: textOrNull(row.url_sealed),
    events: row.events as string[],
    signingSecretSha256: textOrNull(row.signing_secret_sha256),
    secretSealed: textOrNull(row.secret_sealed),
    previousSecretSealed: textOrNull(row.previous_secret_sealed),
    previousSecretUntil: isoInstant(row.previous_secret_until),
    secretRotatedAt: isoInstant(row.secret_rotated_at),
    enabled: row.enabled,
    description: textOrNull(row.description),
    createdAt: instant(row.created_at, "created_at"),
    createdBy: text(row.created_by, "created_by"),
    updatedAt: instant(row.updated_at, "updated_at"),
    lastDeliveredAt: isoInstant(row.last_delivered_at),
    lastFailureAt: isoInstant(row.last_failure_at),
    consecutiveFailures: int(row.consecutive_failures, "consecutive_failures"),
    disabledReason: textOrNull(row.disabled_reason),
  };
}

export function rowToDelivery(row: WebhookDeliveryRow): WebhookDelivery {
  const status = text(row.status, "status");
  if (!(WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(status))
    throw new IntegrationRowUnreadable(`status ${status} is not one this binary knows`);
  if (row.payload === null || typeof row.payload !== "object" || Array.isArray(row.payload))
    throw new IntegrationRowUnreadable("payload is not an object");
  if (typeof row.is_test !== "boolean")
    throw new IntegrationRowUnreadable("is_test is not a boolean");
  return {
    deliveryId: text(row.delivery_id, "delivery_id"),
    tenantId: text(row.tenant_id, "tenant_id"),
    endpointId: text(row.endpoint_id, "endpoint_id"),
    event: text(row.event, "event"),
    payload: row.payload as Record<string, unknown>,
    payloadSha256: text(row.payload_sha256, "payload_sha256").trim(),
    sourceEntity: textOrNull(row.source_entity),
    sourceId: textOrNull(row.source_id),
    isTest: row.is_test,
    signature: textOrNull(row.signature),
    signedAt: isoInstant(row.signed_at),
    status: status as WebhookDeliveryStatus,
    attempt: int(row.attempt, "attempt"),
    maxAttempts: int(row.max_attempts, "max_attempts"),
    responseStatus:
      row.response_status === null || row.response_status === undefined
        ? null
        : int(row.response_status, "response_status"),
    createdAt: instant(row.created_at, "created_at"),
    deliveredAt: isoInstant(row.delivered_at),
    failedAt: isoInstant(row.failed_at),
    failureReason: textOrNull(row.failure_reason),
    nextRetryAt: isoInstant(row.next_retry_at),
    droppedReason: textOrNull(row.dropped_reason),
    originTraceparent: textOrNull(row.origin_traceparent),
  };
}

/** A per-tenant transaction lock, so two drainers' claims take turns. */
const CLAIM_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('crossengin.webhook-drain:' || $1, 0))";

export class PostgresIntegrationStore {
  private readonly endpoints: string;
  private readonly deliveries: string;
  private readonly tenants: string;
  private readonly settings: string;
  private readonly onUnreadable: (row: UnreadableRow) => void;

  constructor(
    private readonly conn: PgConnection,
    options: {
      readonly schema?: string;
      readonly onUnreadable?: (row: UnreadableRow) => void;
    } = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.endpoints = `${schema}.webhook_endpoints`;
    this.deliveries = `${schema}.webhook_deliveries`;
    this.tenants = `${schema}.tenants`;
    this.settings = `${schema}.operate_tenant_settings`;
    this.onUnreadable = options.onUnreadable ?? ((): void => undefined);
  }

  async insertEndpoint(input: WebhookEndpointInsert): Promise<WebhookEndpoint> {
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      const r = await tx.query<WebhookEndpointRow>(
        `INSERT INTO ${this.endpoints}
           (tenant_id, endpoint_id, kind, url, url_sealed, events, signing_secret_sha256, secret_sealed,
            description, created_by, updated_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, now())
         RETURNING ${ENDPOINT_COLUMNS}`,
        [
          input.tenantId,
          input.endpointId,
          input.kind,
          input.url,
          input.urlSealed,
          JSON.stringify(input.events),
          input.signingSecretSha256,
          input.secretSealed,
          input.description,
          input.createdBy,
        ],
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("INSERT INTO webhook_endpoints returned no row");
      return rowToEndpoint(row);
    });
  }

  async endpointsOf(tenantId: string): Promise<readonly WebhookEndpoint[]> {
    const r = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<WebhookEndpointRow>(
        `SELECT ${ENDPOINT_COLUMNS} FROM ${this.endpoints} WHERE tenant_id = $1::uuid ORDER BY created_at, endpoint_id`,
        [tenantId],
      ),
    );
    return readRows(
      r.rows,
      rowToEndpoint,
      (row) => textIdentity(row, "endpoint_id"),
      this.onUnreadable,
    );
  }

  async endpoint(tenantId: string, endpointId: string): Promise<WebhookEndpoint | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<WebhookEndpointRow>(
        `SELECT ${ENDPOINT_COLUMNS} FROM ${this.endpoints} WHERE tenant_id = $1::uuid AND endpoint_id = $2`,
        [tenantId, endpointId],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToEndpoint(row);
    });
  }

  async patchEndpoint(
    tenantId: string,
    endpointId: string,
    patch: WebhookEndpointPatch,
  ): Promise<WebhookEndpoint | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<WebhookEndpointRow>(
        `UPDATE ${this.endpoints}
            SET events = COALESCE($3::jsonb, events),
                enabled = COALESCE($4::boolean, enabled),
                description = CASE WHEN $5::boolean THEN $6 ELSE description END,
                disabled_reason = CASE WHEN $7::boolean THEN $8 ELSE disabled_reason END,
                consecutive_failures = CASE WHEN $4::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
                updated_at = now()
          WHERE tenant_id = $1::uuid AND endpoint_id = $2
          RETURNING ${ENDPOINT_COLUMNS}`,
        [
          tenantId,
          endpointId,
          patch.events === undefined ? null : JSON.stringify(patch.events),
          patch.enabled ?? null,
          patch.description !== undefined,
          patch.description ?? null,
          patch.disabledReason !== undefined,
          patch.disabledReason ?? null,
        ],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToEndpoint(row);
    });
  }

  /** Replaces the signing secret, keeping the old one beside it until `previousSecretUntil`. */
  async rotateSecret(
    tenantId: string,
    endpointId: string,
    rotation: {
      readonly secretSealed: string;
      readonly signingSecretSha256: string;
      readonly previousSecretUntil: string;
    },
  ): Promise<WebhookEndpoint | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<WebhookEndpointRow>(
        `UPDATE ${this.endpoints}
            SET previous_secret_sealed = secret_sealed, previous_secret_until = $5::timestamptz,
                secret_sealed = $3, signing_secret_sha256 = $4, secret_rotated_at = now(), updated_at = now()
          WHERE tenant_id = $1::uuid AND endpoint_id = $2 AND kind = 'webhook'
          RETURNING ${ENDPOINT_COLUMNS}`,
        [
          tenantId,
          endpointId,
          rotation.secretSealed,
          rotation.signingSecretSha256,
          rotation.previousSecretUntil,
        ],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToEndpoint(row);
    });
  }

  /** Removes the endpoint and its deliveries' outbox rows; the delivery log for it goes with it. */
  async deleteEndpoint(tenantId: string, endpointId: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `DELETE FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND endpoint_id = $2`,
        [tenantId, endpointId],
      );
      const r = await tx.query(
        `DELETE FROM ${this.endpoints} WHERE tenant_id = $1::uuid AND endpoint_id = $2`,
        [tenantId, endpointId],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  /**
   * The enabled endpoints subscribed to `event`, read in the caller's transaction when given, so the
   * fan-out decides from the same snapshot the write commits in.
   */
  async subscribers(
    tenantId: string,
    event: string,
    tx: PgConnection | undefined,
  ): Promise<readonly WebhookEndpoint[]> {
    const read = async (c: PgConnection): Promise<readonly WebhookEndpoint[]> => {
      if (tx !== undefined) await setTenantContextWithin(c, tenantId);
      const r = await c.query<WebhookEndpointRow>(
        `SELECT ${ENDPOINT_COLUMNS} FROM ${this.endpoints}
          WHERE tenant_id = $1::uuid AND enabled AND events ? $2
          ORDER BY endpoint_id`,
        [tenantId, event],
      );
      return readRows(
        r.rows,
        rowToEndpoint,
        (row) => textIdentity(row, "endpoint_id"),
        this.onUnreadable,
      );
    };
    return tx !== undefined ? read(tx) : withTenantContext(this.conn, tenantId, read);
  }

  async enqueue(
    rows: readonly WebhookDeliveryInsert[],
    tenantId: string,
    tx: PgConnection | undefined,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const write = async (c: PgConnection): Promise<number> => {
      if (tx !== undefined) await setTenantContextWithin(c, tenantId);
      let inserted = 0;
      for (const d of rows) {
        const r = await c.query(
          `INSERT INTO ${this.deliveries}
             (tenant_id, delivery_id, endpoint_id, event, payload, payload_sha256, source_entity, source_id,
              is_test, status, attempt, max_attempts, created_at, origin_traceparent)
           VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, 'pending', 0, $10,
                   date_trunc('milliseconds', clock_timestamp()), $11)
           ON CONFLICT (delivery_id) DO NOTHING`,
          [
            d.tenantId,
            d.deliveryId,
            d.endpointId,
            d.event,
            JSON.stringify(d.payload),
            d.payloadSha256,
            d.sourceEntity,
            d.sourceId,
            d.isTest,
            d.maxAttempts,
            d.originTraceparent ?? null,
          ],
        );
        inserted += r.rowCount ?? 0;
      }
      return inserted;
    };
    return tx !== undefined ? write(tx) : withTenantContext(this.conn, tenantId, write);
  }

  /**
   * The tenant's language for a Slack or Teams message (ADR-0574): its `defaults.locale` setting, read
   * in the caller's transaction when given, so the fan-out reads one snapshot. `null` when unset or the
   * tenant has no settings row; the caller reads that as English.
   */
  async tenantLocale(tenantId: string, tx: PgConnection | undefined): Promise<string | null> {
    const read = async (c: PgConnection): Promise<string | null> => {
      if (tx !== undefined) await setTenantContextWithin(c, tenantId);
      const r = await c.query<{ locale: unknown }>(
        `SELECT settings->'defaults'->>'locale' AS locale FROM ${this.settings} WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      const locale = r.rows[0]?.locale;
      return typeof locale === "string" && locale !== "" ? locale : null;
    };
    return tx !== undefined ? read(tx) : withTenantContext(this.conn, tenantId, read);
  }

  /**
   * Claims up to `limit` due deliveries for one tenant, **in order per endpoint** (ADR-0574): a
   * delivery is claimable — pending or retrying past its retry time, or `delivering` with a lapsed
   * lease (a drainer that died mid-request) — only while no **earlier** delivery to the same endpoint
   * is still owed and not claimable now: waiting on its backoff, or held by another drainer's live
   * lease. So one delivery retrying holds back every later one to its endpoint, and to its endpoint
   * only; the claim takes, per endpoint, the run from the oldest owed delivery. A `delivered`, `failed`
   * or `dropped` delivery holds back nothing — a failed one waits for a person to send it again, and a
   * resent one takes its turn among what is still owed. "Earlier" is the drain's own order: queued
   * time, then id.
   *
   * A fresh token and a lease; the per-tenant lock makes two claims, and a claim and an outcome being
   * recorded, take turns, so the hold always reads what the other committed.
   */
  async claimDue(
    tenantId: string,
    limit: number,
    leaseMs: number,
  ): Promise<readonly WebhookClaim[]> {
    const claimToken = randomBytes(16).toString("hex");
    const r = await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(CLAIM_LOCK_SQL, [tenantId]);
      return tx.query<WebhookDeliveryRow>(
        `UPDATE ${this.deliveries}
            SET status = 'delivering', claim_token = $2,
                claimed_until = now() + ($3::int * interval '1 millisecond')
          WHERE tenant_id = $1::uuid AND delivery_id IN (
            SELECT d.delivery_id FROM ${this.deliveries} d
             WHERE d.tenant_id = $1::uuid
               AND ((d.status IN ('pending', 'retrying') AND (d.next_retry_at IS NULL OR d.next_retry_at <= now()))
                    OR (d.status = 'delivering' AND d.claimed_until < now()))
               AND NOT EXISTS (
                 SELECT 1 FROM ${this.deliveries} p
                  WHERE p.tenant_id = d.tenant_id AND p.endpoint_id = d.endpoint_id
                    AND (p.created_at, p.delivery_id) < (d.created_at, d.delivery_id)
                    AND ((p.status IN ('pending', 'retrying') AND p.next_retry_at > now())
                         OR (p.status = 'delivering' AND p.claimed_until >= now())))
             ORDER BY d.created_at, d.delivery_id
             LIMIT $4
             FOR UPDATE SKIP LOCKED)
          RETURNING ${DELIVERY_COLUMNS}`,
        [tenantId, claimToken, leaseMs, limit],
      );
    });
    const deliveries = readRows(
      r.rows,
      rowToDelivery,
      (row) => textIdentity(row, "delivery_id"),
      this.onUnreadable,
    );
    return deliveries
      .slice()
      .sort((a, b) =>
        a.createdAt === b.createdAt
          ? a.deliveryId < b.deliveryId
            ? -1
            : 1
          : a.createdAt < b.createdAt
            ? -1
            : 1,
      )
      .map((delivery) => ({ delivery, claimToken }));
  }

  /**
   * Gives back claimed deliveries unattempted (ADR-0574): an earlier delivery to the same endpoint in
   * this pass went back to waiting, so the later ones are not sent now. No attempt is counted; the row
   * returns to what it was (`pending` before its first attempt, `retrying` after). Guarded by the claim
   * token, so a row another drainer has since taken is not touched.
   */
  async releaseClaims(
    tenantId: string,
    deliveryIds: readonly string[],
    claimToken: string,
  ): Promise<number> {
    if (deliveryIds.length === 0) return 0;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(CLAIM_LOCK_SQL, [tenantId]);
      const r = await tx.query(
        `UPDATE ${this.deliveries}
            SET status = CASE WHEN attempt = 0 THEN 'pending' ELSE 'retrying' END,
                claim_token = NULL, claimed_until = NULL
          WHERE tenant_id = $1::uuid AND claim_token = $2 AND status = 'delivering' AND delivery_id = ANY($3::text[])`,
        [tenantId, claimToken, [...deliveryIds]],
      );
      return r.rowCount ?? 0;
    });
  }

  /**
   * Deletes up to `batch` finished deliveries — `delivered`, `failed` or `dropped` — that finished
   * before `cutoff` (ADR-0574's retention). One batch per call and one transaction per batch, under the
   * tenant's context, so a sweep of a large log never holds a long lock. An owed delivery is never
   * deleted, whatever its age. With `event`, only that event's deliveries are swept: an event whose
   * body is a copy of data kept for a shorter time elsewhere is kept no longer here (ADR-0637).
   */
  async sweepFinished(
    tenantId: string,
    cutoff: string,
    batch: number,
    event?: string,
  ): Promise<number> {
    const only = event ?? null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `DELETE FROM ${this.deliveries}
          WHERE tenant_id = $1::uuid AND delivery_id IN (
            SELECT d.delivery_id FROM ${this.deliveries} d
             WHERE d.tenant_id = $1::uuid
               AND d.status IN ('delivered', 'failed', 'dropped')
               AND COALESCE(d.delivered_at, d.failed_at, d.created_at) < $2::timestamptz
               AND ($4::text IS NULL OR d.event = $4::text)
             ORDER BY d.created_at, d.delivery_id
             LIMIT $3)`,
        [tenantId, cutoff, batch, only],
      );
      return r.rowCount ?? 0;
    });
  }

  /**
   * Records what an attempt ended as, guarded by the claim token — a drainer whose lease lapsed and
   * whose row another took does not overwrite it — and moves the endpoint's health with it.
   */
  async recordOutcome(
    tenantId: string,
    deliveryId: string,
    claimToken: string,
    outcome: WebhookDeliveryOutcome,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(CLAIM_LOCK_SQL, [tenantId]);
      const attempted = outcome.status !== "dropped";
      const r = await tx.query<{ endpoint_id: unknown }>(
        `UPDATE ${this.deliveries}
            SET status = $4, attempt = attempt + (CASE WHEN $5::boolean THEN 1 ELSE 0 END),
                signature = COALESCE($6, signature), signed_at = COALESCE($7::timestamptz, signed_at),
                response_status = $8, response_body_sha256 = $9,
                delivered_at = CASE WHEN $4 = 'delivered' THEN now() ELSE delivered_at END,
                failed_at = CASE WHEN $4 = 'failed' THEN now() ELSE failed_at END,
                failure_reason = $10, next_retry_at = $11::timestamptz, dropped_reason = $12,
                claim_token = NULL, claimed_until = NULL
          WHERE tenant_id = $1::uuid AND delivery_id = $2 AND claim_token = $3
          RETURNING endpoint_id`,
        [
          tenantId,
          deliveryId,
          claimToken,
          outcome.status,
          attempted,
          outcome.signature,
          outcome.signedAt,
          outcome.responseStatus,
          outcome.responseBodySha256,
          outcome.failureReason,
          outcome.nextRetryAt,
          outcome.droppedReason,
        ],
      );
      const row = r.rows[0];
      if (row === undefined) return false;
      if (outcome.status === "delivered") {
        await tx.query(
          `UPDATE ${this.endpoints} SET last_delivered_at = now(), consecutive_failures = 0
            WHERE tenant_id = $1::uuid AND endpoint_id = $2`,
          [tenantId, row.endpoint_id],
        );
      } else if (outcome.status === "retrying" || outcome.status === "failed") {
        await tx.query(
          `UPDATE ${this.endpoints} SET last_failure_at = now(), consecutive_failures = consecutive_failures + 1
            WHERE tenant_id = $1::uuid AND endpoint_id = $2`,
          [tenantId, row.endpoint_id],
        );
      }
      return true;
    });
  }

  /** The delivery log for one endpoint, newest first. */
  async deliveriesOf(
    tenantId: string,
    endpointId: string,
    limit: number,
  ): Promise<readonly WebhookDelivery[]> {
    const r = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<WebhookDeliveryRow>(
        `SELECT ${DELIVERY_COLUMNS} FROM ${this.deliveries}
          WHERE tenant_id = $1::uuid AND endpoint_id = $2
          ORDER BY created_at DESC, delivery_id DESC LIMIT $3`,
        [tenantId, endpointId, limit],
      ),
    );
    return readRows(
      r.rows,
      rowToDelivery,
      (row) => textIdentity(row, "delivery_id"),
      this.onUnreadable,
    );
  }

  /** Queues a failed or dropped delivery again, from attempt zero. */
  async requeue(tenantId: string, deliveryId: string): Promise<WebhookDelivery | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<WebhookDeliveryRow>(
        `UPDATE ${this.deliveries}
            SET status = 'pending', attempt = 0, next_retry_at = NULL, failure_reason = NULL, failed_at = NULL,
                dropped_reason = NULL, claim_token = NULL, claimed_until = NULL
          WHERE tenant_id = $1::uuid AND delivery_id = $2 AND status IN ('failed', 'dropped')
          RETURNING ${DELIVERY_COLUMNS}`,
        [tenantId, deliveryId],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToDelivery(row);
    });
  }

  /**
   * Every tenant id, the drain's candidates. `meta.tenants` carries no RLS, so this read works for
   * the confined role; each tenant's outbox is then read under its own context.
   */
  async tenantIds(): Promise<readonly string[]> {
    const r = await this.conn.query<{ id: unknown }>(
      `SELECT id FROM ${this.tenants} ORDER BY id`,
      [],
    );
    return r.rows.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
  }
}
