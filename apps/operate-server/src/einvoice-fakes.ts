import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  at,
  childElements,
  createFakeCa,
  descendants,
  parseXml,
  textOf,
  validatePintAeDocument,
  validateZatcaInvoice,
  verifyZatcaStamp,
  zatcaInvoiceHash,
  type FakeCa,
} from "@crossengin/einvoicing";

import { scalarText } from "./einvoice-model.js";

/**
 * **Test doubles only** (ADR-0530, ADR-0531): a local stand-in for ZATCA's e-invoicing API and one for a
 * UAE accredited service provider speaking the reference protocol, so the onboarding, the issue flow and
 * the submission job can be exercised end to end without the owner's credentials. Nothing here is
 * ZATCA's behaviour beyond what this platform understood from its published manuals: the fake checks the
 * signature, the hash and this platform's own rule subset, and keeps each certificate's chain so a test
 * can see whether retries and concurrent issues kept it intact. It is never wired into the serving
 * binary; the tests and the live verification start it.
 */

export type FakeMode = "ok" | "reject" | "down";

export interface FakeZatcaState {
  readonly otp: string;
  /** Mode per call family; `/__control` changes it at run time. */
  mode: {
    compliance: FakeMode;
    reporting: FakeMode;
    clearance: FakeMode;
    clearanceDeactivated: boolean;
  };
  /** Documents received, in arrival order (a resubmission appears twice). */
  readonly received: {
    readonly path: string;
    readonly icv: string | null;
    readonly pih: string | null;
    readonly hash: string;
    readonly uuid: string;
    readonly status: number;
  }[];
  /** Chain problems seen: a reused ICV, or a PIH that is not the hash of the document generated before it. */
  readonly chainProblems: string[];
  /**
   * The `notAfter` every certificate issued from now on carries (ISO instant); null is the fake CA's
   * default. Lets a test issue a certificate close to expiry (ADR-0539).
   */
  certificateNotAfter: string | null;
  /** Production CSIDs renewed (`PATCH /production/csids`), in order. */
  readonly renewals: {
    readonly unit: string;
    readonly previousCertificate: string;
    readonly certificate: string;
  }[];
}

export interface RunningFake<S> {
  readonly url: string;
  readonly state: S;
  close(): Promise<void>;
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

function listen(server: Server, port: number): Promise<string> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve(
        `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port.toString() : "0"}`,
      );
    });
  });
}

interface Credential {
  readonly kind: "compliance" | "production";
  /**
   * The EGS unit the credential belongs to: set when its compliance CSID is issued and inherited by
   * its production CSID and every renewal of it. The chain is the unit's, not one certificate's, so a
   * renewal must not restart it (ADR-0539).
   */
  readonly unit: string;
  readonly csrPem: string;
  readonly certificate: string;
  readonly secret: string;
}

const genesis =
  "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==";

