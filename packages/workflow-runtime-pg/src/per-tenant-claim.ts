import { assertScopeTenantId, type PgConnection } from "@crossengin/kernel-pg";

import { withTenantContext } from "./tenant-context.js";

/** One tenant's visit that raised and was rolled back. */
export interface TenantClaimFailure {
  readonly tenantId: string;
  readonly error: unknown;
  /**
   * Whether the visit that failed was the tenant's first this poll — the one that runs any
   * before-claim work (the job queue's cancellation reap). Only then was that work rolled back with
   * it: a tenant that filled its share in pass one and failed in pass two keeps everything its first
   * visit committed.
   */
  readonly firstVisit: boolean;
}

export interface ClaimAcrossTenantsOptions<T> {
  /** The tenants to visit, read once per poll from `meta.tenants`, which carries no row security. */
  readonly tenantIds: readonly string[];
  /** The most items one poll hands out across every tenant. */
  readonly limit: number;
  /** Where in `tenantIds` this poll starts; the caller carries `nextStartIndex` between polls. */
  readonly startIndex?: number;
  /**
   * Starts at the first tenant whose id sorts after this one, wrapping — the rotation for a tenant
   * list that changes between polls (ADR-0623's due-work probe answers a different subset each
   * time, so an index into last poll's list names a different tenant in this one). Takes precedence
   * over `startIndex`. The comparison is on the lowercase hex text, which orders exactly as
   * Postgres orders `uuid` (byte order), so it agrees with `ORDER BY id`.
   */
  readonly startAfter?: string | null;
  /**
   * Claims up to `cap` items for one tenant, inside a transaction whose tenant context is already
   * that tenant. A raise rolls that transaction back alone and is reported through
   * `onTenantClaimFailed`.
   */
  readonly claimFor: (
    tx: PgConnection,
    tenantId: string,
    cap: number,
    firstVisit: boolean,
  ) => Promise<readonly T[]>;
  /**
   * Asked before a tenant's visit; `false` skips it without opening a transaction and counts it
   * failed. The caller reports the reason itself, because only it knows why the tenant cannot be
   * claimed for correctly this poll.
   */
  readonly admit?: (tenantId: string, firstVisit: boolean) => boolean;
  /**
   * Told about each tenant whose visit failed. **Required**: a visit is rolled back alone and the poll
   * goes on to the other tenants, and a failure that is survived must be said, or one tenant's broken
   * queue would read exactly like an idle one.
   */
  readonly onTenantClaimFailed: (failure: TenantClaimFailure) => void;
}

export interface ClaimAcrossTenantsResult<T> {
  readonly claimed: readonly T[];
  /** The tenants whose visit failed this poll and was rolled back; reported through the callback too. */
  readonly failedTenants: readonly string[];
  /** Where the next poll should start, so the head of the tenant list is not always served first. */
  readonly nextStartIndex: number;
  /**
   * The last tenant pass one asked, for `startAfter` — `null` when no tenant was asked. A list that
   * changes between polls rotates by id rather than by position.
   */
  readonly lastVisitedTenant: string | null;
  /** How many tenants the first pass asked. */
  readonly tenantsVisited: number;
}

/**
 * Claims work one tenant at a time, **each tenant in its own transaction** under that tenant's
 * context, so a session the tables' tenant-isolation policy confines can claim at all and no
 * transaction's lock use grows with the number of tenants (ADR-0611).
 *
 * **Why a transaction per tenant and not one per poll.** The job claim used to visit every tenant
 * inside one transaction, with a savepoint per visit (ADR-0469), and a company's claim limits take a
 * transaction-scoped advisory try-lock per (company, limited job) (ADR-0554). A transaction-scoped
 * lock is released only at commit, so one poll over N companies held N × (limited jobs) advisory
 * locks at once — measured live: 2,000 tenants exhausted the shared lock table
 * (`max_locks_per_transaction` 64 × `max_connections`), and because that table is shared, the
 * notification drain and the scheduler on other connections failed `out of shared memory` beside it
 * in the same minute. Committing per tenant releases each company's locks before the next company
 * is visited, so a poll holds at most one company's worth whatever the tenant count. The limit is
 * still sound under it: the lock is held from the try-lock through the claim that counts against
 * it, which is one transaction either way.
 *
 * It also retires the savepoints. A raise now rolls back that tenant's own transaction, which is the
 * isolation the savepoint was standing in for, without a subtransaction per tenant — each of which
 * that wrote took a transaction-id lock of its own and pushed the backend past the 64-entry
 * subtransaction cache. The cost is two statements per tenant asked (`BEGIN`, `COMMIT`) in place of
 * the savepoint's two, so an idle poll over N tenants is still about four round trips per tenant.
 *
 * Fairness. Pass one asks each tenant, starting at `startIndex` and rotating, for at most
 * `ceil(limit / tenants)` items, so one tenant's backlog cannot fill every slot; pass two gives any
 * capacity left to the tenants that filled their share. A failed tenant is not asked again in pass
 * two. `nextStartIndex` is one past the last tenant pass one asked.
 */
