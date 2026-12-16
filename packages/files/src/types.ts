import { z } from "zod";
import { DATA_CLASSES } from "@crossengin/jobs";

export const FILE_STATUSES = [
  "uploading",
  "scanning",
  "available",
  "quarantined",
  "archived",
  "deleting",
] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];

export const FileStatusSchema = z.enum(FILE_STATUSES);

export const OCR_STATUSES = ["pending", "done", "skipped", "failed"] as const;
export type OcrStatus = (typeof OCR_STATUSES)[number];

export const EMBEDDING_STATUSES = ["pending", "done", "skipped", "failed"] as const;
export type EmbeddingStatus = (typeof EMBEDDING_STATUSES)[number];

export const LIFECYCLE_PHASES = ["hot", "archive", "cold", "delete"] as const;
export type LifecyclePhase = (typeof LIFECYCLE_PHASES)[number];

const Iso8601 = z.string().datetime({ offset: true });
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, {
  message: "checksum_sha256 must be 64 lowercase hex chars",
});
const Uuid = z.string().min(1);
const MimeType = z.string().regex(/^[a-z0-9-]+\/[a-z0-9.+\-_]+$/i, {
  message: "mime_type must be 'type/subtype'",
});

export const FileReferenceSchema = z
  .object({
    id: Uuid,
    tenantId: Uuid,
    storageKey: z.string().min(1),
    filename: z.string().min(1).max(512),
    mimeType: MimeType,
    sizeBytes: z.number().int().nonnegative(),
    /** Null when the uploader declared none; the object store then verified only the size. */
    checksumSha256: Sha256.nullable(),
    status: FileStatusSchema,
    uploadedBy: Uuid,
    uploadedAt: Iso8601,
    scannedAt: Iso8601.nullable().default(null),
    ocrStatus: z.enum(OCR_STATUSES).nullable().default(null),
    ocrTextKey: z.string().min(1).nullable().default(null),
    embeddingStatus: z.enum(EMBEDDING_STATUSES).nullable().default(null),
    /** Null when the manifest declares no file type, and so no retention class, for this field. */
    retentionClass: z.string().min(1).nullable(),
    archiveAfter: Iso8601.nullable().default(null),
    deleteAfter: Iso8601.nullable().default(null),
    dataClass: z.enum(DATA_CLASSES),
    /** The manifest's `files` key this upload is for, or null when the field names none. */
    fileTypeId: z.string().min(1).nullable(),
    region: z.string().min(1),
    /**
     * The entity and `file` field this upload was requested for (ADR-0487). A file is bound to one
     * field: it is authorised by that field's grants when uploaded and when downloaded, and a record
     * of another entity may not reference it.
     */
    ownerEntity: z.string().min(1),
    ownerField: z.string().min(1),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((v, ctx) => {
    if (
      v.archiveAfter !== null &&
      v.deleteAfter !== null &&
      new Date(v.archiveAfter) > new Date(v.deleteAfter)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["archiveAfter"],
        message: "archiveAfter must be <= deleteAfter",
      });
    }
    // A quarantine is a scan's finding, so it needs one. `available` deliberately does not: no
    // scanner exists in this repository, so a file goes `uploading -> available` and `scannedAt`
    // null is the record saying it was never scanned. Requiring a scan time there (what this
    // refinement did until ADR-0487) left a deployment two choices — no file is ever available, or
    // a fabricated scan time asserting a scan nobody ran — and the second is a falsely-true record.
    if (v.status === "quarantined" && v.scannedAt === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scannedAt"],
        message: "files in 'quarantined' status must have scannedAt set",
      });
    }
  });
export type FileReference = z.infer<typeof FileReferenceSchema>;

export const FILE_STATUS_TRANSITIONS: Readonly<Record<FileStatus, readonly FileStatus[]>> =
  Object.freeze({
    // `available` directly when no scanner runs, which is every deployment today (ADR-0487).
    uploading: ["scanning", "available", "deleting"],
    scanning: ["available", "quarantined", "deleting"],
    available: ["archived", "quarantined", "deleting"],
    archived: ["available", "deleting"],
    quarantined: ["deleting"],
    deleting: [],
  });

export function canTransition(from: FileStatus, to: FileStatus): boolean {
  return FILE_STATUS_TRANSITIONS[from].includes(to);
}
