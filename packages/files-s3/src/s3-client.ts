import { createHash } from "node:crypto";

import {
  AWS_EMPTY_PAYLOAD_SHA256,
  awsUriEncode,
  canonicalQueryString,
  presignAwsV4,
  sha256,
  signAwsV4Headers,
  type AwsCredentials,
} from "@crossengin/crypto";

import {
  buildDeleteObjectsXml,
  buildDeleteVersionsXml,
  parseBucketVersioning,
  parseDeleteResult,
  parseDeleteVersionsResult,
  parseErrorCode,
  parseListObjectVersions,
  parseListObjectsV2,
  type BucketVersioningState,
  type DeleteVersionsResult,
  type ListedObject,
  type ListedVersion,
  type ListObjectsPage,
  type ListVersionsPage,
  type VersionToDelete,
} from "./s3-xml.js";

/**
 * An S3-compatible object store over SigV4: AWS S3, Cloudflare R2, MinIO and Oracle Object
 * Storage's S3 compatibility API all accept the same requests, differing only in the endpoint, the
 * region string and whether the bucket travels in the host or the path.
 *
 * Zero runtime dependencies and an injected `fetch`, the house shape for an impure client
 * (`@crossengin/notification-providers`). Nothing here logs, and no error message carries a URL:
 * a presigned URL *is* a credential for as long as it lives.
 */

export const S3_ADDRESSING_STYLES = ["path", "virtual_host"] as const;
export type S3AddressingStyle = (typeof S3_ADDRESSING_STYLES)[number];

export interface S3ObjectStoreConfig {
  /** An origin and nothing else: `https://host[:port]`. */
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly addressing: S3AddressingStyle;
  readonly credentials: AwsCredentials;
}

/** A fetch response, narrowed to what this client reads. The global `fetch` satisfies it. */
export interface S3Response {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type S3Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<S3Response>;

/** A request the store refused or could not answer. The message names no URL and no key material. */
export class S3RequestFailed extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(operation: string, status: number, code: string | null) {
    super(
      `object store ${operation} answered ${status.toString()}${code !== null ? ` (${code})` : ""}`,
    );
    this.name = "S3RequestFailed";
    this.status = status;
    this.code = code;
  }
}

/** The listing still named objects after every page was deleted. */
export class S3PrefixNotEmpty extends Error {
  readonly remaining: number;
  constructor(remaining: number) {
    super(`${remaining.toString()} object(s) remain under the prefix after the erasure`);
    this.name = "S3PrefixNotEmpty";
    this.remaining = remaining;
  }
}

export interface PresignedRequest {
  readonly url: string;
  readonly method: "PUT" | "GET";
  /**
   * The headers the client must send exactly as given, because each is signed. `content-length` is
   * among them on an upload: an HTTP client computes it from the body, and a body of another length
   * is refused by the store.
   */
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

export interface HeadResult {
  readonly size: number;
  readonly contentType: string | null;
  /** The SHA-256 the store holds for the object, hex, or null when it reported none. */
  readonly checksumSha256: string | null;
}

/** DeleteObjects accepts at most this many keys per request. */
export const S3_DELETE_BATCH_LIMIT = 1000;

/**
 * The most a single `PUT` may carry: S3's single-request ceiling. A larger file needs a multipart
 * upload, which this client does not do.
 */
export const S3_SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

/** The largest body `putObject` signs and sends from memory. */
export const S3_SERVER_PUT_MAX_BYTES = 8 * 1024 * 1024;

function hexToBase64(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64");
}

function base64ToHex(b64: string): string | null {
  const bytes = Buffer.from(b64, "base64");
  return bytes.length === 32 ? bytes.toString("hex") : null;
}

/** `attachment; filename*=UTF-8''…` — RFC 6266/8187, so any filename survives without quoting rules. */
export function attachmentDisposition(filename: string): string {
  return `attachment; filename*=UTF-8''${awsUriEncode(filename, false)}`;
}

export class S3ObjectStore {
  private readonly endpointUrl: URL;