export async function claimAcrossTenants<T>(
  conn: PgConnection,
  options: ClaimAcrossTenantsOptions<T>,
): Promise<ClaimAcrossTenantsResult<T>> {
  const limit = options.limit;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`invalid limit: ${String(limit)}`);
  const tenants = options.tenantIds;
  for (const t of tenants) assertScopeTenantId(t);
  const n = tenants.length;
  if (n === 0)
    return {
      claimed: [],
      failedTenants: [],
      nextStartIndex: 0,
      lastVisitedTenant: null,
      tenantsVisited: 0,
    };
  const start = startPosition(tenants, options.startIndex, options.startAfter);
  const share = Math.max(1, Math.ceil(limit / n));

  const claimed: T[] = [];
  const saturated: string[] = [];
  const failed: string[] = [];
  let visited = 0;
  let nextStartIndex = start;
  let lastVisitedTenant: string | null = null;

  const visit = async (tenantId: string, cap: number, first: boolean): Promise<number> => {
    if (options.admit !== undefined && !options.admit(tenantId, first)) {
      if (first) failed.push(tenantId);
      return -1;
    }
    let got: readonly T[];
    try {
      got = await withTenantContext(conn, tenantId, (tx) =>
        options.claimFor(tx, tenantId, cap, first),
      );
    } catch (error) {
      failed.push(tenantId);
      options.onTenantClaimFailed({ tenantId, error, firstVisit: first });
      return -1;
    }
    claimed.push(...got);
    return got.length;
  };

  for (let i = 0; i < n && claimed.length < limit; i += 1) {
    const index = (start + i) % n;
    const tenantId = tenants[index] as string;
    const cap = Math.min(share, limit - claimed.length);
    const got = await visit(tenantId, cap, true);
    visited += 1;
    nextStartIndex = (index + 1) % n;
    lastVisitedTenant = tenantId;
    if (got === cap) saturated.push(tenantId);
  }
  for (const tenantId of saturated) {
    if (claimed.length >= limit) break;
    await visit(tenantId, limit - claimed.length, false);
  }
  return {
    claimed,
    failedTenants: failed,
    nextStartIndex,
    lastVisitedTenant,
    tenantsVisited: visited,
  };
}

function startPosition(
  tenants: readonly string[],
  startIndex: number | undefined,
  startAfter: string | null | undefined,
): number {
  const n = tenants.length;
  if (startAfter !== undefined && startAfter !== null) {
    const after = startAfter.toLowerCase();
    const found = tenants.findIndex((t) => t.toLowerCase() > after);
    return found === -1 ? 0 : found;
  }
  return (((startIndex ?? 0) % n) + n) % n;
}

/**
 * Where a per-tenant claim gets the tenants it visits this poll. `now` is the poll's own clock, so a
 * source that filters by due work (ADR-0623) asks about the same instant the claim does. The default
 * is every non-deleted tenant (`listClaimTenants`); a narrower source must answer a **superset** of
 * the tenants the claim would find work for, because a tenant left out is a tenant whose due work
 * waits — and it must answer the list in `ORDER BY id`, which the rotation relies on.
 */
export type ClaimTenantSource = (now: string) => Promise<readonly string[]>;

/** The default source: every tenant `listClaimTenants` reads, whatever the clock. */
export function allClaimTenants(
  conn: PgConnection,
  options: { readonly schema?: string } = {},
): ClaimTenantSource {
  return () => listClaimTenants(conn, options);
}

/**
 * The tenants a per-tenant claim visits: every status but `deleted`. A suspended or archived tenant's
 * already-written work is still the platform's to finalize, while a deleted tenant's rows were erased
 * with it, so visiting one would only cost a round trip. `meta.tenants` carries no row-level security,
 * which is what lets a confined session enumerate the tenants it then claims for one at a time.
 */
export const CLAIM_EXCLUDED_TENANT_STATUSES = ["deleted"] as const;

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/** Reads the tenant ids a per-tenant claim visits, in a stable order (`id`). */
export async function listClaimTenants(
  conn: PgConnection,
  options: { readonly schema?: string } = {},
): Promise<readonly string[]> {
  const schema = options.schema ?? "meta";
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const result = await conn.query<{ id: unknown }>(
    `SELECT id FROM ${schema}.tenants WHERE status <> ALL($1::text[]) ORDER BY id`,
    [CLAIM_EXCLUDED_TENANT_STATUSES],
  );
  return result.rows.map((r) => (typeof r.id === "string" ? r.id : String(r.id ?? "")));
}
