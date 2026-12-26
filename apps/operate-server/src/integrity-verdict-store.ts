import { sha256 } from "@crossengin/crypto";
import {
  readRowsWithUnreadable,
  requireIsoInstant,
  setPlatformWriteSql,
  textIdentity,
  unreadableDetail,
  type PgConnection,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";
import { z } from "zod";

import type { StoredVerdictCensus, StoredVerdictClaim } from "./stored-verdict-census.js";
import type { AttestedWitnessRead } from "./witness-memory.js";

export type { StoredVerdictCensus } from "./stored-verdict-census.js";

/**
 * The readable projection of an audit-integrity verdict (ADR-0287 follow-up).
 *
 * **The row is not the proof.** ADR-0287 recorded every verdict as a forensic-chain entry
 * precisely because a verdict in an ordinary table can be deleted by the same superuser who
 * edited the audit log, whereas editing a chain entry — or removing one that is not the
 * newest — breaks a link. The chain, however, stores only a *commitment*: the payload bytes
 * are hashed, not kept, so "show me last month's verifications" cannot be answered from it.
 *
 * This table answers that question and nothing more. A row here, on its own, proves nothing:
 * it could have been inserted or edited by anyone who can write to `meta`. What makes it
 * trustworthy is `chain_entry_hash` — the entry the verdict was committed to — so a reader can
 * go to the chain and confirm the two agree, and notice when a row names no entry at all. That
 * is why the hash is stored and why every route response carries it.
 */

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const VERDICT_ID_RE = /^aiv_[a-z0-9]{8,40}$/;

/** Mirrors `integrity-proof.ts`'s `INTEGRITY_VERDICTS` and the column's CHECK constraint. */
export const STORED_INTEGRITY_VERDICTS = ["verified", "unproven", "compromised"] as const;
export type StoredIntegrityVerdict = (typeof STORED_INTEGRITY_VERDICTS)[number];

const CHAIN_MODES = ["full", "from_checkpoint"] as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** How many hex characters of the content hash make up a `aiv_…` id (within the CHECK's 8–40). */
const VERDICT_ID_HEX_LENGTH = 32;

/**
 * Elevates the transaction to the cross-tenant audit-read scope, which since the split is the
 * `SELECT`-scoped `audit_integrity_verdicts_platform_audit_read` policy and nothing else.
 *
 * A **different** flag from `app.platform_review`: reading every tenant's integrity verdicts is
 * not the same privilege as reviewing design proposals, and one grant must not carry the other.
 * The `true` third argument makes the setting transaction-local, so the elevation is released
 * with the transaction and can never leak onto a pooled connection.
 *
 * It no longer authorises a write. Until the split it did, because the single `ALL`-scope policy
 * ORed this flag into its `USING` and an `ALL` policy's `USING` also serves as its `WITH CHECK` —
 * so a session holding only this read grant could insert a forged `verified` verdict at any scope,
 * flip a stored `compromised` one, or delete it. Verified live as a non-owner role before and
 * after: twelve successful forgeries became twelve refusals.
 */
const SET_PLATFORM_AUDIT_SQL = "SELECT set_config('app.platform_audit', 'on', true)";

/**
 * The elevation a **platform-scope** verdict write needs, which is two settings and not one.
 *
 * `app.platform_record_write` satisfies the `INSERT`-scoped policy's `WITH CHECK`. It is the
 * *record* grant rather than `app.platform_audit_write`, and that is the load-bearing choice: the
 * population that may append to the tamper-evident trail must not also be able to certify that
 * trail verified, which is the rule that put `meta.crypto_audit` on `record` rather than on `key`
 * (ADR-0332) — the audit *of* a privileged subsystem does not belong to the privilege it audits.
 *
 * `app.platform_audit` is set **beside** it, and only here, because `record` writes
 * `INSERT … ON CONFLICT (verdict_id) DO NOTHING RETURNING …`: measured against a live cluster as a
 * non-owner role, *both* that `ON CONFLICT` and that `RETURNING` require the new row to be visible
 * under a `SELECT` policy, and each fails with the identical `new row violates row-level security
 * policy` a genuine scope refusal gives — so holding the write grant alone would make an
 * authorised writer indistinguishable from an unauthorised one. The plain `INSERT` without either
 * clause succeeds on the write grant alone, which is why `PostgresAuditEmitter` (ADR-0331) can
 * keep the two apart and this cannot: it reports back which row stands, and an idempotent
 * content-addressed write has to read to know that.
 *
 * Both are transaction-local, so no pooled connection carries either out of the write that needed
 * it, and the read elevation is never set on the tenant-scoped path.
 */
const SET_PLATFORM_VERDICT_WRITE_SQL = setPlatformWriteSql("record");

/**
 * The chain's committed projection of one verdict, stored verbatim in `report`.
 *
 * Deliberately the *same* shape `integrityVerdictPayload` commits to — not the whole
 * `IntegrityProofReport`. Two reasons. It is bounded: the full report carries a per-entry
 * signature result and a per-row anchor result, up to 500 of each, which would make an hourly
 * verdict per tenant an expensive way to store a summary. And it is comparable: the row holds
 * exactly the content the chain entry attests to, so the two can be checked against each other
 * rather than merely cross-referenced.
 */
const StoredIntegrityReportSchema = z
  .object({
    kind: z.literal("audit_integrity_proof"),
    /** Tenant id, or null for the platform chain, which has no tenant. */
    scope: z.string().min(1).nullable(),
    verdict: z.enum(STORED_INTEGRITY_VERDICTS),
    verifiedAt: z.string().datetime({ offset: true }),
    chain: z
      .object({
        ok: z.boolean(),
        mode: z.enum(CHAIN_MODES),
        checkpointSequence: z.number().int().nonnegative().nullable(),
        integrityValid: z.boolean(),
        brokenAt: z.number().int().nullable(),
        signaturesValid: z.boolean(),
      })
      .strict(),
    truncation: z
      .object({
        checkpointSequence: z.number().int().nonnegative().nullable(),
        tailSequence: z.number().int().nonnegative().nullable(),
        truncated: z.boolean(),
      })
      .strict(),
    anchors: z
      .object({
        checked: z.number().int().nonnegative(),
        verified: z.number().int().nonnegative(),
        unanchored: z.number().int().nonnegative(),
        tampered: z.array(
          z
            .object({
              auditId: z.string().min(1),
              verdict: z.string().min(1),
              sequenceNumber: z.number().int().nullable(),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type StoredIntegrityReport = z.infer<typeof StoredIntegrityReportSchema>;

const SHA256_RE = /^[0-9a-f]{64}$/;

const IntegrityVerdictRecordSchema = z
  .object({
    id: z.string().regex(UUID_RE),
    verdictId: z.string().regex(VERDICT_ID_RE),
    /** Null for the platform chain. */
    scope: z.string().regex(UUID_RE).nullable(),
    verdict: z.enum(STORED_INTEGRITY_VERDICTS),
    verifiedAt: z.string().datetime({ offset: true }),
    anchorsChecked: z.number().int().nonnegative(),
    anchorsVerified: z.number().int().nonnegative(),
    anchorsTampered: z.number().int().nonnegative(),
    anchorsUnanchored: z.number().int().nonnegative(),
    chainOk: z.boolean().nullable(),
    truncated: z.boolean(),
    report: StoredIntegrityReportSchema,
    chainEntryHash: z.string().min(1).nullable(),
    chainSequenceNumber: z.number().int().nonnegative().nullable(),
    payloadSha256: z.string().regex(SHA256_RE).nullable(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type IntegrityVerdictRecord = z.infer<typeof IntegrityVerdictRecordSchema>;

/**
 * Structural mirror of `integrity-proof.ts`'s `IntegrityProofReport`.
 *
 * Declared here rather than imported so this module never depends on the scheduler — which will
 * import *this* one to persist a verdict. Same reason ADR-0288 gave `IntegrityEscalationOutcome`
 * a structural mirror instead of a cycle.
 */
export interface IntegrityProofReportLike {
  readonly scope: string | null;
  readonly verdict: StoredIntegrityVerdict;
  readonly verifiedAt: string;
  readonly chain: {
    readonly ok: boolean;
    readonly mode: string;
    // Deliberately no `fullBecause` beside `mode` (ADR-0371). This is the shape
    // `storedIntegrityReportFor` projects *from*, the stored bytes commit to the mode and not to
    // the reason, and nothing else here reads it — so declaring it would be a field written by a
    // test fixture and read nowhere, which is the class this increment exists to close. It lands
    // when the versioned decision to commit the reason does, and not as a fence for it.
    readonly checkpointSequence: number | null;
    readonly integrity: { readonly valid: boolean; readonly brokenAt: number | null };
    /**
     * A **diagnostic and not evidence**: the count is rendered where diagnostics are read and is
     * committed to no durable record, so there is no absent-versus-zero question to answer here.
     * Required because the caller always holds a `ChainSignatureVerdict`, which carries it.
     */
    readonly signatures: { readonly valid: boolean; readonly checked: number };
  };
  readonly anchors: {
    readonly checked: number;
    readonly verified: number;
    readonly unanchored: number;
    readonly tampered: readonly {
      readonly auditId: string;
      readonly verdict: string;
      readonly sequenceNumber: number | null;
    }[];
  } | null;
  readonly truncation: {
    readonly checkpointSequence: number | null;
    readonly tailSequence: number | null;
    readonly truncated: boolean;
  };
}

/**
 * The chain entry a verdict was committed to. Both halves or neither: the hash is the pointer a
 * reader verifies against, the sequence is what lets them seek to it instead of scanning the chain
 * — `meta.audit_log` stores both for the same reason (ADR-0286). A pass configured with
 * `recordVerdict: false` appended nothing, and leaves both null.
 */
export interface IntegrityVerdictAnchor {
  readonly chainEntryHash: string | null;
  /** `IntegrityProofPassResult.recordedAt` — the sequence the verdict entry was appended at. */
  readonly chainSequenceNumber: number | null;
}

const NO_ANCHOR: IntegrityVerdictAnchor = { chainEntryHash: null, chainSequenceNumber: null };

export interface IntegrityVerdictInput {
  readonly verdictId: string;
  readonly report: StoredIntegrityReport;
  readonly anchor: IntegrityVerdictAnchor;
}

/** Which rows a read may see. The caller's authorisation decides this; the store only executes it. */
export type IntegrityVerdictReadScope =
  | { readonly kind: "tenant"; readonly tenantId: string }
  /** The platform chain's own verdicts (`tenant_id IS NULL`), reachable only under elevation. */
  | { readonly kind: "platform" }
  /** Every tenant and the platform chain. */
  | { readonly kind: "all" };

export interface IntegrityVerdictListQuery {
  readonly scope: IntegrityVerdictReadScope;
  readonly verdict?: StoredIntegrityVerdict;
  /** Inclusive lower bound on `verified_at`. */
  readonly from?: string;
  /** Exclusive upper bound on `verified_at`. */
  readonly to?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface IntegrityVerdictListPage {
  readonly data: readonly IntegrityVerdictRecord[];
  readonly nextCursor: string | null;
}

export interface IntegrityVerdictCounts {
  readonly verified: number;
  readonly unproven: number;
  readonly compromised: number;
  readonly total: number;
}

export interface IntegrityVerdictWriteResult {
  readonly record: IntegrityVerdictRecord;
  /** False when this exact verdict was already stored, so a replayed pass is a no-op. */
  readonly inserted: boolean;
}

const SELECT_COLUMNS =
  "id, verdict_id, tenant_id, verdict, verified_at, anchors_checked, anchors_verified," +
  " anchors_tampered, anchors_unanchored, chain_ok, truncated, report, chain_entry_hash," +
  " chain_sequence_number, payload_sha256, created_at";

/**
 * The bytes a verdict's id is derived from. Key order is fixed by construction here, so the same
 * verdict always hashes to the same id and re-recording a pass is idempotent against the
 * `verdict_id` unique constraint rather than duplicating the row.
 *
 * These bytes commit to the chain's `mode` and deliberately not to `fullBecause`, so the reason a
 * pass folded from genesis is a diagnostic on the log line and in `verify-chain` rather than
 * evidence: adding it would change the bytes every stored verdict is already checked against, and
 * so would need a second domain tag beside `audit_integrity_proof`.
 */
export function canonicalStoredReport(report: StoredIntegrityReport): string {
  return JSON.stringify({
    kind: report.kind,
    scope: report.scope,
    verdict: report.verdict,
    verifiedAt: report.verifiedAt,
    chain: {
      ok: report.chain.ok,
      mode: report.chain.mode,
      checkpointSequence: report.chain.checkpointSequence,
      integrityValid: report.chain.integrityValid,
      brokenAt: report.chain.brokenAt,
      signaturesValid: report.chain.signaturesValid,
    },
    truncation: {
      checkpointSequence: report.truncation.checkpointSequence,
      tailSequence: report.truncation.tailSequence,
      truncated: report.truncation.truncated,
    },
    anchors:
      report.anchors === null
        ? null
        : {
            checked: report.anchors.checked,
            verified: report.anchors.verified,
            unanchored: report.anchors.unanchored,
            tampered: report.anchors.tampered.map((t) => ({
              auditId: t.auditId,
              verdict: t.verdict,
              sequenceNumber: t.sequenceNumber,
            })),
          },
  });
}

/**
 * The digest the chain entry commits to for this verdict, stored in `payload_sha256`.
 *
 * `canonicalStoredReport` emits the same keys in the same order as `integrity-proof.ts`'s
 * `integrityVerdictPayload`, so this is the chain entry's own `payloadSha256` — the row can be
 * checked against the entry by *content*, not just by pointer. The parity is deliberate and
 * pinned by a test that hashes both; it cannot be enforced by importing that function, because
 * that module imports this one to persist a verdict.
 */
export function integrityVerdictPayloadSha256(report: StoredIntegrityReport): string {
  return sha256(canonicalStoredReport(report));
}

/**
 * Content-addressed id, so the same verdict cannot be stored twice. A prefix of the payload digest
 * above, which is why the two can never disagree about which verdict they identify.
 */
export function integrityVerdictIdFor(report: StoredIntegrityReport): string {
  return `aiv_${integrityVerdictPayloadSha256(report).slice(0, VERDICT_ID_HEX_LENGTH)}`;
}

/** Projects a proof report onto the shape the chain commits to and this table stores. */
export function storedIntegrityReportFor(report: IntegrityProofReportLike): StoredIntegrityReport {
  return StoredIntegrityReportSchema.parse({
    kind: "audit_integrity_proof",
    scope: report.scope,
    verdict: report.verdict,
    verifiedAt: report.verifiedAt,
    chain: {
      ok: report.chain.ok,
      mode: report.chain.mode,
      checkpointSequence: report.chain.checkpointSequence,
      integrityValid: report.chain.integrity.valid,
      brokenAt: report.chain.integrity.brokenAt,
      signaturesValid: report.chain.signatures.valid,
    },
    truncation: {
      checkpointSequence: report.truncation.checkpointSequence,
      tailSequence: report.truncation.tailSequence,
      truncated: report.truncation.truncated,
    },
    anchors:
      report.anchors === null
        ? null
        : {
            checked: report.anchors.checked,
            verified: report.anchors.verified,
            unanchored: report.anchors.unanchored,
            tampered: report.anchors.tampered.map((t) => ({
              auditId: t.auditId,
              verdict: t.verdict,
              sequenceNumber: t.sequenceNumber,
            })),
          },
  });
}

/** The insert a scheduler pass makes: the projection, its content-addressed id, and the anchor. */
export function integrityVerdictInputFor(
  report: IntegrityProofReportLike,
  anchor: IntegrityVerdictAnchor = NO_ANCHOR,
): IntegrityVerdictInput {
  const stored = storedIntegrityReportFor(report);
  return { verdictId: integrityVerdictIdFor(stored), report: stored, anchor };
}

export interface IntegrityVerdictCursor {
  readonly verifiedAt: string;
  readonly verdictId: string;
}

export function encodeIntegrityVerdictCursor(cursor: IntegrityVerdictCursor): string {
  return Buffer.from(`v1:${cursor.verifiedAt}:${cursor.verdictId}`, "utf8").toString("base64url");
}

/**
 * Null for anything that is not a cursor this store issued.
 *
 * Deliberately not "fall back to the first page": a cursor that silently rewinds makes a caller
 * paging through a month of verdicts re-read rows they have already seen and believe the page
 * after it does not exist. A refusal is the only honest answer.
 */
export function decodeIntegrityVerdictCursor(
  cursor: string | undefined,
): IntegrityVerdictCursor | null {
  if (cursor === undefined || cursor.length === 0) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const match = /^v1:(.+):(aiv_[a-z0-9]{8,40})$/.exec(decoded);
  if (match === null) return null;
  const verifiedAt = match[1] ?? "";
  const verdictId = match[2] ?? "";
  if (Number.isNaN(Date.parse(verifiedAt))) return null;
  return { verifiedAt, verdictId };
}

// `isoOf` stood here — `new Date(String(value)).toISOString()` — and it was the one read in this
// store that could fail with no name. node-postgres hands back a `TIMESTAMPTZ` of `'infinity'` as the
// **number** `Infinity`, so `String()` gave `"Infinity"`, `new Date("Infinity")` is an invalid date
// and `toISOString()` threw a bare `RangeError: Invalid time value` naming neither the verdict nor the
// column, out of every read of the row (ADR-0374 named it the sharpest remainder of the temporal
// class). `requireIsoInstant` renders such a value as text, so it reaches `IntegrityVerdictRecordSchema`
// and is refused there **by field**, and `StoredVerdictUnreadable` below names the verdict.

/**
 * A stored verdict this binary's contract refuses, named by its verdict id and by the field path and
 * issue code of each refusal — never by a value (`unreadableDetail`, ADR-0373), because the message
 * reaches an HTTP body through `--audit-verdict-routes` and an operator log through the witness-memory
 * axis. A throw and not a dropped row: a verdict that disappears from a page is the shape a tamper
 * would take (`integrity-verdict-routes.ts`' `guardStoreRead`).
 */
export class StoredVerdictUnreadable extends Error {
  constructor(
    readonly verdictId: string | null,
    readonly detail: string,
  ) {
    super(`stored integrity verdict ${verdictId ?? "<unidentified>"} is unreadable (${detail})`);
    this.name = "StoredVerdictUnreadable";
  }
}

function intOf(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function boolOrNull(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  return String(value) === "true" || String(value) === "t";
}

/** node-postgres yields JSONB parsed, but a scripted or raw driver may hand back the text form. */
function jsonOf(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  const n = Math.floor(limit);
  if (n < 1) return 1;
  if (n > MAX_LIMIT) return MAX_LIMIT;
  return n;
}

function sameInstant(a: string, b: unknown): boolean {
  const left = Date.parse(a);
  const right = b instanceof Date ? b.getTime() : Date.parse(String(b));
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
}

/**
 * Runs `fn` inside a transaction carrying the cross-tenant audit-read elevation — the explicit,
 * auditable opt-in the RLS policy requires, rather than relying on the API happening to connect
 * as the table owner (which bypasses RLS silently and invisibly).
 *
 * Modelled on `withTenantContext`: `SELECT set_config(..., true)`, never a session-wide `SET`.
 */
export async function withPlatformAudit<T>(
  conn: PgConnection,
  fn: (tx: PgConnection) => Promise<T>,
): Promise<T> {
  return conn.transaction(async (tx) => {
    await tx.query(SET_PLATFORM_AUDIT_SQL);
    return fn(tx);
  });
}

/**
 * Runs `fn` under the two settings a platform-scope verdict write needs, in that order: the write
 * grant the `INSERT` policy checks, then the read grant its `RETURNING` needs.
 *
 * Deliberately **not** exported, and deliberately not reachable from the read paths: a read that
 * could claim the write grant would be the hole this split closes, arriving from the other side.
 */
async function withPlatformVerdictWrite<T>(
  conn: PgConnection,
  fn: (tx: PgConnection) => Promise<T>,
): Promise<T> {
  return conn.transaction(async (tx) => {
    await tx.query(SET_PLATFORM_VERDICT_WRITE_SQL);
    await tx.query(SET_PLATFORM_AUDIT_SQL);
    return fn(tx);
  });
}

export interface PostgresIntegrityVerdictStoreOptions {
  readonly schema?: string;
  /**
   * Run inside the verdict row's own transaction when a tenant scope's audit trail is first found
   * `compromised` (ADR-0641): the outbound `audit.high_severity_event`, which commits with the row or
   * not at all. Once per episode — a compromised verdict after another compromised one for the same
   * scope is not announced again, so an hourly proof over a trail that stays broken tells a
   * subscriber once rather than every hour. A platform verdict has no tenant to tell and never runs it.
   */
  readonly onCompromiseRecorded?: (
    tx: PgConnection,
    record: IntegrityVerdictRecord,
  ) => Promise<void>;
}

/**
 * Whether a stored verdict opens a compromise episode for its scope (ADR-0641): it is `compromised`,
 * it is a tenant's, and the scope's verdict before it — by the chain's own order — was not.
 */
export function opensCompromiseEpisode(
  record: Pick<IntegrityVerdictRecord, "verdict" | "scope">,
  previousVerdict: string | null,
): boolean {
  return (
    record.verdict === "compromised" && record.scope !== null && previousVerdict !== "compromised"
  );
}

/**
 * `meta.audit_integrity_verdicts` as the readable index of audit-integrity proof passes.
 *
 * Scope decides the RLS path, and the distinction is the security property: a tenant-scoped read
 * runs under `withTenantContext` only, so a platform-chain verdict (`tenant_id IS NULL`) fails the
 * policy's `tenant_id = current_setting(...)` and is **invisible** — a platform tamper finding is
 * not broadcast to every tenant. Cross-tenant and platform reads run under `withPlatformAudit`.
 * A tenant-scoped read must never set that flag, and the tenant id is bound as a WHERE predicate
 * too, so the row filter does not rest on RLS alone.
 */
export class PostgresIntegrityVerdictStore {
  private readonly conn: PgConnection;
  private readonly schema: string;
  private readonly onCompromiseRecorded: PostgresIntegrityVerdictStoreOptions["onCompromiseRecorded"];

  constructor(conn: PgConnection, opts: PostgresIntegrityVerdictStoreOptions = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) {
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    }
    this.conn = conn;
    this.schema = schema;
    this.onCompromiseRecorded = opts.onCompromiseRecorded;
  }

  private get table(): string {
    return `${this.schema}.audit_integrity_verdicts`;
  }

  /**
   * Re-validates a row rather than trusting it — the same discipline every store here follows,
   * and the reason this projection is safe to serve at all. The stored report is parsed back
   * through its schema, and then the scalar columns are checked **against it**: a row whose
   * `verdict` column was edited to 'verified' while the JSONB still reads 'compromised' is the
   * precise shape a tamper would take, and nothing in the database would refuse it — the CHECK
   * constraints see one column at a time. A mismatch throws, so the row is not served.
   */
  private rowToRecord(row: Record<string, unknown>): IntegrityVerdictRecord {
    const verdictId = typeof row["verdict_id"] === "string" ? row["verdict_id"] : null;
    let record: IntegrityVerdictRecord;
    try {
      record = this.parseRow(row);
    } catch (err) {
      throw new StoredVerdictUnreadable(verdictId, unreadableDetail(err));
    }
    const mismatches = storedReportMismatches(record);
    if (mismatches.length > 0) {
      throw new Error(
        `stored integrity verdict ${record.verdictId} disagrees with its report: ${mismatches.join(", ")}`,
      );
    }
    return record;
  }

  private parseRow(row: Record<string, unknown>): IntegrityVerdictRecord {
    return IntegrityVerdictRecordSchema.parse({
      id: String(row["id"]),
      verdictId: String(row["verdict_id"]),
      scope: row["tenant_id"] == null ? null : String(row["tenant_id"]),
      verdict: String(row["verdict"]),
      verifiedAt: requireIsoInstant(row["verified_at"], "verified_at"),
      anchorsChecked: intOf(row["anchors_checked"], -1),
      anchorsVerified: intOf(row["anchors_verified"], -1),
      anchorsTampered: intOf(row["anchors_tampered"], -1),
      anchorsUnanchored: intOf(row["anchors_unanchored"], -1),
      chainOk: boolOrNull(row["chain_ok"]),
      truncated: boolOrNull(row["truncated"]) ?? false,
      report: jsonOf(row["report"]),
      chainEntryHash: row["chain_entry_hash"] == null ? null : String(row["chain_entry_hash"]),
      chainSequenceNumber:
        row["chain_sequence_number"] == null ? null : intOf(row["chain_sequence_number"], -1),
      payloadSha256: row["payload_sha256"] == null ? null : String(row["payload_sha256"]),
      createdAt: requireIsoInstant(row["created_at"], "created_at"),
    });
  }

  /**
   * Stores one verdict. Idempotent on `verdict_id`, which is content-addressed, so a pass replayed
   * after a crash between the chain append and this insert cannot produce a second row.
   *
   * A platform-scope verdict (`tenant_id IS NULL`) can only be written under the write elevation:
   * the isolation policy's `tenant_id = current_setting(...)` is never true for NULL, so the
   * insert's `WITH CHECK` refuses it inside a tenant context, and the `SELECT`-scoped read grant
   * no longer serves as one. A tenant-scope verdict still goes through the isolation policy under
   * that tenant's context, which is the only route to a tenant row and is unchanged.
   */
  async record(input: IntegrityVerdictInput): Promise<IntegrityVerdictWriteResult> {
    if (!VERDICT_ID_RE.test(input.verdictId)) {
      throw new Error(`invalid verdict id: ${JSON.stringify(input.verdictId)}`);
    }
    const report = StoredIntegrityReportSchema.parse(input.report);
    const anchor = input.anchor;
    if ((anchor.chainEntryHash === null) !== (anchor.chainSequenceNumber === null)) {
      // Half an anchor is worse than none: a reader would believe the verdict was committed and
      // have no way to find, or no way to check, the entry it names.
      throw new Error("integrity verdict anchor needs both a chain entry hash and a sequence");
    }
    const scope = report.scope;
    const params: unknown[] = [
      input.verdictId,
      scope,
      report.verdict,
      report.verifiedAt,
      report.anchors?.checked ?? 0,
      report.anchors?.verified ?? 0,
      report.anchors?.tampered.length ?? 0,
      report.anchors?.unanchored ?? 0,
      report.chain.ok,
      report.truncation.truncated,
      JSON.stringify(report),
      anchor.chainEntryHash,
      anchor.chainSequenceNumber,
      // Derived, never taken from the caller: a digest the writer could choose would not be
      // evidence of anything, and deriving it makes the row agree with its own report by
      // construction. A later disagreement is therefore an edit, which is what the read check looks for.
      integrityVerdictPayloadSha256(report),
    ];
    const insertSql =
      `INSERT INTO ${this.table} (verdict_id, tenant_id, verdict, verified_at,` +
      " anchors_checked, anchors_verified, anchors_tampered, anchors_unanchored, chain_ok," +
      " truncated, report, chain_entry_hash, chain_sequence_number, payload_sha256)" +
      " VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)" +
      ` ON CONFLICT (verdict_id) DO NOTHING RETURNING ${SELECT_COLUMNS}`;
    const selectSql = `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE verdict_id = $1`;

    const run = async (tx: PgConnection): Promise<IntegrityVerdictWriteResult> => {
      // The scope's verdict before this one, read before the insert and in its transaction, for the
      // compromise announcement (ADR-0641). Asked only when there is something to announce.
      const previousVerdict =
        this.onCompromiseRecorded !== undefined &&
        report.verdict === "compromised" &&
        scope !== null
          ? await this.previousVerdictWithin(tx, scope, input.verdictId)
          : null;
      const inserted = await tx.query(insertSql, params);
      const row = inserted.rows[0];
      if (row !== undefined) {
        const record = this.rowToRecord(row);
        if (
          this.onCompromiseRecorded !== undefined &&
          opensCompromiseEpisode(record, previousVerdict)
        )
          await this.onCompromiseRecorded(tx, record);
        return { record, inserted: true };
      }
      const existing = await tx.query(selectSql, [input.verdictId]);
      const prior = existing.rows[0];
      if (prior === undefined) {
        // Nothing inserted and nothing there: the row exists but is invisible under this scope,
        // which means the caller wrote it into a tenant it cannot read. Fail loudly.
        throw new Error(`integrity verdict ${input.verdictId} was neither inserted nor readable`);
      }
      return { record: this.rowToRecord(prior), inserted: false };
    };

    return scope === null
      ? withPlatformVerdictWrite(this.conn, run)
      : withTenantContext(this.conn, scope, run);
  }

  /**
   * The scope's latest verdict other than `verdictId`, in the chain's own order (the sequence the
   * append assigned under its advisory lock, as `latestBaseline` orders), or null when it has none.
   * Read in the caller's tenant context; the tenant is bound as a predicate too.
   */
  private async previousVerdictWithin(
    tx: PgConnection,
    scope: string,
    verdictId: string,
  ): Promise<string | null> {
    const res = await tx.query<{ verdict: unknown }>(
      `SELECT verdict FROM ${this.table} WHERE tenant_id = $1 AND verdict_id <> $2` +
        " ORDER BY chain_sequence_number DESC NULLS LAST, verified_at DESC, verdict_id DESC LIMIT 1",
      [scope, verdictId],
    );
    const v = res.rows[0]?.verdict;
    return typeof v === "string" ? v : null;
  }

  async getByVerdictId(
    verdictId: string,
    scope: IntegrityVerdictReadScope,
  ): Promise<IntegrityVerdictRecord | null> {
    if (!VERDICT_ID_RE.test(verdictId)) return null;
    return this.read(scope, async (tx, base) => {
      const params = [...base.params, verdictId];
      const where = [...base.conditions, `verdict_id = $${params.length.toString()}`];
      const result = await tx.query(
        `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE ${where.join(" AND ")}`,
        params,
      );
      const row = result.rows[0];
      return row === undefined ? null : this.rowToRecord(row);
    });
  }

  /**
   * "Show me last month's verifications": a scope, a time window, an optional verdict filter, and
   * a bounded page. Pagination is **keyset** on `(verified_at DESC, verdict_id DESC)`, not offset:
   * verdicts arrive continuously, and an offset page would skip or repeat rows as the table grows
   * underneath a caller walking a month of history.
   */
  async list(query: IntegrityVerdictListQuery): Promise<IntegrityVerdictListPage> {
    const limit = clampLimit(query.limit);
    const cursor = query.cursor === undefined ? null : decodeIntegrityVerdictCursor(query.cursor);
    if (query.cursor !== undefined && query.cursor.length > 0 && cursor === null) {
      throw new Error(`invalid integrity verdict cursor: ${JSON.stringify(query.cursor)}`);
    }
    return this.read(query.scope, async (tx, base) => {
      const params = [...base.params];
      const conditions = [...base.conditions, ...this.filters(query, params)];
      if (cursor !== null) {
        params.push(cursor.verifiedAt);
        const atParam = params.length;
        params.push(cursor.verdictId);
        const idParam = params.length;
        conditions.push(
          `(verified_at < $${atParam.toString()}::timestamptz OR (verified_at = $${atParam.toString()}::timestamptz` +
            ` AND verdict_id < $${idParam.toString()}))`,
        );
      }
      params.push(limit + 1);
      const sql =
        `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE ${conditions.join(" AND ")}` +
        ` ORDER BY verified_at DESC, verdict_id DESC LIMIT $${params.length.toString()}`;
      const result = await tx.query(sql, params);
      const rows = result.rows.map((r) => this.rowToRecord(r));
      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      const last = data[data.length - 1];
      return {
        data,
        nextCursor:
          hasMore && last !== undefined
            ? encodeIntegrityVerdictCursor({
                verifiedAt: last.verifiedAt,
                verdictId: last.verdictId,
              })
            : null,
      };
    });
  }

  /** The verdict tally over the same scope and window the listing uses. */
  async counts(
    query: Omit<IntegrityVerdictListQuery, "limit" | "cursor">,
  ): Promise<IntegrityVerdictCounts> {
    return this.read(query.scope, async (tx, base) => {
      const params = [...base.params];
      const conditions = [...base.conditions, ...this.filters(query, params)];
      const result = await tx.query(
        `SELECT verdict, count(*)::int AS n FROM ${this.table}` +
          ` WHERE ${conditions.join(" AND ")} GROUP BY verdict`,
        params,
      );
      const buckets: Record<StoredIntegrityVerdict, number> = {
        verified: 0,
        unproven: 0,
        compromised: 0,
      };
      for (const row of result.rows) {
        const parsed = z.enum(STORED_INTEGRITY_VERDICTS).safeParse(String(row["verdict"]));
        if (!parsed.success) continue;
        buckets[parsed.data] += intOf(row["n"], 0);
      }
      return {
        verified: buckets.verified,
        unproven: buckets.unproven,
        compromised: buckets.compromised,
        total: buckets.verified + buckets.unproven + buckets.compromised,
      };
    });
  }

  /** The newest verdict in scope, which is what a status panel asks for. */
  async latest(scope: IntegrityVerdictReadScope): Promise<IntegrityVerdictRecord | null> {
    return this.read(scope, async (tx, base) => {
      const result = await tx.query(
        `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE ${base.conditions.join(" AND ")}` +
          " ORDER BY verified_at DESC, verdict_id DESC LIMIT 1",
        base.params,
      );
      const row = result.rows[0];
      return row === undefined ? null : this.rowToRecord(row);
    });
  }

  /**
   * The newest verdict a scope stored that is a **baseline** — anchored, and `verified`.
   *
   * A separate read from `latest` rather than a narrowing of it, because `latest` serves
   * `--audit-verdict-routes`, where *the newest verdict* genuinely means the newest and an operator
   * asking "what did the last pass say" must be shown a `compromised` one.
   *
   * Three clauses, each closing a measured hole:
   *
   *   - **`verdict = 'verified'`**, because the memory axis reading `latest` erased its own baseline.
   *     Measured live as four consecutive passes with every anchor destroyed: pass 2 answered
   *     `compromised / witness_regressed` and **recorded `checkpointSequence: null`**, so passes 3
   *     and 4 compared against *that* and answered **`verified`** — the alarm fired once and the
   *     scope then read healthy for ever, with an operator who missed one `onFinding` given no
   *     second chance. A `compromised` row is the record of a finding and an `unproven` one
   *     established nothing; only a `verified` row is this deployment's own statement that it looked
   *     and found nothing wrong, which is what a baseline is.
   *   - **`chain_sequence_number IS NOT NULL`**, because an unanchored row answers
   *     `prior_unanchored` → no claim anyway, so skipping it loses no finding — and it stops an
   *     unanchored forgery shadowing a baseline the chain pins. A tenant-context session can
   *     `INSERT` its own tenant-scoped row here (that table's isolation arm is `ALL`-scope, so its
   *     `USING` doubles as its `WITH CHECK`), which is how that was reachable.
   *   - **`ORDER BY chain_sequence_number DESC`** and not `verified_at DESC`: the sequence is
   *     assigned by the chain's own append under an advisory lock, while `verified_at` is supplied
   *     by whoever wrote the row. `storedReportMismatches` compares that column against the
   *     report's own `verifiedAt`, so a *one-column* bump is already caught — but a fully
   *     self-consistent forged row is not, and ordering on a figure the writer does not choose is
   *     what makes the shadow need the chain's cooperation rather than a clock.
   *
   * The cost is stated rather than hidden: a scope whose verdicts are **all** `compromised` or
   * `unproven` has no baseline and the memory answers `no_prior_verdict` — honest, because nothing
   * ever verified cleanly there, and those verdicts are themselves the record.
   */
  async latestBaseline(scope: IntegrityVerdictReadScope): Promise<IntegrityVerdictRecord | null> {
    return this.read(scope, async (tx, base) => {
      const result = await tx.query(
        `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE ${base.conditions.join(" AND ")}` +
          " AND verdict = 'verified' AND chain_sequence_number IS NOT NULL" +
          " ORDER BY chain_sequence_number DESC, verdict_id DESC LIMIT 1",
        base.params,
      );
      const row = result.rows[0];
      return row === undefined ? null : this.rowToRecord(row);
    });
  }

  /**
   * Every row in scope, as `storedVerdictClaimOf` binds it — the census (ADR-0491). Unbounded, which
   * is a measured choice and not an oversight: each row was stored after appending one entry to this
   * scope's chain, so the rows are at most the chain's length, and every caller of this already
   * loads that chain whole. A `LIMIT` would make the census a sample, and a sample's silence is not
   * evidence.
   */
  async chainClaims(scope: IntegrityVerdictReadScope): Promise<readonly StoredVerdictClaim[]> {
    return this.read(scope, async (tx, base) => {
      const result = await tx.query(
        `SELECT verdict_id, payload_sha256, report FROM ${this.table}` +
          ` WHERE ${base.conditions.join(" AND ")} ORDER BY verdict_id`,
        base.params,
      );
      // Through the verifier primitive, though the mapper refuses nothing it can foresee: a row it
      // throws on anyway is a row this census still holds, and as a claim with no digest it reads
      // `unbound` — `unproven` — rather than shortening the census, which would let it read
      // `consistent` about fewer rows than the scope holds (ADR-0373's rule).
      const read = readRowsWithUnreadable(result.rows, storedVerdictClaimOf, (row) =>
        textIdentity(row, "verdict_id"),
      );
      return [
        ...read.records,
        ...read.unreadable.map((u) => ({
          verdictId: u.identity,
          recordedDigest: null,
          reportDigest: null,
        })),
      ];
    });
  }

  private filters(
    query: Pick<IntegrityVerdictListQuery, "verdict" | "from" | "to">,
    params: unknown[],
  ): string[] {
    const conditions: string[] = [];
    if (query.verdict !== undefined) {
      params.push(query.verdict);
      conditions.push(`verdict = $${params.length.toString()}`);
    }
    if (query.from !== undefined) {
      params.push(query.from);
      conditions.push(`verified_at >= $${params.length.toString()}::timestamptz`);
    }
    if (query.to !== undefined) {
      params.push(query.to);
      conditions.push(`verified_at < $${params.length.toString()}::timestamptz`);
    }
    return conditions;
  }

  /**
   * Opens the transaction a read runs in and builds its base predicate.
   *
   * The two paths are not interchangeable. A tenant scope sets `app.current_tenant_id` and
   * **never** the platform flag, so RLS confines it to that tenant's rows and hides the
   * platform chain's. `platform` and `all` set `app.platform_audit`, the explicit cross-tenant
   * grant, and `platform` narrows to `tenant_id IS NULL` on top of it.
   */
  private async read<T>(
    scope: IntegrityVerdictReadScope,
    fn: (
      tx: PgConnection,
      base: { readonly conditions: readonly string[]; readonly params: readonly unknown[] },
    ) => Promise<T>,
  ): Promise<T> {
    if (scope.kind === "tenant") {
      return withTenantContext(this.conn, scope.tenantId, (tx) =>
        fn(tx, { conditions: ["tenant_id = $1"], params: [scope.tenantId] }),
      );
    }
    const conditions = scope.kind === "platform" ? ["tenant_id IS NULL"] : ["TRUE"];
    return withPlatformAudit(this.conn, (tx) => fn(tx, { conditions, params: [] }));
  }
}

/**
 * Where a row's scalar columns disagree with the report they are supposed to summarise.
 *
 * Exported because this is the check that makes the projection trustworthy, and it is worth
 * pinning on its own: a `TableDefinition` has no table-level CHECK, so no constraint in the
 * database can compare two columns, let alone a column against a JSONB field.
 */
export function storedReportMismatches(record: IntegrityVerdictRecord): readonly string[] {
  const r = record.report;
  const issues: string[] = [];
  if (r.verdict !== record.verdict) issues.push(`verdict ${record.verdict} vs ${r.verdict}`);
  if (!sameInstant(r.verifiedAt, record.verifiedAt)) {
    issues.push(`verifiedAt ${record.verifiedAt} vs ${r.verifiedAt}`);
  }
  if ((r.scope ?? null) !== record.scope)
    issues.push(`scope ${String(record.scope)} vs ${String(r.scope)}`);
  if (r.truncation.truncated !== record.truncated) {
    issues.push(`truncated ${String(record.truncated)} vs ${String(r.truncation.truncated)}`);
  }
  // `chain_ok` is nullable, so an absent column means "not recorded" and is not a disagreement.
  if (record.chainOk !== null && r.chain.ok !== record.chainOk) {
    issues.push(`chainOk ${String(record.chainOk)} vs ${String(r.chain.ok)}`);
  }
  const checked = r.anchors?.checked ?? 0;
  const verified = r.anchors?.verified ?? 0;
  const tampered = r.anchors?.tampered.length ?? 0;
  const unanchored = r.anchors?.unanchored ?? 0;
  if (checked !== record.anchorsChecked)
    issues.push(`anchorsChecked ${record.anchorsChecked.toString()} vs ${checked.toString()}`);
  if (verified !== record.anchorsVerified)
    issues.push(`anchorsVerified ${record.anchorsVerified.toString()} vs ${verified.toString()}`);
  if (tampered !== record.anchorsTampered)
    issues.push(`anchorsTampered ${record.anchorsTampered.toString()} vs ${tampered.toString()}`);
  if (unanchored !== record.anchorsUnanchored) {
    issues.push(
      `anchorsUnanchored ${record.anchorsUnanchored.toString()} vs ${unanchored.toString()}`,
    );
  }
  // The strongest of these checks: `payload_sha256` is the digest the chain entry committed to, and
  // it is derived from `report` at write time, so the two agree unless one of them was edited
  // afterwards. Editing the report to hide a finding and leaving the digest is caught here; editing
  // both still leaves a digest that no longer matches the chain entry, which is the point of
  // keeping the proof outside this table.
  if (record.payloadSha256 !== null) {
    const expected = integrityVerdictPayloadSha256(r);
    if (expected !== record.payloadSha256) {
      issues.push(`payloadSha256 ${record.payloadSha256} vs ${expected}`);
    }
  }
  // The verdict id is a prefix of that same digest, so a row whose id does not match its report is
  // claiming to be a different verdict than the one it carries.
  const expectedId = integrityVerdictIdFor(r);
  if (expectedId !== record.verdictId)
    issues.push(`verdictId ${record.verdictId} vs ${expectedId}`);
  // A two-column rule with nowhere else to live: `TableDefinition` has no table-level CHECK, so
  // nothing in the database refuses a hash with no sequence or a sequence with no hash.
  if ((record.chainEntryHash === null) !== (record.chainSequenceNumber === null)) {
    issues.push("chain anchor is half-present");
  }
  return issues;
}

/**
 * The newest **baseline** verdict a scope has stored, projected onto the figures the memory axis
 * compares — and with this read's **refusal routed rather than thrown**.
 *
 * It reads `latestBaseline` and not `latest`, which is the correction an adversarial pass over this
 * increment's own live measurement forced: `latest` returns the newest row of any kind, and a pass
 * that *finds* the regression records `checkpointSequence: null`, so the next pass compared against
 * that and answered `verified`. See `latestBaseline` for the measurement and for the two other
 * clauses it carries.
 *
 * `rowToRecord` ends in `storedReportMismatches` and throws for a row the contract refuses *or* one
 * that disagrees with its own digest, which is right for every caller it had: a route must not
 * serve a verdict it cannot stand behind. It is wrong for the integrity pass, which is a new caller
 * on the hourly path — an escaping throw there makes the pass file `outcome: "error"`, and that is
 * no verdict, no finding, no stored row and no page. ADR-0374's defect precisely, and the increment
 * that adds this read is the one that exists to close its sibling, so the catch lives here at the
 * seam rather than wherever the pass happens to call it.
 *
 * Both causes collapse to one `unreadable`, carrying the message rather than the row: the two are
 * not separable from here, their remedy is the same (look at that row), and the figures a tampered
 * row carries are exactly what must not be believed. `storedReportMismatches` names the field that
 * disagrees, which is what makes a corrupted memory *evidence* rather than a clean exit.
 *
 * This is the reader the module's own opening paragraph has specified since it was written — *"so a
 * reader can go to the chain and confirm the two agree, and notice when a row names no entry at
 * all"* — and had no implementation of. The comparison against the chain is `witness-memory.ts`'s,
 * because that needs the entries and this needs the connection.
 */
export async function attestedWitnessFrom(
  store: Pick<PostgresIntegrityVerdictStore, "latestBaseline">,
  scope: string | null,
): Promise<AttestedWitnessRead> {
  try {
    const record = await store.latestBaseline(
      scope === null ? { kind: "platform" } : { kind: "tenant", tenantId: scope },
    );
    if (record === null) return { kind: "none" };
    return {
      kind: "attested",
      attested: {
        witnessSequence: record.report.truncation.checkpointSequence,
        tailSequence: record.report.truncation.tailSequence,
        verifiedAt: record.verifiedAt,
        payloadSha256: record.payloadSha256,
        chainEntryHash: record.chainEntryHash,
        chainSequenceNumber: record.chainSequenceNumber,
      },
    };
  } catch (err) {
    return {
      kind: "unreadable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Every verdict row this deployment stored for a scope, as the two digests that bind it to the
 * chain — the census both `verify-chain` and the hourly pass compare against the chain
 * (`stored-verdict-census.ts`, ADR-0491).
 *
 * It replaced a **count** (ADR-0481's review), which was right about the empty chain and silent about
 * a chain cut short: a row's existence proves the chain once held an entry, and its digest says
 * *which* one, so asking each row is strictly stronger and costs a read of the same rows.
 *
 * `unreadable` is its own answer rather than an empty census, for `attestedWitnessFrom`'s reason: a
 * census that did not happen is not a census of nothing. The catch lives here at the seam for the
 * same reason that one's does — an escaping throw on the hourly path is `outcome: "error"`, which is
 * no verdict, no finding and no page (ADR-0374).
 */
export async function storedVerdictCensusFrom(
  store: Pick<PostgresIntegrityVerdictStore, "chainClaims">,
  scope: string | null,
): Promise<StoredVerdictCensus> {
  try {
    const claims = await store.chainClaims(
      scope === null ? { kind: "platform" } : { kind: "tenant", tenantId: scope },
    );
    return { kind: "read", claims };
  } catch (err) {
    return { kind: "unreadable", detail: err instanceof Error ? err.message : String(err) };
  }
}

const DIGEST_RE = /^[0-9a-f]{64}$/;

/**
 * One row's binding, built **without** refusing the row: a row the contract refuses is not a reason
 * to stop reading the others, and its recorded digest is still a claim the chain can be asked about.
 * Only the three columns that bind a row to the chain are read — see `stored-verdict-census.ts` for
 * why the projection columns beside them are not.
 */
export function storedVerdictClaimOf(row: Record<string, unknown>): StoredVerdictClaim {
  const recorded = row["payload_sha256"];
  const parsed = StoredIntegrityReportSchema.safeParse(jsonOf(row["report"]));
  return {
    verdictId: typeof row["verdict_id"] === "string" ? row["verdict_id"] : null,
    recordedDigest: typeof recorded === "string" && DIGEST_RE.test(recorded) ? recorded : null,
    reportDigest: parsed.success ? integrityVerdictPayloadSha256(parsed.data) : null,
  };
}
