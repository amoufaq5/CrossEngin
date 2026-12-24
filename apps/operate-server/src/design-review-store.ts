import type { PgConnection } from "@crossengin/kernel-pg";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";
import { z } from "zod";

import {
  DesignerCannotApproveError,
  REVIEW_DECISION_FROM,
  type DesignDecisionOutcome,
  type SelfApprovalPolicy,
} from "./design-review-routes.js";

const REVIEW_STATUSES = ["not_required", "pending", "approved", "rejected"] as const;

const ReviewStatusSchema = z.enum(REVIEW_STATUSES);

const DesignReviewRecordSchema = z
  .object({
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    name: z.string().min(1),
    description: z.string(),
    manifest: z.record(z.unknown()),
    manifestHash: z.string().min(1),
    status: z.string().min(1),
    reviewStatus: ReviewStatusSchema,
    reviewedBy: z.string().nullable(),
    reviewedAt: z.string().datetime({ offset: true }).nullable(),
    reviewNotes: z.string().nullable(),
    providerLabel: z.string().nullable(),
    designedBy: z.string().min(1).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    revisesId: z.string().uuid().nullable(),
  })
  .strict();

export interface DesignReviewRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestHash: string;
  readonly status: string;
  readonly reviewStatus: "not_required" | "pending" | "approved" | "rejected";
  readonly reviewedBy: string | null;
  readonly reviewedAt: string | null;
  readonly reviewNotes: string | null;
  readonly providerLabel: string | null;
  readonly designedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The proposal this one revises (ADR-0493), or `null`. */
  readonly revisesId: string | null;
}

export interface DesignReviewListQuery {
  readonly reviewStatus?: DesignReviewRecord["reviewStatus"];
  readonly tenantId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface DesignReviewListPage {
  readonly data: readonly DesignReviewRecord[];
  readonly nextCursor: string | null;
}

export interface DesignReviewCounts {
  readonly pending: number;
  readonly approved: number;
  readonly rejected: number;
  readonly notRequired: number;
  readonly total: number;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const SELECT_COLUMNS =
  "id, tenant_id, name, description, manifest, manifest_hash, status, review_status, reviewed_by, reviewed_at, review_notes, provider_label, designed_by, created_at, updated_at, revises_id";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * Elevates the transaction to the cross-tenant review scope the RLS policy on
 * `meta.operate_tenant_manifests` recognizes — since ADR-0409 a `SELECT`-scoped
 * arm of its own, `operate_tenant_manifests_platform_review_read`, rather than a
 * disjunct inside the isolation policy. The `true` third argument makes the
 * setting *transaction-local*, so the elevation is released with the transaction
 * and can never leak onto a pooled connection.
 */
const SET_PLATFORM_REVIEW_SQL = "SELECT set_config('app.platform_review', 'on', true)";

function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function intOf(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/** node-postgres yields JSONB as a parsed object, but a scripted/raw driver may hand back the text form. */
function manifestOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return recordOf(JSON.parse(value)) ?? {};
    } catch {
      return {};
    }
  }
  return recordOf(value) ?? {};
}

