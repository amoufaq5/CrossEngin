import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  EINVOICE_DOCUMENT_KINDS,
  EINVOICE_DOCUMENT_STATUSES,
  EINVOICE_DOCUMENT_TYPES,
  EINVOICE_ENVIRONMENTS,
  EINVOICE_JURISDICTIONS,
  EINVOICE_UNIT_STATUSES,
  type EinvoiceDocument,
  type EinvoiceDocumentKind,
  type EinvoiceDocumentStatus,
  type EinvoiceDocumentType,
  type EinvoiceEnvironment,
  type EinvoiceJurisdiction,
  type EinvoiceMessage,
  type EinvoiceUnit,
  type EinvoiceUnitStatus,
  scalarText,
} from "./einvoice-model.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const UNIT_COLUMNS =
  "tenant_id, unit_id, jurisdiction, environment, status, endpoint, egs_serial, certificate, private_key_sealed," +
  " compliance_token_sealed, production_token_sealed, asp_credentials_sealed, last_icv, last_invoice_hash," +
  " created_by, created_at, updated_at";

const DOCUMENT_COLUMNS =
  "tenant_id, document_id, unit_id, source_id, source_number, document_kind, document_type, icv, document_uuid," +
  " previous_invoice_hash, invoice_hash, document_xml, authority_xml, qr, status, messages, attempts," +
  " last_attempt_at, last_failure, report_deadline_at, decided_at, created_by, created_at, authority_uuid," +
  " authority_long_id, submission_id";

