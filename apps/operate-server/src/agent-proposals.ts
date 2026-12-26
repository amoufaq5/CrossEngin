import { createHash, randomUUID } from "node:crypto";

import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  computeClassifiedFieldRedaction,
  rbacCheck,
  type Operation,
  type Principal,
  type RoleDefinition,
  type RoleName,
  type SensitiveFieldPolicy,
} from "@crossengin/auth";
import { resolvedClassifiedFields, type Manifest } from "@crossengin/kernel";
import {
  isoInstant,
  readRows,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import type { ExtraGatewayRoute, RouteSpec } from "@crossengin/operate-runtime";
import { withTenantContext } from "@crossengin/operate-runtime-pg";
import { z } from "zod";

import { decideAgentAutonomy, type AgentOperation } from "./agent-autonomy.js";
import type { AgentPolicy } from "./agent-identity.js";
import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * The approval inbox (ADR-0502): where an agent asks a person to do something the autonomy rule
 * (ADR-0501) keeps from it, and where a person says yes or no.
 *
 * ## What is stored and what runs
 *
 * The **exact request** — operation id, path parameters and body — with the agent's reason. A person
 * approving it runs that request **as themselves**, through the very handler their own request would
 * reach (`operation-dispatch.ts`), so their roles, the write mask, the document locks, segregation of
 * duties and the audit row all apply to them. The approval is not a bypass: a person who could not
 * make the request cannot approve it, and an approval is refused before anything runs when their
 * roles do not permit the act. The write is the person's in the audit trail; the proposal row records
 * that an agent asked, and the approval's own audit row joins the two by request id.
 *
 * ## Who sees what
 *
 * A person sees the proposals they could perform themselves — the same `rbacCheck` the handler will
 * ask — and a body field their roles may not read is shown as withheld, by the same classification
 * redaction a response gets. So the inbox discloses nothing the person's own `GET` would not.
 *
 * ## Bounds
 *
 * A proposal expires (`--agent-proposal-ttl-hours`, one week by default); an agent may hold at most
 * `MAX_PENDING_PER_AGENT` pending ones; one request filed twice while pending is one proposal; and a
 * proposal from an agent that is no longer active cannot be approved — a person can still reject it,
 * or do the work themselves.
 */

export const AGENT_PROPOSAL_STATUSES = [
  "pending",
  "approved",
  "failed",
  "rejected",
  "withdrawn",
  "expired",
] as const;
export type AgentProposalStatus = (typeof AGENT_PROPOSAL_STATUSES)[number];

export const AGENT_PROPOSAL_ACTIONS = ["create", "update", "delete", "transition"] as const;
export type AgentProposalAction = (typeof AGENT_PROPOSAL_ACTIONS)[number];

export const DEFAULT_AGENT_PROPOSAL_TTL_HOURS = 168;
export const MAX_PENDING_PER_AGENT = 50;
const MAX_LIST = 200;

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AgentProposal {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly runId: string | null;
  readonly operationId: string;
  readonly entity: string;
  readonly action: AgentProposalAction;
  readonly transition: string | null;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly rationale: string;
  readonly requestSha256: string;
  readonly status: AgentProposalStatus;
  readonly expiresAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly resultStatus: number | null;
  readonly resultError: string | null;
  readonly resultRecordId: string | null;
  readonly createdAt: string;
  /**
   * The W3C `traceparent` of the request (or background pass) that filed the proposal, or null when
   * none was in flight or the row predates the column (ADR-0632). Approving links the approver's
   * request span to it, so a trace view joins the decision to the filing it acted on.
   */
  readonly originTraceparent: string | null;
}

interface ProposalRow {
  readonly id: unknown;
  readonly tenant_id: unknown;
  readonly agent_id: unknown;
  readonly run_id: unknown;
  readonly operation_id: unknown;
  readonly entity: unknown;
  readonly action: unknown;
  readonly transition: unknown;
  readonly params: unknown;
  readonly body: unknown;
  readonly rationale: unknown;
  readonly request_sha256: unknown;
  readonly status: unknown;
  readonly expires_at: unknown;
  readonly decided_by: unknown;
  readonly decided_at: unknown;
  readonly decision_note: unknown;
  readonly result_status: unknown;
  readonly result_error: unknown;
  readonly result_record_id: unknown;
  readonly created_at: unknown;
  readonly origin_traceparent?: unknown;
}

const PROPOSAL_COLUMNS =
  "id, tenant_id, agent_id, run_id, operation_id, entity, action, transition, params, body, rationale," +
  " request_sha256, status, expires_at, decided_by, decided_at, decision_note, result_status," +
  " result_error, result_record_id, created_at, origin_traceparent";

const nullableText = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === "string" ? v : undefined;

function isStatus(v: unknown): v is AgentProposalStatus {
  return typeof v === "string" && (AGENT_PROPOSAL_STATUSES as readonly string[]).includes(v);
}

function isAction(v: unknown): v is AgentProposalAction {
  return typeof v === "string" && (AGENT_PROPOSAL_ACTIONS as readonly string[]).includes(v);
}

function stringRecord(v: unknown): Readonly<Record<string, string>> | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, value] of Object.entries(v)) {
    if (typeof value !== "string") return null;
    out[k] = value;
  }
  return out;
}

