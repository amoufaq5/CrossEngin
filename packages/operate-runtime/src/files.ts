import {
  computeClassifiedFieldRedaction,
  rbacCheck,
  type ClassifiedField,
  type Principal,
} from "@crossengin/auth";
import { requiresEncryptionAtRest, type DataClassification } from "@crossengin/types/meta-schema";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { principalUserId, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { FileStatus } from "@crossengin/files";

import type { HandlerContext } from "./handlers.js";
import { drainList } from "./list-drain.js";
import type { EntityValidationPlan, FieldRule } from "./validation.js";
import { maskWrite } from "./write-mask.js";

/**
 * Files a record's `file` field can reference (ADR-0487).
 *
 * The runtime owns the **authorization** and the **reference rule**; a deployment supplies the
 * storage through `FileService` — a Postgres metadata store over an S3-compatible bucket in
 * `apps/operate-server` — so this package depends on no socket and no SQL.
 *
 * Two decisions carry it.
 *
 * **A file is authorised by the field it is for, not by a role of its own.** An upload names an
 * entity and one of its `file` fields; uploading needs what writing that field needs (the entity's
 * `create` or `update` grant and the field's write mask), downloading needs what reading it needs
 * (the entity's `read` grant and the field's read rule — explicit grant or classification default).
 * A dedicated upload role would be a second authority over the same bytes the manifest already
 * governs, and two authorities over one fact is the shape that disagrees. Because the grant is the
 * field's, a file is **bound** to that field: a record of another entity may not reference it, or
 * reading that entity would hand out bytes its own grants never covered.
 *
 * **A field holds a file id, and the id must name an available file of this tenant bound to this
 * field.** Before this, `file` was `acceptAny` and held any JSON; the published schema said so
 * honestly and nothing resolved a value to content. Now the value is an id the server checks on
 * every create and update, and a deployment with no file storage refuses a file value outright
 * (`file_storage_unavailable`) rather than storing a string that names nothing.
 */

export const FILE_OPERATION_IDS = {
  requestUpload: "files.upload.request",
  completeUpload: "files.upload.complete",
  read: "files.read",
  download: "files.download",
  list: "files.list",
  remove: "files.delete",
} as const;

/** What a route answers about a stored file. No storage key: that is the deployment's layout. */
export interface StoredFileView {
  readonly id: string;
  readonly entity: string;
  readonly field: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly checksumSha256: string | null;
  readonly status: FileStatus;
  readonly uploadedBy: string;
  readonly uploadedAt: string;
}

export interface PresignedTransfer {
  readonly url: string;
  readonly method: "PUT" | "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

/** Who is acting, as an audit row names them. */
export interface FileActor {
  readonly principalId: string | null;
  readonly userId: string | null;
  readonly roles: readonly string[];
  readonly requestId: string;
}

export interface FileServiceLimits {
  readonly maxBytes: number;
  readonly contentTypes: ReadonlySet<string>;
}

/**
 * Why a storage-side act did not happen. `unrecordable` is the record-before-act rule: an act whose
 * audit row cannot be written is not performed (503). `object_store_unavailable` is the bucket
 * refusing or unreachable (502).
 */
export const FILE_SERVICE_REFUSALS = [
  "unrecordable",
  "object_store_unavailable",
  "object_missing",
  "size_mismatch",
  "checksum_mismatch",
  "not_uploading",
] as const;
export type FileServiceRefusal = (typeof FILE_SERVICE_REFUSALS)[number];

const REFUSAL_STATUS: Readonly<Record<FileServiceRefusal, number>> = {
  unrecordable: 503,
  object_store_unavailable: 502,
  object_missing: 409,
  size_mismatch: 422,
  checksum_mismatch: 422,
  not_uploading: 409,
};

export type FileServiceResult<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly refusal: FileServiceRefusal; readonly detail: string };

export interface FileService {
  readonly limits: FileServiceLimits;
  requestUpload(input: {
    readonly tenantId: string;
    readonly actor: FileActor;
    readonly entity: string;
    readonly field: string;
    readonly filename: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly checksumSha256: string | null;
    /** The field's classification, or `internal` for an unclassified field (ADR-0487). */
    readonly dataClass: DataClassification;
  }): Promise<
    FileServiceResult<{ readonly file: StoredFileView; readonly upload: PresignedTransfer }>
  >;
  completeUpload(
    tenantId: string,
    file: StoredFileView,
    actor: FileActor,
  ): Promise<FileServiceResult<{ readonly file: StoredFileView }>>;
  issueDownload(
    tenantId: string,
    file: StoredFileView,
    actor: FileActor,
  ): Promise<FileServiceResult<{ readonly download: PresignedTransfer }>>;
  remove(
    tenantId: string,
    file: StoredFileView,
    actor: FileActor,
  ): Promise<FileServiceResult<object>>;
  get(tenantId: string, fileId: string): Promise<StoredFileView | null>;
  list(
    tenantId: string,
    page: { readonly afterId: string | null; readonly limit: number },
  ): Promise<{ readonly files: readonly StoredFileView[]; readonly nextAfterId: string | null }>;
  /** The files among `ids` that exist **in this tenant**, keyed by id. */
  resolve(tenantId: string, ids: readonly string[]): Promise<ReadonlyMap<string, StoredFileView>>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** A file id as a field holds it: the lower-case uuid `meta.files.id` carries. */
export function isFileId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** Whether a rule is a `file` field, directly or as an array's element. */
function isFileRule(rule: FieldRule): boolean {
  return rule.kind === "file" || (rule.kind === "array" && rule.element?.kind === "file");
}

export function fileFieldsOf(plan: EntityValidationPlan | undefined): readonly FieldRule[] {
  return (plan ?? []).filter(isFileRule);
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function idsIn(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.filter(isFileId);
  return isFileId(value) ? [value] : [];
}

export interface NamedFileReference {
  readonly field: string;
  readonly id: string;
}

/**
 * The file ids a body names in this entity's `file` fields. Synchronous on purpose: a body naming
 * none — every write to every entity without a file field — costs no `await`, so this rule adds no
 * scheduling point to the write paths whose interleavings the race tests pin.
 */
export function namedFileReferences(
  ctx: HandlerContext,
  entity: string,
  body: Readonly<Record<string, unknown>>,
): readonly NamedFileReference[] {
  const named: NamedFileReference[] = [];
  for (const rule of fileFieldsOf(ctx.validationPlans?.get(entity))) {
    if (!Object.prototype.hasOwnProperty.call(body, rule.name)) continue;
    for (const id of idsIn(body[rule.name])) named.push({ field: rule.name, id });
  }
  return named;
}

/**
 * The reference rule, asked on every create and update after the body's types are checked.
 *
 * `null` when every file id the body names is an available file of this tenant bound to this
 * entity and field. A file of another tenant reads as absent — the service resolves within the
 * tenant only — so the refusal cannot tell a caller another tenant's file exists.
 */
export async function fileReferenceRefusal(
  ctx: HandlerContext,
  entity: string,
  tenantId: string,
  named: readonly NamedFileReference[],
): Promise<HandlerOutput | null> {
  if (named.length === 0) return null;
  if (ctx.files === undefined) {
    return json(422, {
      error: "file_storage_unavailable",
      detail:
        "a file field holds the id of an uploaded file, and this deployment has no file storage" +
        " configured, so no value can be accepted; see the deployment's object storage settings",
      fields: [...new Set(named.map((n) => n.field))],
    });
  }
  const found = await ctx.files.resolve(tenantId, [...new Set(named.map((n) => n.id))]);
  const problems: { field: string; fileId: string; reason: string }[] = [];
  for (const { field, id } of named) {
    const file = found.get(id);
    if (file === undefined) problems.push({ field, fileId: id, reason: "not_found" });
    else if (file.status !== "available")
      problems.push({ field, fileId: id, reason: "not_available" });
    else if (file.entity !== entity || file.field !== field) {
      problems.push({ field, fileId: id, reason: "uploaded_for_another_field" });
    }
  }
  if (problems.length === 0) return null;
  return json(422, {
    error: "file_reference_invalid",
    detail:
      "a file field may name only a completed upload of this tenant made for that entity and field",
    fields: problems,
  });
}

export interface FileRouteDeps {
  readonly ctx: HandlerContext;
  readonly files: FileService;
  /** Resolves the request principal to the auth layer's `Principal`, the handlers' own mapping. */
  readonly authPrincipal: (resolved: ResolvedPrincipal | null) => Principal;
  /** How many of the owning entity's records a delete may scan for references before refusing. */
  readonly referenceScanCeiling: number;
}

function classifiedFieldOf(ctx: HandlerContext, entity: string, field: string): ClassifiedField {
  const found = ctx.classifiedFields?.get(entity)?.find((f) => f.name === field);
  return found ?? { name: field };
}

/** Whether the principal could write this field on a create or an update of its entity. */
function mayWriteField(
  ctx: HandlerContext,
  principal: Principal,
  entity: string,
  field: string,
): boolean {
  const policy = ctx.policyForEntity?.(entity);
  for (const op of ["create", "update"] as const) {
    const entityOk = rbacCheck({
      principal,
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity,
      operation: op,
      ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
    }).allowed;
    if (!entityOk) continue;
    const refusal = maskWrite({
      mode: ctx.writeMaskMode ?? "explicit_only",
      entity,
      principal,
      entityPerms: ctx.permissions[entity] ?? {},
      roles: ctx.roles,
      classifiedFields: ctx.classifiedFields?.get(entity) ?? [],
      writtenKeys: [field],
      writeOp: op,
      ...(policy !== undefined ? { policy } : {}),
      ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
    });
    if (refusal === null) return true;
  }
  return false;
}

/**
 * Whether the principal may read this field: the entity's `read` grant, then the field's own rule —
 * its explicit read grant, or its classification's default — exactly as the response redaction
 * would answer it. A record-bearing obligation cannot be discharged here (a file is not a record),
 * so it refuses, which is the fail-closed reading.
 */
function mayReadField(
  ctx: HandlerContext,
  principal: Principal,
  entity: string,
  field: string,
): boolean {
  const entityOk = rbacCheck({
    principal,
    permissions: ctx.permissions,
    roles: ctx.roles,
    entity,
    operation: "read",
    ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
  }).allowed;
  if (!entityOk) return false;
  const redaction = computeClassifiedFieldRedaction(
    principal,
    ctx.permissions[entity] ?? {},
    ctx.roles,
    [classifiedFieldOf(ctx, entity, field)],
    ctx.policyForEntity?.(entity) ?? {},
  );
  return !redaction.redacted.includes(field);
}

function actorOf(deps: FileRouteDeps, principal: ResolvedPrincipal, requestId: string): FileActor {
  const { primaryRole, secondaryRoles } = deps.ctx.principalRoles(principal);
  return {
    principalId: principal.principalId,
    userId: principalUserId(principal),
    roles: [primaryRole, ...(secondaryRoles ?? [])],
    requestId,
  };
}

function refused(result: {
  readonly refusal: FileServiceRefusal;
  readonly detail: string;
}): HandlerOutput {
  return json(REFUSAL_STATUS[result.refusal], { error: result.refusal, detail: result.detail });
}

function firstQuery(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}

const NOT_FOUND = json(404, { error: "not_found", detail: "no file with that id in this tenant" });

/**
 * The six routes, keyed by operation id. Every one resolves the tenant from the credential and
 * never from the request: a file id from another tenant is simply not found.
 */
export function buildFileHandlers(deps: FileRouteDeps): Readonly<Record<string, Handler>> {
  const { ctx, files } = deps;

  const tenantOf = (principal: ResolvedPrincipal | null): string | null =>
    principal?.tenantId ?? null;
  const noTenant = json(401, {
    error: "tenant_required",
    detail: "request principal has no tenant",
  });

  const loadOwned = async (
    tenantId: string,
    id: string | undefined,
  ): Promise<StoredFileView | null> => {
    if (id === undefined || !isFileId(id)) return null;
    return files.get(tenantId, id);
  };

  const requestUpload: Handler = async ({ request, principal, parsedBody }) => {
    const tenantId = tenantOf(principal);
    if (tenantId === null || principal === null) return noTenant;
    const body = parsedBody ?? {};
    const entity = body["entity"];
    const field = body["field"];
    const filename = body["filename"];
    const contentType = body["contentType"];
    const sizeBytes = body["sizeBytes"];
    const checksum = body["checksumSha256"] ?? null;
    const extra = Object.keys(body).filter(
      (k) =>
        !["entity", "field", "filename", "contentType", "sizeBytes", "checksumSha256"].includes(k),
    );
    if (
      typeof entity !== "string" ||
      typeof field !== "string" ||
      typeof filename !== "string" ||
      filename.length < 1 ||
      filename.length > 512 ||
      /[\u0000-\u001f\u007f/\\]/.test(filename) ||
      typeof contentType !== "string" ||
      !CONTENT_TYPE_RE.test(contentType) ||
      typeof sizeBytes !== "number" ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 1 ||
      (checksum !== null && (typeof checksum !== "string" || !SHA256_RE.test(checksum))) ||
      extra.length > 0
    ) {
      return json(400, {
        error: "invalid_request",
        detail:
          "the body is {entity, field, filename, contentType, sizeBytes, checksumSha256?}: a filename of" +
          " 1..512 characters with no path separator or control character, a lower-case type/subtype," +
          " a positive integer size, and an optional lower-case hex SHA-256",
      });
    }
    const rule = fileFieldsOf(ctx.validationPlans?.get(entity)).find((r) => r.name === field);
    if (rule === undefined) {
      return json(422, {
        error: "not_a_file_field",
        detail: `${entity}.${field} is not a file field this deployment serves`,
      });
    }
    const auth = deps.authPrincipal(principal);
    if (!mayWriteField(ctx, auth, entity, field)) {
      return json(403, {
        error: "forbidden",
        detail: `this principal may not write ${entity}.${field}, so it may not upload a file for it`,
      });
    }
    if (!files.limits.contentTypes.has(contentType)) {
      return json(422, {
        error: "content_type_not_allowed",
        detail: `this deployment accepts uploads of: ${[...files.limits.contentTypes].sort().join(", ")}`,
      });
    }
    if (sizeBytes > files.limits.maxBytes) {
      return json(422, {
        error: "file_too_large",
        detail: `this deployment accepts uploads of at most ${files.limits.maxBytes.toString()} bytes`,
      });
    }
    const classification = classifiedFieldOf(ctx, entity, field).classification;
    // A field this platform encrypts at rest in Postgres (ADR-0338) gets no upload: the bytes would
    // sit in a bucket under the provider's encryption alone, with no per-tenant key and nothing to
    // destroy, which is the plaintext-PHI state that ADR refuses by default. Refused here, before
    // anything is recorded or presigned, rather than stored and reported.
    if (classification !== undefined && requiresEncryptionAtRest(classification)) {
      return json(422, {
        error: "file_classification_unsupported",
        detail:
          `${entity}.${field} is classified ${classification}, which this platform encrypts at rest;` +
          " an uploaded file is not encrypted under the tenant's key, so this field takes no upload",
      });
    }
    const result = await files.requestUpload({
      tenantId,
      actor: actorOf(deps, principal, request.id),
      entity,
      field,
      filename,
      contentType,
      sizeBytes,
      checksumSha256: checksum,
      dataClass: classification ?? "internal",
    });
    if (!result.ok) return refused(result);
    return json(201, { file: result.file, upload: result.upload });
  };

  const completeUpload: Handler = async ({ request, principal, params }) => {
    const tenantId = tenantOf(principal);
    if (tenantId === null || principal === null) return noTenant;
    const file = await loadOwned(tenantId, params["id"]);
    if (file === null) return NOT_FOUND;
    if (!mayWriteField(ctx, deps.authPrincipal(principal), file.entity, file.field)) {
      return json(403, {
        error: "forbidden",
        detail: `this principal may not write ${file.entity}.${file.field}`,
      });
    }
    // Completing twice is the same request answered twice, not a conflict.
    if (file.status === "available") return json(200, { file: file });
    const result = await files.completeUpload(tenantId, file, actorOf(deps, principal, request.id));
    if (!result.ok) return refused(result);
    return json(200, { file: result.file });
  };

  const read: Handler = async ({ principal, params }) => {
    const tenantId = tenantOf(principal);
    if (tenantId === null || principal === null) return noTenant;
    const file = await loadOwned(tenantId, params["id"]);
    if (file === null) return NOT_FOUND;
    if (!mayReadField(ctx, deps.authPrincipal(principal), file.entity, file.field)) {
      return json(403, {
        error: "forbidden",
        detail: `this principal may not read ${file.entity}.${file.field}`,
      });
    }
    return json(200, { file: file });
  };

  const download: Handler = async ({ request, principal, params }) => {
    const tenantId = tenantOf(principal);
    if (tenantId === null || principal === null) return noTenant;
    const file = await loadOwned(tenantId, params["id"]);
    if (file === null) return NOT_FOUND;
    if (!mayReadField(ctx, deps.authPrincipal(principal), file.entity, file.field)) {
      return json(403, {
        error: "forbidden",
        detail: `this principal may not read ${file.entity}.${file.field}`,
      });
    }
    if (file.status !== "available") {
      return json(409, {
        error: "not_available",
        detail: `the file is ${file.status}, not available`,
      });
    }
    const result = await files.issueDownload(tenantId, file, actorOf(deps, principal, request.id));
    if (!result.ok) return refused(result);
    return json(200, { download: result.download });
  };

  const list: Handler = async ({ principal, request }) => {
    const tenantId = tenantOf(principal);
    if (tenantId === null || principal === null) return noTenant;
    const limitRaw = firstQuery(request.query["limit"]);
    const after = firstQuery(request.query["after"]) ?? null;
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200 ||
      (after !== null && !isFileId(after))
    ) {
      return json(400, {
        error: "invalid_request",
        detail: "limit is an integer 1..200 and after is a file id",
      });
    }
    const page = await files.list(tenantId, { afterId: after, limit });
    const auth = deps.authPrincipal(principal);
    // A file the caller may not read is dropped from the page and the cursor still advances past
    // it, so a page can be short while `nextAfterId` is non-null (ADR-0345's rule for a list).
    const readable = new Map<string, boolean>();
    const visible = page.files.filter((f) => {
      const key = `${f.entity}\u0000${f.field}`;
      let ok = readable.get(key);
      if (ok === undefined) {
        ok = mayReadField(ctx, auth, f.entity, f.field);
        readable.set(key, ok);
      }
      return ok;
    });
    return json(200, { data: visible, nextAfterId: page.nextAfterId });
  };

  const remove: Handler = async ({ request, principal, params }) => {
    const tenantId = tenantOf(principal);
    if (tenantId === null || principal === null) return noTenant;
    const file = await loadOwned(tenantId, params["id"]);
    if (file === null) return NOT_FOUND;
    if (!mayWriteField(ctx, deps.authPrincipal(principal), file.entity, file.field)) {
      return json(403, {
        error: "forbidden",
        detail: `this principal may not write ${file.entity}.${file.field}`,
      });
    }
    // A record that names the file would be left pointing at nothing, so the delete is refused while
    // one does. The scan reads the owning entity alone — a file cannot be referenced from another
    // (`uploaded_for_another_field`) — and a scan the ceiling stops refuses rather than guessing.
    let referencedBy: string | null = null;
    const outcome = await drainList(
      ctx.store,
      tenantId,
      file.entity,
      { sort: [], filters: [] },
      { ceiling: deps.referenceScanCeiling },
      (records) => {
        if (referencedBy !== null) return;
        for (const r of records) {
          if (idsIn(r[file.field]).includes(file.id)) {
            referencedBy = String(r["id"] ?? "");
            return;
          }
        }
      },
    );
    if (referencedBy !== null) {
      return json(409, {
        error: "file_referenced",
        detail: `${file.entity} ${String(referencedBy)} names this file in ${file.field}; clear that field first`,
      });
    }
    if (!outcome.complete) {
      return json(409, {
        error: "reference_scan_incomplete",
        detail: `more ${file.entity} records exist than this deployment scans for a reference, so the delete cannot show the file is unreferenced`,
      });
    }
    const result = await files.remove(tenantId, file, actorOf(deps, principal, request.id));
    if (!result.ok) return refused(result);
    return { kind: "empty", status: 204 };
  };

  return {
    [FILE_OPERATION_IDS.requestUpload]: requestUpload,
    [FILE_OPERATION_IDS.completeUpload]: completeUpload,
    [FILE_OPERATION_IDS.read]: read,
    [FILE_OPERATION_IDS.download]: download,
    [FILE_OPERATION_IDS.list]: list,
    [FILE_OPERATION_IDS.remove]: remove,
  };
}
