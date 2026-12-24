import type { IncomingRequest } from "@crossengin/api-gateway";
import type { OpaqueTokenLookup, PrincipalResolver } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  AGENT_STATUS_TRANSITIONS,
  AGENT_STATUSES,
  AgentDirectory,
  agentTokenDigest,
  mintAgentToken,
  parseAgentToken,
  PostgresAgentStore,
  withAgentCredentials,
  type AgentRecord,
  type AgentRowSource,
} from "./agent-identity.js";

const TENANT = "0190a000-0000-7000-8000-000000000001";
const AGENT = "0190a000-0000-7000-8000-0000000000a1";
const REQ = {} as IncomingRequest;

function record(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: AGENT,
    tenantId: TENANT,
    name: "bill-reader",
    description: null,
    primaryRole: "ap_clerk",
    secondaryRoles: [],
    automaticWrites: ["Bill.create"],
    status: "active",
    tokenIssuedAt: "2026-12-01T00:00:00.000Z",
    createdBy: "0190a000-0000-7000-8000-0000000000b1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    updatedBy: null,
    task: { instructions: null, runEveryMinutes: null, maxStepsPerRun: 12, monthlyBudgetUsd: 5 },
    ...over,
  };
}

function source(rec: AgentRecord | null, digest: string): AgentRowSource & { calls: number } {
  const s = {
    calls: 0,
    async getWithDigest() {
      s.calls += 1;
      return rec === null ? null : { record: rec, tokenSha256: digest };
    },
  };
  return s;
}

