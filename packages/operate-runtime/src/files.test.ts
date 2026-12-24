import type { ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { compileOperateServer, type CompiledOperateServer } from "./compile.js";
import {
  FILE_OPERATION_IDS,
  type FileActor,
  type FileService,
  type StoredFileView,
} from "./files.js";
import { routeFromSpec } from "./operations.js";
import { InMemoryEntityStore } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const manifest = buildErpCorePack();

function principal(role: string, tenantId = TENANT): ResolvedPrincipal {
  return {
    principalId: "00000000-0000-4000-8000-0000000000aa",
    tenantId,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: [role],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-12T10:00:00.000Z",
  };
}

const principalRoles = (p: ResolvedPrincipal | null) => ({
  primaryRole: p?.grantedScopes[0] ?? "anonymous",
});

let counter = 0;
function nextId(): string {
  counter += 1;
  return `0190a4c8-7b2e-7c00-8a00-${counter.toString().padStart(12, "0")}`;
}

/** A FileService over two maps, recording every audited act. */
class FakeFiles implements FileService {
  readonly limits = { maxBytes: 1000, contentTypes: new Set(["application/pdf"]) };
  readonly byTenant = new Map<string, Map<string, StoredFileView>>();
  readonly acts: string[] = [];

  private of(tenantId: string): Map<string, StoredFileView> {
    let m = this.byTenant.get(tenantId);
    if (m === undefined) {
      m = new Map();
      this.byTenant.set(tenantId, m);
    }
    return m;
  }

  seed(
    tenantId: string,
    file: Partial<StoredFileView> & { entity: string; field: string },
  ): StoredFileView {
    const f: StoredFileView = {
      id: nextId(),
      filename: "r.pdf",
      contentType: "application/pdf",
      sizeBytes: 10,
      checksumSha256: null,
      status: "available",
      uploadedBy: "00000000-0000-4000-8000-0000000000aa",
      uploadedAt: "2026-12-12T10:00:00.000Z",
      ...file,
    };
    this.of(tenantId).set(f.id, f);
    return f;
  }

  async requestUpload(input: Parameters<FileService["requestUpload"]>[0]) {
    this.acts.push(`request:${input.actor.requestId}`);
    const file = this.seed(input.tenantId, {
      entity: input.entity,
      field: input.field,
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      checksumSha256: input.checksumSha256,
      status: "uploading",
    });
    return {
      ok: true as const,
      file,
      upload: {
        url: "https://store.test/put",
        method: "PUT" as const,
        headers: {},
        expiresAt: "2026-12-12T10:05:00.000Z",
      },
    };
  }

  async completeUpload(tenantId: string, file: StoredFileView, _actor: FileActor) {
    this.acts.push("complete");
    const done = { ...file, status: "available" as const };
    this.of(tenantId).set(file.id, done);
    return { ok: true as const, file: done };
  }

  async issueDownload(_t: string, _f: StoredFileView, _a: FileActor) {
    this.acts.push("download");
    return {
      ok: true as const,
      download: {
        url: "https://store.test/get",
        method: "GET" as const,
        headers: {},
        expiresAt: "2026-12-12T10:05:00.000Z",
      },
    };
  }

  async remove(tenantId: string, file: StoredFileView, _a: FileActor) {
    this.acts.push("remove");
    this.of(tenantId).delete(file.id);
    return { ok: true as const };
  }

  async get(tenantId: string, id: string) {
    return this.of(tenantId).get(id) ?? null;
  }

  async list(tenantId: string, page: { afterId: string | null; limit: number }) {
    const all = [...this.of(tenantId).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    const from = page.afterId === null ? all : all.filter((f) => f.id > (page.afterId ?? ""));
    const files = from.slice(0, page.limit);
    return { files, nextAfterId: from.length > page.limit ? (files.at(-1)?.id ?? null) : null };
  }

  async resolve(tenantId: string, ids: readonly string[]) {
    const m = this.of(tenantId);
    return new Map(ids.flatMap((id) => (m.has(id) ? [[id, m.get(id)!] as const] : [])));
  }
}

function serverWith(files: FileService | undefined): CompiledOperateServer {
  return compileOperateServer(manifest, {
    store: new InMemoryEntityStore(),
    principalRoles,
    ...(files !== undefined ? { files } : {}),
  });
}

async function call(
  server: CompiledOperateServer,
  operationId: string,
  opts: {
    role: string;
    tenantId?: string;
    params?: Record<string, string>;
    body?: Record<string, unknown>;
    query?: Record<string, string>;
  },
): Promise<HandlerOutput> {
  const handler = server.handlers.resolve(operationId);
  if (handler === null) throw new Error(`no handler ${operationId}`);
  const route = server.routes.list().find((r: RouteDefinition) => r.operationId === operationId);
  const spec = server.routeSpecs.find((s) => s.operationId === operationId);
  const request = buildIncomingRequest({
    id: "req_files00000001",
    receivedAt: "2026-12-12T10:00:00.000Z",
    method: route?.method ?? spec?.method ?? "GET",
    path: "/v1/x",
    query: opts.query ?? {},
    headers: {},
    host: "api.example.com",
    scheme: "https",
    bodyBytes: null,
    clientIp: "203.0.113.1",
    edgeTrust: "untrusted",
  });
  return handler({
    request,
    route: route ?? routeFromSpec(spec!),
    principal: principal(opts.role, opts.tenantId),
    params: opts.params ?? {},
    parsedBody: opts.body ?? null,
  });
}

function bodyOf(out: HandlerOutput): Record<string, unknown> {
  return out.kind === "json" ? (out.body as Record<string, unknown>) : {};
}

const expense = (receipt: unknown): Record<string, unknown> => ({
  employee_id: "rec_emp1",
  amount: "12.00",
  incurred_on: "2026-12-01",
  ...(receipt !== undefined ? { receipt } : {}),
});

describe("the /v1/files routes", () => {
  it("are registered only when a file service is supplied", () => {
    const without = serverWith(undefined);
    const withFiles = serverWith(new FakeFiles());
    for (const op of Object.values(FILE_OPERATION_IDS)) {
      expect(without.handlers.resolve(op), op).toBeNull();
      expect(withFiles.handlers.resolve(op), op).not.toBeNull();
    }
    const paths = withFiles.routes
      .list()
      .filter((r) => r.operationId.startsWith("files."))
      .map(
        (r) =>
          `${r.method} ${r.pathSegments.map((s) => (s.kind === "literal" ? s.value : s.kind === "parameter" ? `{${s.name}}` : "*")).join("/")}`,
      );
    expect(paths.sort()).toEqual([
      "DELETE v1/files/{id}",
      "GET v1/files",
      "GET v1/files/{id}",
      "GET v1/files/{id}/download",
      "POST v1/files",
      "POST v1/files/{id}/complete",
    ]);
  });

  it("authorises an upload by the field's write grant, not by a role of its own", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const body = {
      entity: "Expense",
      field: "receipt",
      filename: "r.pdf",
      contentType: "application/pdf",
      sizeBytes: 10,
    };
    // `hr_manager` may create an Expense; `erp_viewer` may only read one.
    const ok = await call(server, FILE_OPERATION_IDS.requestUpload, { role: "hr_manager", body });
    expect(ok.status).toBe(201);
    const refused = await call(server, FILE_OPERATION_IDS.requestUpload, {
      role: "erp_viewer",
      body,
    });
    expect(refused.status).toBe(403);
    expect(files.acts).toEqual(["request:req_files00000001"]);
  });

  it("refuses an upload for a field that is not a file field, a disallowed type, and an oversize file", async () => {
    const server = serverWith(new FakeFiles());
    const base = {
      entity: "Expense",
      field: "receipt",
      filename: "r.pdf",
      contentType: "application/pdf",
      sizeBytes: 10,
    };
    const notFile = await call(server, FILE_OPERATION_IDS.requestUpload, {
      role: "erp_admin",
      body: { ...base, field: "description" },
    });
    expect(bodyOf(notFile)["error"]).toBe("not_a_file_field");
    const type = await call(server, FILE_OPERATION_IDS.requestUpload, {
      role: "erp_admin",
      body: { ...base, contentType: "text/html" },
    });
    expect(bodyOf(type)["error"]).toBe("content_type_not_allowed");
    const big = await call(server, FILE_OPERATION_IDS.requestUpload, {
      role: "erp_admin",
      body: { ...base, sizeBytes: 1001 },
    });
    expect(bodyOf(big)["error"]).toBe("file_too_large");
    for (const bad of [
      { ...base, filename: "../x" },
      { ...base, checksumSha256: "ABC" },
      { ...base, tenantId: TENANT },
    ]) {
      expect(
        (await call(server, FILE_OPERATION_IDS.requestUpload, { role: "erp_admin", body: bad }))
          .status,
      ).toBe(400);
    }
  });

  it("refuses a download of a file still uploading, and serves one that is available", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const pending = files.seed(TENANT, {
      entity: "Expense",
      field: "receipt",
      status: "uploading",
    });
    const ready = files.seed(TENANT, { entity: "Expense", field: "receipt" });
    const p = await call(server, FILE_OPERATION_IDS.download, {
      role: "erp_viewer",
      params: { id: pending.id },
    });
    expect(bodyOf(p)["error"]).toBe("not_available");
    const r = await call(server, FILE_OPERATION_IDS.download, {
      role: "erp_viewer",
      params: { id: ready.id },
    });
    expect(r.status).toBe(200);
    // `store_manager` holds no Expense grant at all.
    const denied = await call(server, FILE_OPERATION_IDS.download, {
      role: "store_manager",
      params: { id: ready.id },
    });
    expect(denied.status).toBe(403);
  });

  it("answers another tenant's file id as not found", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const theirs = files.seed(OTHER_TENANT, { entity: "Expense", field: "receipt" });
    const out = await call(server, FILE_OPERATION_IDS.read, {
      role: "erp_admin",
      params: { id: theirs.id },
    });
    expect(out.status).toBe(404);
  });

  it("completes an upload once and answers a second completion with the same file", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const pending = files.seed(TENANT, {
      entity: "Expense",
      field: "receipt",
      status: "uploading",
    });
    const first = await call(server, FILE_OPERATION_IDS.completeUpload, {
      role: "hr_manager",
      params: { id: pending.id },
    });
    expect(first.status).toBe(200);
    const second = await call(server, FILE_OPERATION_IDS.completeUpload, {
      role: "hr_manager",
      params: { id: pending.id },
    });
    expect(second.status).toBe(200);
    expect(files.acts.filter((a) => a === "complete")).toHaveLength(1);
  });

  it("drops from a list page the files the caller may not read, keeping the cursor", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    files.seed(TENANT, { entity: "Expense", field: "receipt" });
    files.seed(TENANT, { entity: "Expense", field: "receipt" });
    const admin = await call(server, FILE_OPERATION_IDS.list, { role: "erp_admin" });
    expect((bodyOf(admin)["data"] as unknown[]).length).toBe(2);
    const outsider = await call(server, FILE_OPERATION_IDS.list, { role: "store_manager" });
    expect(bodyOf(outsider)["data"]).toEqual([]);
    const bad = await call(server, FILE_OPERATION_IDS.list, {
      role: "erp_admin",
      query: { limit: "0" },
    });
    expect(bad.status).toBe(400);
  });
});

