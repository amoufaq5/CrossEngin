import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute, SettingsStore } from "@crossengin/operate-runtime";

import { EinvoiceRefused } from "./einvoice-mapping.js";
import { scalarText, statusAdmitsSending, type EinvoiceDocument } from "./einvoice-model.js";
import { qrModuleRows, type EinvoiceService } from "./einvoice-service.js";
import type { EinvoiceStorePort } from "./einvoice-store.js";
import { refusalOf, type OperationDispatcher } from "./operation-dispatch.js";
import {
  buildReceivedEinvoiceRoutes,
  type ReceivedEinvoiceRoutesWiring,
} from "./received-einvoice-routes.js";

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
  /** Egypt (ADR-0545): cancel the e-document at ETA, then void the invoice. */
  invoiceCancel: "einvoicing.invoice.cancel",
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
  "einvoice_preceding_invoice_not_issued",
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
  // Egypt (ADR-0545).
  "einvoice_eta_tax_type_required",
  "einvoice_eta_tax_type_unsupported",
  "einvoice_line_item_code_required",
  "einvoice_issue_date_in_future",
  "einvoice_reference_not_valid",
  "einvoice_signature_invalid",
  "einvoice_signer_unreachable",
  "einvoice_cancel_refused",
  "einvoice_authority_unreachable",
  "einvoice_cancel_reason_required",
] as const;

/**
 * Which field of an `Invoice` names the invoice its e-invoice references, by `document_type`: the
 * credited invoice, the adjusted one, or — for an ordinary invoice — the one it follows (ADR-0556).
 */
export const ORIGINAL_FIELD_BY_TYPE: Readonly<Record<string, string>> = {
  credit_note: "credit_note_of",
  debit_note: "debit_note_of",
  invoice: "preceding_invoice_id",
};

/** Most lines one e-invoice states; an invoice with more is refused rather than truncated (ADR-0367). */
export const EINVOICE_LINE_CEILING = 500;

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(status: number, error: string, detail: string, extra: Rec = {}): HandlerOutput {
  return json(status, { error, detail, ...extra });
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: "[a-zA-Z0-9_-]{1,64}" },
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
    // Egypt (ADR-0545): what ETA assigned the document when it accepted it.
    authorityUuid: doc.authorityUuid,
    authorityLongId: doc.authorityLongId,
    submissionId: doc.submissionId,
  };
}

export interface EinvoiceRoutesWiring {
  readonly store: EinvoiceStorePort;
  readonly service: EinvoiceService;
  readonly settings: Pick<SettingsStore, "get">;
  readonly now?: () => Date;
  /** Supplier e-invoices received and recorded as bills (ADR-0577); absent mounts none of its routes. */
  readonly received?: ReceivedEinvoiceRoutesWiring;
}

