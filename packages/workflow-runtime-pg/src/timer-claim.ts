import { assertScopeTenantId, type PgConnection } from "@crossengin/kernel-pg";

import {
  claimAcrossTenants,
  type ClaimAcrossTenantsResult,
  type TenantClaimFailure,
} from "./per-tenant-claim.js";
import { withTenantContext } from "./tenant-context.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_SCHEMA = "meta";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_LIMIT = 20;

/** A timer claimed by a worker for firing — the fields a worker needs to advance the instance. */
export interface ClaimedTimer {
  readonly timerId: string;
  /**
   * The instance's **`wfi_…` id**, not `meta.workflow_timers.instance_id`'s UUID.
   *
   * It used to be the UUID, and that made the whole worker a silent no-op. A processor calls
   * `engine.fireDueTimersForInstance(timer.instanceId, …)`, whose only lookup is
   * `WorkflowInstanceIdResolver` — `SELECT id FROM meta.workflow_instances WHERE instance_id = $1`,
   * matching the TEXT column. A UUID matches no row, so the resolver answered `null`, the event log
   * returned no events, `projectInstance([])` returned `null`, and `fireDueTimersForInstance`
   * returned `{firedTimerIds: []}` without raising. The timer stayed `scheduled` and was re-claimed
   * on every poll: a loop that claims, does nothing, releases, and never fires. Verified live — the
   * resolver answers `null` for the claimed value and the instance's UUID for its text id.
   */
  readonly instanceId: string;
  readonly tenantId: string;
  readonly timerName: string;
  readonly fireAt: string;
  readonly transitionToTrigger: string | null;
  readonly claimExpiresAt: string;
}

export interface ClaimDueTimersOptions {
  /** Stable id of the claiming worker (recorded on the row for observability + lease ownership). */
  readonly workerId: string;
  /** "Now" as an ISO 8601 instant — a timer is due when `fire_at <= now`. */
  readonly now: string;
  /** Max timers to claim in one batch (default 20). */
  readonly limit?: number;
  /** Lease duration in ms; another worker may re-claim after it lapses (default 30s). */
  readonly leaseMs?: number;
  readonly schema?: string;
  /**
   * Confines the claim to one tenant (`tenant_id = …` inside the `due` CTE). Absent, the claim spans
   * every tenant the session can see, which is every tenant only for a session Postgres exempts from
   * the table's policy and **none** for the confined serving role (ADR-0424). The per-tenant claimer
   * passes it under that tenant's own context; the predicate is the second belt beside the context,
   * and the one that keeps an exempt session from claiming another tenant's rows under it (ADR-0611).
   */
  readonly tenantId?: string;
  /**
   * The business ids (`workflow_definitions.definition_id`) of the definitions the engine holds
   * (ADR-0640). Present, an item is claimed only when its instance's definition is one of them: the
   * engine resolves an instance through its map and answers "fired nothing" for one it does not hold,
   * so such an item would otherwise be claimed and released on every poll, for ever — a definition row
   * that cannot be read is never in the map, and the reloader reports it by name. The item is left as
   * it is, and is claimed on the first poll after its definition loads. Absent, nothing is filtered.
   */
  readonly heldDefinitionIds?: readonly string[];
}

interface ClaimRow {
  readonly timer_id: unknown;
  /** `meta.workflow_instances.instance_id`, joined in — see `ClaimedTimer.instanceId`. */
  readonly instance_id: unknown;
  readonly tenant_id: unknown;
  readonly timer_name: unknown;
  readonly fire_at: unknown;
  readonly transition_to_trigger: unknown;
  readonly claim_expires_at: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v instanceof Date ? v.toISOString() : String(v ?? "");
}

