import type { PgConnection } from "@crossengin/kernel-pg";
import type { WorkflowEngine } from "@crossengin/workflow-runtime";
import {
  WorkflowTimerWorker,
  renewWhile,
  type ClaimRenewer,
  type ClaimedTimer,
  type TimerClaimer,
  type TimerProcessor,
} from "@crossengin/workflow-worker";

import { claimDueTimersPerTenant, releaseTimerClaim, renewTimerClaim } from "./timer-claim.js";
import {
  allClaimTenants,
  type ClaimTenantSource,
  type TenantClaimFailure,
} from "./per-tenant-claim.js";
import { runInWorkflowTenant } from "./workflow-tenant-scope.js";

/** The engine surface a timer processor needs — the log-driven, targeted fire from ADR-0177. */
export type TimerFiringEngine = Pick<WorkflowEngine, "fireDueTimersForInstance">;

/** Adapts the Postgres `claimDueTimers` / `releaseTimerClaim` SQL to the worker's `TimerClaimer`. */
export interface BuildTimerClaimerOptions {
  readonly schema?: string;
  /**
   * Where each poll's tenant list comes from (ADR-0623). Absent, every non-deleted tenant is visited
   * (`listClaimTenants`); `dueWorkTenantSource` narrows it to the tenants with due work, so an idle
   * tenant costs a poll nothing. Must answer a superset of the tenants with claimable work, in
   * `ORDER BY id`.
   */
  readonly tenantSource?: ClaimTenantSource;
  /**
   * A tenant whose claim raised. Required: the claim rolls that tenant's transaction back and goes
   * on to the next one, so the failure is otherwise invisible — the poll still returns the other
   * tenants' rows, and an empty share reads exactly like nothing due (ADR-0611).
   */
  /**
   * The engine's held definition ids, asked at every claim (ADR-0640): an item whose instance's
   * definition the engine does not hold is not claimed. Absent, nothing is filtered.
   */
  readonly heldDefinitionIds?: () => readonly string[];
  readonly onTenantClaimFailed: (failure: TenantClaimFailure) => void;
}

/**
 * Adapts the Postgres claim / release SQL to the worker's `TimerClaimer`.
 *
 * The claim is **per tenant** (`claimDueTimersPerTenant`), each tenant in its own transaction under its own
 * context, the job claimer's shape and for its reason: the table carries only a tenant-isolation
 * policy, so the unscoped single statement this replaced claimed nothing for the confined serving
 * role (ADR-0424). Per tenant works for that role and for an exempt one alike, so there is one path.
 * The rotation index lives here, so successive polls start with successive tenants.
 */
export function buildTimerClaimer(
  conn: PgConnection,
  opts: BuildTimerClaimerOptions,
): TimerClaimer {
  const schemaOpt = opts.schema !== undefined ? { schema: opts.schema } : {};
  const tenantSource = opts.tenantSource ?? allClaimTenants(conn, schemaOpt);
  let startAfter: string | null = null;
  return {
    claim: async (o) => {
      const tenantIds = await tenantSource(o.now);
      const result = await claimDueTimersPerTenant(conn, {
        ...o,
        ...schemaOpt,
        tenantIds,
        startAfter,
        onTenantClaimFailed: opts.onTenantClaimFailed,
        ...(opts.heldDefinitionIds !== undefined
          ? { heldDefinitionIds: opts.heldDefinitionIds() }
          : {}),
      });
      // Rotated by id, not by position: a narrowed source answers a different list each poll, so an
      // index into the last one would name a different tenant in this one.
      if (result.lastVisitedTenant !== null) startAfter = result.lastVisitedTenant;
      return result.claimed;
    },
    release: (o) => releaseTimerClaim(conn, { ...o, ...schemaOpt }),
  };
}

/**
 * Adapts the Postgres `renewTimerClaim` to the worker's `ClaimRenewer`, closing over the lease
 * duration + clock so `renew({timerId, workerId})` extends the lease to `now + leaseMs`.
 */
export function buildClaimRenewer(
  conn: PgConnection,
  opts: { readonly leaseMs: number; readonly now?: () => Date; readonly schema?: string },
): ClaimRenewer {
  const now = opts.now ?? (() => new Date());
  const schemaOpt = opts.schema !== undefined ? { schema: opts.schema } : {};
  return {
    renew: (o) =>
      renewTimerClaim(conn, {
        ...o,
        now: now().toISOString(),
        leaseMs: opts.leaseMs,
        ...schemaOpt,
      }),
  };
}

/** Lease-renewal config for a processor: heartbeat a claim while a slow fire runs. */
export interface TimerRenewalConfig {
  readonly renewer: ClaimRenewer;
  readonly workerId: string;
  readonly intervalMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly onLeaseLost?: () => void;
}

