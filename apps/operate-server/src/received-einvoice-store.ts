import { randomBytes } from "node:crypto";

import {
  RECEIVED_EINVOICE_DOCUMENT_TYPES,
  RECEIVED_EINVOICE_FORMATS,
  RECEIVED_EINVOICE_MEDIA_TYPES,
  type ReceivedEinvoiceCheck,
  type ReceivedEinvoiceDocumentType,
  type ReceivedEinvoiceFormat,
  type ReceivedEinvoiceMediaType,
} from "@crossengin/einvoicing";
import { requireIsoInstant, type PgConnection } from "@crossengin/kernel-pg";
import type { ReceivedEinvoiceKey, ReceivedEinvoiceRecordRef } from "@crossengin/operate-runtime";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * `meta.received_einvoices` (ADR-0577): the original of each supplier e-invoice this tenant recorded as
 * a bill. Every statement names its tenant and runs under that tenant's own context, because the
 * table's only arm is the isolation policy (ADR-0333's rule). The insert runs **inside the bill's own
 * transaction** — `insertWithin` takes it — so a bill recorded from an e-invoice and its original
 * commit or roll back together, and the unique index on the supplier's document is what refuses the
 * second of two concurrent submissions of one document.
 */

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const SUMMARY_COLUMNS =
  "received_id, document_format, document_type, supplier_tax_id, supplier_name, document_number, document_uuid," +
  " issue_date, currency, content_sha256, content_media_type, checks, bill_id, received_by, received_at";

export interface ReceivedEinvoiceInsert {
  readonly tenantId: string;
  readonly receivedId: string;
  readonly documentFormat: ReceivedEinvoiceFormat;
  readonly documentType: ReceivedEinvoiceDocumentType;
  readonly supplierTaxId: string;
  readonly supplierName: string | null;
  readonly documentNumber: string;
  readonly documentUuid: string | null;
  readonly issueDate: string;
  readonly currency: string;
  readonly contentSha256: string;
  readonly content: string;
  readonly contentMediaType: ReceivedEinvoiceMediaType;
  readonly checks: readonly ReceivedEinvoiceCheck[];
  readonly billId: string;
  readonly receivedBy: string;
}

export interface ReceivedEinvoiceRecord {
  readonly receivedId: string;
  readonly documentFormat: ReceivedEinvoiceFormat;
  readonly documentType: ReceivedEinvoiceDocumentType;
  readonly supplierTaxId: string;
  readonly supplierName: string | null;
  readonly documentNumber: string;
  readonly documentUuid: string | null;
  readonly issueDate: string;
  readonly currency: string;
  readonly contentSha256: string;
  readonly contentMediaType: ReceivedEinvoiceMediaType;
  readonly checks: readonly ReceivedEinvoiceCheck[];
  readonly billId: string;
  readonly receivedBy: string;
  readonly receivedAt: string;
}

/** The second submission of one supplier document, refused by the unique index inside the bill's transaction. */
export class ReceivedEinvoiceDuplicate extends Error {
  constructor() {
    super("this supplier document was already recorded");
    this.name = "ReceivedEinvoiceDuplicate";
  }
}

export function newReceivedEinvoiceId(): string {
  return `rein_${randomBytes(16).toString("hex")}`;
}

export interface ReceivedEinvoiceStorePort {
  find(tenantId: string, key: ReceivedEinvoiceKey): Promise<ReceivedEinvoiceRecordRef | null>;
  forBill(tenantId: string, billId: string): Promise<ReceivedEinvoiceRecord | null>;
  byId(
    tenantId: string,
    receivedId: string,
  ): Promise<(ReceivedEinvoiceRecord & { readonly content: string }) | null>;
  /** Inserts on `tx` (the bill's own transaction) when given, else on a transaction of its own. */
  insertWithin(tx: PgConnection | undefined, row: ReceivedEinvoiceInsert): Promise<void>;
}

interface Row {
  readonly received_id: unknown;
  readonly document_format: unknown;
  readonly document_type: unknown;
  readonly supplier_tax_id: unknown;
  readonly supplier_name: unknown;
  readonly document_number: unknown;
  readonly document_uuid: unknown;
  readonly issue_date: unknown;
  readonly currency: unknown;
  readonly content_sha256: unknown;
  readonly content_media_type: unknown;
  readonly checks: unknown;
  readonly bill_id: unknown;
  readonly received_by: unknown;
  readonly received_at: unknown;
  readonly content?: unknown;
}

function text(row: Row, column: keyof Row): string {
  const v = row[column];
  if (typeof v !== "string" || v.length === 0)
    throw new Error(`received_einvoices.${String(column)} is not text`);
  return v;
}

