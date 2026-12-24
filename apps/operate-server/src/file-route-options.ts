import { S3_SINGLE_PUT_MAX_BYTES } from "@crossengin/files-s3";

/**
 * The deployment's file-route policy (ADR-0487): how large an upload may be, which content types
 * are accepted, and how long a presigned URL lives.
 *
 * Declared here with their defaults stated rather than left to a schema default, because each is a
 * judgement an operator may need to read back from the boot line.
 */

/** 25 MiB: a scanned receipt or an invoice PDF, with room; a video is not what an ERP field holds. */
export const DEFAULT_FILE_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Documents and images an ERP record attaches. Deliberately no `text/html`, `image/svg+xml` or
 * `application/xhtml+xml`: a type a browser executes is a script hosted on the bucket's origin, and
 * a download is served as an attachment but an upload URL does not stop someone linking the object.
 */
export const DEFAULT_FILE_CONTENT_TYPES: readonly string[] = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/csv",
  "text/plain",
];

/** Five minutes: long enough to upload a large scan on a slow link, short enough to be one act. */
export const DEFAULT_FILE_URL_TTL_SECONDS = 300;
export const FILE_URL_TTL_BOUNDS = { min: 60, max: 3600 } as const;

const SIZE_RE = /^(\d+)\s*(b|kib|kb|mib|mb|gib|gb)?$/;
const MULTIPLIER: Readonly<Record<string, number>> = {
  b: 1,
  kib: 1024,
  kb: 1024,
  mib: 1024 * 1024,
  mb: 1024 * 1024,
  gib: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

/** A size like `25mb` (binary units), from 1 byte to the single-PUT ceiling of 5 GiB. */
export function parseFileMaxBytes(raw: string): number {
  const match = SIZE_RE.exec(raw.trim().toLowerCase());
  if (match === null)
    throw new Error(`--file-max-bytes expects bytes or a size like 25mb, got '${raw}'`);
  const bytes = Number(match[1]) * (MULTIPLIER[match[2] ?? "b"] ?? 1);
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > S3_SINGLE_PUT_MAX_BYTES) {
    throw new Error(
      `--file-max-bytes must be 1 byte to 5gib — a single PUT's ceiling, and this deployment does no` +
        ` multipart upload; got '${raw}'`,
    );
  }
  return bytes;
}

const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

export function parseFileContentType(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!CONTENT_TYPE_RE.test(value)) {
    throw new Error(`--file-content-type expects a type/subtype with no parameters, got '${raw}'`);
  }
  return value;
}

export function parseFileUrlTtlSeconds(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < FILE_URL_TTL_BOUNDS.min || n > FILE_URL_TTL_BOUNDS.max) {
    throw new Error(
      `--file-url-ttl-seconds must be an integer ${FILE_URL_TTL_BOUNDS.min.toString()}..${FILE_URL_TTL_BOUNDS.max.toString()}, got '${raw}'`,
    );
  }
  return n;
}
