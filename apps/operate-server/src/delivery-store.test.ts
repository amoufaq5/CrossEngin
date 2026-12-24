import type { PgConnection, UnreadableRow, UnreadableRowReporter } from "@crossengin/kernel-pg";
import { NotificationDispatchSchema, type DeliveryAttempt } from "@crossengin/notifications";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_RETRY_LEASE_MS,
  PostgresDeliveryStore,
  SUPERSEDED_ERROR_MESSAGE,
  dispatchFromRow,
  priorityRank,
  type DispatchAdvanceUpdate,
} from "./delivery-store.js";

/**
 * A reporter for the tests that are not about reporting.
 *
 * Named rather than `() => {}` inline: the parameter is required precisely so a caller cannot
 * forget it, and a test that quietly discards a report should say that is what it is doing.
 */
const noUnreadable: UnreadableRowReporter = () => undefined;

const TENANT_A = "00000000-0000-4000-8000-000000000001";
const TENANT_B = "00000000-0000-4000-8000-000000000002";
const SHA = "a".repeat(64);
const RECIPIENT_SHA = "b".repeat(64);

interface Captured {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly inTx: boolean;
}

type Row = Record<string, unknown>;

let rowSeq = 0;

function dispatchRow(overrides: Row = {}): Row {
  rowSeq += 1;
  const n = String(rowSeq).padStart(12, "0");
  return {
    id: `11111111-1111-4111-8111-${n}`,
    dispatch_id: `disp_drain_${n}`,
    tenant_id: TENANT_A,
    template_id: "delivery_receipt",
    template_version: "1.0.0",
    locale: "en-US",
    channel: "email",
    category: "transactional",
    priority: "normal",
    audience: { kind: "tenant_admins", tenantId: TENANT_A },
    variables_sha256: SHA,
    correlation_id: "corr_1",
    idempotency_key: `key-${n}`,
    status: "queued",
    queued_at: "2026-08-01T00:00:00.000Z",
    started_at: null,
    completed_at: null,
    recipient_count: 3,
    delivered_count: 0,
    failed_count: 0,
    suppressed_count: 0,
    cancelled_reason: null,
    requested_by: null,
    requesting_system: "operate-server",
    ...overrides,
  };
}

function attempt(overrides: Partial<DeliveryAttempt> = {}): DeliveryAttempt {
  return {
    id: "dlv_drain_00000001",
    dispatchId: "disp_drain_000000000001",
    tenantId: TENANT_A,
    channel: "email",
    provider: "sendgrid",
    recipientAddressSha256: RECIPIENT_SHA,
    attemptKind: "initial",
    attemptNumber: 1,
    queuedAt: "2026-08-01T00:00:00.000Z",
    sentAt: "2026-08-01T00:00:00.000Z",
    finalizedAt: "2026-08-01T00:00:01.500Z",
    latencyMs: 1500,
    outcome: "delivered",
    providerMessageId: "msg-1",
    httpStatus: 202,
    bytesSent: 4096,
    smsSegments: null,
    errorCode: null,
    errorMessage: null,
    nextRetryAt: null,
    ...overrides,
  };
}

function advanceUpdate(overrides: Partial<DispatchAdvanceUpdate> = {}): DispatchAdvanceUpdate {
  return {
    status: "sending",
    startedAt: "2026-08-01T00:00:05.000Z",
    completedAt: null,
    recipientCount: 3,
    deliveredCount: 0,
    failedCount: 0,
    suppressedCount: 0,
    ...overrides,
  };
}

/** The claim's flip to `rendering` — distinct from the ADR-0476 stamp UPDATE that precedes it. */
function isClaimFlip(captured: Captured): boolean {
  return captured.sql.startsWith("UPDATE") && captured.sql.includes("ANY($2::uuid[])");
}

/** The tenant-context `SELECT set_config(...)` also starts with SELECT. */
function isSelect(captured: Captured): boolean {
  return captured.sql.startsWith("SELECT ") && !captured.sql.includes("set_config");
}

function toMillis(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return new Date(String(value)).getTime();
}

/**
 * A scripted fake PgConnection modelling `meta.notification_dispatches` +
 * `meta.notification_deliveries` under RLS: rows are only visible once the
 * transaction's `set_config` has established `app.current_tenant_id`, mirroring
 * the real policy. It enforces the deliveries table's UNIQUE `delivery_id` so an
 * `ON CONFLICT … DO NOTHING` insert really does report `rowCount = 0`, and the
 * claim SELECT hands back only the columns the statement names.
 */