describe("agent tokens", () => {
  it("names the tenant and the agent, and parses back", () => {
    const { token, sha256 } = mintAgentToken(TENANT, AGENT);
    expect(token.startsWith(`cea_${TENANT}_${AGENT}_`)).toBe(true);
    expect(parseAgentToken(token)).toEqual({ tenantId: TENANT, agentId: AGENT });
    expect(sha256).toBe(agentTokenDigest(token));
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("mints a different secret every time", () => {
    expect(mintAgentToken(TENANT, AGENT).token).not.toBe(mintAgentToken(TENANT, AGENT).token);
  });

  it("refuses anything that is not a well-formed agent token", () => {
    for (const t of [
      "",
      "cea_",
      `cea_${TENANT}_${AGENT}`,
      `ce_${TENANT}_${AGENT}_${"a".repeat(43)}`,
      "devkey",
    ]) {
      expect(parseAgentToken(t)).toBeNull();
    }
  });

  it("revoked is terminal and every other status can reach it", () => {
    expect(AGENT_STATUS_TRANSITIONS.revoked).toEqual([]);
    for (const s of AGENT_STATUSES.filter((x) => x !== "revoked")) {
      expect(AGENT_STATUS_TRANSITIONS[s]).toContain("revoked");
    }
  });
});

describe("AgentDirectory", () => {
  it("authenticates the active agent its token names", async () => {
    const { token, sha256 } = mintAgentToken(TENANT, AGENT);
    const dir = new AgentDirectory(source(record(), sha256));
    const policy = await dir.authenticate(token);
    expect(policy?.agentId).toBe(AGENT);
    expect(policy?.roles).toEqual(["ap_clerk"]);
    expect([...(policy?.automaticWrites ?? [])]).toEqual(["Bill.create"]);
  });

  it("refuses a token whose secret is wrong, even for a real agent", async () => {
    const real = mintAgentToken(TENANT, AGENT);
    const other = mintAgentToken(TENANT, AGENT);
    const dir = new AgentDirectory(source(record(), real.sha256));
    expect(await dir.authenticate(other.token)).toBeNull();
  });

  it("refuses a suspended or revoked agent", async () => {
    for (const status of ["suspended", "revoked"] as const) {
      const { token, sha256 } = mintAgentToken(TENANT, AGENT);
      const dir = new AgentDirectory(source(record({ status }), sha256));
      expect(await dir.authenticate(token)).toBeNull();
      expect(await dir.policy(TENANT, AGENT)).toBeNull();
    }
  });

  it("caches within the ttl and asks again after forget", async () => {
    const { token, sha256 } = mintAgentToken(TENANT, AGENT);
    const src = source(record(), sha256);
    const dir = new AgentDirectory(src, { ttlMs: 60_000, now: () => 0 });
    await dir.authenticate(token);
    await dir.policy(TENANT, AGENT);
    expect(src.calls).toBe(1);
    dir.forget(TENANT, AGENT);
    await dir.policy(TENANT, AGENT);
    expect(src.calls).toBe(2);
  });

  it("does not cache a read that failed, and propagates it", async () => {
    let fail = true;
    const dir = new AgentDirectory({
      async getWithDigest() {
        if (fail) throw new Error("down");
        return null;
      },
    });
    await expect(dir.policy(TENANT, AGENT)).rejects.toThrow("down");
    fail = false;
    expect(await dir.policy(TENANT, AGENT)).toBeNull();
  });
});

describe("withAgentCredentials", () => {
  const base = {
    principalResolver: { resolve: async () => null } as PrincipalResolver,
    opaqueTokenLookup: {
      lookup: async (_r: IncomingRequest, t: string) =>
        t === "devkey" ? { principalRef: "devkey", scopes: ["erp_admin"], tenantId: TENANT } : null,
    } as OpaqueTokenLookup,
    principalRoles: () => ({ primaryRole: "x" }),
  };

  it("resolves an agent token to an agent principal carrying its roles", async () => {
    const { token, sha256 } = mintAgentToken(TENANT, AGENT);
    const wired = withAgentCredentials(base, new AgentDirectory(source(record(), sha256)));
    const found = await wired.opaqueTokenLookup.lookup(REQ, token);
    expect(found).toMatchObject({ scopes: ["ap_clerk"], tenantId: TENANT });
    const principal = await wired.principalResolver.resolve({
      principalRef: found!.principalRef,
      scopes: found!.scopes,
      tenantId: found!.tenantId,
      authScheme: "api_key_header",
    });
    expect(principal).toMatchObject({
      principalId: AGENT,
      principalKind: "agent",
      tenantId: TENANT,
    });
  });

  it("never lets a cea_ value fall through to the api-key specs", async () => {
    let asked = false;
    const wired = withAgentCredentials(
      {
        ...base,
        opaqueTokenLookup: {
          lookup: async (_r: IncomingRequest, _t: string) => {
            asked = true;
            return { principalRef: "x", scopes: [], tenantId: TENANT };
          },
        },
      },
      new AgentDirectory(source(null, "0".repeat(64))),
    );
    expect(
      await wired.opaqueTokenLookup.lookup(REQ, mintAgentToken(TENANT, AGENT).token),
    ).toBeNull();
    expect(asked).toBe(false);
  });

  it("leaves every other credential to the wiring it decorates", async () => {
    const wired = withAgentCredentials(base, new AgentDirectory(source(null, "0".repeat(64))));
    expect(await wired.opaqueTokenLookup.lookup(REQ, "devkey")).toMatchObject({
      principalRef: "devkey",
    });
  });
});

describe("PostgresAgentStore", () => {
  function conn(rows: Record<string, unknown>[]): {
    calls: { sql: string; params: unknown[] }[];
    conn: never;
  } {
    const calls: { sql: string; params: unknown[] }[] = [];
    const c = {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        return { rows: sql.includes("set_config") ? [] : rows, rowCount: rows.length };
      },
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(c);
      },
    };
    return { calls, conn: c as never };
  }

  const row = {
    id: AGENT,
    tenant_id: TENANT,
    name: "bill-reader",
    description: null,
    primary_role: "ap_clerk",
    secondary_roles: [],
    automatic_writes: ["Bill.create"],
    status: "active",
    token_sha256: "a".repeat(64),
    token_issued_at: new Date("2026-12-01T00:00:00Z"),
    created_by: "p",
    created_at: new Date("2026-12-01T00:00:00Z"),
    updated_at: new Date("2026-12-01T00:00:00Z"),
    updated_by: null,
    instructions: null,
    run_every_minutes: null,
    max_steps_per_run: 12,
    monthly_budget_usd: "5.00",
  };

  it("reads under the tenant's own context", async () => {
    const { calls, conn: c } = conn([row]);
    const store = new PostgresAgentStore(c, { onUnreadable: () => undefined });
    const got = await store.getWithDigest(TENANT, AGENT);
    expect(got?.tokenSha256).toBe("a".repeat(64));
    expect(calls[0]?.sql).toContain("set_config");
    expect(calls[1]?.params).toEqual([TENANT, AGENT]);
  });

  it("reports an unreadable row and keeps the rest of the list", async () => {
    const reported: string[] = [];
    const { conn: c } = conn([row, { ...row, id: "bad", status: "rogue" }]);
    const store = new PostgresAgentStore(c, {
      onUnreadable: (r) => reported.push(r.identity ?? ""),
    });
    const list = await store.list(TENANT);
    expect(list.map((a) => a.id)).toEqual([AGENT]);
    expect(reported).toEqual(["bad"]);
  });

  it("moves a status only from the statuses it names, in the statement", async () => {
    const { calls, conn: c } = conn([{ ...row, status: "suspended" }]);
    const store = new PostgresAgentStore(c, { onUnreadable: () => undefined });
    await store.setStatus(TENANT, AGENT, "suspended", ["active"], "p");
    const update = calls.find((x) => x.sql.startsWith("UPDATE"));
    expect(update?.sql).toContain("status = ANY($5::text[])");
    expect(update?.params).toEqual([TENANT, AGENT, "suspended", "p", ["active"]]);
  });

  it("refuses an invalid schema identifier", () => {
    expect(
      () =>
        new PostgresAgentStore(conn([]).conn, { schema: "x;drop", onUnreadable: () => undefined }),
    ).toThrow();
  });
});