/** Throws on a row this build cannot read; a list reports it and keeps the rest. */
function rowToProposal(row: ProposalRow): AgentProposal {
  const params = stringRecord(row.params);
  const body =
    row.body === null
      ? null
      : typeof row.body === "object" && !Array.isArray(row.body)
        ? (row.body as Record<string, unknown>)
        : undefined;
  const runId = nullableText(row.run_id);
  const transition = nullableText(row.transition);
  const decidedBy = nullableText(row.decided_by);
  const note = nullableText(row.decision_note);
  const resultError = nullableText(row.result_error);
  const resultRecordId = nullableText(row.result_record_id);
  // A row a test fake wrote without the column reads as no origin, as a pre-ADR-0632 row does.
  const originTraceparent =
    row.origin_traceparent === undefined ? null : nullableText(row.origin_traceparent);
  const expiresAt = isoInstant(row.expires_at);
  const createdAt = isoInstant(row.created_at);
  const decidedAt = row.decided_at === null ? null : isoInstant(row.decided_at);
  const resultStatus =
    row.result_status === null
      ? null
      : typeof row.result_status === "number"
        ? row.result_status
        : undefined;
  if (
    typeof row.id !== "string" ||
    typeof row.tenant_id !== "string" ||
    typeof row.agent_id !== "string" ||
    runId === undefined ||
    typeof row.operation_id !== "string" ||
    typeof row.entity !== "string" ||
    !isAction(row.action) ||
    transition === undefined ||
    params === null ||
    body === undefined ||
    typeof row.rationale !== "string" ||
    typeof row.request_sha256 !== "string" ||
    !isStatus(row.status) ||
    expiresAt === null ||
    decidedBy === undefined ||
    (row.decided_at !== null && decidedAt === null) ||
    note === undefined ||
    resultStatus === undefined ||
    resultError === undefined ||
    resultRecordId === undefined ||
    originTraceparent === undefined ||
    createdAt === null
  ) {
    throw new Error("meta.agent_proposals row does not have the declared shape");
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    runId,
    operationId: row.operation_id,
    entity: row.entity,
    action: row.action,
    transition,
    params,
    body,
    rationale: row.rationale,
    requestSha256: row.request_sha256,
    status: row.status,
    expiresAt,
    decidedBy,
    decidedAt,
    decisionNote: note,
    resultStatus,
    resultError,
    resultRecordId,
    createdAt,
    originTraceparent,
  };
}

/** A JSON value with object keys sorted, so one request always digests the same. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function proposalRequestDigest(
  operationId: string,
  params: Readonly<Record<string, string>>,
  body: Readonly<Record<string, unknown>> | null,
): string {
  return createHash("sha256")
    .update(canonical([operationId, params, body]), "utf8")
    .digest("hex");
}

export interface AgentProposalFile {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly runId: string | null;
  readonly operationId: string;
  readonly entity: string;
  readonly action: AgentProposalAction;
  readonly transition: string | null;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly rationale: string;
  readonly ttlHours: number;
}

export type AgentProposalFiled =
  | { readonly kind: "filed"; readonly proposal: AgentProposal }
  | { readonly kind: "existing"; readonly proposal: AgentProposal }
  | { readonly kind: "queue_full"; readonly pending: number };

export interface AgentProposalResult {
  readonly status: "approved" | "failed";
  readonly resultStatus: number;
  readonly resultError: string | null;
  readonly resultRecordId: string | null;
}

/** What the routes and the run loop need from the store, so both can be tested without a database. */
export interface AgentProposalStorePort {
  file(input: AgentProposalFile): Promise<AgentProposalFiled>;
  get(tenantId: string, id: string): Promise<AgentProposal | null>;
  list(
    tenantId: string,
    query: { readonly pending: boolean; readonly agentId?: string; readonly limit: number },
  ): Promise<readonly AgentProposal[]>;
  expirePending(tenantId: string): Promise<number>;
  decide(
    tenantId: string,
    id: string,
    status: "approved" | "rejected" | "withdrawn",
    decidedBy: string,
    note: string | null,
  ): Promise<AgentProposal | null>;
  recordResult(
    tenantId: string,
    id: string,
    result: AgentProposalResult,
  ): Promise<AgentProposal | null>;
}

/**
 * `meta.agent_proposals`, every statement under the row's own tenant context (ADR-0389): the table
 * carries only an isolation policy.
 */
