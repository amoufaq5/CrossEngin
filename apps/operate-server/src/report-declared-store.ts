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
  /** A person's own deliveries of one declared report, newest first. */
  deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
  ): Promise<readonly DeclaredDeliverySummary[]>;
  /**
   * The object keys expired storage deliveries point at, at most `limit`, and only keys no unexpired
   * delivery also points at (a template with no `{slot}` writes one key every slot, so an old row's key
   * may be the newest object's). The runner removes these from storage before the rows go (ADR-0637).
   */
  expiredObjectKeys(tenantId: string, now: string, limit: number): Promise<readonly string[]>;
  /**
   * Removes deliveries past `expires_at`, and slots past theirs that are not running and hold no
   * delivery any more. A delivered storage row is removed only when its key is in `releasedObjectKeys`
   * (its object was removed, or cannot be), so an object whose removal failed keeps the row that names
   * it and is tried again by the next sweep; `null` releases every one (the deployment has no storage).
   */
  sweep(
    tenantId: string,
    now: string,
    releasedObjectKeys: readonly string[] | null,
  ): Promise<number>;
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
        `INSERT INTO ${this.deliveries} (id, tenant_id, slot_id, report_id, slot, channel, delivery_key, recipient_id, destination, status, reason, result_json, rows_total, truncated, columns_shown, columns_withheld, locale, expires_at) VALUES ($18::uuid, $1::uuid, $2::uuid, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::text[], $15::text[], $16, $17::timestamptz) ON CONFLICT (slot_id, delivery_key) DO NOTHING RETURNING id`,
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
  ): Promise<readonly DeclaredDeliverySummary[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<DeliveryRow>(
        `SELECT ${DELIVERY_SUMMARY_COLUMNS} FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND report_id = $2 AND recipient_id = $3 AND channel = 'person' ORDER BY created_at DESC, id DESC LIMIT $4`,
        [tenantId, reportId, recipientId, limit],
      );
      return readRows(
        res.rows,
        rowToDeclaredDeliverySummary,
        (row) => textIdentity(row, "id"),
        this.onUnreadable,
      );
    });
  }

  async expiredObjectKeys(
    tenantId: string,
    now: string,
    limit: number,
  ): Promise<readonly string[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ destination: unknown }>(
        `SELECT DISTINCT d.destination FROM ${this.deliveries} d WHERE d.tenant_id = $1::uuid AND d.channel = 'r2' AND d.status = 'delivered' AND d.destination IS NOT NULL AND d.expires_at < $2::timestamptz AND NOT EXISTS (SELECT 1 FROM ${this.deliveries} k WHERE k.tenant_id = $1::uuid AND k.channel = 'r2' AND k.status = 'delivered' AND k.destination = d.destination AND k.expires_at >= $2::timestamptz) ORDER BY d.destination LIMIT $3`,
        [tenantId, now, limit],
      );
      // A key, not a record: the predicate already excludes NULL, and a value that is not a string
      // names no object, so it is skipped rather than taking the rest of the page with it.
      return res.rows.flatMap((r) =>
        typeof r.destination === "string" && r.destination.length > 0 ? [r.destination] : [],
      );
    });
  }

  async sweep(
    tenantId: string,
    now: string,
    releasedObjectKeys: readonly string[] | null,
  ): Promise<number> {
    const released = releasedObjectKeys === null ? null : [...releasedObjectKeys];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const gone = await tx.query(
        `DELETE FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND expires_at < $2::timestamptz AND NOT (channel = 'r2' AND status = 'delivered' AND destination IS NOT NULL AND $3::text[] IS NOT NULL AND NOT (destination = ANY ($3::text[])))`,
        [tenantId, now, released],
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

/** The store for tests and for a deployment with no database; one process, so a claim is a map entry. */
export class InMemoryDeclaredReportStore implements DeclaredReportStorePort {
  readonly slots: MemorySlot[] = [];
  readonly deliveries: (DeclaredDelivery & {
    tenantId: string;
    deliveryKey: string;
    destination: string | null;
  })[] = [];
  private n = 0;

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
  ): Promise<readonly DeclaredDeliverySummary[]> {
    return Promise.resolve(
      this.deliveries
        .filter(
          (d) =>
            d.tenantId === tenantId &&
            d.reportId === reportId &&
            d.recipientId === recipientId &&
            d.channel === "person",
        )
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, limit),
    );
  }

  expiredObjectKeys(tenantId: string, now: string, limit: number): Promise<readonly string[]> {
    const t = Date.parse(now);
    const stored = this.deliveries.filter(
      (d) =>
        d.tenantId === tenantId &&
        d.channel === "r2" &&
        d.status === "delivered" &&
        d.destination !== null,
    );
    const live = new Set(
      stored.filter((d) => Date.parse(d.expiresAt) >= t).map((d) => d.destination!),
    );
    const keys = new Set(
      stored
        .filter((d) => Date.parse(d.expiresAt) < t && !live.has(d.destination!))
        .map((d) => d.destination!),
    );
    return Promise.resolve([...keys].sort().slice(0, limit));
  }

  sweep(
    tenantId: string,
    now: string,
    releasedObjectKeys: readonly string[] | null,
  ): Promise<number> {
    const t = Date.parse(now);
    const released = releasedObjectKeys === null ? null : new Set(releasedObjectKeys);
    let removed = 0;
    for (let i = this.deliveries.length - 1; i >= 0; i -= 1) {
      const d = this.deliveries[i]!;
      const keptObject =
        d.channel === "r2" &&
        d.status === "delivered" &&
        d.destination !== null &&
        released !== null &&
        !released.has(d.destination);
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

/** When a slot row may be swept: the retention, and never inside the runner's look-back. */
export function declaredSlotExpiry(now: Date, retentionDays: number): string {
  const days = Math.max(retentionDays, DECLARED_SLOT_MIN_KEEP_DAYS);
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

/** A delivery's expiry: the deployment's retention, `--report-run-retention-days`. */
export function declaredDeliveryExpiry(now: Date, retentionDays: number): string {
  return new Date(now.getTime() + retentionDays * 86_400_000).toISOString();
}
