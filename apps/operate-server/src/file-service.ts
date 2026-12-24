import { randomUUID } from "node:crypto";

import { buildStorageKey } from "@crossengin/files";
import { S3RequestFailed, type S3ObjectStore } from "@crossengin/files-s3";
import type {
  FileActor,
  FileService,
  FileServiceLimits,
  FileServiceResult,
  StoredFileView,
} from "@crossengin/operate-runtime";

import type { PostgresFileStore, StoredFile } from "./file-store.js";

/**
 * `FileService` over `meta.files` and an S3-compatible bucket (ADR-0487).
 *
 * The rule every act follows is ADR-0313's for a privileged write, and it applies to all four:
 * **record, then act**, and an act whose record cannot be written is refused (503). An upload URL
 * and a download URL are included deliberately: each is a bearer capability that leaves the
 * platform — it cannot be revoked and nothing here sees it used — so the record of its issue is the
 * only trace there will ever be.
 *
 * Objects live under `<keyPrefix>t_<tenantId>/files/<yyyy>/<mm>/<fileId>`: the tenant is the first
 * segment and is the credential's, never the caller's, so one listing of `t_<tenantId>/` is the
 * whole of a tenant's objects — which is what the Article 17 erasure lists.
 */

export const FILE_AUDIT_OPERATIONS = {
  uploadRequested: "file.upload_requested",
  uploadCompleted: "file.upload_completed",
  downloadIssued: "file.download_issued",
  deleted: "file.deleted",
} as const;

export interface FileAuditEvent {
  readonly operation: string;
  readonly tenantId: string;
  readonly fileId: string;
  readonly actor: FileActor;
  /**
   * What the act was about. Never the bytes, a URL or a storage key — and never the **filename**,
   * which is as likely as anything a tenant types to name a person ("passport-jane-doe.pdf"), while
   * `meta.audit_log` is retained after the tenant's Article 17 erasure (ADR-0330). The row itself
   * carries the filename and is erased with the tenant.
   */
  readonly detail: Readonly<Record<string, unknown>>;
  readonly at: string;
}

export interface ObjectFileServiceOptions {
  readonly store: PostgresFileStore;
  readonly objects: S3ObjectStore;
  readonly keyPrefix: string;
  /** The storage region a row records — the bucket's, from the configuration. */
  readonly region: string;
  readonly limits: FileServiceLimits;
  readonly urlTtlSeconds: number;
  /** Required: an act whose record cannot be written is not performed. */
  readonly audit: (event: FileAuditEvent) => Promise<void>;
  readonly clock?: () => Date;
}

/** The prefix every object of one tenant lives under. */
export function tenantObjectPrefix(keyPrefix: string, tenantId: string): string {
  return `${keyPrefix}t_${tenantId}/`;
}

export function toFileView(file: StoredFile): StoredFileView {
  return {
    id: file.id,
    entity: file.ownerEntity,
    field: file.ownerField,
    filename: file.filename,
    contentType: file.mimeType,
    sizeBytes: file.sizeBytes,
    checksumSha256: file.checksumSha256,
    status: file.status,
    uploadedBy: file.uploadedBy,
    uploadedAt: file.uploadedAt,
  };
}

function storeRefusal(err: unknown): {
  readonly ok: false;
  readonly refusal: "object_store_unavailable";
  readonly detail: string;
} {
  const code = err instanceof S3RequestFailed ? err.message : "the object store did not answer";
  return { ok: false, refusal: "object_store_unavailable", detail: code };
}

export class ObjectFileService implements FileService {
  readonly limits: FileServiceLimits;
  private readonly clock: () => Date;

  constructor(private readonly options: ObjectFileServiceOptions) {
    this.limits = options.limits;
    this.clock = options.clock ?? ((): Date => new Date());
  }

  private async record(
    operation: string,
    tenantId: string,
    fileId: string,
    actor: FileActor,
    detail: Readonly<Record<string, unknown>>,
  ): Promise<{
    readonly ok: false;
    readonly refusal: "unrecordable";
    readonly detail: string;
  } | null> {
    try {
      await this.options.audit({
        operation,
        tenantId,
        fileId,
        actor,
        detail,
        at: this.clock().toISOString(),
      });
      return null;
    } catch {
      return {
        ok: false,
        refusal: "unrecordable",
        detail: "a file act is not performed while its record cannot be written",
      };
    }
  }

  private async stored(tenantId: string, id: string): Promise<StoredFile | null> {
    return this.options.store.get(tenantId, id);
  }

  async requestUpload(input: Parameters<FileService["requestUpload"]>[0]): Promise<
    FileServiceResult<{
      readonly file: StoredFileView;
      readonly upload: ReturnType<S3ObjectStore["presignPut"]>;
    }>
  > {
    const id = randomUUID();
    // Before the record, because it is the claim the record makes. A `uploadedBy` is a person or
    // the shared service-account placeholder; a request with neither is not one this route serves.
    const uploadedBy = input.actor.userId ?? input.actor.principalId;
    if (uploadedBy === null) {
      return {
        ok: false,
        refusal: "unrecordable",
        detail: "the request names no principal to record as the uploader",
      };
    }
    const unrecorded = await this.record(
      FILE_AUDIT_OPERATIONS.uploadRequested,
      input.tenantId,
      id,
      input.actor,
      {
        entity: input.entity,
        field: input.field,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        checksumDeclared: input.checksumSha256 !== null,
      },
    );
    if (unrecorded !== null) return unrecorded;
    const storageKey =
      this.options.keyPrefix +
      buildStorageKey({
        tenantId: input.tenantId,
        prefix: "files/",
        fileId: id,
        uploadedAt: this.clock(),
      });
    const file = await this.options.store.insert({
      id,
      tenantId: input.tenantId,
      storageKey,
      filename: input.filename,
      mimeType: input.contentType,
      sizeBytes: input.sizeBytes,
      checksumSha256: input.checksumSha256,
      uploadedBy,
      dataClass: input.dataClass,
      region: this.options.region,
      ownerEntity: input.entity,
      ownerField: input.field,
    });
    const upload = this.options.objects.presignPut(storageKey, {
      contentType: input.contentType,
      contentLength: input.sizeBytes,
      checksumSha256: input.checksumSha256,
      expiresSeconds: this.options.urlTtlSeconds,
    });
    return { ok: true, file: toFileView(file), upload };
  }