describe("a file field's value", () => {
  it("is refused outright when the deployment has no file storage", async () => {
    const server = serverWith(undefined);
    const out = await call(server, "expense.create", {
      role: "erp_admin",
      body: expense("0190a4c8-7b2e-7c00-8a00-000000000099"),
    });
    expect(out.status).toBe(422);
    expect(bodyOf(out)["error"]).toBe("file_storage_unavailable");
    // A body naming no file is untouched by the rule.
    expect(
      (await call(server, "expense.create", { role: "erp_admin", body: expense(undefined) }))
        .status,
    ).toBe(201);
  });

  it("must be a file id — arbitrary JSON is a type error", async () => {
    const server = serverWith(new FakeFiles());
    const out = await call(server, "expense.create", {
      role: "erp_admin",
      body: expense({ url: "x" }),
    });
    expect(out.status).toBe(422);
    expect(bodyOf(out)["error"]).toBe("validation_failed");
  });

  it("must name an available file of this tenant uploaded for this field", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const ok = files.seed(TENANT, { entity: "Expense", field: "receipt" });
    const pending = files.seed(TENANT, {
      entity: "Expense",
      field: "receipt",
      status: "uploading",
    });
    const elsewhere = files.seed(TENANT, { entity: "Bill", field: "attachment" });
    const theirs = files.seed(OTHER_TENANT, { entity: "Expense", field: "receipt" });
    const reasons = async (id: string): Promise<unknown> => {
      const out = await call(server, "expense.create", { role: "erp_admin", body: expense(id) });
      return (bodyOf(out)["fields"] as { reason: string }[] | undefined)?.[0]?.reason ?? out.status;
    };
    expect(await reasons(ok.id)).toBe(201);
    expect(await reasons(pending.id)).toBe("not_available");
    expect(await reasons(elsewhere.id)).toBe("uploaded_for_another_field");
    expect(await reasons(theirs.id)).toBe("not_found");
  });

  it("is checked on an update too", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const created = await call(server, "expense.create", {
      role: "erp_admin",
      body: expense(undefined),
    });
    const id = String(bodyOf(created)["id"]);
    const pending = files.seed(TENANT, {
      entity: "Expense",
      field: "receipt",
      status: "uploading",
    });
    const out = await call(server, "expense.update", {
      role: "erp_admin",
      params: { id },
      body: { receipt: pending.id },
    });
    expect(bodyOf(out)["error"]).toBe("file_reference_invalid");
  });

  it("blocks deleting a file a record still names", async () => {
    const files = new FakeFiles();
    const server = serverWith(files);
    const file = files.seed(TENANT, { entity: "Expense", field: "receipt" });
    const created = await call(server, "expense.create", {
      role: "erp_admin",
      body: expense(file.id),
    });
    expect(created.status).toBe(201);
    const refused = await call(server, FILE_OPERATION_IDS.remove, {
      role: "erp_admin",
      params: { id: file.id },
    });
    expect(bodyOf(refused)["error"]).toBe("file_referenced");
    await call(server, "expense.update", {
      role: "erp_admin",
      params: { id: String(bodyOf(created)["id"]) },
      body: { receipt: null },
    });
    const removed = await call(server, FILE_OPERATION_IDS.remove, {
      role: "erp_admin",
      params: { id: file.id },
    });
    expect(removed.status).toBe(204);
    expect(files.acts).toContain("remove");
  });
});

describe("a file field encrypted at rest", () => {
  it("takes no upload, because the bucket holds the bytes under no tenant key (ADR-0487)", async () => {
    const classified = {
      ...manifest,
      entities: (manifest.entities ?? []).map((e) =>
        e.name !== "Expense"
          ? e
          : {
              ...e,
              fields: e.fields.map((f) =>
                f.name === "receipt" ? { ...f, classification: "phi" as const } : f,
              ),
            },
      ),
    };
    const files = new FakeFiles();
    const server = compileOperateServer(classified, {
      store: new InMemoryEntityStore(),
      principalRoles,
      files,
    });
    const out = await call(server, FILE_OPERATION_IDS.requestUpload, {
      role: "erp_admin",
      body: {
        entity: "Expense",
        field: "receipt",
        filename: "r.pdf",
        contentType: "application/pdf",
        sizeBytes: 10,
      },
    });
    expect(out.status).toBe(422);
    expect(bodyOf(out)["error"]).toBe("file_classification_unsupported");
    expect(files.acts).toEqual([]);
  });
});
