import { createHash, randomUUID } from "node:crypto";

import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * A declared report's slots and what each slot left (ADR-0628), over `meta.declared_report_slots` and
 * `meta.declared_report_deliveries`.
 *
 * A manifest's declared report has no owner and no saved-report row (ADR-0620), so its schedule cannot
 * borrow the saved-report tables, whose runs and deliveries reference a saved report. It keeps its own:
 *
 *  - **a slot is claimed once across every replica.** `UNIQUE (tenant_id, report_id, slot)` decides
 *    it: of two replicas reaching one slot, exactly one `INSERT … ON CONFLICT DO NOTHING` returns a row.
 *    A claim left `running` past `DECLARED_SLOT_ABANDONED_AFTER_MS` (its process died) or `released`
 *    (the company's gateway could not answer) is taken again by an `UPDATE` that re-asserts that state,
 *    so two replicas racing for an abandoned claim cannot both take it;
 *  - **a destination is delivered at most once per slot.** `UNIQUE (slot_id, delivery_key)` — a slot
 *    taken again after a crash skips the destinations its first claim already recorded;
 *  - **deliveries expire** after the deployment's retention period, and the slot with them.
 *
 * Every statement runs under the row's own tenant context and names `tenant_id` itself (ADR-0333).
 */

export const DECLARED_SLOT_STATUSES = ["running", "finished", "released"] as const;
export type DeclaredSlotStatus = (typeof DECLARED_SLOT_STATUSES)[number];

export const DECLARED_DELIVERY_CHANNELS = ["person", "r2", "webhook"] as const;
export type DeclaredDeliveryChannel = (typeof DECLARED_DELIVERY_CHANNELS)[number];

export const DECLARED_DELIVERY_STATUSES = [
  "delivered",
  "too_large",
  "suppressed",
  "skipped",
  "refused",
] as const;
export type DeclaredDeliveryStatus = (typeof DECLARED_DELIVERY_STATUSES)[number];

/** A claim older than this that never finished belongs to a process that died; it is taken again. */
export const DECLARED_SLOT_ABANDONED_AFTER_MS = 60 * 60 * 1000;
/** The largest response body a person's delivery keeps, as the column's CHECK holds it. */
export const DECLARED_DELIVERY_MAX_BYTES = 4 * 1024 * 1024;
/**
 * The least a slot row is kept: past the schedule runner's one-day look-back, so a swept slot can never
 * be claimed and run a second time.
 */
export const DECLARED_SLOT_MIN_KEEP_DAYS = 2;

export type DeclaredSlotClaim =
  | {
      readonly kind: "claimed";
      readonly slotId: string;
      /** True when an abandoned or released claim was taken again, so some destinations may be done. */
      readonly retaken: boolean;
    }
  | { readonly kind: "taken" };

export interface DeclaredSlotClaimInput {
  readonly reportId: string;
  readonly slot: string;
  readonly claimedBy: string;
  readonly now: string;
  readonly expiresAt: string;
}

export interface DeclaredDeliveryWrite {
  /** `declaredDeliveryId(tenant, slot, key)`: the same destination of the same slot has one id. */
  readonly id: string;
  readonly slotId: string;
  readonly reportId: string;
  readonly slot: string;
  readonly channel: DeclaredDeliveryChannel;
  readonly deliveryKey: string;
  readonly recipientId: string;
  readonly destination: string | null;
  /**
   * The bucket an object destination names a key in (ADR-0647), so the sweep deletes where the run
   * actually wrote and not wherever the deployment points now. Null for any destination that is not an
   * object key (a person, a webhook endpoint, a refusal naming only a bucket).
   */
  readonly objectBucket: string | null;
  readonly status: DeclaredDeliveryStatus;
  readonly reason: string | null;
  readonly resultJson: string | null;
  readonly rowsTotal: number | null;
  readonly truncated: boolean;
  readonly columnsShown: readonly string[];
  readonly columnsWithheld: readonly string[];
  readonly locale: string;
  readonly expiresAt: string;
}

export interface DeclaredDeliverySummary {
  readonly id: string;
  readonly slotId: string;
  readonly reportId: string;
  readonly slot: string;
  readonly channel: DeclaredDeliveryChannel;
  readonly recipientId: string;
  readonly status: DeclaredDeliveryStatus;
  readonly reason: string | null;
  readonly rowsTotal: number | null;
  readonly truncated: boolean;
  readonly columnsShown: readonly string[];
  readonly columnsWithheld: readonly string[];
  readonly locale: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface DeclaredDelivery extends DeclaredDeliverySummary {
  readonly resultJson: string | null;
}

export interface DeclaredSlotFinish {
  readonly claimedBy: string;
  readonly delivered: number;
  readonly skipped: number;
  readonly now: string;
}

/** One object a storage delivery wrote: the bucket and the full key (ADR-0647). */
export interface DeclaredObjectRef {
  readonly bucket: string;
  readonly key: string;
}

/**
 * Where this deployment may delete a stored delivery's object (ADR-0647). A tenant-context session can
 * edit its own delivery rows, so a row is never trusted to name a bucket or a key on its own: a key is
 * deleted only in a bucket this deployment declares and only under one of the company's own report
 * prefixes, `<prefix>t_<tenant>/reports/`, for the current key prefix or one declared as earlier.
 */
export interface DeclaredObjectScope {
  /** The buckets the sweep can delete in: the configured one, then earlier ones declared. */
  readonly buckets: readonly string[];
  /**
   * The bucket a row recorded before rows named their bucket is taken to name: the configured one,
   * which is where every such row was written unless the deployment changed bucket since.
   */
  readonly legacyBucket: string;
  /** The company's own report prefixes, each ending in `/reports/`. */
  readonly ownPrefixes: readonly string[];
}

/** What one tenant's expired storage deliveries name, split by whether this deployment can reach it. */
export interface DeclaredExpiredObjects {
  /** Objects the sweep may delete, at most the limit asked for. */
  readonly reachable: readonly DeclaredObjectRef[];
  /** Expired objects in a bucket this deployment does not declare; their rows are kept. */
  readonly otherBucket: number;
  /** Expired objects outside every own prefix (or with a `.`/`..` segment); their rows are kept. */
  readonly outsidePrefix: number;
}

/** A position in a person's delivery list: the last row a page showed (ADR-0647). */
export interface DeclaredDeliveryCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface DeclaredReportStorePort {
  claimSlot(tenantId: string, input: DeclaredSlotClaimInput): Promise<DeclaredSlotClaim>;
  /** Hands a claim back so the next tick takes it again; only the replica that holds it may. */
  releaseSlot(tenantId: string, slotId: string, claimedBy: string): Promise<void>;
  finishSlot(tenantId: string, slotId: string, finish: DeclaredSlotFinish): Promise<void>;
  /** The delivery keys a slot already recorded, so a retaken claim does not deliver them twice. */
  deliveryKeys(tenantId: string, slotId: string): Promise<ReadonlySet<string>>;
  /** The delivery's id, or null when one for this slot and key was already recorded. */
  recordDelivery(tenantId: string, delivery: DeclaredDeliveryWrite): Promise<string | null>;
  delivery(tenantId: string, deliveryId: string): Promise<DeclaredDelivery | null>;
  /**
   * A person's own deliveries of one declared report, newest first, starting after `after` when given
   * (ADR-0647): ordered by `(created_at, id)` descending, so a page boundary is exact.
   */
  deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
    after?: DeclaredDeliveryCursor | null,
  ): Promise<readonly DeclaredDeliverySummary[]>;
  /**
   * The objects expired storage deliveries point at, at most `limit` of them reachable under `scope`,
   * and only objects no unexpired delivery also points at (a template with no `{slot}` writes one key
   * every slot, so an old row's key may be the newest object's). The runner removes the reachable ones
   * from storage before the rows go (ADR-0637); the others are counted and their rows kept (ADR-0647).
   * `scope` null (the deployment has no object storage) answers every expired object as reachable, for
   * the runner to count and release.
   */
  expiredObjects(
    tenantId: string,
    now: string,
    scope: DeclaredObjectScope | null,
    limit: number,
  ): Promise<DeclaredExpiredObjects>;
  /** Whether an unexpired delivered storage row names this object; the sweep asks under the key's lock. */
  objectLive(
    tenantId: string,
    ref: DeclaredObjectRef,
    legacyBucket: string,
    now: string,
  ): Promise<boolean>;
  /**
   * Runs `fn` holding a transaction-scoped lock on one object (ADR-0647). A run writing a key that can
   * repeat across slots (a template with no `{slot}`) holds it from its write until its row is
   * recorded, and the sweep holds it from its liveness check until its delete, so a sweep can never
   * delete the object a run has just written for a slot whose row is not yet visible.
   */
  withObjectLock<T>(
    tenantId: string,
    ref: DeclaredObjectRef,
    fn: () => Promise<T>,
    options?: DeclaredObjectLockOptions,
  ): Promise<T>;
  /**
   * Removes deliveries past `expires_at`, and slots past theirs that are not running and hold no
   * delivery any more. A delivered storage row is removed only when its object is in `released` (it was
   * removed, or nothing here can ever remove it), so an object whose removal failed, or that this
   * deployment cannot reach, keeps the row that names it; `null` releases every one (the deployment has
   * no storage). A row whose object an unexpired row also names is removed too (ADR-0647): that row
   * keeps the object in sight, so the sweep that finally removes it deletes every version, and a key that
   * repeats across slots no longer leaves one kept row per slot behind. `legacyBucket` is the bucket a
   * row naming none is taken to name.
   */
  sweep(
    tenantId: string,
    now: string,
    released: readonly DeclaredObjectRef[] | null,
    legacyBucket: string | null,
  ): Promise<number>;
}

/** How long a caller waits for an object's lock (ADR-0657). */
export interface DeclaredObjectLockOptions {
  /**
   * The longest wait for the lock, in milliseconds; past it `DeclaredObjectLockBusy` is thrown and
   * `fn` never runs. Absent waits as long as the holder holds, which is ADR-0647's behaviour.
   */
  readonly waitMs?: number;
}

/**
 * The object's lock was not free within the wait (ADR-0657): another run or a sweep holds it. Nothing
 * was written and nothing was deleted, so the caller records a refusal (a run) or counts a failed
 * delete that the next sweep tries again (a sweep).
 */
export class DeclaredObjectLockBusy extends Error {
  constructor(readonly waitMs: number) {
    super(`the object's lock was not free within ${waitMs.toString()} ms`);
    this.name = "DeclaredObjectLockBusy";
  }
}

/** The SQLSTATE a node-postgres error carries, or null. */
function pgErrorCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null || !("code" in err)) return null;
  const code = (err as { readonly code: unknown }).code;
  return typeof code === "string" ? code : null;
}

