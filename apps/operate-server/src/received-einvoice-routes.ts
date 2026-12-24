import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { PgConnection } from "@crossengin/kernel-pg";
import {
  checkReceivedBuyer,
  readReceivedEinvoiceUpload,
  receivedBillFields,
  receivedDocumentRefusal,
  receivedFinerThanCurrencyRefusal,
  receivedEinvoiceKey,
  RECEIVED_EINVOICE_REFUSALS,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
  type ReceivedEinvoiceRefusal,
  type SettingsStore,
  type TenantSettings,
} from "@crossengin/operate-runtime";

import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";
import {
  newReceivedEinvoiceId,
  ReceivedEinvoiceDuplicate,
  type ReceivedEinvoiceStorePort,
} from "./received-einvoice-store.js";

/**
 * Recording a supplier's e-invoice as a draft bill (ADR-0577), and reading back what was recorded.
 *
 * The submission re-reads the **same file** the proposal was made from and checks it again — the
 * proposal is a page in a browser and nothing it says is trusted — then records the bill and each line
 * **as the caller**, through the gateway's own create handlers, so the person's grants, the write mask,
 * the guards and the audit rows are the ones a bill typed by hand meets. The bill, its lines and the
 * kept original are one transaction (ADR-0511's unit of work): a refusal of any line records nothing,
 * and the unique index on the supplier's document refuses the second of two racing submissions.
 *
 * What a person may choose is narrow and named: the vendor, a due date the document does not state, a
 * purchase order, and each line's item and tax code. Every figure, date, currency and description comes
 * from the document, because the original is kept beside the bill and a bill that disagreed with it
 * would be a record no one could reconcile.
 */

export const RECEIVED_EINVOICE_OPERATIONS = {
  submit: "einvoicing.received.submit",
  forBill: "einvoicing.received.forBill",
  original: "einvoicing.received.original",
} as const;

/** The parent field a BillLine names its bill by in the shipped ERP Core pack. */
const BILL_LINE_PARENT = "bill_id";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type Rec = Readonly<Record<string, unknown>>;

export interface ReceivedEinvoiceRoutesWiring {
  readonly store: ReceivedEinvoiceStorePort;
  readonly settings: Pick<SettingsStore, "get">;
  /** The transaction the current async context is inside — the bill's own, inside the unit of work. */
  readonly currentTx: () => PgConnection | undefined;
  readonly now?: () => Date;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(status: number, error: string, detail: string, extra: Rec = {}): HandlerOutput {
  return json(status, { error, detail, ...extra });
}

function fromRefusal(r: ReceivedEinvoiceRefusal): HandlerOutput {
  return json(r.status, { error: r.code, detail: r.detail, ...(r.extra ?? {}) });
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

/** A write in the unit was refused; everything before it is rolled back. */
class UnitRefused extends Error {
  constructor(
    readonly label: string,
    readonly output: HandlerOutput,
    readonly refusal: { readonly code: string; readonly detail: string | null },
    /** The document line (1-based) whose write was refused; absent for the bill itself. */
    readonly line?: number,
  ) {
    super("unit refused");
  }
}

interface LineChoice {
  readonly itemId: string | null;
  readonly taxCodeId: string | null;
}

interface SubmitChoices {
  readonly vendorId: string;
  readonly dueDate: string | null;
  readonly purchaseOrderId: string | null;
  readonly lines: readonly LineChoice[] | null;
}

function idOrNull(v: unknown, name: string): string | null | Error {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 200) return new Error(`${name} must be a record id`);
  return v;
}

/** The submission's own choices, strictly: an unknown key or a figure is refused rather than ignored. */
export function parseSubmitChoices(body: Rec): SubmitChoices | string {
  const allowed = new Set(["document", "vendorId", "dueDate", "purchaseOrderId", "lines"]);
  const extra = Object.keys(body).filter((k) => !allowed.has(k));
  if (extra.length > 0) {
    return `unknown key(s): ${extra.sort().join(", ")} — the figures, dates and descriptions come from the document and cannot be changed`;
  }
  const vendorId = body["vendorId"];
  if (typeof vendorId !== "string" || vendorId.length === 0 || vendorId.length > 200)
    return "vendorId must name the vendor the bill is from";
  const due = body["dueDate"];
  if (due !== undefined && due !== null && (typeof due !== "string" || !DATE_RE.test(due)))
    return "dueDate must be a date YYYY-MM-DD";
  const po = idOrNull(body["purchaseOrderId"], "purchaseOrderId");
  if (po instanceof Error) return po.message;
  let lines: LineChoice[] | null = null;
  if (body["lines"] !== undefined && body["lines"] !== null) {
    if (!Array.isArray(body["lines"])) return "lines must be an array, one entry per document line";
    lines = [];
    for (const [i, raw] of (body["lines"] as unknown[]).entries()) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        return `lines[${i.toString()}] must be an object {itemId, taxCodeId}`;
      const r = raw as Rec;
      const unknown = Object.keys(r).filter((k) => k !== "itemId" && k !== "taxCodeId");
      if (unknown.length > 0)
        return `lines[${i.toString()}] may name only itemId and taxCodeId, not ${unknown.sort().join(", ")}`;
      const itemId = idOrNull(r["itemId"], `lines[${i.toString()}].itemId`);
      if (itemId instanceof Error) return itemId.message;
      const taxCodeId = idOrNull(r["taxCodeId"], `lines[${i.toString()}].taxCodeId`);
      if (taxCodeId instanceof Error) return taxCodeId.message;
      lines.push({ itemId, taxCodeId });
    }
  }
  return { vendorId, dueDate: typeof due === "string" ? due : null, purchaseOrderId: po, lines };
}

