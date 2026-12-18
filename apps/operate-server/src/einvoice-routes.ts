import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute, SettingsStore } from "@crossengin/operate-runtime";

import { EinvoiceRefused } from "./einvoice-mapping.js";
import { scalarText, statusAdmitsSending, type EinvoiceDocument } from "./einvoice-model.js";
import { qrModuleRows, type EinvoiceService } from "./einvoice-service.js";
import type { EinvoiceStorePort } from "./einvoice-store.js";
import { refusalOf, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * E-invoicing's routes (ADR-0530, ADR-0531). Every read of an ERP record and the `send` transition run
 * **as the caller**, through the gateway's own handlers, so the grants, the document locks, the GL
 * posting and the audit row are the ones a person meets sending the invoice by hand — and nothing here
 * can issue an e-invoice for an invoice the caller could not read or send.
 */

export const EINVOICE_OPERATIONS = {
  invoiceRead: "einvoicing.invoice.read",
  invoiceIssue: "einvoicing.invoice.issue",
  documentXml: "einvoicing.document.xml",
  unitRead: "einvoicing.unit.read",
} as const;

export const EINVOICE_REFUSAL_CODES = [
  "einvoicing_unavailable",
  "einvoice_unit_absent",
  "einvoice_unit_not_ready",
  "einvoice_rejected",
  "einvoice_state_unsupported",
  "einvoice_invoice_incomplete",
  "einvoice_currency_unsupported",
  "einvoice_no_lines",
  "einvoice_too_many_lines",
  "einvoice_credit_reference_required",
  "einvoice_credit_reason_required",
  "einvoice_debit_reference_required",
  "einvoice_debit_reason_required",
  "einvoice_debit_note_unsupported",
  "einvoice_seller_incomplete",
  "einvoice_buyer_incomplete",
  "einvoice_amount_unreadable",
  "einvoice_tax_code_unreadable",
  "einvoice_vat_category_required",
  "einvoice_vat_category_unsupported",
  "einvoice_line_classification_required",
  "einvoice_totals_mismatch",
  "einvoice_invalid",
  "einvoice_issue_in_progress",
  "einvoice_document_not_found",
] as const;

/** Most lines one e-invoice states; an invoice with more is refused rather than truncated (ADR-0367). */
export const EINVOICE_LINE_CEILING = 500;

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(status: number, error: string, detail: string, extra: Rec = {}): HandlerOutput {
  return json(status, { error, detail, ...extra });
}

function route(operationId: string, method: RouteDefinition["method"], segments: ReadonlyArray<string | { param: string }>): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string" ? { kind: "literal", value: s } : { kind: "parameter", name: s.param, pattern: "[a-zA-Z0-9_-]{1,64}" },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/** A read the route made as the caller was refused; its answer is passed back as it was given. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

/** What a client is shown of one document: everything but the XML, which has its own route. */
export function documentSummary(doc: EinvoiceDocument): Rec {
  return {
    documentId: doc.documentId,
    unitId: doc.unitId,
    kind: doc.documentKind,
    type: doc.documentType,
    status: doc.status,
    sendable: statusAdmitsSending(doc.documentKind, doc.status),
    uuid: doc.documentUuid,
    icv: doc.icv,
    invoiceHash: doc.invoiceHash,
    previousInvoiceHash: doc.previousInvoiceHash,
    qr: doc.qr,
    qrModules: doc.qr !== null ? qrModuleRows(doc.qr) : null,
    messages: doc.messages,
    attempts: doc.attempts,
    lastAttemptAt: doc.lastAttemptAt,
    lastFailure: doc.lastFailure,
    reportDeadlineAt: doc.reportDeadlineAt,
    decidedAt: doc.decidedAt,
    createdAt: doc.createdAt,
    hasAuthorityXml: doc.authorityXml !== null,
  };
}

export interface EinvoiceRoutesWiring {
  readonly store: EinvoiceStorePort;
  readonly service: EinvoiceService;
  readonly settings: Pick<SettingsStore, "get">;
  readonly now?: () => Date;
}

export function buildEinvoiceRoutes(wiring: EinvoiceRoutesWiring, dispatcherOf: () => OperationDispatcher | null): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());

  interface Caller {
    readonly principal: ResolvedPrincipal;
    readonly tenantId: string;
    readonly dispatcher: OperationDispatcher;
    readonly requestId: string;
  }

  const callerOf = (principal: ResolvedPrincipal | null, requestId: string): Caller | HandlerOutput => {
    if (principal === null || principal.tenantId === null) return refuse(401, "tenant_required", "request principal has no tenant");
    const dispatcher = dispatcherOf();
    if (dispatcher === null) return refuse(503, "einvoicing_unavailable", "this gateway is not ready to answer");
    return { principal, tenantId: principal.tenantId, dispatcher, requestId };
  };

  const call = async (c: Caller, operationId: string, params: Record<string, string>, body: Rec | null, query?: Record<string, string>): Promise<HandlerOutput> => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      ...(query !== undefined ? { query } : {}),
      requestId: c.requestId,
      at: now(),
    });
    if (r.kind === "not_served") throw new Answered(refuse(503, "einvoicing_unavailable", `this deployment does not serve ${operationId}`));
    return r.output;
  };

  const read = async (c: Caller, entity: string, id: string): Promise<Rec> => {
    const out = await call(c, `${entity}.read`, { id }, null);
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    return out.body as Rec;
  };

  const records = async (c: Caller, invoice: Rec) => {
    const id = String(invoice["id"]);
    const out = await call(c, "invoiceLine.list", {}, null, { invoice_id: id, limit: String(EINVOICE_LINE_CEILING) });
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    const page = out.body as { readonly data?: readonly Rec[]; readonly page?: { readonly nextCursor?: unknown } };
    if (page.page?.nextCursor !== null && page.page?.nextCursor !== undefined) {
      throw new Answered(refuse(422, "einvoice_too_many_lines", `an e-invoice states at most ${EINVOICE_LINE_CEILING.toString()} lines`));
    }
    const lines = page.data ?? [];
    const account = await read(c, "account", String(invoice["account_id"]));
    const taxCodes = new Map<string, Rec>();
    for (const l of lines) {
      const t = l["tax_code_id"];
      if (typeof t === "string" && t.length > 0 && !taxCodes.has(t)) taxCodes.set(t, await read(c, "taxCode", t));
    }
    // The invoice a credit note credits or a debit note adjusts (ADR-0539): one field per kind, read
    // only for its kind, so a stray value in the other field names nothing.
    const ofId = invoice[invoice["document_type"] === "debit_note" ? "debit_note_of" : "credit_note_of"];
    const original = typeof ofId === "string" && ofId.length > 0 ? await read(c, "invoice", ofId) : null;
    let settings;
    try {
      settings = await wiring.settings.get(c.tenantId);
    } catch {
      throw new Answered(refuse(503, "einvoicing_unavailable", "this workspace's settings could not be read"));
    }
    return { invoice, lines, account, taxCodes, original, settings, at: now() };
  };

  const asRefusal = (err: unknown): HandlerOutput => {
    if (err instanceof Answered) return err.output;
    if (err instanceof EinvoiceRefused) return refuse(err.status, err.code, err.detail, err.facts ?? {});
    throw err;
  };

  const readInvoice = async (principal: ResolvedPrincipal | null, requestId: string, id: string | undefined): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (id === undefined) return refuse(400, "invalid_request", "an invoice id is required");
    try {
      await read(c, "invoice", id);
      const [unit, documents] = await Promise.all([wiring.store.activeUnit(c.tenantId), wiring.store.documentsForSource(c.tenantId, id)]);
      const live = documents.find((d) => d.status !== "rejected") ?? null;
      return json(200, {
        invoiceId: id,
        unit: unit === null ? null : { unitId: unit.unitId, jurisdiction: unit.jurisdiction, environment: unit.environment, status: unit.status },
        live: live === null ? null : documentSummary(live),
        documents: documents.map(documentSummary),
      });
    } catch (err) {
      return asRefusal(err);
    }
  };

  const issue = async (principal: ResolvedPrincipal | null, requestId: string, id: string | undefined): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (id === undefined) return refuse(400, "invalid_request", "an invoice id is required");
    try {
      const invoice = await read(c, "invoice", id);
      const state = scalarText(invoice["state"]);
      let doc = await wiring.store.liveDocument(c.tenantId, id);
      if (doc === null) {
        if (!["draft", "sent", "overdue", "paid"].includes(state)) {
          return refuse(409, "einvoice_state_unsupported", `an invoice in state ${state} is not e-invoiced`);
        }
        doc = await wiring.service.issue({
          tenantId: c.tenantId,
          sourceId: id,
          records: await records(c, invoice),
          createdBy: c.principal.principalId,
        });
      }
      // A standard invoice is cleared before anything else happens to it: clearance is what makes it
      // an invoice (ADR-0530). A pending one is retried here, so asking again is how a person retries.
      if (doc.status === "pending" && doc.documentKind === "zatca_standard") doc = await wiring.service.submit(doc);
      if (doc.status === "rejected") {
        return refuse(422, "einvoice_rejected", "the tax authority rejected the e-invoice; correct the invoice and issue it again", {
          messages: doc.messages,
          document: documentSummary(doc),
        });
      }
      let sent = state !== "draft";
      let sendRefusal: { readonly status: number; readonly code: string; readonly detail: string | null } | null = null;
      if (state === "draft" && statusAdmitsSending(doc.documentKind, doc.status)) {
        const out = await call(c, "invoice.send", { id }, {});
        const refusal = refusalOf(out);
        if (refusal === null) sent = true;
        else sendRefusal = { status: out.kind === "json" ? out.status : 500, ...refusal };
      }
      // A simplified or UAE document is reported or transmitted after it is issued; one attempt is
      // made now, and the job retries what this one could not reach.
      if (doc.status === "pending" && doc.documentKind !== "zatca_standard" && sent) doc = await wiring.service.submit(doc);
      // A simplified or UAE document is refused after the invoice was sent, so the answer says both:
      // the invoice stands in the books, and its e-invoice must be issued again on a new link.
      if (doc.status === "rejected") {
        return refuse(422, "einvoice_rejected", "the invoice was sent, and the tax authority or service provider rejected its e-invoice; fix the cause and issue it again, or credit the invoice and issue a corrected one", {
          messages: doc.messages,
          document: documentSummary(doc),
          sent,
        });
      }
      if (sendRefusal !== null) {
        return json(sendRefusal.status, {
          error: sendRefusal.code,
          detail: `the e-invoice is ${doc.status}, and sending the invoice was refused${sendRefusal.detail !== null ? `: ${sendRefusal.detail}` : ""}; fix that and ask again`,
          document: documentSummary(doc),
        });
      }
      return json(sent ? 200 : 202, { invoiceId: id, sent, document: documentSummary(doc) });
    } catch (err) {
      return asRefusal(err);
    }
  };

  const xml = async (principal: ResolvedPrincipal | null, requestId: string, documentId: string | undefined, which: string): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (documentId === undefined) return refuse(400, "invalid_request", "a document id is required");
    try {
      const doc = await wiring.store.documentById(c.tenantId, documentId);
      if (doc === null) return refuse(404, "einvoice_document_not_found", "no such e-invoice");
      await read(c, "invoice", doc.sourceId);
      const text = which === "authority" ? doc.authorityXml : doc.documentXml;
      if (text === null) return refuse(404, "einvoice_document_not_found", "the authority returned no document for this e-invoice");
      return {
        kind: "bytes",
        status: 200,
        headers: { "content-type": "application/xml; charset=utf-8", "content-disposition": `attachment; filename="${doc.sourceNumber.replace(/[^A-Za-z0-9._-]/g, "_")}.xml"` },
        bodyBytes: new TextEncoder().encode(text),
      };
    } catch (err) {
      return asRefusal(err);
    }
  };

  const unitRead = async (principal: ResolvedPrincipal | null, requestId: string): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    const unit = await wiring.store.activeUnit(c.tenantId);
    return json(200, {
      unit:
        unit === null
          ? null
          : {
              unitId: unit.unitId,
              jurisdiction: unit.jurisdiction,
              environment: unit.environment,
              status: unit.status,
              egsSerial: unit.egsSerial,
              lastIcv: unit.lastIcv,
              hasCertificate: unit.certificate !== null,
            },
    });
  };

  return [
    {
      route: route(EINVOICE_OPERATIONS.invoiceRead, "GET", ["v1", "einvoicing", "invoices", { param: "id" }]),
      handler: (input) => readInvoice(input.principal, input.request.id, input.params["id"]),
    },
    {
      route: route(EINVOICE_OPERATIONS.invoiceIssue, "POST", ["v1", "einvoicing", "invoices", { param: "id" }, "issue"]),
      handler: (input) => issue(input.principal, input.request.id, input.params["id"]),
    },
    {
      route: route(EINVOICE_OPERATIONS.documentXml, "GET", ["v1", "einvoicing", "documents", { param: "documentId" }, "xml"]),
      handler: (input) => {
        const q = input.request.query["which"];
        return xml(input.principal, input.request.id, input.params["documentId"], typeof q === "string" ? q : "submitted");
      },
    },
    {
      route: route(EINVOICE_OPERATIONS.unitRead, "GET", ["v1", "einvoicing", "unit"]),
      handler: (input) => unitRead(input.principal, input.request.id),
    },
  ];
}