  constructor(
    private readonly config: S3ObjectStoreConfig,
    private readonly fetchImpl: S3Fetch,
    private readonly clock: () => Date = () => new Date(),
  ) {
    const url = new URL(config.endpoint);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("the object store endpoint must be an http(s) origin");
    }
    if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
      throw new Error("the object store endpoint must be an origin with no path or query");
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket)) {
      throw new Error("the bucket name is not a valid S3 bucket name");
    }
    this.endpointUrl = url;
  }

  get bucket(): string {
    return this.config.bucket;
  }

  /** The `host` header and the encoded canonical URI for a key (or the bucket itself, for `null`). */
  private target(key: string | null): {
    readonly host: string;
    readonly uri: string;
    readonly origin: string;
  } {
    const encodedKey = key === null ? "" : awsUriEncode(key, true);
    if (this.config.addressing === "virtual_host") {
      const host = `${this.config.bucket}.${this.endpointUrl.host}`;
      return { host, uri: `/${encodedKey}`, origin: `${this.endpointUrl.protocol}//${host}` };
    }
    return {
      host: this.endpointUrl.host,
      uri: `/${this.config.bucket}${key === null ? "" : `/${encodedKey}`}`,
      origin: `${this.endpointUrl.protocol}//${this.endpointUrl.host}`,
    };
  }

  private async send(
    operation: string,
    method: string,
    key: string | null,
    query: readonly (readonly [string, string])[],
    extraHeaders: Record<string, string>,
    body: string | null,
    signal?: AbortSignal,
  ): Promise<S3Response> {
    const t = this.target(key);
    const canonicalQuery = canonicalQueryString(query);
    const headers = signAwsV4Headers({
      method,
      canonicalUri: t.uri,
      canonicalQuery,
      headers: { host: t.host, ...extraHeaders },
      payloadHash: body === null ? AWS_EMPTY_PAYLOAD_SHA256 : sha256(body),
      region: this.config.region,
      service: "s3",
      credentials: this.config.credentials,
      now: this.clock(),
    });
    // `host` is the connection's, set by the HTTP client from the URL; sending it explicitly is
    // refused by undici. It is still signed, and the URL below makes the two agree.
    const { host: _host, ...sent } = headers;
    let response: S3Response;
    try {
      response = await this.fetchImpl(
        `${t.origin}${t.uri}${canonicalQuery === "" ? "" : `?${canonicalQuery}`}`,
        {
          method,
          headers: sent,
          ...(body !== null ? { body } : {}),
          ...(signal !== undefined ? { signal } : {}),
        },
      );
    } catch {
      // An abort the caller asked for is named as one, so a timeout is not read as an outage.
      throw new S3RequestFailed(operation, 0, signal?.aborted === true ? "aborted" : "unreachable");
    }
    return response;
  }

  private async fail(operation: string, response: S3Response): Promise<never> {
    let code: string | null = null;
    try {
      code = parseErrorCode(await response.text());
    } catch {
      code = null;
    }
    throw new S3RequestFailed(operation, response.status, code);
  }

  /**
   * A presigned `PUT` for one object. The length and the content type are signed, and so is the
   * checksum when one is declared — the store then refuses bytes of another length or digest, so
   * `complete` checks what the URL already constrained rather than trusting the client.
   */
  presignPut(
    key: string,
    input: {
      readonly contentType: string;
      readonly contentLength: number;
      readonly checksumSha256: string | null;
      readonly expiresSeconds: number;
    },
  ): PresignedRequest {
    const t = this.target(key);
    const required: Record<string, string> = {
      "content-length": input.contentLength.toString(),
      "content-type": input.contentType,
    };
    if (input.checksumSha256 !== null) {
      required["x-amz-checksum-sha256"] = hexToBase64(input.checksumSha256);
    }
    const now = this.clock();
    const presigned = presignAwsV4({
      method: "PUT",
      canonicalUri: t.uri,
      headers: { host: t.host, ...required },
      expiresSeconds: input.expiresSeconds,
      region: this.config.region,
      service: "s3",
      credentials: this.config.credentials,
      now,
    });
    return {
      url: `${t.origin}${t.uri}?${presigned.query}`,
      method: "PUT",
      headers: required,
      expiresAt: new Date(now.getTime() + input.expiresSeconds * 1000).toISOString(),
    };
  }

  /** A presigned `GET` that downloads as an attachment named `filename`, never rendered inline. */
  presignGet(
    key: string,
    input: { readonly filename: string; readonly expiresSeconds: number },
  ): PresignedRequest {
    const t = this.target(key);
    const now = this.clock();
    const presigned = presignAwsV4({
      method: "GET",
      canonicalUri: t.uri,
      query: [["response-content-disposition", attachmentDisposition(input.filename)]],
      headers: { host: t.host },
      expiresSeconds: input.expiresSeconds,
      region: this.config.region,
      service: "s3",
      credentials: this.config.credentials,
      now,
    });
    return {
      url: `${t.origin}${t.uri}?${presigned.query}`,
      method: "GET",
      headers: {},
      expiresAt: new Date(now.getTime() + input.expiresSeconds * 1000).toISOString(),
    };
  }

  /** `null` for an absent object; the store's size, type and (when it holds one) SHA-256. */
  async head(key: string): Promise<HeadResult | null> {
    const response = await this.send(
      "HeadObject",
      "HEAD",
      key,
      [],
      { "x-amz-checksum-mode": "ENABLED" },
      null,
    );
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) {
      // A HEAD has no body, so there is no error code to read.
      throw new S3RequestFailed("HeadObject", response.status, null);
    }
    const length = Number(response.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new S3RequestFailed("HeadObject", response.status, "unreadable_content_length");
    }
    const reported = response.headers.get("x-amz-checksum-sha256");
    return {
      size: length,
      contentType: response.headers.get("content-type"),
      checksumSha256: reported === null ? null : base64ToHex(reported),
    };
  }

  /** The SHA-256 of the object's bytes, computed here — for a store that holds no checksum. */
  async digest(key: string): Promise<string | null> {
    const response = await this.send("GetObject", "GET", key, [], {}, null);
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) return this.fail("GetObject", response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return createHash("sha256").update(bytes).digest("hex");
  }

  /**
   * Writes one small text object the server itself produced (ADR-0628: a scheduled report's
   * result). The body is signed, so the store refuses bytes other than the ones signed; it is capped
   * at `S3_SERVER_PUT_MAX_BYTES`, because a body held in memory and signed whole is not how a large
   * object is written — a client upload takes a presigned `PUT` instead.
   */
  async putObject(
    key: string,
    body: string,
    contentType: string,
    options: {
      /**
       * Aborts the request (ADR-0657): a caller holding a lock across the write bounds it with this,
       * and the abort reads as `S3RequestFailed` with code `aborted`.
       */
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    if (Buffer.byteLength(body, "utf8") > S3_SERVER_PUT_MAX_BYTES) {
      throw new S3RequestFailed("PutObject", 0, "body_too_large");
    }
    const response = await this.send(
      "PutObject",
      "PUT",
      key,
      [],
      { "content-type": contentType },
      body,
      options.signal,
    );
    if (response.status < 200 || response.status >= 300) await this.fail("PutObject", response);
  }

  /**
   * `signal` aborts the request (ADR-0663): the report sweep deletes under an object's lock and bounds
   * the delete the way a write is bounded.
   */
  async deleteObject(key: string, options: { readonly signal?: AbortSignal } = {}): Promise<void> {
    const response = await this.send("DeleteObject", "DELETE", key, [], {}, null, options.signal);
    // 404 is "already gone", which is the state a delete asks for.
    if (response.status === 404) return;
    if (response.status < 200 || response.status >= 300) await this.fail("DeleteObject", response);
  }

  async listPage(prefix: string, continuationToken: string | null): Promise<ListObjectsPage> {
    const query: (readonly [string, string])[] = [
      ["list-type", "2"],
      ["prefix", prefix],
    ];
    if (continuationToken !== null) query.push(["continuation-token", continuationToken]);
    const response = await this.send("ListObjectsV2", "GET", null, query, {}, null);
    if (response.status < 200 || response.status >= 300)
      return this.fail("ListObjectsV2", response);
    return parseListObjectsV2(await response.text());
  }

  /** Deletes at most `S3_DELETE_BATCH_LIMIT` keys, answering per key. */
  async deleteObjects(keys: readonly string[]): Promise<{
    readonly deleted: readonly string[];
    readonly errors: readonly { readonly key: string; readonly code: string }[];
  }> {
    if (keys.length === 0) return { deleted: [], errors: [] };
    if (keys.length > S3_DELETE_BATCH_LIMIT) {
      throw new Error(`DeleteObjects takes at most ${S3_DELETE_BATCH_LIMIT.toString()} keys`);
    }
    const body = buildDeleteObjectsXml(keys);
    // Content-MD5 is required by S3 and MinIO for this one operation.
    const md5 = createHash("md5").update(body).digest("base64");
    const response = await this.send(
      "DeleteObjects",
      "POST",
      null,
      [["delete", ""]],
      { "content-md5": md5, "content-type": "application/xml" },
      body,
    );
    if (response.status < 200 || response.status >= 300)
      return this.fail("DeleteObjects", response);
    return parseDeleteResult(await response.text());
  }

  /**
   * Whether the bucket keeps versions (`GetBucketVersioning`). A plain `DeleteObject` on a versioned
   * bucket removes nothing: it adds a delete marker and every earlier version stays, readable by
   * anyone who can list versions. A caller that means "gone" asks this first and, for `enabled` or
   * `suspended`, deletes each version — `deleteAllVersions`.
   */
  async versioning(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<BucketVersioningState> {
    const response = await this.send(
      "GetBucketVersioning",
      "GET",
      null,
      [["versioning", ""]],
      {},
      null,
      options.signal,
    );
    if (response.status < 200 || response.status >= 300)
      return this.fail("GetBucketVersioning", response);
    return parseBucketVersioning(await response.text());
  }

  /** One page of `ListObjectVersions` under `prefix`, versions and delete markers together. */
  async listVersionsPage(
    prefix: string,
    marker: { readonly keyMarker: string; readonly versionIdMarker: string | null } | null,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ListVersionsPage> {
    const query: (readonly [string, string])[] = [
      ["versions", ""],
      ["prefix", prefix],
    ];
    if (marker !== null) {
      query.push(["key-marker", marker.keyMarker]);
      if (marker.versionIdMarker !== null)
        query.push(["version-id-marker", marker.versionIdMarker]);
    }
    const response = await this.send(
      "ListObjectVersions",
      "GET",
      null,
      query,
      {},
      null,
      options.signal,
    );
    if (response.status < 200 || response.status >= 300)
      return this.fail("ListObjectVersions", response);
    return parseListObjectVersions(await response.text());
  }

  /** Deletes at most `S3_DELETE_BATCH_LIMIT` named versions, answering per version. */
  async deleteVersions(
    versions: readonly VersionToDelete[],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<DeleteVersionsResult> {
    if (versions.length === 0) return { deleted: [], errors: [] };
    if (versions.length > S3_DELETE_BATCH_LIMIT) {
      throw new Error(`DeleteObjects takes at most ${S3_DELETE_BATCH_LIMIT.toString()} versions`);
    }
    const body = buildDeleteVersionsXml(versions);
    const md5 = createHash("md5").update(body).digest("base64");
    const response = await this.send(
      "DeleteObjects",
      "POST",
      null,
      [["delete", ""]],
      { "content-md5": md5, "content-type": "application/xml" },
      body,
      options.signal,
    );
    if (response.status < 200 || response.status >= 300)
      return this.fail("DeleteObjects", response);
    return parseDeleteVersionsResult(await response.text());
  }

  /**
   * Deletes every version of exactly one key, and every delete marker, so nothing of the object is
   * left in a versioned bucket. Answers how many versions it deleted (0 when the key held none).
   *
   * The listing is by prefix, so it also names keys that merely start with this one (`a.csv` lists
   * `a.csvx`); those are filtered out, never deleted. S3 orders a listing by key, so the walk stops
   * at the first page that has moved past the key. A per-version error throws, naming the code: the
   * object is then not gone, and a caller that counted it as deleted would be wrong about storage.
   */
  async deleteAllVersions(
    key: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<number> {
    const mine: VersionToDelete[] = [];
    let marker: { keyMarker: string; versionIdMarker: string | null } | null = null;
    for (;;) {
      const page: ListVersionsPage = await this.listVersionsPage(key, marker, options);
      let passed = false;
      for (const v of page.versions) {
        if (v.key === key) mine.push({ key: v.key, versionId: v.versionId });
        else if (v.key > key) passed = true;
      }
      if (passed || page.nextKeyMarker === null) break;
      marker = { keyMarker: page.nextKeyMarker, versionIdMarker: page.nextVersionIdMarker };
    }
    let deleted = 0;
    for (let i = 0; i < mine.length; i += S3_DELETE_BATCH_LIMIT) {
      const result = await this.deleteVersions(mine.slice(i, i + S3_DELETE_BATCH_LIMIT), options);
      if (result.errors.length > 0) {
        throw new S3RequestFailed("DeleteObjects", 200, result.errors[0]?.code ?? "per_key_error");
      }
      deleted += result.deleted.length;
    }
    return deleted;
  }

  /**
   * `erasePrefix` for a versioned bucket (ADR-0657): deletes **every version and every delete marker**
   * under `prefix`, then lists the versions again and refuses unless none is left.
   *
   * In a bucket whose versioning is enabled or suspended, `erasePrefix`'s plain `DeleteObjects` adds a
   * delete marker per key and leaves every version in place, so the plain listing comes back empty
   * while the objects are still stored and readable by anyone who can list versions. This walks
   * `ListObjectVersions` instead and names each version by id.
   *
   * Like `erasePrefix` it re-lists from the start after each batch rather than following a marker past
   * versions it has just removed, and it refuses rather than loops on a store that answers "deleted"
   * and goes on listing a version. The empty listing it ends on is the evidence.
   */
  async eraseAllVersionsUnderPrefix(
    prefix: string,
    hooks: {
      /** Called with each batch before it is deleted, `erasePrefix`'s hook for its reason. */
      readonly beforeDelete?: (batch: readonly ListedVersion[]) => Promise<void>;
    } = {},
  ): Promise<{ readonly erased: readonly ListedVersion[] }> {
    const erased: ListedVersion[] = [];
    const reportedDeleted = new Set<string>();
    const id = (v: { readonly key: string; readonly versionId: string }): string =>
      JSON.stringify([v.key, v.versionId]);
    for (;;) {
      const page = await this.listVersionsPage(prefix, null);
      if (page.versions.length === 0) return { erased };
      if (page.versions.some((v) => reportedDeleted.has(id(v)))) {
        throw new S3PrefixNotEmpty(page.versions.length);
      }
      const batch = page.versions.slice(0, S3_DELETE_BATCH_LIMIT);
      if (hooks.beforeDelete !== undefined) await hooks.beforeDelete(batch);
      const result = await this.deleteVersions(
        batch.map((v) => ({ key: v.key, versionId: v.versionId })),
      );
      if (result.errors.length > 0) {
        throw new S3RequestFailed("DeleteObjects", 200, result.errors[0]?.code ?? "per_key_error");
      }
      const deleted = new Set(result.deleted.map(id));
      if (deleted.size === 0) throw new S3PrefixNotEmpty(page.versions.length);
      for (const v of batch) {
        if (deleted.has(id(v))) {
          erased.push(v);
          reportedDeleted.add(id(v));
        }
      }
    }
  }

  /**
   * Deletes every object under `prefix` and then **lists again**, refusing unless the prefix is
   * empty. The second listing is the evidence: a `DeleteObjects` that answers 200 can still report
   * per-key errors, and an erasure attested from the deletions alone would count what was asked for
   * rather than what is gone.
   */
  async erasePrefix(
    prefix: string,
    hooks: {
      /**
       * Called with each batch before it is deleted, so a caller can commit a record of what it is
       * about to remove — the erasure's own count survives a failure that follows it.
       */
      readonly beforeDelete?: (batch: readonly ListedObject[]) => Promise<void>;
    } = {},
  ): Promise<{ readonly erased: readonly ListedObject[] }> {
    const erased: ListedObject[] = [];
    const reportedDeleted = new Set<string>();
    // Re-listed from the start after each batch, so the walk does not depend on a continuation
    // token staying valid while the keys it points past are removed. It terminates because every
    // round must delete a key no earlier round deleted: a store that answers "deleted" and goes on
    // listing the key is refused rather than looped on.
    for (;;) {
      const page = await this.listPage(prefix, null);
      if (page.objects.length === 0) return { erased };
      if (page.objects.some((o) => reportedDeleted.has(o.key))) {
        throw new S3PrefixNotEmpty(page.objects.length);
      }
      const batch = page.objects.slice(0, S3_DELETE_BATCH_LIMIT);
      if (hooks.beforeDelete !== undefined) await hooks.beforeDelete(batch);
      const result = await this.deleteObjects(batch.map((o) => o.key));
      if (result.errors.length > 0) {
        throw new S3RequestFailed("DeleteObjects", 200, result.errors[0]?.code ?? "per_key_error");
      }
      const deleted = new Set(result.deleted);
      if (deleted.size === 0) throw new S3PrefixNotEmpty(page.objects.length);
      for (const o of batch) {
        if (deleted.has(o.key)) {
          erased.push(o);
          reportedDeleted.add(o.key);
        }
      }
    }
  }
}