function fakeDeliveryDb(): {
  conn: PgConnection;
  captured: Captured[];
  dispatches: Row[];
  deliveries: Row[];
} {
  const captured: Captured[] = [];
  const dispatches: Row[] = [];
  const deliveries: Row[] = [];
  let currentTenant: string | null = null;

  const run = async (
    sql: string,
    params: readonly unknown[] | undefined,
    inTx: boolean,
  ): Promise<{ rows: Row[]; rowCount: number }> => {
    const p = params ?? [];
    assertBindArity(sql, p);
    captured.push({ sql, params: p, inTx });

    if (sql.includes("set_config")) {
      currentTenant = String(p[0]);
      return { rows: [], rowCount: 0 };
    }

    const tenantId = String(p[0]);
    const visible = (r: Row): boolean =>
      r["tenant_id"] === currentTenant && r["tenant_id"] === tenantId;

    if (sql.startsWith("UPDATE") && sql.includes("started_at IS NULL FOR UPDATE SKIP LOCKED")) {
      // ADR-0476: a `rendering` row with no claim time gets one now, so its lease starts here
      // rather than reading as already lapsed.
      let n = 0;
      for (const row of dispatches) {
        if (visible(row) && row["status"] === "rendering" && row["started_at"] == null) {
          row["started_at"] = new Date().toISOString();
          n += 1;
        }
      }
      return { rows: [], rowCount: n };
    }

    if (sql.startsWith("UPDATE") && sql.includes("SET started_at = now() WHERE id = $2")) {
      const target = dispatches.find(
        (r) => visible(r) && r["id"] === String(p[1]) && r["status"] === "rendering",
      );
      if (target === undefined) return { rows: [], rowCount: 0 };
      target["started_at"] = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("SELECT") && sql.includes("FOR UPDATE SKIP LOCKED")) {
      const columns = sql
        .slice("SELECT ".length, sql.indexOf(" FROM "))
        .split(",")
        .map((c) => c.trim());
      const limit = Number(p[1]);
      const leaseMs = Number(p[2]);
      const lapsed = (r: Row): boolean =>
        r["status"] === "rendering" &&
        r["started_at"] != null &&
        toMillis(r["started_at"]) < Date.now() - leaseMs;
      const matched = dispatches
        .filter((r) => visible(r) && (r["status"] === "queued" || lapsed(r)))
        .sort((a, b) => {
          const pr = priorityRank(String(a["priority"])) - priorityRank(String(b["priority"]));
          if (pr !== 0) return pr;
          const at = toMillis(a["queued_at"]);
          const bt = toMillis(b["queued_at"]);
          if (at !== bt) return at - bt;
          return String(a["dispatch_id"]).localeCompare(String(b["dispatch_id"]));
        })
        .slice(0, limit)
        .map((r) => {
          const projected: Row = {};
          for (const column of columns) projected[column] = r[column];
          return projected;
        });
      return { rows: matched, rowCount: matched.length };
    }

    const isLatest = (d: Row): boolean =>
      !deliveries.some(
        (w) =>
          w["tenant_id"] === d["tenant_id"] &&
          w["dispatch_id"] === d["dispatch_id"] &&
          w["recipient_address_sha256"] === d["recipient_address_sha256"] &&
          Number(w["attempt_number"]) > Number(d["attempt_number"]),
      );

    if (sql.startsWith("WITH due AS")) {
      const retryable = new Set(["deferred", "bounced_soft", "failed", "rate_limited"]);
      const cutoff = toMillis(p[1]);
      const limit = Number(p[2]);
      const leased = deliveries
        .filter((d) => visible(d))
        .filter((d) => d["next_retry_at"] != null && toMillis(d["next_retry_at"]) <= cutoff)
        .filter((d) => retryable.has(String(d["outcome"])))
        .filter((d) => isLatest(d))
        .map((d) => ({
          delivery: d,
          parent: dispatches.find(
            (r) => r["id"] === d["dispatch_id"] && r["tenant_id"] === d["tenant_id"],
          ),
        }))
        .filter((pair) => pair.parent !== undefined && pair.parent["status"] === "sending")
        .sort(
          (a, b) => toMillis(a.delivery["next_retry_at"]) - toMillis(b.delivery["next_retry_at"]),
        )
        .slice(0, limit);
      for (const pair of leased) pair.delivery["next_retry_at"] = p[3];
      const rows = leased
        .sort((a, b) =>
          String(a.delivery["delivery_id"]).localeCompare(String(b.delivery["delivery_id"])),
        )
        .map((pair) => ({
          ...(pair.parent as Row),
          recipient_address_sha256: pair.delivery["recipient_address_sha256"],
          attempt_number: pair.delivery["attempt_number"],
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith("SELECT DISTINCT recipient_address_sha256")) {
      const rows = deliveries
        .filter((d) => visible(d) && d["dispatch_id"] === String(p[1]))
        .map((d) => d["recipient_address_sha256"])
        .filter((v, i, all) => all.indexOf(v) === i)
        .map((v) => ({ recipient_address_sha256: v }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith("SELECT d.id FROM")) {
      const rows = dispatches
        .filter((r) => visible(r) && r["status"] === "sending")
        .filter(
          (r) =>
            !deliveries.some(
              (d) => d["dispatch_id"] === r["id"] && d["next_retry_at"] != null && isLatest(d),
            ),
        )
        .slice(0, Number(p[1]))
        .map((r) => ({ id: r["id"] }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith("UPDATE") && sql.includes("SET status = 'sending'")) {
      const target = dispatches.find(
        (r) =>
          visible(r) &&
          r["id"] === String(p[1]) &&
          (r["status"] === "rendering" || r["status"] === "rendered"),
      );
      if (target === undefined) return { rows: [], rowCount: 0 };
      target["status"] = "sending";
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("ROW_NUMBER() OVER (PARTITION BY recipient_address_sha256")) {
      const latest = new Map<string, Row>();
      for (const d of deliveries) {
        if (!visible(d) || d["dispatch_id"] !== String(p[1])) continue;
        const key = String(d["recipient_address_sha256"]);
        const prev = latest.get(key);
        if (prev === undefined || Number(d["attempt_number"]) > Number(prev["attempt_number"])) {
          latest.set(key, d);
        }
      }
      let delivered = 0;
      let suppressed = 0;
      let failed = 0;
      let pending = 0;
      for (const d of latest.values()) {
        if (d["next_retry_at"] != null) pending += 1;
        if (d["outcome"] === "delivered") delivered += 1;
        else if (d["outcome"] === "suppressed") suppressed += 1;
        else if (d["next_retry_at"] == null) failed += 1;
      }
      return {
        rows: [
          {
            recipient_count: latest.size,
            delivered_count: delivered,
            suppressed_count: suppressed,
            failed_count: failed,
            pending_count: pending,
          },
        ],
        rowCount: 1,
      };
    }

    if (sql.startsWith("SELECT status, recipient_count")) {
      const rows = dispatches
        .filter((r) => visible(r) && r["id"] === String(p[1]))
        .map((r) => ({
          status: r["status"],
          recipient_count: r["recipient_count"],
          delivered_count: r["delivered_count"],
          failed_count: r["failed_count"],
          suppressed_count: r["suppressed_count"],
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith("SELECT COUNT(*) AS pending_count")) {
      const n = deliveries.filter(
        (d) => visible(d) && d["dispatch_id"] === String(p[1]) && d["next_retry_at"] != null,
      ).length;
      return { rows: [{ pending_count: n }], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE") && sql.includes(".notification_deliveries")) {
      const target = deliveries.find(
        (d) =>
          visible(d) &&
          d["dispatch_id"] === String(p[1]) &&
          d["recipient_address_sha256"] === String(p[2]) &&
          d["outcome"] === "deferred" &&
          d["next_retry_at"] != null,
      );
      if (target === undefined) return { rows: [], rowCount: 0 };
      target["outcome"] = "suppressed";
      target["next_retry_at"] = null;
      target["finalized_at"] = p[3];
      target["error_message"] = p[4];
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE") && sql.includes("GREATEST(recipient_count")) {
      const terminal = new Set(["completed", "failed", "cancelled"]);
      const target = dispatches.find(
        (r) => visible(r) && r["id"] === String(p[1]) && !terminal.has(String(r["status"])),
      );
      if (target === undefined) return { rows: [], rowCount: 0 };
      target["status"] = p[2];
      target["completed_at"] = p[3];
      target["delivered_count"] = p[4];
      target["failed_count"] = p[5];
      target["suppressed_count"] = p[6];
      target["recipient_count"] = Math.max(
        Number(target["recipient_count"]),
        Number(p[4]) + Number(p[5]) + Number(p[6]),
      );
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE") && sql.includes("ANY($2::uuid[])")) {
      const ids = p[1] as readonly string[];
      let n = 0;
      for (const row of dispatches) {
        if (visible(row) && ids.includes(String(row["id"]))) {
          row["status"] = "rendering";
          row["started_at"] = new Date().toISOString();
          n += 1;
        }
      }
      return { rows: [], rowCount: n };
    }

    if (sql.startsWith("UPDATE")) {
      const terminal = new Set(["completed", "failed", "cancelled"]);
      const target = dispatches.find(
        (r) => visible(r) && r["id"] === String(p[1]) && !terminal.has(String(r["status"])),
      );
      if (target === undefined) return { rows: [], rowCount: 0 };
      target["status"] = p[2];
      target["started_at"] = p[3];
      target["completed_at"] = p[4];
      target["recipient_count"] = p[5];
      target["delivered_count"] = p[6];
      target["failed_count"] = p[7];
      target["suppressed_count"] = p[8];
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("INSERT INTO")) {
      const parentExists = dispatches.some((r) => visible(r) && r["id"] === String(p[1]));
      if (!parentExists) return { rows: [], rowCount: 0 };
      if (deliveries.some((r) => r["delivery_id"] === String(p[2]))) {
        if (!sql.includes("ON CONFLICT (delivery_id) DO NOTHING")) {
          throw new Error("duplicate key value violates unique constraint");
        }
        return { rows: [], rowCount: 0 };
      }
      deliveries.push({
        id: `22222222-2222-4222-8222-${String(deliveries.length + 1).padStart(12, "0")}`,
        tenant_id: p[0],
        dispatch_id: p[1],
        delivery_id: p[2],
        channel: p[3],
        provider: p[4],
        recipient_address_sha256: p[5],
        attempt_kind: p[6],
        attempt_number: p[7],
        queued_at: p[8],
        sent_at: p[9],
        finalized_at: p[10],
        latency_ms: p[11],
        outcome: p[12],
        provider_message_id: p[13],
        http_status: p[14],
        bytes_sent: p[15],
        sms_segments: p[16],
        error_code: p[17],
        error_message: p[18],
        next_retry_at: p[19],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("GROUP BY status")) {
      const counts = new Map<string, number>();
      for (const row of dispatches.filter((r) => visible(r))) {
        const status = String(row["status"]);
        counts.set(status, (counts.get(status) ?? 0) + 1);
      }
      const rows = [...counts.entries()].map(([status, status_count]) => ({
        status,
        status_count,
      }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes(" JOIN ")) {
      const retryable = new Set(["deferred", "bounced_soft", "failed", "rate_limited"]);
      const cutoff = toMillis(p[1]);
      const limit = Number(p[2]);
      const rows = deliveries
        .filter((d) => d["tenant_id"] === currentTenant && d["tenant_id"] === tenantId)
        .filter((d) => d["next_retry_at"] != null && toMillis(d["next_retry_at"]) <= cutoff)
        .filter((d) => retryable.has(String(d["outcome"])))
        .map((d) => {
          const parent = dispatches.find(
            (r) => r["id"] === d["dispatch_id"] && r["tenant_id"] === d["tenant_id"],
          );
          return { delivery: d, parent };
        })
        .filter((pair) => pair.parent !== undefined && pair.parent["status"] === "sending")
        .sort(
          (a, b) => toMillis(a.delivery["next_retry_at"]) - toMillis(b.delivery["next_retry_at"]),
        )
        .slice(0, limit)
        .map((pair) => ({
          ...(pair.parent as Row),
          recipient_address_sha256: pair.delivery["recipient_address_sha256"],
          attempt_number: pair.delivery["attempt_number"],
        }));
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const tx: PgConnection = {
    query: ((sql: string, params?: readonly unknown[]) =>
      run(sql, params, true)) as PgConnection["query"],
    transaction: (async () => {
      throw new Error("nested transaction not supported by fake");
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  const conn: PgConnection = {
    query: ((sql: string, params?: readonly unknown[]) =>
      run(sql, params, false)) as PgConnection["query"],
    transaction: (async <T>(fn: (t: PgConnection) => Promise<T>) => {
      try {
        return await fn(tx);
      } finally {
        currentTenant = null;
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, captured, dispatches, deliveries };
}

describe("delivery-store — claimQueued", () => {
  it("returns queued dispatches as parsed business records with their row id", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow({ id: "aaaa1111-1111-4111-8111-000000000001" }));
    const store = new PostgresDeliveryStore(conn);
    const claimed = await store.claimQueued(TENANT_A, noUnreadable);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.rowId).toBe("aaaa1111-1111-4111-8111-000000000001");
    expect(claimed[0]?.dispatch.templateId).toBe("delivery_receipt");
    expect(() => NotificationDispatchSchema.parse(claimed[0]?.dispatch)).not.toThrow();
  });

  it("takes the batch with FOR UPDATE SKIP LOCKED so concurrent workers cannot double-send", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow());
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);
    const select = captured.find((c) => isSelect(c));
    expect(select?.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(select?.sql).toContain("WHERE tenant_id = $1 AND (status = 'queued'");
    expect(select?.inTx).toBe(true);
  });

  it("orders by priority rank then queued_at ascending", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(
      dispatchRow({ priority: "normal", queued_at: "2026-08-01T00:00:00.000Z" }),
      dispatchRow({ priority: "critical", queued_at: "2026-08-02T00:00:00.000Z" }),
      dispatchRow({ priority: "high", queued_at: "2026-08-03T00:00:00.000Z" }),
    );
    const store = new PostgresDeliveryStore(conn);
    const claimed = await store.claimQueued(TENANT_A, noUnreadable);
    expect(claimed.map((c) => c.dispatch.priority)).toEqual(["critical", "high", "normal"]);
    const select = captured.find((c) => isSelect(c));
    expect(select?.sql).toContain("ORDER BY CASE priority WHEN 'critical' THEN 0");
    expect(select?.sql).toContain(", queued_at ASC, dispatch_id ASC");
  });

  it("selects only rows whose status is queued", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    dispatches.push(
      dispatchRow({ status: "queued" }),
      dispatchRow({ status: "sending" }),
      dispatchRow({ status: "completed", completed_at: "2026-08-01T00:01:00.000Z" }),
    );
    const store = new PostgresDeliveryStore(conn);
    const claimed = await store.claimQueued(TENANT_A, noUnreadable);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.dispatch.status).toBe("queued");
  });

  it("flips the claimed rows to rendering in the same transaction, returning the pre-claim record", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow(), dispatchRow());
    const store = new PostgresDeliveryStore(conn);
    const claimed = await store.claimQueued(TENANT_A, noUnreadable);
    expect(claimed.map((c) => c.dispatch.status)).toEqual(["queued", "queued"]);
    expect(dispatches.map((r) => r["status"])).toEqual(["rendering", "rendering"]);
    const update = captured.find((c) => isClaimFlip(c));
    expect(update?.sql).toContain("SET status = 'rendering'");
    expect(update?.inTx).toBe(true);
    const second = await store.claimQueued(TENANT_A, noUnreadable);
    expect(second).toEqual([]);
  });

  it("binds the claimed ids as an array parameter rather than interpolating them", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow({ id: "aaaa1111-1111-4111-8111-000000000009" }));
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);
    const update = captured.find((c) => isClaimFlip(c));
    expect(update?.sql).toContain("WHERE tenant_id = $1 AND id = ANY($2::uuid[])");
    expect(update?.params).toEqual([TENANT_A, ["aaaa1111-1111-4111-8111-000000000009"]]);
    expect(update?.sql).not.toContain("aaaa1111");
  });

  it("binds and clamps the batch limit, defaulting to 25", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow());
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);
    await store.claimQueued(TENANT_A, noUnreadable, 5000);
    await store.claimQueued(TENANT_A, noUnreadable, 0);
    await store.claimQueued(TENANT_A, noUnreadable, 2.9);
    const selects = captured.filter((c) => isSelect(c));
    expect(selects.map((s) => s.params[1])).toEqual([25, 200, 1, 2]);
  });

  it("issues no claiming UPDATE when nothing is queued", async () => {
    const { conn, captured } = fakeDeliveryDb();
    const store = new PostgresDeliveryStore(conn);
    expect(await store.claimQueued(TENANT_A, noUnreadable)).toEqual([]);
    expect(captured.some((c) => isClaimFlip(c))).toBe(false);
  });

  it("never claims another tenant's queued dispatches", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow(), dispatchRow({ tenant_id: TENANT_B }));
    const store = new PostgresDeliveryStore(conn);
    const a = await store.claimQueued(TENANT_A, noUnreadable);
    expect(a).toHaveLength(1);
    expect(a[0]?.dispatch.tenantId).toBe(TENANT_A);
    const b = await store.claimQueued(TENANT_B, noUnreadable);
    expect(b.map((c) => c.dispatch.tenantId)).toEqual([TENANT_B]);
  });

  it("runs both statements inside one withTenantContext transaction", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow());
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);
    const setConfig = captured.find((c) => c.sql.includes("set_config"));
    expect(setConfig?.sql).toContain("app.current_tenant_id");
    expect(setConfig?.params).toEqual([TENANT_A]);
    expect(captured.filter((c) => c.sql.includes("set_config"))).toHaveLength(1);
    for (const c of captured) {
      expect(c.inTx).toBe(true);
      expect(c.params[0]).toBe(TENANT_A);
    }
  });

  it("reports a dispatch row the contract refuses and still claims the rest", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    dispatches.push(
      dispatchRow({ id: "aaaa1111-1111-4111-8111-00000000000a", dispatch_id: "disp_claim_ok_1" }),
      dispatchRow({
        id: "aaaa1111-1111-4111-8111-00000000000b",
        dispatch_id: "disp_claim_refused",
        channel: "carrier_pigeon",
      }),
      dispatchRow({ id: "aaaa1111-1111-4111-8111-00000000000c", dispatch_id: "disp_claim_ok_2" }),
    );
    const seen: UnreadableRow[] = [];
    const store = new PostgresDeliveryStore(conn);
    const claimed = await store.claimQueued(TENANT_A, (row) => seen.push(row));

    // The other two recipients keep their tick: before ADR-0373 one refused row ended the whole
    // claimed batch, so the drain made no progress on dispatches it had just locked.
    expect(claimed.map((c) => c.rowId)).toEqual([
      "aaaa1111-1111-4111-8111-00000000000a",
      "aaaa1111-1111-4111-8111-00000000000c",
    ]);
    expect(seen).toHaveLength(1);
    // The business key and never the surrogate `id`: a `disp_…` is what an operator can look up.
    expect(seen[0]?.identity).toBe("disp_claim_refused");
    expect(seen[0]?.detail).toBe("channel: invalid_enum_value");
    // The stored value never travels in the detail — only the field path and the issue code.
    expect(seen[0]?.detail).not.toContain("carrier_pigeon");
  });

  it("claims only the rows it could read, so a refused one is left for the next tick", async () => {
    // The ordering that makes the fix safe rather than merely non-fatal: the mapping runs *before*
    // the claiming UPDATE, so a refused row is never moved to `sending`. Mapped afterwards it
    // would be locked into a state with nobody to deliver it and no retry selecting it — worse
    // than the throw-and-rollback this replaced.
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(
      dispatchRow({ id: "aaaa1111-1111-4111-8111-00000000000d" }),
      dispatchRow({ id: "aaaa1111-1111-4111-8111-00000000000e", channel: "carrier_pigeon" }),
    );
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);

    const update = captured.find((c) => isClaimFlip(c));
    expect(update).toBeDefined();
    expect(JSON.stringify(update?.params)).toContain("aaaa1111-1111-4111-8111-00000000000d");
    expect(JSON.stringify(update?.params)).not.toContain("aaaa1111-1111-4111-8111-00000000000e");
    // And the refused row is still `queued`, so the next tick sees it again.
    expect(
      dispatches.find((r) => r["id"] === "aaaa1111-1111-4111-8111-00000000000e")?.["status"],
    ).toBe("queued");
  });
});

describe("delivery-store — recordAttempt", () => {
  it("inserts the attempt against every delivery column and reports a write", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const row = dispatchRow();
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    expect(await store.recordAttempt(TENANT_A, String(row["id"]), attempt())).toBe(true);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.["delivery_id"]).toBe("dlv_drain_00000001");
    expect(deliveries[0]?.["provider"]).toBe("sendgrid");
    expect(deliveries[0]?.["latency_ms"]).toBe(1500);
  });

  it("is idempotent — a repeated delivery_id conflicts and returns false", async () => {
    const { conn, dispatches, deliveries, captured } = fakeDeliveryDb();
    const row = dispatchRow();
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    expect(await store.recordAttempt(TENANT_A, String(row["id"]), attempt())).toBe(true);
    expect(await store.recordAttempt(TENANT_A, String(row["id"]), attempt())).toBe(false);
    expect(deliveries).toHaveLength(1);
    expect(
      captured
        .filter((c) => c.sql.startsWith("INSERT INTO"))
        .every((c) => c.sql.includes("ON CONFLICT (delivery_id) DO NOTHING")),
    ).toBe(true);
  });

  it("binds the dispatch UUID surrogate key, never the disp_ business key", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const row = dispatchRow({ id: "aaaa1111-1111-4111-8111-00000000000f" });
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    await store.recordAttempt(TENANT_A, String(row["id"]), attempt());
    const insert = captured.find((c) => c.sql.startsWith("INSERT INTO"));
    expect(insert?.params[1]).toBe("aaaa1111-1111-4111-8111-00000000000f");
    expect(insert?.params).not.toContain("disp_drain_000000000001");
    expect(deliveries[0]?.["dispatch_id"]).toBe("aaaa1111-1111-4111-8111-00000000000f");
  });

  it("binds all twenty attempt values in column order, nulls included", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    const row = dispatchRow();
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    await store.recordAttempt(
      TENANT_A,
      String(row["id"]),
      attempt({
        outcome: "deferred",
        attemptKind: "retry",
        attemptNumber: 2,
        nextRetryAt: "2026-08-01T00:05:00.000Z",
        providerMessageId: null,
        httpStatus: null,
        bytesSent: null,
        errorCode: "greylisted",
        errorMessage: "try later",
      }),
    );
    const insert = captured.find((c) => c.sql.startsWith("INSERT INTO"));
    expect(insert?.params).toEqual([
      TENANT_A,
      row["id"],
      "dlv_drain_00000001",
      "email",
      "sendgrid",
      RECIPIENT_SHA,
      "retry",
      2,
      "2026-08-01T00:00:00.000Z",
      "2026-08-01T00:00:00.000Z",
      "2026-08-01T00:00:01.500Z",
      1500,
      "deferred",
      null,
      null,
      null,
      null,
      "greylisted",
      "try later",
      "2026-08-01T00:05:00.000Z",
    ]);
    expect(insert?.sql).toContain(
      "INSERT INTO meta.notification_deliveries (tenant_id, dispatch_id, delivery_id, channel," +
        " provider, recipient_address_sha256, attempt_kind, attempt_number, queued_at, sent_at," +
        " finalized_at, latency_ms, outcome, provider_message_id, http_status, bytes_sent," +
        " sms_segments, error_code, error_message, next_retry_at)",
    );
    expect(insert?.sql).toContain(
      "SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20",
    );
  });

  it("writes nothing when the parent dispatch belongs to another tenant", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const row = dispatchRow({ tenant_id: TENANT_B });
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    expect(await store.recordAttempt(TENANT_A, String(row["id"]), attempt())).toBe(false);
    expect(deliveries).toEqual([]);
    const insert = captured.find((c) => c.sql.startsWith("INSERT INTO"));
    expect(insert?.sql).toContain(
      "WHERE EXISTS (SELECT 1 FROM meta.notification_dispatches WHERE id = $2 AND tenant_id = $1)",
    );
  });
});

