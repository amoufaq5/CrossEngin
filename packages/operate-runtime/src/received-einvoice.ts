import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { rbacCheck, type Principal } from "@crossengin/auth";
import {
  eq as decEq,
  parseDec,
  readReceivedEinvoice,
  receivedEinvoiceBlockingFailures,
  RECEIVED_EINVOICE_MAX_BYTES,
  type ReceivedEinvoice,
  type ReceivedEinvoiceCheck,
  type ReceivedEinvoiceDocumentType,
  type ReceivedEinvoiceFormat,
  type ReceivedEinvoiceParseRefusal,
  type ReceivedLine,
} from "@crossengin/einvoicing";
import type { Manifest } from "@crossengin/kernel/manifest";

import {
  billEntityShape,
  billStillRequired,
  matchBillVendor,
  proposeBillField,
  BILL_EXTRACTION_BILL_ENTITY,
  BILL_EXTRACTION_LINE_ENTITY,
  BILL_EXTRACTION_VENDOR_ENTITY,
  type BillExtractionAnswer,
  type BillProposalContext,
  type BillProposer,
  type BillValueIssue,
  type BillWithheldValue,
} from "./bill-extraction.js";
import { currencyMinorUnits } from "./currency-minor-units.js";
import { authPrincipal } from "./handlers.js";
import { drainList } from "./list-drain.js";
import type { OpenApiRouteRefusal } from "./openapi.js";
import type { SettingsStore, TenantSettings } from "./settings.js";
import type { EntityRecord } from "./store.js";

/*
 * A supplier's e-invoice read into a proposed draft Bill (ADR-0577). The upload is read and checked
 * by `@crossengin/einvoicing` (format, content, the stamp and the totals); everything after that runs
 * as the signed-in person, exactly as reading a scanned bill does (ADR-0498): which values become
 * which Bill field, whether the person may write each one, which vendor the document names, and which
 * item and tax code each line names, where one and only one does.
 *
 * Nothing is written. The person submits the proposal through `POST /v1/einvoicing/received/bills`,
 * which re-reads the same file, records the bill through the gateway's own create handlers as that
 * person, and keeps the original beside it.
 *
 * What is **fixed** and what is **chosen** is the one rule that shapes both routes: every figure, date,
 * currency and description comes from the document — a received e-invoice is a signed tax document,
 * and a bill that disagreed with the original kept beside it would be a record no auditor could
 * reconcile — while the vendor, a due date the document does not state, and each line's item and tax
 * code are the person's to choose. The proposal says which is which.
 */

export const RECEIVED_EINVOICE_READ_OPERATION_ID = "einvoicing.received.read";
export const RECEIVED_EINVOICE_READ_PATH_SEGMENTS = [
  "v1",
  "einvoicing",
  "received",
  "read",
] as const;
export const RECEIVED_EINVOICE_PROPOSAL_FORMAT = "crossengin.received-einvoice.v1";

/** The upload body's own refusal (the request is not one document); 400. */
export const RECEIVED_EINVOICE_REQUEST_INVALID = "received_einvoice_request_invalid";

/** The status each reading refusal answers with. Content the person sent that cannot be read is 422. */
export const RECEIVED_EINVOICE_PARSE_REFUSAL_STATUS: Readonly<
  Record<ReceivedEinvoiceParseRefusal, 422>
> = {
  received_einvoice_too_large: 422,
  received_einvoice_unreadable: 422,
  received_einvoice_format_unknown: 422,
  received_einvoice_incomplete: 422,
  received_einvoice_too_many_lines: 422,
};

/** Refusals a received document can meet after it was read, shared by the read and the submit routes. */
export const RECEIVED_EINVOICE_REFUSAL_CODES = {
  buyerUnknown: "received_einvoice_buyer_unknown",
  buyerMismatch: "received_einvoice_buyer_mismatch",
  integrityFailed: "received_einvoice_integrity_failed",
  creditNoteUnsupported: "received_einvoice_credit_note_unsupported",
  finerThanCurrency: "received_einvoice_finer_than_currency",
  duplicate: "received_einvoice_duplicate",
  notFound: "received_einvoice_not_found",
  unavailable: "received_einvoice_unavailable",
} as const;

