import { FILE_STATUSES, type FileStatus } from "@crossengin/files";
import type { DataClass } from "@crossengin/jobs";
import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * `meta.files` — the metadata row behind every uploaded object (ADR-0487).
 *
 * The table was catalogued in Phase 1 and written by nothing; this is its first store. Every
 * statement runs under the row's own tenant context, because the table's one policy is the
 * `ALL`-scope isolation arm, so a bare statement as the serving role would match no row and an
 * insert would be refused `42501` (ADR-0333's class, which a fake connection cannot see).
 *
 * The row carries the object's key and the store keeps it to itself: no route answers a storage
 * key, because the key's layout is the deployment's and a client that learned it could only use it
 * to address an object it already holds a URL for.
 */

export interface StoredFile {
  readonly id: string;
  readonly tenantId: string;
  readonly storageKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly checksumSha256: string | null;
  readonly status: FileStatus;
  readonly uploadedBy: string;
  readonly uploadedAt: string;
  readonly ownerEntity: string;
  readonly ownerField: string;
}

/** What an upload request inserts. The status is the statement's own literal, `uploading`. */
export interface NewFile {
  readonly id: string;
  readonly tenantId: string;
  readonly storageKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly checksumSha256: string | null;
  readonly uploadedBy: string;
  readonly dataClass: DataClass;
  readonly region: string;
  readonly ownerEntity: string;
  readonly ownerField: string;
}

interface FileRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly storage_key: string;
  readonly filename: string;
  readonly mime_type: string;
  readonly size_bytes: string | number;
  readonly checksum_sha256: string | null;
  readonly status: string;
  readonly uploaded_by: string;
  readonly uploaded_at: unknown;
  readonly owner_entity: string;
  readonly owner_field: string;
}

const COLUMNS =
  "id, tenant_id, storage_key, filename, mime_type, size_bytes, checksum_sha256, status," +
  " uploaded_by, uploaded_at, owner_entity, owner_field";

/** Parses a row, throwing on a value this binary cannot represent (ADR-0289). */
function rowToFile(row: FileRow): StoredFile {
  const size = typeof row.size_bytes === "number" ? row.size_bytes : Number(row.size_bytes);
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error("size_bytes is not a non-negative integer");
  if (!(FILE_STATUSES as readonly string[]).includes(row.status))
    throw new Error("status is not a file status");
  return {
    id: row.id,
    tenantId: row.tenant_id,
    storageKey: row.storage_key,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: size,
    // CHAR(64) comes back padded to its width only when shorter, which a hex digest never is.
    checksumSha256: row.checksum_sha256,
    status: row.status as FileStatus,
    uploadedBy: row.uploaded_by,
    uploadedAt: requireIsoInstant(row.uploaded_at, "uploaded_at"),
    ownerEntity: row.owner_entity,
    ownerField: row.owner_field,
  };
}

export interface FileStoreOptions {
  readonly schema?: string;
  /**
   * Where a row the contract refuses is reported. A list or a reference check drops it and goes
   * on; a reference to a dropped row then reads as absent, which refuses the write.
   */
  readonly onUnreadable: UnreadableRowReporter;
}

export interface ErasureTally {
  /** Files counted toward an erasure's figure. */
  readonly fileCount: number;
  readonly storageBytes: number;
}

