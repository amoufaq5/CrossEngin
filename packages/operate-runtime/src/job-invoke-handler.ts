import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";

import { SHARED_ROUTE_REFUSALS, type OpenApiRouteRefusal } from "./openapi.js";

/** One job run enqueued by an invocation (deterministic id; `inserted:false` = a duplicate no-op). */
export interface InvokedJobRun {
  readonly jobId: string;
  readonly runId: string;
  readonly inserted: boolean;
}

export interface JobInvocationRequest {
  readonly tenantId: string;
  readonly action: string;
  readonly data: Record<string, unknown>;
  readonly idempotencyKey?: string;
  /**
   * The caller's role names (primary first), so the invoker can hold each matched job to its own
   * `invokeRoles` as the caller's company declares them (ADR-0554). Required: an invoker that is not
   * told who is asking cannot keep a declaration that says who may.
   */
  readonly callerRoles: readonly string[];
  /**
   * Whether the deployment's operator overrode the roles for this action (`--job-invoke-action-role`).
   * An override replaces a declaration's `invokeRoles` for the action — the handler has already held
   * the caller to it — so the invoker does not apply them a second time.
   */
  readonly invokeRolesOverridden: boolean;
}

/**
 * What an invocation came to — four answers, because the four lead a caller to four different acts.
 *
 * `not_served` is the one this used to fold into a 202 (ADR-0469): a run enqueued for a declaration
 * no handler in this deployment serves is never claimed (`claimDueJobs`' `serves` filter), so a
 * `202 Accepted` for it is a falsely-true acceptance — the caller is told the work is queued when
 * nothing will ever do it. It is decided **before** anything is enqueued, so refusing it writes no
 * row. `queue_unavailable` is an enqueue that did not happen: a fact about the queue, not the
 * request, and retryable.
 */
export type JobInvocationOutcome =
  | {
      readonly kind: "enqueued";
      readonly runs: readonly InvokedJobRun[];
      /** Matched declarations no handler serves, which were therefore not enqueued. */
      readonly unservedJobIds: readonly string[];
    }
  | { readonly kind: "no_listener" }
  /**
   * A matched declaration's `invokeRoles` names none of the caller's roles (ADR-0554), decided before
   * anything is enqueued and before whether the job is served, so a caller who may not start a job
   * learns nothing about this deployment's handlers.
   */
  | {
      readonly kind: "role_required";
      readonly jobIds: readonly string[];
      readonly requiredRoles: readonly string[];
    }
  | { readonly kind: "not_served"; readonly jobIds: readonly string[] }
  | { readonly kind: "queue_unavailable" };

/**
 * Enqueues the `userInvoked` jobs that listen for an action. Injected so `operate-runtime` stays
 * pg-free; the operate-server binding calls `enqueueUserInvokedJob`.
 */
export interface JobInvoker {
  invoke(request: JobInvocationRequest): Promise<JobInvocationOutcome>;
}

/** How long a caller is told to wait before retrying an invocation the queue could not take. */
export const JOB_QUEUE_RETRY_AFTER_SECONDS = 30;

/** The invoke route's operation id. */
export const JOB_INVOKE_OPERATION_ID = "meta.jobs.invoke";

/**
 * The refusals the invoke route declares in the API description, beside the route (ADR-0485's rule) —
 * every code `buildJobInvokeHandler` answers but the generic role refusal, which every operation's
 * 403 already describes (ADR-0554, ADR-0559).
 */
export const JOB_INVOKE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.invalidRequest,
  {
    status: "404",
    code: "no_job_for_action",
    sentence: "No `userInvoked` job listens for this action, so nothing was enqueued.",
  },
  {
    status: "409",
    code: "job_not_served",
    sentence:
      "Every job listening for this action is declared and no handler in this deployment serves it, so nothing " +
      "would ever run it; nothing was enqueued. `jobIds` names them.",
    properties: { jobIds: { type: "array", items: { type: "string" } } },
  },
  {
    status: "503",
    code: "job_queue_unavailable",
    sentence: `The job queue could not accept the invocation; nothing was enqueued. Retry after ${String(JOB_QUEUE_RETRY_AFTER_SECONDS)} seconds.`,
  },
  {
    status: "403",
    code: "job_invoke_role_required",
    sentence:
      "A job this action starts declares `invokeRoles` and the caller holds none of them, so nothing was " +
      "enqueued. `jobIds` names the jobs and `requiredRoles` the roles any of which would admit the caller.",
    properties: {
      jobIds: { type: "array", items: { type: "string" } },
      requiredRoles: { type: "array", items: { type: "string" } },
    },
  },
];

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

export interface JobInvokeGateOptions {
  /**
   * The default allow-list: if set, only principals with one of these roles may invoke an action that
   * has no per-action rule (`403` otherwise). Omit to leave un-listed actions open.
   */
  readonly allowedRoles?: ReadonlySet<string>;
  /**
   * Per-action allow-lists, keyed by action. When an action is present here, its role set **overrides**
   * `allowedRoles` for that action (so a specific action can require a different — stricter or
   * different — role than the default). Actions absent here fall back to `allowedRoles`.
   */
  readonly rolesByAction?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Bridges a principal to its role names — required for any allow-list to authorize anyone. */
  readonly principalRoles?: (principal: ResolvedPrincipal | null) => PrincipalRoles;
}

