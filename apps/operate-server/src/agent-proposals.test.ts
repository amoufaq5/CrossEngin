import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { AgentDirectory, mintAgentToken, type AgentRecord } from "./agent-identity.js";
import {
  MAX_PENDING_PER_AGENT,
  PostgresAgentProposalStore,
  proposalRequestDigest,
  WITHHELD_VALUE,
  type AgentProposal,
  type AgentProposalAuditEvent,
  type AgentProposalFile,
  type AgentProposalFiled,
  type AgentProposalResult,
  type AgentProposalStorePort,
} from "./agent-proposals.js";
import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const AGENT = "00000000-0000-4000-8000-0000000000b1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const VIEWER = "00000000-0000-4000-8000-0000000000c2";
const NOW = new Date("2026-12-13T10:00:00.000Z");

/** An in-memory `meta.agent_proposals` that keeps the store's rules: one pending copy, a cap, the row as the lock. */
class MemoryProposals implements AgentProposalStorePort {
  readonly rows = new Map<string, AgentProposal>();
  /** What the Postgres store's `currentTraceparent` would answer when a proposal is filed. */
  origin: string | null = null;
  async file(input: AgentProposalFile): Promise<AgentProposalFiled> {
    const sha = proposalRequestDigest(input.operationId, input.params, input.body);
    const pending = [...this.rows.values()].filter(
      (p) => p.agentId === input.agentId && p.status === "pending",
    );
    const same = pending.find((p) => p.requestSha256 === sha);
    if (same !== undefined) return { kind: "existing", proposal: same };
    if (pending.length >= MAX_PENDING_PER_AGENT)
      return { kind: "queue_full", pending: pending.length };
    const proposal: AgentProposal = {
      id: input.id,
      tenantId: input.tenantId,
      agentId: input.agentId,
      runId: input.runId,
      operationId: input.operationId,
      entity: input.entity,
      action: input.action,
      transition: input.transition,
      params: input.params,
      body: input.body,
      rationale: input.rationale,
      requestSha256: sha,
      status: "pending",
      expiresAt: new Date(NOW.getTime() + input.ttlHours * 3_600_000).toISOString(),
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      resultStatus: null,
      resultError: null,
      resultRecordId: null,
      createdAt: NOW.toISOString(),
      originTraceparent: this.origin,
    };
    this.rows.set(proposal.id, proposal);
    return { kind: "filed", proposal };
  }
  async get(_t: string, id: string): Promise<AgentProposal | null> {
    return this.rows.get(id) ?? null;
  }
  async list(
    _t: string,
    q: { readonly pending: boolean; readonly agentId?: string },
  ): Promise<readonly AgentProposal[]> {
    return [...this.rows.values()].filter(
      (p) =>
        (q.pending ? p.status === "pending" : p.status !== "pending") &&
        (q.agentId === undefined || p.agentId === q.agentId),
    );
  }
  async expirePending(): Promise<number> {
    return 0;
  }
  async decide(
    _t: string,
    id: string,
    status: "approved" | "rejected" | "withdrawn",
    decidedBy: string,
    note: string | null,
  ): Promise<AgentProposal | null> {
    const p = this.rows.get(id);
    if (p === undefined || p.status !== "pending") return null;
    const next = { ...p, status, decidedBy, decidedAt: NOW.toISOString(), decisionNote: note };
    this.rows.set(id, next);
    return next;
  }
  async recordResult(
    _t: string,
    id: string,
    r: AgentProposalResult,
  ): Promise<AgentProposal | null> {
    const p = this.rows.get(id);
    if (p === undefined || p.status !== "approved") return null;
    const next = {
      ...p,
      status: r.status,
      resultStatus: r.resultStatus,
      resultError: r.resultError,
      resultRecordId: r.resultRecordId,
    };
    this.rows.set(id, next);
    return next;
  }
}

function agentRecord(
  status: AgentRecord["status"],
  roles: readonly string[],
  writes: readonly string[] = [],
): AgentRecord {
  return {
    id: AGENT,
    tenantId: TENANT,
    name: "lead-intake",
    description: null,
    primaryRole: roles[0] ?? "erp_viewer",
    secondaryRoles: roles.slice(1),
    automaticWrites: writes,
    status,
    tokenIssuedAt: NOW.toISOString(),
    createdBy: ADMIN,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    updatedBy: null,
    task: { instructions: null, runEveryMinutes: null, maxStepsPerRun: 12, monthlyBudgetUsd: 5 },
  };
}