interface EinvoiceUnitRow {
  readonly tenant_id: unknown;
  readonly unit_id: unknown;
  readonly jurisdiction: unknown;
  readonly environment: unknown;
  readonly status: unknown;
  readonly endpoint: unknown;
  readonly egs_serial: unknown;
  readonly certificate: unknown;
  readonly private_key_sealed: unknown;
  readonly compliance_token_sealed: unknown;
  readonly production_token_sealed: unknown;
  readonly asp_credentials_sealed: unknown;
  readonly last_icv: unknown;
  readonly last_invoice_hash: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

interface EinvoiceDocumentRow {
  readonly tenant_id: unknown;
  readonly document_id: unknown;
  readonly unit_id: unknown;
  readonly source_id: unknown;
  readonly source_number: unknown;
  readonly document_kind: unknown;
  readonly document_type: unknown;
  readonly icv: unknown;
  readonly document_uuid: unknown;
  readonly previous_invoice_hash: unknown;
  readonly invoice_hash: unknown;
  readonly document_xml: unknown;
  readonly authority_xml: unknown;
  readonly qr: unknown;
  readonly status: unknown;
  readonly messages: unknown;
  readonly attempts: unknown;
  readonly last_attempt_at: unknown;
  readonly last_failure: unknown;
  readonly report_deadline_at: unknown;
  readonly decided_at: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly authority_uuid: unknown;
  readonly authority_long_id: unknown;
  readonly submission_id: unknown;
}

/** A stored row this binary cannot read, named by the field and never by a value. */
export class EinvoiceRowUnreadable extends Error {
  constructor(
    readonly table: string,
    readonly field: string,
  ) {
    super(`meta.${table} row is unreadable at ${field}`);
    this.name = "EinvoiceRowUnreadable";
  }
}

function member<T extends string>(
  table: string,
  field: string,
  domain: readonly T[],
  value: unknown,
): T {
  if (typeof value === "string" && (domain as readonly string[]).includes(value)) return value as T;
  throw new EinvoiceRowUnreadable(table, field);
}

function text(table: string, field: string, value: unknown): string {
  if (typeof value === "string") return value;
  throw new EinvoiceRowUnreadable(table, field);
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function integer(table: string, field: string, value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n === "number" && Number.isSafeInteger(n)) return n;
  throw new EinvoiceRowUnreadable(table, field);
}

function optionalInstant(field: string, value: unknown): string | null {
  return value === null || value === undefined ? null : requireIsoInstant(value, field);
}

function messagesOf(value: unknown): readonly EinvoiceMessage[] {
  if (!Array.isArray(value)) throw new EinvoiceRowUnreadable("einvoice_documents", "messages");
  return value.map((m: unknown) => {
    const o = (m ?? {}) as Record<string, unknown>;
    const level =
      o["level"] === "error" || o["level"] === "warning" || o["level"] === "info"
        ? o["level"]
        : "info";
    return { level, code: scalarText(o["code"]), message: scalarText(o["message"]) };
  });
}

function rowToUnit(row: EinvoiceUnitRow): EinvoiceUnit {
  const t = "einvoice_units";
  return {
    tenantId: text(t, "tenant_id", row.tenant_id),
    unitId: text(t, "unit_id", row.unit_id),
    jurisdiction: member(t, "jurisdiction", EINVOICE_JURISDICTIONS, row.jurisdiction),
    environment: member(t, "environment", EINVOICE_ENVIRONMENTS, row.environment),
    status: member(t, "status", EINVOICE_UNIT_STATUSES, row.status),
    endpoint: text(t, "endpoint", row.endpoint),
    egsSerial: optionalText(row.egs_serial),
    certificate: optionalText(row.certificate),
    privateKeySealed: optionalText(row.private_key_sealed),
    complianceTokenSealed: optionalText(row.compliance_token_sealed),
    productionTokenSealed: optionalText(row.production_token_sealed),
    aspCredentialsSealed: optionalText(row.asp_credentials_sealed),
    lastIcv: integer(t, "last_icv", row.last_icv),
    lastInvoiceHash: text(t, "last_invoice_hash", row.last_invoice_hash),
    createdBy: optionalText(row.created_by),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
  };
}

function rowToDocument(row: EinvoiceDocumentRow): EinvoiceDocument {
  const t = "einvoice_documents";
  return {
    tenantId: text(t, "tenant_id", row.tenant_id),
    documentId: text(t, "document_id", row.document_id),
    unitId: text(t, "unit_id", row.unit_id),
    sourceId: text(t, "source_id", row.source_id),
    sourceNumber: text(t, "source_number", row.source_number),
    documentKind: member(t, "document_kind", EINVOICE_DOCUMENT_KINDS, row.document_kind),
    documentType: member(t, "document_type", EINVOICE_DOCUMENT_TYPES, row.document_type),
    icv: row.icv === null || row.icv === undefined ? null : integer(t, "icv", row.icv),
    documentUuid: text(t, "document_uuid", row.document_uuid),
    previousInvoiceHash: optionalText(row.previous_invoice_hash),
    invoiceHash: optionalText(row.invoice_hash),
    documentXml: text(t, "document_xml", row.document_xml),
    authorityXml: optionalText(row.authority_xml),
    qr: optionalText(row.qr),
    status: member(t, "status", EINVOICE_DOCUMENT_STATUSES, row.status),
    messages: messagesOf(row.messages),
    attempts: integer(t, "attempts", row.attempts),
    lastAttemptAt: optionalInstant("last_attempt_at", row.last_attempt_at),
    lastFailure: optionalText(row.last_failure),
    reportDeadlineAt: optionalInstant("report_deadline_at", row.report_deadline_at),
    decidedAt: optionalInstant("decided_at", row.decided_at),
    createdBy: optionalText(row.created_by),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    authorityUuid: optionalText(row.authority_uuid),
    authorityLongId: optionalText(row.authority_long_id),
    submissionId: optionalText(row.submission_id),
  };
}

/**
 * The statuses in which a document is no longer the invoice's e-invoice: an authority's refusal, and an
 * Egyptian document its issuer cancelled (ADR-0545). The partial unique index on (tenant, source) is
 * declared over the same set, so the store and the catalog cannot disagree about which row is live.
 */
export const EINVOICE_DEAD_STATUSES: readonly EinvoiceDocumentStatus[] = ["rejected", "cancelled"];
const LIVE = `status NOT IN (${EINVOICE_DEAD_STATUSES.map((s) => `'${s}'`).join(", ")})`;

/** What creating a unit writes. The chain starts at its genesis head, which the catalog defaults. */
export interface EinvoiceUnitInsert {
  readonly tenantId: string;
  readonly unitId: string;
  readonly jurisdiction: EinvoiceJurisdiction;
  readonly environment: EinvoiceEnvironment;
  readonly status: EinvoiceUnitStatus;
  readonly endpoint: string;
  readonly egsSerial: string | null;
  readonly privateKeySealed: string | null;
  readonly aspCredentialsSealed: string | null;
  readonly createdBy: string | null;
}

/** What onboarding changes on a unit as each certificate arrives. */
export interface EinvoiceUnitCredentialUpdate {
  readonly status: EinvoiceUnitStatus;
  readonly certificate: string | null;
  readonly complianceTokenSealed: string | null;
  readonly productionTokenSealed: string | null;
}

/**
 * What a renewal writes (ADR-0539): the new certificate, the key it was requested for and the new
 * production CSID. Never the status and never the chain head — a renewal changes the unit's identity
 * document, not its place in its own chain.
 */
export interface EinvoiceUnitRenewal {
  readonly certificate: string;
  readonly privateKeySealed: string;
  readonly productionTokenSealed: string;
}

/** What issuing one document writes. The status starts `pending`; counters and stamps are the store's. */
export interface EinvoiceDocumentInsert {
  readonly tenantId: string;
  readonly documentId: string;
  readonly unitId: string;
  readonly sourceId: string;
  readonly sourceNumber: string;
  readonly documentKind: EinvoiceDocumentKind;
  readonly documentType: EinvoiceDocumentType;
  readonly icv: number | null;
  readonly documentUuid: string;
  readonly previousInvoiceHash: string | null;
  readonly invoiceHash: string | null;
  readonly documentXml: string;
  readonly qr: string | null;
  readonly reportDeadlineAt: string | null;
  readonly createdBy: string | null;
}

/** What the chain callback answers: the document to store, and the head the unit moves to (if any). */
export interface ChainedIssue {
  readonly document: EinvoiceDocumentInsert;
  readonly nextHead: { readonly lastIcv: number; readonly lastInvoiceHash: string } | null;
}

/** What one submission attempt learned. `status` stays `pending` when the authority was not reached. */
export interface EinvoiceOutcome {
  readonly status: EinvoiceDocumentStatus;
  readonly messages: readonly EinvoiceMessage[];
  readonly authorityXml: string | null;
  readonly qr: string | null;
  readonly lastFailure: string | null;
}

/** The facts the send guard needs, read in the caller's own transaction. */
export interface EinvoiceGuardFacts {
  readonly activeUnit: boolean;
  /**
   * The active unit's jurisdiction, `null` when there is none (ADR-0550). Read so the guard can refuse
   * a UAE debit note when it is written rather than leave a draft no PINT AE document can carry.
   */
  readonly activeJurisdiction: EinvoiceJurisdiction | null;
  readonly live: Pick<EinvoiceDocument, "documentId" | "documentKind" | "status"> | null;
}

/** What the service needs of a store, so its tests can hold the rows in memory. */
/** What ETA answered when it accepted a document for validation (ADR-0545). */
export interface EtaAcceptance {
  readonly authorityUuid: string;
  readonly authorityLongId: string | null;
  readonly submissionId: string | null;
}

export type EinvoiceStorePort = Pick<
  PostgresEinvoiceStore,
  | "createUnit"
  | "getUnit"
  | "activeUnit"
  | "updateUnitCredentials"
  | "renewUnitCredentials"
  | "issueOnChain"
  | "liveDocument"
  | "documentsForSource"
  | "documentById"
  | "pendingDocuments"
  | "recordOutcome"
  | "recordEtaAcceptance"
  | "documentsAwaitingValidation"
>;

/**
 * `meta.einvoice_units` and `meta.einvoice_documents` (ADR-0530, ADR-0531).
 *
 * Every statement runs under the row's own tenant context: both tables' isolation policy is their only
 * arm, so the confined serving role could otherwise neither read nor write a row (ADR-0335's class).
 */
export class PostgresEinvoiceStore {
  private readonly conn: PgConnection;
  private readonly schema: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    conn: PgConnection,
    opts: { readonly schema?: string; readonly onUnreadable: UnreadableRowReporter },
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.schema = schema;
    this.onUnreadable = opts.onUnreadable;
  }