export async function startFakeZatca(
  opts: { readonly otp?: string; readonly port?: number } = {},
): Promise<RunningFake<FakeZatcaState>> {
  const ca: FakeCa = createFakeCa();
  const tokens = new Map<string, Credential>();
  // Per EGS unit: ICV → the hash and PIH of the document that carried it.
  const chains = new Map<string, Map<number, { hash: string; pih: string | null }>>();
  // Per EGS unit: every certificate it has held, so a document signed before a renewal still verifies
  // as the unit's. Whether ZATCA itself accepts such a document after the renewal is not known here.
  const unitCertificates = new Map<string, Set<string>>();
  let serial = 1000;
  const state: FakeZatcaState = {
    otp: opts.otp ?? "123345",
    mode: { compliance: "ok", reporting: "ok", clearance: "ok", clearanceDeactivated: false },
    received: [],
    chainProblems: [],
    certificateNotAfter: null,
    renewals: [],
  };

  const issue = (
    kind: Credential["kind"],
    csrPem: string,
    unit?: string,
  ): Record<string, unknown> => {
    serial += 1;
    const notAfter =
      state.certificateNotAfter === null ? undefined : new Date(state.certificateNotAfter);
    const certificate = ca.issue(
      csrPem,
      serial,
      notAfter === undefined ? undefined : new Date(Date.UTC(2026, 0, 1)),
      notAfter,
    );
    const token = Buffer.from(certificate, "utf8").toString("base64");
    const secret = randomBytes(18).toString("base64");
    const owner = unit ?? `egs-${serial.toString()}`;
    tokens.set(token, { kind, unit: owner, csrPem, certificate, secret });
    const held = unitCertificates.get(owner) ?? new Set<string>();
    held.add(certificate);
    unitCertificates.set(owner, held);
    return {
      requestID: serial,
      dispositionMessage: "ISSUED",
      binarySecurityToken: token,
      secret,
      errors: [],
    };
  };

  const auth = (req: IncomingMessage, kind: Credential["kind"]): Credential | null => {
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Basic ")) return null;
    const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
    const i = decoded.lastIndexOf(":");
    const cred = tokens.get(decoded.slice(0, i));
    return cred !== undefined && cred.kind === kind && cred.secret === decoded.slice(i + 1)
      ? cred
      : null;
  };

  const check = (raw: Record<string, unknown>, cred: Credential) => {
    const xml = Buffer.from(scalarText(raw["invoice"]), "base64").toString("utf8");
    const errors: { code: string; message: string; category: string }[] = [];
    const warnings: { code: string; message: string; category: string }[] = [];
    let doc;
    try {
      doc = parseXml(xml);
    } catch {
      return {
        xml,
        errors: [
          { code: "XSD_INVALID", message: "the document is not well-formed XML", category: "XSD" },
        ],
        warnings,
        icv: null,
        pih: null,
        hash: "",
      };
    }
    const hash = zatcaInvoiceHash(doc);
    if (hash !== raw["invoiceHash"])
      errors.push({
        code: "invoiceHash_QRCODE_INVALID",
        message: "invoiceHash does not match the document",
        category: "HASH",
      });
    const stamp = verifyZatcaStamp(doc);
    if (!stamp.ok)
      for (const p of stamp.problems)
        errors.push({ code: "SIGNATURE_INVALID", message: p, category: "SIGNATURE" });
    const signer = textOf(descendants(doc).find((n) => n.name === "ds:X509Certificate") ?? null);
    if (
      signer !== null &&
      signer !== cred.certificate &&
      !(unitCertificates.get(cred.unit)?.has(signer) ?? false)
    ) {
      errors.push({
        code: "CERTIFICATE_MISMATCH",
        message: "the document is signed by a certificate other than the caller's",
        category: "SIGNATURE",
      });
    }
    for (const f of validateZatcaInvoice(doc, {
      today: new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10),
      requireStamp: true,
    })) {
      errors.push({ code: f.rule, message: f.message, category: "KSA" });
    }
    let icv: string | null = null;
    let pih: string | null = null;
    for (const ref of childElements(doc, "cac:AdditionalDocumentReference")) {
      const id = textOf(at(ref, "cbc:ID"));
      if (id === "ICV") icv = textOf(at(ref, "cbc:UUID"));
      if (id === "PIH") pih = textOf(at(ref, "cac:Attachment/cbc:EmbeddedDocumentBinaryObject"));
    }
    return { xml, errors, warnings, icv, pih, hash };
  };

  // The generation chain, not the arrival order: ZATCA's Detailed Technical Guideline says documents
  // "need not be submitted in the same sequence as they were generated as long as the PDH in the
  // document always refers to ... the last document that was generated", and checks the sequence in
  // its backend. So the check is between neighbours by ICV, whichever arrives first, and a
  // resubmission of the same document (the same ICV and hash) is not a reuse.
  const chain = (cred: Credential, icv: string | null, pih: string | null, hash: string): void => {
    const n = icv === null ? Number.NaN : Number(icv);
    if (!Number.isSafeInteger(n) || n < 1) {
      state.chainProblems.push(`a document with no usable ICV (${icv ?? "none"})`);
      return;
    }
    const seen = chains.get(cred.unit) ?? new Map<number, { hash: string; pih: string | null }>();
    chains.set(cred.unit, seen);
    const same = seen.get(n);
    if (same !== undefined && same.hash !== hash)
      state.chainProblems.push(`ICV ${icv ?? ""} used twice`);
    const before = seen.get(n - 1);
    if (n === 1 && pih !== genesis) state.chainProblems.push("ICV 1: PIH is not the genesis hash");
    if (before !== undefined && pih !== before.hash)
      state.chainProblems.push(`ICV ${icv ?? ""}: PIH is not the previous document's hash`);
    const after = seen.get(n + 1);
    if (after !== undefined && after.pih !== hash)
      state.chainProblems.push(`ICV ${String(n + 1)}: PIH is not the previous document's hash`);
    seen.set(n, { hash, pih });
  };

  const server = createServer((req, res) => {
    void (async () => {
      const text = await body(req);
      const raw = (() => {
        try {
          return JSON.parse(text === "" ? "{}" : text) as Record<string, unknown>;
        } catch {
          return {};
        }
      })();
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (path === "/__control") {
        const { certificateNotAfter, ...mode } = raw;
        if (typeof certificateNotAfter === "string" || certificateNotAfter === null)
          state.certificateNotAfter = certificateNotAfter;
        Object.assign(state.mode, mode);
        return send(res, 200, state.mode);
      }
      if (path === "/__state") {
        return send(res, 200, {
          received: state.received,
          chainProblems: state.chainProblems,
          mode: state.mode,
          renewals: state.renewals,
        });
      }
      if (req.headers["accept-version"] !== "V2")
        return send(res, 400, {
          errors: [{ code: "Invalid-Request", message: "Accept-Version V2 is required" }],
        });
      if (path === "/compliance") {
        if (req.headers["otp"] !== state.otp)
          return send(res, 400, {
            errors: [{ code: "Invalid-OTP", message: "the OTP is not valid" }],
          });
        const csrPem = Buffer.from(scalarText(raw["csr"]), "base64").toString("utf8");
        try {
          return send(res, 200, issue("compliance", csrPem));
        } catch (err) {
          return send(res, 400, {
            errors: [
              {
                code: "Invalid-CSR",
                message: err instanceof Error ? err.message : "the CSR is not valid",
              },
            ],
          });
        }
      }
      if (path === "/production/csids" && req.method === "PATCH") {
        // Renewal (ADR-0539), as this platform understood it: authorised by the unit's current
        // production CSID and a fresh OTP, a new CSR in the body, and the old production CSID revoked.
        const cred = auth(req, "production");
        if (cred === null)
          return send(res, 401, {
            errors: [{ code: "Unauthorized", message: "production CSID required" }],
          });
        if (req.headers["otp"] !== state.otp)
          return send(res, 400, {
            errors: [{ code: "Invalid-OTP", message: "the OTP is not valid" }],
          });
        const csrPem = Buffer.from(scalarText(raw["csr"]), "base64").toString("utf8");
        let issued: Record<string, unknown>;
        try {
          issued = issue("production", csrPem, cred.unit);
        } catch (err) {
          return send(res, 400, {
            errors: [
              {
                code: "Invalid-CSR",
                message: err instanceof Error ? err.message : "the CSR is not valid",
              },
            ],
          });
        }
        for (const [token, c] of tokens) if (c === cred) tokens.delete(token);
        state.renewals.push({
          unit: cred.unit,
          previousCertificate: cred.certificate,
          certificate: Buffer.from(scalarText(issued["binarySecurityToken"]), "base64").toString(
            "utf8",
          ),
        });
        return send(res, 200, issued);
      }
      if (path === "/production/csids") {
        const cred = auth(req, "compliance");
        if (cred === null)
          return send(res, 401, {
            errors: [{ code: "Unauthorized", message: "compliance CSID required" }],
          });
        return send(res, 200, issue("production", cred.csrPem, cred.unit));
      }
      const family =
        path === "/compliance/invoices"
          ? "compliance"
          : path === "/invoices/reporting/single"
            ? "reporting"
            : path === "/invoices/clearance/single"
              ? "clearance"
              : null;
      if (family === null)
        return send(res, 404, { errors: [{ code: "Not-Found", message: path }] });
      const cred = auth(req, family === "compliance" ? "compliance" : "production");
      if (cred === null)
        return send(res, 401, {
          errors: [{ code: "Unauthorized", message: "invalid credentials" }],
        });
      const mode = state.mode[family];
      if (mode === "down") return send(res, 503, { message: "service unavailable" });
      if (family === "clearance" && state.mode.clearanceDeactivated)
        return send(res, 303, { message: "clearance is deactivated; report the invoice" });
      const r = check(raw, cred);
      const forced =
        mode === "reject"
          ? [
              {
                code: "BR-KSA-FAKE",
                message: "rejected by the fake ZATCA on request",
                category: "KSA",
              },
            ]
          : [];
      const errors = [...r.errors, ...forced];
      const status = errors.length > 0 ? 400 : 200;
      state.received.push({
        path,
        icv: r.icv,
        pih: r.pih,
        hash: r.hash,
        uuid: scalarText(raw["uuid"]),
        status,
      });
      if (family !== "compliance") chain(cred, r.icv, r.pih, r.hash);
      const validationResults = {
        infoMessages: [
          {
            type: "INFO",
            code: "XSD_ZATCA_VALID",
            category: "XSD validation",
            message: "Complied with UBL 2.1 standards",
            status: "PASS",
          },
        ],
        warningMessages: r.warnings,
        errorMessages: errors,
        status: errors.length > 0 ? "ERROR" : "PASS",
      };
      if (family === "clearance") {
        return send(res, status, {
          validationResults,
          clearanceStatus: errors.length > 0 ? "NOT_CLEARED" : "CLEARED",
          clearedInvoice: errors.length > 0 ? null : Buffer.from(r.xml, "utf8").toString("base64"),
        });
      }
      return send(res, status, {
        validationResults,
        reportingStatus: errors.length > 0 ? "NOT_REPORTED" : "REPORTED",
      });
    })().catch((err: unknown) =>
      send(res, 500, { message: err instanceof Error ? err.message : "internal" }),
    );
  });
  const url = await listen(server, opts.port ?? 0);
  return { url, state, close: () => new Promise((r) => server.close(() => r())) };
}

