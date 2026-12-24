import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import {
  FixedClock,
  type DeclarationErrorSink,
  type DeclarationFailure,
} from "@crossengin/observability-runtime";
import { describe, expect, it, vi } from "vitest";
import { buildPersistentSloEnforcementEngine } from "./persisting-engine.js";
import { SLO_ENFORCEMENT_ACTION_COLUMNS } from "./enforcement-action-store.js";

/** Required on the builder (ADR-0483); recorded so no engine in this file reports into silence. */
const reportedDeclarationErrors: { error: unknown; failure: DeclarationFailure }[] = [];
const recordDeclarationError: DeclarationErrorSink = (error, failure) => {
  reportedDeclarationErrors.push({ error, failure });
};
void reportedDeclarationErrors;

/** Derived from the stored column order so a new column cannot shift a literal index out from under. */
function bound(
  capture: { params: readonly unknown[] | undefined } | undefined,
  column: string,
): unknown {
  if (capture === undefined) throw new Error("no statement recorded");
  const index = SLO_ENFORCEMENT_ACTION_COLUMNS.indexOf(column);
  expect(index).toBeGreaterThanOrEqual(0);
  return capture.params?.[index];
}

const SURFACE = "POST /v1/orders";
const TENANT = "00000000-0000-4000-8000-000000000001";
const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000009";
const BASE = new Date("2026-06-02T12:00:00.000Z");

/**
 * Records every statement. The allocation query answers with a high-water mark, so a declared
 * incident gets an id from "the database" rather than a counter, and `withAdvisoryLock` runs its
 * callback — the lock is what the real store holds across allocate-and-insert.
 */
function mockConnection(
  capture: Array<{ sql: string; params: readonly unknown[] | undefined }>,
  firstSequence = 31,
): PgConnection {
  const affected: PgQueryResult = { rows: [], rowCount: 1 };
  let next = firstSequence;
  const conn: PgConnection = {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      capture.push({ sql, params });
      if (sql.includes("MAX(sequence_number)")) {
        const row = { next: String(next) };
        next += 1;
        return { rows: [row], rowCount: 1 };
      }
      return affected;
    }) as PgConnection["query"],
    transaction: vi.fn(async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn),
    ) as PgConnection["transaction"],
    withAdvisoryLock: vi.fn(async <T>(_key: bigint, fn: () => Promise<T>) =>
      fn(),
    ) as PgConnection["withAdvisoryLock"],
    close: vi.fn() as PgConnection["close"],
  };
  return conn;
}

const slo = {
  surface: SURFACE,
  id: "orders-availability",
  targets: [{ kind: "availability" as const, target: 0.99, window: "30d" }],
};

const policy = {
  id: "default",
  routes: [
    {
      severity: "P1" as const,
      channels: [{ kind: "pagerduty_phone" as const, serviceKey: "svc" }],
    },
  ],
};

function build(capture: Array<{ sql: string; params: readonly unknown[] | undefined }>) {
  const clock = new FixedClock(BASE);
  const persistent = buildPersistentSloEnforcementEngine(mockConnection(capture), {
    onDeclarationError: recordDeclarationError,
    alertPolicy: policy,
    systemActorUserId: SYSTEM_ACTOR,
    registrations: [
      {
        slo,
        category: "availability",
        tenantId: TENANT,
        rollback: { flagId: "ff_checkout01", safeValueJson: "false" },
      },
    ],
    clock,
  });
  return { persistent, clock };
}

function burst(
  persistent: ReturnType<typeof build>["persistent"],
  count: number,
  atMs: number,
): void {
  for (let i = 0; i < count; i += 1) {
    persistent.recordOutcome({
      surface: SURFACE,
      outcome: "error",
      at: new Date(atMs - i * 1_000).toISOString(),
      statusCode: 503,
    });
  }
}