describe("delivery-store — advance", () => {
  it("updates a non-terminal dispatch and reports the write", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const row = dispatchRow({ status: "rendered" });
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    expect(await store.advance(TENANT_A, String(row["id"]), advanceUpdate())).toBe(true);
    expect(row["status"]).toBe("sending");
    expect(row["started_at"]).toBe("2026-08-01T00:00:05.000Z");
  });

  it("writes the final counts on completion", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const row = dispatchRow({ status: "sending" });
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    await store.advance(
      TENANT_A,
      String(row["id"]),
      advanceUpdate({
        status: "completed",
        completedAt: "2026-08-01T00:00:09.000Z",
        deliveredCount: 2,
        failedCount: 1,
      }),
    );
    expect(row["status"]).toBe("completed");
    expect(row["delivered_count"]).toBe(2);
    expect(row["failed_count"]).toBe(1);
  });

  it("cannot resurrect a terminal dispatch — the guard returns false and the row is unchanged", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const done = dispatchRow({
      status: "completed",
      completed_at: "2026-08-01T00:00:09.000Z",
      delivered_count: 3,
    });
    dispatches.push(done);
    const store = new PostgresDeliveryStore(conn);
    expect(await store.advance(TENANT_A, String(done["id"]), advanceUpdate())).toBe(false);
    expect(done["status"]).toBe("completed");
    expect(done["delivered_count"]).toBe(3);
  });

  it("guards on the terminal status list, keys off id + tenant_id, and binds every value", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    const row = dispatchRow({ status: "sending" });
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    await store.advance(
      TENANT_A,
      String(row["id"]),
      advanceUpdate({ status: "failed", completedAt: "2026-08-01T00:00:09.000Z", failedCount: 3 }),
    );
    const update = captured.find((c) => c.sql.startsWith("UPDATE"));
    expect(update?.params).toEqual([
      TENANT_A,
      row["id"],
      "failed",
      "2026-08-01T00:00:05.000Z",
      "2026-08-01T00:00:09.000Z",
      3,
      0,
      3,
      0,
    ]);
    expect(update?.sql).toContain("SET status = $3, started_at = $4, completed_at = $5");
    expect(update?.sql).toContain(
      "WHERE id = $2 AND tenant_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')",
    );
  });

  it("returns false for an unknown row id or another tenant's dispatch", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const other = dispatchRow({ tenant_id: TENANT_B });
    dispatches.push(other);
    const store = new PostgresDeliveryStore(conn);
    expect(
      await store.advance(TENANT_A, "aaaa1111-1111-4111-8111-0000000000ff", advanceUpdate()),
    ).toBe(false);
    expect(await store.advance(TENANT_A, String(other["id"]), advanceUpdate())).toBe(false);
    expect(other["status"]).toBe("queued");
  });
});

