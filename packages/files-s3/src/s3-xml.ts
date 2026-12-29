/**
 * The four S3 XML documents this client reads or writes, and nothing more.
 *
 * Not a general XML parser, deliberately: S3's responses are flat, machine-generated documents with
 * no attributes that matter, no CDATA and no comments, and a dependency-free reader of exactly those
 * shapes is smaller than any parser and has nothing to misconfigure. What it must get right is
 * entity decoding, because an object key may contain `&` or `<` and comes back escaped — a key
 * decoded wrongly is a key the next `DeleteObjects` does not name, which is an object an Article 17
 * erasure reports as gone while it is still there.
 */

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function xmlDecode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, ref: string) => {
    if (ref.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
    return ENTITIES[ref] ?? whole;
  });
}

export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Every `<tag>…</tag>` body directly in `xml`, in document order. */
function blocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  for (const m of xml.matchAll(re)) out.push(m[1] ?? "");
  return out;
}

function first(xml: string, tag: string): string | null {
  const found = blocks(xml, tag);
  return found.length === 0 ? null : xmlDecode(found[0] ?? "");
}

export interface ListedObject {
  readonly key: string;
  readonly size: number;
}

export interface ListObjectsPage {
  readonly objects: readonly ListedObject[];
  /** Non-null exactly when the listing is truncated and there is another page. */
  readonly nextContinuationToken: string | null;
}

/**
 * A `ListBucketResult` from ListObjectsV2.
 *
 * Throws on a truncated page with no continuation token, because the alternative is reading it as
 * the last page — and an erasure that stops listing early leaves objects it never named.
 */
export function parseListObjectsV2(xml: string): ListObjectsPage {
  if (!/<ListBucketResult[\s>]/.test(xml)) {
    throw new Error("the listing response is not a ListBucketResult document");
  }
  const objects = blocks(xml, "Contents").map((c) => {
    const key = first(c, "Key");
    const sizeText = first(c, "Size");
    const size = sizeText === null ? Number.NaN : Number(sizeText);
    if (key === null || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("a listed object carries no key or no readable size");
    }
    return { key, size };
  });
  const truncated = first(xml, "IsTruncated") === "true";
  const token = first(xml, "NextContinuationToken");
  if (truncated && (token === null || token === "")) {
    throw new Error("the listing is truncated and names no continuation token");
  }
  return { objects, nextContinuationToken: truncated ? token : null };
}

export interface DeleteObjectsResult {
  readonly deleted: readonly string[];
  readonly errors: readonly { readonly key: string; readonly code: string }[];
}

export function parseDeleteResult(xml: string): DeleteObjectsResult {
  if (!/<DeleteResult[\s>/]/.test(xml)) {
    throw new Error("the delete response is not a DeleteResult document");
  }
  const deleted = blocks(xml, "Deleted").map((d) => first(d, "Key") ?? "");
  const errors = blocks(xml, "Error").map((e) => ({
    key: first(e, "Key") ?? "",
    code: first(e, "Code") ?? "Unknown",
  }));
  return { deleted, errors };
}

