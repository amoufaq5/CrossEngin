import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import {
  etaCanonical,
  etaIssuerSignature,
  etaMember,
  etaText,
  etaWithout,
  parseEtaJson,
  signEtaCades,
  validateEtaDocument,
  verifyEtaCades,
  type EtaJson,
  type EtaObject,
  type EtaSigningMaterial,
} from "@crossengin/einvoicing";

import type { RunningFake } from "./einvoice-fakes.js";

/**
 * **Test double only** (ADR-0545): a local stand-in for the Egyptian Tax Authority's identity service and
 * e-invoicing API, so onboarding, issue, validation, cancellation and the submission job can be run end
 * to end without a taxpayer's credentials. It does what this platform understood ETA to do from the
 * SDK — a client-credentials token, a submission answered with UUIDs, asynchronous validation to Valid
 * or Invalid, cancellation inside a window, a search by internal ID — and it verifies each document's
 * CAdES-BES signature over its canonical form and that the certificate names the issuer. It is **not**
 * ETA: its validation is this platform's own rule subset, and its answers' shapes are the SDK's
 * documentation read, not ETA's answers observed. Never wired into the serving binary.
 */

export type FakeEtaMode = "ok" | "reject" | "invalid" | "down";

export interface FakeEtaDocument {
  readonly uuid: string;
  readonly longId: string;
  readonly submissionId: string;
  readonly internalId: string;
  readonly issuerId: string;
  readonly references: readonly string[];
  readonly receivedAt: number;
  status: "Submitted" | "Valid" | "Invalid" | "Cancelled" | "Rejected";
  errors: { readonly code: string; readonly message: string }[];
  /** Status reads left before the document is decided (0 = decided on the first read). */
  pendingReads: number;
}