describe("delivery-store — dueRetries", () => {
  const seedRetry = (
    dispatches: Row[],
    deliveries: Row[],
    delivery: Row = {},
    dispatchOverrides: Row = {},
  ): Row => {
    const parent = dispatchRow({ status: "sending", ...dispatchOverrides });
    dispatches.push(parent);
    deliveries.push({
      id: `22222222-2222-4222-8222-${String(deliveries.length + 1).padStart(12, "0")}`,
      delivery_id: `dlv_drain_${String(deliveries.length + 1).padStart(8, "0")}`,
      dispatch_id: parent["id"],
      tenant_id: parent["tenant_id"],
      channel: "email",
      provider: "sendgrid",
      recipient_address_sha256: RECIPIENT_SHA,
      attempt_kind: "retry",
      attempt_number: 2,
      queued_at: "2026-08-01T00:00:00.000Z",
      outcome: "deferred",
      next_retry_at: "2026-08-01T00:05:00.000Z",
      ...delivery,
    });
    return parent;
  };

  it("returns the parent row id, business record, recipient digest and attempt number", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = seedRetry(dispatches, deliveries);
    const store = new PostgresDeliveryStore(conn);
    const due = await store.dueRetries(
      TENANT_A,
      new Date("2026-08-01T00:10:00.000Z"),
      noUnreadable,
    );
    expect(due).toHaveLength(1);
    expect(due[0]?.rowId).toBe(parent["id"]);
    expect(due[0]?.recipientAddressSha256).toBe(RECIPIENT_SHA);
    expect(due[0]?.attemptNumber).toBe(2);
    expect(() => NotificationDispatchSchema.parse(due[0]?.dispatch)).not.toThrow();
  });

  it("excludes attempts whose next_retry_at is still in the future", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    seedRetry(dispatches, deliveries, { next_retry_at: "2026-08-01T01:00:00.000Z" });
    const store = new PostgresDeliveryStore(conn);
    expect(
      await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toEqual([]);
  });

  it("excludes non-retryable outcomes", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    seedRetry(dispatches, deliveries, { outcome: "bounced_hard" });
    seedRetry(dispatches, deliveries, { outcome: "rate_limited" });
    const store = new PostgresDeliveryStore(conn);
    const due = await store.dueRetries(
      TENANT_A,
      new Date("2026-08-01T00:10:00.000Z"),
      noUnreadable,
    );
    expect(due).toHaveLength(1);
  });

  it("excludes attempts whose parent dispatch is no longer sending", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    seedRetry(dispatches, deliveries, {}, { status: "cancelled", cancelled_reason: "opt out" });
    const store = new PostgresDeliveryStore(conn);
    expect(
      await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toEqual([]);
  });

  it("binds now as a Date parameter and never formats it into the SQL", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    seedRetry(dispatches, deliveries);
    const store = new PostgresDeliveryStore(conn);
    const now = new Date("2026-08-01T00:10:00.000Z");
    await store.dueRetries(TENANT_A, now, noUnreadable, 7);
    // The retries are leased in the statement that selects them, so no plain SELECT is issued.
    expect(captured.find((c) => isSelect(c))).toBeUndefined();
    const lease = captured.find((c) => c.sql.startsWith("WITH due AS"));
    expect(lease?.sql).toContain("v.next_retry_at IS NOT NULL AND v.next_retry_at <= $2");
    expect(lease?.params).toEqual([
      TENANT_A,
      now,
      7,
      new Date(now.getTime() + DEFAULT_RETRY_LEASE_MS),
    ]);
    const select = lease;
    expect(select?.sql).not.toContain("2026-08-01");
    expect(select?.sql).toContain(
      "v.outcome IN ('deferred', 'bounced_soft', 'failed', 'rate_limited')",
    );
    expect(select?.sql).toContain("AND d.status = 'sending'");
    expect(select?.sql).toContain(
      "JOIN meta.notification_dispatches d ON d.id = v.dispatch_id AND d.tenant_id = v.tenant_id",
    );
    // The fake above answers latest-only whatever the statement says, so the statement has to be
    // asserted to ask it: without the clause every superseded attempt is due again on every tick.
    expect(select?.sql).toMatch(
      /AND NOT EXISTS \(SELECT 1 FROM \S+ w WHERE w\.tenant_id = v\.tenant_id AND w\.dispatch_id = v\.dispatch_id AND w\.recipient_address_sha256 = v\.recipient_address_sha256 AND w\.attempt_number > v\.attempt_number\)/,
    );
  });

  it("never returns another tenant's due retries", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    seedRetry(dispatches, deliveries, { tenant_id: TENANT_B }, { tenant_id: TENANT_B });
    const store = new PostgresDeliveryStore(conn);
    expect(
      await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toEqual([]);
    expect(
      await store.dueRetries(TENANT_B, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toHaveLength(1);
  });

  it("reports a refused retry row and still returns the rest of the batch", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    // The 4th argument overrides the *dispatch*, which is what the mapper parses; `dispatch_id`
    // is the business key `dueRetries` identifies a refused row by (never the surrogate `id`).
    seedRetry(dispatches, deliveries, {}, { dispatch_id: "disp_retry_readable" });
    seedRetry(
      dispatches,
      deliveries,
      {},
      { dispatch_id: "disp_retry_refused", channel: "carrier_pigeon" },
    );
    const seen: UnreadableRow[] = [];
    const store = new PostgresDeliveryStore(conn);
    const due = await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), (row) =>
      seen.push(row),
    );

    // Before ADR-0373 one refused row stopped every other due retry in the batch.
    expect(due).toHaveLength(1);
    expect(due[0]?.dispatch.id).toBe("disp_retry_readable");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.identity).toBe("disp_retry_refused");
    expect(seen[0]?.detail).toBe("channel: invalid_enum_value");
  });
});