describe("buildPersistentSloEnforcementEngine", () => {
  it("persists an enforcement action + evaluation snapshot on a breach", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());

    const decisions = await persistent.evaluate(BASE);
    expect(decisions[0]?.kind).toBe("breach_opened");

    const inserts = capture.filter((c) => c.sql.includes("INSERT INTO"));
    expect(inserts.some((c) => c.sql.includes("slo_enforcement_actions"))).toBe(true);
    expect(inserts.some((c) => c.sql.includes("slo_evaluations"))).toBe(true);
  });

  it("threads the registration tenant id into the persisted action", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);

    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "tenant_id")).toBe(TENANT);
  });

  it("writes no close-out on the opening action", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);

    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "decision")).toBe("breach_opened");
    expect(bound(actionInsert, "close_out")).toBeNull();
  });

  it("records an enforcement action but no evaluation snapshot while ongoing", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent, clock } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);

    capture.length = 0;
    clock.advance(60_000);
    burst(persistent, 25, clock.nowMs());
    const decisions = await persistent.evaluate(clock.now());
    expect(decisions[0]?.kind).toBe("breach_ongoing");

    const inserts = capture.filter((c) => c.sql.includes("INSERT INTO"));
    expect(inserts.some((c) => c.sql.includes("slo_enforcement_actions"))).toBe(true);
    expect(inserts.some((c) => c.sql.includes("slo_evaluations"))).toBe(false);
  });

  it("writes the declared incident itself, under a database-allocated id", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    const decisions = await persistent.evaluate(BASE);
    if (decisions[0]?.kind !== "breach_opened") throw new Error("expected breach");

    expect(decisions[0].plan.incident.id).toBe("INC-2026-0031");
    const incidentInsert = capture.find((c) => c.sql.includes("INSERT INTO meta.incidents"));
    expect(incidentInsert?.params?.[0]).toBe("INC-2026-0031");
  });

  it("names the same incident in the record and in the enforcement action", async () => {
    // The gap ADR-0289 refused to close by persisting under a second id: a log line and a row
    // naming different incidents is worse than not persisting.
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);

    const incidentInsert = capture.find((c) => c.sql.includes("INSERT INTO meta.incidents"));
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(actionInsert?.params).toContain(incidentInsert?.params?.[0]);
  });

  it("writes the incident before the action that refers to it", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    const incidentAt = capture.findIndex((c) => c.sql.includes("INSERT INTO meta.incidents"));
    const actionAt = capture.findIndex((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(incidentAt).toBeGreaterThanOrEqual(0);
    expect(incidentAt).toBeLessThan(actionAt);
  });

  it("declares once, not again while the breach is ongoing", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent, clock } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    capture.length = 0;

    clock.advance(60_000);
    burst(persistent, 25, clock.nowMs());
    await persistent.evaluate(clock.now());
    expect(capture.some((c) => c.sql.includes("INSERT INTO meta.incidents"))).toBe(false);
  });

  it("cancels the stored incident when the burn clears", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent, clock } = build(capture);
    burst(persistent, 25, BASE.getTime());
    const opened = await persistent.evaluate(BASE);
    const incidentId = opened[0]?.kind === "breach_opened" ? opened[0].plan.incident.id : null;
    capture.length = 0;

    clock.advance(2 * 3_600_000);
    const recovered = await persistent.evaluate(clock.now());
    if (recovered[0]?.kind !== "recovered") throw new Error("expected recovery");
    expect(recovered[0].incidentId).toBe(incidentId);
    // The fake answers every SELECT with no rows, so the load finds nothing and the close-out is
    // reported as failed rather than silently succeeding — the row stays open for a human.
    expect(recovered[0].closeOut).toBe("failed");
    expect(capture.some((c) => c.sql.includes("SELECT") && c.sql.includes("meta.incidents"))).toBe(
      true,
    );
  });

  it("stores the recovery's close-out on the action row", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent, clock } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    capture.length = 0;

    clock.advance(2 * 3_600_000);
    const recovered = await persistent.evaluate(clock.now());
    if (recovered[0]?.kind !== "recovered") throw new Error("expected recovery");

    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "decision")).toBe("recovered");
    // The decision's close-out and the stored one are the same value by construction, so "was the
    // recovery clean?" is answerable from the action row and not only from meta.incidents.
    expect(bound(actionInsert, "close_out")).toBe(recovered[0].closeOut);
    expect(bound(actionInsert, "close_out")).toBe("failed");
  });

  it("records a recovery action but no evaluation snapshot", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent, clock } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    capture.length = 0;

    clock.advance(2 * 3_600_000);
    await persistent.evaluate(clock.now());
    const inserts = capture.filter((c) => c.sql.includes("INSERT INTO"));
    expect(inserts.some((c) => c.sql.includes("slo_enforcement_actions"))).toBe(true);
    expect(inserts.some((c) => c.sql.includes("slo_evaluations"))).toBe(false);
  });

  it("names the opened incident on the recovery action too", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent, clock } = build(capture);
    burst(persistent, 25, BASE.getTime());
    const opened = await persistent.evaluate(BASE);
    const incidentId = opened[0]?.kind === "breach_opened" ? opened[0].plan.incident.id : null;
    capture.length = 0;

    clock.advance(2 * 3_600_000);
    await persistent.evaluate(clock.now());
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "incident_id")).toBe(incidentId);
  });

  it("keeps recordOutcome off the database", async () => {
    // The hot path is an in-memory window append; only evaluate() talks to the store.
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    expect(capture).toHaveLength(0);
  });

  it("stamps the evaluation time on the action row", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "occurred_at")).toBe(BASE.toISOString());
  });

  it("records the threshold that fired", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "threshold_id")).toBe("fast-burn");
    expect(bound(actionInsert, "severity")).toBe("sev2");
  });

  it("writes the kill switch it activated, so a restart can learn which flag it rolled back", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    const decisions = await persistent.evaluate(BASE);
    if (decisions[0]?.kind !== "breach_opened") throw new Error("expected breach");
    const switchId = decisions[0].plan.killSwitch?.id;
    expect(switchId).toBeDefined();
    const insert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.feature_flag_kill_switches"),
    );
    expect(insert?.params).toContain(switchId);
  });

  it("writes the kill switch before the action row that names it", async () => {
    // Otherwise a reader can see a kill_switch_id with no switch behind it.
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    const switchAt = capture.findIndex((c) => c.sql.includes("feature_flag_kill_switches"));
    const actionAt = capture.findIndex((c) => c.sql.includes("slo_enforcement_actions"));
    expect(switchAt).toBeGreaterThanOrEqual(0);
    expect(switchAt).toBeLessThan(actionAt);
  });

  it("writes no kill switch for a registration with no rollback configured", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const clock = new FixedClock(BASE);
    const persistent = buildPersistentSloEnforcementEngine(mockConnection(capture), {
      onDeclarationError: recordDeclarationError,
      alertPolicy: policy,
      systemActorUserId: SYSTEM_ACTOR,
      registrations: [{ slo, category: "availability", tenantId: TENANT }],
      clock,
    });
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    expect(capture.some((c) => c.sql.includes("feature_flag_kill_switches"))).toBe(false);
  });

  it("exposes the kill-switch store it writes through", () => {
    const { persistent } = build([]);
    expect(persistent.killSwitchStore).toBeDefined();
  });

  it("persists nothing when traffic is healthy", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const { persistent } = build(capture);
    for (let i = 0; i < 50; i += 1) {
      persistent.recordOutcome({
        surface: SURFACE,
        outcome: "ok",
        at: new Date(BASE.getTime() - i * 1_000).toISOString(),
      });
    }
    const decisions = await persistent.evaluate(BASE);
    expect(decisions).toHaveLength(0);
    expect(capture.filter((c) => c.sql.includes("INSERT INTO"))).toHaveLength(0);
  });
});

