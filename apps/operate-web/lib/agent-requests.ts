// The agent requests inbox's contract with `/v1/approvals` (ADR-0502). An agent files what it may
// not do on its own; a person whose own roles allow it approves (the server then runs it as that
// person) or rejects. Which requests a person sees, which field values are withheld from them and
// whether they may approve are all the server's answers — this module holds no copy of the rule.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export type AgentRequestStatus =
  | "pending"
  | "approved"
  | "failed"
  | "rejected"
  | "withdrawn"
  | "expired";

export interface AgentRequest {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string | null;
  readonly runId: string | null;
  readonly operationId: string;
  readonly entity: string;
  readonly action: "create" | "update" | "delete" | "transition";
  readonly transition: string | null;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  /** Body fields whose value this viewer may not read; the body carries a placeholder for each. */
  readonly withheld: readonly string[];
  readonly rationale: string;
  readonly status: AgentRequestStatus;
  readonly expiresAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly resultStatus: number | null;
  readonly resultError: string | null;
  readonly resultRecordId: string | null;
  readonly createdAt: string;
  readonly mayApprove: boolean;
  readonly mayReject: boolean;
}

const BASE = "/api/v1/approvals";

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

export async function listAgentRequests(
  view: "pending" | "decided",
): Promise<readonly AgentRequest[]> {
  return (await call<{ data: AgentRequest[] }>("GET", `${BASE}?view=${view}`)).data;
}

export interface DecideResult {
  readonly proposal: AgentRequest;
  readonly outcome?: "approved" | "failed";
  readonly refusal?: { readonly code: string; readonly detail: string | null };
}

export function approveAgentRequest(id: string, note: string): Promise<DecideResult> {
  return call(
    "POST",
    `${BASE}/${encodeURIComponent(id)}/approve`,
    note.trim() === "" ? {} : { note: note.trim() },
  );
}

export function rejectAgentRequest(id: string, note: string): Promise<DecideResult> {
  return call(
    "POST",
    `${BASE}/${encodeURIComponent(id)}/reject`,
    note.trim() === "" ? {} : { note: note.trim() },
  );
}

/** One line naming what the agent asked for, in the record type's own label. */
export function describeRequest(
  r: Pick<AgentRequest, "action" | "transition" | "params">,
  label: string,
): string {
  const id = r.params["id"];
  switch (r.action) {
    case "create":
      return tr("agentRequests.create", { label });
    case "update":
      return tr("agentRequests.change", { label, id: id ?? "" }).trim();
    case "delete":
      return tr("agentRequests.delete", { label, id: id ?? "" }).trim();
    case "transition":
      return `${r.transition ?? "move"} ${label} ${id ?? ""}`.trim();
  }
}

/** A value as one short line, for the proposed-fields table. */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}