describe("delivery-store — countByStatus", () => {
  it("groups the tenant's dispatches by status", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(
      dispatchRow(),
      dispatchRow(),
      dispatchRow({ status: "sending" }),
      dispatchRow({ status: "completed", completed_at: "2026-08-01T00:01:00.000Z" }),
    );
    const store = new PostgresDeliveryStore(conn);
    expect(await store.countByStatus(TENANT_A)).toEqual({ queued: 2, sending: 1, completed: 1 });
    const select = captured.find((c) => isSelect(c));
    expect(select?.sql).toBe(
      "SELECT status, COUNT(*) AS status_count FROM meta.notification_dispatches" +
        " WHERE tenant_id = $1 GROUP BY status",
    );
    expect(select?.params).toEqual([TENANT_A]);
  });

  it("returns an empty map for a tenant with no dispatches and never counts another tenant's", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow({ tenant_id: TENANT_B }));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.countByStatus(TENANT_A)).toEqual({});
    expect(await store.countByStatus(TENANT_B)).toEqual({ queued: 1 });
  });
});

describe("delivery-store — row mapping", () => {
  it("maps a realistic row to a schema-valid NotificationDispatch", () => {
    const record = dispatchFromRow(
      dispatchRow({
        status: "completed",
        started_at: new Date("2026-08-01T00:00:05.000Z"),
        completed_at: new Date("2026-08-01T00:00:09.000Z"),
        queued_at: new Date("2026-08-01T00:00:00.000Z"),
        delivered_count: 3,
        requested_by: "00000000-0000-4000-8000-0000000000aa",
      }),
    );
    expect(() => NotificationDispatchSchema.parse(record)).not.toThrow();
    expect(record.queuedAt).toBe("2026-08-01T00:00:00.000Z");
    expect(record.startedAt).toBe("2026-08-01T00:00:05.000Z");
    expect(record.completedAt).toBe("2026-08-01T00:00:09.000Z");
    expect(record.requestedBy).toBe("00000000-0000-4000-8000-0000000000aa");
  });

  it("accepts the audience as a JSONB object or as a JSON string, and keeps nulls null", () => {
    const asObject = dispatchFromRow(dispatchRow({ audience: { kind: "role", role: "admin" } }));
    const asString = dispatchFromRow(
      dispatchRow({ audience: '{"kind":"role","role":"admin"}', correlation_id: null }),
    );
    expect(asObject.audienceJson).toEqual({ kind: "role", role: "admin" });
    expect(asString.audienceJson).toEqual({ kind: "role", role: "admin" });
    expect(asString.correlationId).toBeNull();
    expect(asString.startedAt).toBeNull();
    expect(asString.requestedBy).toBeNull();
  });
});

const AT = new Date("2026-08-01T00:30:00.000Z");

let deliverySeq = 0;

function deliveryRow(parent: Row, overrides: Row = {}): Row {
  deliverySeq += 1;
  const n = String(deliverySeq).padStart(8, "0");
  return {
    id: `33333333-3333-4333-8333-${n.padStart(12, "0")}`,
    delivery_id: `dlv_digest_${n}`,
    dispatch_id: parent["id"],
    tenant_id: parent["tenant_id"],
    channel: "email",
    provider: "sendgrid",
    recipient_address_sha256: RECIPIENT_SHA,
    attempt_kind: "initial",
    attempt_number: 1,
    queued_at: "2026-08-01T00:00:00.000Z",
    finalized_at: null,
    outcome: "deferred",
    error_message: null,
    next_retry_at: "2026-08-01T00:05:00.000Z",
    ...overrides,
  };
}