export interface FakeAspState {
  readonly token: string;
  mode: FakeMode;
  readonly received: {
    readonly uuid: string;
    readonly number: string;
    readonly status: number;
    readonly duplicate: boolean;
  }[];
}

/** A UAE ASP speaking the reference protocol of `ReferenceAspTransport`, validating PINT AE on receipt. */
export async function startFakeAsp(
  opts: { readonly token?: string; readonly port?: number } = {},
): Promise<RunningFake<FakeAspState>> {
  const state: FakeAspState = { token: opts.token ?? "fake-asp-token", mode: "ok", received: [] };
  const seen = new Set<string>();
  const server = createServer((req, res) => {
    void (async () => {
      const text = await body(req);
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (path === "/__control") {
        const raw = JSON.parse(text === "" ? "{}" : text) as { mode?: FakeMode };
        if (raw.mode !== undefined) state.mode = raw.mode;
        return send(res, 200, { mode: state.mode });
      }
      if (path === "/__state") return send(res, 200, state);
      if (path !== "/documents" || req.method !== "POST")
        return send(res, 404, { messages: [{ code: "not_found", message: path }] });
      if (req.headers.authorization !== `Bearer ${state.token}`)
        return send(res, 401, { messages: [{ code: "unauthorized", message: "bad token" }] });
      if (state.mode === "down") return send(res, 503, { messages: [] });
      const uuid = String(req.headers["idempotency-key"] ?? "");
      const duplicate = seen.has(uuid);
      let messages: { code: string; message: string }[];
      try {
        messages = validatePintAeDocument(parseXml(text)).map((f) => ({
          code: f.rule,
          message: f.message,
        }));
      } catch {
        messages = [{ code: "xml_invalid", message: "not well-formed XML" }];
      }
      if (state.mode === "reject")
        messages.push({ code: "ASP-FAKE", message: "rejected by the fake ASP on request" });
      const status = messages.length > 0 ? 422 : duplicate ? 200 : 202;
      state.received.push({
        uuid,
        number: String(req.headers["x-document-number"] ?? ""),
        status,
        duplicate,
      });
      if (status !== 422) seen.add(uuid);
      return send(res, status, { status: status === 422 ? "rejected" : "accepted", messages });
    })().catch((err: unknown) =>
      send(res, 500, {
        messages: [{ code: "internal", message: err instanceof Error ? err.message : "" }],
      }),
    );
  });
  const url = await listen(server, opts.port ?? 0);
  return { url, state, close: () => new Promise((r) => server.close(() => r())) };
}
