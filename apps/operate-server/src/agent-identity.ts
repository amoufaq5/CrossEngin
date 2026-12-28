import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type {
  OpaqueTokenLookup,
  PrincipalResolver,
  PrincipalResolverInput,
} from "@crossengin/api-gateway-runtime";
import {
  isoInstant,
  readRows,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * Agent identities (ADR-0501): a tenant's automated workers, each with its own row, its own token
 * and its own roles, so the audit trail can say *which* agent did what and one agent can be stopped
 * without touching any other credential.
 *
 * ## Why an agent is not a `meta.users` row
 *
 * A user is a person, and three things in this deployment depend on that being true: every surface
 * that needs a human (four-eyes approval, a password change, verifying an Article 17 request, the AI
 * assist features) refuses a principal that names nobody, the notification audiences resolve to
 * people, and `meta.users.email` is required. An agent is none of those, so it gets its own table and
 * its own principal kind (`agent`), and `PRINCIPAL_KIND_NAMES_A_PERSON.agent` is `false` — which is
 * what makes "person only" enforceable without anybody listing the person-only routes.
 *
 * ## The token
 *
 * `cea_<tenant uuid>_<agent uuid>_<secret>`, where the secret is 32 random bytes. The token carries
 * its own tenant and agent ids so the lookup can run under that tenant's row-level context: the table
 * has only an isolation policy, so no cross-tenant read grant exists for anybody to misuse. The stored
 * value is the SHA-256 of the **whole** token, so a secret cannot be moved onto another agent's ids.
 * A plain digest rather than a password hash, because the input is uniformly random: there is nothing
 * to guess, and the check runs on every request an agent makes.
 *
 * The token is returned once, at creation or rotation, and cannot be read back.
 */

export const AGENT_STATUSES = ["active", "suspended", "revoked"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/**
 * Which status changes a person may make. `revoked` is terminal: a revoked agent's row stays as the
 * record of who acted, and a new agent is a new row with a new id, so the trail never has one id
 * standing for two workers.
 */
export const AGENT_STATUS_TRANSITIONS: Readonly<Record<AgentStatus, readonly AgentStatus[]>> = {
  active: ["suspended", "revoked"],
  suspended: ["active", "revoked"],
  revoked: [],
};

export const AGENT_TOKEN_PREFIX = "cea_";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOKEN_RE = new RegExp(`^${AGENT_TOKEN_PREFIX}(${UUID})_(${UUID})_([A-Za-z0-9_-]{43})$`);
const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/** `Entity.create` or `Entity.update` — the only acts an agent may be granted to do on its own. */
export const AUTOMATIC_WRITE_RE = /^[A-Z][A-Za-z0-9]*\.(create|update)$/;

export interface AgentToken {
  /** Shown to the person who created or rotated the agent, once. */
  readonly token: string;
  readonly sha256: string;
}

export function agentTokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function mintAgentToken(tenantId: string, agentId: string): AgentToken {
  const token = `${AGENT_TOKEN_PREFIX}${tenantId.toLowerCase()}_${agentId.toLowerCase()}_${randomBytes(32).toString("base64url")}`;
  return { token, sha256: agentTokenDigest(token) };
}

/** The ids a token names, or `null` when it is not a well-formed agent token. */
export function parseAgentToken(
  token: string,
): { readonly tenantId: string; readonly agentId: string } | null {
  const m = TOKEN_RE.exec(token);
  return m === null ? null : { tenantId: m[1] as string, agentId: m[2] as string };
}

export interface AgentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string | null;
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  readonly automaticWrites: readonly string[];
  readonly status: AgentStatus;
  readonly tokenIssuedAt: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
  /** The task the server's run loop works on for this agent (ADR-0502). */
  readonly task: AgentTask;
}

/**
 * What an agent's server-side runs do and what bounds them (ADR-0502). `instructions` null is an
 * agent that acts only through its own token; `runEveryMinutes` null is one that runs only when a
 * person presses Run.
 */
export interface AgentTask {
  readonly instructions: string | null;
  readonly runEveryMinutes: number | null;
  readonly maxStepsPerRun: number;
  readonly monthlyBudgetUsd: number;
}

/** The task fields a person may change; the run loop reads them and nothing else writes them. */
export type AgentTaskWrite = AgentTask;

export const AGENT_TASK_BOUNDS = {
  instructionsMaxChars: 8000,
  runEveryMinutes: { min: 15, max: 10_080 },
  maxStepsPerRun: { min: 1, max: 40 },
  monthlyBudgetUsd: { min: 0, max: 10_000 },
} as const;

/** A row plus its stored digest, which only the authentication path reads. */
interface AgentRecordWithDigest {
  readonly record: AgentRecord;
  readonly tokenSha256: string;
}

export interface AgentCreate {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string | null;
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  readonly automaticWrites: readonly string[];
  readonly tokenSha256: string;
  readonly createdBy: string;
}

export interface AgentPolicyWrite {
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
  readonly automaticWrites: readonly string[];
}

interface AgentRow {
  readonly id: unknown;
  readonly tenant_id: unknown;
  readonly name: unknown;
  readonly description: unknown;
  readonly primary_role: unknown;
  readonly secondary_roles: unknown;
  readonly automatic_writes: unknown;
  readonly status: unknown;
  readonly token_sha256: unknown;
  readonly token_issued_at: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
  readonly updated_by: unknown;
  readonly instructions: unknown;
  readonly run_every_minutes: unknown;
  readonly max_steps_per_run: unknown;
  readonly monthly_budget_usd: unknown;
}

const AGENT_COLUMNS =
  "id, tenant_id, name, description, primary_role, secondary_roles, automatic_writes, status," +
  " token_sha256, token_issued_at, created_by, created_at, updated_at, updated_by," +
  " instructions, run_every_minutes, max_steps_per_run, monthly_budget_usd";

function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === "string" && (AGENT_STATUSES as readonly string[]).includes(value);
}