/** Every refusal the received-e-invoice routes answer, one declaration per code (ADR-0559: one component per code). */
export const RECEIVED_EINVOICE_REFUSALS = {
  requestInvalid: {
    status: "400",
    code: RECEIVED_EINVOICE_REQUEST_INVALID,
    sentence:
      "The body is not what the route reads (one document, and for a submission the choices it may carry); `detail` says why.",
  },
  unreadable: {
    status: "422",
    code: "received_einvoice_unreadable",
    sentence:
      "The document is not XML or JSON this platform reads strictly (a DTD, an entity, CDATA or a syntax error); nothing was proposed.",
  },
  tooLarge: {
    status: "422",
    code: "received_einvoice_too_large",
    sentence: "The document is larger than the 2 MiB that is read.",
  },
  formatUnknown: {
    status: "422",
    code: "received_einvoice_format_unknown",
    sentence: "The document is not a ZATCA UBL, PINT AE UBL or ETA v1.0 e-invoice.",
  },
  incomplete: {
    status: "422",
    code: "received_einvoice_incomplete",
    sentence: "The document does not state a fact a bill needs; `missing` names each.",
    properties: { missing: { type: "array", items: { type: "string" } } },
  },
  tooManyLines: {
    status: "422",
    code: "received_einvoice_too_many_lines",
    sentence: "The document states more than 500 lines.",
  },
  buyerUnknown: {
    status: "409",
    code: "received_einvoice_buyer_unknown",
    sentence:
      "This workspace's own VAT number (or Egyptian registration number) is not set in its e-invoicing settings, so the buyer cannot be checked.",
  },
  buyerMismatch: {
    status: "422",
    code: "received_einvoice_buyer_mismatch",
    sentence:
      "The document's buyer is not this workspace: its buyer tax number differs from the one in the e-invoicing settings, or it names none.",
  },
  integrityFailed: {
    status: "422",
    code: "received_einvoice_integrity_failed",
    sentence:
      "A check that proves the document is the one its supplier issued failed (its hash, signature, QR code, signer or totals); `checks` says which.",
    properties: { checks: { type: "array", items: { type: "object" } } },
  },
  creditNoteUnsupported: {
    status: "422",
    code: "received_einvoice_credit_note_unsupported",
    sentence:
      "The document is a supplier credit note, and a Bill cannot hold one; it is recorded by hand.",
    properties: { references: { type: "array", items: { type: "string" } } },
  },
  finerThanCurrency: {
    status: "422",
    code: "received_einvoice_finer_than_currency",
    sentence:
      "The document states an amount finer than its currency's minor unit (an ETA document carries five places, EGP is paid in two), which a bill holds only at the minor unit; nothing was recorded, and `figures` names each amount.",
    properties: {
      currency: { type: "string" },
      minorUnit: { type: "integer" },
      figures: {
        type: "array",
        items: {
          type: "object",
          properties: { field: { type: "string" }, value: { type: "string" } },
        },
      },
    },
  },
  duplicate: {
    status: "409",
    code: "received_einvoice_duplicate",
    sentence:
      "This supplier's document of this number was already recorded as a bill; `billId` names it.",
    properties: { billId: { type: "string" }, receivedId: { type: "string" } },
  },
  notFound: {
    status: "404",
    code: "received_einvoice_not_found",
    sentence: "No received e-invoice is recorded for that bill or under that id.",
  },
  unavailable: {
    status: "503",
    code: "received_einvoice_unavailable",
    sentence:
      "This workspace's settings or this deployment's store could not be used, so nothing was proposed or recorded. Retryable.",
  },
} as const satisfies Readonly<Record<string, OpenApiRouteRefusal>>;

/** What the API description declares for the read route. */
export const RECEIVED_EINVOICE_READ_REFUSALS: readonly OpenApiRouteRefusal[] = [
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
  RECEIVED_EINVOICE_REFUSALS.duplicate,
  RECEIVED_EINVOICE_REFUSALS.unavailable,
];

/** The key a received document is recorded under: one bill per supplier document. */
export interface ReceivedEinvoiceKey {
  readonly documentFormat: ReceivedEinvoiceFormat;
  readonly supplierTaxId: string;
  readonly documentType: ReceivedEinvoiceDocumentType;
  readonly documentNumber: string;
}

export interface ReceivedEinvoiceRecordRef {
  readonly receivedId: string;
  readonly billId: string;
}

