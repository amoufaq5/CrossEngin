import { inflateRawSync } from "node:zlib";

/**
 * The part of the ZIP format an `.xlsx` workbook is written in, read with no dependency (ADR-0585).
 *
 * An Office Open XML file is a ZIP archive, and a ZIP archive handed to a server by a stranger is a
 * hostile input in three well-known ways: a small file that inflates to gigabytes (a *bomb*), an
 * entry whose name climbs out of the directory it is extracted into (`../`), and a header that
 * declares one size while the data is another. This reader answers each by construction rather than
 * by care: it never extracts to disk, it inflates only the entries asked for, it refuses an entry
 * whose **declared** size is over the cap before inflating it, it inflates with the declared size as
 * the output ceiling (so a header that lies about the size is a refusal, not an allocation), and it
 * checks every entry's CRC-32.
 *
 * Deliberately narrow, and each omission is a named refusal rather than a guess: only *stored* and
 * *deflate* entries (what every spreadsheet program writes); no ZIP64 (a workbook this import would
 * accept is far below 4 GiB, so a ZIP64 record means a file this import is not for); no encryption
 * (a password-protected workbook is not a ZIP at all but an OLE container, refused upstream); no
 * archive split over several files.
 */

export interface ZipLimits {
  /** The archive's own size in bytes. */
  readonly maxArchiveBytes: number;
  /** Entries in the central directory. */
  readonly maxEntries: number;
  /** One entry's inflated size. */
  readonly maxEntryBytes: number;
  /** The inflated sizes of every entry read from this archive, together. */
  readonly maxTotalInflatedBytes: number;
}

export const ZIP_REFUSALS = [
  "not_a_zip",
  "zip_too_large",
  "zip_malformed",
  "zip64_not_supported",
  "zip_multipart_not_supported",
  "zip_encrypted",
  "zip_method_unsupported",
  "zip_path_unsafe",
  "zip_duplicate_entry",
  "zip_too_many_entries",
  "zip_entry_too_large",
  "zip_inflated_too_large",
  "zip_crc_mismatch",
] as const;
export type ZipRefusal = (typeof ZIP_REFUSALS)[number];

/** Thrown by the reader; the workbook reader turns it into a refusal result naming the entry. */
export class ZipRefused extends Error {
  constructor(
    readonly refusal: ZipRefusal,
    readonly detail: string,
  ) {
    super(`${refusal}: ${detail}`);
    this.name = "ZipRefused";
  }
}

export interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface ZipArchive {
  readonly entries: ReadonlyMap<string, ZipEntry>;
  /** The entry's bytes, inflated and CRC-checked; `null` when the archive has no such entry. */
  read(name: string): Uint8Array | null;
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 a ZIP entry records (IEEE 802.3, reflected). */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++)
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u16(b: Uint8Array, at: number): number {
  if (at + 2 > b.length)
    throw new ZipRefused("zip_malformed", "a header runs past the end of the file");
  return (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
}

function u32(b: Uint8Array, at: number): number {
  if (at + 4 > b.length)
    throw new ZipRefused("zip_malformed", "a header runs past the end of the file");
  return (
    ((b[at] ?? 0) |
      ((b[at + 1] ?? 0) << 8) |
      ((b[at + 2] ?? 0) << 16) |
      ((b[at + 3] ?? 0) << 24)) >>>
    0
  );
}

/**
 * Whether an entry name is safe to treat as a path inside the archive: relative, forward slashes
 * only, no `.` or `..` segment, no NUL. Nothing here extracts to disk, so this is not what stops a
 * write outside a directory — it is what stops `xl/../x` and `xl/x` from naming one part two ways.
 */
export function isSafeEntryName(name: string): boolean {
  if (name.length === 0 || name.includes("\\") || name.includes("\u0000")) return false;
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  return name
    .split("/")
    .every(
      (segment, i, all) =>
        segment !== ".." && segment !== "." && (segment !== "" || i === all.length - 1),
    );
}

function findEndOfCentralDirectory(b: Uint8Array): number {
  const lowest = Math.max(0, b.length - EOCD_MIN - MAX_COMMENT);
  for (let at = b.length - EOCD_MIN; at >= lowest; at--) {
    if (u32(b, at) === EOCD_SIGNATURE && at + EOCD_MIN + u16(b, at + 20) === b.length) return at;
  }
  return -1;
}

/** Reads the archive's directory; entries are inflated only when `read` asks for one. */
export function openZip(bytes: Uint8Array, limits: ZipLimits): ZipArchive {
  if (bytes.length > limits.maxArchiveBytes) {
    throw new ZipRefused(
      "zip_too_large",
      `the file is ${bytes.length.toString()} bytes; the limit is ${limits.maxArchiveBytes.toString()}`,
    );
  }
  if (bytes.length < EOCD_MIN || u32(bytes, 0) !== LOCAL_SIGNATURE) {
    throw new ZipRefused("not_a_zip", "the file does not start with a ZIP local header");
  }
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0)
    throw new ZipRefused("zip_malformed", "the file has no end-of-central-directory record");
  if (eocd >= 20 && u32(bytes, eocd - 20) === ZIP64_LOCATOR_SIGNATURE) {
    throw new ZipRefused(
      "zip64_not_supported",
      "the archive is written as ZIP64, which this import does not read",
    );
  }
  const disk = u16(bytes, eocd + 4);
  const directoryDisk = u16(bytes, eocd + 6);
  const entriesOnDisk = u16(bytes, eocd + 8);
  const totalEntries = u16(bytes, eocd + 10);
  const directorySize = u32(bytes, eocd + 12);
  const directoryOffset = u32(bytes, eocd + 16);
  if (totalEntries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new ZipRefused(
      "zip64_not_supported",
      "the archive's directory is written as ZIP64, which this import does not read",
    );
  }
  if (disk !== 0 || directoryDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipRefused("zip_multipart_not_supported", "the archive is split over several files");
  }
  if (totalEntries > limits.maxEntries) {
    throw new ZipRefused(
      "zip_too_many_entries",
      `the archive has ${totalEntries.toString()} entries; the limit is ${limits.maxEntries.toString()}`,
    );
  }
  if (directoryOffset + directorySize > eocd) {
    throw new ZipRefused("zip_malformed", "the central directory overlaps its own end record");
  }

  const entries = new Map<string, ZipEntry>();
  let at = directoryOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (u32(bytes, at) !== CENTRAL_SIGNATURE) {
      throw new ZipRefused(
        "zip_malformed",
        `central directory entry ${(n + 1).toString()} has no signature`,
      );
    }
    const flags = u16(bytes, at + 8);
    const method = u16(bytes, at + 10);
    const crc = u32(bytes, at + 16);
    const compressedSize = u32(bytes, at + 20);
    const uncompressedSize = u32(bytes, at + 24);
    const nameLength = u16(bytes, at + 28);
    const extraLength = u16(bytes, at + 30);
    const commentLength = u16(bytes, at + 32);
    const localHeaderOffset = u32(bytes, at + 42);
    if (at + 46 + nameLength > bytes.length)
      throw new ZipRefused("zip_malformed", "an entry name runs past the end of the file");
    const rawName = bytes.subarray(at + 46, at + 46 + nameLength);
    const name = Buffer.from(rawName).toString(flags & FLAG_UTF8 ? "utf8" : "latin1");
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new ZipRefused(
        "zip64_not_supported",
        `entry ${JSON.stringify(name)} is written as ZIP64`,
      );
    }
    if (!isSafeEntryName(name)) {
      throw new ZipRefused(
        "zip_path_unsafe",
        `entry ${JSON.stringify(name)} is not a plain relative path inside the archive`,
      );
    }
    if (entries.has(name))
      throw new ZipRefused(
        "zip_duplicate_entry",
        `the archive names ${JSON.stringify(name)} twice`,
      );
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) {
      throw new ZipRefused("zip_encrypted", `entry ${JSON.stringify(name)} is encrypted`);
    }
    if (!name.endsWith("/") && method !== METHOD_STORED && method !== METHOD_DEFLATE) {
      throw new ZipRefused(
        "zip_method_unsupported",
        `entry ${JSON.stringify(name)} is compressed with method ${method.toString()}; only stored and deflate are read`,
      );
    }
    entries.set(name, {
      name,
      method,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }

  let inflatedSoFar = 0;
  return {
    entries,
    read(name: string): Uint8Array | null {
      const entry = entries.get(name);
      if (entry === undefined) return null;
      if (entry.uncompressedSize > limits.maxEntryBytes) {
        throw new ZipRefused(
          "zip_entry_too_large",
          `entry ${JSON.stringify(name)} inflates to ${entry.uncompressedSize.toString()} bytes; the limit is ${limits.maxEntryBytes.toString()}`,
        );
      }
      if (inflatedSoFar + entry.uncompressedSize > limits.maxTotalInflatedBytes) {
        throw new ZipRefused(
          "zip_inflated_too_large",
          `the entries read inflate to more than ${limits.maxTotalInflatedBytes.toString()} bytes together`,
        );
      }
      const local = entry.localHeaderOffset;
      if (u32(bytes, local) !== LOCAL_SIGNATURE) {
        throw new ZipRefused(
          "zip_malformed",
          `entry ${JSON.stringify(name)} has no local header where the directory says`,
        );
      }
      const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
      const end = start + entry.compressedSize;
      if (end > bytes.length)
        throw new ZipRefused(
          "zip_malformed",
          `entry ${JSON.stringify(name)} runs past the end of the file`,
        );
      const data = bytes.subarray(start, end);
      let out: Uint8Array;
      if (entry.method === METHOD_STORED) {
        if (entry.compressedSize !== entry.uncompressedSize) {
          throw new ZipRefused(
            "zip_malformed",
            `stored entry ${JSON.stringify(name)} declares two different sizes`,
          );
        }
        out = data;
      } else {
        try {
          // The declared size is the ceiling: a header that understates the size is refused here,
          // after at most that many bytes, rather than trusted for an allocation.
          out = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
        } catch (err) {
          if (
            err instanceof RangeError ||
            (err as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
          ) {
            throw new ZipRefused(
              "zip_entry_too_large",
              `entry ${JSON.stringify(name)} inflates to more than the ${entry.uncompressedSize.toString()} bytes it declares`,
            );
          }
          throw new ZipRefused(
            "zip_malformed",
            `entry ${JSON.stringify(name)} is not a readable deflate stream`,
          );
        }
        if (out.length !== entry.uncompressedSize) {
          throw new ZipRefused(
            "zip_malformed",
            `entry ${JSON.stringify(name)} inflates to ${out.length.toString()} bytes and declares ${entry.uncompressedSize.toString()}`,
          );
        }
      }
      if (crc32(out) !== entry.crc32) {
        throw new ZipRefused(
          "zip_crc_mismatch",
          `entry ${JSON.stringify(name)} does not match its recorded checksum`,
        );
      }
      inflatedSoFar += out.length;
      return out;
    },
  };
}