  private get units(): string {
    return `${this.schema}.einvoice_units`;
  }

  private get documents(): string {
    return `${this.schema}.einvoice_documents`;
  }

  async createUnit(unit: EinvoiceUnitInsert): Promise<EinvoiceUnit | null> {
    return withTenantContext(this.conn, unit.tenantId, async (tx) => {
      const result = await tx.query<EinvoiceUnitRow>(
        `INSERT INTO ${this.units} (tenant_id, unit_id, jurisdiction, environment, status, endpoint, egs_serial,` +
          ` private_key_sealed, asp_credentials_sealed, created_by)` +
          ` VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (tenant_id, unit_id) DO NOTHING` +
          ` RETURNING ${UNIT_COLUMNS}`,
        [
          unit.tenantId,
          unit.unitId,
          unit.jurisdiction,
          unit.environment,
          unit.status,
          unit.endpoint,
          unit.egsSerial,
          unit.privateKeySealed,
          unit.aspCredentialsSealed,
          unit.createdBy,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToUnit(row);
    });
  }

  async getUnit(tenantId: string, unitId: string): Promise<EinvoiceUnit | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<EinvoiceUnitRow>(
        `SELECT ${UNIT_COLUMNS} FROM ${this.units} WHERE tenant_id = $1 AND unit_id = $2`,
        [tenantId, unitId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToUnit(row);
    });
  }

  async activeUnit(tenantId: string): Promise<EinvoiceUnit | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<EinvoiceUnitRow>(
        `SELECT ${UNIT_COLUMNS} FROM ${this.units} WHERE tenant_id = $1 AND status = 'active'`,
        [tenantId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToUnit(row);
    });
  }

