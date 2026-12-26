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

/** A scheduled activity claimed by a worker for execution — what a worker needs to run its handler. */
export interface ClaimedActivity {
  readonly activityId: string;
  /**
   * The instance's **`wfi_…` id**, not `meta.workflow_activities.instance_id`'s UUID — the same fix
   * as `ClaimedTimer.instanceId`, and for the same reason. `engine.executeScheduledActivity` looks
   * the instance up through `WorkflowInstanceIdResolver`, which matches the TEXT column, so a UUID
   * resolved to `null` and the handler ran for no instance at all without raising.
   */
  readonly instanceId: string;
  readonly tenantId: string;
  readonly definitionActivityKey: string;
  readonly kind: string;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly claimExpiresAt: string;
}

export interface ClaimDueActivitiesOptions {
  readonly workerId: string;
  readonly now: string;
  readonly limit?: number;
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
  readonly activity_id: unknown;
  /** `meta.workflow_instances.instance_id`, joined in — see `ClaimedActivity.instanceId`. */
  readonly instance_id: unknown;
  readonly tenant_id: unknown;
  readonly definition_activity_key: unknown;
  readonly kind: unknown;
  readonly attempt_number: unknown;
  readonly max_attempts: unknown;
  readonly claim_expires_at: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v instanceof Date ? v.toISOString() : String(v ?? "");
}
function int(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))
      ? Number(v)
      : fallback;
}

/**
 * Atomically claims up to `limit` `scheduled` activities for a worker, leasing each for `leaseMs`,
 * using `FOR UPDATE SKIP LOCKED` — so concurrent workers get disjoint batches and never execute the
 * same activity twice. An activity is claimable when it is unclaimed **or** its lease lapsed (so a
 * crashed worker's activities are recovered). Executing an activity flips its status out of
 * `scheduled` (running → succeeded/failed), removing it from the claim set. With `tenantId` it is
 * confined to one tenant and meant to run under that tenant's context — the form
 * `claimDueActivitiesPerTenant` uses (ADR-0611); `tenant_id` rides back per row either way.
 * (The engine's deferred-scheduling mode — leaving activities `scheduled` for a worker rather than
 * running them inline — is the follow-up; this is the queue substrate it plugs into.)
 */
export async function claimDueActivities(
  conn: PgConnection,
  options: ClaimDueActivitiesOptions,
): Promise<readonly ClaimedActivity[]> {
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
                       WHERE hi.id = workflow_activities.instance_id
                         AND hd.definition_id = ANY($${String(5 + tenantParam.length)}::text[]))`;
  }
  const result = await conn.query<ClaimRow>(
    `WITH due AS (
       SELECT id
         FROM ${schema}.workflow_activities
        WHERE status = 'scheduled'
          AND scheduled_at <= $1::timestamptz
          AND (claimed_by IS NULL OR claim_expires_at IS NULL OR claim_expires_at < $1::timestamptz)${tenantPredicate}${heldPredicate}
        ORDER BY scheduled_at ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     UPDATE ${schema}.workflow_activities a
        SET claimed_by = $3, claim_expires_at = $4::timestamptz
       FROM due, ${schema}.workflow_instances i
      WHERE a.id = due.id AND i.id = a.instance_id
     RETURNING a.activity_id, i.instance_id, a.tenant_id, a.definition_activity_key, a.kind,
               a.attempt_number, a.max_attempts, a.claim_expires_at`,
    [options.now, limit, options.workerId, claimExpiresAt, ...tenantParam, ...heldParam],
  );

  return result.rows.map((r) => ({
    activityId: str(r.activity_id),
    instanceId: str(r.instance_id),
    tenantId: str(r.tenant_id),
    definitionActivityKey: str(r.definition_activity_key),
    kind: str(r.kind),
    attemptNumber: int(r.attempt_number, 1),
    maxAttempts: int(r.max_attempts, 1),
    claimExpiresAt: str(r.claim_expires_at),
  }));
}

/**
 * Hands a claimed-but-unexecuted activity back for immediate re-claim (scoped to the owning worker),
 * under the activity's own tenant context for `releaseTimerClaim`'s reason.
 */
export async function releaseActivityClaim(
  conn: PgConnection,
  options: {
    readonly activityId: string;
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
      `UPDATE ${schema}.workflow_activities
          SET claimed_by = NULL, claim_expires_at = NULL
        WHERE activity_id = $1 AND claimed_by = $2 AND status = 'scheduled' AND tenant_id = $3::uuid`,
      [options.activityId, options.workerId, options.tenantId],
    ),
  );
}

/**
 * Extends the lease on an activity this worker still holds (for a slow handler). Returns `true`
 * only if the row updated — still `scheduled` AND still owned; `false` means the lease was lost.
 */
export async function renewActivityClaim(
  conn: PgConnection,
  options: {
    readonly activityId: string;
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
      `UPDATE ${schema}.workflow_activities
          SET claim_expires_at = $3::timestamptz
        WHERE activity_id = $1 AND claimed_by = $2 AND status = 'scheduled' AND tenant_id = $4::uuid`,
      [options.activityId, options.workerId, claimExpiresAt, options.tenantId],
    ),
  );
  return (result.rowCount ?? 0) > 0;
}

export interface ClaimDueActivitiesPerTenantOptions extends Omit<
  ClaimDueActivitiesOptions,
  "tenantId"
> {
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
 * Claims due activity rows one tenant at a time, each in its own transaction under that tenant's context
 * (ADR-0611), so the confined serving role claims at all.
 *
 * The table carries one tenant-isolation policy and nothing else, so the unscoped `claimDueActivities` matched
 * **0 rows** as that role — silently, which reads exactly like a queue with nothing due — and
 * `--workflow-workers` advanced nothing in any deployment that does not connect as the table's owner.
 * The tenant is a fact about the row, enumerated from `meta.tenants` (no row security), the job
 * queue's answer for the same reason; see `claimAcrossTenants` for why each tenant commits alone.
 */
export async function claimDueActivitiesPerTenant(
  conn: PgConnection,
  options: ClaimDueActivitiesPerTenantOptions,
): Promise<ClaimAcrossTenantsResult<ClaimedActivity>> {
  const { tenantIds, startIndex, startAfter, onTenantClaimFailed, ...claimOpts } = options;
  return claimAcrossTenants<ClaimedActivity>(conn, {
    tenantIds,
    limit: options.limit ?? DEFAULT_LIMIT,
    ...(startIndex !== undefined ? { startIndex } : {}),
    ...(startAfter !== undefined ? { startAfter } : {}),
    onTenantClaimFailed,
    claimFor: (tx, tenantId, cap) => claimDueActivities(tx, { ...claimOpts, limit: cap, tenantId }),
  });
}
