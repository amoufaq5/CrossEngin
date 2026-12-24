import type { PgConnection } from "@crossengin/kernel-pg";

import { readInWorkflowTenant } from "./workflow-tenant-scope.js";

const SCHEMA = "meta";

export class WorkflowInstanceIdResolver {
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
  boundTo(conn: PgConnection): WorkflowInstanceIdResolver {
    return new WorkflowInstanceIdResolver(conn, this.cache, false);
  }

  register(instanceId: string, uuid: string): void {
    this.cache.set(instanceId, uuid);
  }

  invalidate(instanceId: string): void {
    this.cache.delete(instanceId);
  }

  async resolve(instanceId: string): Promise<string | null> {
    const cached = this.cache.get(instanceId);
    if (cached !== undefined) return cached;
    const result = await readInWorkflowTenant(this.conn, this.ambient, (db) =>
      db.query<{ id: string }>(
        `SELECT id FROM ${SCHEMA}.workflow_instances WHERE instance_id = $1 LIMIT 1`,
        [instanceId],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    this.cache.set(instanceId, row.id);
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
