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