  async updateUnitCredentials(
    tenantId: string,
    unitId: string,
    update: EinvoiceUnitCredentialUpdate,
  ): Promise<EinvoiceUnit | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<EinvoiceUnitRow>(
        `UPDATE ${this.units} SET status = $3, certificate = $4, compliance_token_sealed = $5,` +
          ` production_token_sealed = $6, updated_at = now()` +
          ` WHERE tenant_id = $1 AND unit_id = $2 RETURNING ${UNIT_COLUMNS}`,
        [
          tenantId,
          unitId,
          update.status,
          update.certificate,
          update.complianceTokenSealed,
          update.productionTokenSealed,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToUnit(row);
    });
  }

  /**
   * Renews a unit's production credentials under the same row lock issuing takes (ADR-0539), so no
   * document is signed with the outgoing key while the renewal is in flight and none is signed with
   * the incoming one before its certificate is stored. `renew` runs inside the lock and may call the
   * authority; what it answers is written together with nothing else. `last_icv` and
   * `last_invoice_hash` are not touched, so the next document chains from the last one issued under
   * the previous certificate.
   */
  async renewUnitCredentials(
    tenantId: string,
    unitId: string,
    renew: (unit: EinvoiceUnit) => Promise<EinvoiceUnitRenewal>,
  ): Promise<EinvoiceUnit> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const locked = await tx.query<EinvoiceUnitRow>(
        `SELECT ${UNIT_COLUMNS} FROM ${this.units} WHERE tenant_id = $1 AND unit_id = $2 FOR UPDATE`,
        [tenantId, unitId],
      );
      const lockedRow = locked.rows[0];
      if (lockedRow === undefined) throw new Error(`e-invoicing unit ${unitId} does not exist`);
      const next = await renew(rowToUnit(lockedRow));
      const result = await tx.query<EinvoiceUnitRow>(
        `UPDATE ${this.units} SET certificate = $3, private_key_sealed = $4, production_token_sealed = $5,` +
          ` updated_at = now() WHERE tenant_id = $1 AND unit_id = $2 RETURNING ${UNIT_COLUMNS}`,
        [tenantId, unitId, next.certificate, next.privateKeySealed, next.productionTokenSealed],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("the renewal update returned no row");
      return rowToUnit(row);
    });
  }

  /**
   * Issues one document on a unit's chain. The unit row is locked `FOR UPDATE` for the whole
   * transaction, `build` is given the head it may chain from, and the document and the new head are
   * written together — so two invoices issued at once take two consecutive links rather than one link
   * twice, and a `build` that throws (a refused input, a failed validation) spends nothing: the head
   * does not move and no document exists.
   */
  async issueOnChain(
    tenantId: string,
    unitId: string,
    build: (unit: EinvoiceUnit, tx: PgConnection) => Promise<ChainedIssue>,
  ): Promise<EinvoiceDocument> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const locked = await tx.query<EinvoiceUnitRow>(
        `SELECT ${UNIT_COLUMNS} FROM ${this.units} WHERE tenant_id = $1 AND unit_id = $2 FOR UPDATE`,
        [tenantId, unitId],
      );
      const lockedRow = locked.rows[0];
      if (lockedRow === undefined) throw new Error(`e-invoicing unit ${unitId} does not exist`);
      const issue = await build(rowToUnit(lockedRow), tx);
      const doc = issue.document;
      const inserted = await tx.query<EinvoiceDocumentRow>(
        `INSERT INTO ${this.documents} (tenant_id, document_id, unit_id, source_id, source_number, document_kind,` +
          ` document_type, icv, document_uuid, previous_invoice_hash, invoice_hash, document_xml, qr,` +
          ` report_deadline_at, created_by, status)` +
          ` VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'pending')` +
          ` RETURNING ${DOCUMENT_COLUMNS}`,
        [
          doc.tenantId,
          doc.documentId,
          doc.unitId,
          doc.sourceId,
          doc.sourceNumber,
          doc.documentKind,
          doc.documentType,
          doc.icv,
          doc.documentUuid,
          doc.previousInvoiceHash,
          doc.invoiceHash,
          doc.documentXml,
          doc.qr,
          doc.reportDeadlineAt,
          doc.createdBy,
        ],
      );
      const head = issue.nextHead;
      if (head !== null) {
        await tx.query(
          `UPDATE ${this.units} SET last_icv = $3, last_invoice_hash = $4, updated_at = now()` +
            ` WHERE tenant_id = $1 AND unit_id = $2`,
          [tenantId, unitId, head.lastIcv, head.lastInvoiceHash],
        );
      }
      const row = inserted.rows[0];
      if (row === undefined) throw new Error("the document insert returned no row");
      return rowToDocument(row);
    });
  }

  /** The live (not rejected) document for an ERP record, or `null`. At most one exists. */
  async liveDocument(tenantId: string, sourceId: string): Promise<EinvoiceDocument | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<EinvoiceDocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM ${this.documents}` +
          ` WHERE tenant_id = $1 AND source_id = $2 AND ${LIVE}`,
        [tenantId, sourceId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToDocument(row);
    });
  }

  /** Every document issued for an ERP record, newest first — rejected ones included, as history. */
  async documentsForSource(
    tenantId: string,
    sourceId: string,
  ): Promise<readonly EinvoiceDocument[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<EinvoiceDocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM ${this.documents} WHERE tenant_id = $1 AND source_id = $2` +
          ` ORDER BY created_at DESC, document_id DESC LIMIT 50`,
        [tenantId, sourceId],
      ),
    );
    return readRows(
      result.rows,
      rowToDocument,
      (r) => textIdentity(r, "document_id"),
      this.onUnreadable,
    );
  }

  async documentById(tenantId: string, documentId: string): Promise<EinvoiceDocument | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<EinvoiceDocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM ${this.documents} WHERE tenant_id = $1 AND document_id = $2`,
        [tenantId, documentId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToDocument(row);
    });
  }

  /** The tenant's documents still waiting for their authority, oldest first. */
  async pendingDocuments(tenantId: string, limit: number): Promise<readonly EinvoiceDocument[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<EinvoiceDocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM ${this.documents} WHERE tenant_id = $1 AND status = 'pending'` +
          ` ORDER BY created_at ASC, document_id ASC LIMIT $2`,
        [tenantId, limit],
      ),
    );
    return readRows(
      result.rows,
      rowToDocument,
      (r) => textIdentity(r, "document_id"),
      this.onUnreadable,
    );
  }

  /**
   * Records one submission attempt. Guarded on `status = 'pending'`, so two workers answering the same
   * document cannot both decide it, and a decided document is never re-decided; `null` means it was no
   * longer pending.
   */
  async recordOutcome(
    tenantId: string,
    documentId: string,
    outcome: EinvoiceOutcome,
    from: EinvoiceDocumentStatus = "pending",
  ): Promise<EinvoiceDocument | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // `from` is the status the caller read: `pending` for a submission, `submitted` for an Egyptian
      // document's validation result, `valid` for its cancellation (ADR-0545). A document that moved
      // since is not re-decided. A status that is still undecided keeps `decided_at` empty.
      const result = await tx.query<EinvoiceDocumentRow>(
        `UPDATE ${this.documents} SET status = $3, messages = $4::jsonb, authority_xml = COALESCE($5, authority_xml),` +
          ` qr = COALESCE($6, qr), last_failure = $7, attempts = attempts + 1, last_attempt_at = now(),` +
          ` decided_at = CASE WHEN $3 IN ('pending', 'submitted') THEN NULL ELSE now() END` +
          ` WHERE tenant_id = $1 AND document_id = $2 AND status = $8 RETURNING ${DOCUMENT_COLUMNS}`,
        [
          tenantId,
          documentId,
          outcome.status,
          JSON.stringify(outcome.messages),
          outcome.authorityXml,
          outcome.qr,
          outcome.lastFailure,
          from,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToDocument(row);
    });
  }

  /**
   * Records that ETA accepted a pending Egyptian document for validation (ADR-0545): its UUID, long ID
   * and submission ID, and the status `submitted`. Guarded on `pending` as {@link recordOutcome} is.
   */
  async recordEtaAcceptance(
    tenantId: string,
    documentId: string,
    accepted: EtaAcceptance,
  ): Promise<EinvoiceDocument | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<EinvoiceDocumentRow>(
        `UPDATE ${this.documents} SET status = 'submitted', authority_uuid = $3, authority_long_id = $4,` +
          ` submission_id = $5, last_failure = NULL, attempts = attempts + 1, last_attempt_at = now()` +
          ` WHERE tenant_id = $1 AND document_id = $2 AND status = 'pending' RETURNING ${DOCUMENT_COLUMNS}`,
        [
          tenantId,
          documentId,
          accepted.authorityUuid,
          accepted.authorityLongId,
          accepted.submissionId,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToDocument(row);
    });
  }

  /** The tenant's Egyptian documents ETA is still validating, oldest first (ADR-0545). */
  async documentsAwaitingValidation(
    tenantId: string,
    limit: number,
  ): Promise<readonly EinvoiceDocument[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<EinvoiceDocumentRow>(
        `SELECT ${DOCUMENT_COLUMNS} FROM ${this.documents} WHERE tenant_id = $1 AND status = 'submitted'` +
          ` ORDER BY created_at ASC, document_id ASC LIMIT $2`,
        [tenantId, limit],
      ),
    );
    return readRows(
      result.rows,
      rowToDocument,
      (r) => textIdentity(r, "document_id"),
      this.onUnreadable,
    );
  }

  /**
   * What the send guard needs (ADR-0530), read on `tx` when the guard runs inside the write's own
   * transaction — which already carries the tenant's context, and must be the connection used, or a
   * second pooled connection is taken while the first is held (ADR-0422's deadlock) — and on a fresh
   * tenant-scoped transaction otherwise.
   */
  async guardFacts(
    tenantId: string,
    sourceId: string | null,
    tx: PgConnection | undefined,
  ): Promise<EinvoiceGuardFacts> {
    const read = async (c: PgConnection): Promise<EinvoiceGuardFacts> => {
      if (tx !== undefined) await setTenantContextWithin(c, tenantId);
      const unit = await c.query<{ readonly unit_id: unknown; readonly jurisdiction: unknown }>(
        `SELECT unit_id, jurisdiction FROM ${this.units} WHERE tenant_id = $1 AND status = 'active'`,
        [tenantId],
      );
      const unitRow = unit.rows[0];
      const activeJurisdiction =
        unitRow === undefined
          ? null
          : member<EinvoiceJurisdiction>(
              "einvoice_units",
              "jurisdiction",
              EINVOICE_JURISDICTIONS,
              unitRow.jurisdiction,
            );
      if (sourceId === null)
        return { activeUnit: unitRow !== undefined, activeJurisdiction, live: null };
      const doc = await c.query<{
        readonly document_id: unknown;
        readonly document_kind: unknown;
        readonly status: unknown;
      }>(
        `SELECT document_id, document_kind, status FROM ${this.documents}` +
          ` WHERE tenant_id = $1 AND source_id = $2 AND ${LIVE}`,
        [tenantId, sourceId],
      );
      const row = doc.rows[0];
      return {
        activeUnit: unitRow !== undefined,
        activeJurisdiction,
        live:
          row === undefined
            ? null
            : {
                documentId: text("einvoice_documents", "document_id", row.document_id),
                documentKind: member(
                  "einvoice_documents",
                  "document_kind",
                  EINVOICE_DOCUMENT_KINDS,
                  row.document_kind,
                ),
                status: member<EinvoiceDocumentStatus>(
                  "einvoice_documents",
                  "status",
                  EINVOICE_DOCUMENT_STATUSES,
                  row.status,
                ),
              },
      };
    };
    return tx !== undefined ? read(tx) : withTenantContext(this.conn, tenantId, read);
  }
}
