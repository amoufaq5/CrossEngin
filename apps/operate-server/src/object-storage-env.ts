import {
  S3ObjectStore,
  S3_ADDRESSING_STYLES,
  type S3AddressingStyle,
  type S3Fetch,
  type S3ObjectStoreConfig,
} from "@crossengin/files-s3";
import type { ObjectStorageEraser } from "@crossengin/tenant-lifecycle-pg";

import type { PostgresFileStore } from "./file-store.js";
import { tenantObjectPrefix } from "./file-service.js";

/**
 * Object storage from the environment (ADR-0487).
 *
 * From the environment and never from flags, because two of the values are a credential and argv
 * is readable by anyone who can run `ps` (ADR-0301) — `delivery-senders-env.ts`' rule. Absent is a
 * deployment shape and not an error; **partial is refused by name**, because a half-configured
 * bucket would boot, report storage as available and fail on the first upload, which is the
 * looks-healthy failure this repo keeps finding.
 */

export const OBJECT_STORAGE_VARS = {
  endpoint: "OBJECT_STORAGE_ENDPOINT",
  region: "OBJECT_STORAGE_REGION",
  bucket: "OBJECT_STORAGE_BUCKET",
  accessKeyId: "OBJECT_STORAGE_ACCESS_KEY_ID",
  secretAccessKey: "OBJECT_STORAGE_SECRET_ACCESS_KEY",
  sessionToken: "OBJECT_STORAGE_SESSION_TOKEN",
  addressing: "OBJECT_STORAGE_ADDRESSING",
  keyPrefix: "OBJECT_STORAGE_KEY_PREFIX",
} as const;

/**
 * Where this deployment wrote before (ADR-0647): earlier buckets on the same endpoint and credentials,
 * and earlier key prefixes, comma-separated. Read only by the declared-report object sweep, so an
 * expired object written before the bucket or prefix changed is still deleted where it was written
 * rather than stranded. Optional, and not part of the all-or-none rule above: neither names a
 * credential, and each is meaningful only once storage is configured.
 */
export const OBJECT_STORAGE_PREVIOUS_VARS = {
  buckets: "OBJECT_STORAGE_PREVIOUS_BUCKETS",
  keyPrefixes: "OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES",
} as const;

/** The token in `OBJECT_STORAGE_PREVIOUS_KEY_PREFIXES` for a deployment that once had no prefix. */
export const NO_KEY_PREFIX_TOKEN = "none";

const REQUIRED = ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey"] as const;

/**
 * `path` unless declared, because it is the one style all four providers this is written for serve
 * for every bucket name: a virtual-host bucket needs a DNS-valid name and, on a custom domain, a
 * wildcard certificate — so the default that works everywhere is the honest one, and the boot line
 * names the style either way.
 */
export const DEFAULT_ADDRESSING: S3AddressingStyle = "path";

export type ObjectStorageEnv =
  | { readonly kind: "absent" }
  | {
      readonly kind: "configured";
      readonly config: S3ObjectStoreConfig;
      readonly keyPrefix: string;
      readonly addressingDeclared: boolean;
      /** Earlier buckets, never including the configured one (ADR-0647). */
      readonly previousBuckets: readonly string[];
      /** Earlier key prefixes, `""` for none, never including the configured one (ADR-0647). */
      readonly previousKeyPrefixes: readonly string[];
    }
  | { readonly kind: "refused"; readonly reason: string };

const KEY_PREFIX_RE = /^[a-z0-9][a-z0-9/_-]*\/$/;

