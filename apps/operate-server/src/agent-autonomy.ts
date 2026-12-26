import type { Handler, HandlerOutput, HandlerRegistry } from "@crossengin/api-gateway-runtime";
import type { RouteSpec } from "@crossengin/operate-runtime";

import type { AgentPolicy } from "./agent-identity.js";
import { RECORD_SEARCH_OPERATION } from "./record-search-routes.js";

/**
 * The autonomy rule (ADR-0501): for every operation this server answers, whether an agent may do it on
 * its own, must have a person approve it, or may never do it at all — decided **here**, on the
 * server, and never in an agent's prompt, because a prompt can be talked out of a rule and the server
 * cannot.
 *
 * ## The three levels
 *
 *  - `automatic` — the agent acts and the write lands, attributed to the agent.
 *  - `approval` — refused with `agent_approval_required`; a person must do it, or approve the
 *    agent's proposal to do it through the approval inbox (ADR-0502).
 *  - `person_only` — refused with `agent_person_only`, and no grant can change that.
 *
 * ## What decides the level
 *
 * The route's **action**, through `ACTION_AUTONOMY`, a total map so a seventh action is a compile
 * error rather than an action inheriting a default:
 *
 *  - reads (`list`, `read`) are automatic: an agent reads only what its roles let it read, and a read
 *    changes nothing;
 *  - `create` and `update` need approval **unless** the person who set the agent up granted that
 *    exact `Entity.action` (`automaticWrites`). They are not automatic by default because no rule
 *    derivable from the manifest makes them safe — measured on `erp-core`: creating a `FixedAsset`
 *    puts it in service so the depreciation job posts against it, creating a `GoodsReceipt` posts
 *    inventory, and a `FiscalPeriod` starts `open`. A lifecycle does not save it either, since those
 *    are lifecycle and lifecycle-free entities alike;
 *  - `delete` and `transition` always need a person. A delete is irreversible, and a transition is
 *    where a document is approved, posted, sent or paid — the maker-checker control exists so one
 *    actor cannot both make and approve, and an agent approving its own bill would remove it.
 *
 * Every operation that is **not** an entity route — platform administration, settings, credentials,
 * design review, reports, the AI assist routes, and anything added later — is `person_only`, except
 * the few read-only routes an agent needs to discover its tools (`AGENT_READABLE_OPERATIONS`). That
 * default is what makes the rule total: a route somebody adds next year is closed to agents until
 * somebody decides otherwise, rather than open until somebody remembers.
 *
 * Roles still apply first-class and separately: the gate decides whether an agent may act *alone*,
 * and the handler then asks whether the agent's roles allow the act at all. A grant of automatic
 * writes on an entity the agent's roles cannot write is useless rather than dangerous.
 */

export const AGENT_AUTONOMY_LEVELS = ["automatic", "approval", "person_only"] as const;
export type AgentAutonomyLevel = (typeof AGENT_AUTONOMY_LEVELS)[number];

type RouteAction = RouteSpec["action"];

/** `grantable` is `approval` unless the agent holds the exact automatic-write grant. */
export const ACTION_AUTONOMY: Readonly<Record<RouteAction, AgentAutonomyLevel | "grantable">> = {
  list: "automatic",
  read: "automatic",
  create: "grantable",
  update: "grantable",
  delete: "approval",
  transition: "approval",
};

/** The actions an automatic-write grant may name. Derived, so the grammar and the map cannot differ. */
export const GRANTABLE_ACTIONS: readonly RouteAction[] = (
  Object.keys(ACTION_AUTONOMY) as RouteAction[]
).filter((a) => ACTION_AUTONOMY[a] === "grantable");

/**
 * Non-entity operations an agent may call on its own: the two descriptions of this deployment an
 * agent needs to know what it can call, and its own policy. All three are reads.
 */
export const AGENT_READABLE_OPERATIONS: ReadonlySet<string> = new Set([
  "meta.openapi.read",
  "meta.schema.read",
  "agent.self.read",
]);