export interface ReceivedEinvoiceReadOptions {
  /** The record of a document already received under this key, or null. Read under the tenant's own scope. */
  readonly findReceived: (
    tenantId: string,
    key: ReceivedEinvoiceKey,
  ) => Promise<ReceivedEinvoiceRecordRef | null>;
}

export function receivedEinvoiceKey(
  doc: Pick<ReceivedEinvoice, "format" | "supplier" | "documentType" | "number">,
): ReceivedEinvoiceKey {
  return {
    documentFormat: doc.format,
    supplierTaxId: normaliseTaxNumber(doc.supplier.taxId ?? ""),
    documentType: doc.documentType,
    documentNumber: doc.number,
  };
}

/** Digits and letters only, upper-cased: a VAT number printed with spaces or dashes is the same number. */
export function normaliseTaxNumber(value: string): string {
  return value
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export type ReceivedEinvoiceRefusal = {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly extra?: Readonly<Record<string, unknown>>;
};

/**
 * The upload's text: `{document: {text}}` (the file as UTF-8 text) or `{document: {base64}}` (its
 * bytes). A `mediaType` may be stated and is not believed — the format is identified from the content.
 */
export function decodeReceivedEinvoiceUpload(
  document: unknown,
): { readonly text: string } | ReceivedEinvoiceRefusal {
  const bad = (detail: string): ReceivedEinvoiceRefusal => ({
    status: 400,
    code: RECEIVED_EINVOICE_REQUEST_INVALID,
    detail,
  });
  if (typeof document !== "object" || document === null || Array.isArray(document))
    return bad("document must be an object {text} or {base64}");
  const d = document as Record<string, unknown>;
  const extra = Object.keys(d).filter(
    (k) => !["text", "base64", "mediaType", "fileName"].includes(k),
  );
  if (extra.length > 0) return bad(`unknown key(s) in document: ${extra.sort().join(", ")}`);
  if (d["mediaType"] !== undefined && typeof d["mediaType"] !== "string")
    return bad("document.mediaType must be a string");
  if (
    d["fileName"] !== undefined &&
    (typeof d["fileName"] !== "string" || d["fileName"].length > 255)
  )
    return bad("document.fileName must be a string of at most 255 characters");
  const hasText = d["text"] !== undefined;
  const hasB64 = d["base64"] !== undefined;
  if (hasText === hasB64) return bad("document needs exactly one of text and base64");
  if (hasText) {
    if (typeof d["text"] !== "string" || d["text"].length === 0)
      return bad("document.text must be a non-empty string");
    return { text: d["text"] };
  }
  const b64 = d["base64"];
  if (typeof b64 !== "string" || b64.length === 0 || !/^[A-Za-z0-9+/=\s]+$/.test(b64))
    return bad("document.base64 must be base64 text");
  // Checked before decoding, so an oversized upload costs no allocation of its decoded form.
  if (Math.floor((b64.replace(/\s+/g, "").length * 3) / 4) > RECEIVED_EINVOICE_MAX_BYTES + 3) {
    return {
      status: 422,
      code: "received_einvoice_too_large",
      detail: `the document is larger than the ${RECEIVED_EINVOICE_MAX_BYTES.toString()} bytes that are read`,
    };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(b64, "base64")) };
  } catch {
    return {
      status: 422,
      code: "received_einvoice_unreadable",
      detail: "the document's bytes are not UTF-8 text",
    };
  }
}

/** Reads the upload into a document, or the refusal that stops it. */
export function readReceivedEinvoiceUpload(
  document: unknown,
): { readonly document: ReceivedEinvoice; readonly text: string } | ReceivedEinvoiceRefusal {
  const decoded = decodeReceivedEinvoiceUpload(document);
  if (!("text" in decoded)) return decoded;
  // Totals are compared at the currency's own minor unit (ADR-0528), from the one ISO table this package holds.
  const r = readReceivedEinvoice(decoded.text, { minorUnits: currencyMinorUnits });
  if (!r.ok) {
    return {
      status: RECEIVED_EINVOICE_PARSE_REFUSAL_STATUS[r.code],
      code: r.code,
      detail: r.detail,
      ...(r.missing !== undefined ? { extra: { missing: r.missing } } : {}),
    };
  }
  return { document: r.document, text: decoded.text };
}