function textArray(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((v): v is string => typeof v === "string")
    ? value
    : null;
}

/**
 * Throws on a row this build cannot read: an agent whose roles or status cannot be read is not one
 * this server may let act, and the authentication path turns the throw into a refused request.
 */
function rowToAgent(row: AgentRow): AgentRecordWithDigest {
  const secondary = textArray(row.secondary_roles);
  const writes = textArray(row.automatic_writes);
  const issued = isoInstant(row.token_issued_at);
  const created = isoInstant(row.created_at);
  const updated = isoInstant(row.updated_at);
  // NUMERIC arrives as a string from node-postgres; an unparseable one fails the shape check below.
  const budget =
    typeof row.monthly_budget_usd === "string" || typeof row.monthly_budget_usd === "number"
      ? Number(row.monthly_budget_usd)
      : Number.NaN;
  if (
    typeof row.id !== "string" ||
    typeof row.tenant_id !== "string" ||
    typeof row.name !== "string" ||
    (row.description !== null && typeof row.description !== "string") ||
    typeof row.primary_role !== "string" ||
    secondary === null ||
    writes === null ||
    !isAgentStatus(row.status) ||
    typeof row.token_sha256 !== "string" ||
    typeof row.created_by !== "string" ||
    (row.updated_by !== null && typeof row.updated_by !== "string") ||
    issued === null ||
    created === null ||
    updated === null ||
    (row.instructions !== null && typeof row.instructions !== "string") ||
    (row.run_every_minutes !== null && typeof row.run_every_minutes !== "number") ||
    typeof row.max_steps_per_run !== "number" ||
    !Number.isFinite(budget)
  ) {
    throw new Error("meta.agents row does not have the declared shape");
  }
  return {
    tokenSha256: row.token_sha256,
    record: {
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      description: row.description,
      primaryRole: row.primary_role,
      secondaryRoles: secondary,
      automaticWrites: writes,
      status: row.status,
      tokenIssuedAt: issued,
      createdBy: row.created_by,
      createdAt: created,
      updatedAt: updated,
      updatedBy: row.updated_by,
      task: {
        instructions: row.instructions,
        runEveryMinutes: row.run_every_minutes,
        maxStepsPerRun: row.max_steps_per_run,
        monthlyBudgetUsd: budget,
      },
    },
  };
}

export class AgentNameTaken extends Error {
  constructor(name: string) {
    super(`an agent named ${JSON.stringify(name)} already exists in this tenant`);
    this.name = "AgentNameTaken";
  }
}

export interface PostgresAgentStoreOptions {
  readonly schema?: string;
  /** Where a row the list read could not parse is reported; the page keeps the rest. */
  readonly onUnreadable: UnreadableRowReporter;
}

/**
 * `meta.agents`, every statement under the row's own tenant context (ADR-0389): the table carries
 * only an isolation policy, so an unscoped read as the confined serving role would match nothing.
 */
