// The console's half of file uploads (ADR-0584) over the server's `/v1/files` routes (ADR-0487).
//
// The bytes never pass through this app or the API. The API presigns a `PUT` for one object, the
// browser sends the file straight to the bucket, and the API is then asked to `complete` the upload,
// which HEADs the object and checks its size and digest before the file can be named by a record.
// So a `file` field's value is only ever a file id this tenant uploaded for that very field.
//
// Two things the browser cannot do for itself are decided here rather than in a component, so they
// can be tested: which of the presigned headers it may send (a browser refuses to set
// `content-length` and `host`, and sets both itself from the body and the URL — and both are signed,
// so they must come out exactly as presigned), and what content type to announce (the server takes a
// lower-case `type/subtype` with no parameters).

import { tr } from "@/lib/i18n";
import { ApiError, detailNamesNoRoute } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

/** What the API answers about a stored file. Never a storage key: that is the deployment's layout. */
export interface StoredFile {
  readonly id: string;
  readonly entity: string;
  readonly field: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly checksumSha256: string | null;
  readonly status: string;
  readonly uploadedBy: string;
  readonly uploadedAt: string;
}

export interface PresignedTransfer {
  readonly url: string;
  readonly method: "PUT" | "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

/** The same shape `isFileId` accepts on the server: the lower-case uuid `meta.files.id` carries. */
const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isFileId(value: unknown): value is string {
  return typeof value === "string" && FILE_ID_RE.test(value);
}

const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * The content type to announce for a chosen file: the browser's guess, lower-cased with any
 * parameters dropped, or `application/octet-stream` when it has none or one the server would not
 * parse. The server decides whether the type is accepted; this only makes the announcement legal.
 */
export function uploadContentType(browserType: string): string {
  const bare = (browserType.split(";")[0] ?? "").trim().toLowerCase();
  return CONTENT_TYPE_RE.test(bare) ? bare : "application/octet-stream";
}

/**
 * The browser sets these itself and refuses to let a script set them. Both are signed, and both
 * come out exactly as presigned: `content-length` from the body (the size announced is the file's
 * size), `host` from the URL.
 */
const BROWSER_SET_HEADERS: ReadonlySet<string> = new Set(["content-length", "host"]);

/** The presigned headers a script may send, unchanged in value. */
export function headersForBrowserPut(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!BROWSER_SET_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

/** Lower-case hex of a buffer, as `checksumSha256` is declared. */
export function hexOf(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A size for a person: bytes below a kibibyte, then KiB/MiB/GiB at one decimal. Binary units,
 * because the server states its limit in them.
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return tr("fileUpload.sizeBytes", { n: bytes });
  const units = ["fileUpload.sizeKib", "fileUpload.sizeMib", "fileUpload.sizeGib"] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return tr(units[unit] ?? "fileUpload.sizeGib", { n: value.toFixed(1) });
}

/**
 * Why the browser's own `PUT` to the bucket did not land. Distinct from an `ApiError`, because the
 * bucket is not the API and its answer carries none of the API's refusal codes: a network failure
 * here is almost always the bucket's CORS rule (or this app's `connect-src`) refusing the origin.
 */
export class StorageTransferError extends Error {
  readonly status: number | null;
  constructor(status: number | null) {
    super(
      status === null
        ? tr("fileUpload.storageUnreachable")
        : tr("fileUpload.storageRefused", { status }),
    );
    this.name = "StorageTransferError";
    this.status = status;
  }
}

async function refused(res: Response): Promise<never> {
  handleUnauthorized(res);
  throw new ApiError(res.status, await res.text().catch(() => ""));
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) return refused(res);
  return (await res.json()) as T;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return refused(res);
  return (await res.json()) as T;
}

/**
 * Whether this deployment serves file uploads at all. The routes are mounted only under
 * `--file-routes` with object storage configured; otherwise the route matcher answers its own 404,
 * and a control that could only fail is not offered. Asked once per document: the answer is a fact
 * about the deployment, not about the record on screen.
 */
export type FileStorageAvailability = "served" | "not_served" | "unknown";

let availability: Promise<FileStorageAvailability> | null = null;

export function fileStorageAvailability(): Promise<FileStorageAvailability> {
  availability ??= fetch("/api/v1/files?limit=1", { headers: { accept: "application/json" } })
    .then(async (res): Promise<FileStorageAvailability> => {
      if (res.ok) return "served";
      handleUnauthorized(res);
      if (res.status === 404) {
        const detail = new ApiError(res.status, await res.text().catch(() => "")).detail;
        return detailNamesNoRoute(detail) ? "not_served" : "unknown";
      }
      return "unknown";
    })
    .catch((): FileStorageAvailability => "unknown");
  return availability;
}

export async function getFile(id: string): Promise<StoredFile> {
  const body = await getJson<{ file: StoredFile }>(`/api/v1/files/${encodeURIComponent(id)}`);
  return body.file;
}

/** A presigned `GET` for one available file, issued (and recorded) by the API on each call. */
export async function fileDownloadUrl(id: string): Promise<string> {
  const body = await getJson<{ download: PresignedTransfer }>(
    `/api/v1/files/${encodeURIComponent(id)}/download`,
  );
  return body.download.url;
}

export type UploadStage = "hashing" | "requesting" | "sending" | "completing";

async function sha256Hex(file: Blob): Promise<string | null> {
  // `crypto.subtle` exists only in a secure context (https, or localhost). Without it the upload is
  // made with no declared digest, which the server accepts and then computes itself on complete.
  if (typeof crypto === "undefined" || crypto.subtle === undefined) return null;
  return hexOf(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
}

/**
 * Uploads one file for `entity.field`: request a presigned `PUT`, send the bytes to the bucket,
 * then ask the API to complete it. Answers the stored file, which is `available` and may be named
 * by the field. A refusal from the API is thrown as an `ApiError` (so the page can explain it from
 * the refusal catalog); a failure of the `PUT` itself as a `StorageTransferError`.
 */
export async function uploadFile(
  entity: string,
  field: string,
  file: File,
  onStage: (stage: UploadStage) => void = () => undefined,
): Promise<StoredFile> {
  onStage("hashing");
  const checksumSha256 = await sha256Hex(file);
  onStage("requesting");
  const requested = await postJson<{ file: StoredFile; upload: PresignedTransfer }>(
    "/api/v1/files",
    {
      entity,
      field,
      filename: file.name,
      contentType: uploadContentType(file.type),
      sizeBytes: file.size,
      ...(checksumSha256 !== null ? { checksumSha256 } : {}),
    },
  );
  onStage("sending");
  let put: Response;
  try {
    put = await fetch(requested.upload.url, {
      method: requested.upload.method,
      headers: headersForBrowserPut(requested.upload.headers),
      body: file,
      // The presigned URL is the whole credential; nothing of this console's session goes with it.
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch {
    throw new StorageTransferError(null);
  }
  if (!put.ok) throw new StorageTransferError(put.status);
  onStage("completing");
  const done = await postJson<{ file: StoredFile }>(
    `/api/v1/files/${encodeURIComponent(requested.file.id)}/complete`,
    {},
  );
  return done.file;
}
