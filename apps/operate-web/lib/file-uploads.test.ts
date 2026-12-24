import { afterEach, describe, expect, it, vi } from "vitest";

import {
  StorageTransferError,
  formatFileSize,
  headersForBrowserPut,
  hexOf,
  isFileId,
  uploadContentType,
  uploadFile,
} from "./file-uploads";

describe("the content type a chosen file is announced with", () => {
  it("passes a plain lower-case type through", () => {
    expect(uploadContentType("application/pdf")).toBe("application/pdf");
  });
  it("lower-cases and drops parameters, which the server does not parse", () => {
    expect(uploadContentType("Text/Plain; charset=UTF-8")).toBe("text/plain");
  });
  it("falls back to octet-stream when the browser has no guess or an unparseable one", () => {
    expect(uploadContentType("")).toBe("application/octet-stream");
    expect(uploadContentType("not a type")).toBe("application/octet-stream");
  });
});

describe("the presigned headers a script may send", () => {
  it("drops the two the browser sets itself and keeps the rest exactly", () => {
    expect(
      headersForBrowserPut({
        "content-length": "70",
        Host: "files.example.com",
        "content-type": "application/pdf",
        "x-amz-checksum-sha256": "abc=",
      }),
    ).toEqual({ "content-type": "application/pdf", "x-amz-checksum-sha256": "abc=" });
  });
});

describe("file ids and digests", () => {
  it("accepts only the lower-case uuid a file field holds", () => {
    expect(isFileId("0193f3a2-7c1e-7d4b-8a2f-1c2d3e4f5a6b")).toBe(true);
    expect(isFileId("0193F3A2-7C1E-7D4B-8A2F-1C2D3E4F5A6B")).toBe(false);
    expect(isFileId("receipt.pdf")).toBe(false);
    expect(isFileId(42)).toBe(false);
  });
  it("renders a digest as lower-case hex", () => {
    expect(hexOf(new Uint8Array([0, 15, 255, 16]).buffer)).toBe("000fff10");
  });
});

describe("a size for a person", () => {
  it("uses bytes below a kibibyte and binary units above", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1536)).toBe("1.5 KiB");
    expect(formatFileSize(25 * 1024 * 1024)).toBe("25.0 MiB");
    expect(formatFileSize(3 * 1024 * 1024 * 1024)).toBe("3.0 GiB");
  });
  it("says nothing for a size that is not one", () => {
    expect(formatFileSize(-1)).toBe("");
    expect(formatFileSize(Number.NaN)).toBe("");
  });
});

describe("an upload", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stored = {
    id: "0193f3a2-7c1e-7d4b-8a2f-1c2d3e4f5a6b",
    entity: "Expense",
    field: "receipt",
    filename: "receipt.pdf",
    contentType: "application/pdf",
    sizeBytes: 5,
    checksumSha256: null,
    status: "uploading",
    uploadedBy: "00000000-0000-4000-8000-000000000001",
    uploadedAt: "2026-12-23T10:00:00.000Z",
  };

  function respond(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("requests, sends straight to the bucket with the presigned headers minus the browser's, then completes", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === "/api/v1/files") {
          return respond(201, {
            file: stored,
            upload: {
              url: "https://files.example.com/bucket/t_x/files/2026/12/id?X-Amz-Signature=s",
              method: "PUT",
              headers: {
                "content-length": "5",
                "content-type": "application/pdf",
                host: "files.example.com",
              },
              expiresAt: "2026-12-23T10:05:00.000Z",
            },
          });
        }
        if (url.startsWith("https://files.example.com/"))
          return new Response(null, { status: 200 });
        if (url === `/api/v1/files/${stored.id}/complete`)
          return respond(200, { file: { ...stored, status: "available" } });
        throw new Error(`unexpected ${url}`);
      }),
    );
    const stages: string[] = [];
    const file = new File(["hello"], "receipt.pdf", { type: "application/pdf" });
    const done = await uploadFile("Expense", "receipt", file, (s) => stages.push(s));

    expect(done.status).toBe("available");
    expect(stages).toEqual(["hashing", "requesting", "sending", "completing"]);
    const request = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(request).toMatchObject({
      entity: "Expense",
      field: "receipt",
      filename: "receipt.pdf",
      contentType: "application/pdf",
      sizeBytes: 5,
    });
    // SHA-256 of "hello".
    expect(request["checksumSha256"]).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(calls[1]?.init?.method).toBe("PUT");
    expect(calls[1]?.init?.headers).toEqual({ "content-type": "application/pdf" });
    expect(calls[1]?.init?.credentials).toBe("omit");
  });

  it("reports a refused or unreachable bucket as a storage failure, not as an API refusal", async () => {
    let put = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/v1/files") {
          return respond(201, {
            file: stored,
            upload: {
              url: "https://files.example.com/o",
              method: "PUT",
              headers: {},
              expiresAt: "",
            },
          });
        }
        put += 1;
        if (put === 1) return new Response(null, { status: 403 });
        throw new TypeError("Failed to fetch");
      }),
    );
    const file = new File(["hello"], "receipt.pdf", { type: "application/pdf" });
    await expect(uploadFile("Expense", "receipt", file)).rejects.toMatchObject({
      name: "StorageTransferError",
      status: 403,
    });
    const second = await uploadFile("Expense", "receipt", file).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(StorageTransferError);
    expect((second as StorageTransferError).status).toBeNull();
  });

  it("throws the API's refusal with its code, before anything is sent to the bucket", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        return respond(422, {
          error: "content_type_not_allowed",
          detail: "this deployment accepts uploads of: application/pdf",
        });
      }),
    );
    const file = new File(["x"], "a.exe", { type: "application/x-msdownload" });
    await expect(uploadFile("Expense", "receipt", file)).rejects.toMatchObject({
      status: 422,
      code: "content_type_not_allowed",
    });
    expect(urls).toEqual(["/api/v1/files"]);
  });
});
