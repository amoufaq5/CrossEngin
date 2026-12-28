import { randomUUID } from "node:crypto";

import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import { rbacCheck, type Operation, type RoleDefinition, type RoleName } from "@crossengin/auth";
import type { Manifest } from "@crossengin/kernel";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import { agentAutonomyTable, GRANTABLE_ACTIONS, type AgentOperation } from "./agent-autonomy.js";
import {
  AGENT_STATUS_TRANSITIONS,
  AGENT_STATUSES,
  AgentNameTaken,
  AUTOMATIC_WRITE_RE,
  mintAgentToken,
  type AgentDirectory,
  type AgentRecord,
  type AgentStatus,
  type PostgresAgentStore,
} from "./agent-identity.js";

/**
 * Managing a tenant's agents (ADR-0501): create one, read its policy, change what it may do alone,
 * suspend, reactivate or revoke it, and rotate its token. Plus `GET /v1/agent/self`, which an agent
 * calls to learn what it may do — the server's own answer, so an agent never has to be told its rules
 * in a prompt that could be wrong about them.
 *
 * ## Who may manage agents
 *
 * A **person** holding an `--agent-admin-role` role in that tenant. A credential naming nobody is
 * refused (`principal_names_no_person`), and an agent is never a person, so an agent cannot create or
 * widen another agent — which is the self-escalation an agent loop would otherwise reach first.
 *
 * ## What an agent may be given
 *
 *  - roles the tenant's manifest declares, and **no role the person creating it does not hold**
 *    (`agent_role_escalation`, ADR-0448's rule for a membership grant): an agent is a delegation, and
 *    nobody can delegate authority they lack;
 *  - automatic writes only for `Entity.create` / `Entity.update` on an entity whose create or update
 *    those roles actually permit (`automatic_write_not_permitted` otherwise — a grant that could never
 *    fire would read as a decision somebody made).
 *
 * Every change is recorded in `meta.audit_log` **before** the store write, and an unrecordable one is
 * a 503 (ADR-0313): who gave an agent which powers is the first question after an agent does harm.
 *
 * The token is returned once, in the response that minted it, with `cache-control: no-store`.
 */

export const AGENT_AUDIT_OPERATIONS = [
  "admin.agent_created",
  "admin.agent_policy_changed",
  "admin.agent_status_changed",
  "admin.agent_token_rotated",
] as const;
export type AgentAuditOperation = (typeof AGENT_AUDIT_OPERATIONS)[number];

export interface AgentAuditEvent {
  readonly operation: AgentAuditOperation;
  readonly tenantId: string;
  readonly agentId: string;
  readonly principalId: string;
  readonly roles: readonly string[];
  readonly after: Readonly<Record<string, unknown>>;
  readonly at: string;
}

/** Records an event; a throw means it was not recorded and the change must not happen. */
export type AgentAuditor = (event: AgentAuditEvent) => Promise<void>;

export interface AgentRoutesContext {
  readonly store: Pick<
    PostgresAgentStore,
    "list" | "get" | "create" | "setStatus" | "rotateToken" | "updatePolicy"
  >;
  readonly directory: Pick<AgentDirectory, "forget" | "policy">;
  readonly adminRoles: ReadonlySet<string>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The manifest whose roles, permissions and entities an agent's policy is checked against. */
  readonly manifest: Manifest;
  readonly operations: ReadonlyMap<string, AgentOperation>;
  /**
   * The manifest a company is served, where it is not `manifest` (ADR-0523, closing ADR-0501's open
   * question): a company assigned an industry pack is served the pack, so its agents are checked
   * against the pack's roles, permissions and entities. Absent, or answering `null`, uses `manifest`.
   */
  readonly servedFor?: (tenantId: string) => Promise<{
    readonly manifest: Manifest;
    readonly operations: ReadonlyMap<string, AgentOperation>;
  } | null>;
  readonly audit: AgentAuditor;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_AUTOMATIC_WRITES = 400;

function json(
  status: number,
  body: unknown,
  headers?: Readonly<Record<string, string>>,
): HandlerOutput {
  return headers === undefined
    ? { kind: "json", status, body }
    : { kind: "json", status, body, headers };
}

function refuse(status: number, error: string, detail: string): HandlerOutput {
  return json(status, { error, detail });
}

/** What a company's agents are checked against: what it is served, else the deployment's manifest. */
async function servedTo(
  ctx: AgentRoutesContext,
  tenantId: string,
): Promise<Pick<AgentRoutesContext, "manifest" | "operations">> {
  const served = ctx.servedFor === undefined ? null : await ctx.servedFor(tenantId);
  return served ?? { manifest: ctx.manifest, operations: ctx.operations };
}

function rolesOf(ctx: AgentRoutesContext, principal: ResolvedPrincipal | null): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

type Admitted =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly personId: string;
      readonly roles: readonly string[];
    }
  | { readonly ok: false; readonly output: HandlerOutput };