/** What the API description declares for the submission. */
export const RECEIVED_EINVOICE_SUBMIT_REFUSALS: readonly OpenApiRouteRefusal[] = [
  RECEIVED_EINVOICE_REFUSALS.requestInvalid,
  RECEIVED_EINVOICE_REFUSALS.unreadable,
  RECEIVED_EINVOICE_REFUSALS.tooLarge,
  RECEIVED_EINVOICE_REFUSALS.formatUnknown,
  RECEIVED_EINVOICE_REFUSALS.incomplete,
  RECEIVED_EINVOICE_REFUSALS.tooManyLines,
  RECEIVED_EINVOICE_REFUSALS.buyerUnknown,
  RECEIVED_EINVOICE_REFUSALS.buyerMismatch,
  RECEIVED_EINVOICE_REFUSALS.integrityFailed,
  RECEIVED_EINVOICE_REFUSALS.creditNoteUnsupported,
  RECEIVED_EINVOICE_REFUSALS.finerThanCurrency,
  RECEIVED_EINVOICE_REFUSALS.duplicate,
  RECEIVED_EINVOICE_REFUSALS.unavailable,
];

export function buildReceivedEinvoiceRoutes(
  wiring: ReceivedEinvoiceRoutesWiring,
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
      return refuse(503, "received_einvoice_unavailable", "this gateway is not ready to answer");
    return { principal, tenantId: principal.tenantId, dispatcher, requestId };
  };

  const call = async (
    c: Caller,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
  ): Promise<HandlerOutput | null> => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      requestId: c.requestId,
      at: now(),
    });
    return r.kind === "not_served" ? null : r.output;
  };

  /** The bill, read as the caller: what proves they may see what was recorded for it. */
  const readBill = async (c: Caller, billId: string): Promise<HandlerOutput | null> => {
    const out = await call(c, "bill.read", { id: billId }, null);
    if (out === null)
      return refuse(
        503,
        "received_einvoice_unavailable",
        "this deployment does not serve bill.read",
      );
    return out.kind === "json" && out.status < 400 ? null : out;
  };

  const submit = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    body: Rec | null,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (body === null)
      return refuse(
        400,
        "received_einvoice_request_invalid",
        "a JSON body {document, vendorId, …} is required",
      );
    const choices = parseSubmitChoices(body);
    if (typeof choices === "string")
      return refuse(400, "received_einvoice_request_invalid", choices);
    const read = readReceivedEinvoiceUpload(body["document"]);
    if (!("document" in read)) return fromRefusal(read);
    const doc = read.document;
    if (choices.lines !== null && choices.lines.length !== doc.lines.length) {
      return refuse(
        400,
        "received_einvoice_request_invalid",
        `lines names ${choices.lines.length.toString()} line(s) and the document states ${doc.lines.length.toString()}`,
      );
    }
    if (choices.dueDate !== null && doc.dueDate !== null && choices.dueDate !== doc.dueDate) {
      return refuse(
        400,
        "received_einvoice_request_invalid",
        `the document states its due date (${doc.dueDate}), which is what the bill records`,
      );
    }
    const contentRefusal = receivedDocumentRefusal(doc);
    if (contentRefusal !== null) return fromRefusal(contentRefusal);
    let settings: TenantSettings;
    try {
      settings = await wiring.settings.get(c.tenantId);
    } catch {
      return refuse(
        503,
        "received_einvoice_unavailable",
        "this workspace's settings could not be read",
      );
    }
    const buyerRefusal = checkReceivedBuyer(doc, settings);
    if (buyerRefusal !== null) return fromRefusal(buyerRefusal);
    // A figure finer than the currency is refused by name here, naming every one, before anything is
    // read or written (ADR-0586) — rather than by the bill's own create inside the unit, which names
    // only the first and only after the duplicate read and the vendor's choice.
    const finerRefusal = receivedFinerThanCurrencyRefusal(doc);
    if (finerRefusal !== null) return fromRefusal(finerRefusal);
    const key = receivedEinvoiceKey(doc);
    const duplicate = (billId: string, receivedId: string): HandlerOutput =>
      refuse(
        409,
        "received_einvoice_duplicate",
        `this supplier's ${doc.documentType.replace("_", " ")} ${doc.number} was already recorded as a bill`,
        {
          billId,
          receivedId,
        },
      );
    let prior;
    try {
      prior = await wiring.store.find(c.tenantId, key);
    } catch {
      return refuse(
        503,
        "received_einvoice_unavailable",
        "the received e-invoices already recorded could not be read",
      );
    }
    if (prior !== null) return duplicate(prior.billId, prior.receivedId);
    const atomically = c.dispatcher.atomically;
    if (atomically === null) {
      return refuse(
        503,
        "received_einvoice_unavailable",
        "this deployment's store cannot record a bill and its original in one transaction",
      );
    }

    const fixed = receivedBillFields(doc);
    const billBody: Record<string, unknown> = { ...fixed.bill, vendor_id: choices.vendorId };
    if (doc.dueDate === null && choices.dueDate !== null) billBody["due_date"] = choices.dueDate;
    if (choices.purchaseOrderId !== null) billBody["purchase_order_id"] = choices.purchaseOrderId;
    const receivedId = newReceivedEinvoiceId();
    let billId = "";
    try {
      await atomically(c.tenantId, async () => {
        const created = await call(c, "bill.create", {}, billBody);
        if (created === null)
          throw new UnitRefused(
            "the bill",
            refuse(
              503,
              "received_einvoice_unavailable",
              "this deployment does not serve bill.create",
            ),
            { code: "received_einvoice_unavailable", detail: null },
          );
        const createdId = writtenRecordId(created);
        if (createdId === null)
          throw new UnitRefused(
            "the bill",
            created,
            refusalOf(created) ?? { code: "write_failed", detail: null },
          );
        billId = createdId;
        for (const [i, lineFields] of fixed.lines.entries()) {
          const choice = choices.lines?.[i];
          const lineBody: Record<string, unknown> = {
            ...lineFields,
            [BILL_LINE_PARENT]: createdId,
          };
          if (choice?.itemId != null) lineBody["item_id"] = choice.itemId;
          if (choice?.taxCodeId != null) lineBody["tax_code_id"] = choice.taxCodeId;
          const line = await call(c, "billLine.create", {}, lineBody);
          const label = `line ${(i + 1).toString()}`;
          if (line === null)
            throw new UnitRefused(
              label,
              refuse(
                503,
                "received_einvoice_unavailable",
                "this deployment does not serve billLine.create",
              ),
              { code: "received_einvoice_unavailable", detail: null },
              i + 1,
            );
          if (writtenRecordId(line) === null)
            throw new UnitRefused(
              label,
              line,
              refusalOf(line) ?? { code: "write_failed", detail: null },
              i + 1,
            );
        }
        await wiring.store.insertWithin(wiring.currentTx(), {
          tenantId: c.tenantId,
          receivedId,
          documentFormat: doc.format,
          documentType: doc.documentType,
          supplierTaxId: key.supplierTaxId,
          supplierName: doc.supplier.name,
          documentNumber: doc.number,
          documentUuid: doc.uuid,
          issueDate: doc.issueDate,
          currency: doc.currency,
          contentSha256: doc.contentSha256,
          content: read.text,
          contentMediaType: doc.mediaType,
          checks: doc.checks,
          billId: createdId,
          receivedBy: c.principal.principalId,
        });
      });
    } catch (err) {
      if (err instanceof ReceivedEinvoiceDuplicate) {
        const again = await wiring.store.find(c.tenantId, key).catch(() => null);
        return duplicate(again?.billId ?? "", again?.receivedId ?? "");
      }
      if (!(err instanceof UnitRefused)) throw err;
      return json(err.output.kind === "json" ? err.output.status : 500, {
        error: err.refusal.code,
        detail: `${err.label} was refused${err.refusal.detail !== null ? `: ${err.refusal.detail}` : ""} — nothing from this e-invoice was recorded`,
        ...(err.line !== undefined ? { line: err.line } : {}),
      });
    }
    return json(201, { billId, receivedId, lines: fixed.lines.length, checks: doc.checks });
  };

  const forBill = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    billId: string | undefined,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (billId === undefined)
      return refuse(400, "received_einvoice_request_invalid", "a bill id is required");
    const refused = await readBill(c, billId);
    if (refused !== null) return refused;
    const record = await wiring.store.forBill(c.tenantId, billId);
    if (record === null)
      return refuse(
        404,
        "received_einvoice_not_found",
        "this bill was not recorded from an e-invoice",
      );
    return json(200, { received: record });
  };

  const original = async (
    principal: ResolvedPrincipal | null,
    requestId: string,
    receivedId: string | undefined,
  ): Promise<HandlerOutput> => {
    const c = callerOf(principal, requestId);
    if (!("dispatcher" in c)) return c;
    if (receivedId === undefined)
      return refuse(
        400,
        "received_einvoice_request_invalid",
        "a received e-invoice id is required",
      );
    const row = await wiring.store.byId(c.tenantId, receivedId);
    if (row === null)
      return refuse(
        404,
        "received_einvoice_not_found",
        "no received e-invoice is recorded under that id",
      );
    // The original is served to whoever may read the bill it became, and to nobody else.
    const refused = await readBill(c, row.billId);
    if (refused !== null) return refused;
    const isJson = row.contentMediaType === "application/json";
    return {
      kind: "bytes",
      status: 200,
      headers: {
        "content-type": `${row.contentMediaType}; charset=utf-8`,
        "content-disposition": `attachment; filename="${row.documentNumber.replace(/[^A-Za-z0-9._-]/g, "_")}.${isJson ? "json" : "xml"}"`,
        // The original is the supplier's text, served as a download and never rendered in this origin.
        "x-content-type-options": "nosniff",
      },
      bodyBytes: new TextEncoder().encode(row.content),
    };
  };

  return [
    {
      route: route(RECEIVED_EINVOICE_OPERATIONS.submit, "POST", [
        "v1",
        "einvoicing",
        "received",
        "bills",
      ]),
      handler: (input) => submit(input.principal, input.request.id, input.parsedBody ?? null),
      refusals: RECEIVED_EINVOICE_SUBMIT_REFUSALS,
    },
    {
      route: route(RECEIVED_EINVOICE_OPERATIONS.forBill, "GET", [
        "v1",
        "einvoicing",
        "received",
        "bills",
        { param: "billId" },
      ]),
      handler: (input) => forBill(input.principal, input.request.id, input.params["billId"]),
      refusals: [RECEIVED_EINVOICE_REFUSALS.requestInvalid, RECEIVED_EINVOICE_REFUSALS.notFound],
    },
    {
      route: route(RECEIVED_EINVOICE_OPERATIONS.original, "GET", [
        "v1",
        "einvoicing",
        "received",
        { param: "receivedId" },
        "original",
      ]),
      handler: (input) => original(input.principal, input.request.id, input.params["receivedId"]),
      refusals: [RECEIVED_EINVOICE_REFUSALS.requestInvalid, RECEIVED_EINVOICE_REFUSALS.notFound],
    },
  ];
}