export interface FakeEtaState {
  readonly clientId: string;
  readonly clientSecret: string;
  /** The issuer RIN the credentials belong to; a document from anyone else is `IncorrectSubmitter`. */
  readonly rin: string;
  mode: FakeEtaMode;
  /** How many status reads a document stays Submitted for. */
  validationReads: number;
  /** Cancellation window in ms from receipt (ETA's is set by law; the fake's is configurable). */
  cancelWindowMs: number;
  /** How long an identical payload is refused `DuplicateSubmission` (ETA: ten minutes). */
  duplicateWindowMs: number;
  /** Submissions that should be accepted but answered with a dropped connection (a lost answer). */
  dropNextAnswers: number;
  /** Cancellations that should take effect but be answered with a dropped connection (ADR-0550). */
  dropNextCancelAnswers: number;
  readonly documents: Map<string, FakeEtaDocument>;
  /** Every submission POST, in arrival order. */
  readonly submissions: { readonly internalIds: readonly string[]; readonly status: number }[];
  tokensIssued: number;
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function etaId(n: number): string {
  let s = "";
  const bytes = randomBytes(n);
  for (const b of bytes) s += ALPHABET[b % 32];
  return s;
}

export async function startFakeEta(opts: {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly rin: string;
  readonly port?: number;
}): Promise<RunningFake<FakeEtaState>> {
  const tokens = new Set<string>();
  const recentPayloads = new Map<string, number>();
  const state: FakeEtaState = {
    clientId: opts.clientId ?? "fake-client",
    clientSecret: opts.clientSecret ?? "fake-secret",
    rin: opts.rin,
    mode: "ok",
    validationReads: 0,
    cancelWindowMs: 7 * 24 * 3_600_000,
    duplicateWindowMs: 10 * 60_000,
    dropNextAnswers: 0,
    dropNextCancelAnswers: 0,
    documents: new Map(),
    submissions: [],
    tokensIssued: 0,
  };

  const authed = (req: IncomingMessage): boolean => {
    const h = req.headers.authorization ?? "";
    return h.startsWith("Bearer ") && tokens.has(h.slice(7));
  };

  const decide = (doc: FakeEtaDocument, parsed: EtaObject): void => {
    const sig = etaIssuerSignature(parsed);
    const canonical = etaCanonical(etaWithout(parsed, "signatures"));
    const errors: { code: string; message: string }[] = [];
    if (sig === null)
      errors.push({
        code: "SignatureMissing",
        message: "the document carries no issuer signature",
      });
    else {
      const v = verifyEtaCades(sig, canonical);
      if (!v.valid) errors.push({ code: "SignatureInvalid", message: v.problems.join(", ") });
      else if (v.registrationNumber !== doc.issuerId)
        errors.push({
          code: "SignatureIssuerMismatch",
          message: "the signing certificate is not the issuer's",
        });
    }
    for (const f of validateEtaDocument(parsed)) errors.push({ code: f.rule, message: f.message });
    if (state.mode === "invalid")
      errors.push({
        code: "GS1CodeValidator",
        message: "the item code is not a registered GS1 code (fake)",
      });
    for (const ref of doc.references) {
      const r = state.documents.get(ref);
      if (r === undefined || r.status !== "Valid")
        errors.push({
          code: "ReferencedDocumentInvalid",
          message: `referenced document ${ref} is not valid`,
        });
    }
    doc.errors = errors;
    doc.status = errors.length > 0 ? "Invalid" : "Valid";
  };

  const parsedDocs = new Map<string, EtaObject>();

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://fake");
      const text = await body(req);
      if (req.method === "POST" && url.pathname === "/__control") {
        const c = JSON.parse(text) as Partial<
          Pick<
            FakeEtaState,
            | "mode"
            | "validationReads"
            | "cancelWindowMs"
            | "duplicateWindowMs"
            | "dropNextAnswers"
            | "dropNextCancelAnswers"
          >
        >;
        if (c.mode !== undefined) state.mode = c.mode;
        if (c.validationReads !== undefined) state.validationReads = c.validationReads;
        if (c.cancelWindowMs !== undefined) state.cancelWindowMs = c.cancelWindowMs;
        if (c.duplicateWindowMs !== undefined) state.duplicateWindowMs = c.duplicateWindowMs;
        if (c.dropNextAnswers !== undefined) state.dropNextAnswers = c.dropNextAnswers;
        if (c.dropNextCancelAnswers !== undefined)
          state.dropNextCancelAnswers = c.dropNextCancelAnswers;
        send(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && url.pathname === "/__state") {
        send(res, 200, {
          mode: state.mode,
          documents: [...state.documents.values()],
          submissions: state.submissions,
          tokensIssued: state.tokensIssued,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/connect/token") {
        const form = new URLSearchParams(text);
        if (
          form.get("grant_type") !== "client_credentials" ||
          form.get("client_id") !== state.clientId ||
          form.get("client_secret") !== state.clientSecret
        ) {
          send(res, 400, { error: "invalid_client" });
          return;
        }
        const token = randomBytes(24).toString("base64url");
        tokens.add(token);
        state.tokensIssued += 1;
        send(res, 200, {
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "InvoicingAPI",
        });
        return;
      }
      if (!authed(req)) {
        send(res, 401, { error: { code: "Unauthorized", message: "no valid bearer token" } });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1.0/documentsubmissions") {
        if (state.mode === "down") {
          state.submissions.push({ internalIds: [], status: 503 });
          send(res, 503, { error: { code: "ServiceUnavailable", message: "down (fake)" } });
          return;
        }
        const payloadHash = createHash("sha256").update(text).digest("hex");
        const seen = recentPayloads.get(payloadHash);
        if (seen !== undefined && Date.now() - seen < state.duplicateWindowMs) {
          state.submissions.push({ internalIds: [], status: 422 });
          res.writeHead(422, { "content-type": "application/json", "retry-after": "600" });
          res.end(
            JSON.stringify({
              error: {
                code: "DuplicateSubmission",
                message: "identical submission within 10 minutes",
              },
            }),
          );
          return;
        }
        recentPayloads.set(payloadHash, Date.now());
        let submission;
        try {
          submission = parseEtaJson(text);
        } catch {
          send(res, 400, { error: { code: "BadStructure", message: "not JSON" } });
          return;
        }
        const docs = etaMember(submission, "documents");
        if (!Array.isArray(docs) || docs.length === 0) {
          send(res, 400, { error: { code: "BadStructure", message: "no documents" } });
          return;
        }
        const submissionId = etaId(26);
        const accepted: unknown[] = [];
        const rejected: unknown[] = [];
        const internalIds: string[] = [];
        for (const d of docs as readonly EtaJson[]) {
          const o = d as EtaObject;
          const internalId = etaText(o, "internalID") ?? "";
          internalIds.push(internalId);
          const issuerId = etaText(etaMember(o, "issuer"), "id") ?? "";
          if (issuerId !== state.rin) {
            rejected.push({
              internalId,
              error: {
                code: "IncorrectSubmitter",
                message: "the issuer is not the authenticated taxpayer",
                target: "issuer.id",
              },
            });
            continue;
          }
          if (state.mode === "reject") {
            rejected.push({
              internalId,
              error: {
                code: "BadArgument",
                message: "rejected (fake)",
                details: [
                  {
                    code: "InvalidValue",
                    message: "taxpayerActivityCode is not registered",
                    target: "taxpayerActivityCode",
                  },
                ],
              },
            });
            continue;
          }
          const refs = etaMember(o, "references");
          const doc: FakeEtaDocument = {
            uuid: etaId(26),
            longId: etaId(42),
            submissionId,
            internalId,
            issuerId,
            references: Array.isArray(refs)
              ? (refs as readonly EtaJson[]).filter((r): r is string => typeof r === "string")
              : [],
            receivedAt: Date.now(),
            status: "Submitted",
            errors: [],
            pendingReads: state.validationReads,
          };
          state.documents.set(doc.uuid, doc);
          parsedDocs.set(doc.uuid, o);
          accepted.push({ uuid: doc.uuid, longId: doc.longId, internalId });
        }
        state.submissions.push({ internalIds, status: 202 });
        if (state.dropNextAnswers > 0) {
          state.dropNextAnswers -= 1;
          res.destroy();
          return;
        }
        send(res, 202, { submissionId, acceptedDocuments: accepted, rejectedDocuments: rejected });
        return;
      }
      const raw = /^\/api\/v1\.0\/documents\/([A-Z0-9]+)\/raw$/.exec(url.pathname);
      if (req.method === "GET" && raw !== null) {
        const doc = state.documents.get(raw[1]!);
        if (doc === undefined) {
          send(res, 404, { error: { code: "NotFound", message: "no such document" } });
          return;
        }
        if (doc.status === "Submitted") {
          if (doc.pendingReads > 0) doc.pendingReads -= 1;
          else decide(doc, parsedDocs.get(doc.uuid)!);
        }
        send(res, 200, {
          uuid: doc.uuid,
          submissionUUID: doc.submissionId,
          longId: doc.longId,
          internalId: doc.internalId,
          status: doc.status,
          validationResults: {
            status:
              doc.status === "Submitted"
                ? "In progress"
                : doc.status === "Invalid"
                  ? "Invalid"
                  : "Valid",
            validationSteps: doc.errors.map((e) => ({
              name: e.code,
              status: "Invalid",
              error: { code: e.code, message: e.message },
            })),
          },
        });
        return;
      }
      const cancel = /^\/api\/v1\.0\/documents\/state\/([A-Z0-9]+)\/state$/.exec(url.pathname);
      if (req.method === "PUT" && cancel !== null) {
        const doc = state.documents.get(cancel[1]!);
        const b = JSON.parse(text) as { status?: string; reason?: string };
        if (doc === undefined) {
          send(res, 404, { error: { code: "NotFound", message: "no such document" } });
          return;
        }
        if (b.status !== "cancelled" || (b.reason ?? "") === "") {
          send(res, 400, {
            error: { code: "BadArgument", message: "status must be cancelled and a reason given" },
          });
          return;
        }
        if (doc.status !== "Valid" && doc.status !== "Submitted") {
          send(res, 400, {
            error: { code: "IncorrectState", message: `the document is ${doc.status}` },
          });
          return;
        }
        if (Date.now() - doc.receivedAt > state.cancelWindowMs) {
          send(res, 400, {
            error: { code: "OperationPeriodOver", message: "the cancellation period is over" },
          });
          return;
        }
        if (
          [...state.documents.values()].some(
            (d) => d.references.includes(doc.uuid) && d.status === "Valid",
          )
        ) {
          send(res, 400, {
            error: {
              code: "ActiveReferencingDocuments",
              message: "a valid document references this one",
            },
          });
          return;
        }
        doc.status = "Cancelled";
        if (state.dropNextCancelAnswers > 0) {
          state.dropNextCancelAnswers -= 1;
          res.destroy();
          return;
        }
        send(res, 200, {});
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1.0/documents/search") {
        const internalId = url.searchParams.get("internalID");
        const hits = [...state.documents.values()].filter(
          (d) => internalId === null || d.internalId === internalId,
        );
        send(res, 200, {
          result: hits.map((d) => ({
            uuid: d.uuid,
            submissionUUID: d.submissionId,
            longId: d.longId,
            internalId: d.internalId,
            status: d.status,
          })),
          metadata: { continuationToken: "EndofResultSet" },
        });
        return;
      }
      send(res, 404, {
        error: { code: "NotFound", message: `${req.method ?? ""} ${url.pathname}` },
      });
    })().catch((err: unknown) => {
      send(res, 500, {
        error: { code: "FakeError", message: err instanceof Error ? err.message : String(err) },
      });
    });
  });
  const url = await new Promise<string>((resolve) => {
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(
        `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port.toString() : "0"}`,
      );
    });
  });
  return {
    url,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** **Test double**: a signing service beside a "token", speaking `RemoteEtaSigner`'s protocol. */
export async function startFakeEtaSigner(
  material: EtaSigningMaterial,
  token: string,
  port = 0,
): Promise<RunningFake<{ signed: number }>> {
  const state = { signed: 0 };
  const server = createServer((req, res) => {
    void (async () => {
      const text = await body(req);
      if (req.headers.authorization !== `Bearer ${token}`) {
        send(res, 401, { error: "unauthorized" });
        return;
      }
      const b = JSON.parse(text) as { canonical?: string };
      state.signed += 1;
      send(res, 200, { signature: signEtaCades(b.canonical ?? "", material, new Date()) });
    })();
  });
  const url = await new Promise<string>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve(
        `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port.toString() : "0"}`,
      );
    });
  });
  return { url, state, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