/**
 * Non-entity reads that are made **of entity reads** (ADR-0642): record search runs each entity's own
 * list handler as the caller, through the registry this gate wraps, so every list it runs for an agent
 * is decided here again as a `list` — automatic, and refused like any other read the agent's roles do
 * not allow. Letting the composite through adds nothing the agent could not read one list at a time.
 */
export const AGENT_COMPOSITE_READ_OPERATIONS: ReadonlySet<string> = new Set([
  RECORD_SEARCH_OPERATION,
]);

/**
 * Non-entity operations about an agent's **own** requests for a person's approval (ADR-0502): filing
 * one, listing its own, withdrawing one. Each acts only on rows the agent itself filed, and filing
 * changes nothing a person has not approved — which is why these are the agent's to call alone while
 * deciding a proposal is a person's.
 */
export const AGENT_SELF_SERVICE_OPERATIONS: ReadonlySet<string> = new Set([
  "agent.proposals.file",
  "agent.proposals.list",
  "agent.proposals.withdraw",
]);

export const AGENT_REFUSAL_CODES = {
  approval: "agent_approval_required",
  personOnly: "agent_person_only",
  inactive: "agent_inactive",
} as const;

export interface AgentOperation {
  readonly entity: string;
  readonly action: RouteAction;
  /** The transition's name, for a `transition`. */
  readonly transition: string | null;
}

/** Every entity operation this server answers, by operation id. */
export function agentOperationIndex(
  routeSpecs: readonly RouteSpec[],
): ReadonlyMap<string, AgentOperation> {
  const index = new Map<string, AgentOperation>();
  for (const spec of routeSpecs) {
    index.set(spec.operationId, {
      entity: spec.entity,
      action: spec.action,
      transition: spec.transition?.name ?? null,
    });
  }
  return index;
}

export interface AgentAutonomyDecision {
  readonly level: AgentAutonomyLevel;
  /** One sentence a person or an agent can act on. */
  readonly reason: string;
}

export function decideAgentAutonomy(
  index: ReadonlyMap<string, AgentOperation>,
  operationId: string,
  automaticWrites: ReadonlySet<string>,
): AgentAutonomyDecision {
  if (AGENT_READABLE_OPERATIONS.has(operationId)) {
    return { level: "automatic", reason: "an agent may read this deployment's own description" };
  }
  if (AGENT_COMPOSITE_READ_OPERATIONS.has(operationId)) {
    return {
      level: "automatic",
      reason:
        "a search runs each entity's own list as the agent, and each list read is decided again",
    };
  }
  if (AGENT_SELF_SERVICE_OPERATIONS.has(operationId)) {
    return {
      level: "automatic",
      reason: "an agent may file and manage its own proposals for a person",
    };
  }
  const op = index.get(operationId);
  if (op === undefined) {
    return {
      level: "person_only",
      reason: "this operation is not an entity route; only a person may perform it",
    };
  }
  const base = ACTION_AUTONOMY[op.action];
  if (base !== "grantable") {
    return {
      level: base,
      reason:
        base === "automatic"
          ? "reads are automatic for an agent its roles allow"
          : op.action === "delete"
            ? "deleting a record needs a person"
            : `the '${op.transition ?? "?"}' transition on ${op.entity} needs a person`,
    };
  }
  const grant = `${op.entity}.${op.action}`;
  return automaticWrites.has(grant)
    ? { level: "automatic", reason: `this agent is granted ${grant} without approval` }
    : {
        level: "approval",
        reason: `${grant} needs a person's approval; it is not granted to this agent`,
      };
}

export interface AgentAutonomyRow {
  readonly operationId: string;
  readonly entity: string | null;
  readonly action: RouteAction | null;
  readonly level: AgentAutonomyLevel;
}

/** The whole table, in operation-id order, for the agent's own policy route and the console. */
export function agentAutonomyTable(
  index: ReadonlyMap<string, AgentOperation>,
  automaticWrites: ReadonlySet<string>,
): readonly AgentAutonomyRow[] {
  const rows: AgentAutonomyRow[] = [];
  for (const [operationId, op] of index) {
    rows.push({
      operationId,
      entity: op.entity,
      action: op.action,
      level: decideAgentAutonomy(index, operationId, automaticWrites).level,
    });
  }
  return rows.sort((a, b) => a.operationId.localeCompare(b.operationId));
}