  async completeUpload(
    tenantId: string,
    file: StoredFileView,
    actor: FileActor,
  ): Promise<FileServiceResult<{ readonly file: StoredFileView }>> {
    const row = await this.stored(tenantId, file.id);
    if (row === null || row.status !== "uploading") {
      return { ok: false, refusal: "not_uploading", detail: "the file is not awaiting completion" };
    }
    let head: Awaited<ReturnType<S3ObjectStore["head"]>>;
    try {
      head = await this.options.objects.head(row.storageKey);
    } catch (err) {
      return storeRefusal(err);
    }
    if (head === null) {
      return {
        ok: false,
        refusal: "object_missing",
        detail: "no object has been uploaded for this file yet",
      };
    }
    if (head.size !== row.sizeBytes) {
      return {
        ok: false,
        refusal: "size_mismatch",
        detail: `the uploaded object is ${head.size.toString()} bytes and the upload declared ${row.sizeBytes.toString()}`,
      };
    }
    let checksumVerified = false;
    if (row.checksumSha256 !== null) {
      // The store's own digest when it keeps one; otherwise computed here from the bytes, which the
      // size cap bounds. Either way the declared digest is compared, never assumed.
      let actual: string | null;
      try {
        actual = head.checksumSha256 ?? (await this.options.objects.digest(row.storageKey));
      } catch (err) {
        return storeRefusal(err);
      }
      if (actual !== row.checksumSha256) {
        return {
          ok: false,
          refusal: "checksum_mismatch",
          detail: "the uploaded bytes do not have the declared SHA-256",
        };
      }
      checksumVerified = true;
    }
    const unrecorded = await this.record(
      FILE_AUDIT_OPERATIONS.uploadCompleted,
      tenantId,
      row.id,
      actor,
      {
        sizeBytes: head.size,
        checksumVerified,
      },
    );
    if (unrecorded !== null) return unrecorded;
    const available = await this.options.store.markAvailable(tenantId, row.id);
    if (available === null) {
      return {
        ok: false,
        refusal: "not_uploading",
        detail: "the file stopped awaiting completion while it was checked",
      };
    }
    return { ok: true, file: toFileView(available) };
  }

  async issueDownload(
    tenantId: string,
    file: StoredFileView,
    actor: FileActor,
  ): Promise<FileServiceResult<{ readonly download: ReturnType<S3ObjectStore["presignGet"]> }>> {
    const row = await this.stored(tenantId, file.id);
    if (row === null) return { ok: false, refusal: "object_missing", detail: "the file is gone" };
    const unrecorded = await this.record(
      FILE_AUDIT_OPERATIONS.downloadIssued,
      tenantId,
      row.id,
      actor,
      {
        expiresInSeconds: this.options.urlTtlSeconds,
      },
    );
    if (unrecorded !== null) return unrecorded;
    const download = this.options.objects.presignGet(row.storageKey, {
      filename: row.filename,
      expiresSeconds: this.options.urlTtlSeconds,
    });
    return { ok: true, download };
  }

  async remove(
    tenantId: string,
    file: StoredFileView,
    actor: FileActor,
  ): Promise<FileServiceResult<object>> {
    const row = await this.stored(tenantId, file.id);
    if (row === null) return { ok: true };
    const unrecorded = await this.record(FILE_AUDIT_OPERATIONS.deleted, tenantId, row.id, actor, {
      entity: row.ownerEntity,
      field: row.ownerField,
    });
    if (unrecorded !== null) return unrecorded;
    // The object first, then the row: a row left behind by a failure here still names the object,
    // so it is retried or erased; an object left behind with no row is found by the tenant's
    // erasure, which lists the prefix rather than reading the rows.
    try {
      await this.options.objects.deleteObject(row.storageKey);
    } catch (err) {
      return storeRefusal(err);
    }
    await this.options.store.remove(tenantId, row.id);
    return { ok: true };
  }

  async get(tenantId: string, fileId: string): Promise<StoredFileView | null> {
    const row = await this.stored(tenantId, fileId);
    return row === null ? null : toFileView(row);
  }

  async list(
    tenantId: string,
    page: { readonly afterId: string | null; readonly limit: number },
  ): Promise<{ readonly files: readonly StoredFileView[]; readonly nextAfterId: string | null }> {
    const result = await this.options.store.list(tenantId, page);
    return { files: result.files.map(toFileView), nextAfterId: result.nextAfterId };
  }

  async resolve(
    tenantId: string,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, StoredFileView>> {
    const rows = await this.options.store.resolve(tenantId, ids);
    return new Map(rows.map((r) => [r.id, toFileView(r)]));
  }
}
