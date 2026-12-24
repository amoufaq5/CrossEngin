// The agents console's contract with `/v1/admin/agents` (ADR-0501). Every request goes through this
// app's /api proxy, which turns the session cookie into the API's bearer token.
//
// The autonomy rule is the server's and is **not** restated here: what an agent may do alone comes
// back from the read route as a table, and a refused create or update comes back as a refusal code
// the catalog explains. The one vocabulary this module holds is the status machine, because the
// buttons have to exist before any record is loaded; `agents.test.ts` compares it against the
// server's source as text.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const AGENT_STATUSES = ["active", "suspended", "revoked"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** A mirror of the server's map, fenced in the test, so a button is offered only when it is legal. */
export const AGENT_STATUS_TRANSITIONS: Readonly<Record<AgentStatus, readonly AgentStatus[]>> = {
  active: ["suspended", "revoked"],
  suspended: ["active", "revoked"],
  revoked: [],
};

export interface Agent {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  readonly automaticWrites: readonly string[];
  readonly status: AgentStatus;
  readonly tokenIssuedAt: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly task: AgentTask;
}

/** What the agent is asked to do on its own, and the limits it runs inside (ADR-0502). */
export interface AgentTask {
  readonly instructions: string | null;
  readonly runEveryMinutes: number | null;
  readonly maxStepsPerRun: number;
  readonly monthlyBudgetUsd: number;
}

/** A mirror of the server's bounds, so the form refuses before the request does. */
export const AGENT_TASK_BOUNDS = {
  instructionsMaxChars: 8000,
  runEveryMinutes: { min: 15, max: 10_080 },
  maxStepsPerRun: { min: 1, max: 40 },
  monthlyBudgetUsd: { min: 0, max: 10_000 },
} as const;

export interface AgentRunAction {
  readonly step: number;
  readonly action: string;
  readonly entity: string | null;
  readonly recordId: string | null;
  readonly outcome: "done" | "proposed" | "refused" | "invalid";
  readonly code: string | null;
}

export interface AgentRun {
  readonly id: string;
  readonly agentId: string;
  readonly trigger: "schedule" | "manual";
  readonly requestedBy: string | null;
  readonly status: "running" | "completed" | "stopped" | "failed";
  readonly stopReason: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly steps: number;
  readonly writes: number;
  readonly proposals: number;
  readonly costUsd: number;
  readonly summary: string | null;
  readonly actions: readonly AgentRunAction[];
}

export type AgentAutonomyLevel = "automatic" | "approval" | "person_only";

export interface AgentAutonomyRow {
  readonly operationId: string;
  readonly entity: string | null;
  readonly action: string | null;
  readonly level: AgentAutonomyLevel;
}

export interface AgentPolicyInput {
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  readonly automaticWrites: readonly string[];
}

const BASE = "/api/v1/admin/agents";

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export async function listAgents(): Promise<readonly Agent[]> {
  return (await call<{ data: Agent[] }>("GET", BASE)).data;
}

export function getAgent(id: string): Promise<{ agent: Agent; autonomy: AgentAutonomyRow[] }> {
  return call("GET", `${BASE}/${encodeURIComponent(id)}`);
}

/** The token is in this response and nowhere else, ever. */
export function createAgent(
  body: AgentPolicyInput & { readonly name: string; readonly description: string | null },
): Promise<{ agent: Agent; token: string }> {
  return call("POST", BASE, body);
}

export function setAgentStatus(id: string, status: AgentStatus): Promise<{ agent: Agent }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/status`, { status });
}

export function setAgentPolicy(id: string, body: AgentPolicyInput): Promise<{ agent: Agent }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/policy`, body);
}

export function rotateAgentToken(id: string): Promise<{ agent: Agent; token: string }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/rotate-token`, {});
}

export function setAgentTask(
  id: string,
  task: AgentTask,
): Promise<{ agent: Agent; schedulerRunning: boolean }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/task`, task);
}

/** Starts a run and answers at once; the run list shows it finish. */
export function runAgent(id: string): Promise<{ run: AgentRun }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/run`, {});
}

export function listAgentRuns(
  id: string,
): Promise<{ data: readonly AgentRun[]; schedulerRunning: boolean }> {
  return call("GET", `${BASE}/${encodeURIComponent(id)}/runs`);
}

/** `Entity.create` / `Entity.update`, the only grants an agent may hold. */
export function grantKey(entity: string, action: "create" | "update"): string {
  return `${entity}.${action}`;
}

/** How many operations sit at each level, for a one-line summary of an agent's table. */
export function summariseAutonomy(
  rows: readonly AgentAutonomyRow[],
): Readonly<Record<AgentAutonomyLevel, number>> {
  const out: Record<AgentAutonomyLevel, number> = { automatic: 0, approval: 0, person_only: 0 };
  for (const r of rows) out[r.level] += 1;
  return out;
}