describe("delivery-store — supersedeDeferred", () => {
  it("terminates the pooled attempt as suppressed and reports the write", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT)).toBe(
      true,
    );
    expect(deliveries[0]?.["outcome"]).toBe("suppressed");
    expect(deliveries[0]?.["finalized_at"]).toBe(AT);
    expect(deliveries[0]?.["error_message"]).toBe(SUPERSEDED_ERROR_MESSAGE);
    expect(SUPERSEDED_ERROR_MESSAGE).toBe("rolled_into_digest");
  });

  it("clears next_retry_at, which is what actually stops the individual notice re-sending", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent, { attempt_kind: "retry", attempt_number: 2 }));
    const store = new PostgresDeliveryStore(conn);
    expect(
      await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toHaveLength(1);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    expect(deliveries[0]?.["next_retry_at"]).toBeNull();
    expect(
      await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toEqual([]);
  });

  it("is a single conditional UPDATE guarded on deferred + a live next_retry_at", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    const updates = captured.filter((c) => c.sql.startsWith("UPDATE"));
    expect(updates).toHaveLength(1);
    expect(updates[0]?.sql).toContain(
      "UPDATE meta.notification_deliveries SET outcome = 'suppressed'," +
        " next_retry_at = NULL, finalized_at = $4, error_message = $5",
    );
    expect(updates[0]?.sql).toContain(
      "WHERE tenant_id = $1 AND dispatch_id = $2 AND recipient_address_sha256 = $3" +
        " AND outcome = 'deferred' AND next_retry_at IS NOT NULL",
    );
    expect(updates[0]?.params).toEqual([
      TENANT_A,
      parent["id"],
      RECIPIENT_SHA,
      AT,
      "rolled_into_digest",
    ]);
  });

  it("suppresses rather than drops — a policy withholding is not a failure", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    const update = captured.find((c) => c.sql.startsWith("UPDATE"));
    expect(update?.sql).not.toContain("'dropped'");
    expect(update?.sql).not.toContain("'failed'");
  });

  it("returns false when the attempt already reached a terminal outcome", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent, { outcome: "delivered", next_retry_at: null }));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT)).toBe(
      false,
    );
    expect(deliveries[0]?.["outcome"]).toBe("delivered");
  });

  it("returns false when the retry was already neutralized", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent, { next_retry_at: null }));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT)).toBe(
      false,
    );
  });

  it("touches only the named recipient's attempt", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    const other = "c".repeat(64);
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent), deliveryRow(parent, { recipient_address_sha256: other }));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.supersedeDeferred(TENANT_A, String(parent["id"]), other, AT)).toBe(true);
    expect(deliveries[0]?.["outcome"]).toBe("deferred");
    expect(deliveries[1]?.["outcome"]).toBe("suppressed");
  });

  it("never supersedes another tenant's pooled attempt", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", tenant_id: TENANT_B });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT)).toBe(
      false,
    );
    expect(deliveries[0]?.["outcome"]).toBe("deferred");
    expect(await store.supersedeDeferred(TENANT_B, String(parent["id"]), RECIPIENT_SHA, AT)).toBe(
      true,
    );
  });
});

describe("delivery-store — reconcile", () => {
  it("leaves the dispatch alone while any attempt is still pending", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 2 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "delivered", next_retry_at: null }),
      deliveryRow(parent, { recipient_address_sha256: "c".repeat(64) }),
    );
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.changed).toBe(false);
    expect(result.pending).toBe(1);
    expect(result.status).toBe("sending");
    expect(parent["status"]).toBe("sending");
    expect(parent["completed_at"]).toBeNull();
  });

  it("completes the dispatch and writes the recomputed counters once nothing is pending", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 3 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "delivered", next_retry_at: null }),
      deliveryRow(parent, {
        recipient_address_sha256: "c".repeat(64),
        outcome: "bounced_hard",
        next_retry_at: null,
      }),
      deliveryRow(parent, {
        recipient_address_sha256: "d".repeat(64),
        outcome: "suppressed",
        next_retry_at: null,
      }),
    );
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result).toEqual({
      status: "completed",
      recipientCount: 3,
      deliveredCount: 1,
      failedCount: 1,
      suppressedCount: 1,
      pending: 0,
      changed: true,
    });
    expect(parent["status"]).toBe("completed");
    expect(parent["completed_at"]).toBe(AT);
    expect(parent["delivered_count"]).toBe(1);
  });

  it("fails the dispatch when no recipient was delivered", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 2 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "failed", next_retry_at: null }),
      deliveryRow(parent, {
        recipient_address_sha256: "c".repeat(64),
        outcome: "dropped",
        next_retry_at: null,
      }),
    );
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.status).toBe("failed");
    expect(result.failedCount).toBe(2);
    expect(result.changed).toBe(true);
    expect(parent["status"]).toBe("failed");
  });

  it("completes a dispatch whose notices were all withheld by policy", async () => {
    // Every recipient suppressed — an opt-out, or a digest that carried them instead. Nothing
    // failed, so the dispatch did exactly what it was told.
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 2 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "suppressed", next_retry_at: null }),
      deliveryRow(parent, {
        recipient_address_sha256: "c".repeat(64),
        outcome: "suppressed",
        next_retry_at: null,
      }),
    );
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.status).toBe("completed");
    expect(result.suppressedCount).toBe(2);
    expect(result.failedCount).toBe(0);
    expect(parent["status"]).toBe("completed");
  });

  it("still fails when one recipient failed and none were delivered", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 2 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "suppressed", next_retry_at: null }),
      deliveryRow(parent, {
        recipient_address_sha256: "c".repeat(64),
        outcome: "bounced_hard",
        next_retry_at: null,
      }),
    );
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.status).toBe("failed");
  });

  it("treats a dispatch with no delivery rows at all as completed", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 0 });
    dispatches.push(parent);
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.status).toBe("completed");
    expect(result.deliveredCount).toBe(0);
    expect(result.failedCount).toBe(0);
    expect(result.changed).toBe(true);
    expect(parent["status"]).toBe("completed");
  });

  it("never rewinds a dispatch that already finished", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({
      status: "cancelled",
      cancelled_reason: "opt out",
      recipient_count: 2,
      delivered_count: 1,
    });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent, { outcome: "delivered", next_retry_at: null }));
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.changed).toBe(false);
    expect(result.status).toBe("cancelled");
    expect(result.deliveredCount).toBe(1);
    expect(parent["status"]).toBe("cancelled");
    expect(parent["completed_at"]).toBeNull();
  });

  it("only ever grows recipient_count, since the counters may not sum past it", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const wide = dispatchRow({ status: "sending", recipient_count: 9 });
    const narrow = dispatchRow({ status: "sending", recipient_count: 1 });
    dispatches.push(wide, narrow);
    deliveries.push(
      deliveryRow(wide, { outcome: "delivered", next_retry_at: null }),
      deliveryRow(narrow, { outcome: "delivered", next_retry_at: null }),
      deliveryRow(narrow, {
        recipient_address_sha256: "c".repeat(64),
        outcome: "delivered",
        next_retry_at: null,
      }),
    );
    const store = new PostgresDeliveryStore(conn);
    expect((await store.reconcile(TENANT_A, String(wide["id"]), AT)).recipientCount).toBe(9);
    expect(wide["recipient_count"]).toBe(9);
    expect((await store.reconcile(TENANT_A, String(narrow["id"]), AT)).recipientCount).toBe(2);
    expect(narrow["recipient_count"]).toBe(2);
  });

  it("counts a retried address once, from its latest attempt only", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 1 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { attempt_number: 1, outcome: "failed", next_retry_at: null }),
      deliveryRow(parent, {
        attempt_kind: "retry",
        attempt_number: 2,
        outcome: "delivered",
        next_retry_at: null,
      }),
    );
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result.recipientCount).toBe(1);
    expect(result.deliveredCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.status).toBe("completed");
  });

  it("closes out a digest-superseded dispatch into the suppressed bucket", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending", recipient_count: 2 });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "delivered", next_retry_at: null }),
      deliveryRow(parent, { recipient_address_sha256: "c".repeat(64) }),
    );
    const store = new PostgresDeliveryStore(conn);
    expect((await store.reconcile(TENANT_A, String(parent["id"]), AT)).changed).toBe(false);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), "c".repeat(64), AT);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result).toEqual({
      status: "completed",
      recipientCount: 2,
      deliveredCount: 1,
      failedCount: 0,
      suppressedCount: 1,
      pending: 0,
      changed: true,
    });
  });

  it("aggregates per-recipient-latest in SQL and guards the finishing UPDATE", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent, { outcome: "delivered", next_retry_at: null }));
    const store = new PostgresDeliveryStore(conn);
    await store.reconcile(TENANT_A, String(parent["id"]), AT);
    const aggregate = captured.find((c) => c.sql.includes("ROW_NUMBER()"));
    expect(aggregate?.sql).toContain(
      "ROW_NUMBER() OVER (PARTITION BY recipient_address_sha256 ORDER BY attempt_number DESC) AS rn",
    );
    expect(aggregate?.sql).toContain(
      "FROM meta.notification_deliveries WHERE tenant_id = $1 AND dispatch_id = $2) latest" +
        " WHERE latest.rn = 1",
    );
    expect(aggregate?.sql).toContain(
      "COUNT(*) FILTER (WHERE latest.next_retry_at IS NOT NULL) AS pending_count",
    );
    expect(aggregate?.params).toEqual([TENANT_A, parent["id"]]);
    const update = captured.find((c) => c.sql.startsWith("UPDATE"));
    expect(update?.sql).toContain(
      "SET status = $3, completed_at = $4, delivered_count = $5::INTEGER," +
        " failed_count = $6::INTEGER, suppressed_count = $7::INTEGER," +
        " recipient_count = GREATEST(recipient_count, $5::INTEGER + $6::INTEGER + $7::INTEGER)",
    );
    expect(update?.sql).toContain(
      "WHERE id = $2 AND tenant_id = $1 AND status NOT IN ('completed', 'failed', 'cancelled')",
    );
    expect(update?.params).toEqual([TENANT_A, parent["id"], "completed", AT, 1, 0, 0]);
  });

  it("refuses to reconcile an unknown or another tenant's dispatch", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const other = dispatchRow({ status: "sending", tenant_id: TENANT_B });
    dispatches.push(other);
    const store = new PostgresDeliveryStore(conn);
    await expect(
      store.reconcile(TENANT_A, "aaaa1111-1111-4111-8111-0000000000ff", AT),
    ).rejects.toThrow(/unknown dispatch row/);
    await expect(store.reconcile(TENANT_A, String(other["id"]), AT)).rejects.toThrow(
      /unknown dispatch row/,
    );
    expect(other["status"]).toBe("sending");
  });
});

