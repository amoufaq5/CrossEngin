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
  return { kind: "configured", config, keyPrefix, addressingDeclared: addressingRaw !== undefined };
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
    await opts.objects.erasePrefix(tenantObjectPrefix(opts.keyPrefix, tenantId), {
      beforeDelete: async (batch) => {
        const known = await opts.store.knownKeys(
          tenantId,
          batch.map((o) => o.key),
        );
        for (const o of batch) {
          if (known.get(o.key)?.status !== "available") {
            extra.count += 1;
            extra.bytes += o.size;
          }
        }
      },
    });
    const tally = await opts.store.availableTally(tenantId);
    return {
      bucket: opts.objects.bucket,
      fileCount: tally.fileCount + extra.count,
      storageBytes: tally.storageBytes + extra.bytes,
      erasedAt: (opts.clock ?? ((): Date => new Date()))().toISOString(),
    };
  };
}

/** The global `fetch`, narrowed. Separate so a test can hand the store its own. */
export const globalS3Fetch: S3Fetch = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