/**
 * Atomically claims up to `limit` due `scheduled` timers for a worker, leasing each for `leaseMs`.
 * Uses `FOR UPDATE SKIP LOCKED` so concurrent workers never claim the same timer — each gets a
 * disjoint batch, and locked rows are skipped rather than blocked on. A timer is claimable when it
 * is unclaimed **or** its previous claim's lease has expired (so a crashed worker's timers are
 * recovered). The lease is advisory: firing the timer flips its status to `fired`, which removes it
 * from the `scheduled` claim set entirely. With `tenantId` it is confined to one tenant and meant to
 * run under that tenant's context — the form `claimDueTimersPerTenant` uses; without it, it spans
 * every tenant only for a session exempt from the table's policy and **none** for a confined one.
 */
export async function claimDueTimers(
  conn: PgConnection,
  options: ClaimDueTimersOptions,
): Promise<readonly ClaimedTimer[]> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`invalid limit: ${String(limit)}`);
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isInteger(leaseMs) || leaseMs < 1)
    throw new Error(`invalid leaseMs: ${String(leaseMs)}`);
  const claimExpiresAt = new Date(new Date(options.now).getTime() + leaseMs).toISOString();

  let tenantPredicate = "";
  const tenantParam: string[] = [];
  if (options.tenantId !== undefined) {
    assertScopeTenantId(options.tenantId);
    tenantParam.push(options.tenantId);
    tenantPredicate = "\n          AND tenant_id = $5::uuid";
  }
  let heldPredicate = "";
  const heldParam: (readonly string[])[] = [];
  if (options.heldDefinitionIds !== undefined) {
    heldParam.push(options.heldDefinitionIds);
    heldPredicate = `
          AND EXISTS (SELECT 1 FROM ${schema}.workflow_instances hi
                        JOIN ${schema}.workflow_definitions hd ON hd.id = hi.definition_id
                       WHERE hi.id = workflow_timers.instance_id
                         AND hd.definition_id = ANY($${String(5 + tenantParam.length)}::text[]))`;
  }
  const result = await conn.query<ClaimRow>(
    `WITH due AS (
       SELECT id
         FROM ${schema}.workflow_timers
        WHERE status = 'scheduled'
          AND fire_at <= $1::timestamptz
          AND (claimed_by IS NULL OR claim_expires_at IS NULL OR claim_expires_at < $1::timestamptz)${tenantPredicate}${heldPredicate}
        ORDER BY fire_at ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     UPDATE ${schema}.workflow_timers t
        SET claimed_by = $3, claim_expires_at = $4::timestamptz
       FROM due, ${schema}.workflow_instances i
      WHERE t.id = due.id AND i.id = t.instance_id
     RETURNING t.timer_id, i.instance_id, t.tenant_id, t.timer_name, t.fire_at,
               t.transition_to_trigger, t.claim_expires_at`,
    [options.now, limit, options.workerId, claimExpiresAt, ...tenantParam, ...heldParam],
  );

  return result.rows.map((r) => ({
    timerId: str(r.timer_id),
    instanceId: str(r.instance_id),
    tenantId: str(r.tenant_id),
    timerName: str(r.timer_name),
    fireAt: str(r.fire_at),
    transitionToTrigger:
      typeof r.transition_to_trigger === "string" ? r.transition_to_trigger : null,
    claimExpiresAt: str(r.claim_expires_at),
  }));
}

/**
 * Releases a worker's claim on a timer (clears `claimed_by` / `claim_expires_at`) without firing
 * it — so a worker that fails to process a claimed timer can hand it straight back for immediate
 * re-claim rather than waiting for the lease to lapse. No-op if the timer is no longer claimed by
 * this worker.
 *
 * Under the timer's own tenant context, with the tenant in the predicate as well: the table carries
 * one tenant-isolation policy, so without the context a session that policy confines matches 0 rows
 * and the release silently does nothing; the predicate keeps an exempt session to the same row.
 */