function admit(ctx: AgentRoutesContext, principal: ResolvedPrincipal | null): Admitted {
  const tenantId = principal?.tenantId ?? null;
  if (tenantId === null) {
    return { ok: false, output: refuse(401, "tenant_required", "request principal has no tenant") };
  }
  const personId = principalUserId(principal);
  if (personId === null) {
    return {
      ok: false,
      output: refuse(403, "principal_names_no_person", "only a person may manage agents"),
    };
  }
  const roles = rolesOf(ctx, principal);
  if (!roles.some((r) => ctx.adminRoles.has(r))) {
    return {
      ok: false,
      output: refuse(403, "forbidden", "managing agents needs an --agent-admin-role role"),
    };
  }
  return { ok: true, tenantId, personId, roles };
}

const PolicyBody = z
  .object({
    primaryRole: z.string().min(1).max(200),
    secondaryRoles: z.array(z.string().min(1).max(200)).max(32).default([]),
    automaticWrites: z.array(z.string().min(1).max(220)).max(MAX_AUTOMATIC_WRITES).default([]),
  })
  .strict();

const CreateBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(1000).nullable().default(null),
    primaryRole: z.string().min(1).max(200),
    secondaryRoles: z.array(z.string().min(1).max(200)).max(32).default([]),
    automaticWrites: z.array(z.string().min(1).max(220)).max(MAX_AUTOMATIC_WRITES).default([]),
  })
  .strict();

const StatusBody = z.object({ status: z.enum(AGENT_STATUSES) }).strict();

interface CheckedPolicy {
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  readonly automaticWrites: readonly string[];
}

/**
 * The checks a policy must pass, in the order whose first failure is the most useful thing to say.
 * Exported so the console and its tests reason from the same answer the route gives.
 */
export function checkAgentPolicy(
  ctx: Pick<AgentRoutesContext, "manifest" | "operations">,
  grantorRoles: readonly string[],
  policy: z.infer<typeof PolicyBody>,
):
  | { readonly ok: true; readonly policy: CheckedPolicy }
  | { readonly ok: false; readonly error: string; readonly detail: string } {
  const secondary = [...new Set(policy.secondaryRoles.filter((r) => r !== policy.primaryRole))];
  const all = [policy.primaryRole, ...secondary];
  const declared = new Set(Object.keys(ctx.manifest.roles ?? {}));
  const undeclared = all.filter((r) => !declared.has(r));
  if (undeclared.length > 0) {
    return {
      ok: false,
      error: "role_not_declared",
      detail: `the manifest declares no role ${undeclared.map((r) => JSON.stringify(r)).join(", ")}`,
    };
  }
  const held = new Set(grantorRoles);
  const escalated = all.filter((r) => !held.has(r));
  if (escalated.length > 0) {
    return {
      ok: false,
      error: "agent_role_escalation",
      detail: `you may not give an agent a role you do not hold: ${escalated.join(", ")}`,
    };
  }
  const writes = [...new Set(policy.automaticWrites)].sort();
  const roles = new Map<RoleName, RoleDefinition>(
    Object.entries(ctx.manifest.roles ?? {}) as [RoleName, RoleDefinition][],
  );
  const grantable = new Set<string>();
  for (const op of ctx.operations.values()) {
    if ((GRANTABLE_ACTIONS as readonly string[]).includes(op.action))
      grantable.add(`${op.entity}.${op.action}`);
  }
  for (const write of writes) {
    if (!AUTOMATIC_WRITE_RE.test(write) || !grantable.has(write)) {
      return {
        ok: false,
        error: "automatic_write_invalid",
        detail: `${JSON.stringify(write)} is not an Entity.create or Entity.update this deployment serves`,
      };
    }
    const [entity, action] = write.split(".") as [string, Operation];
    const decision = rbacCheck({
      principal: {
        kind: "user",
        tenantId: "" as never,
        userId: null,
        primaryRole: policy.primaryRole,
        secondaryRoles: secondary,
        abacAttributes: null,
        mfaProofAgeSeconds: null,
      },
      permissions: ctx.manifest.permissions ?? {},
      roles,
      entity,
      operation: action,
    });
    if (!decision.allowed) {
      return {
        ok: false,
        error: "automatic_write_not_permitted",
        detail: `this agent's roles do not permit ${write}, so granting it without approval would never apply`,
      };
    }
  }
  return {
    ok: true,
    policy: { primaryRole: policy.primaryRole, secondaryRoles: secondary, automaticWrites: writes },
  };
}