describe("delivery-store — pendingRetryCount", () => {
  it("counts only that dispatch's attempts with a live next_retry_at", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    const sibling = dispatchRow({ status: "sending" });
    dispatches.push(parent, sibling);
    deliveries.push(
      deliveryRow(parent),
      deliveryRow(parent, { recipient_address_sha256: "c".repeat(64) }),
      deliveryRow(parent, {
        recipient_address_sha256: "d".repeat(64),
        outcome: "delivered",
        next_retry_at: null,
      }),
      deliveryRow(sibling),
    );
    const store = new PostgresDeliveryStore(conn);
    expect(await store.pendingRetryCount(TENANT_A, String(parent["id"]))).toBe(2);
    const select = captured.find((c) => c.sql.startsWith("SELECT COUNT(*)"));
    expect(select?.sql).toBe(
      "SELECT COUNT(*) AS pending_count FROM meta.notification_deliveries" +
        " WHERE tenant_id = $1 AND dispatch_id = $2 AND next_retry_at IS NOT NULL",
    );
    expect(select?.params).toEqual([TENANT_A, parent["id"]]);
  });

  it("drops to zero once the pooled attempt is superseded", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.pendingRetryCount(TENANT_A, String(parent["id"]))).toBe(1);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    expect(await store.pendingRetryCount(TENANT_A, String(parent["id"]))).toBe(0);
  });

  it("returns zero for an unknown dispatch and never counts another tenant's rows", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const other = dispatchRow({ status: "sending", tenant_id: TENANT_B });
    dispatches.push(other);
    deliveries.push(deliveryRow(other));
    const store = new PostgresDeliveryStore(conn);
    expect(await store.pendingRetryCount(TENANT_A, String(other["id"]))).toBe(0);
    expect(await store.pendingRetryCount(TENANT_A, "aaaa1111-1111-4111-8111-0000000000ff")).toBe(0);
    expect(await store.pendingRetryCount(TENANT_B, String(other["id"]))).toBe(1);
  });
});

describe("delivery-store — digest supersession discipline", () => {
  it("wraps each new method in its own withTenantContext transaction binding tenant_id as $1", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    await store.pendingRetryCount(TENANT_A, String(parent["id"]));
    await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(captured.filter((c) => c.sql.includes("set_config"))).toHaveLength(3);
    expect(captured.every((c) => c.inTx)).toBe(true);
    for (const c of captured) expect(c.params[0]).toBe(TENANT_A);
  });

  it("never embeds a tenant id, row id, recipient digest or timestamp in the new statements", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    await store.pendingRetryCount(TENANT_A, String(parent["id"]));
    await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(captured.length).toBeGreaterThan(6);
    for (const c of captured) {
      expect(c.sql).not.toContain(TENANT_A);
      expect(c.sql).not.toContain(String(parent["id"]));
      expect(c.sql).not.toContain(RECIPIENT_SHA);
      expect(c.sql).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    }
  });

  it("rejects a malformed tenant id before any SQL is issued", async () => {
    const { conn, captured } = fakeDeliveryDb();
    const store = new PostgresDeliveryStore(conn);
    const evil = "robert'); DROP TABLE tenants;--";
    await expect(store.supersedeDeferred(evil, "row", RECIPIENT_SHA, AT)).rejects.toThrow(
      /invalid tenantId/,
    );
    await expect(store.reconcile(evil, "row", AT)).rejects.toThrow(/invalid tenantId/);
    await expect(store.pendingRetryCount(evil, "row")).rejects.toThrow(/invalid tenantId/);
    expect(captured).toHaveLength(0);
  });

  it("targets a custom schema in all three statements", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn, { schema: "ops" });
    await store.supersedeDeferred(TENANT_A, String(parent["id"]), RECIPIENT_SHA, AT);
    await store.pendingRetryCount(TENANT_A, String(parent["id"]));
    await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(captured.find((c) => c.sql.startsWith("UPDATE"))?.sql).toContain(
      "UPDATE ops.notification_deliveries",
    );
    expect(captured.find((c) => c.sql.startsWith("SELECT COUNT(*)"))?.sql).toContain(
      "FROM ops.notification_deliveries",
    );
    expect(captured.find((c) => c.sql.includes("ROW_NUMBER()"))?.sql).toContain(
      "FROM ops.notification_deliveries",
    );
    expect(captured.find((c) => c.sql.startsWith("SELECT status, recipient_count"))?.sql).toContain(
      "FROM ops.notification_dispatches",
    );
  });
});

describe("delivery-store — identifier + parameter discipline", () => {
  it("rejects a malicious or malformed schema identifier in the constructor", () => {
    const { conn, captured } = fakeDeliveryDb();
    expect(() => new PostgresDeliveryStore(conn, { schema: "Bad-Schema" })).toThrow(
      /invalid schema/,
    );
    expect(
      () => new PostgresDeliveryStore(conn, { schema: "meta; DROP TABLE notification_deliveries" }),
    ).toThrow(/invalid schema/);
    expect(() => new PostgresDeliveryStore(conn, { schema: "" })).toThrow(/invalid schema/);
    expect(captured).toHaveLength(0);
  });

  it("interpolates a valid custom schema into both tables", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    const row = dispatchRow();
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn, { schema: "ops" });
    await store.claimQueued(TENANT_A, noUnreadable);
    await store.recordAttempt(TENANT_A, String(row["id"]), attempt());
    expect(captured.find((c) => isSelect(c))?.sql).toContain("FROM ops.notification_dispatches");
    expect(captured.find((c) => c.sql.startsWith("INSERT INTO"))?.sql).toContain(
      "INSERT INTO ops.notification_deliveries",
    );
  });

  it("rejects a malformed tenant id before any SQL is issued", async () => {
    const { conn, captured } = fakeDeliveryDb();
    const store = new PostgresDeliveryStore(conn);
    const evil = "robert'); DROP TABLE tenants;--";
    await expect(store.claimQueued(evil, noUnreadable)).rejects.toThrow(/invalid tenantId/);
    await expect(store.recordAttempt(evil, "row", attempt())).rejects.toThrow(/invalid tenantId/);
    await expect(store.advance(evil, "row", advanceUpdate())).rejects.toThrow(/invalid tenantId/);
    await expect(store.dueRetries(evil, new Date(), noUnreadable)).rejects.toThrow(
      /invalid tenantId/,
    );
    await expect(store.countByStatus(evil)).rejects.toThrow(/invalid tenantId/);
    expect(captured).toHaveLength(0);
  });

  it("never embeds a tenant id or a timestamp in any statement", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push({
      id: "22222222-2222-4222-8222-000000000001",
      delivery_id: "dlv_drain_00000009",
      dispatch_id: parent["id"],
      tenant_id: TENANT_A,
      recipient_address_sha256: RECIPIENT_SHA,
      attempt_number: 2,
      outcome: "deferred",
      next_retry_at: "2026-08-01T00:05:00.000Z",
    });
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);
    await store.recordAttempt(TENANT_A, String(parent["id"]), attempt());
    await store.advance(TENANT_A, String(parent["id"]), advanceUpdate());
    await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable);
    await store.countByStatus(TENANT_A);
    expect(captured.length).toBeGreaterThan(5);
    for (const c of captured) {
      expect(c.sql).not.toContain(TENANT_A);
      expect(c.sql).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(c.sql).not.toContain(String(parent["id"]));
      expect(c.sql).not.toContain("dlv_drain_");
    }
  });

  it("wraps every method in withTenantContext", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    const row = dispatchRow({ status: "sending" });
    dispatches.push(row);
    const store = new PostgresDeliveryStore(conn);
    await store.claimQueued(TENANT_A, noUnreadable);
    await store.recordAttempt(TENANT_A, String(row["id"]), attempt());
    await store.advance(TENANT_A, String(row["id"]), advanceUpdate());
    await store.dueRetries(TENANT_A, new Date(), noUnreadable);
    await store.countByStatus(TENANT_A);
    expect(captured.filter((c) => c.sql.includes("set_config"))).toHaveLength(5);
    expect(captured.every((c) => c.inTx)).toBe(true);
    for (const c of captured) expect(c.params[0]).toBe(TENANT_A);
  });
});