export async function releaseTimerClaim(
  conn: PgConnection,
  options: {
    readonly timerId: string;
    readonly workerId: string;
    readonly tenantId: string;
    readonly schema?: string;
  },
): Promise<void> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  await withTenantContext(conn, options.tenantId, (tx) =>
    tx.query(
      `UPDATE ${schema}.workflow_timers
          SET claimed_by = NULL, claim_expires_at = NULL
        WHERE timer_id = $1 AND claimed_by = $2 AND status = 'scheduled' AND tenant_id = $3::uuid`,
      [options.timerId, options.workerId, options.tenantId],
    ),
  );
}

/**
 * Extends the lease on a timer this worker still holds — for a slow fire, so another worker doesn't
 * steal it when the original lease lapses mid-process. Returns `true` only if the row was updated:
 * the timer must still be `scheduled` AND still `claimed_by` this worker. A `false` means the lease
 * was lost (stolen after expiry, or the timer already fired) — the caller should stop, since another
 * worker may now own the fire.
 */
export async function renewTimerClaim(
  conn: PgConnection,
  options: {
    readonly timerId: string;
    readonly workerId: string;
    readonly tenantId: string;
    readonly now: string;
    readonly leaseMs?: number;
    readonly schema?: string;
  },
): Promise<boolean> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isInteger(leaseMs) || leaseMs < 1)
    throw new Error(`invalid leaseMs: ${String(leaseMs)}`);
  const claimExpiresAt = new Date(new Date(options.now).getTime() + leaseMs).toISOString();
  const result = await withTenantContext(conn, options.tenantId, (tx) =>
    tx.query(
      `UPDATE ${schema}.workflow_timers
          SET claim_expires_at = $3::timestamptz
        WHERE timer_id = $1 AND claimed_by = $2 AND status = 'scheduled' AND tenant_id = $4::uuid`,
      [options.timerId, options.workerId, claimExpiresAt, options.tenantId],
    ),
  );
  return (result.rowCount ?? 0) > 0;
}

export interface ClaimDueTimersPerTenantOptions extends Omit<ClaimDueTimersOptions, "tenantId"> {
  /** The tenants to visit — `listClaimTenants`, read once per poll. */
  readonly tenantIds: readonly string[];
  /** Where in `tenantIds` this poll starts; the caller carries `nextStartIndex` between polls. */
  readonly startIndex?: number;
  /** Starts after this tenant id instead — `claimAcrossTenants`' `startAfter`. */
  readonly startAfter?: string | null;
  /** Told about each tenant whose visit failed and was rolled back. Required, for the job claim's reason. */
  readonly onTenantClaimFailed: (failure: TenantClaimFailure) => void;
}

/**
 * Claims due timer rows one tenant at a time, each in its own transaction under that tenant's context
 * (ADR-0611), so the confined serving role claims at all.
 *
 * The table carries one tenant-isolation policy and nothing else, so the unscoped `claimDueTimers` matched
 * **0 rows** as that role — silently, which reads exactly like a queue with nothing due — and
 * `--workflow-workers` advanced nothing in any deployment that does not connect as the table's owner.
 * The tenant is a fact about the row, enumerated from `meta.tenants` (no row security), the job
 * queue's answer for the same reason; see `claimAcrossTenants` for why each tenant commits alone.
 */
export async function claimDueTimersPerTenant(
  conn: PgConnection,
  options: ClaimDueTimersPerTenantOptions,
): Promise<ClaimAcrossTenantsResult<ClaimedTimer>> {
  const { tenantIds, startIndex, startAfter, onTenantClaimFailed, ...claimOpts } = options;
  return claimAcrossTenants<ClaimedTimer>(conn, {
    tenantIds,
    limit: options.limit ?? DEFAULT_LIMIT,
    ...(startIndex !== undefined ? { startIndex } : {}),
    ...(startAfter !== undefined ? { startAfter } : {}),
    onTenantClaimFailed,
    claimFor: (tx, tenantId, cap) => claimDueTimers(tx, { ...claimOpts, limit: cap, tenantId }),
  });
}