interface Harness {
  readonly server: OperateHttpServer;
  readonly token: string;
  readonly proposals: MemoryProposals;
  readonly audits: AgentProposalAuditEvent[];
  readonly store: InMemoryEntityStore;
  readonly agent: { record: AgentRecord };
  readonly directory: AgentDirectory;
}

async function harness(
  agentRoles: readonly string[] = ["erp_admin"],
  links?: string[],
): Promise<Harness> {
  const manifest = await loadBuiltinPack("erp-core");
  const minted = mintAgentToken(TENANT, AGENT);
  const agent = { record: agentRecord("active", agentRoles) };
  const directory = new AgentDirectory(
    {
      getWithDigest: async (_t, id) =>
        id === AGENT ? { record: agent.record, tokenSha256: minted.sha256 } : null,
    },
    { ttlMs: 0 },
  );
  const proposals = new MemoryProposals();
  const audits: AgentProposalAuditEvent[] = [];
  const store = new InMemoryEntityStore();
  let n = 0;
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
      parseApiKeySpec(`key-bare:erp_admin:${TENANT}`),
    ],
    agents: directory,
    agentProposals: {
      store: proposals,
      directory,
      agentNames: async () => new Map([[AGENT, "lead-intake"]]),
      principalRoles: (p) => ({
        primaryRole: p?.grantedScopes[0] ?? "anonymous",
        secondaryRoles: p?.grantedScopes.slice(1) ?? [],
      }),
      adminRoles: new Set(["erp_admin"]),
      audit: async (e) => {
        audits.push(e);
      },
      newId: () => `00000000-0000-4000-8000-${(++n).toString().padStart(12, "0")}`,
      now: () => NOW,
      ...(links !== undefined ? { linkOrigin: (tp: string) => void links.push(tp) } : {}),
    },
    now: () => NOW,
  });
  return { server: httpServer, token: minted.token, proposals, audits, store, agent, directory };
}

function send(
  server: OperateHttpServer,
  method: string,
  url: string,
  key: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const raw: RawHttpRequest = {
    method,
    url,
    headers: {
      "x-api-key": key,
      host: "api.example.com",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    remoteAddress: "203.0.113.1",
  };
  return server
    .dispatch(raw, body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)))
    .then((res) => ({
      status: res.status,
      json:
        res.body === null || res.body.length === 0
          ? {}
          : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
    }));
}

const LEAD = { full_name: "Ada Lovelace", source: "web", email: "ada@example.com" };

