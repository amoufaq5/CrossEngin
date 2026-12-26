import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { DUE_WORK_FUNCTION, DUE_WORK_PREDICATES } from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import { PostgresDeliveryStore } from "./delivery-store.js";
import { PostgresDigestStore } from "./digest-store.js";
import { dueNotificationTenantSource } from "./notification-due-work.js";

const T = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function recording(answer: (sql: string) => PgQueryResult = () => ({ rows: [], rowCount: 0 })): {
  conn: PgConnection;
  sql: string[];
} {
  const sql: string[] = [];
  const conn: PgConnection = {
    query: (async (text: string) => {
      sql.push(text);
      return answer(text);
    }) as PgConnection["query"],
    transaction: (async <R>(fn: (tx: PgConnection) => Promise<R>): Promise<R> =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, sql };
}

const squash = (s: string): string => s.replace(/\s+/g, " ").replace(/\( /g, "(").trim();
/** A probe predicate as a store spells it: the store's `now` placeholder for `p_now`. */
const asStoreSpells = (predicate: string, nowParam: string): string =>
  squash(predicate.replace(/p_now/g, nowParam));

describe("the notification due-work predicates are the drain's own reads (ADR-0632)", () => {
  const now = new Date("2026-12-25T00:00:00.000Z");

  it("retry: dueRetries' predicate, the latest-attempt clause included", async () => {
    const { conn, sql } = recording();
    await new PostgresDeliveryStore(conn).dueRetries(T(1), now, () => undefined);
    expect(squash(sql.join("\n"))).toContain(
      asStoreSpells(DUE_WORK_PREDICATES.notification_retry, "$2"),
    );
  });

  it("unsettled: unsettledSending's predicate", async () => {
    const { conn, sql } = recording();
    await new PostgresDeliveryStore(conn).unsettledSending(T(1));
    expect(squash(sql.join("\n"))).toContain(
      asStoreSpells(DUE_WORK_PREDICATES.notification_unsettled, "$2"),
    );
  });

  it("digest: dueForAssembly's predicate (the store names no alias)", async () => {
    const { conn, sql } = recording();
    await new PostgresDigestStore(conn).dueForAssembly(T(1), now, () => undefined);
    const probe = asStoreSpells(DUE_WORK_PREDICATES.notification_digest, "$2").replace(
      /\bg\./g,
      "",
    );
    expect(squash(sql.join("\n"))).toContain(probe);
  });

  it("dispatch: the claim takes only `queued` and `rendering` rows, both of which the probe lists", async () => {
    const { conn, sql } = recording();
    await new PostgresDeliveryStore(conn).claimQueued(T(1), () => undefined);
    const statuses = new Set(
      [...squash(sql.join("\n")).matchAll(/status = '([a-z_]+)'/g)].map((m) => m[1]),
    );
    expect([...statuses].sort()).toEqual(["queued", "rendering"]);
    for (const status of statuses) {
      expect(DUE_WORK_PREDICATES.notification_dispatch).toContain(`'${String(status)}'`);
    }
  });
});

describe("dueNotificationTenantSource", () => {
  it("narrows the active list to the probe's tenants, in the active list's order", async () => {
    const { conn, sql } = recording((text) =>
      text.includes(DUE_WORK_FUNCTION)
        ? { rows: [{ t: T(9) }, { t: T(3) }, { t: T(1) }], rowCount: 3 }
        : { rows: [], rowCount: 0 },
    );
    const source = dueNotificationTenantSource({
      conn,
      base: { activeTenantIds: () => [T(1), T(2), T(3)] },
      onProbeFailed: () => {
        throw new Error("not expected");
      },
      now: () => new Date("2026-12-25T00:00:00.000Z"),
    });
    // T(9) is due and not active (suspended, say): the probe can only remove tenants, never add one.
    expect(await source.activeTenantIds()).toEqual([T(1), T(3)]);
    expect(sql.some((s) => s.includes(DUE_WORK_FUNCTION))).toBe(true);
  });

  it("a failed probe visits every active tenant and says so", async () => {
    const { conn } = recording((text) => {
      if (text.includes(DUE_WORK_FUNCTION)) throw new Error("permission denied for function");
      return { rows: [], rowCount: 0 };
    });
    const failures: unknown[] = [];
    const source = dueNotificationTenantSource({
      conn,
      base: { activeTenantIds: () => [T(1), T(2)] },
      onProbeFailed: (e) => failures.push(e),
    });
    expect(await source.activeTenantIds()).toEqual([T(1), T(2)]);
    expect(failures).toHaveLength(1);
  });

  it("asks the probe for the notification kind at the clock's instant", async () => {
    const params: unknown[][] = [];
    const conn: PgConnection = {
      query: (async (_text: string, p?: readonly unknown[]) => {
        params.push([...(p ?? [])]);
        return { rows: [], rowCount: 0 };
      }) as PgConnection["query"],
      transaction: (async () => undefined) as unknown as PgConnection["transaction"],
      withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
      close: (async () => undefined) as PgConnection["close"],
    };
    const source = dueNotificationTenantSource({
      conn,
      base: { activeTenantIds: () => [T(1)] },
      onProbeFailed: () => undefined,
      now: () => new Date("2026-12-25T01:02:03.000Z"),
    });
    expect(await source.activeTenantIds()).toEqual([]);
    expect(params).toEqual([["notification", "2026-12-25T01:02:03.000Z"]]);
  });
});
