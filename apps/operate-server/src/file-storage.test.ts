import { createHash } from "node:crypto";

import {
  S3ObjectStore,
  type S3Fetch,
  type S3ObjectStoreConfig,
  type S3Response,
} from "@crossengin/files-s3";
import type { PgConnection, PgQueryResult, UnreadableRow } from "@crossengin/kernel-pg";
import type { FileActor } from "@crossengin/operate-runtime";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { PostgresFileStore } from "./file-store.js";
import {
  FILE_AUDIT_OPERATIONS,
  ObjectFileService,
  tenantObjectPrefix,
  type FileAuditEvent,
} from "./file-service.js";
import {
  DEFAULT_FILE_CONTENT_TYPES,
  DEFAULT_FILE_MAX_BYTES,
  parseFileContentType,
  parseFileMaxBytes,
  parseFileUrlTtlSeconds,
} from "./file-route-options.js";
import {
  OBJECT_STORAGE_VARS,
  buildObjectStorageEraser,
  formatObjectStorage,
  OBJECT_STORAGE_PREVIOUS_VARS,
  resolveObjectStorageEnv,
} from "./object-storage-env.js";

/*
 * The object-storage half of ADR-0487, offline.
 *
 * The connection fake models `meta.files`' one policy: a statement issued with no tenant context
 * sees no row and an insert under another tenant's context is refused, which is the only way a fake
 * can catch a statement that forgot `withTenantContext` (ADR-0333). Every statement passes
 * `assertBindArity` (ADR-0370), and a statement the fake does not recognise **throws** rather than
 * answering `{rows: []}`, so a changed statement cannot pass vacuously (ADR-0350). The bucket fake
 * answers the operations `S3ObjectStore` issues; signature verification is the live harness's job,
 * not this file's.
 */

type FileRowShape = Record<string, unknown> & {
  id: string;
  tenant_id: string;
  storage_key: string;
  status: string;
  size_bytes: number;
};

interface FakeFilesDb {
  readonly conn: PgConnection;
  readonly rows: FileRowShape[];
  readonly statements: {
    readonly sql: string;
    readonly params: readonly unknown[];
    readonly tenant: string | null;
  }[];
  /** Makes the next `n` statements matching `pattern` throw. */
  failNext(pattern: RegExp, n?: number): void;
}

const COLUMN_ORDER = [
  "id",
  "tenant_id",
  "storage_key",
  "filename",
  "mime_type",
  "size_bytes",
  "checksum_sha256",
  "uploaded_by",
  "data_class",
  "region",
  "owner_entity",
  "owner_field",
] as const;

function fakeFilesDb(): FakeFilesDb {
  const rows: FileRowShape[] = [];
  const statements: FakeFilesDb["statements"][number][] = [];
  const failures: { pattern: RegExp; left: number }[] = [];

  const visible = (tenant: string | null): FileRowShape[] =>
    tenant === null ? [] : rows.filter((r) => r.tenant_id === tenant);

  const result = <T>(
    found: readonly Record<string, unknown>[],
    rowCount?: number,
  ): PgQueryResult<T> =>
    ({ rows: found as unknown as T[], rowCount: rowCount ?? found.length }) as PgQueryResult<T>;

  const makeConn = (state: { tenant: string | null }): PgConnection => {
    const conn: PgConnection = {
      async query<T>(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult<T>> {
        assertBindArity(sql, params);
        statements.push({ sql, params, tenant: state.tenant });
        const failure = failures.find((f) => f.left > 0 && f.pattern.test(sql));
        if (failure !== undefined) {
          failure.left -= 1;
          throw new Error("injected failure");
        }
        if (/set_config\('app\.current_tenant_id'/.test(sql)) {
          state.tenant = String(params[0]);
          return result<T>([{ set_config: params[0] }]);
        }
        const p = (i: number): unknown => params[i - 1];
        if (/^INSERT INTO meta\.files/.test(sql)) {
          if (state.tenant !== p(2))
            throw new Error("42501 new row violates row-level security policy");
          const row: Record<string, unknown> = {
            status: "uploading",
            uploaded_at: new Date("2026-12-12T10:00:00Z"),
          };
          COLUMN_ORDER.forEach((c, i) => (row[c] = params[i]));
          if (rows.some((r) => r.id === row.id)) throw new Error("23505 duplicate key");
          rows.push(row as FileRowShape);
          return result<T>([row]);
        }
        if (/^SELECT id, tenant_id.* WHERE tenant_id = \$1 AND id = \$2$/.test(sql)) {
          return result<T>(
            visible(state.tenant).filter((r) => r.tenant_id === p(1) && r.id === p(2)),
          );
        }
        if (/^UPDATE meta\.files SET status = 'available'/.test(sql)) {
          const hit = visible(state.tenant).filter(
            (r) => r.tenant_id === p(1) && r.id === p(2) && r.status === "uploading",
          );
          for (const r of hit) r.status = "available";
          return result<T>(hit);
        }
        if (/ORDER BY id LIMIT \$3$/.test(sql)) {
          const after = p(2) as string | null;
          const found = visible(state.tenant)
            .filter((r) => r.tenant_id === p(1) && (after === null || r.id > after))
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, Number(p(3)));
          return result<T>(found);
        }
        if (/id = ANY\(\$2::uuid\[\]\)/.test(sql)) {
          const ids = p(2) as string[];
          return result<T>(
            visible(state.tenant).filter((r) => r.tenant_id === p(1) && ids.includes(r.id)),
          );
        }
        if (/^DELETE FROM meta\.files/.test(sql)) {
          const before = rows.length;
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            const r = rows[i];
            if (
              r !== undefined &&
              r.tenant_id === state.tenant &&
              r.tenant_id === p(1) &&
              r.id === p(2)
            ) {
              rows.splice(i, 1);
            }
          }
          return result<T>([], before - rows.length);
        }
        if (/^SELECT storage_key, status FROM/.test(sql)) {
          const keys = p(2) as string[];
          return result<T>(
            visible(state.tenant)
              .filter((r) => r.tenant_id === p(1) && keys.includes(r.storage_key))
              .map((r) => ({ storage_key: r.storage_key, status: r.status })),
          );
        }
        if (/^SELECT count\(\*\) AS n/.test(sql)) {
          const hit = visible(state.tenant).filter(
            (r) => r.tenant_id === p(1) && r.status === "available",
          );
          return result<T>([
            {
              n: String(hit.length),
              bytes: String(hit.reduce((s, r) => s + Number(r.size_bytes), 0)),
            },
          ]);
        }
        throw new Error(`fakeFilesDb: unrecognised statement: ${sql}`);
      },
      async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
        // A transaction-local setting lasts for the transaction alone.
        return fn(makeConn({ tenant: state.tenant }));
      },
      async withAdvisoryLock<T>(_key: bigint, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
      async close(): Promise<void> {},
    };
    return conn;
  };

  return {
    conn: makeConn({ tenant: null }),
    rows,
    statements,
    failNext(pattern, n = 1) {
      failures.push({ pattern, left: n });
    },
  };
}