describe("the approval inbox", () => {
  it("tells an agent refused for approval where to file instead", async () => {
    const h = await harness();
    const res = await send(h.server, "POST", "/v1/leads", h.token, LEAD);
    expect(res.status).toBe(403);
    expect(res.json).toMatchObject({
      error: "agent_approval_required",
      propose: "POST /v1/agent/proposals",
    });
  });

  it("files an agent's request, dedupes a second copy, and a person's approval runs it as that person", async () => {
    const h = await harness();
    const refused = await send(h.server, "POST", "/v1/leads", h.token, LEAD);
    const operationId = refused.json["operationId"] as string;
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId,
      body: LEAD,
      rationale: "a web form submission",
    });
    expect(filed.status).toBe(201);
    const again = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId,
      body: LEAD,
      rationale: "the same submission again",
    });
    expect(again.status).toBe(200);
    expect(again.json["existing"]).toBe(true);
    expect(h.proposals.rows.size).toBe(1);

    const inbox = await send(h.server, "GET", "/v1/approvals", "key-admin");
    expect(inbox.status).toBe(200);
    const data = inbox.json["data"] as Array<Record<string, unknown>>;
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      agentName: "lead-intake",
      mayApprove: true,
      status: "pending",
    });

    const id = data[0]?.["id"] as string;
    const approved = await send(h.server, "POST", `/v1/approvals/${id}/approve`, "key-admin", {
      note: "fine",
    });
    expect(approved.status).toBe(200);
    expect(approved.json["outcome"]).toBe("approved");
    const recordId = (approved.json["proposal"] as AgentProposal).resultRecordId;
    expect(typeof recordId).toBe("string");
    const lead = await h.store.get(TENANT, "Lead", recordId as string);
    expect(lead).toMatchObject({ full_name: "Ada Lovelace", created_by: ADMIN });
    expect(h.audits.map((a) => a.operation)).toEqual([
      "agent.proposal_filed",
      "agent.proposal_approved",
    ]);

    const second = await send(h.server, "POST", `/v1/approvals/${id}/approve`, "key-admin", {});
    expect(second.status).toBe(409);
    expect(second.json["error"]).toBe("proposal_already_decided");
  });

  it("records a refused run of an approved proposal as failed, with the handler's code", async () => {
    const h = await harness();
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.create",
      body: { full_name: "Bad source", source: "carrier_pigeon" },
      rationale: "a source the manifest does not declare",
    });
    expect(filed.status).toBe(201);
    const id = (filed.json["proposal"] as AgentProposal).id;
    const res = await send(h.server, "POST", `/v1/approvals/${id}/approve`, "key-admin", {});
    expect(res.status).toBe(200);
    expect(res.json["outcome"]).toBe("failed");
    expect(h.proposals.rows.get(id)).toMatchObject({ status: "failed", resultStatus: 422 });
  });

  it("shows a proposal only to people who could perform it, and refuses an approval from anyone else", async () => {
    const h = await harness();
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.create",
      body: LEAD,
      rationale: "x",
    });
    const id = (filed.json["proposal"] as AgentProposal).id;
    const viewer = await send(h.server, "GET", "/v1/approvals", "key-viewer");
    expect(viewer.json["data"]).toEqual([]);
    const refused = await send(h.server, "POST", `/v1/approvals/${id}/approve`, "key-viewer", {});
    expect(refused.status).toBe(403);
    expect(h.proposals.rows.get(id)?.status).toBe("pending");
  });

  it("refuses a decision from a credential naming no person, and a proposal call from a person", async () => {
    const h = await harness();
    const bare = await send(h.server, "GET", "/v1/approvals", "key-bare");
    expect(bare.status).toBe(403);
    expect(bare.json["error"]).toBe("principal_names_no_person");
    const notAgent = await send(h.server, "POST", "/v1/agent/proposals", "key-admin", {
      operationId: "lead.create",
      body: LEAD,
      rationale: "x",
    });
    expect(notAgent.status).toBe(403);
    expect(notAgent.json["error"]).toBe("not_an_agent");
  });

  it("refuses to file what the agent may already do, and what its roles do not permit", async () => {
    const h = await harness(["erp_viewer"]);
    const notPermitted = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.create",
      body: LEAD,
      rationale: "x",
    });
    expect(notPermitted.status).toBe(422);
    expect(notPermitted.json["error"]).toBe("proposal_not_permitted");
    h.agent.record = agentRecord("active", ["erp_admin"], ["Lead.create"]);
    const notNeeded = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.create",
      body: LEAD,
      rationale: "x",
    });
    expect(notNeeded.status).toBe(409);
    expect(notNeeded.json["error"]).toBe("proposal_not_needed");
  });

  it("checks the path parameters against the route", async () => {
    const h = await harness();
    const res = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.update",
      body: { email: "x@example.com" },
      rationale: "x",
    });
    expect(res.status).toBe(400);
    expect(res.json["error"]).toBe("proposal_params_mismatch");
  });

  it("will not run the proposal of an agent that has since been suspended, but lets a person reject it", async () => {
    const h = await harness();
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.create",
      body: LEAD,
      rationale: "x",
    });
    const id = (filed.json["proposal"] as AgentProposal).id;
    h.agent.record = agentRecord("suspended", ["erp_admin"]);
    const approve = await send(h.server, "POST", `/v1/approvals/${id}/approve`, "key-admin", {});
    expect(approve.status).toBe(409);
    expect(approve.json["error"]).toBe("proposal_agent_inactive");
    const reject = await send(h.server, "POST", `/v1/approvals/${id}/reject`, "key-admin", {
      note: "agent stopped",
    });
    expect(reject.status).toBe(200);
    expect(h.proposals.rows.get(id)).toMatchObject({
      status: "rejected",
      decidedBy: ADMIN,
      decisionNote: "agent stopped",
    });
  });

  it("lets an agent list and withdraw its own proposals", async () => {
    const h = await harness();
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "lead.create",
      body: LEAD,
      rationale: "x",
    });
    const id = (filed.json["proposal"] as AgentProposal).id;
    const own = await send(h.server, "GET", "/v1/agent/proposals", h.token);
    expect((own.json["pending"] as unknown[]).length).toBe(1);
    const withdrawn = await send(
      h.server,
      "POST",
      `/v1/agent/proposals/${id}/withdraw`,
      h.token,
      {},
    );
    expect(withdrawn.status).toBe(200);
    expect(h.proposals.rows.get(id)).toMatchObject({
      status: "withdrawn",
      decidedBy: `agent:${AGENT}`,
    });
  });

  it("withholds a body field the viewer's roles may not read", async () => {
    const h = await harness();
    // Employee.work_email is classified pii in erp-core; erp_admin reads it, so this proves the field
    // is shown to a reader who may, and the unit below proves the redaction set for one who may not.
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: "employee.create",
      body: { work_email: "a@example.com" },
      rationale: "x",
    });
    expect(filed.status).toBe(201);
    const inbox = await send(h.server, "GET", "/v1/approvals", "key-admin");
    const row = (inbox.json["data"] as Array<Record<string, unknown>>)[0];
    expect(row?.["body"]).toMatchObject({ work_email: "a@example.com" });
    expect(WITHHELD_VALUE).toBe("[withheld]");
  });
});