export class PostgresAgentProposalStore implements AgentProposalStorePort {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    private readonly options: {
      readonly schema?: string;
      readonly onUnreadable: UnreadableRowReporter;
      /**
       * The `traceparent` of the work in flight when a proposal is filed, stored with it so its
       * approval can link back (ADR-0632). Absent, or answering null, stores none.
       */
      readonly currentTraceparent?: () => string | null;
    },
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `${schema}.agent_proposals`;
  }

  /**
   * Files a proposal unless an identical one is already pending (that one is answered instead), and
   * refuses when the agent already holds `MAX_PENDING_PER_AGENT` pending ones. One transaction, so the
   * count and the insert see one state.
   */
  async file(input: AgentProposalFile): Promise<AgentProposalFiled> {
    const requestSha256 = proposalRequestDigest(input.operationId, input.params, input.body);
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      const existing = await tx.query<ProposalRow>(
        `SELECT ${PROPOSAL_COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid AND agent_id = $2::uuid` +
          " AND request_sha256 = $3 AND status = 'pending' AND expires_at > now()",
        [input.tenantId, input.agentId, requestSha256],
      );
      const found = existing.rows[0];
      if (found !== undefined) return { kind: "existing", proposal: rowToProposal(found) };
      const counted = await tx.query<{ readonly pending: unknown }>(
        `SELECT count(*)::int AS pending FROM ${this.table} WHERE tenant_id = $1::uuid AND agent_id = $2::uuid` +
          " AND status = 'pending' AND expires_at > now()",
        [input.tenantId, input.agentId],
      );
      const pending = Number(counted.rows[0]?.pending ?? 0);
      if (pending >= MAX_PENDING_PER_AGENT) return { kind: "queue_full", pending };
      // An identical pending row past its expiry still holds the unique index; it is expired here so
      // the new copy can take its place. Nobody decided an expired proposal, and the column that names
      // a decider says so.
      await tx.query(
        `UPDATE ${this.table} SET status = 'expired', decided_by = 'system:expiry', decided_at = now()` +
          " WHERE tenant_id = $1::uuid AND agent_id = $2::uuid AND request_sha256 = $3" +
          " AND status = 'pending' AND expires_at <= now()",
        [input.tenantId, input.agentId, requestSha256],
      );
      const inserted = await tx.query<ProposalRow>(
        `INSERT INTO ${this.table} (id, tenant_id, agent_id, run_id, operation_id, entity, action, transition,` +
          " params, body, rationale, request_sha256, status, expires_at, origin_traceparent)" +
          " VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12," +
          " 'pending', now() + make_interval(hours => $13::int), $14)" +
          ` RETURNING ${PROPOSAL_COLUMNS}`,
        [
          input.id,
          input.tenantId,
          input.agentId,
          input.runId,
          input.operationId,
          input.entity,
          input.action,
          input.transition,
          JSON.stringify(input.params),
          input.body === null ? null : JSON.stringify(input.body),
          input.rationale,
          requestSha256,
          input.ttlHours,
          this.options.currentTraceparent?.() ?? null,
        ],
      );
      const row = inserted.rows[0];
      if (row === undefined) throw new Error("the proposal insert returned no row");
      return { kind: "filed", proposal: rowToProposal(row) };
    });
  }

  async get(tenantId: string, id: string): Promise<AgentProposal | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<ProposalRow>(
        `SELECT ${PROPOSAL_COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [tenantId, id],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToProposal(row);
    });
  }

  async list(
    tenantId: string,
    query: { readonly pending: boolean; readonly agentId?: string; readonly limit: number },
  ): Promise<readonly AgentProposal[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<ProposalRow>(
        `SELECT ${PROPOSAL_COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid` +
          (query.pending ? " AND status = 'pending'" : " AND status <> 'pending'") +
          " AND ($2::uuid IS NULL OR agent_id = $2::uuid)" +
          ` ORDER BY ${query.pending ? "created_at ASC" : "decided_at DESC"}, id LIMIT $3`,
        [tenantId, query.agentId ?? null, Math.min(Math.max(query.limit, 1), MAX_LIST)],
      );
      return readRows(
        result.rows,
        rowToProposal,
        (row) => textIdentity(row, "id"),
        this.options.onUnreadable,
      );
    });
  }

  /** Marks every pending proposal past its expiry `expired`; answers how many. */
  async expirePending(tenantId: string): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(
        `UPDATE ${this.table} SET status = 'expired', decided_by = 'system:expiry', decided_at = now()` +
          " WHERE tenant_id = $1::uuid AND status = 'pending' AND expires_at <= now()",
        [tenantId],
      );
      return result.rowCount ?? 0;
    });
  }

  /** Decides a pending, unexpired proposal; the row is the lock (ADR-0321), so two deciders cannot both win. */
  async decide(
    tenantId: string,
    id: string,
    status: "approved" | "rejected" | "withdrawn",
    decidedBy: string,
    decisionNote: string | null,
  ): Promise<AgentProposal | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<ProposalRow>(
        `UPDATE ${this.table} SET status = $3, decided_by = $4, decided_at = now(), decision_note = $5` +
          " WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'pending' AND expires_at > now()" +
          ` RETURNING ${PROPOSAL_COLUMNS}`,
        [tenantId, id, status, decidedBy, decisionNote],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToProposal(row);
    });
  }

  /** Records what running an approved proposal answered; only an `approved` row takes a result. */
  async recordResult(
    tenantId: string,
    id: string,
    result: AgentProposalResult,
  ): Promise<AgentProposal | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const updated = await tx.query<ProposalRow>(
        `UPDATE ${this.table} SET status = $3, result_status = $4, result_error = $5, result_record_id = $6` +
          " WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'approved' AND result_status IS NULL" +
          ` RETURNING ${PROPOSAL_COLUMNS}`,
        [
          tenantId,
          id,
          result.status,
          result.resultStatus,
          result.resultError,
          result.resultRecordId,
        ],
      );
      const row = updated.rows[0];
      return row === undefined ? null : rowToProposal(row);
    });
  }
}

/** The path parameter names a route takes, in order. */
export function routeParameterNames(spec: RouteSpec): readonly string[] {
  return spec.pathSegments
    .filter((s): s is Extract<PathSegment, { kind: "parameter" }> => s.kind === "parameter")
    .map((s) => s.name);
}

/** The `rbacCheck` operation a route spec asks for. */
export function rbacOperationOf(op: AgentOperation): Operation {
  return op.action === "transition" ? { kind: "transition", name: op.transition ?? "" } : op.action;
}

function authPrincipal(
  tenantId: string,
  userId: string | null,
  roles: readonly string[],
): Principal {
  const [primaryRole = "", ...secondaryRoles] = roles;
  return {
    kind: "user",
    tenantId: tenantId as never,
    userId: userId as never,
    primaryRole,
    secondaryRoles,
    abacAttributes: null,
    mfaProofAgeSeconds: null,
  };
}

function manifestRoles(manifest: Manifest): ReadonlyMap<RoleName, RoleDefinition> {
  return new Map(Object.entries(manifest.roles ?? {}) as [RoleName, RoleDefinition][]);
}

/** Whether these roles may perform the operation at all — the handler's own first question. */
export function rolesPermit(
  manifest: Manifest,
  op: AgentOperation,
  tenantId: string,
  roles: readonly string[],
): boolean {
  if (roles.length === 0) return false;
  return rbacCheck({
    principal: authPrincipal(tenantId, null, roles),
    permissions: manifest.permissions ?? {},
    roles: manifestRoles(manifest),
    entity: op.entity,
    operation: rbacOperationOf(op),
  }).allowed;
}

/**
 * The body field names these roles may not read: the classification redaction a response would apply.
 * An ABAC obligation on a field reads as withheld, since no record is in hand to discharge it.
 */
export function withheldFields(
  manifest: Manifest,
  entityName: string,
  tenantId: string,
  roles: readonly string[],
  policy: SensitiveFieldPolicy | undefined,
): ReadonlySet<string> {
  const entity = (manifest.entities ?? []).find((e) => e.name === entityName);
  if (entity === undefined) return new Set();
  const classified = resolvedClassifiedFields(entity, manifest.traits ?? []);
  if (classified.length === 0) return new Set();
  const result = computeClassifiedFieldRedaction(
    authPrincipal(tenantId, null, roles),
    (manifest.permissions ?? {})[entityName] ?? {},
    manifestRoles(manifest),
    classified.map((c) => ({ name: c.field, classification: c.classification })),
    policy ?? {},
  );
  return new Set(result.redacted);
}

export const WITHHELD_VALUE = "[withheld]";

function withhold(
  body: Readonly<Record<string, unknown>> | null,
  hidden: ReadonlySet<string>,
): {
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly withheld: readonly string[];
} {
  if (body === null) return { body: null, withheld: [] };
  const out: Record<string, unknown> = {};
  const withheld: string[] = [];
  for (const [k, v] of Object.entries(body)) {
    if (hidden.has(k)) {
      out[k] = WITHHELD_VALUE;
      withheld.push(k);
    } else out[k] = v;
  }
  return { body: out, withheld };
}

export const AGENT_PROPOSAL_AUDIT_OPERATIONS = [
  "agent.proposal_filed",
  "agent.proposal_withdrawn",
  "agent.proposal_approved",
  "agent.proposal_rejected",
] as const;
export type AgentProposalAuditOperation = (typeof AGENT_PROPOSAL_AUDIT_OPERATIONS)[number];

export interface AgentProposalAuditEvent {
  readonly operation: AgentProposalAuditOperation;
  readonly tenantId: string;
  readonly proposalId: string;
  readonly agentId: string;
  /** The person who decided, or `null` when the agent itself acted (filing, withdrawing). */
  readonly personId: string | null;
  readonly after: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly at: string;
}

export type AgentProposalAuditor = (event: AgentProposalAuditEvent) => Promise<void>;

/** One gateway's facts the proposal routes read at request time — that gateway's own manifest. */
export interface AgentProposalGatewayFacts {
  readonly manifest: Manifest;
  readonly operations: ReadonlyMap<string, AgentOperation>;
  readonly dispatcher: OperationDispatcher;
  readonly policyForEntity?: (entity: string) => SensitiveFieldPolicy | undefined;
}

export interface AgentProposalWiring {
  readonly store: AgentProposalStorePort;
  readonly directory: { policy(tenantId: string, agentId: string): Promise<AgentPolicy | null> };
  readonly agentNames: (tenantId: string) => Promise<ReadonlyMap<string, string>>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Roles that may reject any proposal, besides the people who could perform it. */
  readonly adminRoles: ReadonlySet<string>;
  readonly audit: AgentProposalAuditor;
  readonly ttlHours?: number;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /**
   * Called with the approved proposal's stored `traceparent` before its request is run (ADR-0632),
   * so the approver's request span carries a link to the filing. Absent, nothing is linked.
   */
  readonly linkOrigin?: (traceparent: string) => void;
}

export const AGENT_PROPOSAL_REFUSAL_CODES = [
  "proposal_not_needed",
  "proposal_not_permitted",
  "proposal_operation_unknown",
  "proposal_params_mismatch",
  "proposal_queue_full",
  "agent_proposal_not_found",
  "proposal_already_decided",
  "proposal_agent_inactive",
  "proposal_operation_not_served",
  "proposal_not_yours",
] as const;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(status: number, error: string, detail: string): HandlerOutput {
  return json(status, { error, detail });
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : {
          kind: "parameter",
          name: s.param,
          pattern: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
        },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

const FileBody = z
  .object({
    operationId: z.string().min(1).max(200),
    params: z.record(z.string().max(200)).default({}),
    body: z.record(z.unknown()).nullable().default(null),
    rationale: z.string().trim().min(1).max(2000),
  })
  .strict();

const DecideBody = z.object({ note: z.string().trim().min(1).max(2000).optional() }).strict();

/** The operation ids of the routes this module serves; the agent-facing three are the agent's own. */
export const AGENT_PROPOSAL_OPERATIONS = {
  file: "agent.proposals.file",
  ownList: "agent.proposals.list",
  withdraw: "agent.proposals.withdraw",
  inbox: "approvals.list",
  approve: "approvals.approve",
  reject: "approvals.reject",
} as const;

export interface FileProposalInput {
  readonly tenantId: string;
  readonly policy: AgentPolicy;
  readonly runId: string | null;
  readonly operationId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly rationale: string;
  readonly requestId: string;
  readonly at: Date;
}

export type FileProposalOutcome =
  | { readonly ok: true; readonly existing: boolean; readonly proposal: AgentProposal }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly detail: string;
    };

/**
 * Files one proposal, with every check the route asks — shared by the route an agent calls and by the
 * server's run loop, so the two cannot come to admit different requests.
 */
export async function fileAgentProposal(
  wiring: Pick<AgentProposalWiring, "store" | "audit" | "ttlHours" | "newId">,
  facts: AgentProposalGatewayFacts,
  input: FileProposalInput,
): Promise<FileProposalOutcome> {
  const op = facts.operations.get(input.operationId);
  const spec = facts.dispatcher.spec(input.operationId);
  if (op === undefined || spec === undefined) {
    return {
      ok: false,
      status: 404,
      error: "proposal_operation_unknown",
      detail: `this deployment serves no entity operation ${JSON.stringify(input.operationId)}`,
    };
  }
  const level = decideAgentAutonomy(
    facts.operations,
    input.operationId,
    input.policy.automaticWrites,
  ).level;
  if (level === "automatic") {
    return {
      ok: false,
      status: 409,
      error: "proposal_not_needed",
      detail: `this agent may perform ${input.operationId} on its own; call it directly`,
    };
  }
  if (level !== "approval") {
    return {
      ok: false,
      status: 403,
      error: "agent_person_only",
      detail: "only a person may perform this operation",
    };
  }
  if (!rolesPermit(facts.manifest, op, input.tenantId, input.policy.roles)) {
    return {
      ok: false,
      status: 422,
      error: "proposal_not_permitted",
      detail: `this agent's roles do not permit ${input.operationId}, so it may not ask a person to do it either`,
    };
  }
  const expected = [...routeParameterNames(spec)].sort();
  const given = Object.keys(input.params).sort();
  if (expected.length !== given.length || expected.some((n, i) => n !== given[i])) {
    return {
      ok: false,
      status: 400,
      error: "proposal_params_mismatch",
      detail: `${input.operationId} takes path parameters [${expected.join(", ")}]`,
    };
  }
  const id = (wiring.newId ?? randomUUID)();
  const filed = await wiring.store.file({
    id,
    tenantId: input.tenantId,
    agentId: input.policy.agentId,
    runId: input.runId,
    operationId: input.operationId,
    entity: op.entity,
    action: op.action as AgentProposalAction,
    transition: op.transition,
    params: input.params,
    body: input.body,
    rationale: input.rationale,
    ttlHours: wiring.ttlHours ?? DEFAULT_AGENT_PROPOSAL_TTL_HOURS,
  });
  if (filed.kind === "queue_full") {
    return {
      ok: false,
      status: 429,
      error: "proposal_queue_full",
      detail: `this agent already has ${filed.pending.toString()} proposals waiting for a person`,
    };
  }
  if (filed.kind === "existing") return { ok: true, existing: true, proposal: filed.proposal };
  // Recorded after the insert, because the proposal changes nothing a person has not yet approved: a
  // failed record is reported through the auditor's own log rather than unwinding a row the inbox
  // already shows, and the proposal row is itself the record of what was asked.
  await wiring
    .audit({
      operation: "agent.proposal_filed",
      tenantId: input.tenantId,
      proposalId: filed.proposal.id,
      agentId: input.policy.agentId,
      personId: null,
      after: { operationId: input.operationId, runId: input.runId },
      requestId: input.requestId,
      at: input.at.toISOString(),
    })
    .catch(() => undefined);
  return { ok: true, existing: false, proposal: filed.proposal };
}