export function buildEinvoiceRoutes(
  wiring: EinvoiceRoutesWiring,
  dispatcherOf: () => OperationDispatcher | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());

  interface Caller {
    readonly principal: ResolvedPrincipal;
    readonly tenantId: string;
    readonly dispatcher: OperationDispatcher;
    readonly requestId: string;
  }

  const callerOf = (
    principal: ResolvedPrincipal | null,
    requestId: string,
  ): Caller | HandlerOutput => {
    if (principal === null || principal.tenantId === null)
      return refuse(401, "tenant_required", "request principal has no tenant");
    const dispatcher = dispatcherOf();
    if (dispatcher === null)
      return refuse(503, "einvoicing_unavailable", "this gateway is not ready to answer");
    return { principal, tenantId: principal.tenantId, dispatcher, requestId };
  };

  const call = async (
    c: Caller,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
    query?: Record<string, string>,
  ): Promise<HandlerOutput> => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      ...(query !== undefined ? { query } : {}),
      requestId: c.requestId,
      at: now(),
    });
    if (r.kind === "not_served")
      throw new Answered(
        refuse(503, "einvoicing_unavailable", `this deployment does not serve ${operationId}`),
      );
    return r.output;
  };

  const read = async (c: Caller, entity: string, id: string): Promise<Rec> => {
    const out = await call(c, `${entity}.read`, { id }, null);
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    return out.body as Rec;
  };

  const records = async (c: Caller, invoice: Rec) => {
    const id = String(invoice["id"]);
    const out = await call(c, "invoiceLine.list", {}, null, {
      invoice_id: id,
      limit: String(EINVOICE_LINE_CEILING),
    });
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    const page = out.body as {
      readonly data?: readonly Rec[];
      readonly page?: { readonly nextCursor?: unknown };
    };
    if (page.page?.nextCursor !== null && page.page?.nextCursor !== undefined) {
      throw new Answered(
        refuse(
          422,
          "einvoice_too_many_lines",
          `an e-invoice states at most ${EINVOICE_LINE_CEILING.toString()} lines`,
        ),
      );
    }
    const lines = page.data ?? [];
    const account = await read(c, "account", String(invoice["account_id"]));
    const taxCodes = new Map<string, Rec>();
    for (const l of lines) {
      const t = l["tax_code_id"];
      if (typeof t === "string" && t.length > 0 && !taxCodes.has(t))
        taxCodes.set(t, await read(c, "taxCode", t));
    }
    // The invoice this document references: the one a credit note credits, a debit note adjusts
    // (ZATCA ADR-0539, ETA ADR-0545), or an ordinary invoice follows (ADR-0556). One field per kind,
    // read only for its kind, so a stray value in another kind's field names nothing.
    const ofId =
      invoice[
        ORIGINAL_FIELD_BY_TYPE[scalarText(invoice["document_type"])] ?? "preceding_invoice_id"
      ];
    const original =
      typeof ofId === "string" && ofId.length > 0 ? await read(c, "invoice", ofId) : null;
    let settings;
    try {
      settings = await wiring.settings.get(c.tenantId);
    } catch {
      throw new Answered(
        refuse(503, "einvoicing_unavailable", "this workspace's settings could not be read"),
      );
    }
    return { invoice, lines, account, taxCodes, original, settings, at: now() };
  };

  const asRefusal = (err: unknown): HandlerOutput => {
    if (err instanceof Answered) return err.output;
    if (err instanceof EinvoiceRefused)
      return refuse(err.status, err.code, err.detail, err.facts ?? {});
    throw err;
  };

  const readInvoice = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    id: string | undefined,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (id === undefined) return refuse(400, "invalid_request", "an invoice id is required");
    try {
      await read(c, "invoice", id);
      const [unit, documents] = await Promise.all([
        wiring.store.activeUnit(c.tenantId),
        wiring.store.documentsForSource(c.tenantId, id),
      ]);
      const live = documents.find((d) => d.status !== "rejected") ?? null;
      return json(200, {
        invoiceId: id,
        unit:
          unit === null
            ? null
            : {
                unitId: unit.unitId,
                jurisdiction: unit.jurisdiction,
                environment: unit.environment,
                status: unit.status,
              },
        live: live === null ? null : documentSummary(live),
        documents: documents.map(documentSummary),
      });
    } catch (err) {
      return asRefusal(err);
    }
  };

  const issue = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    id: string | undefined,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (id === undefined) return refuse(400, "invalid_request", "an invoice id is required");
    try {
      const invoice = await read(c, "invoice", id);
      const state = scalarText(invoice["state"]);
      let doc = await wiring.store.liveDocument(c.tenantId, id);
      if (doc === null) {
        if (!["draft", "sent", "overdue", "paid"].includes(state)) {
          return refuse(
            409,
            "einvoice_state_unsupported",
            `an invoice in state ${state} is not e-invoiced`,
          );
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
      if (doc.status === "pending" && doc.documentKind === "zatca_standard")
        doc = await wiring.service.submit(doc);
      // An Egyptian document is submitted and given a few seconds of ETA's validation before the
      // invoice may be sent (ADR-0545); one still being validated answers 202, and asking again (or
      // the job) finishes it.
      if (doc.documentKind === "eta" && (doc.status === "pending" || doc.status === "submitted")) {
        doc = await wiring.service.submit(doc, { awaitValidation: true });
      }
      if (doc.status === "rejected") {
        return refuse(
          422,
          "einvoice_rejected",
          "the tax authority rejected the e-invoice; correct the invoice and issue it again",
          {
            messages: doc.messages,
            document: documentSummary(doc),
          },
        );
      }
      let sent = state !== "draft";
      let sendRefusal: {
        readonly status: number;
        readonly code: string;
        readonly detail: string | null;
      } | null = null;
      if (state === "draft" && statusAdmitsSending(doc.documentKind, doc.status)) {
        const out = await call(c, "invoice.send", { id }, {});
        const refusal = refusalOf(out);
        if (refusal === null) sent = true;
        else sendRefusal = { status: out.kind === "json" ? out.status : 500, ...refusal };
      }
      // A simplified or UAE document is reported or transmitted after it is issued; one attempt is
      // made now, and the job retries what this one could not reach.
      if (
        doc.status === "pending" &&
        doc.documentKind !== "zatca_standard" &&
        doc.documentKind !== "eta" &&
        sent
      )
        doc = await wiring.service.submit(doc);
      // A simplified or UAE document is refused after the invoice was sent, so the answer says both:
      // the invoice stands in the books, and its e-invoice must be issued again on a new link.
      if (doc.status === "rejected") {
        return refuse(
          422,
          "einvoice_rejected",
          "the invoice was sent, and the tax authority or service provider rejected its e-invoice; fix the cause and issue it again, or credit the invoice and issue a corrected one",
          {
            messages: doc.messages,
            document: documentSummary(doc),
            sent,
          },
        );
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

  const xml = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    documentId: string | undefined,
    which: string,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (documentId === undefined)
      return refuse(400, "invalid_request", "a document id is required");
    try {
      const doc = await wiring.store.documentById(c.tenantId, documentId);
      if (doc === null) return refuse(404, "einvoice_document_not_found", "no such e-invoice");
      await read(c, "invoice", doc.sourceId);
      const text = which === "authority" ? doc.authorityXml : doc.documentXml;
      if (text === null)
        return refuse(
          404,
          "einvoice_document_not_found",
          "the authority returned no document for this e-invoice",
        );
      // An Egyptian document is ETA's JSON, not XML (ADR-0545).
      const json = doc.documentKind === "eta";
      return {
        kind: "bytes",
        status: 200,
        headers: {
          "content-type": json
            ? "application/json; charset=utf-8"
            : "application/xml; charset=utf-8",
          "content-disposition": `attachment; filename="${doc.sourceNumber.replace(/[^A-Za-z0-9._-]/g, "_")}.${json ? "json" : "xml"}"`,
        },
        bodyBytes: new TextEncoder().encode(text),
      };
    } catch (err) {
      return asRefusal(err);
    }
  };

  /**
   * Cancels an Egyptian e-document at ETA and voids its invoice (ADR-0545), as the caller. The void is
   * asked **first**: the e-invoice guard refuses it while the document is live (`einvoice_void_refused`),
   * and only that refusal — rather than a role or a state refusal — proves the caller may void this
   * invoice and that it can be voided, so nothing is cancelled at ETA for an invoice that cannot follow.
   * The void is then asked again once ETA has cancelled the document.
   */
  const cancel = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    id: string | undefined,
    body: Rec | null,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (id === undefined) return refuse(400, "invalid_request", "an invoice id is required");
    const reason = scalarText(body?.["reason"]).trim();
    if (reason.length === 0 || reason.length > 500) {
      return refuse(
        422,
        "einvoice_cancel_reason_required",
        "state why the document is cancelled (ETA asks for a reason, such as 'Wrong buyer details' or 'Wrong invoice details'), at most 500 characters",
      );
    }
    try {
      const invoice = await read(c, "invoice", id);
      const doc = await wiring.store.liveDocument(c.tenantId, id);
      if (doc !== null && doc.documentKind !== "eta") {
        return refuse(
          409,
          "einvoice_state_unsupported",
          "only an Egyptian e-document is cancelled; a Saudi or UAE invoice is corrected with a credit note",
        );
      }
      if (doc === null) {
        // A repeat (ADR-0550). The document this invoice was issued as is already cancelled, so the
        // cancellation has happened and is answered again rather than refused; the void is asked once
        // more if the first answer did not void the invoice (`voided: false`), which a plain void would
        // now also do, since nothing live blocks it.
        const cancelled = (await wiring.store.documentsForSource(c.tenantId, id)).find(
          (d) => d.documentKind === "eta" && d.status === "cancelled",
        );
        if (cancelled === undefined) {
          return refuse(
            409,
            "einvoice_state_unsupported",
            "this invoice has no live Egyptian e-document to cancel; issue it first, or void it directly if it was never e-invoiced",
          );
        }
        if (invoice["state"] === "void") {
          return json(200, {
            invoiceId: id,
            voided: true,
            alreadyCancelled: true,
            document: documentSummary(cancelled),
          });
        }
        const voided = await call(c, "invoice.void", { id }, {});
        const voidRefusal = refusalOf(voided);
        return json(200, {
          invoiceId: id,
          voided: voidRefusal === null,
          alreadyCancelled: true,
          ...(voidRefusal !== null ? { voidRefusal } : {}),
          document: documentSummary(cancelled),
        });
      }
      const probe = await call(c, "invoice.void", { id }, {});
      const probeRefusal = refusalOf(probe);
      if (probeRefusal === null || probeRefusal.code !== "einvoice_void_refused") {
        if (probeRefusal === null)
          throw new Error(
            `invoice ${id} was voided while its e-document ${doc.documentId} was live`,
          );
        return probe;
      }
      const unit = await wiring.store.getUnit(c.tenantId, doc.unitId);
      if (unit === null)
        return refuse(
          409,
          "einvoice_unit_absent",
          "the unit this document was issued on no longer exists",
        );
      const cancelled = await wiring.service.eta.cancel(unit, doc, reason);
      const voided = await call(c, "invoice.void", { id }, {});
      const voidRefusal = refusalOf(voided);
      return json(200, {
        invoiceId: id,
        voided: voidRefusal === null,
        ...(voidRefusal !== null ? { voidRefusal } : {}),
        document: documentSummary(cancelled),
      });
    } catch (err) {
      return asRefusal(err);
    }
  };

  const unitRead = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
  ): Promise<HandlerOutput> => {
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
      route: route(EINVOICE_OPERATIONS.invoiceRead, "GET", [
        "v1",
        "einvoicing",
        "invoices",
        { param: "id" },
      ]),
      handler: (input) => readInvoice(input.principal, input.request.id, input.params["id"]),
    },
    {
      route: route(EINVOICE_OPERATIONS.invoiceIssue, "POST", [
        "v1",
        "einvoicing",
        "invoices",
        { param: "id" },
        "issue",
      ]),
      handler: (input) => issue(input.principal, input.request.id, input.params["id"]),
    },
    {
      route: route(EINVOICE_OPERATIONS.documentXml, "GET", [
        "v1",
        "einvoicing",
        "documents",
        { param: "documentId" },
        "xml",
      ]),
      handler: (input) => {
        const q = input.request.query["which"];
        return xml(
          input.principal,
          input.request.id,
          input.params["documentId"],
          typeof q === "string" ? q : "submitted",
        );
      },
    },
    {
      route: route(EINVOICE_OPERATIONS.invoiceCancel, "POST", [
        "v1",
        "einvoicing",
        "invoices",
        { param: "id" },
        "cancel",
      ]),
      handler: (input) =>
        cancel(
          input.principal,
          input.request.id,
          input.params["id"],
          (input.parsedBody ?? null) as Rec | null,
        ),
    },
    {
      route: route(EINVOICE_OPERATIONS.unitRead, "GET", ["v1", "einvoicing", "unit"]),
      handler: (input) => unitRead(input.principal, input.request.id),
    },
    ...(wiring.received !== undefined
      ? buildReceivedEinvoiceRoutes(wiring.received, dispatcherOf)
      : []),
  ];
}
