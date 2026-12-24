import {
  SubjectAccessRequestSchema,
  UNANSWERED_SUBJECT_ACCESS_STATUSES,
  type SubjectAccessRequest,
  type SubjectAccessStatus,
} from "@crossengin/data-lineage";
import {
  isoInstant,
  readRowsWithUnreadable,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRow,
} from "@crossengin/kernel-pg";
import type {
  SubjectAccessRequestChange,
  SubjectAccessRequestExtension,
  SubjectAccessRequestStore,
  SubjectAccessRequestSubmission,
} from "@crossengin/operate-runtime";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * `meta.subject_access_requests` — the first writer the table has had (ADR-0595).
 *
 * Every statement runs under the request's own tenant context, because the table's isolation policy
 * is its only permissive arm: as the confined serving role a bare statement would see no row and
 * write none (ADR-0335's finding for `meta.gdpr_deletion_requests`, which this store must not repeat).
 * Every write also names the tenant in its own predicate, beside RLS rather than instead of it, so an
 * owner connection — which bypasses RLS — is confined too (ADR-0331).
 *
 * Every write re-asserts the state it was decided from in its predicate and answers `null` when that
 * state no longer holds, so two acts racing for one request cannot both land: the row is the lock
 * (ADR-0321). Verification additionally re-asserts four-eyes there, so the route's check is not the
 * only thing between a submitter and verifying their own request.
 *
 * The table carries no `DELETE` arm for a tenant (`tenantUndeletableRecord`): a tenant cannot destroy
 * the record of a request it owed an answer to, and nothing here issues one.
 */

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const COLUMNS = `request_id, tenant_id::text AS tenant_id, subject_id::text AS subject_id, subject_entity, subject_field,
  subject_identifier_digest, digest_key_version, legal_basis, status, submitted_at, submitted_by, submitted_by_contact,
  deadline_at, deadline_extended_at, deadline_extended_by, deadline_extension_reason, verified_at, verified_by,
  in_progress_at, completed_at, completed_by, rejected_at, rejected_by, rejected_reason, deferred_until,
  deferral_reason, requested_format, include_derived_data, node_count, edge_count, bytes_produced, bundle_sha256,
  bundle_storage_uri, bundle_encryption_key_fingerprint, delivered_at, download_count, max_downloads, notes`;

interface SubjectAccessRequestRow {
  readonly request_id: string;
  readonly tenant_id: string;
  readonly subject_id: string | null;
  readonly subject_entity: string | null;
  readonly subject_field: string | null;
  readonly subject_identifier_digest: string | null;
  readonly digest_key_version: number | null;
  readonly legal_basis: string;
  readonly status: string;
  readonly submitted_at: unknown;
  readonly submitted_by: string | null;
  readonly submitted_by_contact: string | null;
  readonly deadline_at: unknown;
  readonly deadline_extended_at: unknown;
  readonly deadline_extended_by: string | null;
  readonly deadline_extension_reason: string | null;
  readonly verified_at: unknown;
  readonly verified_by: string | null;
  readonly in_progress_at: unknown;
  readonly completed_at: unknown;
  readonly completed_by: string | null;
  readonly rejected_at: unknown;
  readonly rejected_by: string | null;
  readonly rejected_reason: string | null;
  readonly deferred_until: unknown;
  readonly deferral_reason: string | null;
  readonly requested_format: string;
  readonly include_derived_data: boolean;
  readonly node_count: number;
  readonly edge_count: number;
  readonly bytes_produced: string | number | null;
  readonly bundle_sha256: string | null;
  readonly bundle_storage_uri: string | null;
  readonly bundle_encryption_key_fingerprint: string | null;
  readonly delivered_at: unknown;
  readonly download_count: number;
  readonly max_downloads: number;
  readonly notes: string | null;
}

/**
 * A row as the contract, parsed — so a row edited into a state the contract forbids is refused on
 * read rather than served (ADR-0289), and the four-eyes and deadline clauses are checked on every
 * read, not only on write.
 */
function rowToRequest(row: SubjectAccessRequestRow): SubjectAccessRequest {
  return SubjectAccessRequestSchema.parse({
    id: row.request_id,
    tenantId: row.tenant_id,
    subjectId: row.subject_id,
    subjectEntity: row.subject_entity,
    subjectField: row.subject_field,
    // CHAR(64): padded only if short, which the column's CHECK refuses; trimmed for the contract.
    subjectIdentifierDigest: row.subject_identifier_digest?.trim() ?? null,
    digestKeyVersion: row.digest_key_version,
    legalBasis: row.legal_basis,
    status: row.status,
    submittedAt: requireIsoInstant(row.submitted_at, "submitted_at"),
    submittedBy: row.submitted_by,
    submittedByContact: row.submitted_by_contact,
    deadlineAt: requireIsoInstant(row.deadline_at, "deadline_at"),
    deadlineExtendedAt: isoInstant(row.deadline_extended_at),
    deadlineExtendedBy: row.deadline_extended_by,
    deadlineExtensionReason: row.deadline_extension_reason,
    verifiedAt: isoInstant(row.verified_at),
    verifiedBy: row.verified_by,
    inProgressAt: isoInstant(row.in_progress_at),
    completedAt: isoInstant(row.completed_at),
    completedBy: row.completed_by,
    rejectedAt: isoInstant(row.rejected_at),
    rejectedBy: row.rejected_by,
    rejectedReason: row.rejected_reason,
    deferredUntil: isoInstant(row.deferred_until),
    deferralReason: row.deferral_reason,
    requestedFormat: row.requested_format,
    includeDerivedData: row.include_derived_data,
    nodeCount: row.node_count,
    edgeCount: row.edge_count,
    // BIGINT arrives as a string from node-postgres (ADR-0331).
    bytesProduced: row.bytes_produced === null ? null : Number(row.bytes_produced),
    bundleSha256: row.bundle_sha256?.trim() ?? null,
    bundleStorageUri: row.bundle_storage_uri,
    bundleEncryptionKeyFingerprint: row.bundle_encryption_key_fingerprint?.trim() ?? null,
    deliveredAt: isoInstant(row.delivered_at),
    downloadCount: row.download_count,
    maxDownloads: row.max_downloads,
    ...(row.notes !== null ? { notes: row.notes } : {}),
  });
}

/** A page of requests, with the rows the contract refused counted rather than dropped (ADR-0373). */
export interface SubjectAccessRequestPage {
  readonly records: readonly SubjectAccessRequest[];
  readonly unreadable: readonly UnreadableRow[];
}

export class PostgresSubjectAccessRequestStore implements SubjectAccessRequestStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    options: { readonly schema?: string } = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `"${schema}"."subject_access_requests"`;
  }

  async submit(input: SubjectAccessRequestSubmission): Promise<SubjectAccessRequest> {
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      const res = await tx.query<SubjectAccessRequestRow>(
        `INSERT INTO ${this.table}
           (request_id, tenant_id, legal_basis, status, subject_entity, subject_field, subject_identifier_digest,
            digest_key_version, submitted_at, submitted_by, deadline_at, requested_format, notes)
         VALUES ($1, $2::uuid, $3, 'submitted', $4, $5, $6, $7, $8::timestamptz, $9, $10::timestamptz, 'json', $11)
         RETURNING ${COLUMNS}`,
        [
          input.requestId,
          input.tenantId,
          input.legalBasis,
          input.subjectEntity,
          input.subjectField,
          input.subjectIdentifierDigest,
          input.digestKeyVersion,
          input.submittedAt,
          input.submittedBy,
          input.deadlineAt,
          input.notes ?? null,
        ],
      );
      const row = res.rows[0];
      if (row === undefined) throw new Error("subject access request insert returned no row");
      return rowToRequest(row);
    });
  }

  async read(tenantId: string, requestId: string): Promise<SubjectAccessRequest | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectAccessRequestRow>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid AND request_id = $2`,
        [tenantId, requestId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToRequest(row);
    });
  }

  async list(
    tenantId: string,
    opts: { readonly statuses: readonly SubjectAccessStatus[] | null; readonly limit: number },
  ): Promise<{ readonly records: readonly SubjectAccessRequest[]; readonly unreadable: number }> {
    const page = await this.page(tenantId, opts.statuses, opts.limit, "submitted_at DESC, request_id DESC");
    return { records: page.records, unreadable: page.unreadable.length };
  }

  /**
   * The requests still waiting on an answer, nearest deadline first — the sweep's read. A refused row
   * is returned beside the records (ADR-0373's verifier arm): a request the sweep cannot read is a
   * request whose deadline it cannot assess, which is a finding and not an absence.
   */
  async unanswered(
    tenantId: string,
    statuses: readonly SubjectAccessStatus[],
    limit: number,
  ): Promise<SubjectAccessRequestPage> {
    return this.page(tenantId, statuses, limit, "deadline_at ASC, request_id ASC");
  }

  /**
   * Answers recorded after the deadline (Art. 12(3), and Art. 12(4) for a refusal), newest first —
   * a comparison between two stored columns, so the finding is a property of the rows and not of
   * when anyone asks.
   */
  async answeredLate(tenantId: string, limit: number): Promise<SubjectAccessRequestPage> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectAccessRequestRow>(
        `SELECT ${COLUMNS} FROM ${this.table}
          WHERE tenant_id = $1::uuid
            AND ((status = 'complete' AND completed_at > deadline_at)
              OR (status = 'rejected' AND rejected_at > deadline_at))
          ORDER BY coalesce(completed_at, rejected_at) DESC, request_id DESC
          LIMIT $2`,
        [tenantId, limit],
      );
      return readRowsWithUnreadable(res.rows, rowToRequest, (r) => textIdentity(r, "request_id"));
    });
  }

  private async page(
    tenantId: string,
    statuses: readonly SubjectAccessStatus[] | null,
    limit: number,
    order: "submitted_at DESC, request_id DESC" | "deadline_at ASC, request_id ASC",
  ): Promise<SubjectAccessRequestPage> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectAccessRequestRow>(
        `SELECT ${COLUMNS} FROM ${this.table}
          WHERE tenant_id = $1::uuid AND ($2::text[] IS NULL OR status = ANY($2::text[]))
          ORDER BY ${order}
          LIMIT $3`,
        [tenantId, statuses === null ? null : [...statuses], limit],
      );
      return readRowsWithUnreadable(res.rows, rowToRequest, (r) => textIdentity(r, "request_id"));
    });
  }

  async transition(
    tenantId: string,
    requestId: string,
    from: readonly SubjectAccessStatus[],
    change: SubjectAccessRequestChange,
  ): Promise<SubjectAccessRequest | null> {
    return withTenantContext(this.conn, tenantId, (tx) => this.transitionOn(tx, tenantId, requestId, from, change));
  }

  /**
   * The same move inside a transaction the caller already holds — a person's erasure (ADR-0615), which
   * moves the request to `complete` in the transaction that erased the records and stored the proof, so
   * the three commit together or not at all. The tenant context is set here because it is a fact about
   * the row, not something the caller is trusted to have set.
   */
  async transitionWithin(
    tx: PgConnection,
    tenantId: string,
    requestId: string,
    from: readonly SubjectAccessStatus[],
    change: SubjectAccessRequestChange,
  ): Promise<SubjectAccessRequest | null> {
    await setTenantContextWithin(tx, tenantId);
    return this.transitionOn(tx, tenantId, requestId, from, change);
  }

  private async transitionOn(
    tx: PgConnection,
    tenantId: string,
    requestId: string,
    from: readonly SubjectAccessStatus[],
    change: SubjectAccessRequestChange,
  ): Promise<SubjectAccessRequest | null> {
    {
      let res: { readonly rows: readonly SubjectAccessRequestRow[] };
      switch (change.to) {
        case "verified":
          res = await tx.query<SubjectAccessRequestRow>(
            `UPDATE ${this.table}
                SET status = 'verified', verified_at = $4::timestamptz, verified_by = $5
              WHERE tenant_id = $1::uuid AND request_id = $2 AND status = ANY($3::text[])
                AND submitted_by IS DISTINCT FROM $5
              RETURNING ${COLUMNS}`,
            [tenantId, requestId, [...from], change.verifiedAt, change.verifiedBy],
          );
          break;
        case "complete":
          res = await tx.query<SubjectAccessRequestRow>(
            `UPDATE ${this.table}
                SET status = 'complete', completed_at = $4::timestamptz, completed_by = $5, bundle_sha256 = $6
              WHERE tenant_id = $1::uuid AND request_id = $2 AND status = ANY($3::text[])
              RETURNING ${COLUMNS}`,
            [tenantId, requestId, [...from], change.completedAt, change.completedBy, change.bundleSha256],
          );
          break;
        case "partial_complete":
          res = await tx.query<SubjectAccessRequestRow>(
            `UPDATE ${this.table}
                SET status = 'partial_complete', bundle_sha256 = $4
              WHERE tenant_id = $1::uuid AND request_id = $2 AND status = ANY($3::text[])
              RETURNING ${COLUMNS}`,
            [tenantId, requestId, [...from], change.bundleSha256],
          );
          break;
        case "rejected":
          res = await tx.query<SubjectAccessRequestRow>(
            `UPDATE ${this.table}
                SET status = 'rejected', rejected_at = $4::timestamptz, rejected_by = $5, rejected_reason = $6
              WHERE tenant_id = $1::uuid AND request_id = $2 AND status = ANY($3::text[])
              RETURNING ${COLUMNS}`,
            [tenantId, requestId, [...from], change.rejectedAt, change.rejectedBy, change.rejectedReason],
          );
          break;
      }
      const row = res.rows[0];
      return row === undefined ? null : rowToRequest(row);
    }
  }

  async extend(
    tenantId: string,
    requestId: string,
    extension: SubjectAccessRequestExtension,
  ): Promise<SubjectAccessRequest | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // Once, still unanswered, and against the deadline the plan read: the three facts the plan
      // decided from, re-asserted where the write happens.
      const res = await tx.query<SubjectAccessRequestRow>(
        `UPDATE ${this.table}
            SET deadline_at = $3::timestamptz, deadline_extended_at = $4::timestamptz,
                deadline_extended_by = $5, deadline_extension_reason = $6
          WHERE tenant_id = $1::uuid AND request_id = $2
            AND deadline_extended_at IS NULL
            AND status = ANY($8::text[])
            AND deadline_at = $7::timestamptz
          RETURNING ${COLUMNS}`,
        [
          tenantId,
          requestId,
          extension.deadlineAt,
          extension.deadlineExtendedAt,
          extension.deadlineExtendedBy,
          extension.deadlineExtensionReason,
          extension.expectedDeadlineAt,
          [...UNANSWERED_SUBJECT_ACCESS_STATUSES],
        ],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToRequest(row);
    });
  }
}
