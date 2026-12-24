import { AsyncLocalStorage } from "node:async_hooks";

import { assertScopeTenantId, type PgConnection } from "@crossengin/kernel-pg";

import { withTenantContext } from "./tenant-context.js";

/**
 * The tenant a piece of engine work is being done for, carried across the engine's own `await`s so
 * the stores' **reads** can set that tenant's context (ADR-0611).
 *
 * The engine reads an instance by its id alone — `listByInstance(instanceId)`,
 * `resolve(instanceId)` — and the five workflow tables carry exactly one tenant-isolation policy, so
 * an unscoped read matches **0 rows** for the confined serving role (ADR-0424) and the engine answers
 * "no such instance" for one that exists. Writes were already scoped, because an append carries its
 * event's tenant (`transactionalAppendUnit`); a read carries nothing but an id. The caller always
 * knows the tenant — the timer and activity workers from the claimed row, the cancellation route
 * from the credential — and threading it through every `WorkflowEngine` method would change the
 * contract of a package that has no Postgres in it. So the caller states it once, around the work,
 * and the stores read it here.
 *
 * Outside a scope a read is issued exactly as before, unscoped: right for a session Postgres exempts
 * from the policy (a replay sweep run as the owner) and a silent zero for any other, which is why
 * every engine entry point the serving binary reaches runs inside one.
 *
 * The scope also narrows what an engine call can reach, which is the safe direction: work done for
 * tenant A reads under A's context, so an instance id belonging to tenant B resolves to nothing even
 * where the shared id cache holds B's row id.
 */
const scope = new AsyncLocalStorage<string>();

/** Runs `fn` with `tenantId` as the tenant every workflow store read inside it is scoped to. */
export function runInWorkflowTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  assertScopeTenantId(tenantId);
  return scope.run(tenantId, fn);
}

/** The tenant the current engine work is scoped to, or `null` outside `runInWorkflowTenant`. */
export function currentWorkflowTenant(): string | null {
  return scope.getStore() ?? null;
}

/**
 * Runs a store read under the ambient tenant's context when there is one.
 *
 * `ambient` is the store's own answer to *may I open a transaction here*: a store bound to an
 * append's transaction already runs under that transaction's tenant context, and a nested
 * `transaction()` on a transaction connection throws, so such a store passes `false` and reads
 * through the connection it was given.
 */
export async function readInWorkflowTenant<T>(
  conn: PgConnection,
  ambient: boolean,
  fn: (db: PgConnection) => Promise<T>,
): Promise<T> {
  const tenantId = ambient ? currentWorkflowTenant() : null;
  if (tenantId === null) return fn(conn);
  return withTenantContext(conn, tenantId, fn);
}