export class PostgresFileStore {
  private readonly table: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    private readonly conn: PgConnection,
    options: FileStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    this.table = `${schema}.files`;
    this.onUnreadable = options.onUnreadable;
  }

  async insert(file: NewFile): Promise<StoredFile> {
    return withTenantContext(this.conn, file.tenantId, async (tx) => {
      const res = await tx.query<FileRow>(
        `INSERT INTO ${this.table} (id, tenant_id, storage_key, filename, mime_type, size_bytes,` +
          ` checksum_sha256, status, uploaded_by, data_class, region, owner_entity, owner_field)` +
          ` VALUES ($1, $2, $3, $4, $5, $6, $7, 'uploading', $8, $9, $10, $11, $12)` +
          ` RETURNING ${COLUMNS}`,
        [
          file.id,
          file.tenantId,
          file.storageKey,
          file.filename,
          file.mimeType,
          file.sizeBytes,
          file.checksumSha256,
          file.uploadedBy,
          file.dataClass,
          file.region,
          file.ownerEntity,
          file.ownerField,
        ],
      );
      const row = res.rows[0];
      if (row === undefined) throw new Error("the file insert returned no row");
      return rowToFile(row);
    });
  }

  async get(tenantId: string, id: string): Promise<StoredFile | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<FileRow>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToFile(row);
    });
  }

  /** `uploading` → `available`, or null when the row is not `uploading` any more. */
  async markAvailable(tenantId: string, id: string): Promise<StoredFile | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<FileRow>(
        `UPDATE ${this.table} SET status = 'available'` +
          ` WHERE tenant_id = $1 AND id = $2 AND status = 'uploading' RETURNING ${COLUMNS}`,
        [tenantId, id],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToFile(row);
    });
  }

  async list(
    tenantId: string,
    page: { readonly afterId: string | null; readonly limit: number },
  ): Promise<{ readonly files: readonly StoredFile[]; readonly nextAfterId: string | null }> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<FileRow>(
        `SELECT ${COLUMNS} FROM ${this.table}` +
          ` WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid)` +
          ` ORDER BY id LIMIT $3`,
        [tenantId, page.afterId, page.limit + 1],
      );
      // The cursor comes from the last row **read**, refused or not, so a refused row is stepped
      // past rather than re-read on every page.
      const window = res.rows.slice(0, page.limit);
      const more = res.rows.length > page.limit;
      const files = readRows(window, rowToFile, (r) => textIdentity(r, "id"), this.onUnreadable);
      return { files, nextAfterId: more ? (window.at(-1)?.id ?? null) : null };
    });
  }

  async resolve(tenantId: string, ids: readonly string[]): Promise<readonly StoredFile[]> {
    if (ids.length === 0) return [];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<FileRow>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [tenantId, [...ids]],
      );
      return readRows(res.rows, rowToFile, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  async remove(tenantId: string, id: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(`DELETE FROM ${this.table} WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        id,
      ]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  /**
   * The rows among `storageKeys` this tenant holds, with their status. A plain read: the Article 17
   * erasure calls it from inside a deletion whose own transaction has already deleted these rows
   * and holds their locks, so anything here that **wrote** would wait on that transaction while it
   * waits on this — a hang no deadlock detector sees, since one side of it is the application
   * (ADR-0487). Reading sees the rows as last committed, which is what the erasure counts from.
   */
  async knownKeys(
    tenantId: string,
    storageKeys: readonly string[],
  ): Promise<ReadonlyMap<string, { readonly status: string }>> {
    if (storageKeys.length === 0) return new Map();
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ readonly storage_key: string; readonly status: string }>(
        `SELECT storage_key, status FROM ${this.table} WHERE tenant_id = $1 AND storage_key = ANY($2::text[])`,
        [tenantId, [...storageKeys]],
      );
      return new Map(res.rows.map((r) => [r.storage_key, { status: r.status }]));
    });
  }

  /**
   * The files that were `available` — each had an object that `complete` checked the size of — and
   * their declared bytes. Read-only for `knownKeys`' reason. The figure survives a deletion that
   * rolls back after its objects are gone, because the rollback restores these rows: a retry, which
   * finds the prefix already empty, reports the same count.
   */
  async availableTally(tenantId: string): Promise<ErasureTally> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ readonly n: string | number; readonly bytes: string | number }>(
        `SELECT count(*) AS n, coalesce(sum(size_bytes), 0) AS bytes FROM ${this.table}` +
          ` WHERE tenant_id = $1 AND status = 'available'`,
        [tenantId],
      );
      const row = res.rows[0];
      return { fileCount: Number(row?.n ?? 0), storageBytes: Number(row?.bytes ?? 0) };
    });
  }
}