describe("buildPersistentSloEnforcementEngine — a write that fails never costs the page", () => {
  /** `mockConnection`, except that any statement naming `refused` throws. */
  function refusingConnection(
    capture: Array<{ sql: string; params: readonly unknown[] | undefined }>,
    refused: string,
  ): PgConnection {
    const inner = mockConnection(capture);
    const conn: PgConnection = {
      ...inner,
      query: (async (sql: string, params?: readonly unknown[]) => {
        if (sql.includes(refused)) {
          capture.push({ sql, params });
          throw new Error(`refused: ${refused}`);
        }
        return inner.query(sql, params);
      }) as PgConnection["query"],
      transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
        fn(conn)) as PgConnection["transaction"],
    };
    return conn;
  }

  function buildWith(
    conn: PgConnection,
    phases: string[],
    tenantId: string = TENANT,
  ): ReturnType<typeof buildPersistentSloEnforcementEngine> {
    return buildPersistentSloEnforcementEngine(conn, {
      alertPolicy: policy,
      systemActorUserId: SYSTEM_ACTOR,
      registrations: [
        {
          slo,
          category: "availability",
          tenantId,
          rollback: { flagId: "ff_checkout01", safeValueJson: "false" },
        },
      ],
      clock: new FixedClock(BASE),
      onDeclarationError: (_err, failure) => phases.push(failure.phase),
    });
  }

  it("keeps the page and writes an action naming the flag and no switch when the switch insert fails", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const phases: string[] = [];
    const persistent = buildWith(refusingConnection(capture, "feature_flag_kill_switches"), phases);
    burst(persistent, 25, BASE.getTime());
    const decision = (await persistent.evaluate(BASE))[0];
    if (decision?.kind !== "breach_opened") throw new Error("expected breach");
    expect(decision.plan.pages).toHaveLength(1);
    expect(decision.plan.killSwitch).toBeNull();
    expect(phases).toEqual(["record_kill_switch"]);
    const action = capture.find((c) => c.sql.includes("slo_enforcement_actions"));
    expect(bound(action, "kill_switch_id")).toBeNull();
    expect(bound(action, "flag_id")).toBe("ff_checkout01");
  });

  it("names no unstored switch on the recovery either", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const persistent = buildWith(refusingConnection(capture, "feature_flag_kill_switches"), []);
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    const recovered = (await persistent.evaluate(new Date(BASE.getTime() + 2 * 3_600_000)))[0];
    expect(recovered?.kind === "recovered" && recovered.killSwitchId).toBeNull();
  });

  it("keeps the page when the action row cannot be written", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const phases: string[] = [];
    const persistent = buildWith(refusingConnection(capture, "slo_enforcement_actions"), phases);
    burst(persistent, 25, BASE.getTime());
    const decision = (await persistent.evaluate(BASE))[0];
    if (decision?.kind !== "breach_opened") throw new Error("expected breach");
    expect(decision.plan.pages).toHaveLength(1);
    expect(phases).toEqual(["record_enforcement_action"]);
    // The evaluation snapshot is a separate write and is still attempted.
    expect(capture.some((c) => c.sql.includes("INSERT INTO meta.slo_evaluations"))).toBe(true);
  });

  it("keeps the page when the evaluation snapshot cannot be written", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const phases: string[] = [];
    const persistent = buildWith(
      refusingConnection(capture, "INSERT INTO meta.slo_evaluations"),
      phases,
    );
    burst(persistent, 25, BASE.getTime());
    const decision = (await persistent.evaluate(BASE))[0];
    if (decision?.kind !== "breach_opened") throw new Error("expected breach");
    expect(decision.plan.pages).toHaveLength(1);
    expect(phases).toEqual(["record_evaluation"]);
  });

  it("keeps the page for a registration whose tenant id is not a UUID, reporting both refusals", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const phases: string[] = [];
    const persistent = buildWith(mockConnection(capture), phases, "acme");
    burst(persistent, 25, BASE.getTime());
    const decision = (await persistent.evaluate(BASE))[0];
    if (decision?.kind !== "breach_opened") throw new Error("expected breach");
    expect(decision.plan.pages).toHaveLength(1);
    expect(decision.plan.killSwitchUnrecorded?.phase).toBe("plan_kill_switch");
    // The switch's contract and the action row's both refuse "acme"; the evaluation row too.
    expect(phases).toEqual(["plan_kill_switch", "record_enforcement_action", "record_evaluation"]);
    expect(capture.some((c) => c.sql.includes("feature_flag_kill_switches"))).toBe(false);
  });
});