function textOrNull(row: Row, column: keyof Row): string | null {
  const v = row[column];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function member<T extends string>(column: string, domain: readonly T[], value: unknown): T {
  if (typeof value === "string" && (domain as readonly string[]).includes(value)) return value as T;
  throw new Error(`received_einvoices.${column} holds a value this binary does not know`);
}

function rowToRecord(row: Row): ReceivedEinvoiceRecord {
  return {
    receivedId: text(row, "received_id"),
    documentFormat: member("document_format", RECEIVED_EINVOICE_FORMATS, row.document_format),
    documentType: member("document_type", RECEIVED_EINVOICE_DOCUMENT_TYPES, row.document_type),
    supplierTaxId: text(row, "supplier_tax_id"),
    supplierName: textOrNull(row, "supplier_name"),
    documentNumber: text(row, "document_number"),
    documentUuid: textOrNull(row, "document_uuid"),
    issueDate: text(row, "issue_date"),
    currency: text(row, "currency"),
    contentSha256: text(row, "content_sha256"),
    contentMediaType: member(
      "content_media_type",
      RECEIVED_EINVOICE_MEDIA_TYPES,
      row.content_media_type,
    ),
    checks: Array.isArray(row.checks) ? (row.checks as ReceivedEinvoiceCheck[]) : [],
    billId: text(row, "bill_id"),
    receivedBy: text(row, "received_by"),
    receivedAt: requireIsoInstant(row.received_at, "received_einvoices.received_at"),
  };
}

export class PostgresReceivedEinvoiceStore implements ReceivedEinvoiceStorePort {
  private readonly conn: PgConnection;
  private readonly schema: string;

  constructor(conn: PgConnection, opts: { readonly schema?: string } = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.schema = schema;
  }

  private get table(): string {
    return `${this.schema}.received_einvoices`;
  }

  async find(
    tenantId: string,
    key: ReceivedEinvoiceKey,
  ): Promise<ReceivedEinvoiceRecordRef | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<{ readonly received_id: unknown; readonly bill_id: unknown }>(
        `SELECT received_id, bill_id FROM ${this.table}` +
          ` WHERE tenant_id = $1 AND document_format = $2 AND supplier_tax_id = $3 AND document_type = $4 AND document_number = $5`,
        [tenantId, key.documentFormat, key.supplierTaxId, key.documentType, key.documentNumber],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      return { receivedId: String(row.received_id), billId: String(row.bill_id) };
    });
  }

  async forBill(tenantId: string, billId: string): Promise<ReceivedEinvoiceRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<Row>(
        `SELECT ${SUMMARY_COLUMNS} FROM ${this.table} WHERE tenant_id = $1 AND bill_id = $2 ORDER BY received_at, received_id LIMIT 1`,
        [tenantId, billId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToRecord(row);
    });
  }

  async byId(
    tenantId: string,
    receivedId: string,
  ): Promise<(ReceivedEinvoiceRecord & { readonly content: string }) | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<Row>(
        `SELECT ${SUMMARY_COLUMNS}, content FROM ${this.table} WHERE tenant_id = $1 AND received_id = $2`,
        [tenantId, receivedId],
      );
      const row = result.rows[0];
      return row === undefined ? null : { ...rowToRecord(row), content: text(row, "content") };
    });
  }

  async insertWithin(tx: PgConnection | undefined, row: ReceivedEinvoiceInsert): Promise<void> {
    const insert = async (c: PgConnection): Promise<void> => {
      // Within the bill's transaction the tenant's context is already set; set again so this statement
      // never depends on which handler opened it (`setTenantContextWithin` is transaction-local).
      if (tx !== undefined) await setTenantContextWithin(c, row.tenantId);
      try {
        await c.query(
          `INSERT INTO ${this.table} (tenant_id, received_id, document_format, document_type, supplier_tax_id, supplier_name,` +
            ` document_number, document_uuid, issue_date, currency, content_sha256, content, content_media_type, checks, bill_id,` +
            ` received_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16)`,
          [
            row.tenantId,
            row.receivedId,
            row.documentFormat,
            row.documentType,
            row.supplierTaxId,
            row.supplierName,
            row.documentNumber,
            row.documentUuid,
            row.issueDate,
            row.currency,
            row.contentSha256,
            row.content,
            row.contentMediaType,
            JSON.stringify(row.checks),
            row.billId,
            row.receivedBy,
          ],
        );
      } catch (err) {
        if ((err as { readonly code?: unknown }).code === "23505")
          throw new ReceivedEinvoiceDuplicate();
        throw err;
      }
    };
    if (tx !== undefined) return insert(tx);
    return withTenantContext(this.conn, row.tenantId, insert);
  }
}