function checkWaitMs(waitMs: number | undefined): void {
  if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs < 1))
    throw new Error("waitMs must be a positive integer");
}

/** The advisory-lock text for one object: canonical JSON, so no separator can collide. */
export function declaredObjectLockKey(tenantId: string, ref: DeclaredObjectRef): string {
  return JSON.stringify(["crossengin.declared-object.v1", tenantId, ref.bucket, ref.key]);
}

/** A key with a `.` or `..` segment names no object a run writes; the sweep never deletes one. */
export function declaredKeyHasDotSegment(key: string): boolean {
  return key.split("/").some((seg) => seg === "." || seg === "..");
}

/** Whether `key` is one the sweep may delete under `scope`'s own prefixes. */
export function declaredKeyInScope(key: string, ownPrefixes: readonly string[]): boolean {
  return !declaredKeyHasDotSegment(key) && ownPrefixes.some((p) => key.startsWith(p));
}

const CURSOR_RE = /^[A-Za-z0-9_-]{1,200}$/;

export function encodeDeclaredDeliveryCursor(c: DeclaredDeliveryCursor): string {
  return Buffer.from(JSON.stringify([c.createdAt, c.id]), "utf8").toString("base64url");
}

/** Null for anything that is not a cursor this surface issued. */
export function decodeDeclaredDeliveryCursor(raw: string): DeclaredDeliveryCursor | null {
  if (!CURSOR_RE.test(raw)) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(v) || v.length !== 2) return null;
    const [createdAt, id] = v as unknown[];
    if (typeof createdAt !== "string" || typeof id !== "string") return null;
    if (!isDeclaredDeliveryId(id)) return null;
    const t = Date.parse(createdAt);
    if (!Number.isFinite(t) || new Date(t).toISOString() !== createdAt) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

