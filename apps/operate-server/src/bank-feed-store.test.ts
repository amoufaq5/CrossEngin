import { describe, expect, it } from "vitest";

import { assertBindArity } from "@crossengin/testing";
import type { PgConnection } from "@crossengin/kernel-pg";

import {
  BANK_FEED_WEBHOOK_DELIVERY_RETENTION_MS,
  BANK_FEED_WEBHOOK_SWEEP_EVERY_MS,
  PostgresBankFeedWebhookDeliveries,
} from "./bank-feed-store.js";

const DIGEST = "a".repeat(64);

/** A connection holding the deliveries table as a set, which throws on any other statement. */
function fakeConn(opts: { failSweep?: boolean } = {}) {
  const held = new Set<string>();
  const statements: { sql: string; params: readonly unknown[] }[] = [];
  const conn = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      assertBindArity(sql, params);
      statements.push({ sql, params });
      if (/^DELETE FROM meta\.bank_feed_webhook_deliveries WHERE received_at < \$1/.test(sql)) {
        if (opts.failSweep === true) throw new Error("permission denied");
        return { rows: [], rowCount: 0 };
      }
      if (/^INSERT INTO meta\.bank_feed_webhook_deliveries/.test(sql)) {
        const key = `${String(params[0])}:${String(params[1])}`;
        if (held.has(key)) return { rows: [], rowCount: 0 };
        held.add(key);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected statement: ${sql}`);
    },
  } as unknown as PgConnection;
  return { conn, statements };
}

describe("bank feed webhook delivery memory (ADR-0619)", () => {
  it("answers true once per provider and delivery, and false for a repeat", async () => {
    const { conn } = fakeConn();
    const d = new PostgresBankFeedWebhookDeliveries(conn);
    expect(await d.rememberOnce("lean", DIGEST)).toBe(true);
    expect(await d.rememberOnce("lean", DIGEST)).toBe(false);
    // The same digest from the other provider is a different delivery.
    expect(await d.rememberOnce("tink", DIGEST)).toBe(true);
  });

  it("sweeps entries past the retention at most once per sweep period", async () => {
    let now = new Date("2026-12-25T00:00:00Z");
    const { conn, statements } = fakeConn();
    const d = new PostgresBankFeedWebhookDeliveries(conn, { now: () => now });
    await d.rememberOnce("lean", "b".repeat(64));
    await d.rememberOnce("lean", "c".repeat(64));
    const sweeps = () => statements.filter((s) => s.sql.startsWith("DELETE"));
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0]?.params[0]).toBe(
      new Date(now.getTime() - BANK_FEED_WEBHOOK_DELIVERY_RETENTION_MS).toISOString(),
    );
    now = new Date(now.getTime() + BANK_FEED_WEBHOOK_SWEEP_EVERY_MS);
    await d.rememberOnce("lean", "d".repeat(64));
    expect(sweeps()).toHaveLength(2);
  });

  it("still remembers the delivery when the sweep fails", async () => {
    const { conn } = fakeConn({ failSweep: true });
    const d = new PostgresBankFeedWebhookDeliveries(conn);
    expect(await d.rememberOnce("tink", DIGEST)).toBe(true);
  });

  it("refuses a digest that is not 64 hex digits", async () => {
    const { conn, statements } = fakeConn();
    const d = new PostgresBankFeedWebhookDeliveries(conn);
    await expect(d.rememberOnce("lean", "event:abc")).rejects.toThrow(/64 hex/);
    expect(statements).toHaveLength(0);
  });
});