export class PostgresAgentStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    private readonly options: PostgresAgentStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `${schema}.agents`;
  }

  async list(tenantId: string): Promise<readonly AgentRecord[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<AgentRow>(
        `SELECT ${AGENT_COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid ORDER BY created_at, id`,
        [tenantId],
      );
      return readRows(
        result.rows,
        (row) => rowToAgent(row).record,
        (row) => textIdentity(row, "id"),
        this.options.onUnreadable,
      );
    });
  }

  async get(tenantId: string, id: string): Promise<AgentRecord | null> {
    return (await this.getWithDigest(tenantId, id))?.record ?? null;
  }

  /** The row and its digest, for the authentication path alone. */
  async getWithDigest(tenantId: string, id: string): Promise<AgentRecordWithDigest | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<AgentRow>(
        `SELECT ${AGENT_COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [tenantId, id],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToAgent(row);
    });
  }

  async create(write: AgentCreate): Promise<AgentRecord> {
    return withTenantContext(this.conn, write.tenantId, async (tx) => {
      try {
        const result = await tx.query<AgentRow>(
          `INSERT INTO ${this.table}` +
            " (id, tenant_id, name, description, primary_role, secondary_roles, automatic_writes," +
            " status, token_sha256, created_by)" +
            " VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::text[], $7::text[], 'active', $8, $9)" +
            ` RETURNING ${AGENT_COLUMNS}`,
          [
            write.id,
            write.tenantId,
            write.name,
            write.description,
            write.primaryRole,
            write.secondaryRoles,
            write.automaticWrites,
            write.tokenSha256,
            write.createdBy,
          ],
        );
        const row = result.rows[0];
        if (row === undefined) throw new Error("the agent insert returned no row");
        return rowToAgent(row).record;
      } catch (err) {
        if (isUniqueViolation(err, "agents_tenant_name_key")) throw new AgentNameTaken(write.name);
        throw err;
      }
    });
  }

  /**
   * Moves the status only from one of `from`, which the row itself decides (ADR-0321: the row is the
   * lock), so two people suspending and revoking at once cannot both win. `null` when no row moved.
   */
  async setStatus(
    tenantId: string,
    id: string,
    status: AgentStatus,
    from: readonly AgentStatus[],
    updatedBy: string,
  ): Promise<AgentRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<AgentRow>(
        `UPDATE ${this.table} SET status = $3, updated_by = $4, updated_at = now()` +
          " WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = ANY($5::text[])" +
          ` RETURNING ${AGENT_COLUMNS}`,
        [tenantId, id, status, updatedBy, from],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToAgent(row).record;
    });
  }

  /** Replaces the token's digest; a revoked agent keeps its old, dead digest. */
  async rotateToken(
    tenantId: string,
    id: string,
    tokenSha256: string,
    updatedBy: string,
  ): Promise<AgentRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<AgentRow>(
        `UPDATE ${this.table} SET token_sha256 = $3, token_issued_at = now(), updated_by = $4,` +
          " updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid AND status <> 'revoked'" +
          ` RETURNING ${AGENT_COLUMNS}`,
        [tenantId, id, tokenSha256, updatedBy],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToAgent(row).record;
    });
  }

  async updatePolicy(
    tenantId: string,
    id: string,
    policy: AgentPolicyWrite,
    updatedBy: string,
  ): Promise<AgentRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<AgentRow>(
        `UPDATE ${this.table} SET primary_role = $3, secondary_roles = $4::text[],` +
          " automatic_writes = $5::text[], updated_by = $6, updated_at = now()" +
          " WHERE tenant_id = $1::uuid AND id = $2::uuid AND status <> 'revoked'" +
          ` RETURNING ${AGENT_COLUMNS}`,
        [
          tenantId,
          id,
          policy.primaryRole,
          policy.secondaryRoles,
          policy.automaticWrites,
          updatedBy,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToAgent(row).record;
    });
  }

  async updateTask(
    tenantId: string,
    id: string,
    task: AgentTaskWrite,
    updatedBy: string,
  ): Promise<AgentRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<AgentRow>(
        `UPDATE ${this.table} SET instructions = $3, run_every_minutes = $4, max_steps_per_run = $5,` +
          " monthly_budget_usd = $6, updated_by = $7, updated_at = now()" +
          " WHERE tenant_id = $1::uuid AND id = $2::uuid AND status <> 'revoked'" +
          ` RETURNING ${AGENT_COLUMNS}`,
        [
          tenantId,
          id,
          task.instructions,
          task.runEveryMinutes,
          task.maxStepsPerRun,
          task.monthlyBudgetUsd,
          updatedBy,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToAgent(row).record;
    });
  }
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { readonly code?: unknown; readonly constraint?: unknown };
  return e.code === "23505" && e.constraint === constraint;
}

/** The reads the directory needs, so it can be tested without a database. */
export interface AgentRowSource {
  getWithDigest(tenantId: string, id: string): Promise<AgentRecordWithDigest | null>;
}

/** What an agent's request carries past authentication: who it is and what it may decide alone. */
export interface AgentPolicy {
  readonly agentId: string;
  readonly tenantId: string;
  readonly name: string;
  readonly roles: readonly string[];
  readonly automaticWrites: ReadonlySet<string>;
}

export const DEFAULT_AGENT_CACHE_TTL_MS = 30_000;

interface CacheEntry {
  readonly at: number;
  readonly digest: string | null;
  readonly policy: AgentPolicy | null;
}

/**
 * Answers "which active agent does this token name" and "what may that agent do alone", over a short
 * cache — ADR-0381's figure, so a suspension or revocation made on another replica bites within
 * `ttlMs`. One made through this process's own routes bites at once, because they call `forget`.
 *
 * A read that throws is **not** cached and refuses the request: not knowing whether an agent is still
 * active must not admit it.
 */
export class AgentDirectory {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly source: AgentRowSource,
    opts: { readonly ttlMs?: number; readonly now?: () => number } = {},
  ) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_AGENT_CACHE_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  private async entry(tenantId: string, agentId: string): Promise<CacheEntry> {
    const key = `${tenantId}/${agentId}`;
    const hit = this.cache.get(key);
    if (hit !== undefined && this.now() - hit.at < this.ttlMs) return hit;
    const row = await this.source.getWithDigest(tenantId, agentId);
    const entry: CacheEntry =
      row === null || row.record.status !== "active"
        ? { at: this.now(), digest: null, policy: null }
        : {
            at: this.now(),
            digest: row.tokenSha256,
            policy: {
              agentId: row.record.id,
              tenantId: row.record.tenantId,
              name: row.record.name,
              roles: [
                row.record.primaryRole,
                ...row.record.secondaryRoles.filter((r) => r !== row.record.primaryRole),
              ],
              automaticWrites: new Set(row.record.automaticWrites),
            },
          };
    this.cache.set(key, entry);
    return entry;
  }

  /** The active agent this token names, or `null` — including for a token whose secret is wrong. */
  async authenticate(token: string): Promise<AgentPolicy | null> {
    const ids = parseAgentToken(token);
    if (ids === null) return null;
    const entry = await this.entry(ids.tenantId, ids.agentId);
    if (entry.digest === null || entry.policy === null) return null;
    const presented = Buffer.from(agentTokenDigest(token), "hex");
    const stored = Buffer.from(entry.digest, "hex");
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return null;
    return entry.policy;
  }

  /** The policy for an agent already authenticated on this request, or `null` once it is not active. */
  async policy(tenantId: string, agentId: string): Promise<AgentPolicy | null> {
    return (await this.entry(tenantId, agentId)).policy;
  }

  forget(tenantId: string, agentId: string): void {
    this.cache.delete(`${tenantId}/${agentId}`);
    for (const listener of this.forgetListeners) listener(tenantId, agentId);
  }

  private readonly forgetListeners: ((tenantId: string, agentId: string) => void)[] = [];

  /**
   * Told whenever this process changed an agent (ADR-0650) — every management and task route calls
   * `forget` — so a cache elsewhere keyed on the agent (the run scheduler's back-off) can drop it too.
   */
  onForget(listener: (tenantId: string, agentId: string) => void): void {
    this.forgetListeners.push(listener);
  }
}

const AGENT_REF_PREFIX = "agent:";

/**
 * Puts agent tokens in front of a deployment's existing credential wiring. An `x-api-key` value
 * beginning `cea_` is **only** ever an agent token: it is answered by the directory and never falls
 * through to the api-key specs, so a spec cannot shadow an agent and a revoked agent's token cannot be
 * accepted by any other route through the resolver.
 */
export function withAgentCredentials<
  W extends {
    readonly principalResolver: PrincipalResolver;
    readonly opaqueTokenLookup: OpaqueTokenLookup;
  },
>(wiring: W, directory: AgentDirectory, now: () => Date = () => new Date()): W {
  const opaqueTokenLookup: OpaqueTokenLookup = {
    async lookup(request, token) {
      if (!token.startsWith(AGENT_TOKEN_PREFIX))
        return wiring.opaqueTokenLookup.lookup(request, token);
      const policy = await directory.authenticate(token);
      if (policy === null) return null;
      return {
        principalRef: `${AGENT_REF_PREFIX}${policy.tenantId}:${policy.agentId}`,
        scopes: policy.roles,
        tenantId: policy.tenantId,
      };
    },
  };
  const principalResolver: PrincipalResolver = {
    async resolve(input: PrincipalResolverInput) {
      if (!input.principalRef.startsWith(AGENT_REF_PREFIX))
        return wiring.principalResolver.resolve(input);
      const [tenantId, agentId] = input.principalRef.slice(AGENT_REF_PREFIX.length).split(":");
      if (tenantId === undefined || agentId === undefined) return null;
      const policy = await directory.policy(tenantId, agentId);
      if (policy === null) return null;
      const principal: ResolvedPrincipal = {
        principalId: policy.agentId,
        tenantId: policy.tenantId,
        principalKind: "agent",
        authScheme: "api_key_header",
        grantedScopes: policy.roles,
        mfaProofAgeSeconds: null,
        resolvedAt: now().toISOString(),
      };
      return principal;
    },
  };
  return { ...wiring, opaqueTokenLookup, principalResolver };
}