export function isDeclaredDeliveryId(id: string): boolean {
  return UUID.test(id);
}

/**
 * A delivery's id, derived from the slot and the destination rather than drawn at random. The notice
 * is recorded before the delivery (the ledger and this table are two stores), so a slot taken again
 * after a crash between the two records the delivery under the id the notice already links to.
 */
export function declaredDeliveryId(tenantId: string, slotId: string, deliveryKey: string): string {
  const h = createHash("sha256")
    .update(
      `crossengin.declared-report.delivery.v1\u0000${tenantId}\u0000${slotId}\u0000${deliveryKey}`,
      "utf8",
    )
    .digest("hex");
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function str(value: unknown, column: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`a declared report delivery row carries no ${column}`);
  return value;
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nullableInt(value: unknown, column: string): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n))
    throw new Error(`a declared report delivery row carries an unreadable ${column}`);
  return n;
}

function textArray(value: unknown, column: string): readonly string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    const inner = value.replace(/^\{|\}$/g, "").trim();
    return inner.length === 0 ? [] : inner.split(",").map((s) => s.replace(/"/g, "").trim());
  }
  throw new Error(`a declared report delivery row carries an unreadable ${column}`);
}

function oneOf<T extends string>(value: unknown, members: readonly T[], column: string): T {
  if (typeof value !== "string" || !(members as readonly string[]).includes(value)) {
    throw new Error(`a declared report delivery row carries an unknown ${column}`);
  }
  return value as T;
}

interface DeliveryRow {
  readonly id: unknown;
  readonly slot_id: unknown;
  readonly report_id: unknown;
  readonly slot: unknown;
  readonly channel: unknown;
  readonly recipient_id: unknown;
  readonly status: unknown;
  readonly reason: unknown;
  readonly rows_total: unknown;
  readonly truncated: unknown;
  readonly columns_shown: unknown;
  readonly columns_withheld: unknown;
  readonly locale: unknown;
  readonly created_at: unknown;
  readonly expires_at: unknown;
  readonly result_json?: unknown;
}

export function rowToDeclaredDeliverySummary(row: DeliveryRow): DeclaredDeliverySummary {
  if (typeof row.truncated !== "boolean")
    throw new Error("a declared report delivery row carries an unreadable truncated");
  return {
    id: str(row.id, "id"),
    slotId: str(row.slot_id, "slot_id"),
    reportId: str(row.report_id, "report_id"),
    slot: requireIsoInstant(row.slot, "slot"),
    channel: oneOf(row.channel, DECLARED_DELIVERY_CHANNELS, "channel"),
    recipientId: str(row.recipient_id, "recipient_id"),
    status: oneOf(row.status, DECLARED_DELIVERY_STATUSES, "status"),
    reason: nullableStr(row.reason),
    rowsTotal: nullableInt(row.rows_total, "rows_total"),
    truncated: row.truncated,
    columnsShown: textArray(row.columns_shown, "columns_shown"),
    columnsWithheld: textArray(row.columns_withheld, "columns_withheld"),
    locale: str(row.locale, "locale"),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    expiresAt: requireIsoInstant(row.expires_at, "expires_at"),
  };
}

export function rowToDeclaredDelivery(row: DeliveryRow): DeclaredDelivery {
  return { ...rowToDeclaredDeliverySummary(row), resultJson: nullableStr(row.result_json) };
}

const DELIVERY_SUMMARY_COLUMNS =
  "id, slot_id, report_id, slot, channel, recipient_id, status, reason, rows_total, truncated," +
  " columns_shown, columns_withheld, locale, created_at, expires_at";