function agentView(agent: AgentRecord): Record<string, unknown> {
  return { ...agent };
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
    // A create mints a token that is shown once, so a replay must not hand back a second response;
    // every other write is guarded by a status predicate in its statement.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

const NO_STORE = { "cache-control": "no-store" } as const;

export function buildAgentRoutes(ctx: AgentRoutesContext): readonly ExtraGatewayRoute[] {
  const now = ctx.now ?? (() => new Date());
  const newId = ctx.newId ?? randomUUID;
  const id = { param: "agentId" } as const;

  const audited = async (
    a: { readonly tenantId: string; readonly personId: string; readonly roles: readonly string[] },
    operation: AgentAuditOperation,
    agentId: string,
    after: Readonly<Record<string, unknown>>,
  ): Promise<HandlerOutput | null> => {
    try {
      await ctx.audit({
        operation,
        tenantId: a.tenantId,
        agentId,
        principalId: a.personId,
        roles: a.roles,
        after,
        at: now().toISOString(),
      });
      return null;
    } catch {
      return refuse(
        503,
        "audit_unavailable",
        "the change could not be recorded, so it was not made",
      );
    }
  };

  const agentIdOf = (params: Readonly<Record<string, string>>): string | null => {
    const v = params["agentId"];
    return v !== undefined && UUID_RE.test(v) ? v : null;
  };

  const list: Handler = async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const agents = await ctx.store.list(a.tenantId);
    return json(200, { data: agents.map(agentView) });
  };

  const create: Handler = async ({ principal, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const body = CreateBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const checked = checkAgentPolicy(await servedTo(ctx, a.tenantId), a.roles, body.data);
    if (!checked.ok) return refuse(422, checked.error, checked.detail);
    const agentId = newId();
    const minted = mintAgentToken(a.tenantId, agentId);
    const refused = await audited(a, "admin.agent_created", agentId, {
      name: body.data.name,
      ...checked.policy,
    });
    if (refused !== null) return refused;
    try {
      const agent = await ctx.store.create({
        id: agentId,
        tenantId: a.tenantId,
        name: body.data.name,
        description: body.data.description,
        ...checked.policy,
        tokenSha256: minted.sha256,
        createdBy: a.personId,
      });
      // Nothing is cached for a new id; this tells the run scheduler a new agent exists, so a tenant
      // it had backed off (ADR-0650) is considered again on the next tick rather than when it lapses.
      ctx.directory.forget(a.tenantId, agentId);
      return json(201, { agent: agentView(agent), token: minted.token }, NO_STORE);
    } catch (err) {
      if (err instanceof AgentNameTaken) return refuse(409, "agent_name_taken", err.message);
      throw err;
    }
  };

  const read: Handler = async ({ principal, params }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const agentId = agentIdOf(params);
    if (agentId === null) return refuse(404, "agent_not_found", "no such agent");
    const agent = await ctx.store.get(a.tenantId, agentId);
    if (agent === null) return refuse(404, "agent_not_found", "no such agent");
    return json(200, {
      agent: agentView(agent),
      autonomy: agentAutonomyTable(
        (await servedTo(ctx, a.tenantId)).operations,
        new Set(agent.automaticWrites),
      ),
    });
  };

  const policy: Handler = async ({ principal, params, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const agentId = agentIdOf(params);
    if (agentId === null) return refuse(404, "agent_not_found", "no such agent");
    const body = PolicyBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const checked = checkAgentPolicy(await servedTo(ctx, a.tenantId), a.roles, body.data);
    if (!checked.ok) return refuse(422, checked.error, checked.detail);
    const existing = await ctx.store.get(a.tenantId, agentId);
    if (existing === null) return refuse(404, "agent_not_found", "no such agent");
    if (existing.status === "revoked")
      return refuse(409, "agent_revoked", "a revoked agent cannot be changed");
    const refused = await audited(a, "admin.agent_policy_changed", agentId, { ...checked.policy });
    if (refused !== null) return refused;
    const updated = await ctx.store.updatePolicy(a.tenantId, agentId, checked.policy, a.personId);
    ctx.directory.forget(a.tenantId, agentId);
    if (updated === null)
      return refuse(409, "agent_revoked", "the agent was revoked before the change landed");
    return json(200, { agent: agentView(updated) });
  };

  const status: Handler = async ({ principal, params, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const agentId = agentIdOf(params);
    if (agentId === null) return refuse(404, "agent_not_found", "no such agent");
    const body = StatusBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const to: AgentStatus = body.data.status;
    const from = AGENT_STATUSES.filter((s) => AGENT_STATUS_TRANSITIONS[s].includes(to));
    const existing = await ctx.store.get(a.tenantId, agentId);
    if (existing === null) return refuse(404, "agent_not_found", "no such agent");
    if (!from.includes(existing.status)) {
      return refuse(
        409,
        "agent_status_conflict",
        `an agent cannot move from '${existing.status}' to '${to}'`,
      );
    }
    const refused = await audited(a, "admin.agent_status_changed", agentId, {
      from: existing.status,
      to,
    });
    if (refused !== null) return refused;
    const updated = await ctx.store.setStatus(a.tenantId, agentId, to, from, a.personId);
    // Forgotten whatever the outcome, so this process stops honouring a suspended or revoked token at
    // once rather than within the cache's lifetime.
    ctx.directory.forget(a.tenantId, agentId);
    if (updated === null) {
      return refuse(
        409,
        "agent_status_conflict",
        "the agent's status changed before this change landed",
      );
    }
    return json(200, { agent: agentView(updated) });
  };

  const rotate: Handler = async ({ principal, params }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const agentId = agentIdOf(params);
    if (agentId === null) return refuse(404, "agent_not_found", "no such agent");
    const existing = await ctx.store.get(a.tenantId, agentId);
    if (existing === null) return refuse(404, "agent_not_found", "no such agent");
    if (existing.status === "revoked")
      return refuse(409, "agent_revoked", "a revoked agent has no token to rotate");
    const minted = mintAgentToken(a.tenantId, agentId);
    const refused = await audited(a, "admin.agent_token_rotated", agentId, {});
    if (refused !== null) return refused;
    const updated = await ctx.store.rotateToken(a.tenantId, agentId, minted.sha256, a.personId);
    ctx.directory.forget(a.tenantId, agentId);
    if (updated === null)
      return refuse(409, "agent_revoked", "the agent was revoked before the rotation landed");
    return json(200, { agent: agentView(updated), token: minted.token }, NO_STORE);
  };

  const self: Handler = async ({ principal }) => {
    if (principal?.principalKind !== "agent" || principal.tenantId === null) {
      return refuse(403, "not_an_agent", "this route answers for an agent's own credential");
    }
    const policyNow = await ctx.directory.policy(principal.tenantId, principal.principalId);
    if (policyNow === null) return refuse(403, "agent_inactive", "this agent is not active");
    return json(200, {
      agentId: policyNow.agentId,
      name: policyNow.name,
      roles: policyNow.roles,
      automaticWrites: [...policyNow.automaticWrites].sort(),
      autonomy: agentAutonomyTable(
        (await servedTo(ctx, principal.tenantId)).operations,
        policyNow.automaticWrites,
      ),
    });
  };

  return [
    { route: route("admin.agents.list", "GET", ["v1", "admin", "agents"]), handler: list },
    { route: route("admin.agents.create", "POST", ["v1", "admin", "agents"]), handler: create },
    { route: route("admin.agents.read", "GET", ["v1", "admin", "agents", id]), handler: read },
    {
      route: route("admin.agents.policy", "POST", ["v1", "admin", "agents", id, "policy"]),
      handler: policy,
    },
    {
      route: route("admin.agents.status", "POST", ["v1", "admin", "agents", id, "status"]),
      handler: status,
    },
    {
      route: route("admin.agents.rotate_token", "POST", [
        "v1",
        "admin",
        "agents",
        id,
        "rotate-token",
      ]),
      handler: rotate,
    },
    { route: route("agent.self.read", "GET", ["v1", "agent", "self"]), handler: self },
  ];
}