/** Which of this workspace's identifiers the document's buyer must state, for its format. */
export function receivedBuyerIdentity(
  settings: TenantSettings,
  format: ReceivedEinvoiceFormat,
): string | null {
  const e = settings.einvoicing;
  if (format === "eta") return e?.eta?.registrationNumber ?? null;
  return e?.vatNumber ?? null;
}

/**
 * Whether the document is addressed to this workspace. A document naming no buyer tax number — a
 * Saudi simplified invoice, say — is not addressed to it either: nothing in it says it was issued to
 * this company rather than to anyone holding a copy.
 */
export function checkReceivedBuyer(
  doc: ReceivedEinvoice,
  settings: TenantSettings,
): ReceivedEinvoiceRefusal | null {
  const own = receivedBuyerIdentity(settings, doc.format);
  if (own === null) {
    return {
      status: 409,
      code: "received_einvoice_buyer_unknown",
      detail:
        doc.format === "eta"
          ? "set this workspace's Egyptian registration number (e-invoicing settings) first; it is what the document's receiver must name"
          : "set this workspace's VAT number (e-invoicing settings) first; it is what the document's buyer must name",
    };
  }
  const stated = doc.buyer.taxId;
  if (stated === null) {
    return {
      status: 422,
      code: "received_einvoice_buyer_mismatch",
      detail: "the document names no buyer tax number, so it is not addressed to this workspace",
    };
  }
  if (normaliseTaxNumber(stated) !== normaliseTaxNumber(own)) {
    return {
      status: 422,
      code: "received_einvoice_buyer_mismatch",
      detail: "the document's buyer tax number is not this workspace's",
    };
  }
  return null;
}

/** The refusal a document's own content earns before anything about the person is asked: a failed check, or a credit note. */
export function receivedDocumentRefusal(doc: ReceivedEinvoice): ReceivedEinvoiceRefusal | null {
  const failed = receivedEinvoiceBlockingFailures(doc);
  if (failed.length > 0) {
    return {
      status: 422,
      code: "received_einvoice_integrity_failed",
      detail: `the document failed ${failed.map((c) => c.check).join(", ")}: it is not the document its supplier issued, or not one an authority would accept`,
      extra: { checks: doc.checks },
    };
  }
  if (doc.documentType === "credit_note") {
    return {
      status: 422,
      code: "received_einvoice_credit_note_unsupported",
      detail:
        "a supplier credit note reduces what is owed, and a Bill cannot hold a negative amount; record it by hand",
      extra: { references: doc.references },
    };
  }
  return null;
}

/** A figure as the Bill holds it: trailing fractional zeros removed (`120.00000` is `120`). */
export function receivedFigure(value: string | null): string | null {
  if (value === null) return null;
  const d = parseDec(value);
  if (d === null) return value;
  const negative = d.units < 0n;
  let units = negative ? -d.units : d.units;
  let scale = d.scale;
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  const digits = units.toString().padStart(scale + 1, "0");
  const body =
    scale === 0
      ? digits
      : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return negative ? `-${body}` : body;
}

/** The Bill's fields the document fixes, and each line's. Fixed: the person cannot change these. */
export function receivedBillFields(doc: ReceivedEinvoice): {
  readonly bill: Readonly<Record<string, string>>;
  readonly lines: readonly Readonly<Record<string, string>>[];
} {
  const bill: Record<string, string> = {};
  const set = (into: Record<string, string>, field: string, value: string | null): void => {
    if (value !== null) into[field] = value;
  };
  set(bill, "bill_date", doc.issueDate);
  set(bill, "due_date", doc.dueDate);
  set(bill, "currency", doc.currency);
  set(bill, "subtotal", receivedFigure(doc.totals.taxExclusive));
  set(bill, "tax_total", receivedFigure(doc.totals.tax));
  set(bill, "total", receivedFigure(doc.totals.taxInclusive));
  const lines = doc.lines.map((l) => {
    const f: Record<string, string> = {};
    set(f, "description", l.description);
    set(f, "quantity", receivedFigure(l.quantity));
    set(f, "unit_price", receivedFigure(l.unitPrice));
    set(f, "amount", receivedFigure(l.netAmount));
    return f;
  });
  return { bill, lines };
}