export interface PostgresDeclaredReportStoreOptions {
  readonly schema?: string;
  /** Where a row this store cannot read is reported. Required: a silent drop is the defect. */
  readonly onUnreadable: UnreadableRowReporter;
}

export class PostgresDeclaredReportStore implements DeclaredReportStorePort {
  private readonly slots: string;
  private readonly deliveries: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    private readonly conn: PgConnection,
    options: PostgresDeclaredReportStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.slots = `${schema}.declared_report_slots`;
    this.deliveries = `${schema}.declared_report_deliveries`;
    this.onUnreadable = options.onUnreadable;
  }

  async claimSlot(tenantId: string, input: DeclaredSlotClaimInput): Promise<DeclaredSlotClaim> {
    const reportId = input.reportId;
    const slot = input.slot;
    const claimedBy = input.claimedBy;
    const claimedAt = input.now;
    const expiresAt = input.expiresAt;
    const abandonedBefore = new Date(
      Date.parse(input.now) - DECLARED_SLOT_ABANDONED_AFTER_MS,
    ).toISOString();
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const inserted = await tx.query<{ id: unknown }>(
        `INSERT INTO ${this.slots} (tenant_id, report_id, slot, status, claimed_by, claimed_at, expires_at) VALUES ($1::uuid, $2, $3::timestamptz, 'running', $4, $5::timestamptz, $6::timestamptz) ON CONFLICT (tenant_id, report_id, slot) DO NOTHING RETURNING id`,
        [tenantId, reportId, slot, claimedBy, claimedAt, expiresAt],
      );
      const fresh = inserted.rows[0];
      if (fresh !== undefined)
        return { kind: "claimed", slotId: str(fresh.id, "id"), retaken: false };
      // The row's own state is re-asserted in the predicate: a concurrent retake that committed first
      // leaves it `running` with a fresh `claimed_at`, which no longer matches, so only one lands.
      const retaken = await tx.query<{ id: unknown }>(
        `UPDATE ${this.slots} SET status = 'running', claimed_by = $4, claimed_at = $5::timestamptz, finished_at = NULL, expires_at = GREATEST(expires_at, $6::timestamptz) WHERE tenant_id = $1::uuid AND report_id = $2 AND slot = $3::timestamptz AND (status = 'released' OR (status = 'running' AND claimed_at < $7::timestamptz)) RETURNING id`,
        [tenantId, reportId, slot, claimedBy, claimedAt, expiresAt, abandonedBefore],
      );
      const again = retaken.rows[0];
      return again === undefined
        ? { kind: "taken" }
        : { kind: "claimed", slotId: str(again.id, "id"), retaken: true };
    });
  }

  async releaseSlot(tenantId: string, slotId: string, claimedBy: string): Promise<void> {
    if (!isDeclaredDeliveryId(slotId)) return;
    await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.slots} SET status = 'released' WHERE tenant_id = $1::uuid AND id = $2::uuid AND claimed_by = $3 AND status = 'running'`,
        [tenantId, slotId, claimedBy],
      );
    });
  }

  async finishSlot(tenantId: string, slotId: string, finish: DeclaredSlotFinish): Promise<void> {
    if (!isDeclaredDeliveryId(slotId)) return;
    const claimedBy = finish.claimedBy;
    const delivered = finish.delivered;
    const skipped = finish.skipped;
    const finishedAt = finish.now;
    await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.slots} SET status = 'finished', finished_at = $4::timestamptz, delivered = $5, skipped = $6 WHERE tenant_id = $1::uuid AND id = $2::uuid AND claimed_by = $3 AND status = 'running'`,
        [tenantId, slotId, claimedBy, finishedAt, delivered, skipped],
      );
    });
  }

  async deliveryKeys(tenantId: string, slotId: string): Promise<ReadonlySet<string>> {
    if (!isDeclaredDeliveryId(slotId)) return new Set();
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ delivery_key: unknown }>(
        `SELECT delivery_key FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND slot_id = $2::uuid`,
        [tenantId, slotId],
      );
      return new Set(res.rows.map((r) => String(r.delivery_key)));
    });
  }

  async recordDelivery(tenantId: string, d: DeclaredDeliveryWrite): Promise<string | null> {
    const id = d.id;
    const slotId = d.slotId;
    const reportId = d.reportId;
    const slot = d.slot;
    const channel = d.channel;
    const deliveryKey = d.deliveryKey;
    const recipientId = d.recipientId;
    const destination = d.destination;
    const objectBucket = d.objectBucket;
    const status = d.status;
    const reason = d.reason;
    const resultJson = d.resultJson;
    const rowsTotal = d.rowsTotal;
    const truncated = d.truncated;
    const columnsShown = [...d.columnsShown];
    const columnsWithheld = [...d.columnsWithheld];
    const locale = d.locale;
    const expiresAt = d.expiresAt;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ id: unknown }>(
        `INSERT INTO ${this.deliveries} (id, tenant_id, slot_id, report_id, slot, channel, delivery_key, recipient_id, destination, status, reason, result_json, rows_total, truncated, columns_shown, columns_withheld, locale, expires_at, object_bucket) VALUES ($18::uuid, $1::uuid, $2::uuid, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::text[], $15::text[], $16, $17::timestamptz, $19) ON CONFLICT (slot_id, delivery_key) DO NOTHING RETURNING id`,
        [
          tenantId,
          slotId,
          reportId,
          slot,
          channel,
          deliveryKey,
          recipientId,
          destination,
          status,
          reason,
          resultJson,
          rowsTotal,
          truncated,
          columnsShown,
          columnsWithheld,
          locale,
          expiresAt,
          id,
          objectBucket,
        ],
      );
      const row = res.rows[0];
      return row === undefined ? null : str(row.id, "id");
    });
  }

  async delivery(tenantId: string, deliveryId: string): Promise<DeclaredDelivery | null> {
    if (!isDeclaredDeliveryId(deliveryId)) return null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<DeliveryRow>(
        `SELECT ${DELIVERY_SUMMARY_COLUMNS}, result_json FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [tenantId, deliveryId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToDeclaredDelivery(row);
    });
  }

  async deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
    after: DeclaredDeliveryCursor | null = null,
  ): Promise<readonly DeclaredDeliverySummary[]> {
    const afterAt = after?.createdAt ?? null;
    const afterId = after?.id ?? null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // Ordered and compared at the millisecond a row is read back at (`requireIsoInstant`), so a
      // cursor taken from a row names exactly the position that row holds: comparing the stored
      // microseconds against a millisecond cursor would skip rows that share its millisecond.
      const res = await tx.query<DeliveryRow>(
        `SELECT ${DELIVERY_SUMMARY_COLUMNS} FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND report_id = $2 AND recipient_id = $3 AND channel = 'person' AND ($5::timestamptz IS NULL OR (date_trunc('milliseconds', created_at), id) < ($5::timestamptz, $6::uuid)) ORDER BY date_trunc('milliseconds', created_at) DESC, id DESC LIMIT $4`,
        [tenantId, reportId, recipientId, limit, afterAt, afterId],
      );
      return readRows(
        res.rows,
        rowToDeclaredDeliverySummary,
        (row) => textIdentity(row, "id"),
        this.onUnreadable,
      );
    });
  }

  async expiredObjects(
    tenantId: string,
    now: string,
    scope: DeclaredObjectScope | null,
    limit: number,
  ): Promise<DeclaredExpiredObjects> {
    const legacyBucket = scope?.legacyBucket ?? "";
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // Every expired object a row may have left, identified by (bucket, key), that no unexpired
      // delivered row also names: a delivered one, and a write refused `r2_put_timed_out`, which the
      // store may have accepted just before the abort (ADR-0663). The scope test is done here on the bounded page and on the counts; the reachable
      // page is asked for separately so objects this deployment cannot reach never fill it.
      const res = await tx.query<{ bucket: unknown; destination: unknown }>(
        `SELECT DISTINCT COALESCE(d.object_bucket, $3) AS bucket, d.destination FROM ${this.deliveries} d WHERE d.tenant_id = $1::uuid AND d.channel = 'r2' AND (d.status = 'delivered' OR (d.status = 'refused' AND d.reason = 'r2_put_timed_out')) AND d.destination IS NOT NULL AND d.expires_at < $2::timestamptz AND NOT EXISTS (SELECT 1 FROM ${this.deliveries} k WHERE k.tenant_id = $1::uuid AND k.channel = 'r2' AND k.status = 'delivered' AND k.destination = d.destination AND COALESCE(k.object_bucket, $3) = COALESCE(d.object_bucket, $3) AND k.expires_at >= $2::timestamptz) AND ($4::text[] IS NULL OR (COALESCE(d.object_bucket, $3) = ANY ($4::text[]) AND d.destination !~ '(^|/)[.][.]?(/|$)' AND EXISTS (SELECT 1 FROM unnest($5::text[]) p WHERE starts_with(d.destination, p)))) ORDER BY 1, 2 LIMIT $6`,
        [
          tenantId,
          now,
          legacyBucket,
          scope === null ? null : [...scope.buckets],
          scope === null ? [] : [...scope.ownPrefixes],
          limit,
        ],
      );
      // An object, not a record: a value that is not a string names no object, so it is skipped
      // rather than taking the rest of the page with it.
      const reachable = res.rows.flatMap((r) =>
        typeof r.destination === "string" &&
        r.destination.length > 0 &&
        typeof r.bucket === "string" &&
        r.bucket.length > 0
          ? [{ bucket: r.bucket, key: r.destination }]
          : [],
      );
      if (scope === null) return { reachable, otherBucket: 0, outsidePrefix: 0 };
      const counts = await tx.query<{ other_bucket: unknown; outside_prefix: unknown }>(
        `SELECT count(*) FILTER (WHERE NOT (o.bucket = ANY ($4::text[]))) AS other_bucket, count(*) FILTER (WHERE o.bucket = ANY ($4::text[]) AND (o.destination ~ '(^|/)[.][.]?(/|$)' OR NOT EXISTS (SELECT 1 FROM unnest($5::text[]) p WHERE starts_with(o.destination, p)))) AS outside_prefix FROM (SELECT DISTINCT COALESCE(d.object_bucket, $3) AS bucket, d.destination FROM ${this.deliveries} d WHERE d.tenant_id = $1::uuid AND d.channel = 'r2' AND (d.status = 'delivered' OR (d.status = 'refused' AND d.reason = 'r2_put_timed_out')) AND d.destination IS NOT NULL AND d.expires_at < $2::timestamptz AND NOT EXISTS (SELECT 1 FROM ${this.deliveries} k WHERE k.tenant_id = $1::uuid AND k.channel = 'r2' AND k.status = 'delivered' AND k.destination = d.destination AND COALESCE(k.object_bucket, $3) = COALESCE(d.object_bucket, $3) AND k.expires_at >= $2::timestamptz)) o`,
        [tenantId, now, legacyBucket, [...scope.buckets], [...scope.ownPrefixes]],
      );
      const c = counts.rows[0];
      return {
        reachable,
        otherBucket: nullableInt(c?.other_bucket, "other_bucket") ?? 0,
        outsidePrefix: nullableInt(c?.outside_prefix, "outside_prefix") ?? 0,
      };
    });
  }

  async objectLive(
    tenantId: string,
    ref: DeclaredObjectRef,
    legacyBucket: string,
    now: string,
  ): Promise<boolean> {
    const bucket = ref.bucket;
    const key = ref.key;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ live: unknown }>(
        `SELECT EXISTS (SELECT 1 FROM ${this.deliveries} k WHERE k.tenant_id = $1::uuid AND k.channel = 'r2' AND k.status = 'delivered' AND k.destination = $2 AND COALESCE(k.object_bucket, $3) = $4 AND k.expires_at >= $5::timestamptz) AS live`,
        [tenantId, key, legacyBucket, bucket, now],
      );
      return res.rows[0]?.live === true;
    });
  }

  async withObjectLock<T>(
    tenantId: string,
    ref: DeclaredObjectRef,
    fn: () => Promise<T>,
    options: DeclaredObjectLockOptions = {},
  ): Promise<T> {
    const lockKey = declaredObjectLockKey(tenantId, ref);
    const waitMs = options.waitMs;
    checkWaitMs(waitMs);
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // `lock_timeout` bounds the advisory-lock wait as it bounds any other (ADR-0657), and it is
      // transaction-local, so it ends with this transaction. Nothing else runs on `tx` after the lock.
      if (waitMs !== undefined)
        await tx.query(`SELECT set_config('lock_timeout', $1, true)`, [`${waitMs.toString()}ms`]);
      try {
        // Transaction-scoped, so a run or a sweep that dies mid-way releases it with its connection.
        await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockKey]);
      } catch (err) {
        if (waitMs !== undefined && pgErrorCode(err) === "55P03")
          throw new DeclaredObjectLockBusy(waitMs);
        throw err;
      }
      return fn();
    });
  }

  async sweep(
    tenantId: string,
    now: string,
    released: readonly DeclaredObjectRef[] | null,
    legacyBucket: string | null,
  ): Promise<number> {
    const releasedBuckets = released === null ? null : released.map((r) => r.bucket);
    const releasedKeys = released === null ? null : released.map((r) => r.key);
    const legacy = legacyBucket ?? "";
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const gone = await tx.query(
        `DELETE FROM ${this.deliveries} d WHERE d.tenant_id = $1::uuid AND d.expires_at < $2::timestamptz AND NOT (d.channel = 'r2' AND (d.status = 'delivered' OR (d.status = 'refused' AND d.reason = 'r2_put_timed_out')) AND d.destination IS NOT NULL AND $3::text[] IS NOT NULL AND NOT EXISTS (SELECT 1 FROM unnest($3::text[], $4::text[]) AS r(bucket, key) WHERE r.bucket = COALESCE(d.object_bucket, $5) AND r.key = d.destination) AND NOT EXISTS (SELECT 1 FROM ${this.deliveries} k WHERE k.tenant_id = $1::uuid AND k.channel = 'r2' AND k.status = 'delivered' AND k.destination = d.destination AND COALESCE(k.object_bucket, $5) = COALESCE(d.object_bucket, $5) AND k.expires_at >= $2::timestamptz))`,
        [tenantId, now, releasedBuckets, releasedKeys, legacy],
      );
      // A slot goes only once nothing it left is kept, so the cascade never takes a kept storage row.
      const slots = await tx.query(
        `DELETE FROM ${this.slots} s WHERE s.tenant_id = $1::uuid AND s.expires_at < $2::timestamptz AND s.status <> 'running' AND NOT EXISTS (SELECT 1 FROM ${this.deliveries} d WHERE d.tenant_id = $1::uuid AND d.slot_id = s.id)`,
        [tenantId, now],
      );
      return (gone.rowCount ?? 0) + (slots.rowCount ?? 0);
    });
  }
}

interface MemorySlot {
  id: string;
  tenantId: string;
  reportId: string;
  slot: string;
  status: DeclaredSlotStatus;
  claimedBy: string;
  claimedAt: string;
  finishedAt: string | null;
  delivered: number;
  skipped: number;
  expiresAt: string;
}

type MemoryDelivery = DeclaredDelivery & {
  tenantId: string;
  deliveryKey: string;
  destination: string | null;
  objectBucket: string | null;
};

/** The store for tests and for a deployment with no database; one process, so a claim is a map entry. */
export class InMemoryDeclaredReportStore implements DeclaredReportStorePort {
  readonly slots: MemorySlot[] = [];
  readonly deliveries: MemoryDelivery[] = [];
  private n = 0;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly newId: () => string = randomUUID) {}

  claimSlot(tenantId: string, input: DeclaredSlotClaimInput): Promise<DeclaredSlotClaim> {
    const existing = this.slots.find(
      (s) =>
        s.tenantId === tenantId &&
        s.reportId === input.reportId &&
        Date.parse(s.slot) === Date.parse(input.slot),
    );
    if (existing === undefined) {
      const id = this.newId();
      this.slots.push({
        id,
        tenantId,
        reportId: input.reportId,
        slot: new Date(input.slot).toISOString(),
        status: "running",
        claimedBy: input.claimedBy,
        claimedAt: input.now,
        finishedAt: null,
        delivered: 0,
        skipped: 0,
        expiresAt: input.expiresAt,
      });
      return Promise.resolve({ kind: "claimed", slotId: id, retaken: false });
    }
    const abandoned =
      existing.status === "running" &&
      Date.parse(existing.claimedAt) < Date.parse(input.now) - DECLARED_SLOT_ABANDONED_AFTER_MS;
    if (existing.status === "released" || abandoned) {
      existing.status = "running";
      existing.claimedBy = input.claimedBy;
      existing.claimedAt = input.now;
      existing.finishedAt = null;
      if (Date.parse(input.expiresAt) > Date.parse(existing.expiresAt))
        existing.expiresAt = input.expiresAt;
      return Promise.resolve({ kind: "claimed", slotId: existing.id, retaken: true });
    }
    return Promise.resolve({ kind: "taken" });
  }

  releaseSlot(tenantId: string, slotId: string, claimedBy: string): Promise<void> {
    const s = this.slots.find((x) => x.tenantId === tenantId && x.id === slotId);
    if (s !== undefined && s.claimedBy === claimedBy && s.status === "running")
      s.status = "released";
    return Promise.resolve();
  }

  finishSlot(tenantId: string, slotId: string, finish: DeclaredSlotFinish): Promise<void> {
    const s = this.slots.find((x) => x.tenantId === tenantId && x.id === slotId);
    if (s !== undefined && s.claimedBy === finish.claimedBy && s.status === "running") {
      s.status = "finished";
      s.finishedAt = finish.now;
      s.delivered = finish.delivered;
      s.skipped = finish.skipped;
    }
    return Promise.resolve();
  }

  deliveryKeys(tenantId: string, slotId: string): Promise<ReadonlySet<string>> {
    return Promise.resolve(
      new Set(
        this.deliveries
          .filter((d) => d.tenantId === tenantId && d.slotId === slotId)
          .map((d) => d.deliveryKey),
      ),
    );
  }

  recordDelivery(tenantId: string, d: DeclaredDeliveryWrite): Promise<string | null> {
    if (this.deliveries.some((x) => x.slotId === d.slotId && x.deliveryKey === d.deliveryKey))
      return Promise.resolve(null);
    const id = d.id;
    this.n += 1;
    this.deliveries.push({
      tenantId,
      id,
      slotId: d.slotId,
      reportId: d.reportId,
      slot: new Date(d.slot).toISOString(),
      channel: d.channel,
      deliveryKey: d.deliveryKey,
      destination: d.destination,
      objectBucket: d.objectBucket,
      recipientId: d.recipientId,
      status: d.status,
      reason: d.reason,
      rowsTotal: d.rowsTotal,
      truncated: d.truncated,
      columnsShown: [...d.columnsShown],
      columnsWithheld: [...d.columnsWithheld],
      locale: d.locale,
      // Ordered as the database orders them, so `deliveriesOf` reads newest first in a test too.
      createdAt: new Date(Date.UTC(2000, 0, 1) + this.n).toISOString(),
      expiresAt: d.expiresAt,
      resultJson: d.resultJson,
    });
    return Promise.resolve(id);
  }

  delivery(tenantId: string, deliveryId: string): Promise<DeclaredDelivery | null> {
    return Promise.resolve(
      this.deliveries.find((d) => d.tenantId === tenantId && d.id === deliveryId) ?? null,
    );
  }

  deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
    after: DeclaredDeliveryCursor | null = null,
  ): Promise<readonly DeclaredDeliverySummary[]> {
    const before = (d: DeclaredDeliverySummary): boolean =>
      after === null ||
      d.createdAt < after.createdAt ||
      (d.createdAt === after.createdAt && d.id < after.id);
    return Promise.resolve(
      this.deliveries
        .filter(
          (d) =>
            d.tenantId === tenantId &&
            d.reportId === reportId &&
            d.recipientId === recipientId &&
            d.channel === "person" &&
            before(d),
        )
        .sort((a, b) =>
          a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
        )
        .slice(0, limit),
    );
  }

  private storedObjects(
    tenantId: string,
    legacyBucket: string,
    which: "delivered" | "may_hold_object" = "delivered",
  ): {
    readonly row: MemoryDelivery;
    readonly bucket: string;
    readonly key: string;
  }[] {
    return this.deliveries
      .filter(
        (d) =>
          d.tenantId === tenantId &&
          d.channel === "r2" &&
          (which === "delivered" ? d.status === "delivered" : declaredRowMayHoldObject(d)) &&
          d.destination !== null,
      )
      .map((d) => ({ row: d, bucket: d.objectBucket ?? legacyBucket, key: d.destination! }));
  }

  expiredObjects(
    tenantId: string,
    now: string,
    scope: DeclaredObjectScope | null,
    limit: number,
  ): Promise<DeclaredExpiredObjects> {
    const t = Date.parse(now);
    const id = (o: { bucket: string; key: string }): string => JSON.stringify([o.bucket, o.key]);
    const stored = this.storedObjects(tenantId, scope?.legacyBucket ?? "", "may_hold_object");
    const live = new Set(
      this.storedObjects(tenantId, scope?.legacyBucket ?? "")
        .filter((o) => Date.parse(o.row.expiresAt) >= t)
        .map(id),
    );
    const expired = new Map<string, DeclaredObjectRef>();
    for (const o of stored) {
      if (Date.parse(o.row.expiresAt) < t && !live.has(id(o)))
        expired.set(id(o), { bucket: o.bucket, key: o.key });
    }
    const all = [...expired.values()].sort((a, b) =>
      a.bucket === b.bucket ? (a.key < b.key ? -1 : 1) : a.bucket < b.bucket ? -1 : 1,
    );
    if (scope === null)
      return Promise.resolve({ reachable: all.slice(0, limit), otherBucket: 0, outsidePrefix: 0 });
    const inBucket = (o: DeclaredObjectRef): boolean => scope.buckets.includes(o.bucket);
    return Promise.resolve({
      reachable: all
        .filter((o) => inBucket(o) && declaredKeyInScope(o.key, scope.ownPrefixes))
        .slice(0, limit),
      otherBucket: all.filter((o) => !inBucket(o)).length,
      outsidePrefix: all.filter((o) => inBucket(o) && !declaredKeyInScope(o.key, scope.ownPrefixes))
        .length,
    });
  }

  objectLive(
    tenantId: string,
    ref: DeclaredObjectRef,
    legacyBucket: string,
    now: string,
  ): Promise<boolean> {
    const t = Date.parse(now);
    return Promise.resolve(
      this.storedObjects(tenantId, legacyBucket).some(
        (o) => o.bucket === ref.bucket && o.key === ref.key && Date.parse(o.row.expiresAt) >= t,
      ),
    );
  }

  /** A promise chain per object, the in-process stand-in for the advisory lock. */
  async withObjectLock<T>(
    tenantId: string,
    ref: DeclaredObjectRef,
    fn: () => Promise<T>,
    options: DeclaredObjectLockOptions = {},
  ): Promise<T> {
    const waitMs = options.waitMs;
    checkWaitMs(waitMs);
    const key = declaredObjectLockKey(tenantId, ref);
    const prior = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prior.then(() => mine);
    this.locks.set(key, chained);
    const done = (): void => {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    };
    if (waitMs === undefined) {
      await prior;
    } else {
      // A waiter that gives up still holds its place in the chain until its predecessor is done, then
      // passes it on at once: the next waiter must not get ahead of a holder that is still holding.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const acquired = await Promise.race([
        prior.then(() => true),
        new Promise<false>((r) => (timer = setTimeout(() => r(false), waitMs))),
      ]);
      clearTimeout(timer);
      if (!acquired) {
        void prior.then(done);
        throw new DeclaredObjectLockBusy(waitMs);
      }
    }
    try {
      return await fn();
    } finally {
      done();
    }
  }

  sweep(
    tenantId: string,
    now: string,
    released: readonly DeclaredObjectRef[] | null,
    legacyBucket: string | null,
  ): Promise<number> {
    const t = Date.parse(now);
    const releasedIds =
      released === null ? null : new Set(released.map((r) => JSON.stringify([r.bucket, r.key])));
    const objectId = (d: MemoryDelivery): string =>
      JSON.stringify([d.objectBucket ?? legacyBucket ?? "", d.destination]);
    const liveIds = new Set(
      this.deliveries
        .filter(
          (d) =>
            d.tenantId === tenantId &&
            d.channel === "r2" &&
            d.status === "delivered" &&
            d.destination !== null &&
            Date.parse(d.expiresAt) >= t,
        )
        .map(objectId),
    );
    let removed = 0;
    for (let i = this.deliveries.length - 1; i >= 0; i -= 1) {
      const d = this.deliveries[i]!;
      const keptObject =
        d.channel === "r2" &&
        declaredRowMayHoldObject(d) &&
        d.destination !== null &&
        releasedIds !== null &&
        !releasedIds.has(objectId(d)) &&
        !liveIds.has(objectId(d));
      if (d.tenantId === tenantId && Date.parse(d.expiresAt) < t && !keptObject) {
        this.deliveries.splice(i, 1);
        removed += 1;
      }
    }
    for (let i = this.slots.length - 1; i >= 0; i -= 1) {
      const s = this.slots[i]!;
      if (
        s.tenantId === tenantId &&
        Date.parse(s.expiresAt) < t &&
        s.status !== "running" &&
        !this.deliveries.some((d) => d.slotId === s.id)
      ) {
        this.slots.splice(i, 1);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }
}

/**
 * Whether a storage row may have left an object behind (ADR-0663): a delivered one, and a write refused
 * `r2_put_timed_out` — the abort cannot recall a request the store had already received, so the object
 * may have landed after the refusal. The sweep deletes what such a row names once the row expires and
 * no unexpired delivered row names the key, exactly as it does for a delivered row; only a delivered
 * row keeps a key live.
 */
export function declaredRowMayHoldObject(d: {
  readonly status: DeclaredDeliveryStatus;
  readonly reason: string | null;
}): boolean {
  return d.status === "delivered" || (d.status === "refused" && d.reason === "r2_put_timed_out");
}

/** When a slot row may be swept: the retention, and never inside the runner's look-back. */
export function declaredSlotExpiry(now: Date, retentionDays: number): string {
  const days = Math.max(retentionDays, DECLARED_SLOT_MIN_KEEP_DAYS);
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

/** A delivery's expiry: the deployment's retention, `--report-run-retention-days`. */
export function declaredDeliveryExpiry(now: Date, retentionDays: number): string {
  return new Date(now.getTime() + retentionDays * 86_400_000).toISOString();
}