/** The body of a `DeleteObjects` request. Not quiet: the per-key result is what is counted. */
export function buildDeleteObjectsXml(keys: readonly string[]): string {
  const objects = keys.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet>${objects}</Delete>`;
}

/** The `<Code>` of an S3 `<Error>` body, or null when the body is not one. */
export function parseErrorCode(xml: string): string | null {
  const errorBody = blocks(xml, "Error")[0];
  if (errorBody === undefined) return null;
  return first(errorBody, "Code");
}

/** What `GetBucketVersioning` says about a bucket. */
export const BUCKET_VERSIONING_STATES = ["unversioned", "enabled", "suspended"] as const;
export type BucketVersioningState = (typeof BUCKET_VERSIONING_STATES)[number];

/**
 * A `VersioningConfiguration` document. A bucket that has never been versioned answers one with no
 * `<Status>` at all; once versioning has been enabled it can only be `Enabled` or `Suspended`, and a
 * suspended bucket still holds every version written while it was enabled — so the two are kept
 * apart rather than folded into a boolean, and a caller deleting objects treats both as versioned.
 */
export function parseBucketVersioning(xml: string): BucketVersioningState {
  if (!/<VersioningConfiguration[\s>/]/.test(xml)) {
    throw new Error("the versioning response is not a VersioningConfiguration document");
  }
  const status = first(xml, "Status");
  if (status === null || status === "") return "unversioned";
  if (status === "Enabled") return "enabled";
  if (status === "Suspended") return "suspended";
  throw new Error("the bucket reports a versioning status this client does not know");
}

/** One version of an object, or a delete marker, as `ListObjectVersions` names it. */
export interface ListedVersion {
  readonly key: string;
  readonly versionId: string;
  readonly deleteMarker: boolean;
  /**
   * Whether this is the key's current version (`IsLatest`). A current version that is not a delete
   * marker is the object a plain listing shows; an absent element reads `false`, so a store that
   * omits it can only make an object read as non-current, never invent one.
   */
  readonly isLatest: boolean;
  /** The version's size in bytes; a delete marker holds none and reads 0. */
  readonly size: number;
}

export interface ListVersionsPage {
  readonly versions: readonly ListedVersion[];
  /** Both non-null exactly when the listing is truncated and there is another page. */
  readonly nextKeyMarker: string | null;
  readonly nextVersionIdMarker: string | null;
}

/**
 * A `ListVersionsResult`. Versions and delete markers are returned in one list, because deleting
 * an object from a versioned bucket means deleting both: a delete marker left behind is a version
 * of its own, and a version left behind is the object, recoverable by anybody who can list it.
 *
 * Throws on a truncated page with no key marker, for `parseListObjectsV2`'s reason.
 */
export function parseListObjectVersions(xml: string): ListVersionsPage {
  if (!/<ListVersionsResult[\s>]/.test(xml)) {
    throw new Error("the version listing is not a ListVersionsResult document");
  }
  const read = (body: string, deleteMarker: boolean): ListedVersion => {
    const key = first(body, "Key");
    const versionId = first(body, "VersionId");
    if (key === null || versionId === null || versionId === "") {
      throw new Error("a listed version carries no key or no version id");
    }
    const sizeText = first(body, "Size");
    const size = deleteMarker ? 0 : sizeText === null ? Number.NaN : Number(sizeText);
    // An erasure reports what it destroyed, so an unreadable size is refused rather than read as 0.
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("a listed version carries no readable size");
    }
    return { key, versionId, deleteMarker, isLatest: first(body, "IsLatest") === "true", size };
  };
  // Document order is kept across both element kinds, so a page reads as the store ordered it.
  const versions: ListedVersion[] = [];
  const re = /<(Version|DeleteMarker)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  for (const m of xml.matchAll(re)) versions.push(read(m[2] ?? "", m[1] === "DeleteMarker"));
  const truncated = first(xml, "IsTruncated") === "true";
  const keyMarker = first(xml, "NextKeyMarker");
  const versionIdMarker = first(xml, "NextVersionIdMarker");
  if (truncated && (keyMarker === null || keyMarker === "")) {
    throw new Error("the version listing is truncated and names no key marker");
  }
  return {
    versions,
    nextKeyMarker: truncated ? keyMarker : null,
    nextVersionIdMarker: truncated ? (versionIdMarker === "" ? null : versionIdMarker) : null,
  };
}

/** One object version a `DeleteObjects` request names. */
export interface VersionToDelete {
  readonly key: string;
  readonly versionId: string;
}

/** The body of a `DeleteObjects` request naming versions. Not quiet, for `buildDeleteObjectsXml`'s reason. */
export function buildDeleteVersionsXml(versions: readonly VersionToDelete[]): string {
  const objects = versions
    .map(
      (v) =>
        `<Object><Key>${xmlEscape(v.key)}</Key><VersionId>${xmlEscape(v.versionId)}</VersionId></Object>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet>${objects}</Delete>`;
}

export interface DeleteVersionsResult {
  readonly deleted: readonly VersionToDelete[];
  readonly errors: readonly {
    readonly key: string;
    readonly versionId: string;
    readonly code: string;
  }[];
}

/** A `DeleteResult` for a request that named versions: each answer names the version it is about. */
export function parseDeleteVersionsResult(xml: string): DeleteVersionsResult {
  if (!/<DeleteResult[\s>/]/.test(xml)) {
    throw new Error("the delete response is not a DeleteResult document");
  }
  const deleted = blocks(xml, "Deleted").map((d) => ({
    key: first(d, "Key") ?? "",
    versionId: first(d, "VersionId") ?? "",
  }));
  const errors = blocks(xml, "Error").map((e) => ({
    key: first(e, "Key") ?? "",
    versionId: first(e, "VersionId") ?? "",
    code: first(e, "Code") ?? "Unknown",
  }));
  return { deleted, errors };
}