/** One money figure of the bill that a document states finer than its currency's minor unit. */
export interface ReceivedFinerFigure {
  /** `Bill.subtotal`, `Bill.tax_total`, `Bill.total` or `BillLine[n].amount` (1-based). */
  readonly field: string;
  /** The figure as the document states it, trailing zeros removed. */
  readonly value: string;
}

/**
 * The money figures whose value is finer than the document's currency (ADR-0528), each with the
 * value the document states. Trailing zeros do not count: an ETA document renders every amount at
 * five places, and `120.00000` is `120` ({@link receivedFigure}), so only a genuinely sub-minor-unit
 * figure is named.
 */
export function receivedFinerFigures(doc: ReceivedEinvoice): readonly ReceivedFinerFigure[] {
  const places = currencyMinorUnits(doc.currency);
  const fields = receivedBillFields(doc);
  const out: ReceivedFinerFigure[] = [];
  const fine = (v: string | undefined): v is string => {
    if (v === undefined) return false;
    const i = v.indexOf(".");
    return i >= 0 && v.length - i - 1 > places;
  };
  for (const f of ["subtotal", "tax_total", "total"]) {
    const v = fields.bill[f];
    if (fine(v)) out.push({ field: `Bill.${f}`, value: v });
  }
  fields.lines.forEach((l, i) => {
    const v = l["amount"];
    if (fine(v)) out.push({ field: `BillLine[${(i + 1).toString()}].amount`, value: v });
  });
  return out;
}

/** The money fields whose figure is finer than the document's currency (ADR-0528): a bill would refuse them. */
export function receivedFinerThanCurrency(doc: ReceivedEinvoice): readonly string[] {
  return receivedFinerFigures(doc).map((f) => f.field);
}

/**
 * The refusal a document with a sub-minor-unit figure earns at submission (ADR-0586), before
 * anything is written.
 *
 * **Refused, and not rounded, and the reason is the bill's posting rather than taste.** An ETA
 * document states every amount to five places and computes each line's tax at that precision, so a
 * net of `100.005` carries a tax of `14.0007`, while a bill — like every money column here — holds
 * an amount at its currency's minor unit (ADR-0528). Rounding would not be one act but two: the bill
 * posts only when its total equals its lines' net plus the tax *this platform* computes per line at
 * the minor unit (`computeLineTaxBreakdown`), so a rounded bill's tax would be this platform's
 * recomputation and not the figure the authority validated — and the authority holds the document's
 * own figure, so the input tax claimed would differ from its record of the document by an amount
 * nothing records. A bill has no rounding field and the ledger no account for a residual
 * against an external document, so that difference would live nowhere. ADR-0577's one rule — every
 * figure comes from the document, and the original is kept beside the bill — cannot hold for these
 * figures, so the document is refused by name, naming each figure, rather than recorded as a
 * different set of numbers. The person records the bill by hand at the amounts the company pays.
 */
export function receivedFinerThanCurrencyRefusal(
  doc: ReceivedEinvoice,
): ReceivedEinvoiceRefusal | null {
  const figures = receivedFinerFigures(doc);
  if (figures.length === 0) return null;
  const minorUnit = currencyMinorUnits(doc.currency);
  return {
    status: 422,
    code: "received_einvoice_finer_than_currency",
    detail:
      `the document states ${figures.length.toString()} amount(s) finer than ${doc.currency}'s ${minorUnit.toString()} decimal place(s)` +
      ` (${figures.map((f) => `${f.field} ${f.value}`).join(", ")}); a bill holds an amount at the currency's minor unit and` +
      " is not rounded away from its signed original, so record this bill by hand at the amounts paid",
    extra: { currency: doc.currency, minorUnit, figures },
  };
}

export type ReceivedLineMatch =
  | {
      readonly status: "matched";
      readonly id: string;
      readonly by: string;
      readonly label: string | null;
    }
  | { readonly status: "ambiguous"; readonly by: string; readonly ids: readonly string[] }
  | { readonly status: "none" }
  | { readonly status: "not_searched"; readonly reason: string };

/** The ceiling each line-matching read drains (items and tax codes): a bounded reading that says how far it looked. */
export const RECEIVED_EINVOICE_LOOKUP_CEILING = 5_000;