/** Where the gate learns what an authenticated agent may do. Absent ⇒ every agent is refused. */
export interface AgentPolicySource {
  policy(tenantId: string, agentId: string): Promise<AgentPolicy | null>;
}

export interface AgentAutonomyGateOptions {
  readonly index: ReadonlyMap<string, AgentOperation>;
  readonly policies: AgentPolicySource | null;
  /** Each refusal, for the boot log and tests. */
  readonly onRefused?: (event: {
    readonly operationId: string;
    readonly agentId: string;
    readonly code: string;
  }) => void;
}

function refuse(
  status: number,
  error: string,
  detail: string,
  operationId: string,
  extra: Readonly<Record<string, string>> = {},
): HandlerOutput {
  return { kind: "json", status, body: { error, detail, operationId, ...extra } };
}

/** Where an agent refused for approval files its request instead (ADR-0502). */
export const AGENT_PROPOSAL_ROUTE = "POST /v1/agent/proposals";

export function withAgentAutonomy(
  handler: Handler,
  operationId: string,
  opts: AgentAutonomyGateOptions,
): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal?.principalKind !== "agent") return handler(input);
    const report = (code: string): void =>
      opts.onRefused?.({ operationId, agentId: principal.principalId, code });
    // Fail closed: a server that can authenticate an agent and cannot read its policy refuses it,
    // rather than letting it act under a rule nobody consulted.
    const policy =
      principal.tenantId === null || opts.policies === null
        ? null
        : await opts.policies.policy(principal.tenantId, principal.principalId);
    if (policy === null) {
      report(AGENT_REFUSAL_CODES.inactive);
      return refuse(403, AGENT_REFUSAL_CODES.inactive, "this agent is not active", operationId);
    }
    const decision = decideAgentAutonomy(opts.index, operationId, policy.automaticWrites);
    if (decision.level === "automatic") return handler(input);
    const code =
      decision.level === "approval" ? AGENT_REFUSAL_CODES.approval : AGENT_REFUSAL_CODES.personOnly;
    report(code);
    // An approval refusal says where the request goes instead, with the operation id it needs, so an
    // agent can turn it into a proposal without being told how in its prompt.
    return refuse(
      403,
      code,
      decision.reason,
      operationId,
      decision.level === "approval" ? { propose: AGENT_PROPOSAL_ROUTE } : {},
    );
  };
}

/**
 * Applies the rule to **every** registered handler, in place — `applyTenantStatusGate`'s shape and for
 * its reason: a rule covering only the routes somebody remembered is not a rule.
 */
export function applyAgentAutonomyGate(
  registry: HandlerRegistry,
  opts: AgentAutonomyGateOptions,
): number {
  let wrapped = 0;
  for (const operationId of registry.operationIds()) {
    const handler = registry.resolve(operationId);
    if (handler === null) continue;
    registry.register(operationId, withAgentAutonomy(handler, operationId, opts));
    wrapped += 1;
  }
  return wrapped;
}

/** The `[agents]` boot line. */
export function formatAgentSurface(input: {
  readonly adminRoles: readonly string[];
  readonly index: ReadonlyMap<string, AgentOperation>;
}): string {
  let reads = 0;
  let grantable = 0;
  let approval = 0;
  for (const op of input.index.values()) {
    const base = ACTION_AUTONOMY[op.action];
    if (base === "automatic") reads += 1;
    else if (base === "grantable") grantable += 1;
    else approval += 1;
  }
  const managed =
    input.adminRoles.length === 0
      ? "no --agent-admin-role, so no person can create one"
      : `managed by ${input.adminRoles.join(", ")} at /v1/admin/agents`;
  return (
    `[agents] agent identities: ${managed}; autonomy over ${input.index.size} entity operation(s): ` +
    `${reads} read(s) automatic, ${grantable} write(s) need approval unless granted per agent, ` +
    `${approval} delete(s)/transition(s) always need a person; every other route is person-only`
  );
}