describe("buildPersistentSloEnforcementEngine — pages delivered before the row is written (ADR-0415)", () => {
  type Captured = Array<{ sql: string; params: readonly unknown[] | undefined }>;

  function withDeliverer(
    capture: Captured,
    deliverPages: Parameters<typeof buildPersistentSloEnforcementEngine>[1]["deliverPages"],
    phases: string[] = [],
  ) {
    const clock = new FixedClock(BASE);
    const persistent = buildPersistentSloEnforcementEngine(mockConnection(capture), {
      alertPolicy: policy,
      systemActorUserId: SYSTEM_ACTOR,
      registrations: [{ slo, category: "availability", tenantId: TENANT }],
      clock,
      onDeclarationError: (_e, f) => phases.push(f.phase),
      ...(deliverPages !== undefined ? { deliverPages } : {}),
    });
    return { persistent, clock };
  }

  it("delivers first, writes paged from the tally, and says it delivered on the decision", async () => {
    const capture: Captured = [];
    const order: string[] = [];
    const { persistent } = withDeliverer(capture, async (decision, pages) => {
      order.push(`deliver:${String(capture.length)}`);
      expect(decision.incidentId).toMatch(/^INC-/);
      expect(pages).toHaveLength(1);
      return { deliveredChannels: 1 };
    });
    burst(persistent, 25, BASE.getTime());
    const decisions = await persistent.evaluate(BASE);
    expect(decisions[0]?.pageDelivery).toEqual({ deliveredChannels: 1 });
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "paged")).toBe(true);
    expect(bound(actionInsert, "page_channel_count")).toBe(1);
    // The delivery ran before the action row existed.
    const insertAt = capture.indexOf(actionInsert!);
    expect(Number(order[0]?.split(":")[1])).toBeLessThanOrEqual(insertAt);
  });

  it("writes paged false when the delivery reached nothing", async () => {
    const capture: Captured = [];
    const { persistent } = withDeliverer(capture, async () => ({ deliveredChannels: 0 }));
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "paged")).toBe(false);
    expect(bound(actionInsert, "page_channel_count")).toBe(0);
  });

  it("reports a throwing deliverer as deliver_pages, writes paged false, and keeps the decision", async () => {
    const capture: Captured = [];
    const phases: string[] = [];
    const { persistent } = withDeliverer(
      capture,
      async () => {
        throw new Error("pager unreachable");
      },
      phases,
    );
    burst(persistent, 25, BASE.getTime());
    const decisions = await persistent.evaluate(BASE);
    expect(decisions[0]?.kind).toBe("breach_opened");
    expect(decisions[0]?.pageDelivery).toEqual({ deliveredChannels: 0 });
    expect(phases).toEqual(["deliver_pages"]);
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "paged")).toBe(false);
  });

  it("without a deliverer, records paged false and leaves delivery to the caller", async () => {
    const capture: Captured = [];
    const { persistent } = withDeliverer(capture, undefined);
    burst(persistent, 25, BASE.getTime());
    const decisions = await persistent.evaluate(BASE);
    expect(decisions[0]?.pageDelivery).toBeNull();
    const actionInsert = capture.find((c) =>
      c.sql.includes("INSERT INTO meta.slo_enforcement_actions"),
    );
    expect(bound(actionInsert, "paged")).toBe(false);
  });

  it("does not call the deliverer for a decision with no page", async () => {
    const capture: Captured = [];
    let calls = 0;
    const { persistent, clock } = withDeliverer(capture, async () => {
      calls += 1;
      return { deliveredChannels: 1 };
    });
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    clock.advance(60_000);
    burst(persistent, 25, clock.nowMs());
    const ongoing = await persistent.evaluate(clock.now());
    expect(ongoing[0]?.kind).toBe("breach_ongoing");
    expect(ongoing[0]?.pageDelivery).toBeNull();
    expect(calls).toBe(1);
  });

  it("releases the recorded kill switch on recovery through the store, by default", async () => {
    const capture: Captured = [];
    const clock = new FixedClock(BASE);
    const persistent = buildPersistentSloEnforcementEngine(mockConnection(capture), {
      onDeclarationError: recordDeclarationError,
      alertPolicy: policy,
      systemActorUserId: SYSTEM_ACTOR,
      registrations: [
        {
          slo,
          category: "availability",
          tenantId: TENANT,
          rollback: { flagId: "ff_checkout01", safeValueJson: "false" },
        },
      ],
      clock,
    });
    burst(persistent, 25, BASE.getTime());
    await persistent.evaluate(BASE);
    clock.advance(2 * 3_600_000);
    const recovered = (await persistent.evaluate(clock.now()))[0];
    // The fake answers the load with no row, so the default releaser asked and found nothing active.
    expect(recovered).toMatchObject({ kind: "recovered", killSwitchRelease: "not_active" });
    expect(
      capture.some(
        (c) =>
          c.sql.includes("feature_flag_kill_switches") &&
          c.sql.includes("WHERE kill_switch_id = $1"),
      ),
    ).toBe(true);
  });
});

