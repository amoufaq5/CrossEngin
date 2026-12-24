import type { JobDeclaration, RateLimitDeclaration } from "./types.js";

/**
 * The three governance fields of a `JobDeclaration` that bound **who and how often**, as the engine
 * enforces them (ADR-0554). Until then `concurrency`, `rateLimit` and `invokeRoles` were validated,
 * merged across lineage, hashed into `manifestHash` and read by nothing — every shipped pack declares a
 * `concurrency` on at least one job and no engine kept it.
 *
 * - `concurrency.limit` is the most runs of one job that may be **in flight at once for one company**:
 *   claimed by a worker under a lease that has not lapsed. The claim never hands out a run past it;
 *   a run over the limit stays `pending` and is claimed when a slot frees.
 * - `rateLimit` is the most runs of one job that may be **started per period for one company**,
 *   counted from the instant each run was last claimed (`meta.job_runs.claimed_at`). A run over the
 *   limit stays `pending`; nothing is dropped at enqueue, because an enqueue dropped is work lost while
 *   a run held back is work delayed.
 * - `invokeRoles` is who may start a `userInvoked` job by hand: a caller holding none of them is
 *   refused `403 job_invoke_role_required`, in addition to the deployment's own route gate.
 *
 * Both limits are per company because both default to the key `event.data.tenant_id`, and the claim
 * visits one company at a time under its own tenant context (ADR-0440). A declaration naming a finer
 * key (`event.data.<something else>`) is held at the company instead — a wider bucket, so the limit is
 * stricter than declared and never looser — and `keyFinerThanCompany` says so for the boot line.
 * Measured: no shipped declaration names a key other than the company's.
 */

/** The key a limit is counted per when the declaration names no other: the run's company. */
export const COMPANY_LIMIT_KEY = "event.data.tenant_id";

/** A rate-limit period as a window length. A total map, so a fifth period is a compile error here. */
export const RATE_LIMIT_PERIOD_MS: Readonly<Record<RateLimitDeclaration["period"], number>> =
  Object.freeze({
    sec: 1_000,
    min: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
  });

/** What the claim enforces for one job in one company. */
export interface JobClaimLimit {
  readonly jobId: string;
  /** The most runs in flight at once, or `null` for no limit. */
  readonly concurrency: number | null;
  /** The most runs started per window, or `null` for no limit. */
  readonly rate: { readonly limit: number; readonly windowMs: number } | null;
  /** The declaration counts a limit per a finer key than the company; it is held at the company. */
  readonly keyFinerThanCompany: boolean;
}

/** One declaration's claim limit, or `null` when it declares neither a concurrency nor a rate limit. */
export function jobClaimLimit(job: JobDeclaration): JobClaimLimit | null {
  if (job.concurrency === undefined && job.rateLimit === undefined) return null;
  const finer =
    (job.concurrency !== undefined && job.concurrency.key !== COMPANY_LIMIT_KEY) ||
    (job.rateLimit !== undefined && job.rateLimit.key !== COMPANY_LIMIT_KEY);
  return {
    jobId: job.id,
    concurrency: job.concurrency?.limit ?? null,
    rate:
      job.rateLimit === undefined
        ? null
        : { limit: job.rateLimit.limit, windowMs: RATE_LIMIT_PERIOD_MS[job.rateLimit.period] },
    keyFinerThanCompany: finer,
  };
}

/** Every declaration's claim limit, in declaration order, skipping those that declare none. */
export function jobClaimLimits(jobs: Iterable<JobDeclaration>): readonly JobClaimLimit[] {
  const out: JobClaimLimit[] = [];
  for (const job of jobs) {
    const limit = jobClaimLimit(job);
    if (limit !== null) out.push(limit);
  }
  return out;
}

/** The declarations whose `invokeRoles` the caller holds none of, and the roles any of them would admit. */
export interface InvokeRoleRefusal {
  readonly jobIds: readonly string[];
  readonly requiredRoles: readonly string[];
}

/**
 * Whether a caller holding `callerRoles` may start every one of `declarations` by hand.
 *
 * **All or nothing**: an invocation matching two jobs, one of which the caller may start and one it
 * may not, is refused whole rather than enqueuing the permitted half — a 202 naming fewer runs than
 * the action triggers would be a partial answer read as a complete one. A declaration with no
 * `invokeRoles` adds no requirement (the deployment's route gate still applies); an empty list cannot
 * be declared (`invokeRoles` is `.nonempty()`), so "nobody may invoke it" is not expressible here and
 * is said by not declaring a `userInvoked` trigger at all.
 */
export function invokeRoleRefusal(
  declarations: readonly JobDeclaration[],
  callerRoles: readonly string[],
): InvokeRoleRefusal | null {
  const held = new Set(callerRoles);
  const jobIds: string[] = [];
  const required = new Set<string>();
  for (const job of declarations) {
    if (job.invokeRoles === undefined) continue;
    if (job.invokeRoles.some((r) => held.has(r))) continue;
    jobIds.push(job.id);
    for (const r of job.invokeRoles) required.add(r);
  }
  return jobIds.length === 0 ? null : { jobIds, requiredRoles: [...required].sort() };
}