function response(status: number, body = "", headers: Record<string, string> = {}): S3Response {
  return {
    status,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body).buffer as ArrayBuffer),
  };
}

interface FakeVersion {
  readonly key: string;
  readonly versionId: string;
  readonly deleteMarker: boolean;
  readonly size: number;
}

interface FakeBucket {
  readonly fetch: S3Fetch;
  readonly objects: Map<string, string>;
  readonly methods: string[];
  /** Makes the store answer 503 to every request while set. */
  down: boolean;
  /**
   * `null` is a bucket never versioned. Set, the bucket also answers `?versions`, a plain delete adds
   * a delete marker and leaves the versions, and a delete naming a version removes exactly it — S3's
   * behaviour, which is what makes a plain delete in a versioned bucket keep the bytes (ADR-0657).
   */
  versioning: "Enabled" | "Suspended" | null;
  /** Every version and delete marker, oldest first per key, while versioning is set. */
  readonly versions: FakeVersion[];
}

/** An in-memory bucket (`files` unless named) answering what `S3ObjectStore` issues, path-style. */
function fakeBucket(name = "files"): FakeBucket {
  const objects = new Map<string, string>();
  const methods: string[] = [];
  const versions: FakeVersion[] = [];
  let serial = 0;
  const latestOf = (key: string): FakeVersion | undefined =>
    versions.filter((v) => v.key === key).at(-1);
  const bucket: FakeBucket = {
    objects,
    methods,
    down: false,
    versioning: null,
    versions,
    fetch: (url, init) => {
      methods.push(init.method);
      if (bucket.down)
        return Promise.resolve(response(503, "<Error><Code>SlowDown</Code></Error>"));
      const u = new URL(url);
      const key = decodeURIComponent(u.pathname.slice(`/${name}`.length).replace(/^\//, ""));
      const body = typeof init.body === "string" ? init.body : "";
      if (init.method === "GET" && u.searchParams.has("versioning")) {
        return Promise.resolve(
          response(
            200,
            bucket.versioning === null
              ? "<VersioningConfiguration/>"
              : `<VersioningConfiguration><Status>${bucket.versioning}</Status></VersioningConfiguration>`,
          ),
        );
      }
      if (init.method === "GET" && u.searchParams.has("versions")) {
        const prefix = u.searchParams.get("prefix") ?? "";
        // Newest first within a key, as S3 lists them; one page, since nothing here needs more.
        const listed = [...versions]
          .filter((v) => v.key.startsWith(prefix))
          .sort((a, b) =>
            a.key === b.key ? (a.versionId < b.versionId ? 1 : -1) : a.key < b.key ? -1 : 1,
          )
          .map((v) => {
            const latest = latestOf(v.key) === v ? "true" : "false";
            return v.deleteMarker
              ? `<DeleteMarker><Key>${v.key}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${latest}</IsLatest></DeleteMarker>`
              : `<Version><Key>${v.key}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${latest}</IsLatest><Size>${v.size.toString()}</Size></Version>`;
          })
          .join("");
        return Promise.resolve(
          response(
            200,
            `<ListVersionsResult><IsTruncated>false</IsTruncated>${listed}</ListVersionsResult>`,
          ),
        );
      }
      if (init.method === "POST" && u.searchParams.has("delete") && bucket.versioning !== null) {
        const named = [
          ...body.matchAll(/<Key>([^<]*)<\/Key>(?:<VersionId>([^<]*)<\/VersionId>)?/g),
        ].map((m) => ({ key: m[1] ?? "", versionId: m[2] ?? null }));
        for (const n of named) {
          if (n.versionId === null) {
            // A plain delete: a marker on top, every version kept.
            serial += 1;
            versions.push({
              key: n.key,
              versionId: `m${serial.toString().padStart(4, "0")}`,
              deleteMarker: true,
              size: 0,
            });
          } else {
            const i = versions.findIndex((v) => v.key === n.key && v.versionId === n.versionId);
            if (i >= 0) versions.splice(i, 1);
          }
          const latest = latestOf(n.key);
          if (latest === undefined || latest.deleteMarker) objects.delete(n.key);
        }
        return Promise.resolve(
          response(
            200,
            `<DeleteResult>${named
              .map(
                (n) =>
                  `<Deleted><Key>${n.key}</Key>${n.versionId === null ? "" : `<VersionId>${n.versionId}</VersionId>`}</Deleted>`,
              )
              .join("")}</DeleteResult>`,
          ),
        );
      }
      if (init.method === "GET" && u.searchParams.get("list-type") === "2") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const contents = [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map(
            (k) =>
              `<Contents><Key>${k}</Key><Size>${(objects.get(k) ?? "").length.toString()}</Size></Contents>`,
          )
          .join("");
        return Promise.resolve(
          response(
            200,
            `<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
          ),
        );
      }
      if (init.method === "POST" && u.searchParams.has("delete")) {
        const keys = [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] ?? "");
        for (const k of keys) objects.delete(k);
        return Promise.resolve(
          response(
            200,
            `<DeleteResult>${keys.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("")}</DeleteResult>`,
          ),
        );
      }
      if (init.method === "HEAD") {
        const v = objects.get(key);
        return Promise.resolve(
          v === undefined
            ? response(404)
            : response(200, "", { "content-length": v.length.toString() }),
        );
      }
      if (init.method === "GET") {
        const v = objects.get(key);
        return Promise.resolve(v === undefined ? response(404) : response(200, v));
      }
      if (init.method === "DELETE") {
        objects.delete(key);
        return Promise.resolve(response(204));
      }
      return Promise.resolve(response(400, "<Error><Code>Unexpected</Code></Error>"));
    },
  };
  return bucket;
}

const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TENANT_B = "00000000-0000-4000-8000-00000000000b";
const USER = "00000000-0000-4000-8000-0000000000a1";
const NOW = new Date("2026-12-12T10:00:00Z");
const CONFIG: S3ObjectStoreConfig = {
  endpoint: "https://s3.example.test",
  region: "eu-central-1",
  bucket: "files",
  addressing: "path",
  credentials: { accessKeyId: "AKIDFAKE", secretAccessKey: "fake-secret-key-for-tests" },
};
const ACTOR: FileActor = {
  principalId: USER,
  userId: USER,
  roles: ["erp_admin"],
  requestId: "req_1",
};

function harness(opts: { audit?: (e: FileAuditEvent) => Promise<void>; keyPrefix?: string } = {}) {
  const db = fakeFilesDb();
  const bucket = fakeBucket();
  const unreadable: UnreadableRow[] = [];
  const store = new PostgresFileStore(db.conn, { onUnreadable: (r) => unreadable.push(r) });
  const objects = new S3ObjectStore(CONFIG, bucket.fetch, () => NOW);
  const events: FileAuditEvent[] = [];
  const service = new ObjectFileService({
    store,
    objects,
    keyPrefix: opts.keyPrefix ?? "",
    region: "eu-central-1",
    limits: { maxBytes: DEFAULT_FILE_MAX_BYTES, contentTypes: new Set(DEFAULT_FILE_CONTENT_TYPES) },
    urlTtlSeconds: 300,
    audit:
      opts.audit ??
      (async (e) => {
        events.push(e);
      }),
    clock: () => NOW,
  });
  return { db, bucket, store, objects, service, events, unreadable };
}

async function upload(
  h: ReturnType<typeof harness>,
  tenantId: string,
  bytes: string,
  checksum: string | null = null,
) {
  const res = await h.service.requestUpload({
    tenantId,
    actor: ACTOR,
    entity: "Expense",
    field: "receipt",
    filename: "receipt.pdf",
    contentType: "application/pdf",
    sizeBytes: bytes.length,
    checksumSha256: checksum,
    dataClass: "internal",
  });
  if (!res.ok) throw new Error(`upload refused: ${res.refusal}`);
  return res;
}

function keyOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\/files\//, ""));
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

describe("PostgresFileStore (ADR-0487)", () => {
  it("runs every statement under the row's own tenant context", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    await h.store.get(TENANT_A, up.file.id);
    await h.store.list(TENANT_A, { afterId: null, limit: 10 });
    await h.store.resolve(TENANT_A, [up.file.id]);
    await h.store.availableTally(TENANT_A);
    const work = h.db.statements.filter((s) => !/set_config/.test(s.sql));
    expect(work.length).toBeGreaterThan(4);
    expect(work.every((s) => s.tenant === TENANT_A)).toBe(true);
  });

  it("inserts the row as uploading, never letting the caller choose the status", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    expect(up.file.status).toBe("uploading");
    const insert = h.db.statements.find((s) => /^INSERT/.test(s.sql));
    expect(insert?.sql).toContain("'uploading'");
  });

  it("does not show one tenant's file to another", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    expect(await h.store.get(TENANT_B, up.file.id)).toBeNull();
    expect(await h.store.resolve(TENANT_B, [up.file.id])).toEqual([]);
  });

  it("keysets a list past a refused row and reports it rather than throwing", async () => {
    const h = harness();
    const a = await upload(h, TENANT_A, "a");
    await upload(h, TENANT_A, "b");
    const row = h.db.rows.find((r) => r.id === a.file.id);
    if (row !== undefined) row.status = "not_a_status";
    const page = await h.store.list(TENANT_A, { afterId: null, limit: 10 });
    expect(page.files).toHaveLength(1);
    expect(h.unreadable).toHaveLength(1);
    expect(h.unreadable[0]?.identity).toBe(a.file.id);
  });

  it("pages with a cursor taken from the last row read", async () => {
    const h = harness();
    for (const b of ["a", "b", "c"]) await upload(h, TENANT_A, b);
    const first = await h.store.list(TENANT_A, { afterId: null, limit: 2 });
    expect(first.files).toHaveLength(2);
    expect(first.nextAfterId).toBe(first.files[1]?.id);
    const second = await h.store.list(TENANT_A, { afterId: first.nextAfterId, limit: 2 });
    expect(second.files).toHaveLength(1);
    expect(second.nextAfterId).toBeNull();
  });
});

describe("ObjectFileService (ADR-0487)", () => {
  it("keys the object under the credential's tenant and signs what it constrains", async () => {
    const h = harness({ keyPrefix: "crossengin/" });
    const up = await upload(h, TENANT_A, "%PDF-1", sha("%PDF-1"));
    const key = keyOf(up.upload.url);
    expect(key.startsWith(`crossengin/t_${TENANT_A}/files/2026/12/${up.file.id}`)).toBe(true);
    expect(up.upload.method).toBe("PUT");
    expect(up.upload.headers).toMatchObject({
      "content-length": "6",
      "content-type": "application/pdf",
    });
    expect(up.upload.headers["x-amz-checksum-sha256"]).toBe(
      Buffer.from(sha("%PDF-1"), "hex").toString("base64"),
    );
    const signed = new URL(up.upload.url).searchParams.get("X-Amz-SignedHeaders");
    expect(signed).toBe("content-length;content-type;host;x-amz-checksum-sha256");
  });

  it("records the request before issuing the URL, and refuses when the record cannot be written", async () => {
    const h = harness({ audit: () => Promise.reject(new Error("down")) });
    const res = await h.service.requestUpload({
      tenantId: TENANT_A,
      actor: ACTOR,
      entity: "Expense",
      field: "receipt",
      filename: "r.pdf",
      contentType: "application/pdf",
      sizeBytes: 3,
      checksumSha256: null,
      dataClass: "internal",
    });
    expect(res).toMatchObject({ ok: false, refusal: "unrecordable" });
    expect(h.db.rows).toHaveLength(0);
  });

  it("refuses to complete before the object exists, then completes once it does", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    expect(await h.service.completeUpload(TENANT_A, up.file, ACTOR)).toMatchObject({
      ok: false,
      refusal: "object_missing",
    });
    h.bucket.objects.set(keyOf(up.upload.url), "%PDF-1");
    const done = await h.service.completeUpload(TENANT_A, up.file, ACTOR);
    expect(done).toMatchObject({ ok: true, file: { status: "available" } });
    expect(h.events.map((e) => e.operation)).toEqual([
      FILE_AUDIT_OPERATIONS.uploadRequested,
      FILE_AUDIT_OPERATIONS.uploadCompleted,
    ]);
    // The audit trail outlives the tenant's erasure, so it carries no filename (ADR-0487).
    expect(JSON.stringify(h.events)).not.toContain("receipt.pdf");
  });

  it("refuses an object whose size is not the one declared", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    h.bucket.objects.set(keyOf(up.upload.url), "%PDF-1-longer");
    expect(await h.service.completeUpload(TENANT_A, up.file, ACTOR)).toMatchObject({
      ok: false,
      refusal: "size_mismatch",
    });
    expect((await h.store.get(TENANT_A, up.file.id))?.status).toBe("uploading");
  });

  it("checks a declared digest against the bytes when the store keeps none", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1", sha("%PDF-1"));
    h.bucket.objects.set(keyOf(up.upload.url), "%PDF-2");
    expect(await h.service.completeUpload(TENANT_A, up.file, ACTOR)).toMatchObject({
      ok: false,
      refusal: "checksum_mismatch",
    });
    h.bucket.objects.set(keyOf(up.upload.url), "%PDF-1");
    expect(await h.service.completeUpload(TENANT_A, up.file, ACTOR)).toMatchObject({ ok: true });
    const done = h.events.find((e) => e.operation === FILE_AUDIT_OPERATIONS.uploadCompleted);
    expect(done?.detail).toEqual({ sizeBytes: 6, checksumVerified: true });
  });

  it("answers object_store_unavailable rather than throwing when the store is down", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    h.bucket.down = true;
    const res = await h.service.completeUpload(TENANT_A, up.file, ACTOR);
    expect(res).toMatchObject({ ok: false, refusal: "object_store_unavailable" });
    expect(JSON.stringify(res)).not.toContain("s3.example.test");
  });

  it("issues a download as an attachment after recording it", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    const res = await h.service.issueDownload(TENANT_A, up.file, ACTOR);
    if (!res.ok) throw new Error("refused");
    const disposition = new URL(res.download.url).searchParams.get("response-content-disposition");
    expect(disposition).toBe("attachment; filename*=UTF-8''receipt.pdf");
    expect(h.events.at(-1)?.operation).toBe(FILE_AUDIT_OPERATIONS.downloadIssued);
    expect(JSON.stringify(h.events)).not.toContain("X-Amz-Signature");
  });

  it("deletes the object before the row, and keeps the row when the store refuses", async () => {
    const h = harness();
    const up = await upload(h, TENANT_A, "%PDF-1");
    h.bucket.objects.set(keyOf(up.upload.url), "%PDF-1");
    h.bucket.down = true;
    expect(await h.service.remove(TENANT_A, up.file, ACTOR)).toMatchObject({ ok: false });
    expect(h.db.rows).toHaveLength(1);
    h.bucket.down = false;
    expect(await h.service.remove(TENANT_A, up.file, ACTOR)).toEqual({ ok: true });
    expect(h.db.rows).toHaveLength(0);
    expect(h.bucket.objects.size).toBe(0);
  });
});

describe("buildObjectStorageEraser (ADR-0487)", () => {
  async function completed(h: ReturnType<typeof harness>, tenantId: string, bytes: string) {
    const up = await upload(h, tenantId, bytes);
    h.bucket.objects.set(keyOf(up.upload.url), bytes);
    const done = await h.service.completeUpload(tenantId, up.file, ACTOR);
    if (!done.ok) throw new Error(done.refusal);
    return up;
  }

  it("empties the tenant's prefix and leaves every other tenant's objects", async () => {
    const h = harness();
    await completed(h, TENANT_A, "aaaa");
    const b = await completed(h, TENANT_B, "bb");
    const erase = buildObjectStorageEraser({
      store: h.store,
      objects: h.objects,
      keyPrefix: "",
      clock: () => NOW,
    });
    const result = await erase(TENANT_A);
    expect(result).toEqual({
      bucket: "files",
      fileCount: 1,
      storageBytes: 4,
      erasedAt: NOW.toISOString(),
      versioning: { bucketVersioning: "unversioned", versionsDeleted: 0, deleteMarkersDeleted: 0 },
      locations: [
        {
          bucket: "files",
          keyPrefix: "",
          current: true,
          bucketVersioning: "unversioned",
          objectsRemoved: 1,
          versionsDeleted: 0,
          deleteMarkersDeleted: 0,
        },
      ],
    });
    expect([...h.bucket.objects.keys()]).toEqual([keyOf(b.upload.url)]);
  });

  it("counts an uncompleted upload's object and a stray one on the attempt that sees them", async () => {
    const h = harness();
    await completed(h, TENANT_A, "aaaa");
    const pending = await upload(h, TENANT_A, "pp");
    h.bucket.objects.set(keyOf(pending.upload.url), "pp");
    h.bucket.objects.set(`${tenantObjectPrefix("", TENANT_A)}stray`, "xyz");
    const erase = buildObjectStorageEraser({ store: h.store, objects: h.objects, keyPrefix: "" });
    expect(await erase(TENANT_A)).toMatchObject({ fileCount: 3, storageBytes: 9 });
    // The retry after a rollback: the prefix is empty, and the available rows — which the rollback
    // restored — still carry the durable half of the figure.
    expect(await erase(TENANT_A)).toMatchObject({ fileCount: 1, storageBytes: 4 });
  });

  it("only reads the file rows, so it cannot wait on a deletion holding their locks", async () => {
    const h = harness();
    await completed(h, TENANT_A, "aaaa");
    const before = h.db.statements.length;
    await buildObjectStorageEraser({ store: h.store, objects: h.objects, keyPrefix: "" })(TENANT_A);
    const issued = h.db.statements.slice(before).filter((s) => !/set_config/.test(s.sql));
    expect(issued.length).toBeGreaterThan(0);
    expect(issued.every((s) => /^SELECT /.test(s.sql))).toBe(true);
  });

  it("answers zero for a tenant with nothing stored", async () => {
    const h = harness();
    const erase = buildObjectStorageEraser({ store: h.store, objects: h.objects, keyPrefix: "" });
    expect(await erase(TENANT_A)).toMatchObject({ fileCount: 0, storageBytes: 0 });
  });

  describe("every declared location (ADR-0663)", () => {
    function previousBucket(h: ReturnType<typeof harness>, name: string) {
      const fake = fakeBucket(name);
      const objects = new S3ObjectStore({ ...CONFIG, bucket: name }, fake.fetch, () => NOW);
      return { fake, objects, h };
    }

    it("empties the tenant's objects in every bucket under every prefix, and names each", async () => {
      const h = harness();
      await completed(h, TENANT_A, "aaaa");
      const old = previousBucket(h, "files-old");
      old.fake.versioning = "Enabled";
      // An object written under the earlier prefix in the configured bucket, and one in the earlier
      // bucket under no prefix, as a versioned object with an older version beneath it.
      h.bucket.objects.set(`${tenantObjectPrefix("legacy/", TENANT_A)}files/x`, "xx");
      const oldKey = `${tenantObjectPrefix("", TENANT_A)}files/y`;
      old.fake.versions.push(
        { key: oldKey, versionId: "v0001", deleteMarker: false, size: 3 },
        { key: oldKey, versionId: "v0002", deleteMarker: false, size: 5 },
      );
      old.fake.objects.set(oldKey, "yyyyy");
      // Another tenant's object in the earlier bucket, which must survive.
      const bKey = `${tenantObjectPrefix("", TENANT_B)}files/b`;
      old.fake.versions.push({ key: bKey, versionId: "v0001", deleteMarker: false, size: 2 });
      old.fake.objects.set(bKey, "bb");
      const erase = buildObjectStorageEraser({
        store: h.store,
        objects: h.objects,
        keyPrefix: "",
        previousBuckets: [old.objects],
        previousKeyPrefixes: ["legacy/"],
        clock: () => NOW,
      });
      expect(await erase.reach(TENANT_A)).toEqual([]);
      const result = await erase(TENANT_A);
      expect(result.locations).toEqual([
        {
          bucket: "files",
          keyPrefix: "",
          current: true,
          bucketVersioning: "unversioned",
          objectsRemoved: 1,
          versionsDeleted: 0,
          deleteMarkersDeleted: 0,
        },
        {
          bucket: "files",
          keyPrefix: "legacy/",
          current: false,
          bucketVersioning: "unversioned",
          objectsRemoved: 1,
          versionsDeleted: 0,
          deleteMarkersDeleted: 0,
        },
        {
          bucket: "files-old",
          keyPrefix: "",
          current: false,
          bucketVersioning: "enabled",
          objectsRemoved: 1,
          versionsDeleted: 2,
          deleteMarkersDeleted: 0,
        },
        {
          bucket: "files-old",
          keyPrefix: "legacy/",
          current: false,
          bucketVersioning: "enabled",
          objectsRemoved: 0,
          versionsDeleted: 0,
          deleteMarkersDeleted: 0,
        },
      ]);
      // The configured bucket's figure is still the configured bucket's.
      expect(result.versioning.bucketVersioning).toBe("unversioned");
      // The one available file plus the two objects no row names, one per earlier location.
      expect(result).toMatchObject({ fileCount: 3, storageBytes: 4 + 2 + 5 });
      expect(h.bucket.objects.size).toBe(0);
      expect(old.fake.versions.map((v) => v.key)).toEqual([bKey]);
    });

    it("names every location it cannot reach, and reaching it removes nothing", async () => {
      const h = harness();
      await completed(h, TENANT_A, "aaaa");
      const old = previousBucket(h, "files-old");
      old.fake.down = true;
      const erase = buildObjectStorageEraser({
        store: h.store,
        objects: h.objects,
        keyPrefix: "",
        previousBuckets: [old.objects],
        previousKeyPrefixes: ["legacy/"],
      });
      const before = h.bucket.methods.length;
      const unreachable = await erase.reach(TENANT_A);
      expect(unreachable.map((u) => u.location)).toEqual([
        "bucket files-old, key prefix none",
        "bucket files-old, key prefix legacy/",
      ]);
      for (const u of unreachable) {
        expect(u.detail).toContain("SlowDown");
        expect(u.detail).not.toContain("s3.example.test");
      }
      // Reaching issued only reads.
      expect(
        [...h.bucket.methods.slice(before), ...old.fake.methods].every((m) => m === "GET"),
      ).toBe(true);
      expect(h.bucket.objects.size).toBe(1);
    });

    it("lists a declared location once, however often it is declared", async () => {
      const h = harness();
      const erase = buildObjectStorageEraser({
        store: h.store,
        objects: h.objects,
        keyPrefix: "",
        previousBuckets: [h.objects],
        previousKeyPrefixes: ["", "legacy/", "legacy/"],
      });
      const result = await erase(TENANT_A);
      expect(result.locations.map((l) => `${l.bucket}:${l.keyPrefix}`)).toEqual([
        "files:",
        "files:legacy/",
      ]);
    });
  });

  describe("a versioned bucket (ADR-0657)", () => {
    /** Puts `bytes` as a new version of `key`, which becomes the current object. */
    function putVersion(h: ReturnType<typeof harness>, key: string, bytes: string): void {
      const n = h.bucket.versions.filter((v) => v.key === key).length + 1;
      h.bucket.versions.push({
        key,
        versionId: `v${n.toString().padStart(4, "0")}`,
        deleteMarker: false,
        size: bytes.length,
      });
      h.bucket.objects.set(key, bytes);
    }

    it("deletes every version and delete marker of the tenant's prefix, and says so", async () => {
      const h = harness();
      h.bucket.versioning = "Enabled";
      const a = await completed(h, TENANT_A, "aaaa");
      const aKey = keyOf(a.upload.url);
      // The completed file's object as two versions: an earlier upload and the current one.
      putVersion(h, aKey, "old!");
      putVersion(h, aKey, "aaaa");
      // A file deleted earlier with a plain delete: gone from the listing, its version still stored.
      const gone = `${tenantObjectPrefix("", TENANT_A)}files/deleted-earlier`;
      putVersion(h, gone, "secret");
      h.bucket.versions.push({ key: gone, versionId: "m0001", deleteMarker: true, size: 0 });
      h.bucket.objects.delete(gone);
      // Another tenant's object, which must survive.
      const bKey = `${tenantObjectPrefix("", TENANT_B)}files/b`;
      putVersion(h, bKey, "bb");
      const erase = buildObjectStorageEraser({
        store: h.store,
        objects: h.objects,
        keyPrefix: "",
        clock: () => NOW,
      });
      const result = await erase(TENANT_A);
      expect(result.versioning).toEqual({
        bucketVersioning: "enabled",
        versionsDeleted: 3,
        deleteMarkersDeleted: 1,
      });
      // One available file; the deleted-earlier key is not a current object, so it is not a file.
      expect(result).toMatchObject({ fileCount: 1, storageBytes: 4 });
      expect(h.bucket.versions.map((v) => v.key)).toEqual([bKey]);
    });

    it("counts a current object no row names once, however many versions it has", async () => {
      const h = harness();
      h.bucket.versioning = "Suspended";
      const stray = `${tenantObjectPrefix("", TENANT_A)}stray`;
      putVersion(h, stray, "x");
      putVersion(h, stray, "xyz");
      const erase = buildObjectStorageEraser({ store: h.store, objects: h.objects, keyPrefix: "" });
      const result = await erase(TENANT_A);
      expect(result).toMatchObject({ fileCount: 1, storageBytes: 3 });
      expect(result.versioning).toEqual({
        bucketVersioning: "suspended",
        versionsDeleted: 2,
        deleteMarkersDeleted: 0,
      });
      expect(h.bucket.versions).toHaveLength(0);
    });

    it("is what a plain delete is not: the old eraser would leave every version behind", async () => {
      const h = harness();
      h.bucket.versioning = "Enabled";
      const key = `${tenantObjectPrefix("", TENANT_A)}stray`;
      putVersion(h, key, "abc");
      // The plain walk alone, as ADR-0487 issued it: the listing comes back empty, the bytes stay.
      const plain = await h.objects.erasePrefix(tenantObjectPrefix("", TENANT_A));
      expect(plain.erased).toHaveLength(1);
      expect(h.bucket.objects.size).toBe(0);
      expect(h.bucket.versions.filter((v) => !v.deleteMarker)).toHaveLength(1);
      // The eraser removes the version and the marker the plain delete left.
      const result = await buildObjectStorageEraser({
        store: h.store,
        objects: h.objects,
        keyPrefix: "",
      })(TENANT_A);
      expect(result.versioning).toMatchObject({ versionsDeleted: 1, deleteMarkersDeleted: 1 });
      expect(h.bucket.versions).toHaveLength(0);
    });

    it("refuses rather than guesses when the versioning probe fails", async () => {
      const h = harness();
      await completed(h, TENANT_A, "aaaa");
      h.bucket.down = true;
      await expect(
        buildObjectStorageEraser({ store: h.store, objects: h.objects, keyPrefix: "" })(TENANT_A),
      ).rejects.toMatchObject({ code: "SlowDown" });
      h.bucket.down = false;
      expect(h.bucket.objects.size).toBe(1);
    });
  });
});

describe("resolveObjectStorageEnv (ADR-0487)", () => {
  const FULL = {
    [OBJECT_STORAGE_VARS.endpoint]: "https://s3.eu-central-1.amazonaws.com",
    [OBJECT_STORAGE_VARS.region]: "eu-central-1",
    [OBJECT_STORAGE_VARS.bucket]: "crossengin-files",
    [OBJECT_STORAGE_VARS.accessKeyId]: "AKIDFAKE",
    [OBJECT_STORAGE_VARS.secretAccessKey]: "fake-secret-key-for-tests",
  };

  it("is absent when nothing is set, and treats an empty value as unset", () => {
    expect(resolveObjectStorageEnv({})).toEqual({ kind: "absent" });
    expect(resolveObjectStorageEnv({ [OBJECT_STORAGE_VARS.bucket]: "  " })).toEqual({
      kind: "absent",
    });
  });

  it("refuses a partial configuration naming what is missing", () => {
    const r = resolveObjectStorageEnv({ [OBJECT_STORAGE_VARS.bucket]: "b" });
    expect(r.kind).toBe("refused");
    if (r.kind === "refused") {
      expect(r.reason).toContain(OBJECT_STORAGE_VARS.endpoint);
      expect(r.reason).toContain(OBJECT_STORAGE_VARS.secretAccessKey);
    }
  });

  it("defaults to path-style and says so", () => {
    const r = resolveObjectStorageEnv(FULL);
    expect(r).toMatchObject({
      kind: "configured",
      addressingDeclared: false,
      config: { addressing: "path" },
    });
    const line = formatObjectStorage(r, true);
    expect(line).toContain("path-style, the default");
    expect(line).not.toContain("fake-secret-key-for-tests");
    expect(line).not.toContain("AKIDFAKE");
  });

  it("refuses an unknown addressing style, a bad key prefix, a short secret and an endpoint with a path", () => {
    expect(resolveObjectStorageEnv({ ...FULL, [OBJECT_STORAGE_VARS.addressing]: "dns" }).kind).toBe(
      "refused",
    );
    expect(resolveObjectStorageEnv({ ...FULL, [OBJECT_STORAGE_VARS.keyPrefix]: "Bad" }).kind).toBe(
      "refused",
    );
    expect(
      resolveObjectStorageEnv({ ...FULL, [OBJECT_STORAGE_VARS.secretAccessKey]: "short" }).kind,
    ).toBe("refused");
    expect(
      resolveObjectStorageEnv({
        ...FULL,
        [OBJECT_STORAGE_VARS.endpoint]: "https://s3.example.test/bucket",
      }).kind,
    ).toBe("refused");
  });

  it("accepts a virtual-host style and a key prefix", () => {
    const r = resolveObjectStorageEnv({
      ...FULL,
      [OBJECT_STORAGE_VARS.addressing]: "virtual_host",
      [OBJECT_STORAGE_VARS.keyPrefix]: "crossengin/",
    });
    expect(r).toMatchObject({
      kind: "configured",
      keyPrefix: "crossengin/",
      config: { addressing: "virtual_host" },
    });
  });

  it("names the absence in the boot line", () => {
    expect(formatObjectStorage({ kind: "absent" }, false)).toContain("file_storage_unavailable");
  });

  it("reads earlier buckets and key prefixes, leaving out the current ones (ADR-0647)", () => {
    const r = resolveObjectStorageEnv({
      ...FULL,
      [OBJECT_STORAGE_VARS.keyPrefix]: "crossengin/",
      [OBJECT_STORAGE_PREVIOUS_VARS.buckets]: " old-files , crossengin-files, old-files ",
      [OBJECT_STORAGE_PREVIOUS_VARS.keyPrefixes]: "none,legacy/,crossengin/",
    });
    expect(r).toMatchObject({
      kind: "configured",
      previousBuckets: ["old-files"],
      previousKeyPrefixes: ["", "legacy/"],
    });
    const line = formatObjectStorage(r, false);
    expect(line).toContain("bucket(s) old-files");
    expect(line).toContain("key prefix(es) none, legacy/");
    // Neither alone configures storage: they only say where this deployment wrote before.
    expect(
      resolveObjectStorageEnv({ [OBJECT_STORAGE_PREVIOUS_VARS.buckets]: "old-files" }),
    ).toEqual({
      kind: "absent",
    });
    expect(
      resolveObjectStorageEnv({ ...FULL, [OBJECT_STORAGE_PREVIOUS_VARS.buckets]: "Bad_Bucket" })
        .kind,
    ).toBe("refused");
    expect(
      resolveObjectStorageEnv({ ...FULL, [OBJECT_STORAGE_PREVIOUS_VARS.keyPrefixes]: "NoSlash" })
        .kind,
    ).toBe("refused");
  });
});

describe("file route options (ADR-0487)", () => {
  it("parses sizes in binary units and refuses past a single PUT", () => {
    expect(parseFileMaxBytes("25mb")).toBe(25 * 1024 * 1024);
    expect(parseFileMaxBytes("1024")).toBe(1024);
    expect(() => parseFileMaxBytes("6gib")).toThrow(/5gib/);
    expect(() => parseFileMaxBytes("0")).toThrow();
    expect(() => parseFileMaxBytes("lots")).toThrow(/--file-max-bytes/);
  });

  it("parses a content type without parameters", () => {
    expect(parseFileContentType("Application/PDF")).toBe("application/pdf");
    expect(() => parseFileContentType("text/plain; charset=utf-8")).toThrow();
  });

  it("bounds the URL lifetime", () => {
    expect(parseFileUrlTtlSeconds("300")).toBe(300);
    expect(() => parseFileUrlTtlSeconds("30")).toThrow();
    expect(() => parseFileUrlTtlSeconds("7200")).toThrow();
  });

  it("allows no type a browser executes by default", () => {
    for (const t of ["text/html", "image/svg+xml", "application/xhtml+xml"]) {
      expect(DEFAULT_FILE_CONTENT_TYPES).not.toContain(t);
    }
  });
});