function encodeCursor(offset: number): string {
  return Buffer.from(`o:${offset}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor.length === 0) return 0;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const match = /^o:(\d+)$/.exec(decoded);
    if (match === null) return 0;
    return Number.parseInt(match[1] ?? "0", 10);
  } catch {
    return 0;
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  const n = Math.floor(limit);
  if (n < 1) return 1;
  if (n > MAX_LIMIT) return MAX_LIMIT;
  return n;
}

/**
 * Runs `fn` inside a transaction carrying the platform review elevation, the
 * explicit and auditable opt-in the RLS policy requires for cross-tenant
 * **reads**. Modelled on `withTenantContext`: a `SELECT set_config(...)` with
 * `is_local => true`, never a session-wide `SET`.
 *
 * It said "reads and decisions" until ADR-0409, and that was the defect: the
 * grant was ORed into an `ALL`-scope policy whose NULL `WITH CHECK` made its
 * `USING` serve every command, so claiming it bought rewriting, activating,
 * moving, forging and destroying any tenant's proposal. What it buys now is
 * exactly what the sentence above says.
 *
 * Exported because this module's own test imports it; it has no other importer,
 * and since the split an importer could claim a cross-tenant read and no write.
 */
export async function withPlatformReview<T>(
  conn: PgConnection,
  fn: (tx: PgConnection) => Promise<T>,
): Promise<T> {
  return conn.transaction(async (tx) => {
    await tx.query(SET_PLATFORM_REVIEW_SQL);
    return fn(tx);
  });
}

interface PostgresDesignReviewStoreOptions {
  readonly schema?: string;
}

/**
 * The platform operator's view of AI-generated manifest proposals across every
 * tenant, over `meta.operate_tenant_manifests`. Cross-tenant **reads**
 * (list/getById/counts) run under `withPlatformReview`; `markPending` and
 * `reviewStatusFor` are a tenant's own operations and run under
 * `withTenantContext` with `tenant_id` bound as a WHERE predicate too — defense
 * in depth.
 *
 * The review state machine is **declared** by the route layer (`REVIEW_DECISION_FROM`) and
 * **enforced** here, inside the statement that writes the decision. This said "the store never gates
 * a transition" until ADR-0470, and that was the race: the route checked the current status on a
 * read outside the transaction, so two reviewers deciding one proposal at once both passed the check
 * and the second `UPDATE` overwrote the first — an approval landing on top of a rejection.
 *
 * `approve`/`reject` are the one method that spans both arms, and this comment
 * listed them among the cross-tenant methods until ADR-0409 narrowed the review
 * grant to `SELECT`: they now read the proposal's tenant under the review arm
 * and write under that tenant's own isolation context, in one transaction. So
 * the review grant buys reading every tenant's proposals and deciding none of
 * them by itself — see `decide`.
 */
export class PostgresDesignReviewStore {
  private readonly conn: PgConnection;
  private readonly schema: string;

  constructor(conn: PgConnection, opts: PostgresDesignReviewStoreOptions = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) {
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    }
    this.conn = conn;
    this.schema = schema;
  }

  private get table(): string {
    return `${this.schema}.operate_tenant_manifests`;
  }

  private rowToRecord(row: Record<string, unknown>): DesignReviewRecord {
    return DesignReviewRecordSchema.parse({
      id: String(row["id"]),
      tenantId: String(row["tenant_id"]),
      name: String(row["name"]),
      description: String(row["description"] ?? ""),
      manifest: manifestOf(row["manifest"]),
      manifestHash: String(row["manifest_hash"]),
      status: String(row["status"]),
      reviewStatus: String(row["review_status"]),
      reviewedBy: row["reviewed_by"] == null ? null : String(row["reviewed_by"]),
      reviewedAt: row["reviewed_at"] == null ? null : isoOf(row["reviewed_at"]),
      reviewNotes: row["review_notes"] == null ? null : String(row["review_notes"]),
      providerLabel: row["provider_label"] == null ? null : String(row["provider_label"]),
      designedBy: row["designed_by"] == null ? null : String(row["designed_by"]),
      createdAt: isoOf(row["created_at"]),
      updatedAt: isoOf(row["updated_at"]),
      // Handed to the strict parse as read: a UUID column arrives as a string, and anything else is
      // refused by the schema rather than stringified into a value it never held.
      revisesId: row["revises_id"] ?? null,
    });
  }

  async list(query: DesignReviewListQuery = {}): Promise<DesignReviewListPage> {
    const limit = clampLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    return withPlatformReview(this.conn, async (tx) => {
      const params: unknown[] = [];
      const conditions: string[] = [];
      if (query.reviewStatus !== undefined) {
        params.push(query.reviewStatus);
        conditions.push(`review_status = $${params.length}`);
      }
      if (query.tenantId !== undefined) {
        params.push(query.tenantId);
        conditions.push(`tenant_id = $${params.length}`);
      }
      const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
      params.push(limit + 1);
      const limitParam = params.length;
      params.push(offset);
      const offsetParam = params.length;
      const sql =
        `SELECT ${SELECT_COLUMNS} FROM ${this.table}${where}` +
        ` ORDER BY created_at DESC, id LIMIT $${limitParam} OFFSET $${offsetParam}`;
      const result = await tx.query(sql, params);
      const rows = result.rows.map((r) => this.rowToRecord(r));
      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      return { data, nextCursor: hasMore ? encodeCursor(offset + limit) : null };
    });
  }

  async getById(id: string): Promise<DesignReviewRecord | null> {
    return withPlatformReview(this.conn, async (tx) => {
      const result = await tx.query(`SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE id = $1`, [
        id,
      ]);
      const row = result.rows[0];
      return row === undefined ? null : this.rowToRecord(row);
    });
  }

  async counts(): Promise<DesignReviewCounts> {
    return withPlatformReview(this.conn, async (tx) => {
      const result = await tx.query(
        `SELECT review_status, count(*)::int AS n FROM ${this.table} GROUP BY review_status`,
      );
      const buckets: Record<(typeof REVIEW_STATUSES)[number], number> = {
        not_required: 0,
        pending: 0,
        approved: 0,
        rejected: 0,
      };
      for (const row of result.rows) {
        const parsed = ReviewStatusSchema.safeParse(String(row["review_status"]));
        if (!parsed.success) continue;
        buckets[parsed.data] += intOf(row["n"], 0);
      }
      return {
        pending: buckets.pending,
        approved: buckets.approved,
        rejected: buckets.rejected,
        notRequired: buckets.not_required,
        total: buckets.pending + buckets.approved + buckets.rejected + buckets.not_required,
      };
    });
  }

  async approve(
    id: string,
    input: { reviewedBy: string; notes?: string | null; selfApproval: SelfApprovalPolicy },
  ): Promise<DesignDecisionOutcome<DesignReviewRecord>> {
    return this.decide(id, "approved", input, input.selfApproval);
  }

  /** A rejection is not gated on the designer: withdrawing one's own design withholds nothing. */
  async reject(
    id: string,
    input: { reviewedBy: string; notes?: string | null },
  ): Promise<DesignDecisionOutcome<DesignReviewRecord>> {
    return this.decide(id, "rejected", input, "permitted");
  }

  /**
   * One transaction, two policy arms (ADR-0409).
   *
   * The review grant is `SELECT`-scoped since ADR-0409, so it admits the read and cannot admit the
   * write — which is the whole of that increment. The write is therefore scoped to the proposal's
   * **own** tenant, and the tenant is learned here rather than taken from a caller: it is a fact
   * about the row (ADR-0333), so a parameter for it would be one more thing a caller could get
   * wrong, and the route that would supply it only knows it from a read this store already makes.
   *
   * The elevation is deliberately **not** turned off before the `UPDATE`, and before the split that
   * would have been load-bearing: the old policy was one `ALL`-scope disjunction, so with the flag
   * still on the review disjunct permitted the write whatever the tenant context said, and a
   * two-step built on it would have been cosmetic. A `SELECT`-scoped arm cannot admit an `UPDATE`
   * at all, so the flag's being on is inert and the isolation arm is the only clause that can
   * permit this statement.
   *
   * `tenant_id` is bound into the predicate as well, which is `scopeFilter`'s rule (ADR-0333): a
   * statement that names its own scope says what it means, where one relying on the session setting
   * alone matches zero rows in silence if the setting is ever absent.
   *
   * The designer is read in the same statement as the tenant and refused here as well as in the
   * route (H-28): the route's check is the one a caller meets, and this one is what stops a store
   * reached some other way being talked past the rule. `designed_by` is written once at insert and
   * never updated, so reading it inside the transaction is not racing a writer.
   *
   * **The from-state is a predicate of the `UPDATE`, never a read beside it** (ADR-0470). The route
   * reads the current review status first, and that read is outside this transaction, so two
   * reviewers deciding one proposal at once both passed it and the second write overwrote the first.
   * `review_status = ANY($6)` makes the check and the write one statement: under READ COMMITTED the
   * second `UPDATE` waits on the first's row lock, re-evaluates its `WHERE` against the committed
   * row, and matches nothing. A lock taken in the read would not do — `SELECT … FOR UPDATE` is
   * governed by the `UPDATE` policies' `USING`, which under the review grant alone admits no row.
   *
   * A rejection also refuses a manifest that is **active**. `REVIEW_DECISION_FROM.rejected` admits `approved` so a
   * reviewer can revoke an approval before it is used, and nothing stopped it after: the row read
   * `rejected` while `activeManifestFor` went on serving it, a status that claimed a withdrawal no
   * request saw. Taking it out of service is an activation of something else, which is the remedy the
   * route names; this store does not deactivate.
   *
   * Zero rows is then classified by one more read under the row's own tenant context, so the route
   * can tell *not there* from *no longer in a state to decide* (ADR-0342's distinction): the former is
   * a 404, the latter a 409, and a 404 for a proposal a second reviewer just decided would send the
   * first looking for a row that exists.
   */
  private async decide(
    id: string,
    reviewStatus: "approved" | "rejected",
    input: { reviewedBy: string; notes?: string | null },
    selfApproval: SelfApprovalPolicy,
  ): Promise<DesignDecisionOutcome<DesignReviewRecord>> {
    const allowedFrom = REVIEW_DECISION_FROM[reviewStatus];
    const refuseActive = reviewStatus === "rejected";
    return withPlatformReview(this.conn, async (tx) => {
      const found = await tx.query(
        `SELECT tenant_id, designed_by FROM ${this.table} WHERE id = $1`,
        [id],
      );
      const owner = found.rows[0];
      // No row with that id in any tenant — the review arm admits every tenant's rows, so this is
      // conclusive rather than a scope miss, and the route answers 404 for it as it always has.
      if (owner === undefined) return { kind: "not_found" };
      if (
        reviewStatus === "approved" &&
        selfApproval === "refused" &&
        owner["designed_by"] != null &&
        String(owner["designed_by"]) === input.reviewedBy
      ) {
        throw new DesignerCannotApproveError(id);
      }
      const tenantId = String(owner["tenant_id"] ?? "");
      await setTenantContextWithin(tx, tenantId);
      const result = await tx.query(
        `UPDATE ${this.table} SET review_status = $3, reviewed_by = $4, reviewed_at = now(),` +
          ` review_notes = $5, updated_at = now() WHERE id = $1 AND tenant_id = $2` +
          ` AND review_status = ANY($6::text[])` +
          (refuseActive ? ` AND status <> 'active'` : "") +
          ` RETURNING ${SELECT_COLUMNS}`,
        [id, tenantId, reviewStatus, input.reviewedBy, input.notes ?? null, [...allowedFrom]],
      );
      const row = result.rows[0];
      if (row !== undefined) return { kind: "decided", review: this.rowToRecord(row) };
      const now = await tx.query(
        `SELECT review_status, status FROM ${this.table} WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId],
      );
      const standing = now.rows[0];
      if (standing === undefined) return { kind: "not_found" };
      const current = ReviewStatusSchema.parse(String(standing["review_status"]));
      if (
        refuseActive &&
        allowedFrom.includes(current) &&
        String(standing["status"]) === "active"
      ) {
        return { kind: "manifest_active" };
      }
      // Either the status moved out of the allowed set, or it moved and moved back between the two
      // statements; both are a conflict with a concurrent decision, and a retry re-reads the truth.
      return { kind: "status_changed", current };
    });
  }

  async markPending(tenantId: string, id: string): Promise<DesignReviewRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(
        `UPDATE ${this.table} SET review_status = 'pending', updated_at = now()` +
          ` WHERE tenant_id = $1 AND id = $2 RETURNING ${SELECT_COLUMNS}`,
        [tenantId, id],
      );
      const row = result.rows[0];
      return row === undefined ? null : this.rowToRecord(row);
    });
  }

  async reviewStatusFor(
    tenantId: string,
    id: string,
  ): Promise<DesignReviewRecord["reviewStatus"] | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(
        `SELECT review_status FROM ${this.table} WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      return ReviewStatusSchema.parse(String(row["review_status"]));
    });
  }
}