export function resolveObjectStorageEnv(
  env: Readonly<Record<string, string | undefined>>,
): ObjectStorageEnv {
  const read = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === "" ? undefined : v.trim();
  };
  const present = Object.values(OBJECT_STORAGE_VARS).filter((name) => read(name) !== undefined);
  if (present.length === 0) return { kind: "absent" };
  const missing = REQUIRED.filter((k) => read(OBJECT_STORAGE_VARS[k]) === undefined).map(
    (k) => OBJECT_STORAGE_VARS[k],
  );
  if (missing.length > 0) {
    return {
      kind: "refused",
      reason:
        `object storage is partly configured: ${present.join(", ")} set and ${missing.join(", ")} not;` +
        " set every required variable or none",
    };
  }
  const addressingRaw = read(OBJECT_STORAGE_VARS.addressing);
  if (
    addressingRaw !== undefined &&
    !(S3_ADDRESSING_STYLES as readonly string[]).includes(addressingRaw)
  ) {
    return {
      kind: "refused",
      reason: `${OBJECT_STORAGE_VARS.addressing} must be one of ${S3_ADDRESSING_STYLES.join(", ")}`,
    };
  }
  const keyPrefix = read(OBJECT_STORAGE_VARS.keyPrefix) ?? "";
  if (keyPrefix !== "" && !KEY_PREFIX_RE.test(keyPrefix)) {
    return {
      kind: "refused",
      reason: `${OBJECT_STORAGE_VARS.keyPrefix} must be lower-case path segments ending in '/', e.g. 'crossengin/'`,
    };
  }
  const secret = read(OBJECT_STORAGE_VARS.secretAccessKey) ?? "";
  // The signing chain's first HMAC key is "AWS4" + the secret, which must reach 16 bytes.
  if (secret.length < 12) {
    return {
      kind: "refused",
      reason: `${OBJECT_STORAGE_VARS.secretAccessKey} is too short to be a secret key`,
    };
  }
  const sessionToken = read(OBJECT_STORAGE_VARS.sessionToken);
  const config: S3ObjectStoreConfig = {
    endpoint: read(OBJECT_STORAGE_VARS.endpoint) ?? "",
    region: read(OBJECT_STORAGE_VARS.region) ?? "",
    bucket: read(OBJECT_STORAGE_VARS.bucket) ?? "",
    addressing: (addressingRaw as S3AddressingStyle | undefined) ?? DEFAULT_ADDRESSING,
    credentials: {
      accessKeyId: read(OBJECT_STORAGE_VARS.accessKeyId) ?? "",
      secretAccessKey: secret,
      ...(sessionToken !== undefined ? { sessionToken } : {}),
    },
  };
  try {
    // The constructor is the validation: an endpoint with a path, a non-http scheme or a malformed
    // bucket name is refused here, at boot, instead of on the first request.
    new S3ObjectStore(config, () => Promise.reject(new Error("unused")));
  } catch (err) {
    return {
      kind: "refused",
      reason: err instanceof Error ? err.message : "invalid object storage configuration",
    };
  }
  const list = (name: string): string[] =>
    (read(name) ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v !== "");
  const previousBuckets: string[] = [];
  for (const b of list(OBJECT_STORAGE_PREVIOUS_VARS.buckets)) {
    try {
      new S3ObjectStore({ ...config, bucket: b }, () => Promise.reject(new Error("unused")));
    } catch {
      return {
        kind: "refused",
        reason: `${OBJECT_STORAGE_PREVIOUS_VARS.buckets} names '${b}', which is not a valid bucket name`,
      };
    }
    if (b !== config.bucket && !previousBuckets.includes(b)) previousBuckets.push(b);
  }
  const previousKeyPrefixes: string[] = [];
  for (const raw of list(OBJECT_STORAGE_PREVIOUS_VARS.keyPrefixes)) {
    const p = raw === NO_KEY_PREFIX_TOKEN ? "" : raw;
    if (p !== "" && !KEY_PREFIX_RE.test(p)) {
      return {
        kind: "refused",
        reason: `${OBJECT_STORAGE_PREVIOUS_VARS.keyPrefixes} names '${raw}'; each must be lower-case path segments ending in '/', or '${NO_KEY_PREFIX_TOKEN}' for no prefix`,
      };
    }
    if (p !== keyPrefix && !previousKeyPrefixes.includes(p)) previousKeyPrefixes.push(p);
  }
  return {
    kind: "configured",
    config,
    keyPrefix,
    addressingDeclared: addressingRaw !== undefined,
    previousBuckets,
    previousKeyPrefixes,
  };
}

/** The boot line. Names the endpoint's origin, the bucket and the style — never a credential. */
export function formatObjectStorage(resolved: ObjectStorageEnv, routesMounted: boolean): string {
  switch (resolved.kind) {
    case "absent":
      return (
        "[files] object storage: not configured — a `file` field refuses every value" +
        " (file_storage_unavailable) and no deletion can erase objects; set OBJECT_STORAGE_* to enable"
      );
    case "refused":
      return `[files] object storage: refused — ${resolved.reason}`;
    case "configured":
      return (
        `[files] object storage: ${resolved.config.endpoint} bucket ${resolved.config.bucket}` +
        ` (${resolved.config.addressing}-style${resolved.addressingDeclared ? "" : ", the default"},` +
        ` region ${resolved.config.region}${resolved.keyPrefix !== "" ? `, key prefix ${resolved.keyPrefix}` : ""})` +
        (resolved.previousBuckets.length + resolved.previousKeyPrefixes.length > 0
          ? `; expired report objects are also deleted where they were written before` +
            (resolved.previousBuckets.length > 0
              ? ` (bucket(s) ${resolved.previousBuckets.join(", ")})`
              : "") +
            (resolved.previousKeyPrefixes.length > 0
              ? ` (key prefix(es) ${resolved.previousKeyPrefixes.map((p) => (p === "" ? NO_KEY_PREFIX_TOKEN : p)).join(", ")})`
              : "")
          : "") +
        (routesMounted
          ? "; /v1/files is mounted and the Article 17 erasure empties each tenant's prefix"
          : "; /v1/files is NOT mounted (--file-routes), so nothing can be uploaded, while the" +
            " Article 17 erasure still empties each tenant's prefix")
      );
  }
}

