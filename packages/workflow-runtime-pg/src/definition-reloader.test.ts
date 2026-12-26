import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import type { WorkflowDefinition } from "@crossengin/workflow-engine";
import { describe, expect, it } from "vitest";

import { WorkflowDefinitionReloader } from "./definition-reloader.js";
import { DEFINITION_FINGERPRINT_FUNCTION } from "./due-work-probe.js";

const T = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function def(id: string, status: string, tenantId: string | null = null): WorkflowDefinition {
  return { id, status, tenantId } as unknown as WorkflowDefinition;
}

/** A connection answering the fingerprint function from a mutable map and the tenant list. */
function fakeConn(state: { prints: Map<string | null, string>; tenants: string[] }): PgConnection {
  const conn: PgConnection = {
    query: (async (sql: string): Promise<PgQueryResult> => {
      if (sql.includes(DEFINITION_FINGERPRINT_FUNCTION)) {
        const rows = [...state.prints].map(([tenant_id, fingerprint]) => ({
          tenant_id,
          fingerprint,
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes(".tenants")) {
        const rows = state.tenants.map((id) => ({ id }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    transaction: (async <R>(fn: (tx: PgConnection) => Promise<R>): Promise<R> =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

function fakeStore(byScope: Map<string | null, WorkflowDefinition[]>, reads: (string | null)[]) {
  return {
    loadEngineDefinitions: async (o: { tenantId?: string | null }) => {
      const scope = o.tenantId ?? null;
      reads.push(scope);
      return new Map((byScope.get(scope) ?? []).map((d) => [d.id, d] as const));
    },
  };
}

describe("WorkflowDefinitionReloader (ADR-0623)", () => {
  it("re-reads only the scopes whose fingerprint moved, and publishes into the engine's map in place", async () => {
    const state = {
      prints: new Map<string | null, string>([
        [T(1), "a"],
        [T(2), "b"],
      ]),
      tenants: [],
    };
    const byScope = new Map<string | null, WorkflowDefinition[]>([
      [T(1), [def("wfd_one00001", "published", T(1))]],
      [T(2), [def("wfd_two00001", "published", T(2))]],
    ]);
    const reads: (string | null)[] = [];
    const target = new Map<string, WorkflowDefinition>([
      ["wfd_one00001", def("wfd_one00001", "published", T(1))],
      ["wfd_two00001", def("wfd_two00001", "published", T(2))],
    ]);
    const reported: unknown[] = [];
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: fakeStore(byScope, reads),
      target,
      fingerprints: true,
      onUnreadable: () => undefined,
      onReloaded: (r) => reported.push(r),
      onError: (e) => {
        throw e;
      },
    });
    await reloader.baseline();
    expect((await reloader.reloadOnce())?.scopesRead).toBe(0); // nothing moved: nothing read
    expect(reads).toEqual([]);

    // Tenant 2 publishes a second definition after boot.
    byScope.set(T(2), [
      def("wfd_two00001", "published", T(2)),
      def("wfd_two00002", "published", T(2)),
    ]);
    state.prints.set(T(2), "b2");
    const report = await reloader.reloadOnce();
    expect(reads).toEqual([T(2)]);
    expect(report?.added).toEqual(["wfd_two00002"]);
    expect(target.has("wfd_two00002")).toBe(true);
    expect(reported).toHaveLength(1);
  });

  it("replaces an entry whose status changed, and removes one its own scope no longer returns (ADR-0632)", async () => {
    const state = { prints: new Map<string | null, string>([[null, "p"]]), tenants: [] };
    const byScope = new Map<string | null, WorkflowDefinition[]>([
      [null, [def("wfd_plat0001", "in_review"), def("wfd_gone0001", "deprecated")]],
    ]);
    const target = new Map<string, WorkflowDefinition>([
      ["wfd_plat0001", def("wfd_plat0001", "in_review")],
      ["wfd_gone0001", def("wfd_gone0001", "deprecated")],
    ]);
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: fakeStore(byScope, []),
      target,
      fingerprints: true,
      onUnreadable: () => undefined,
      onError: (e) => {
        throw e;
      },
    });
    await reloader.baseline();
    byScope.set(null, [def("wfd_plat0001", "published")]);
    state.prints.set(null, "p2");
    const report = await reloader.reloadOnce();
    expect(report?.replaced).toEqual(["wfd_plat0001"]);
    expect(report?.removed).toEqual(["wfd_gone0001"]);
    expect((target.get("wfd_plat0001") as unknown as { status: string }).status).toBe("published");
    expect(target.has("wfd_gone0001")).toBe(false);
  });

  it("a tenant's read is no evidence about a platform definition, which it also returns", async () => {
    const state = {
      prints: new Map<string | null, string>([
        [null, "p"],
        [T(1), "a"],
      ]),
      tenants: [],
    };
    // The tenant read below omits the platform row (as a fake can); it must still not remove it.
    const byScope = new Map<string | null, WorkflowDefinition[]>([
      [null, [def("wfd_plat0001", "published")]],
      [T(1), [def("wfd_one00002", "published", T(1))]],
    ]);
    const target = new Map<string, WorkflowDefinition>([
      ["wfd_plat0001", def("wfd_plat0001", "published")],
      ["wfd_one00001", def("wfd_one00001", "published", T(1))],
    ]);
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: fakeStore(byScope, []),
      target,
      fingerprints: true,
      onUnreadable: () => undefined,
      onError: (e) => {
        throw e;
      },
    });
    await reloader.baseline();
    state.prints.set(T(1), "a2");
    const report = await reloader.reloadOnce();
    expect(report?.added).toEqual(["wfd_one00002"]);
    expect(report?.removed).toEqual(["wfd_one00001"]);
    expect(target.has("wfd_plat0001")).toBe(true);
  });

  it("a scope whose every definition was deleted has no fingerprint row, and is read once to remove them", async () => {
    const state = {
      prints: new Map<string | null, string>([[T(1), "a"]]),
      tenants: [],
    };
    const byScope = new Map<string | null, WorkflowDefinition[]>([
      [T(1), [def("wfd_one00001", "published", T(1))]],
    ]);
    const reads: (string | null)[] = [];
    const target = new Map<string, WorkflowDefinition>([
      ["wfd_one00001", def("wfd_one00001", "published", T(1))],
    ]);
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: fakeStore(byScope, reads),
      target,
      fingerprints: true,
      onUnreadable: () => undefined,
      onError: (e) => {
        throw e;
      },
    });
    await reloader.baseline();
    byScope.delete(T(1));
    state.prints.delete(T(1));
    const report = await reloader.reloadOnce();
    expect(reads).toEqual([T(1)]);
    expect(report?.removed).toEqual(["wfd_one00001"]);
    expect(target.size).toBe(0);
    // Nothing held, nothing printed: the next pass reads nothing.
    expect((await reloader.reloadOnce())?.scopesRead).toBe(0);
  });

  it("keeps a definition whose row is present and unreadable, at its last readable version", async () => {
    const state = { prints: new Map<string | null, string>([[T(1), "a"]]), tenants: [] };
    const target = new Map<string, WorkflowDefinition>([
      ["wfd_one00001", def("wfd_one00001", "published", T(1))],
    ]);
    const unreadable: (string | null)[] = [];
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: {
        loadEngineDefinitions: async (o: {
          tenantId?: string | null;
          onUnreadable: (row: { identity: string | null; detail: string }) => void;
        }) => {
          o.onUnreadable({ identity: "wfd_one00001", detail: "states: Required" });
          return new Map<string, WorkflowDefinition>();
        },
      },
      target,
      fingerprints: true,
      onUnreadable: (row) => unreadable.push(row.identity),
      onError: (e) => {
        throw e;
      },
    });
    await reloader.baseline();
    state.prints.set(T(1), "a2");
    const report = await reloader.reloadOnce();
    expect(report?.removed).toEqual([]);
    expect(unreadable).toEqual(["wfd_one00001"]);
    expect(target.has("wfd_one00001")).toBe(true);
  });

  it("without the fingerprint function, removes a definition whose tenant is no longer enumerable", async () => {
    const state = { prints: new Map<string | null, string>(), tenants: [T(1)] };
    const target = new Map<string, WorkflowDefinition>([
      ["wfd_one00001", def("wfd_one00001", "published", T(1))],
      ["wfd_dead0001", def("wfd_dead0001", "published", T(9))],
    ]);
    const byScope = new Map<string | null, WorkflowDefinition[]>([
      [T(1), [def("wfd_one00001", "published", T(1))]],
    ]);
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: fakeStore(byScope, []),
      target,
      fingerprints: false,
      onUnreadable: () => undefined,
      onError: (e) => {
        throw e;
      },
    });
    const report = await reloader.reloadOnce();
    expect(report?.removed).toEqual(["wfd_dead0001"]);
    expect([...target.keys()]).toEqual(["wfd_one00001"]);
  });

  it("without the fingerprint function re-reads every scope each pass", async () => {
    const state = { prints: new Map<string | null, string>(), tenants: [T(1), T(2)] };
    const reads: (string | null)[] = [];
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: fakeStore(new Map(), reads),
      target: new Map(),
      fingerprints: false,
      onUnreadable: () => undefined,
      onError: (e) => {
        throw e;
      },
    });
    const report = await reloader.reloadOnce();
    expect(report?.mode).toBe("full");
    expect(reads).toEqual([null, T(1), T(2)]);
  });

  it("reports a failed pass and keeps the old digests, so the scopes are read again next pass", async () => {
    const state = { prints: new Map<string | null, string>([[T(1), "a"]]), tenants: [] };
    const reads: (string | null)[] = [];
    let fail = true;
    const errors: unknown[] = [];
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn(state),
      store: {
        loadEngineDefinitions: async (o: { tenantId?: string | null }) => {
          reads.push(o.tenantId ?? null);
          if (fail) throw new Error("connection reset");
          return new Map();
        },
      },
      target: new Map(),
      fingerprints: true,
      onUnreadable: () => undefined,
      onError: (e) => errors.push(e),
    });
    await reloader.baseline();
    state.prints.set(T(1), "a2");
    expect(await reloader.reloadOnce()).toBeNull();
    expect(errors).toHaveLength(1);
    fail = false;
    await reloader.reloadOnce();
    expect(reads).toEqual([T(1), T(1)]);
  });

  it("refuses an interval under a second", () => {
    const reloader = new WorkflowDefinitionReloader({
      conn: fakeConn({ prints: new Map(), tenants: [] }),
      store: fakeStore(new Map(), []),
      target: new Map(),
      fingerprints: false,
      onUnreadable: () => undefined,
      onError: () => undefined,
    });
    expect(() => reloader.start(10)).toThrow(/at least 1000/);
  });
});