describe("delivery-store — crash recovery and retry leases (H-31)", () => {
  it("reclaims a dispatch whose claim lapsed and leaves a freshly claimed one alone", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const lapsed = dispatchRow({ status: "rendering", started_at: "2020-01-01T00:00:00.000Z" });
    const fresh = dispatchRow({ status: "rendering", started_at: new Date().toISOString() });
    dispatches.push(lapsed, fresh);
    const store = new PostgresDeliveryStore(conn);
    const claimed = await store.claimQueued(TENANT_A, noUnreadable);
    expect(claimed.map((c) => c.rowId)).toEqual([String(lapsed["id"])]);
    expect(toMillis(lapsed["started_at"])).toBeGreaterThan(Date.parse("2020-01-02T00:00:00Z"));
  });

  it("does not reclaim a rendering row with no claim time; it stamps one so its lease starts now (ADR-0476)", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    const unstamped = dispatchRow({ status: "rendering", started_at: null });
    dispatches.push(unstamped);
    const store = new PostgresDeliveryStore(conn, { claimLeaseMs: 60_000 });
    expect(await store.claimQueued(TENANT_A, noUnreadable)).toEqual([]);
    expect(unstamped["started_at"]).not.toBeNull();
    const stamp = captured.find((c) => c.sql.includes("started_at IS NULL FOR UPDATE SKIP LOCKED"));
    expect(stamp?.params).toEqual([TENANT_A]);
    // and once the stamped lease has lapsed it is reclaimed like any other
    unstamped["started_at"] = "2020-01-01T00:00:00.000Z";
    const later = await store.claimQueued(TENANT_A, noUnreadable);
    expect(later.map((c) => c.rowId)).toEqual([String(unstamped["id"])]);
  });

  it("the claim predicate requires a claim time before it calls a lease lapsed", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow());
    await new PostgresDeliveryStore(conn).claimQueued(TENANT_A, noUnreadable);
    const select = captured.find(
      (c) => c.sql.startsWith("SELECT") && c.sql.includes("FOR UPDATE SKIP LOCKED"),
    );
    expect(select?.sql).toContain("started_at IS NOT NULL AND started_at < now()");
    expect(select?.sql).not.toContain("started_at IS NULL OR");
  });

  it("renewClaim moves the lease of a rendering row and refuses one that is no longer rendering", async () => {
    const { conn, dispatches } = fakeDeliveryDb();
    const rendering = dispatchRow({ status: "rendering", started_at: "2020-01-01T00:00:00.000Z" });
    const sending = dispatchRow({ status: "sending", started_at: "2020-01-01T00:00:00.000Z" });
    dispatches.push(rendering, sending);
    const store = new PostgresDeliveryStore(conn);
    expect(await store.renewClaim(TENANT_A, String(rendering["id"]))).toBe(true);
    expect(toMillis(rendering["started_at"])).toBeGreaterThan(Date.parse("2025-01-01T00:00:00Z"));
    expect(await store.renewClaim(TENANT_A, String(sending["id"]))).toBe(false);
    expect(sending["started_at"]).toBe("2020-01-01T00:00:00.000Z");
    // a renewal is tenant-scoped: another tenant's id renews nothing
    expect(await store.renewClaim(TENANT_B, String(rendering["id"]))).toBe(false);
  });

  it("stamps started_at in the claim so the lease can lapse", async () => {
    const { conn, captured, dispatches } = fakeDeliveryDb();
    dispatches.push(dispatchRow());
    const store = new PostgresDeliveryStore(conn, { claimLeaseMs: 60_000 });
    await store.claimQueued(TENANT_A, noUnreadable);
    const select = captured.find(
      (c) => c.sql.startsWith("SELECT") && c.sql.includes("FOR UPDATE SKIP LOCKED"),
    );
    expect(select?.params).toEqual([TENANT_A, 25, 60_000]);
    const update = captured.find((c) => c.sql.includes("ANY($2::uuid[])"));
    expect(update?.sql).toContain("SET status = 'rendering', started_at = now()");
  });

  it("refuses a lease shorter than a second", () => {
    const { conn } = fakeDeliveryDb();
    expect(() => new PostgresDeliveryStore(conn, { claimLeaseMs: 10 })).toThrow();
    expect(() => new PostgresDeliveryStore(conn, { retryLeaseMs: 0 })).toThrow();
  });

  it("returns a due retry once, then not again until its lease lapses", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent, { outcome: "failed" }));
    const store = new PostgresDeliveryStore(conn);
    const now = new Date("2026-08-01T00:10:00.000Z");
    expect(await store.dueRetries(TENANT_A, now, noUnreadable)).toHaveLength(1);
    expect(await store.dueRetries(TENANT_A, now, noUnreadable)).toEqual([]);
    const later = new Date(now.getTime() + DEFAULT_RETRY_LEASE_MS + 1);
    expect(await store.dueRetries(TENANT_A, later, noUnreadable)).toHaveLength(1);
  });

  it("never returns a superseded attempt once a later attempt for that recipient exists", async () => {
    const { conn, captured, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "sending" });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent, { outcome: "failed", attempt_number: 1 }),
      deliveryRow(parent, { outcome: "delivered", attempt_number: 2, next_retry_at: null }),
    );
    const store = new PostgresDeliveryStore(conn);
    expect(
      await store.dueRetries(TENANT_A, new Date("2026-08-01T00:10:00.000Z"), noUnreadable),
    ).toEqual([]);
    const sql = captured.find((c) => c.sql.startsWith("WITH due AS"))?.sql ?? "";
    expect(sql).toContain("AND w.attempt_number > v.attempt_number");
    expect(sql).toContain("FOR UPDATE OF v SKIP LOCKED");
  });

  it("moves a reclaimed dispatch with an outstanding retry to sending, so its retry is selectable", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "rendering" });
    dispatches.push(parent);
    deliveries.push(deliveryRow(parent));
    const store = new PostgresDeliveryStore(conn);
    const result = await store.reconcile(TENANT_A, String(parent["id"]), AT);
    expect(result).toMatchObject({ status: "sending", changed: true, pending: 1 });
    expect(parent["status"]).toBe("sending");
  });

  it("names the recipients a dispatch already attempted", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const parent = dispatchRow({ status: "rendering" });
    dispatches.push(parent);
    deliveries.push(
      deliveryRow(parent),
      deliveryRow(parent, { recipient_address_sha256: "c".repeat(64), attempt_number: 2 }),
    );
    const store = new PostgresDeliveryStore(conn);
    const seen = await store.attemptedRecipients(TENANT_A, String(parent["id"]));
    expect([...seen].sort()).toEqual([RECIPIENT_SHA, "c".repeat(64)].sort());
  });

  it("lists sending dispatches with nothing pending, and only those", async () => {
    const { conn, dispatches, deliveries } = fakeDeliveryDb();
    const settled = dispatchRow({ status: "sending" });
    const waiting = dispatchRow({ status: "sending" });
    dispatches.push(settled, waiting);
    deliveries.push(
      deliveryRow(settled, { attempt_number: 1 }),
      deliveryRow(settled, { attempt_number: 2, outcome: "delivered", next_retry_at: null }),
      deliveryRow(waiting),
    );
    const store = new PostgresDeliveryStore(conn);
    expect(await store.unsettledSending(TENANT_A)).toEqual([String(settled["id"])]);
  });
});
