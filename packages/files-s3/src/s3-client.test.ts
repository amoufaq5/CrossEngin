import { createHash, createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  S3ObjectStore,
  S3PrefixNotEmpty,
  S3RequestFailed,
  S3_SERVER_PUT_MAX_BYTES,
  attachmentDisposition,
  type S3Fetch,
  type S3ObjectStoreConfig,
  type S3Response,
} from "./s3-client.js";

const CONFIG: S3ObjectStoreConfig = {
  endpoint: "https://s3.example.test",
  region: "eu-central-1",
  bucket: "crossengin-files",
  addressing: "path",
  credentials: {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  },
};
const NOW = new Date("2026-12-12T10:00:00Z");

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
}

function response(status: number, body = "", headers: Record<string, string> = {}): S3Response {
  return {
    status,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    text: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body).buffer as ArrayBuffer),
  };
}

/** A bucket in memory that answers the five operations this client issues. */
function fakeBucket(initial: Record<string, string> = {}): {
  readonly fetch: S3Fetch;
  readonly calls: Call[];
  readonly objects: Map<string, string>;
} {
  const objects = new Map(Object.entries(initial));
  const calls: Call[] = [];
  const fetch: S3Fetch = (url, init) => {
    const body =
      typeof init.body === "string" ? init.body : init.body === undefined ? null : "<bytes>";
    calls.push({ url, method: init.method, headers: init.headers, body });
    const u = new URL(url);
    const key = decodeURIComponent(u.pathname.replace(/^\/crossengin-files\/?/, ""));
    if (init.method === "GET" && u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .slice(0, 2);
      const contents = keys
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
      const keys = [...(body ?? "").matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1] ?? "");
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
      if (v === undefined) return Promise.resolve(response(404));
      return Promise.resolve(
        response(200, "", {
          "content-length": v.length.toString(),
          "content-type": "application/pdf",
        }),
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
    if (init.method === "PUT" && body !== null) {
      objects.set(key, body);
      return Promise.resolve(response(200));
    }
    return Promise.resolve(response(400, "<Error><Code>Unsupported</Code></Error>"));
  };
  return { fetch, calls, objects };
}

describe("S3ObjectStore construction", () => {
  it("refuses an endpoint with a path, a non-http scheme, or a malformed bucket", () => {
    const f = fakeBucket().fetch;
    expect(() => new S3ObjectStore({ ...CONFIG, endpoint: "https://h.test/base" }, f)).toThrow(
      /origin/,
    );
    expect(() => new S3ObjectStore({ ...CONFIG, endpoint: "ftp://h.test" }, f)).toThrow(/http/);
    expect(() => new S3ObjectStore({ ...CONFIG, bucket: "Bad_Bucket" }, f)).toThrow(/bucket/);
  });
});

describe("presigned requests", () => {
  it("signs the length, the type and a declared checksum into a path-style PUT", () => {
    const s = new S3ObjectStore(CONFIG, fakeBucket().fetch, () => NOW);
    const p = s.presignPut("t_abc/files/2026/12/f.pdf", {
      contentType: "application/pdf",
      contentLength: 10,
      checksumSha256: "a".repeat(64),
      expiresSeconds: 300,
    });
    expect(
      p.url.startsWith("https://s3.example.test/crossengin-files/t_abc/files/2026/12/f.pdf?"),
    ).toBe(true);
    expect(p.url).toContain(
      "X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost%3Bx-amz-checksum-sha256",
    );
    expect(p.url).toContain("X-Amz-Expires=300");
    expect(p.headers).toEqual({
      "content-length": "10",
      "content-type": "application/pdf",
      "x-amz-checksum-sha256": Buffer.from("a".repeat(64), "hex").toString("base64"),
    });
    expect(p.expiresAt).toBe("2026-12-12T10:05:00.000Z");
  });

  it("omits the checksum header when none was declared", () => {
    const s = new S3ObjectStore(CONFIG, fakeBucket().fetch, () => NOW);
    const p = s.presignPut("k", {
      contentType: "image/png",
      contentLength: 1,
      checksumSha256: null,
      expiresSeconds: 60,
    });
    expect(p.headers["x-amz-checksum-sha256"]).toBeUndefined();
    expect(p.url).toContain("X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost&");
  });

  it("puts the bucket in the host for virtual-host addressing", () => {
    const s = new S3ObjectStore(
      { ...CONFIG, addressing: "virtual_host" },
      fakeBucket().fetch,
      () => NOW,
    );
    const p = s.presignGet("t_abc/x y.pdf", { filename: "x y.pdf", expiresSeconds: 60 });
    expect(p.url.startsWith("https://crossengin-files.s3.example.test/t_abc/x%20y.pdf?")).toBe(
      true,
    );
    expect(p.url).toContain(
      "response-content-disposition=attachment%3B%20filename%2A%3DUTF-8%27%27x%2520y.pdf",
    );
  });

  it("renders a non-ASCII filename through RFC 8187 rather than quoting", () => {
    expect(attachmentDisposition("reçu.pdf")).toBe("attachment; filename*=UTF-8''re%C3%A7u.pdf");
  });
});

describe("signed operations", () => {
  it("HEADs an object, asking for its checksum, and answers null for an absent one", async () => {
    const b = fakeBucket({ "t_1/a.pdf": "0123456789" });
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    expect(await s.head("t_1/a.pdf")).toEqual({
      size: 10,
      contentType: "application/pdf",
      checksumSha256: null,
    });
    expect(await s.head("t_1/missing")).toBeNull();
    const call = b.calls[0];
    expect(call?.headers["x-amz-checksum-mode"]).toBe("ENABLED");
    expect(call?.headers["authorization"]).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261212\/eu-central-1\/s3\/aws4_request, SignedHeaders=host;x-amz-checksum-mode;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    // `host` is signed and not sent: the HTTP client sets it from the URL.
    expect(call?.headers["host"]).toBeUndefined();
  });

  it("digests an object's bytes", async () => {
    const b = fakeBucket({ k: "hello" });
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    expect(await s.digest("k")).toBe(createHash("sha256").update("hello").digest("hex"));
    expect(await s.digest("nope")).toBeNull();
  });

  it("sends Content-MD5 with DeleteObjects", async () => {
    const b = fakeBucket({ a: "1" });
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    await s.deleteObjects(["a"]);
    const call = b.calls.find((c) => c.method === "POST");
    expect(call?.headers["content-md5"]).toBe(
      createHash("md5")
        .update(call?.body ?? "")
        .digest("base64"),
    );
    expect(b.objects.size).toBe(0);
  });

  it("puts a server-produced text object with its content type and payload hash signed", async () => {
    const b = fakeBucket();
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    await s.putObject("t_1/reports/r.csv", "a,b\r\n1,2\r\n", "text/csv; charset=utf-8");
    expect(b.objects.get("t_1/reports/r.csv")).toBe("a,b\r\n1,2\r\n");
    const call = b.calls[0];
    expect(call?.method).toBe("PUT");
    expect(call?.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(call?.headers["x-amz-content-sha256"]).toBe(
      createHash("sha256").update("a,b\r\n1,2\r\n").digest("hex"),
    );
    expect(call?.headers["authorization"]).toContain("SignedHeaders=content-type;host;");
  });

  it("refuses a put over the in-memory ceiling before sending it, and maps a store refusal", async () => {
    const b = fakeBucket();
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    await expect(
      s.putObject("k", "x".repeat(S3_SERVER_PUT_MAX_BYTES + 1), "text/plain"),
    ).rejects.toMatchObject({ code: "body_too_large" });
    expect(b.calls).toHaveLength(0);
    const refusing = new S3ObjectStore(
      CONFIG,
      () => Promise.resolve(response(403, "<Error><Code>AccessDenied</Code></Error>")),
      () => NOW,
    );
    await expect(refusing.putObject("k", "x", "text/plain")).rejects.toMatchObject({
      code: "AccessDenied",
      status: 403,
    });
  });

  it("maps a refusal to S3RequestFailed carrying the code and no URL", async () => {
    const fetch: S3Fetch = () =>
      Promise.resolve(response(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>"));
    const s = new S3ObjectStore(CONFIG, fetch, () => NOW);
    const err = await s.listPage("t_1/", null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3RequestFailed);
    expect((err as S3RequestFailed).code).toBe("SignatureDoesNotMatch");
    expect((err as Error).message).not.toContain("https://");
  });

  it("answers unreachable for a transport failure", async () => {
    const s = new S3ObjectStore(
      CONFIG,
      () => Promise.reject(new Error("ECONNREFUSED https://x")),
      () => NOW,
    );
    await expect(s.head("k")).rejects.toMatchObject({ code: "unreachable", status: 0 });
  });
});

describe("erasePrefix", () => {
  it("deletes every object under the prefix, page by page, and nothing outside it", async () => {
    const b = fakeBucket({ "t_1/a": "aa", "t_1/b": "b", "t_1/c": "ccc", "t_2/a": "zz" });
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    const { erased } = await s.erasePrefix("t_1/");
    expect(erased.map((o) => o.key).sort()).toEqual(["t_1/a", "t_1/b", "t_1/c"]);
    expect(erased.reduce((n, o) => n + o.size, 0)).toBe(6);
    expect([...b.objects.keys()]).toEqual(["t_2/a"]);
  });

  it("hands each batch to beforeDelete while its objects still exist", async () => {
    const b = fakeBucket({ "t_1/a": "aa", "t_1/b": "b", "t_1/c": "c" });
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    const seen: string[][] = [];
    await s.erasePrefix("t_1/", {
      beforeDelete: async (batch) => {
        for (const o of batch) expect(b.objects.has(o.key)).toBe(true);
        seen.push(batch.map((o) => o.key));
      },
    });
    // The fake lists two keys per page, so three objects take two batches.
    expect(seen).toEqual([["t_1/a", "t_1/b"], ["t_1/c"]]);
  });

  it("answers an empty erasure for an empty prefix after one listing", async () => {
    const b = fakeBucket();
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    expect((await s.erasePrefix("t_9/")).erased).toEqual([]);
    expect(b.calls).toHaveLength(1);
  });

  it("refuses a store that reports a key deleted and goes on listing it", async () => {
    const b = fakeBucket({ "t_1/a": "a" });
    const lying: S3Fetch = (url, init) => {
      if (init.method === "POST") {
        return Promise.resolve(
          response(200, "<DeleteResult><Deleted><Key>t_1/a</Key></Deleted></DeleteResult>"),
        );
      }
      return b.fetch(url, init);
    };
    const s = new S3ObjectStore(CONFIG, lying, () => NOW);
    await expect(s.erasePrefix("t_1/")).rejects.toBeInstanceOf(S3PrefixNotEmpty);
  });

  it("refuses per-key delete errors rather than counting the batch", async () => {
    const b = fakeBucket({ "t_1/a": "a" });
    const erroring: S3Fetch = (url, init) => {
      if (init.method === "POST") {
        return Promise.resolve(
          response(
            200,
            "<DeleteResult><Error><Key>t_1/a</Key><Code>AccessDenied</Code></Error></DeleteResult>",
          ),
        );
      }
      return b.fetch(url, init);
    };
    const s = new S3ObjectStore(CONFIG, erroring, () => NOW);
    await expect(s.erasePrefix("t_1/")).rejects.toMatchObject({ code: "AccessDenied" });
  });
});

/**
 * SigV4 recomputed here from the specification, with nothing shared with `@crossengin/crypto`, so a
 * request this client signs is checked against an independent reading of the canonical request
 * rather than against the same code that produced it.
 */
function independentSignature(call: Call, secret: string, region: string): string {
  const u = new URL(call.url);
  const enc = (s: string): string =>
    encodeURIComponent(s).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  // The URL carries the canonical query already encoded; decode and re-encode it independently.
  const pairs = u.search
    .slice(1)
    .split("&")
    .filter((p) => p !== "")
    .map((p) => {
      const i = p.indexOf("=");
      const k = decodeURIComponent(i < 0 ? p : p.slice(0, i));
      const v = decodeURIComponent(i < 0 ? "" : p.slice(i + 1));
      return [enc(k), enc(v)] as const;
    })
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const auth = call.headers["authorization"] ?? "";
  const signed = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(";") ?? [];
  const headerValue = (h: string): string => (h === "host" ? u.host : (call.headers[h] ?? ""));
  const canonical = [
    call.method,
    u.pathname,
    pairs.map(([k, v]) => `${k}=${v}`).join("&"),
    signed.map((h) => `${h}:${headerValue(h).trim()}\n`).join(""),
    signed.join(";"),
    call.headers["x-amz-content-sha256"] ?? "",
  ].join("\n");
  const date = call.headers["x-amz-date"] ?? "";
  const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`;
  const toSign = [
    "AWS4-HMAC-SHA256",
    date,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const hmac = (k: Buffer | string, d: string): Buffer =>
    createHmac("sha256", k).update(d).digest();
  const kDate = hmac(`AWS4${secret}`, date.slice(0, 8));
  const kSigning = hmac(hmac(hmac(kDate, region), "s3"), "aws4_request");
  return createHmac("sha256", kSigning).update(toSign).digest("hex");
}

function signatureOf(call: Call | undefined): string {
  return /Signature=([0-9a-f]{64})/.exec(call?.headers["authorization"] ?? "")?.[1] ?? "";
}

interface StoredVersion {
  readonly key: string;
  readonly versionId: string;
  readonly deleteMarker: boolean;
  readonly size?: number;
}

/** A versioned bucket: every put adds a version, a plain delete adds a marker. */
function fakeVersionedBucket(
  state: "Enabled" | "Suspended" | null,
  initial: readonly StoredVersion[] = [],
  pageSize = 2,
): { readonly fetch: S3Fetch; readonly calls: Call[]; readonly versions: StoredVersion[] } {
  const versions: StoredVersion[] = [...initial];
  const calls: Call[] = [];
  const fetch: S3Fetch = (url, init) => {
    const body = typeof init.body === "string" ? init.body : null;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const u = new URL(url);
    if (init.method === "GET" && u.searchParams.has("versioning")) {
      return Promise.resolve(
        response(
          200,
          state === null
            ? "<VersioningConfiguration/>"
            : `<VersioningConfiguration><Status>${state}</Status></VersioningConfiguration>`,
        ),
      );
    }
    if (init.method === "GET" && u.searchParams.has("versions")) {
      const prefix = u.searchParams.get("prefix") ?? "";
      const km = u.searchParams.get("key-marker");
      const vm = u.searchParams.get("version-id-marker");
      const all = versions
        .filter((v) => v.key.startsWith(prefix))
        .sort((a, b) =>
          a.key === b.key ? (a.versionId < b.versionId ? -1 : 1) : a.key < b.key ? -1 : 1,
        );
      const start = km === null ? 0 : all.findIndex((v) => v.key === km && v.versionId === vm) + 1;
      const page = all.slice(start, start + pageSize);
      const truncated = start + pageSize < all.length;
      const last = page[page.length - 1];
      // The current version is the newest remaining one of its key, as S3 promotes the next older
      // version when the current one is deleted by id.
      const latest = (v: StoredVersion): boolean =>
        !versions.some((o) => o.key === v.key && o.versionId > v.versionId);
      const items = page
        .map((v) =>
          v.deleteMarker
            ? `<DeleteMarker><Key>${v.key}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${latest(v) ? "true" : "false"}</IsLatest></DeleteMarker>`
            : `<Version><Key>${v.key}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${latest(v) ? "true" : "false"}</IsLatest><Size>${(v.size ?? 1).toString()}</Size></Version>`,
        )
        .join("");
      const markers =
        truncated && last !== undefined
          ? `<NextKeyMarker>${last.key}</NextKeyMarker><NextVersionIdMarker>${last.versionId}</NextVersionIdMarker>`
          : "";
      return Promise.resolve(
        response(
          200,
          `<ListVersionsResult><IsTruncated>${truncated ? "true" : "false"}</IsTruncated>${markers}${items}</ListVersionsResult>`,
        ),
      );
    }
    if (init.method === "POST" && u.searchParams.has("delete")) {
      const named = [
        ...(body ?? "").matchAll(/<Key>([^<]*)<\/Key><VersionId>([^<]*)<\/VersionId>/g),
      ].map((m) => ({ key: m[1] ?? "", versionId: m[2] ?? "" }));
      for (const n of named) {
        const i = versions.findIndex((v) => v.key === n.key && v.versionId === n.versionId);
        if (i >= 0) versions.splice(i, 1);
      }
      return Promise.resolve(
        response(
          200,
          `<DeleteResult>${named.map((n) => `<Deleted><Key>${n.key}</Key><VersionId>${n.versionId}</VersionId></Deleted>`).join("")}</DeleteResult>`,
        ),
      );
    }
    return Promise.resolve(response(400, "<Error><Code>Unsupported</Code></Error>"));
  };
  return { fetch, calls, versions };
}

describe("versioned buckets", () => {
  it("reads the bucket's versioning state with a signed ?versioning request", async () => {
    for (const [state, want] of [
      [null, "unversioned"],
      ["Enabled", "enabled"],
      ["Suspended", "suspended"],
    ] as const) {
      const b = fakeVersionedBucket(state);
      const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
      expect(await s.versioning()).toBe(want);
      const call = b.calls[0]!;
      expect(call.url).toBe("https://s3.example.test/crossengin-files?versioning=");
      expect(signatureOf(call)).toBe(
        independentSignature(call, CONFIG.credentials.secretAccessKey, CONFIG.region),
      );
    }
  });

  it("deletes every version and delete marker of exactly one key, across pages, and no other key", async () => {
    const b = fakeVersionedBucket("Enabled", [
      { key: "t_1/reports/a.csv", versionId: "v1", deleteMarker: false },
      { key: "t_1/reports/a.csv", versionId: "v2", deleteMarker: false },
      { key: "t_1/reports/a.csv", versionId: "v3", deleteMarker: true },
      { key: "t_1/reports/a.csvx", versionId: "v1", deleteMarker: false },
      { key: "t_1/reports/b.csv", versionId: "v1", deleteMarker: false },
    ]);
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    expect(await s.deleteAllVersions("t_1/reports/a.csv")).toBe(3);
    expect(b.versions.map((v) => `${v.key}@${v.versionId}`)).toEqual([
      "t_1/reports/a.csvx@v1",
      "t_1/reports/b.csv@v1",
    ]);
    // Two pages of the listing (the fake answers two versions a page), each signed with its markers.
    const listings = b.calls.filter((c) => c.method === "GET");
    expect(listings).toHaveLength(2);
    expect(listings[1]!.url).toContain("key-marker=t_1%2Freports%2Fa.csv");
    expect(listings[1]!.url).toContain("version-id-marker=v2");
    for (const c of b.calls) {
      expect(signatureOf(c)).toBe(
        independentSignature(c, CONFIG.credentials.secretAccessKey, CONFIG.region),
      );
    }
    const del = b.calls.find((c) => c.method === "POST");
    expect(del?.headers["content-md5"]).toBe(
      createHash("md5")
        .update(del?.body ?? "")
        .digest("base64"),
    );
  });

  it("answers 0 for a key with no versions, and throws on a per-version error", async () => {
    const empty = fakeVersionedBucket("Enabled");
    expect(await new S3ObjectStore(CONFIG, empty.fetch, () => NOW).deleteAllVersions("k")).toBe(0);
    expect(empty.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    const b = fakeVersionedBucket("Enabled", [{ key: "k", versionId: "v1", deleteMarker: false }]);
    const erroring: S3Fetch = (url, init) =>
      init.method === "POST"
        ? Promise.resolve(
            response(
              200,
              "<DeleteResult><Error><Key>k</Key><VersionId>v1</VersionId><Code>AccessDenied</Code></Error></DeleteResult>",
            ),
          )
        : b.fetch(url, init);
    await expect(
      new S3ObjectStore(CONFIG, erroring, () => NOW).deleteAllVersions("k"),
    ).rejects.toMatchObject({ code: "AccessDenied" });
  });

  it("erases every version and delete marker under a prefix, across pages, and nothing outside it (ADR-0657)", async () => {
    const b = fakeVersionedBucket("Enabled", [
      { key: "t_1/files/a", versionId: "v1", deleteMarker: false, size: 10 },
      { key: "t_1/files/a", versionId: "v2", deleteMarker: false, size: 20 },
      { key: "t_1/files/b", versionId: "v1", deleteMarker: false, size: 5 },
      { key: "t_1/files/b", versionId: "v2", deleteMarker: true },
      { key: "t_1/reports/r.csv", versionId: "v1", deleteMarker: false, size: 3 },
      { key: "t_2/files/a", versionId: "v1", deleteMarker: false, size: 7 },
    ]);
    const s = new S3ObjectStore(CONFIG, b.fetch, () => NOW);
    const seen: string[] = [];
    const out = await s.eraseAllVersionsUnderPrefix("t_1/", {
      beforeDelete: (batch) => {
        for (const v of batch) seen.push(`${v.key}@${v.versionId}${v.isLatest ? "*" : ""}`);
        return Promise.resolve();
      },
    });
    expect(b.versions.map((v) => `${v.key}@${v.versionId}`)).toEqual(["t_2/files/a@v1"]);
    expect(out.erased).toHaveLength(5);
    expect(out.erased.filter((v) => v.deleteMarker)).toHaveLength(1);
    expect(out.erased.reduce((n, v) => n + v.size, 0)).toBe(38);
    // The first page names a's current version as current; each batch is shown before it is deleted.
    expect(seen[0]).toBe("t_1/files/a@v1");
    expect(seen).toContain("t_1/files/a@v2*");
    expect(seen).toHaveLength(5);
    // It ends on an empty version listing, which is the evidence nothing is left.
    const lastList = b.calls.filter((c) => c.method === "GET").at(-1);
    expect(lastList?.url).toContain("versions=");
    for (const c of b.calls) {
      expect(signatureOf(c)).toBe(
        independentSignature(c, CONFIG.credentials.secretAccessKey, CONFIG.region),
      );
    }
  });

  it("answers nothing erased for an empty prefix, refuses a store that keeps listing what it deleted, and throws on a per-version error", async () => {
    const empty = fakeVersionedBucket("Enabled");
    expect(
      (await new S3ObjectStore(CONFIG, empty.fetch, () => NOW).eraseAllVersionsUnderPrefix("t_1/"))
        .erased,
    ).toEqual([]);
    const sticky = fakeVersionedBucket("Enabled", [
      { key: "t_1/a", versionId: "v1", deleteMarker: false },
    ]);
    const lying: S3Fetch = (url, init) =>
      init.method === "POST"
        ? Promise.resolve(
            response(
              200,
              "<DeleteResult><Deleted><Key>t_1/a</Key><VersionId>v1</VersionId></Deleted></DeleteResult>",
            ),
          )
        : sticky.fetch(url, init);
    await expect(
      new S3ObjectStore(CONFIG, lying, () => NOW).eraseAllVersionsUnderPrefix("t_1/"),
    ).rejects.toBeInstanceOf(S3PrefixNotEmpty);
    const erroring: S3Fetch = (url, init) =>
      init.method === "POST"
        ? Promise.resolve(
            response(
              200,
              "<DeleteResult><Error><Key>t_1/a</Key><VersionId>v1</VersionId><Code>AccessDenied</Code></Error></DeleteResult>",
            ),
          )
        : sticky.fetch(url, init);
    await expect(
      new S3ObjectStore(CONFIG, erroring, () => NOW).eraseAllVersionsUnderPrefix("t_1/"),
    ).rejects.toMatchObject({ code: "AccessDenied" });
  });

  it("aborts a put when its signal fires, naming the abort rather than an outage (ADR-0657)", async () => {
    const hanging: S3Fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const s = new S3ObjectStore(CONFIG, hanging, () => NOW);
    const controller = new AbortController();
    const put = s.putObject("t_1/reports/x.csv", "a,b", "text/csv", { signal: controller.signal });
    controller.abort();
    await expect(put).rejects.toMatchObject({ code: "aborted" });
    const failing: S3Fetch = () => Promise.reject(new Error("ECONNREFUSED"));
    await expect(
      new S3ObjectStore(CONFIG, failing, () => NOW).putObject("k", "a", "text/plain"),
    ).rejects.toMatchObject({ code: "unreachable" });
  });

  it("signs the existing operations the same independent way", async () => {
    const b = fakeBucket({ "t_1/a": "1" });
    const s = new S3ObjectStore({ ...CONFIG, addressing: "virtual_host" }, b.fetch, () => NOW);
    await s.listPage("t_1/", "tok/1");
    await s.deleteObject("t_1/a b");
    for (const c of b.calls) {
      expect(signatureOf(c)).toBe(
        independentSignature(c, CONFIG.credentials.secretAccessKey, CONFIG.region),
      );
    }
  });
});
