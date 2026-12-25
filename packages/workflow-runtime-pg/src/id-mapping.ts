import type { PgConnection } from "@crossengin/kernel-pg";

import { currentWorkflowTenant, readInWorkflowTenant } from "./workflow-tenant-scope.js";

const SCHEMA = "meta";

/**
 * The cache key for one instance id **under one tenant scope** (ADR-0623). The scope is the tenant the
 * lookup runs as — the bound transaction's tenant, or the ambient `runInWorkflowTenant` one — or none
 * (`-`) for an unscoped read. Keyed this way, a row id cached by tenant A's lookup is never handed to
 * tenant B's lookup without B's own read, which under B's context answers "not found" for A's
 * instance; before, the shared cache answered B with A's row id and only the scoped reads that
 * followed stopped it reaching anything (ADR-0611's open question).
 */
function instanceKey(scope: string | null, instanceId: string): string {
  return `${scope ?? "-"}\u0000${instanceId}`;
}

export class WorkflowInstanceIdResolver {
  private readonly conn: PgConnection;
  private readonly cache: Map<string, string>;
  /** Whether a read may open its own transaction to set the ambient tenant (`readInWorkflowTenant`). */
  private readonly ambient: boolean;
  /** The tenant a bound resolver's transaction runs as; `undefined` for an ambient resolver. */
  private readonly boundTenant: string | null | undefined;

  constructor(
    conn: PgConnection,
    cache: Map<string, string> = new Map(),
    ambient = true,
    boundTenant?: string | null,
  ) {
    this.conn = conn;
    this.cache = cache;
    this.ambient = ambient;
    this.boundTenant = boundTenant;
  }

  /**
   * The same id map, read through another connection — an append's transaction. An instance created
   * inside that transaction is not visible to the pool until it commits, and a confined session sees
   * a row only under the tenant context the transaction set, so a lookup made on the pool there
   * would answer "not found" for a row that exists. `tenantId` is that transaction's tenant context,
   * which keys what the bound resolver caches; `null` for a transaction that set none.
   */
  boundTo(conn: PgConnection, tenantId: string | null = null): WorkflowInstanceIdResolver {
    return new WorkflowInstanceIdResolver(conn, this.cache, false, tenantId);
  }

  /** The tenant scope a lookup through this resolver runs under right now. */
  private scope(): string | null {
    if (this.boundTenant !== undefined) return this.boundTenant;
    return this.ambient ? currentWorkflowTenant() : null;
  }

  /**
   * Records a row id under this resolver's current scope — the scope the lookups made through it will
   * run under (an append's bound resolver carries the event's tenant).
   */
  register(instanceId: string, uuid: string): void {
    this.cache.set(instanceKey(this.scope(), instanceId), uuid);
  }

  /**
   * Forgets a row id under **every** scope. Called when the transaction that created the row rolled
   * back, and the resolver that registered it (bound to that transaction) is not the one forgetting,
   * so the scope it was keyed under is not this resolver's to know. A rollback is rare and the scan is
   * over one process's cache.
   */
  invalidate(instanceId: string): void {
    const suffix = `\u0000${instanceId}`;
    for (const key of [...this.cache.keys()]) if (key.endsWith(suffix)) this.cache.delete(key);
  }

  async resolve(instanceId: string): Promise<string | null> {
    const key = instanceKey(this.scope(), instanceId);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const result = await readInWorkflowTenant(this.conn, this.ambient, (db) =>
      db.query<{ id: string }>(
        `SELECT id FROM ${SCHEMA}.workflow_instances WHERE instance_id = $1 LIMIT 1`,
        [instanceId],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    this.cache.set(key, row.id);
    return row.id;
  }

  async requireResolve(instanceId: string): Promise<string> {
    const uuid = await this.resolve(instanceId);
    if (uuid === null) {
      throw new Error(`workflow instance not found in database: ${instanceId}`);
    }
    return uuid;
  }

  size(): number {
    return this.cache.size;
  }
}

export class WorkflowDefinitionIdResolver {
  private readonly conn: PgConnection;
  private readonly cache: Map<string, string>;
  /** Whether a read may open its own transaction to set the ambient tenant (`readInWorkflowTenant`). */
  private readonly ambient: boolean;

  constructor(conn: PgConnection, cache: Map<string, string> = new Map(), ambient = true) {
    this.conn = conn;
    this.cache = cache;
    this.ambient = ambient;
  }

  /**
   * The same id map, read through another connection — an append's transaction. An instance created
   * inside that transaction is not visible to the pool until it commits, and a confined session sees
   * a row only under the tenant context the transaction set, so a lookup made on the pool there
   * would answer "not found" for a row that exists.
   */
  boundTo(conn: PgConnection): WorkflowDefinitionIdResolver {
    return new WorkflowDefinitionIdResolver(conn, this.cache, false);
  }

  register(definitionId: string, uuid: string): void {
    this.cache.set(definitionId, uuid);
  }

  invalidate(definitionId: string): void {
    this.cache.delete(definitionId);
  }

  async resolve(definitionId: string): Promise<string | null> {
    const cached = this.cache.get(definitionId);
    if (cached !== undefined) return cached;
    const result = await readInWorkflowTenant(this.conn, this.ambient, (db) =>
      db.query<{ id: string }>(
        `SELECT id FROM ${SCHEMA}.workflow_definitions WHERE definition_id = $1 LIMIT 1`,
        [definitionId],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    this.cache.set(definitionId, row.id);
    return row.id;
  }

  async requireResolve(definitionId: string): Promise<string> {
    const uuid = await this.resolve(definitionId);
    if (uuid === null) {
      throw new Error(`workflow definition not found in database: ${definitionId}`);
    }
    return uuid;
  }

  size(): number {
    return this.cache.size;
  }
}
