import type { JobQueueVisibility } from "./job-claim.js";

/**
 * What a mounted workflow engine can be asked to do in this deployment, said at boot.
 *
 * The engine executes instances; nothing in the deployed binary creates one. No route publishes a
 * definition, starts an instance or submits a signal — the two surfaces that mount the engine are
 * the cancellation route and the worker fleet, and both act only on instances that already exist —
 * so on a deployment that has not written instances by another route, the cancellation route answers
 * an unknown instance for every id and the workers find nothing due. That is deliberate rather than
 * an omission (see `WORKFLOW_ENGINE_UNREACHABLE_REASONS`), and an absence that is deliberate still
 * has to be said, or a mounted engine reads as a working one.
 */
export const WORKFLOW_ENGINE_UNREACHABLE_REASONS = [
  // A definition is loaded once at boot into the engine's map, so a definition published over a
  // route would not reach the engine until a restart: the route would report success and change
  // nothing a request can observe.
  "definitions_load_at_boot",
  // `engine_reads_are_unscoped` was the second reason, and ADR-0611 retired it: the engine's reads
  // are scoped by the caller's `runInWorkflowTenant`, the timer and activity claims run per tenant,
  // and the cancellation route runs as the credential's tenant, so the confined serving role reads
  // and advances an instance. A reason with no case left is not a reason (ADR-0375).
] as const;
export type WorkflowEngineUnreachableReason = (typeof WORKFLOW_ENGINE_UNREACHABLE_REASONS)[number];

/** A total map, so a fifth visibility is a compile error here rather than a silent boot line. */
const EVENTS_VISIBILITY_WARNING: Readonly<Record<JobQueueVisibility, string | null>> = {
  visible: null,
  // The serving role's expected state since ADR-0611: the claims run per tenant and every engine
  // read is made as the instance's tenant, so a confined connection serves the engine.
  confined_by_rls: null,
  unguarded: "meta.workflow_events carries no row-level security for this connection",
  absent: "meta.workflow_events does not exist for this connection",
};

export interface WorkflowEngineReachInput {
  readonly cancellationRoute: boolean;
  readonly workers: boolean;
  /** `meta.workflow_events` as this connection sees it; `null` when it was not asked. */
  readonly eventsVisibility: JobQueueVisibility | null;
}

export interface WorkflowEngineReachLine {
  readonly level: "info" | "warn";
  readonly line: string;
}

export function formatWorkflowEngineReach(
  input: WorkflowEngineReachInput,
): readonly WorkflowEngineReachLine[] {
  const mountedFor = [
    ...(input.cancellationRoute ? ["the cancellation route"] : []),
    ...(input.workers ? ["the worker fleet"] : []),
  ];
  const lines: WorkflowEngineReachLine[] = [
    {
      level: "info",
      line:
        `[workflow] engine mounted for ${mountedFor.length > 0 ? mountedFor.join(" and ") : "nothing"}; ` +
        "no route publishes a definition, starts an instance or submits a signal, so it acts only on " +
        "instances another process wrote",
    },
  ];
  const warning =
    input.eventsVisibility === null ? null : EVENTS_VISIBILITY_WARNING[input.eventsVisibility];
  if (warning !== null) lines.push({ level: "warn", line: `[workflow] ${warning}` });
  return lines;
}