/**
 * A `TimerProcessor` that fires a claimed timer by advancing its instance from the durable event
 * log (`engine.fireDueTimersForInstance`). One engine serves every tenant: the fire runs inside
 * `runInWorkflowTenant` as the claimed row's tenant, so the engine's reads are made under that
 * tenant's context (ADR-0611), and the correct `tenant_id` rides on each appended event. Firing is idempotent — an already-fired timer
 * is a no-op — which is exactly what the worker's at-least-once retry semantics require.
 */
export function buildTimerProcessor(
  engine: TimerFiringEngine,
  opts: { readonly now?: () => Date; readonly renewal?: TimerRenewalConfig } = {},
): TimerProcessor {
  const now = opts.now ?? (() => new Date());
  const renewal = opts.renewal;
  return {
    process: async (timer: ClaimedTimer) => {
      const fire = runInWorkflowTenant(timer.tenantId, () =>
        engine.fireDueTimersForInstance(timer.instanceId, now().getTime()),
      );
      if (renewal === undefined) {
        await fire;
        return;
      }
      // Heartbeat the lease while the fire runs, so a slow instance advance isn't stolen.
      await renewWhile(fire, {
        renewer: renewal.renewer,
        timerId: timer.timerId,
        workerId: renewal.workerId,
        tenantId: timer.tenantId,
        intervalMs: renewal.intervalMs,
        sleep: renewal.sleep,
        ...(renewal.onLeaseLost !== undefined ? { onLeaseLost: renewal.onLeaseLost } : {}),
      });
    },
  };
}

export interface BuildWorkflowTimerWorkerInput {
  readonly conn: PgConnection;
  readonly engine: TimerFiringEngine;
  readonly workerId: string;
  readonly schema?: string;
  readonly batchLimit?: number;
  readonly leaseMs?: number;
  readonly idlePollMs?: number;
  readonly activePollMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onError?: (err: unknown) => void;
  /** A tenant whose claim raised and was rolled back alone; see `buildTimerClaimer`. */
  readonly onTenantClaimFailed: (failure: TenantClaimFailure) => void;
  readonly onBatch?: (result: { claimed: number }) => void;
  /** Enable lease renewal during a fire, heartbeating every N ms (default: off). Needs `leaseMs`. */
  readonly renewIntervalMs?: number;
}

/**
 * Wires the three P2 primitives into a runnable distributed timer worker: the Postgres claim
 * (`FOR UPDATE SKIP LOCKED`) behind a `TimerClaimer`, a log-driven fire behind a `TimerProcessor`,
 * and the poll loop. Many of these run against one queue; each claims a disjoint batch and fires
 * its instances. `now` drives both the claim's due-check and the fire's clock so they agree.
 */
export function buildWorkflowTimerWorker(
  input: BuildWorkflowTimerWorkerInput,
): WorkflowTimerWorker {
  const claimer = buildTimerClaimer(input.conn, {
    ...(input.schema !== undefined ? { schema: input.schema } : {}),
    onTenantClaimFailed: input.onTenantClaimFailed,
  });
  // Optional lease renewal: heartbeat the claim while a fire runs so a slow advance isn't stolen.
  // Built whether or not the heartbeat is on: the batch reaffirms every claim before its item starts,
  // which is what keeps an item queued behind a slow one from running on a lease it no longer holds.
  const claimRenewer = buildClaimRenewer(input.conn, {
    leaseMs: input.leaseMs ?? 30_000,
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.schema !== undefined ? { schema: input.schema } : {}),
  });
  const renewal: TimerRenewalConfig | undefined =
    input.renewIntervalMs !== undefined
      ? {
          renewer: claimRenewer,
          workerId: input.workerId,
          intervalMs: input.renewIntervalMs,
          sleep: input.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        }
      : undefined;
  const processor = buildTimerProcessor(input.engine, {
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(renewal !== undefined ? { renewal } : {}),
  });
  return new WorkflowTimerWorker({
    workerId: input.workerId,
    claimer,
    processor,
    claimRenewer,
    ...(input.batchLimit !== undefined ? { batchLimit: input.batchLimit } : {}),
    ...(input.leaseMs !== undefined ? { leaseMs: input.leaseMs } : {}),
    ...(input.idlePollMs !== undefined ? { idlePollMs: input.idlePollMs } : {}),
    ...(input.activePollMs !== undefined ? { activePollMs: input.activePollMs } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
    ...(input.onError !== undefined ? { onError: input.onError } : {}),
    ...(input.onBatch !== undefined ? { onBatch: input.onBatch } : {}),
  });
}