describe("buildPersistentSloEnforcementEngine — construction (ADR-0483)", () => {
  it("refuses at compile time to be built without a declaration-error sink", () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    // The persisting options extend the engine's, so the requirement reaches this builder too.
    // @ts-expect-error onDeclarationError is required
    const persistent = buildPersistentSloEnforcementEngine(mockConnection(capture), {
      alertPolicy: policy,
      systemActorUserId: SYSTEM_ACTOR,
      registrations: [{ slo, category: "availability", tenantId: TENANT }],
    });
    expect(persistent.engine.declaredSeverities.length).toBeGreaterThan(0);
  });
});

describe("incidentRegrader (ADR-0486)", () => {
  it("writes under the revision it just read, since an automated writer holds none of its own", async () => {
    const { INCIDENT_COLUMN_NAMES, incidentRowValues } =
      await import("@crossengin/incident-response-runtime-pg");
    const { IncidentRecordSchema } = await import("@crossengin/incident-response");
    const { incidentRegrader } = await import("./persisting-engine.js");
    const record = IncidentRecordSchema.parse({
      id: "INC-2026-0031",
      title: "SLO burn",
      severity: "sev3",
      category: "availability",
      status: "declared",
      declaredAt: BASE.toISOString(),
      declaredBy: SYSTEM_ACTOR,
      timeline: [
        {
          occurredAt: BASE.toISOString(),
          actorUserId: SYSTEM_ACTOR,
          kind: "declared",
          message: "x",
        },
      ],
    });
    const values = incidentRowValues(record, 5, BASE.toISOString());
    const row: Record<string, unknown> = {};
    INCIDENT_COLUMN_NAMES.forEach((c, i) => {
      row[c] = values[i];
    });
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const conn = mockConnection(capture);
    vi.mocked(conn.query).mockImplementation((async (sql: string, params?: readonly unknown[]) => {
      capture.push({ sql, params });
      return sql.includes("WHERE incident_id = $1") && !sql.startsWith("UPDATE")
        ? { rows: [row], rowCount: 1 }
        : { rows: [], rowCount: 1 };
    }) as PgConnection["query"]);
    await incidentRegrader(conn).regrade("INC-2026-0031", {
      severity: "sev2",
      reason: "escalated",
      actorUserId: SYSTEM_ACTOR,
      at: BASE.toISOString(),
    });
    const update = capture.find((c) => c.sql.includes("UPDATE meta.incidents"));
    expect(update?.params?.at(-1)).toBe(5);
  });
});