/**
 * The deletion pipeline's object-storage eraser (ADR-0487): empties the tenant's prefix and reports
 * the files it removed.
 *
 * The figure is every `available` file — `complete` checked that each had an object — plus any
 * object this attempt found that is **not** an available file's: an upload that was put and never
 * completed, or an object no row names (written to the bucket outside this platform). The first
 * half is durable: it is read from rows the deletion's own rollback restores, so a retry that finds
 * the prefix already empty reports it again. The second half is per attempt, since after the first
 * attempt nothing records that those objects existed.
 *
 * **It asks the bucket whether it keeps versions first** (ADR-0657). A plain delete in a bucket whose
 * versioning is enabled or suspended adds a delete marker and keeps every version, so the prefix
 * would list empty while every object the tenant ever stored was still there for anyone who can list
 * versions. A versioned bucket is emptied version by version, delete markers included, and the
 * attestation says which kind of delete was done and how many versions it removed. A probe that fails
 * is a failed erasure: guessing "unversioned" would attest a deletion of bytes that are still stored.
 *
 * Every read here is a plain `SELECT` on the serving connection. The deletion has already deleted
 * these rows inside its own uncommitted transaction, so an `UPDATE` would wait on that transaction
 * while it waits on this (ADR-0487's first draft marked rows `deleting` and hung exactly so).
 */
export function buildObjectStorageEraser(opts: {
  readonly store: PostgresFileStore;
  readonly objects: S3ObjectStore;
  readonly keyPrefix: string;
  readonly clock?: () => Date;
}): ObjectStorageEraser {
  return async (tenantId) => {
    const extra = { count: 0, bytes: 0 };
    const prefix = tenantObjectPrefix(opts.keyPrefix, tenantId);
    const notAvailable = async (keys: readonly string[]): Promise<Set<string>> => {
      const known = await opts.store.knownKeys(tenantId, keys);
      return new Set(keys.filter((k) => known.get(k)?.status !== "available"));
    };
    const bucketVersioning = await opts.objects.versioning();
    let versionsDeleted = 0;
    let deleteMarkersDeleted = 0;
    if (bucketVersioning === "unversioned") {
      await opts.objects.erasePrefix(prefix, {
        beforeDelete: async (batch) => {
          const stray = await notAvailable(batch.map((o) => o.key));
          for (const o of batch) {
            if (stray.has(o.key)) {
              extra.count += 1;
              extra.bytes += o.size;
            }
          }
        },
      });
    } else {
      // A key is counted as an object once, from its current version, the first time any version of
      // it is listed: the walk re-lists from the start after each batch, and S3 promotes the next
      // older version when the current one is deleted by id, so a later round would otherwise count
      // that promoted version as an object of its own.
      const keysSeen = new Set<string>();
      const { erased } = await opts.objects.eraseAllVersionsUnderPrefix(prefix, {
        beforeDelete: async (batch) => {
          const current = batch.filter(
            (v) => v.isLatest && !v.deleteMarker && !keysSeen.has(v.key),
          );
          for (const v of batch) keysSeen.add(v.key);
          if (current.length === 0) return;
          const stray = await notAvailable(current.map((v) => v.key));
          for (const v of current) {
            if (stray.has(v.key)) {
              extra.count += 1;
              extra.bytes += v.size;
            }
          }
        },
      });
      for (const v of erased) {
        if (v.deleteMarker) deleteMarkersDeleted += 1;
        else versionsDeleted += 1;
      }
    }
    const tally = await opts.store.availableTally(tenantId);
    return {
      bucket: opts.objects.bucket,
      fileCount: tally.fileCount + extra.count,
      storageBytes: tally.storageBytes + extra.bytes,
      erasedAt: (opts.clock ?? ((): Date => new Date()))().toISOString(),
      versioning: { bucketVersioning, versionsDeleted, deleteMarkersDeleted },
    };
  };
}

/** The global `fetch`, narrowed. Separate so a test can hand the store its own. */
export const globalS3Fetch: S3Fetch = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    // A bounded put aborts its request (ADR-0657); dropping the signal here would leave the upload
    // running after its caller gave up and released the lock it was written under.
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