export function buildAgentProposalRoutes(
  wiring: AgentProposalWiring,
  factsOf: () => AgentProposalGatewayFacts | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());
  const id = { param: "proposalId" } as const;
  const proposalIdOf = (params: Readonly<Record<string, string>>): string | null => {
    const v = params["proposalId"];
    return v !== undefined && UUID_RE.test(v) ? v : null;
  };
  const unavailable = refuse(
    503,
    "proposals_unavailable",
    "this gateway is not ready to answer proposals",
  );

  const agentPolicy = async (
    principal: ResolvedPrincipal | null,
  ): Promise<
    | { readonly ok: true; readonly tenantId: string; readonly policy: AgentPolicy }
    | { readonly ok: false; readonly output: HandlerOutput }
  > => {
    if (principal?.principalKind !== "agent" || principal.tenantId === null) {
      return {
        ok: false,
        output: refuse(403, "not_an_agent", "this route answers for an agent's own credential"),
      };
    }
    const policy = await wiring.directory.policy(principal.tenantId, principal.principalId);
    if (policy === null)
      return { ok: false, output: refuse(403, "agent_inactive", "this agent is not active") };
    return { ok: true, tenantId: principal.tenantId, policy };
  };

  const person = (
    principal: ResolvedPrincipal | null,
  ):
    | {
        readonly ok: true;
        readonly tenantId: string;
        readonly personId: string;
        readonly roles: readonly string[];
      }
    | { readonly ok: false; readonly output: HandlerOutput } => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return {
        ok: false,
        output: refuse(401, "tenant_required", "request principal has no tenant"),
      };
    const personId = principalUserId(principal);
    if (personId === null) {
      return {
        ok: false,
        output: refuse(403, "principal_names_no_person", "only a person may decide a proposal"),
      };
    }
    const { primaryRole, secondaryRoles } = wiring.principalRoles(principal);
    return { ok: true, tenantId, personId, roles: [primaryRole, ...(secondaryRoles ?? [])] };
  };

  const file: Handler = async ({ principal, parsedBody, request }) => {
    const a = await agentPolicy(principal);
    if (!a.ok) return a.output;
    const facts = factsOf();
    if (facts === null) return unavailable;
    const body = FileBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const outcome = await fileAgentProposal(wiring, facts, {
      tenantId: a.tenantId,
      policy: a.policy,
      runId: null,
      operationId: body.data.operationId,
      params: body.data.params,
      body: body.data.body,
      rationale: body.data.rationale,
      requestId: request.id,
      at: now(),
    });
    if (!outcome.ok) return refuse(outcome.status, outcome.error, outcome.detail);
    return json(outcome.existing ? 200 : 201, {
      proposal: outcome.proposal,
      existing: outcome.existing,
    });
  };

  const ownList: Handler = async ({ principal }) => {
    const a = await agentPolicy(principal);
    if (!a.ok) return a.output;
    await wiring.store.expirePending(a.tenantId);
    const [pending, decided] = await Promise.all([
      wiring.store.list(a.tenantId, { pending: true, agentId: a.policy.agentId, limit: MAX_LIST }),
      wiring.store.list(a.tenantId, { pending: false, agentId: a.policy.agentId, limit: 50 }),
    ]);
    return json(200, { pending, decided });
  };

  const withdraw: Handler = async ({ principal, params, request }) => {
    const a = await agentPolicy(principal);
    if (!a.ok) return a.output;
    const proposalId = proposalIdOf(params);
    if (proposalId === null) return refuse(404, "agent_proposal_not_found", "no such proposal");
    const existing = await wiring.store.get(a.tenantId, proposalId);
    if (existing === null) return refuse(404, "agent_proposal_not_found", "no such proposal");
    if (existing.agentId !== a.policy.agentId) {
      return refuse(403, "proposal_not_yours", "an agent may withdraw only its own proposals");
    }
    if (existing.status !== "pending") {
      return refuse(409, "proposal_already_decided", "this proposal is no longer pending");
    }
    // Recorded before it is written, as an approval and a rejection are (ADR-0313).
    try {
      await wiring.audit({
        operation: "agent.proposal_withdrawn",
        tenantId: a.tenantId,
        proposalId,
        agentId: a.policy.agentId,
        personId: null,
        after: {},
        requestId: request.id,
        at: now().toISOString(),
      });
    } catch {
      return refuse(
        503,
        "audit_unavailable",
        "the withdrawal could not be recorded, so it was not made",
      );
    }
    const decided = await wiring.store.decide(
      a.tenantId,
      proposalId,
      "withdrawn",
      `agent:${a.policy.agentId}`,
      null,
    );
    if (decided === null)
      return refuse(409, "proposal_already_decided", "this proposal is no longer pending");
    return json(200, { proposal: decided });
  };

  /** A proposal as this person may see it: withheld fields, the agent's name, and whether they may decide it. */
  const view = (
    facts: AgentProposalGatewayFacts,
    p: AgentProposal,
    tenantId: string,
    roles: readonly string[],
    names: ReadonlyMap<string, string>,
  ): Record<string, unknown> | null => {
    const op = facts.operations.get(p.operationId);
    const mayPerform = op !== undefined && rolesPermit(facts.manifest, op, tenantId, roles);
    const mayReject = mayPerform || roles.some((r) => wiring.adminRoles.has(r));
    if (!mayReject) return null;
    const shown = withhold(
      p.body,
      withheldFields(facts.manifest, p.entity, tenantId, roles, facts.policyForEntity?.(p.entity)),
    );
    return {
      ...p,
      body: shown.body,
      withheld: shown.withheld,
      agentName: names.get(p.agentId) ?? null,
      mayApprove: mayPerform && p.status === "pending",
      mayReject: p.status === "pending",
    };
  };

  const inbox: Handler = async ({ principal, request }) => {
    const a = person(principal);
    if (!a.ok) return a.output;
    const facts = factsOf();
    if (facts === null) return unavailable;
    await wiring.store.expirePending(a.tenantId);
    const decidedView = request.query["view"] === "decided";
    const [rows, names] = await Promise.all([
      wiring.store.list(a.tenantId, { pending: !decidedView, limit: MAX_LIST }),
      wiring.agentNames(a.tenantId),
    ]);
    const data = rows
      .map((p) => view(facts, p, a.tenantId, a.roles, names))
      .filter((v) => v !== null);
    return json(200, { data, view: decidedView ? "decided" : "pending" });
  };

  const decideCommon = async (
    principal: ResolvedPrincipal | null,
    params: Readonly<Record<string, string>>,
    parsedBody: Record<string, unknown> | null,
  ): Promise<
    | {
        readonly ok: true;
        readonly tenantId: string;
        readonly personId: string;
        readonly roles: readonly string[];
        readonly facts: AgentProposalGatewayFacts;
        readonly proposal: AgentProposal;
        readonly op: AgentOperation | undefined;
        readonly note: string | null;
      }
    | { readonly ok: false; readonly output: HandlerOutput }
  > => {
    const a = person(principal);
    if (!a.ok) return a;
    const facts = factsOf();
    if (facts === null) return { ok: false, output: unavailable };
    const body = DecideBody.safeParse(parsedBody ?? {});
    if (!body.success) {
      return {
        ok: false,
        output: refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body"),
      };
    }
    const proposalId = proposalIdOf(params);
    if (proposalId === null)
      return { ok: false, output: refuse(404, "agent_proposal_not_found", "no such proposal") };
    await wiring.store.expirePending(a.tenantId);
    const proposal = await wiring.store.get(a.tenantId, proposalId);
    if (proposal === null)
      return { ok: false, output: refuse(404, "agent_proposal_not_found", "no such proposal") };
    if (proposal.status !== "pending") {
      return {
        ok: false,
        output: refuse(
          409,
          "proposal_already_decided",
          `this proposal is already ${proposal.status}`,
        ),
      };
    }
    return {
      ok: true,
      tenantId: a.tenantId,
      personId: a.personId,
      roles: a.roles,
      facts,
      proposal,
      op: facts.operations.get(proposal.operationId),
      note: body.data.note ?? null,
    };
  };

  const approve: Handler = async ({ principal, params, parsedBody, request }) => {
    const d = await decideCommon(principal, params, parsedBody);
    if (!d.ok) return d.output;
    if (principal === null) return refuse(401, "tenant_required", "no principal");
    if (d.op === undefined || d.facts.dispatcher.spec(d.proposal.operationId) === undefined) {
      return refuse(
        409,
        "proposal_operation_not_served",
        `this deployment no longer serves ${d.proposal.operationId}; reject the proposal`,
      );
    }
    if (!rolesPermit(d.facts.manifest, d.op, d.tenantId, d.roles)) {
      return refuse(
        403,
        "forbidden",
        `your roles do not permit ${d.proposal.operationId}, so you cannot approve it`,
      );
    }
    // A proposal from an agent that has since been suspended or revoked is not run on its say-so: the
    // person who stopped the agent decided its judgement is not to be relied on. They may still reject
    // it, or do the work themselves.
    if ((await wiring.directory.policy(d.tenantId, d.proposal.agentId)) === null) {
      return refuse(
        409,
        "proposal_agent_inactive",
        "the agent that filed this proposal is no longer active",
      );
    }
    const at = now();
    try {
      await wiring.audit({
        operation: "agent.proposal_approved",
        tenantId: d.tenantId,
        proposalId: d.proposal.id,
        agentId: d.proposal.agentId,
        personId: d.personId,
        after: { operationId: d.proposal.operationId, note: d.note },
        requestId: request.id,
        at: at.toISOString(),
      });
    } catch {
      return refuse(
        503,
        "audit_unavailable",
        "the approval could not be recorded, so nothing was run",
      );
    }
    const claimed = await wiring.store.decide(
      d.tenantId,
      d.proposal.id,
      "approved",
      d.personId,
      d.note,
    );
    if (claimed === null)
      return refuse(
        409,
        "proposal_already_decided",
        "this proposal was decided by someone else first",
      );
    if (claimed.originTraceparent !== null) wiring.linkOrigin?.(claimed.originTraceparent);
    // As the approving person, through the decorated handler, under this request's id so the write's
    // own audit row joins to the approval's.
    const dispatched = await d.facts.dispatcher.dispatch({
      operationId: d.proposal.operationId,
      principal,
      params: d.proposal.params,
      body: d.proposal.body,
      requestId: request.id,
      at,
    });
    const result: AgentProposalResult =
      dispatched.kind === "not_served"
        ? {
            status: "failed",
            resultStatus: 404,
            resultError: "operation_not_served",
            resultRecordId: null,
          }
        : (() => {
            const refusal = refusalOf(dispatched.output);
            return refusal === null
              ? {
                  status: "approved",
                  resultStatus: dispatched.output.status,
                  resultError: null,
                  resultRecordId:
                    writtenRecordId(dispatched.output) ?? d.proposal.params["id"] ?? null,
                }
              : {
                  status: "failed",
                  resultStatus: dispatched.output.status,
                  resultError: refusal.code.slice(0, 200),
                  resultRecordId: null,
                };
          })();
    const recorded =
      (await wiring.store.recordResult(d.tenantId, d.proposal.id, result)) ?? claimed;
    const refusal = dispatched.kind === "answered" ? refusalOf(dispatched.output) : null;
    return json(200, {
      proposal: recorded,
      outcome: result.status,
      ...(refusal !== null ? { refusal } : {}),
    });
  };

  const reject: Handler = async ({ principal, params, parsedBody, request }) => {
    const d = await decideCommon(principal, params, parsedBody);
    if (!d.ok) return d.output;
    const mayPerform =
      d.op !== undefined && rolesPermit(d.facts.manifest, d.op, d.tenantId, d.roles);
    if (!mayPerform && !d.roles.some((r) => wiring.adminRoles.has(r))) {
      return refuse(
        403,
        "forbidden",
        "you may reject a proposal you could perform, or any proposal as an agent admin",
      );
    }
    try {
      await wiring.audit({
        operation: "agent.proposal_rejected",
        tenantId: d.tenantId,
        proposalId: d.proposal.id,
        agentId: d.proposal.agentId,
        personId: d.personId,
        after: { operationId: d.proposal.operationId, note: d.note },
        requestId: request.id,
        at: now().toISOString(),
      });
    } catch {
      return refuse(
        503,
        "audit_unavailable",
        "the rejection could not be recorded, so it was not made",
      );
    }
    const decided = await wiring.store.decide(
      d.tenantId,
      d.proposal.id,
      "rejected",
      d.personId,
      d.note,
    );
    if (decided === null)
      return refuse(
        409,
        "proposal_already_decided",
        "this proposal was decided by someone else first",
      );
    return json(200, { proposal: decided });
  };

  const O = AGENT_PROPOSAL_OPERATIONS;
  return [
    { route: route(O.file, "POST", ["v1", "agent", "proposals"]), handler: file },
    { route: route(O.ownList, "GET", ["v1", "agent", "proposals"]), handler: ownList },
    {
      route: route(O.withdraw, "POST", ["v1", "agent", "proposals", id, "withdraw"]),
      handler: withdraw,
    },
    { route: route(O.inbox, "GET", ["v1", "approvals"]), handler: inbox },
    { route: route(O.approve, "POST", ["v1", "approvals", id, "approve"]), handler: approve },
    { route: route(O.reject, "POST", ["v1", "approvals", id, "reject"]), handler: reject },
  ];
}