/** The role set governing an action: its per-action override, else the default (or undefined ⇒ open). */
function effectiveAllowedRoles(
  action: string,
  gate: JobInvokeGateOptions,
): ReadonlySet<string> | undefined {
  return gate.rolesByAction?.get(action) ?? gate.allowedRoles;
}

/** The caller's role names, primary first. Fail-closed: no `principalRoles` bridge ⇒ none. */
function callerRoleNames(
  principal: ResolvedPrincipal | null,
  bridge: JobInvokeGateOptions["principalRoles"],
): readonly string[] {
  if (bridge === undefined) return [];
  const { primaryRole, secondaryRoles } = bridge(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

/**
 * `POST /v1/meta/jobs/invoke` — the on-demand producer surface: an authenticated caller runs a
 * `userInvoked` job for their own tenant by naming its `action` (+ optional `data` / `idempotencyKey`
 * for at-least-once dedup). Returns `202` with the enqueued runs (each a durable `job_runs` row the
 * worker fleet drains), `404 no_job_for_action` when no job listens for the action, `409
 * job_not_served` when every listening job is one no handler serves, `503 job_queue_unavailable` when
 * the enqueue itself failed, `400` for a
 * missing action, `403` when the caller's role is not permitted (if role-gated), `403
 * job_invoke_role_required` when a job the action starts declares `invokeRoles` the caller holds none
 * of (decided by the invoker, per company, ADR-0554), `401` when the
 * principal has no tenant. Own-tenant only — the caller's principal tenant is authoritative, never a
 * body field. When `gate.allowedRoles` is set, only those roles may invoke (fail-closed).
 */
export function buildJobInvokeHandler(
  invoker: JobInvoker,
  gate: JobInvokeGateOptions = {},
): Handler {
  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null) return json(401, { error: "tenant_required" });

    const body = parsedBody ?? {};
    const action = typeof body["action"] === "string" ? body["action"].trim() : "";
    if (action.length === 0)
      return json(400, { error: "invalid_request", detail: "action is required" });

    const callerRoles = callerRoleNames(principal, gate.principalRoles);
    const allowed = effectiveAllowedRoles(action, gate);
    if (allowed !== undefined && !callerRoles.some((r) => allowed.has(r))) {
      return json(403, { error: "forbidden", detail: "role not permitted to invoke this action" });
    }

    const rawData = body["data"];
    const data =
      typeof rawData === "object" && rawData !== null && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>)
        : {};
    const idempotencyKey =
      typeof body["idempotencyKey"] === "string" && body["idempotencyKey"].length > 0
        ? (body["idempotencyKey"] as string)
        : undefined;

    // No catch here. The queue's failure is the invoker's to classify — it catches around its own
    // store call and answers `queue_unavailable` having reported the cause, the run ids and the
    // remedy — so a throw reaching this point is a defect (in the planner, the served-set thunk, an
    // injected invoker) and belongs to the dispatch stage, which logs it under the request id. A
    // catch-all here would answer that defect as a retryable 503 claiming the queue was unavailable
    // and record nothing anywhere (ADR-0469's review).
    const outcome: JobInvocationOutcome = await invoker.invoke({
      tenantId,
      action,
      data,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      callerRoles,
      invokeRolesOverridden: gate.rolesByAction?.has(action) === true,
    });
    switch (outcome.kind) {
      case "no_listener":
        return json(404, {
          error: "no_job_for_action",
          detail: `no userInvoked job listens for action '${action}'`,
        });
      case "role_required":
        return json(403, {
          error: "job_invoke_role_required",
          detail:
            `a job action '${action}' starts may only be started by the roles it declares, and the caller ` +
            "holds none of them; nothing was enqueued",
          jobIds: outcome.jobIds,
          requiredRoles: outcome.requiredRoles,
        });
      case "not_served":
        return json(409, {
          error: "job_not_served",
          detail:
            `every userInvoked job listening for action '${action}' is declared and no handler in this ` +
            "deployment serves it, so nothing would ever run it; nothing was enqueued",
          jobIds: outcome.jobIds,
        });
      case "queue_unavailable":
        return {
          kind: "json",
          status: 503,
          headers: { "retry-after": JOB_QUEUE_RETRY_AFTER_SECONDS.toString() },
          body: {
            error: "job_queue_unavailable",
            detail: `the job queue could not accept action '${action}'; nothing was enqueued — retry later`,
          },
        };
      case "enqueued":
        return json(202, {
          action,
          runs: outcome.runs,
          ...(outcome.unservedJobIds.length > 0 ? { unservedJobIds: outcome.unservedJobIds } : {}),
        });
    }
  };
}