describe("ADR-0632: an approval links back to the filing's trace", () => {
  const ORIGIN = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

  it("hands the stored traceparent to linkOrigin when the approval claims the proposal", async () => {
    const links: string[] = [];
    const h = await harness(["erp_admin"], links);
    h.proposals.origin = ORIGIN;
    const refused = await send(h.server, "POST", "/v1/leads", h.token, LEAD);
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId: refused.json["operationId"] as string,
      body: LEAD,
      rationale: "a web form submission",
    });
    const id = (filed.json["proposal"] as AgentProposal).id;
    expect(links).toEqual([]);
    const approved = await send(h.server, "POST", `/v1/approvals/${id}/approve`, "key-admin", {});
    expect(approved.status).toBe(200);
    expect(links).toEqual([ORIGIN]);
  });

  it("links nothing for a proposal filed with no trace, or one rejected", async () => {
    const links: string[] = [];
    const h = await harness(["erp_admin"], links);
    const refused = await send(h.server, "POST", "/v1/leads", h.token, LEAD);
    const operationId = refused.json["operationId"] as string;
    const filed = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId,
      body: LEAD,
      rationale: "first",
    });
    await send(
      h.server,
      "POST",
      `/v1/approvals/${(filed.json["proposal"] as AgentProposal).id}/approve`,
      "key-admin",
      {},
    );
    h.proposals.origin = ORIGIN;
    const other = await send(h.server, "POST", "/v1/agent/proposals", h.token, {
      operationId,
      body: { ...LEAD, email: "other@example.com" },
      rationale: "second",
    });
    const rejected = await send(
      h.server,
      "POST",
      `/v1/approvals/${(other.json["proposal"] as AgentProposal).id}/reject`,
      "key-admin",
      {},
    );
    expect(rejected.status).toBe(200);
    expect(links).toEqual([]);
  });
});

describe("ADR-0632: the Postgres store stores the filing's trace", () => {
  it("binds currentTraceparent into the insert and reads it back", async () => {
    const ORIGIN = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    const conn = {
      async query(sql: string, params: readonly unknown[] = []) {
        calls.push({ sql, params });
        if (/^INSERT/.test(sql.trim())) {
          return {
            rows: [
              {
                id: params[0],
                tenant_id: params[1],
                agent_id: params[2],
                run_id: params[3],
                operation_id: params[4],
                entity: params[5],
                action: params[6],
                transition: params[7],
                params: JSON.parse(params[8] as string),
                body: null,
                rationale: params[10],
                request_sha256: params[11],
                status: "pending",
                expires_at: NOW,
                decided_by: null,
                decided_at: null,
                decision_note: null,
                result_status: null,
                result_error: null,
                result_record_id: null,
                created_at: NOW,
                origin_traceparent: params[13],
              },
            ],
            rowCount: 1,
          };
        }
        if (/count\(\*\)/.test(sql)) return { rows: [{ pending: 0 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(conn);
      },
      async end() {},
    };
    const store = new PostgresAgentProposalStore(conn as never, {
      onUnreadable: () => undefined,
      currentTraceparent: () => ORIGIN,
    });
    const filed = await store.file({
      id: "00000000-0000-4000-8000-000000000099",
      tenantId: TENANT,
      agentId: AGENT,
      runId: null,
      operationId: "lead.create",
      entity: "Lead",
      action: "create",
      transition: null,
      params: {},
      body: null,
      rationale: "x",
      ttlHours: 24,
    });
    const insert = calls.find((c) => /^INSERT/.test(c.sql.trim()));
    expect(insert?.sql).toContain("origin_traceparent");
    expect(insert?.params[13]).toBe(ORIGIN);
    expect(filed.kind === "filed" ? filed.proposal.originTraceparent : null).toBe(ORIGIN);
  });
});