async function readable(
  ctx: BillProposalContext,
  tenantId: string,
  principal: Principal,
  entity: string,
): Promise<{ readonly rows: readonly EntityRecord[]; readonly complete: boolean } | string> {
  if (!(ctx.manifest.entities ?? []).some((e) => e.name === entity))
    return `this manifest has no ${entity}`;
  const grant = rbacCheck({
    principal,
    permissions: ctx.permissions,
    roles: ctx.roles,
    entity,
    operation: "list",
    ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
  });
  // An obligation on the list grant would be decided per row; matching declines rather than guess.
  if (!grant.allowed) return `you may not list ${entity}`;
  const rows: EntityRecord[] = [];
  const drained = await drainList(
    ctx.store,
    tenantId,
    entity,
    { sort: [], filters: [] },
    { ceiling: RECEIVED_EINVOICE_LOOKUP_CEILING },
    (page) => {
      rows.push(...page);
    },
  );
  return { rows, complete: drained.complete };
}

function str(r: EntityRecord, field: string): string | null {
  const v = r[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function only(
  rows: readonly EntityRecord[],
  by: string,
  label: (r: EntityRecord) => string | null,
): ReceivedLineMatch | null {
  if (rows.length === 1)
    return { status: "matched", id: String(rows[0]!.id), by, label: label(rows[0]!) };
  if (rows.length > 1) return { status: "ambiguous", by, ids: rows.map((r) => String(r.id)) };
  return null;
}

/** The item a line names: the buyer's own code is this workspace's SKU; a GTIN is an item's barcode. */
export function matchReceivedItem(
  line: ReceivedLine,
  items: readonly EntityRecord[],
): ReceivedLineMatch {
  const label = (r: EntityRecord): string | null => str(r, "name");
  if (line.buyerItemId !== null) {
    const hit = only(
      items.filter((r) => str(r, "sku") === line.buyerItemId),
      "sku",
      label,
    );
    if (hit !== null) return hit;
  }
  if (line.standardItemId !== null) {
    const hit = only(
      items.filter((r) => str(r, "barcode") === line.standardItemId),
      "barcode",
      label,
    );
    if (hit !== null) return hit;
  }
  return { status: "none" };
}

/**
 * The tax code a line names: an active purchase-side code at the line's rate, and — where the code
 * declares one — the line's VAT category (UBL) or ETA subtype. One code is a match; several are
 * ambiguous and none is proposed.
 */
export function matchReceivedTaxCode(
  line: ReceivedLine,
  format: ReceivedEinvoiceFormat,
  codes: readonly EntityRecord[],
): ReceivedLineMatch {
  const rate = parseDec(line.taxRate);
  if (rate === null) return { status: "none" };
  const candidates = codes.filter((c) => {
    if (c["is_active"] === false) return false;
    const kind = str(c, "kind");
    if (kind === "sales" || kind === "withholding") return false;
    const r = parseDec(typeof c["rate_pct"] === "number" ? String(c["rate_pct"]) : c["rate_pct"]);
    if (r === null || !decEq(r, rate)) return false;
    if (format === "eta") {
      const type = str(c, "eta_tax_type");
      const sub = str(c, "eta_tax_subtype");
      return (type === null || type === "T1") && (sub === null || sub === line.taxCategory);
    }
    const category = str(c, "vat_category");
    return category === null || category === line.taxCategory;
  });
  return (
    only(candidates, format === "eta" ? "rate_and_subtype" : "rate_and_category", (r) =>
      str(r, "code"),
    ) ?? { status: "none" }
  );
}

export interface ReceivedProposedLine {
  readonly fields: Readonly<Record<string, string>>;
  readonly stillRequired: readonly string[];
  readonly item: ReceivedLineMatch;
  readonly taxCode: ReceivedLineMatch;
}

export interface ReceivedEinvoiceProposal {
  readonly format: typeof RECEIVED_EINVOICE_PROPOSAL_FORMAT;
  readonly created: false;
  readonly document: Omit<ReceivedEinvoice, "checks">;
  readonly checks: readonly ReceivedEinvoiceCheck[];
  readonly vendor: BillExtractionAnswer["vendor"];
  readonly bill: {
    readonly fields: Readonly<Record<string, string>>;
    readonly stillRequired: readonly string[];
  };
  readonly lines: readonly ReceivedProposedLine[] | null;
  readonly linesWithheld: string | null;
  /** For a debit note: each invoice it adjusts, and the bill that invoice was recorded as, when it was. */
  readonly adjusts: readonly { readonly reference: string; readonly billId: string | null }[];
  /** Money fields finer than the currency's minor unit: the bill's own create would refuse them. */
  readonly finerThanCurrency: readonly string[];
  /** Which proposed fields the document fixes, so a client offers no edit of them. */
  readonly fixedFields: { readonly bill: readonly string[]; readonly line: readonly string[] };
  readonly withheld: readonly BillWithheldValue[];
  readonly issues: readonly BillValueIssue[];
}

export type ReceivedEinvoiceReadContext = BillProposalContext & {
  readonly options: ReceivedEinvoiceReadOptions;
  readonly settings: Pick<SettingsStore, "get"> | undefined;
};

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refusalOutput(r: ReceivedEinvoiceRefusal): HandlerOutput {
  return json(r.status, { error: r.code, detail: r.detail, ...(r.extra ?? {}) });
}

/** Whether the route has a manifest to answer for: a Bill, a BillLine and a Vendor. */
export function manifestServesReceivedEinvoices(manifest: Manifest): boolean {
  return [
    BILL_EXTRACTION_BILL_ENTITY,
    BILL_EXTRACTION_LINE_ENTITY,
    BILL_EXTRACTION_VENDOR_ENTITY,
  ].every((n) => billEntityShape(manifest, n) !== null);
}

/**
 * `POST /v1/einvoicing/received/read` — a supplier's e-invoice read into a proposed Bill and its lines.
 * The checks that cost nothing run first: the tenant, the person's create grant on Bill, and the
 * body's shape; then the document's own checks, the buyer and a duplicate — each a refusal that
 * proposes nothing, because none of them can be fixed by editing a proposal.
 */
export function buildReceivedEinvoiceReadHandler(ctx: ReceivedEinvoiceReadContext): Handler {
  const bill = billEntityShape(ctx.manifest, BILL_EXTRACTION_BILL_ENTITY);
  const lineShape = billEntityShape(ctx.manifest, BILL_EXTRACTION_LINE_ENTITY);
  if (bill === null || lineShape === null)
    throw new Error("buildReceivedEinvoiceReadHandler: the manifest declares no Bill and BillLine");
  const parentField =
    [...lineShape.fields.values()].find(
      (f) => f.type.kind === "reference" && f.type.target === BILL_EXTRACTION_BILL_ENTITY,
    )?.name ?? null;

  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null) return json(401, { error: "tenant_required" });
    const who = authPrincipal(principal, ctx.principalRoles);
    const abac = ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {};
    const create = rbacCheck({
      principal: who,
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity: BILL_EXTRACTION_BILL_ENTITY,
      operation: "create",
      ...abac,
    });
    if (!create.allowed) {
      return json(403, {
        error: "forbidden",
        detail: `receiving an e-invoice proposes a Bill, which needs your create grant on it: ${create.reason ?? "refused"}`,
      });
    }
    if (parsedBody === null)
      return json(400, {
        error: "received_einvoice_request_invalid",
        detail: "a JSON body {document: {text} or {base64}} is required",
      });
    const extraKeys = Object.keys(parsedBody).filter((k) => k !== "document");
    if (extraKeys.length > 0)
      return json(400, {
        error: "received_einvoice_request_invalid",
        detail: `unknown key(s): ${extraKeys.sort().join(", ")}`,
      });
    const read = readReceivedEinvoiceUpload(parsedBody["document"]);
    if (!("document" in read)) return refusalOutput(read);
    const doc = read.document;

    if (ctx.settings === undefined) {
      return json(409, {
        error: "received_einvoice_buyer_unknown",
        detail:
          "this deployment keeps no workspace settings, so this workspace's own tax number is unknown",
      });
    }
    let settings: TenantSettings;
    try {
      settings = await ctx.settings.get(tenantId);
    } catch {
      return json(503, {
        error: "received_einvoice_unavailable",
        detail: "this workspace's settings could not be read",
      });
    }
    const contentRefusal = receivedDocumentRefusal(doc);
    if (contentRefusal !== null) return refusalOutput(contentRefusal);
    const buyerRefusal = checkReceivedBuyer(doc, settings);
    if (buyerRefusal !== null) return refusalOutput(buyerRefusal);
    let prior: ReceivedEinvoiceRecordRef | null;
    try {
      prior = await ctx.options.findReceived(tenantId, receivedEinvoiceKey(doc));
    } catch {
      return json(503, {
        error: "received_einvoice_unavailable",
        detail: "the received e-invoices already recorded could not be read",
      });
    }
    if (prior !== null) {
      return json(409, {
        error: "received_einvoice_duplicate",
        detail: `this supplier's ${doc.documentType.replace("_", " ")} ${doc.number} was already recorded as a bill`,
        billId: prior.billId,
        receivedId: prior.receivedId,
      });
    }

    const p: BillProposer = { ctx, principal: who, withheld: [], issues: [] };
    const fixed = receivedBillFields(doc);
    const billFields: Record<string, string> = {};
    for (const [field, value] of Object.entries(fixed.bill))
      proposeBillField(p, BILL_EXTRACTION_BILL_ENTITY, bill, field, value, billFields);
    const vendor = await matchBillVendor(ctx, tenantId, who, {
      vendorName: doc.supplier.name,
      vendorTaxId: doc.supplier.taxId,
    });
    if (vendor.status === "matched")
      proposeBillField(
        p,
        BILL_EXTRACTION_BILL_ENTITY,
        bill,
        "vendor_id",
        vendor.vendorId,
        billFields,
      );

    const lineCreate = rbacCheck({
      principal: who,
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity: BILL_EXTRACTION_LINE_ENTITY,
      operation: "create",
      ...abac,
    });
    let lines: ReceivedProposedLine[] | null = null;
    if (lineCreate.allowed) {
      const items = await readable(ctx, tenantId, who, "Item");
      const codes = await readable(ctx, tenantId, who, "TaxCode");
      const except = new Set(parentField !== null ? [parentField] : []);
      lines = doc.lines.map((line, i) => {
        const fields: Record<string, string> = {};
        for (const [field, value] of Object.entries(fixed.lines[i] ?? {}))
          proposeBillField(p, BILL_EXTRACTION_LINE_ENTITY, lineShape, field, value, fields, i);
        const item: ReceivedLineMatch =
          typeof items === "string"
            ? { status: "not_searched", reason: items }
            : matchReceivedItem(line, items.rows);
        const taxCode: ReceivedLineMatch =
          typeof codes === "string"
            ? { status: "not_searched", reason: codes }
            : matchReceivedTaxCode(line, doc.format, codes.rows);
        if (item.status === "matched")
          proposeBillField(
            p,
            BILL_EXTRACTION_LINE_ENTITY,
            lineShape,
            "item_id",
            item.id,
            fields,
            i,
          );
        if (taxCode.status === "matched")
          proposeBillField(
            p,
            BILL_EXTRACTION_LINE_ENTITY,
            lineShape,
            "tax_code_id",
            taxCode.id,
            fields,
            i,
          );
        return {
          fields,
          stillRequired: billStillRequired(
            ctx,
            BILL_EXTRACTION_LINE_ENTITY,
            lineShape,
            fields,
            except,
          ),
          item,
          taxCode,
        };
      });
    }

    const adjusts: { reference: string; billId: string | null }[] = [];
    if (doc.documentType === "debit_note") {
      for (const reference of doc.references) {
        const r = await ctx.options.findReceived(tenantId, {
          ...receivedEinvoiceKey(doc),
          documentType: "invoice",
          documentNumber: reference,
        });
        adjusts.push({ reference, billId: r?.billId ?? null });
      }
    }
    const { checks, ...summary } = doc;
    const proposal: ReceivedEinvoiceProposal = {
      format: RECEIVED_EINVOICE_PROPOSAL_FORMAT,
      created: false,
      document: summary,
      checks,
      vendor,
      bill: {
        fields: billFields,
        stillRequired: billStillRequired(
          ctx,
          BILL_EXTRACTION_BILL_ENTITY,
          bill,
          billFields,
          new Set(),
        ),
      },
      lines,
      linesWithheld:
        lines === null
          ? `you may not create a ${BILL_EXTRACTION_LINE_ENTITY}: ${lineCreate.reason ?? "refused"}`
          : null,
      adjusts,
      finerThanCurrency: receivedFinerThanCurrency(doc),
      fixedFields: {
        bill: Object.keys(fixed.bill),
        line: ["description", "quantity", "unit_price", "amount"],
      },
      withheld: p.withheld,
      issues: p.issues,
    };
    return json(200, proposal);
  };
}
