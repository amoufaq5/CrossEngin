import { createHash } from "node:crypto";

import { add, eq, eq as decEq, mul, parseDec, render, rescale, sub, type Dec } from "./decimal.js";
import { oid, readTlv } from "./der.js";
import { verifyEtaCades } from "./eta-cades.js";
import { etaIssuerSignature } from "./eta-document.js";
import {
  etaCanonical,
  etaMember,
  etaText,
  etaWithout,
  parseEtaJson,
  type EtaJson,
  type EtaObject,
} from "./eta-json.js";
import { PINT_AE_CUSTOMIZATION_ID, UBL_CREDIT_NOTE_NS } from "./pint-ae.js";
import {
  at,
  attr,
  childElements,
  namespaceScopes,
  parseXml,
  textOf,
  type XmlElement,
  type XmlNode,
} from "./xml.js";
import { UBL_CAC_NS, UBL_CBC_NS, UBL_EXT_NS, UBL_INVOICE_NS } from "./zatca-invoice.js";
import {
  decodeZatcaQr,
  DS_NS,
  readStampCertificate,
  SAC_NS,
  SIG_NS,
  verifyInvoiceHashSignature,
  zatcaInvoiceHash,
} from "./zatca-stamp.js";

/**
 * Reading an e-invoice a **supplier** issued to this company (ADR-0577): a ZATCA UBL 2.1 document, a
 * UAE PINT AE document or an Egyptian ETA v1.0 document, identified from its own content, read into
 * one neutral shape, and checked for what can be checked without the authority.
 *
 * Pure: no clock, no network, no store. Everything it says about a document is either read from the
 * document or recomputed from it, and every check reports what it found rather than deciding for the
 * caller — the serving layer decides which failures refuse a bill ({@link receivedEinvoiceBlockingFailures}).
 *
 * **Parsing is strict and bounded.** The text is capped at {@link RECEIVED_EINVOICE_MAX_BYTES}; a DTD,
 * an entity declaration, CDATA or a processing instruction refuses the document (the XML parser reads
 * only the five predefined entities and character references, so there is no external entity and no
 * entity expansion to reach); comments are removed before parsing because real documents carry them
 * (the official PINT AE examples annotate every business term) and canonical XML without comments —
 * the form ZATCA hashes — drops them anyway. Anything the parsers throw, including a stack overflow
 * from absurd nesting or a character reference past U+10FFFF, is a refusal rather than an exception.
 */

export const RECEIVED_EINVOICE_FORMATS = ["zatca", "pint_ae", "eta"] as const;
export type ReceivedEinvoiceFormat = (typeof RECEIVED_EINVOICE_FORMATS)[number];

export const RECEIVED_EINVOICE_DOCUMENT_TYPES = ["invoice", "credit_note", "debit_note"] as const;
export type ReceivedEinvoiceDocumentType = (typeof RECEIVED_EINVOICE_DOCUMENT_TYPES)[number];

/** The media type a received document is kept under, decided by its content (never by what an upload claims). */
export const RECEIVED_EINVOICE_MEDIA_TYPES = ["application/xml", "application/json"] as const;
export type ReceivedEinvoiceMediaType = (typeof RECEIVED_EINVOICE_MEDIA_TYPES)[number];

/** The largest document read: 2 MiB of text. An invoice of 500 lines is well under 1 MiB. */
export const RECEIVED_EINVOICE_MAX_BYTES = 2 * 1024 * 1024;

/** The most lines one received document may state — the issuing side's ceiling (ADR-0530). */
export const RECEIVED_EINVOICE_LINE_CEILING = 500;

/** Why a document could not be read at all. Each sends a person somewhere different. */
export const RECEIVED_EINVOICE_PARSE_REFUSALS = [
  "received_einvoice_too_large",
  "received_einvoice_unreadable",
  "received_einvoice_format_unknown",
  "received_einvoice_incomplete",
  "received_einvoice_too_many_lines",
] as const;
export type ReceivedEinvoiceParseRefusal = (typeof RECEIVED_EINVOICE_PARSE_REFUSALS)[number];

export interface ReceivedParty {
  /** The VAT number / TRN (UBL `PartyTaxScheme/CompanyID`) or the ETA registration number (`id`). */
  readonly taxId: string | null;
  readonly name: string | null;
  /** The country the document states for the party, when it does. */
  readonly country: string | null;
}

export interface ReceivedLine {
  readonly index: number;
  readonly description: string | null;
  readonly quantity: string | null;
  /** The price of one unit, net of tax (UBL `PriceAmount / BaseQuantity`; ETA `unitValue.amountEGP`). */
  readonly unitPrice: string | null;
  /** The line's amount net of tax (UBL `LineExtensionAmount`; ETA `netTotal`). */
  readonly netAmount: string | null;
  /** VAT category (`S`, `Z`, `E`, `O`, `AE`) for UBL; ETA's T1 subtype (`V009`) for ETA. */
  readonly taxCategory: string | null;
  /** VAT rate in percent, as written. */
  readonly taxRate: string | null;
  readonly taxAmount: string | null;
  /** ETA's T4 withholding on the line, when stated; always null for UBL. */
  readonly withholdingAmount: string | null;
  /** The buyer's own code for the item, which is this company's SKU (UBL `BuyersItemIdentification`). */
  readonly buyerItemId: string | null;
  /** The seller's code for the item (UBL `SellersItemIdentification`; ETA `internalCode`). */
  readonly sellerItemId: string | null;
  /** A GTIN or other standard identifier (UBL `StandardItemIdentification`; ETA's GS1 `itemCode`). */
  readonly standardItemId: string | null;
}

export interface ReceivedTotals {
  /** Sum of line net amounts as the document states it. */
  readonly lineExtension: string | null;
  readonly allowance: string | null;
  readonly charge: string | null;
  /** Net of tax, after document-level allowances and charges. */
  readonly taxExclusive: string | null;
  /** VAT (ETA: T1 and the other added taxes). */
  readonly tax: string | null;
  readonly taxInclusive: string | null;
  readonly prepaid: string | null;
  readonly rounding: string | null;
  /** What the buyer is asked to pay. */
  readonly payable: string | null;
  /** ETA's T4 withholding total, subtracted from the payable; null for UBL. */
  readonly withholding: string | null;
}

export const RECEIVED_EINVOICE_CHECKS = [
  "totals",
  "line_amounts",
  "invoice_hash",
  "signature",
  "qr_code",
  "signer",
] as const;
export type ReceivedEinvoiceCheckName = (typeof RECEIVED_EINVOICE_CHECKS)[number];

/**
 * `passed` and `failed` are answers; `absent` says the document carries nothing to check (no stamp, no
 * QR code); `not_applicable` says the format has no such thing (a PINT AE document is signed by the
 * access point, not inside the document); `not_checked` says this platform could not decide it offline
 * and says why. Only a `failed` check can refuse a bill, and only when it is `blocking`.
 */
export const RECEIVED_EINVOICE_CHECK_OUTCOMES = [
  "passed",
  "failed",
  "absent",
  "not_applicable",
  "not_checked",
] as const;
export type ReceivedEinvoiceCheckOutcome = (typeof RECEIVED_EINVOICE_CHECK_OUTCOMES)[number];

export interface ReceivedEinvoiceCheck {
  readonly check: ReceivedEinvoiceCheckName;
  readonly outcome: ReceivedEinvoiceCheckOutcome;
  /** Whether a `failed` outcome refuses recording the document as a bill. */
  readonly blocking: boolean;
  readonly detail: string | null;
}

export interface ReceivedEinvoice {
  readonly format: ReceivedEinvoiceFormat;
  readonly documentType: ReceivedEinvoiceDocumentType;
  /** The type code as written (`388`, `381`, `383`, `380`, `81`, ETA `I`/`C`/`D`). */
  readonly typeCode: string | null;
  /** ZATCA's transaction code (`0100000` standard, `0200000` simplified), when stated. */
  readonly transactionCode: string | null;
  readonly number: string;
  /** The document's UUID (UBL `cbc:UUID`; ETA's own `uuid` when the file carries one). */
  readonly uuid: string | null;
  readonly issueDate: string;
  readonly dueDate: string | null;
  readonly currency: string;
  readonly supplier: ReceivedParty;
  readonly buyer: ReceivedParty;
  /** What a credit or debit note adjusts: invoice numbers (UBL) or ETA document UUIDs. */
  readonly references: readonly string[];
  readonly lines: readonly ReceivedLine[];
  readonly totals: ReceivedTotals;
  readonly checks: readonly ReceivedEinvoiceCheck[];
  /** SHA-256 of the text as received (UTF-8), hex. */
  readonly contentSha256: string;
  readonly mediaType: ReceivedEinvoiceMediaType;
}

export type ReceivedEinvoiceReading =
  | { readonly ok: true; readonly document: ReceivedEinvoice }
  | {
      readonly ok: false;
      readonly code: ReceivedEinvoiceParseRefusal;
      readonly detail: string;
      readonly missing?: readonly string[];
    };

/** The checks that failed and refuse recording the document. */
export function receivedEinvoiceBlockingFailures(
  doc: Pick<ReceivedEinvoice, "checks">,
): readonly ReceivedEinvoiceCheck[] {
  return doc.checks.filter((c) => c.outcome === "failed" && c.blocking);
}

function refuse(
  code: ReceivedEinvoiceParseRefusal,
  detail: string,
  missing?: readonly string[],
): ReceivedEinvoiceReading {
  return { ok: false, code, detail, ...(missing !== undefined ? { missing } : {}) };
}

export interface ReadReceivedEinvoiceOptions {
  /**
   * The currency's minor unit — the places its amounts are paid in (ISO 4217; ADR-0528). The UBL
   * totals are compared after rounding both sides to it, because EN 16931 states a VAT breakdown
   * unrounded beside a rounded total (the official PINT AE example's subtotal is `532.1645` against a
   * total of `532.16`). Absent, two places. The serving layer passes its own ISO table, so this package
   * holds no second copy of it.
   */
  readonly minorUnits?: (currency: string) => number;
}

/** Reads a received e-invoice from its text. Never throws. */
export function readReceivedEinvoice(
  text: string,
  options: ReadReceivedEinvoiceOptions = {},
): ReceivedEinvoiceReading {
  if (typeof text !== "string")
    return refuse("received_einvoice_unreadable", "the document is not text");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > RECEIVED_EINVOICE_MAX_BYTES) {
    return refuse(
      "received_einvoice_too_large",
      `the document is ${bytes.toString()} bytes; at most ${RECEIVED_EINVOICE_MAX_BYTES.toString()} are read`,
    );
  }
  const body = text.replace(/^\uFEFF/, "").trimStart();
  const contentSha256 = createHash("sha256").update(text, "utf8").digest("hex");
  try {
    if (body.startsWith("<")) return readXml(body, contentSha256, options.minorUnits ?? (() => 2));
    if (body.startsWith("{")) return readEta(body, contentSha256);
  } catch (err) {
    return refuse(
      "received_einvoice_unreadable",
      `the document could not be read: ${errorText(err)}`,
    );
  }
  return refuse("received_einvoice_format_unknown", "the document is neither XML nor JSON");
}

function errorText(err: unknown): string {
  if (err instanceof RangeError)
    return "it is nested too deeply or holds an impossible character reference";
  return err instanceof Error ? err.message.slice(0, 200) : "unknown error";
}

// ── XML (ZATCA and PINT AE) ──────────────────────────────────────────────────────────────────────

/**
 * Removes comments, and counts the elements, attributes and entity or character references left. The scan knows when it is inside a tag and inside
 * a quoted attribute value, so a `<!--` written in an attribute (which XML forbids, and which this
 * package's parser would otherwise read as a value) is not taken for a comment — the comment text
 * removed is exactly the comments a canonicaliser would drop. An unterminated comment is left for the
 * parser to refuse.
 */
export function stripXmlComments(xml: string): {
  readonly xml: string;
  readonly elements: number;
  readonly attributes: number;
  readonly references: number;
} {
  let out = "";
  let from = 0;
  let elements = 0;
  let attributes = 0;
  let references = 0;
  let i = 0;
  while (i < xml.length) {
    const ch = xml.charCodeAt(i);
    if (ch !== 0x3c /* < */) {
      if (ch === 0x26 /* & */) references++;
      i++;
      continue;
    }
    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      if (end < 0) break;
      out += xml.slice(from, i);
      i = end + 3;
      from = i;
      continue;
    }
    if (xml.charCodeAt(i + 1) !== 0x2f /* / */ && xml.charCodeAt(i + 1) !== 0x3f /* ? */)
      elements++;
    // Skip to the end of this tag, stepping over quoted attribute values.
    let quote = 0;
    i++;
    while (i < xml.length) {
      const c = xml.charCodeAt(i);
      if (quote !== 0) {
        if (c === quote) quote = 0;
        else if (c === 0x26) references++;
      } else if (c === 0x22 || c === 0x27) quote = c;
      else if (c === 0x3d /* = */) attributes++;
      else if (c === 0x3e /* > */) break;
      i++;
    }
    i++;
  }
  return { xml: out + xml.slice(from), elements, attributes, references };
}

/**
 * The most elements, and separately the most attributes and the most entity references, a received
 * document may hold (each decoded reference costs the parser about two microseconds). A 500-line
 * UBL invoice holds about 20,000 elements and fewer attributes; the bound exists because reading a
 * document walks it several times on the request path, and a flat file of tiny elements at the 2 MB
 * cap (half a million of them) took four seconds of the server's single thread to refuse.
 */
export const RECEIVED_EINVOICE_ELEMENT_CEILING = 40_000;

const CANONICAL_PREFIX: Readonly<Record<string, string>> = {
  [UBL_CAC_NS]: "cac",
  [UBL_CBC_NS]: "cbc",
  [UBL_EXT_NS]: "ext",
  [SIG_NS]: "sig",
  [SAC_NS]: "sac",
  [DS_NS]: "ds",
};

function localOf(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? qname : qname.slice(i + 1);
}

function prefixOf(qname: string): string {
  const i = qname.indexOf(":");
  return i < 0 ? "" : qname.slice(0, i);
}

/**
 * A copy of the tree with every element named by its **namespace**, not its prefix: `cac:`, `cbc:`
 * and the rest stand for the UBL namespaces whatever prefix the document chose, and an element in a
 * namespace this reader does not know is named `x:`. Used for reading only — the hash is taken over
 * the original tree, whose prefixes are part of what was signed.
 */
function byNamespace(root: XmlElement): XmlElement {
  const scopes = namespaceScopes(root);
  const walk = (node: XmlElement): XmlElement => {
    const scope = scopes.get(node);
    const uri = scope?.get(prefixOf(node.name));
    const prefix =
      uri === undefined
        ? "x"
        : (CANONICAL_PREFIX[uri] ??
          (uri === UBL_INVOICE_NS || uri === UBL_CREDIT_NOTE_NS ? "" : "x"));
    const name = prefix === "" ? localOf(node.name) : `${prefix}:${localOf(node.name)}`;
    return {
      kind: "element",
      name,
      attributes: node.attributes,
      children: node.children.map((c: XmlNode) => (c.kind === "text" ? c : walk(c))),
    };
  };
  return walk(root);
}

function text(node: XmlElement | null, path: string): string | null {
  const v = textOf(at(node, path));
  if (v === null) return null;
  const t = v.trim();
  return t.length === 0 ? null : t;
}

function readXml(
  xml: string,
  contentSha256: string,
  minorUnits: (currency: string) => number,
): ReceivedEinvoiceReading {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    return refuse(
      "received_einvoice_unreadable",
      "the document declares a DTD or an entity, which is not read",
    );
  }
  const stripped = stripXmlComments(xml);
  for (const [count, what] of [
    [stripped.elements, "elements"],
    [stripped.attributes, "attributes"],
    [stripped.references, "entity or character references"],
  ] as const) {
    if (count > RECEIVED_EINVOICE_ELEMENT_CEILING) {
      return refuse(
        "received_einvoice_too_large",
        `the document holds ${count.toString()} ${what}; at most ${RECEIVED_EINVOICE_ELEMENT_CEILING.toString()} are read`,
      );
    }
  }
  let original: XmlElement;
  try {
    original = parseXml(stripped.xml);
  } catch (err) {
    return refuse("received_einvoice_unreadable", `the XML could not be read: ${errorText(err)}`);
  }
  const rootScope = namespaceScopes(original).get(original);
  const rootUri = rootScope?.get(prefixOf(original.name));
  const rootLocal = localOf(original.name);
  if (
    !(
      (rootLocal === "Invoice" && rootUri === UBL_INVOICE_NS) ||
      (rootLocal === "CreditNote" && rootUri === UBL_CREDIT_NOTE_NS)
    )
  ) {
    return refuse(
      "received_einvoice_format_unknown",
      "the XML is not a UBL 2.1 Invoice or CreditNote",
    );
  }
  const doc = byNamespace(original);
  const customization = text(doc, "cbc:CustomizationID");
  const profile = text(doc, "cbc:ProfileID");
  const typeEl = at(
    doc,
    rootLocal === "CreditNote" ? "cbc:CreditNoteTypeCode" : "cbc:InvoiceTypeCode",
  );
  const typeCode = text(
    doc,
    rootLocal === "CreditNote" ? "cbc:CreditNoteTypeCode" : "cbc:InvoiceTypeCode",
  );
  const transactionCode = attr(typeEl, "name");
  let format: ReceivedEinvoiceFormat;
  if (
    customization !== null &&
    customization.startsWith(PINT_AE_CUSTOMIZATION_ID.split("@")[0]! + "@ae")
  )
    format = "pint_ae";
  else if (
    rootLocal === "Invoice" &&
    (profile === "reporting:1.0" ||
      (transactionCode !== null && /^0[12][01]{5}$/.test(transactionCode)))
  )
    format = "zatca";
  else {
    return refuse(
      "received_einvoice_format_unknown",
      "the UBL document is neither ZATCA (ProfileID reporting:1.0 and a transaction code) nor PINT AE (CustomizationID urn:peppol:pint:billing-1@ae-1)",
    );
  }
  const documentType: ReceivedEinvoiceDocumentType =
    rootLocal === "CreditNote" || typeCode === "381" || typeCode === "81"
      ? "credit_note"
      : typeCode === "383"
        ? "debit_note"
        : "invoice";
  const currency = text(doc, "cbc:DocumentCurrencyCode")?.toUpperCase() ?? null;

  const party = (role: "AccountingSupplierParty" | "AccountingCustomerParty"): ReceivedParty => {
    const p = at(doc, `cac:${role}/cac:Party`);
    const schemes = p === null ? [] : childElements(p, "cac:PartyTaxScheme");
    const vat =
      schemes.find((s) => text(s, "cac:TaxScheme/cbc:ID") === "VAT") ?? schemes[0] ?? null;
    return {
      taxId: text(vat, "cbc:CompanyID"),
      name:
        text(p, "cac:PartyLegalEntity/cbc:RegistrationName") ?? text(p, "cac:PartyName/cbc:Name"),
      country: text(p, "cac:PostalAddress/cac:Country/cbc:IdentificationCode"),
    };
  };

  const lineName = rootLocal === "CreditNote" ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  const qtyName = rootLocal === "CreditNote" ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity";
  const lineEls = childElements(doc, lineName);
  if (lineEls.length > RECEIVED_EINVOICE_LINE_CEILING) {
    return refuse(
      "received_einvoice_too_many_lines",
      `the document states ${lineEls.length.toString()} lines; at most ${RECEIVED_EINVOICE_LINE_CEILING.toString()} are read`,
    );
  }
  const lines: ReceivedLine[] = lineEls.map((line, index) => {
    const priceAmount = parseDec(text(line, "cac:Price/cbc:PriceAmount"));
    const baseQty = parseDec(text(line, "cac:Price/cbc:BaseQuantity"));
    let unitPrice: string | null = priceAmount === null ? null : render(priceAmount);
    // A price stated per BaseQuantity units is a price per unit only when it divides exactly; a
    // rounded quotient would be a figure the document does not state, so it is left unread.
    if (priceAmount !== null && baseQty !== null && !eq(baseQty, { units: 1n, scale: 0 })) {
      unitPrice = exactQuotient(priceAmount, baseQty);
    }
    return {
      index,
      description: text(line, "cac:Item/cbc:Name") ?? text(line, "cac:Item/cbc:Description"),
      quantity: text(line, qtyName),
      unitPrice,
      netAmount: text(line, "cbc:LineExtensionAmount"),
      taxCategory: text(line, "cac:Item/cac:ClassifiedTaxCategory/cbc:ID"),
      taxRate: text(line, "cac:Item/cac:ClassifiedTaxCategory/cbc:Percent"),
      taxAmount:
        text(line, "cac:TaxTotal/cbc:TaxAmount") ??
        text(line, "cac:ItemPriceExtension/cac:TaxTotal/cbc:TaxAmount"),
      withholdingAmount: null,
      buyerItemId: text(line, "cac:Item/cac:BuyersItemIdentification/cbc:ID"),
      sellerItemId: text(line, "cac:Item/cac:SellersItemIdentification/cbc:ID"),
      standardItemId: text(line, "cac:Item/cac:StandardItemIdentification/cbc:ID"),
    };
  });

  // ZATCA states VAT twice — once in the document currency with its breakdown, once in SAR (BT-111)
  // — so the document-currency total is the one read.
  const taxTotals = childElements(doc, "cac:TaxTotal");
  const inCurrency = taxTotals.filter(
    (t) => attr(at(t, "cbc:TaxAmount"), "currencyID")?.toUpperCase() === currency,
  );
  const taxTotal =
    inCurrency.find((t) => childElements(t, "cac:TaxSubtotal").length > 0) ??
    inCurrency[0] ??
    taxTotals[0] ??
    null;
  const lmt = (p: string): string | null => text(doc, `cac:LegalMonetaryTotal/cbc:${p}`);
  const totals: ReceivedTotals = {
    lineExtension: lmt("LineExtensionAmount"),
    allowance: lmt("AllowanceTotalAmount"),
    charge: lmt("ChargeTotalAmount"),
    taxExclusive: lmt("TaxExclusiveAmount"),
    tax: text(taxTotal, "cbc:TaxAmount"),
    taxInclusive: lmt("TaxInclusiveAmount"),
    prepaid: lmt("PrepaidAmount"),
    rounding: lmt("PayableRoundingAmount"),
    payable: lmt("PayableAmount"),
    withholding: null,
  };

  const references = childElements(doc, "cac:BillingReference")
    .map((r) => text(r, "cac:InvoiceDocumentReference/cbc:ID"))
    .filter((r): r is string => r !== null);
  const dueDate =
    text(doc, "cbc:DueDate") ??
    text(doc, "cac:PaymentMeans/cbc:PaymentDueDate") ??
    text(doc, "cac:PaymentTerms/cbc:PaymentDueDate");

  const supplier = party("AccountingSupplierParty");
  const base = {
    format,
    documentType,
    typeCode,
    transactionCode: format === "zatca" ? transactionCode : null,
    number: text(doc, "cbc:ID") ?? "",
    uuid: text(doc, "cbc:UUID"),
    issueDate: text(doc, "cbc:IssueDate") ?? "",
    dueDate: dueDate !== null && DATE_RE.test(dueDate) ? dueDate : null,
    currency: currency ?? "",
    supplier,
    buyer: party("AccountingCustomerParty"),
    references,
    lines,
    totals,
    contentSha256,
    mediaType: "application/xml" as const,
  };
  const incomplete = missingFacts(base);
  if (incomplete.length > 0) {
    return refuse(
      "received_einvoice_incomplete",
      `the document does not state ${incomplete.join(", ")}`,
      incomplete,
    );
  }

  const subtotalTaxes =
    taxTotal === null
      ? []
      : childElements(taxTotal, "cac:TaxSubtotal").map((s) => text(s, "cbc:TaxAmount"));
  const places = Math.max(0, Math.min(4, Math.trunc(minorUnits(base.currency))));
  const checks: ReceivedEinvoiceCheck[] = [
    ublTotalsCheck(lines, totals, subtotalTaxes, places),
    lineAmountsCheck(lines),
  ];
  if (format === "zatca")
    checks.push(...zatcaChecks(original, doc, supplier.taxId, supplier.name, totals));
  else {
    const na =
      "a PINT AE document is signed by the service providers' access points, not inside the document";
    checks.push(
      { check: "invoice_hash", outcome: "not_applicable", blocking: false, detail: na },
      { check: "signature", outcome: "not_applicable", blocking: false, detail: na },
      { check: "qr_code", outcome: "not_applicable", blocking: false, detail: na },
      { check: "signer", outcome: "not_applicable", blocking: false, detail: na },
    );
  }
  return { ok: true, document: { ...base, checks } };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function missingFacts(d: {
  readonly number: string;
  readonly issueDate: string;
  readonly currency: string;
  readonly supplier: ReceivedParty;
  readonly lines: readonly ReceivedLine[];
}): string[] {
  const missing: string[] = [];
  if (d.number.length === 0 || d.number.length > 200) missing.push("document_number");
  if (!DATE_RE.test(d.issueDate)) missing.push("issue_date");
  if (!/^[A-Z]{3}$/.test(d.currency)) missing.push("currency");
  if (d.supplier.taxId === null || d.supplier.taxId.length > 64) missing.push("supplier_tax_id");
  if (d.lines.length === 0) missing.push("lines");
  return missing;
}

function exactQuotient(a: Dec, b: Dec): string | null {
  if (b.units <= 0n) return null;
  // a / b at up to 6 extra places, accepted only when there is no remainder.
  for (let extra = 0; extra <= 6; extra++) {
    const num = a.units * 10n ** BigInt(b.scale + extra);
    const den = b.units * 10n ** BigInt(a.scale);
    if (num % den === 0n) return render({ units: num / den, scale: a.scale + extra });
  }
  return null;
}

function dec(text: string | null): Dec | null {
  return text === null ? null : parseDec(text);
}

const ZERO: Dec = { units: 0n, scale: 0 };

/**
 * EN 16931's document totals (BR-CO-10, -13, -14, -15, -16), each compared with both sides rounded half
 * away from zero to the currency's minor unit: a difference smaller than the smallest amount anyone
 * can pay is a rounding, and one at or above it is a document that does not add up.
 */
function ublTotalsCheck(
  lines: readonly ReceivedLine[],
  t: ReceivedTotals,
  subtotalTaxes: readonly (string | null)[],
  places: number,
): ReceivedEinvoiceCheck {
  const problems: string[] = [];
  const eq = (a: Dec, b: Dec): boolean => decEq(rescale(a, places), rescale(b, places));
  const lineExt = dec(t.lineExtension);
  const taxExcl = dec(t.taxExclusive);
  const tax = dec(t.tax);
  const taxIncl = dec(t.taxInclusive);
  const payable = dec(t.payable);
  for (const [name, v] of [
    ["LineExtensionAmount", lineExt],
    ["TaxExclusiveAmount", taxExcl],
    ["the VAT total", tax],
    ["TaxInclusiveAmount", taxIncl],
    ["PayableAmount", payable],
  ] as const) {
    if (v === null) problems.push(`${name} is not stated`);
  }
  let sum: Dec = ZERO;
  let readable = true;
  for (const l of lines) {
    const n = dec(l.netAmount);
    if (n === null) readable = false;
    else sum = add(sum, n);
  }
  if (!readable) problems.push("a line's net amount is not stated");
  else if (lineExt !== null && !eq(sum, lineExt))
    problems.push(
      `the lines sum to ${render(sum)} where LineExtensionAmount is ${render(lineExt)} (BR-CO-10)`,
    );
  if (lineExt !== null && taxExcl !== null) {
    const expected = add(sub(lineExt, dec(t.allowance) ?? ZERO), dec(t.charge) ?? ZERO);
    if (!eq(expected, taxExcl))
      problems.push(
        `TaxExclusiveAmount is ${render(taxExcl)} where the lines less allowances plus charges are ${render(expected)} (BR-CO-13)`,
      );
  }
  if (tax !== null && subtotalTaxes.length > 0) {
    let s: Dec = ZERO;
    let ok = true;
    for (const x of subtotalTaxes) {
      const d = dec(x);
      if (d === null) ok = false;
      else s = add(s, d);
    }
    if (ok && !eq(s, tax))
      problems.push(
        `the VAT breakdown sums to ${render(s)} where the VAT total is ${render(tax)} (BR-CO-14)`,
      );
  }
  if (taxExcl !== null && tax !== null && taxIncl !== null && !eq(add(taxExcl, tax), taxIncl)) {
    problems.push(
      `TaxInclusiveAmount is ${render(taxIncl)} where net plus VAT is ${render(add(taxExcl, tax))} (BR-CO-15)`,
    );
  }
  if (taxIncl !== null && payable !== null) {
    const expected = add(sub(taxIncl, dec(t.prepaid) ?? ZERO), dec(t.rounding) ?? ZERO);
    if (!eq(expected, payable))
      problems.push(
        `PayableAmount is ${render(payable)} where TaxInclusiveAmount less prepaid plus rounding is ${render(expected)} (BR-CO-16)`,
      );
  }
  return problems.length === 0
    ? { check: "totals", outcome: "passed", blocking: true, detail: null }
    : { check: "totals", outcome: "failed", blocking: true, detail: problems.join("; ") };
}

/** Each line's quantity × unit price against its net amount, within one unit at the net's scale. Reported only. */
function lineAmountsCheck(lines: readonly ReceivedLine[]): ReceivedEinvoiceCheck {
  const problems: string[] = [];
  let compared = 0;
  for (const l of lines) {
    const q = dec(l.quantity);
    const p = dec(l.unitPrice);
    const n = dec(l.netAmount);
    if (q === null || p === null || n === null) continue;
    compared += 1;
    const product = mul(q, p);
    const atScale = rescale(product, n.scale);
    const diff = atScale.units - n.units;
    if (diff > 1n || diff < -1n)
      problems.push(
        `line ${(l.index + 1).toString()}: ${render(q)} × ${render(p)} is ${render(product)} where the line states ${render(n)}`,
      );
  }
  if (compared === 0)
    return {
      check: "line_amounts",
      outcome: "not_checked",
      blocking: false,
      detail: "no line states its quantity, unit price and amount together",
    };
  return problems.length === 0
    ? { check: "line_amounts", outcome: "passed", blocking: false, detail: null }
    : {
        check: "line_amounts",
        outcome: "failed",
        blocking: false,
        detail: `${problems.join("; ")} (a line allowance or charge explains a difference; the document's totals are what is checked)`,
      };
}

// ── ZATCA's stamp ────────────────────────────────────────────────────────────────────────────────

/** The DER of the X.500 `UID` attribute type, which a ZATCA stamp certificate carries the VAT number under. */
const UID_OID = oid("0.9.2342.19200300.100.1.1");

/** The string value following the first `UID` attribute type in a certificate's DER, or null. */
function certificateUid(certDer: Uint8Array): string | null {
  const buf = Buffer.from(certDer);
  const at = buf.indexOf(Buffer.from(UID_OID));
  if (at < 0) return null;
  try {
    const { node } = readTlv(new Uint8Array(buf), at + UID_OID.length);
    if (![0x0c, 0x13, 0x16].includes(node.tag)) return null;
    return new TextDecoder().decode(node.content);
  } catch {
    return null;
  }
}

/**
 * ZATCA's own integrity: the invoice hash (XIS BR-KSA-26) recomputed over the document and compared
 * with the stamp's digest, the ECDSA signature over that hash under the stamp's certificate, the QR
 * code's tags against the document, and whether the certificate names the seller's VAT number.
 *
 * What is **not** checked, said in the result rather than implied: whether ZATCA's CA issued the
 * certificate. That needs ZATCA's certificate chain, which this platform does not hold offline; a
 * document stamped with a self-made certificate verifies here and would not at ZATCA.
 */
function zatcaChecks(
  original: XmlElement,
  doc: XmlElement,
  sellerVat: string | null,
  sellerName: string | null,
  totals: ReceivedTotals,
): ReceivedEinvoiceCheck[] {
  const out: ReceivedEinvoiceCheck[] = [];
  // The hash recipe removes three elements by their conventional qualified names (`ext:`, `cac:`), so
  // a document using other prefixes for those namespaces cannot be hashed by it faithfully.
  const scope = namespaceScopes(original).get(original);
  const prefixesStandard =
    scope?.get("cac") === UBL_CAC_NS &&
    scope.get("cbc") === UBL_CBC_NS &&
    (scope.get("ext") ?? UBL_EXT_NS) === UBL_EXT_NS;
  const signature = at(
    doc,
    "ext:UBLExtensions/ext:UBLExtension/ext:ExtensionContent/sig:UBLDocumentSignatures/sac:SignatureInformation/ds:Signature",
  );
  const qrRef =
    childElements(doc, "cac:AdditionalDocumentReference").find((r) => text(r, "cbc:ID") === "QR") ??
    null;
  const qrText = text(qrRef, "cac:Attachment/cbc:EmbeddedDocumentBinaryObject");

  let hash: string | null = null;
  if (!prefixesStandard) {
    out.push({
      check: "invoice_hash",
      outcome: "not_checked",
      blocking: true,
      detail:
        "the document binds the UBL namespaces to prefixes other than cac, cbc and ext, which ZATCA's hash recipe names",
    });
  } else {
    try {
      hash = zatcaInvoiceHash(original);
    } catch (err) {
      out.push({
        check: "invoice_hash",
        outcome: "failed",
        blocking: true,
        detail: `the hash could not be computed: ${errorText(err)}`,
      });
    }
  }
  const digest =
    signature === null
      ? null
      : (() => {
          const refs = childElements(at(signature, "ds:SignedInfo") ?? signature, "ds:Reference");
          const r =
            refs.find((x) => attr(x, "Id") === "invoiceSignedData") ??
            refs.find((x) => attr(x, "URI") === "") ??
            null;
          return text(r, "ds:DigestValue");
        })();
  if (hash !== null) {
    if (signature === null || digest === null) {
      out.push({
        check: "invoice_hash",
        outcome: "absent",
        blocking: true,
        detail: "the document carries no stamp, so its hash has nothing to be compared with",
      });
    } else {
      out.push(
        digest === hash
          ? { check: "invoice_hash", outcome: "passed", blocking: true, detail: null }
          : {
              check: "invoice_hash",
              outcome: "failed",
              blocking: true,
              detail:
                "the document's content does not match the hash its stamp signed — it was changed after signing",
            },
      );
    }
  }

  const certText =
    signature === null ? null : text(signature, "ds:KeyInfo/ds:X509Data/ds:X509Certificate");
  const sigValue = signature === null ? null : text(signature, "ds:SignatureValue");
  let certDer: Uint8Array | null = null;
  if (signature === null) {
    out.push({
      check: "signature",
      outcome: "absent",
      blocking: true,
      detail: "the document carries no cryptographic stamp",
    });
  } else if (certText === null || sigValue === null) {
    out.push({
      check: "signature",
      outcome: "failed",
      blocking: true,
      detail: "the stamp is missing its certificate or its signature value",
    });
  } else if (digest === null) {
    out.push({
      check: "signature",
      outcome: "failed",
      blocking: true,
      detail: "the stamp states no invoice digest to verify",
    });
  } else {
    try {
      const cert = readStampCertificate(certText);
      certDer = new Uint8Array(Buffer.from(cert.base64, "base64"));
      // Over the digest the stamp states: a document changed after signing fails the hash check above,
      // and a signature that does not verify over its own digest was not made by this certificate.
      const ok = verifyInvoiceHashSignature(digest, sigValue, cert.publicKey);
      out.push(
        ok
          ? {
              check: "signature",
              outcome: "passed",
              blocking: true,
              detail:
                "the signature verifies under the certificate the stamp carries; whether ZATCA issued that certificate is not checked offline",
            }
          : {
              check: "signature",
              outcome: "failed",
              blocking: true,
              detail: "the signature does not verify under the certificate the stamp carries",
            },
      );
    } catch (err) {
      out.push({
        check: "signature",
        outcome: "failed",
        blocking: true,
        detail: `the stamp's certificate or signature could not be read: ${errorText(err)}`,
      });
    }
  }

  if (qrText === null) {
    out.push({
      check: "qr_code",
      outcome: "absent",
      blocking: true,
      detail: "the document carries no QR code",
    });
  } else {
    try {
      const tlv = decodeZatcaQr(qrText);
      const tag = (n: number): string | null => {
        const v = tlv.get(n);
        return v === undefined ? null : new TextDecoder().decode(v);
      };
      const problems: string[] = [];
      if (tag(1) !== null && sellerName !== null && tag(1) !== sellerName)
        problems.push("the seller's name");
      if (tag(2) !== sellerVat) problems.push("the seller's VAT number");
      const tagDec = (n: number): Dec | null => dec(tag(n));
      const qrTotal = tagDec(4);
      const docTotal = dec(totals.taxInclusive);
      if (qrTotal === null || docTotal === null || !eq(qrTotal, docTotal))
        problems.push("the total with VAT");
      const qrVat = tagDec(5);
      const docVat = dec(totals.tax);
      if (qrVat === null || docVat === null || !eq(qrVat, docVat)) problems.push("the VAT total");
      if (digest !== null && tag(6) !== null && tag(6) !== digest)
        problems.push("the invoice hash");
      if (sigValue !== null && tag(7) !== null && tag(7) !== sigValue)
        problems.push("the signature");
      out.push(
        problems.length === 0
          ? { check: "qr_code", outcome: "passed", blocking: true, detail: null }
          : {
              check: "qr_code",
              outcome: "failed",
              blocking: true,
              detail: `the QR code states a different ${problems.join(", ")} than the document`,
            },
      );
    } catch (err) {
      out.push({
        check: "qr_code",
        outcome: "failed",
        blocking: true,
        detail: `the QR code could not be read: ${errorText(err)}`,
      });
    }
  }

  if (certDer === null) {
    out.push({
      check: "signer",
      outcome: signature === null ? "absent" : "not_checked",
      blocking: true,
      detail: "no readable stamp certificate",
    });
  } else {
    const uid = certificateUid(certDer);
    if (uid === null)
      out.push({
        check: "signer",
        outcome: "not_checked",
        blocking: true,
        detail: "the stamp certificate names no VAT number (UID) this reader can find",
      });
    else {
      out.push(
        uid === sellerVat
          ? {
              check: "signer",
              outcome: "passed",
              blocking: true,
              detail: "the stamp certificate names the seller's VAT number",
            }
          : {
              check: "signer",
              outcome: "failed",
              blocking: true,
              detail: "the stamp certificate names a different VAT number than the seller",
            },
      );
    }
  }
  return out;
}

// ── ETA (Egypt) ──────────────────────────────────────────────────────────────────────────────────

function readEta(body: string, contentSha256: string): ReceivedEinvoiceReading {
  let value: EtaJson;
  try {
    value = parseEtaJson(body);
  } catch (err) {
    return refuse("received_einvoice_unreadable", `the JSON could not be read: ${errorText(err)}`);
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (value as EtaObject).kind !== "object"
  ) {
    return refuse("received_einvoice_format_unknown", "the JSON is not an object");
  }
  const doc = value as EtaObject;
  const typeRaw = etaText(doc, "documentType");
  const issuer = etaMember(doc, "issuer");
  const receiver = etaMember(doc, "receiver");
  const linesRaw = etaMember(doc, "invoiceLines");
  if (
    typeRaw === null ||
    issuer === undefined ||
    receiver === undefined ||
    !Array.isArray(linesRaw)
  ) {
    return refuse(
      "received_einvoice_format_unknown",
      "the JSON is not an ETA document (documentType, issuer, receiver and invoiceLines)",
    );
  }
  const t = typeRaw.toUpperCase();
  if (t !== "I" && t !== "C" && t !== "D")
    return refuse(
      "received_einvoice_format_unknown",
      `ETA document type ${typeRaw} is not an invoice, credit note or debit note`,
    );
  const documentType: ReceivedEinvoiceDocumentType =
    t === "C" ? "credit_note" : t === "D" ? "debit_note" : "invoice";
  const lineList = linesRaw as readonly EtaJson[];
  if (lineList.length > RECEIVED_EINVOICE_LINE_CEILING) {
    return refuse(
      "received_einvoice_too_many_lines",
      `the document states ${lineList.length.toString()} lines; at most ${RECEIVED_EINVOICE_LINE_CEILING.toString()} are read`,
    );
  }
  const taxOf = (line: EtaJson, type: string): EtaJson | undefined => {
    const items = etaMember(line, "taxableItems");
    return Array.isArray(items)
      ? (items as readonly EtaJson[]).find((x) => etaText(x, "taxType") === type)
      : undefined;
  };
  const lines: ReceivedLine[] = lineList.map((line, index) => {
    const vat = taxOf(line, "T1");
    const wht = taxOf(line, "T4");
    const itemType = etaText(line, "itemType");
    return {
      index,
      description: etaText(line, "description"),
      quantity: etaText(line, "quantity"),
      unitPrice: etaText(etaMember(line, "unitValue"), "amountEGP"),
      netAmount: etaText(line, "netTotal"),
      taxCategory: vat !== undefined ? etaText(vat, "subType") : null,
      taxRate: vat !== undefined ? etaText(vat, "rate") : null,
      taxAmount: vat !== undefined ? etaText(vat, "amount") : null,
      withholdingAmount: wht !== undefined ? etaText(wht, "amount") : null,
      buyerItemId: null,
      sellerItemId: etaText(line, "internalCode"),
      standardItemId: itemType?.toUpperCase() === "GS1" ? etaText(line, "itemCode") : null,
    };
  });
  const taxTotals = etaMember(doc, "taxTotals");
  const totalsList = Array.isArray(taxTotals) ? (taxTotals as readonly EtaJson[]) : [];
  let added: Dec = ZERO;
  let withheld: Dec = ZERO;
  let anyTax = false;
  for (const tt of totalsList) {
    const a = dec(etaText(tt, "amount"));
    if (a === null) continue;
    anyTax = true;
    if (etaText(tt, "taxType") === "T4") withheld = add(withheld, a);
    else added = add(added, a);
  }
  const net = etaText(doc, "netAmount");
  const netDec = dec(net);
  const totals: ReceivedTotals = {
    lineExtension: net,
    allowance: etaText(doc, "extraDiscountAmount"),
    charge: null,
    taxExclusive: net,
    tax: anyTax ? render(added) : "0",
    taxInclusive: netDec !== null ? render(add(netDec, added)) : null,
    prepaid: null,
    rounding: null,
    payable: etaText(doc, "totalAmount"),
    withholding: anyTax ? render(withheld) : "0",
  };
  const dateTime = etaText(doc, "dateTimeIssued") ?? "";
  const refsRaw = etaMember(doc, "references");
  const references = Array.isArray(refsRaw)
    ? (refsRaw as readonly EtaJson[]).filter((r): r is string => typeof r === "string")
    : [];
  const base = {
    format: "eta" as const,
    documentType,
    typeCode: typeRaw,
    transactionCode: null,
    number: etaText(doc, "internalID") ?? "",
    uuid: etaText(doc, "uuid"),
    issueDate: dateTime.slice(0, 10),
    dueDate: null,
    // An ETA document states its amounts in EGP whatever the currency sold, so the bill is in EGP.
    currency: "EGP",
    supplier: {
      taxId: etaText(issuer, "id"),
      name: etaText(issuer, "name"),
      country: etaText(etaMember(issuer, "address"), "country"),
    },
    buyer: {
      taxId: etaText(receiver, "id"),
      name: etaText(receiver, "name"),
      country: etaText(etaMember(receiver, "address"), "country"),
    },
    references,
    lines,
    totals,
    contentSha256,
    mediaType: "application/json" as const,
  };
  const incomplete = missingFacts(base);
  if (incomplete.length > 0) {
    return refuse(
      "received_einvoice_incomplete",
      `the document does not state ${incomplete.join(", ")}`,
      incomplete,
    );
  }
  const checks: ReceivedEinvoiceCheck[] = [etaTotalsCheck(doc, lineList), lineAmountsCheck(lines)];
  checks.push(...etaSignatureChecks(doc, base.supplier.taxId));
  checks.push({
    check: "invoice_hash",
    outcome: "not_applicable",
    blocking: false,
    detail: "an ETA document is signed whole; there is no separate invoice hash",
  });
  checks.push({
    check: "qr_code",
    outcome: "not_applicable",
    blocking: false,
    detail: "an ETA document carries no QR code",
  });
  return { ok: true, document: { ...base, checks } };
}

/** ETA's arithmetic: the lines' net totals sum to `netAmount`, and `totalAmount` is the lines' totals less the extra discount. */
function etaTotalsCheck(doc: EtaObject, lines: readonly EtaJson[]): ReceivedEinvoiceCheck {
  const problems: string[] = [];
  let net: Dec = ZERO;
  let total: Dec = ZERO;
  for (const [i, line] of lines.entries()) {
    const n = dec(etaText(line, "netTotal"));
    const t = dec(etaText(line, "total"));
    if (n === null || t === null) {
      problems.push(`line ${(i + 1).toString()} does not state its net total and total`);
      continue;
    }
    net = add(net, n);
    total = add(total, t);
    let expected = n;
    const items = etaMember(line, "taxableItems");
    for (const item of Array.isArray(items) ? (items as readonly EtaJson[]) : []) {
      const a = dec(etaText(item, "amount")) ?? ZERO;
      expected = etaText(item, "taxType") === "T4" ? sub(expected, a) : add(expected, a);
    }
    if (!eq(rescale(expected, 5), rescale(t, 5)))
      problems.push(
        `line ${(i + 1).toString()}'s total is ${render(t)} where its net and taxes make ${render(expected)}`,
      );
  }
  const statedNet = dec(etaText(doc, "netAmount"));
  const statedTotal = dec(etaText(doc, "totalAmount"));
  if (statedNet === null) problems.push("netAmount is not stated");
  else if (!eq(rescale(net, 5), rescale(statedNet, 5)))
    problems.push(
      `the lines' net totals sum to ${render(net)} where netAmount is ${render(statedNet)}`,
    );
  if (statedTotal === null) problems.push("totalAmount is not stated");
  else {
    const expected = sub(total, dec(etaText(doc, "extraDiscountAmount")) ?? ZERO);
    if (!eq(rescale(expected, 5), rescale(statedTotal, 5)))
      problems.push(
        `totalAmount is ${render(statedTotal)} where the lines' totals less the extra discount make ${render(expected)}`,
      );
  }
  return problems.length === 0
    ? { check: "totals", outcome: "passed", blocking: true, detail: null }
    : { check: "totals", outcome: "failed", blocking: true, detail: problems.join("; ") };
}

/**
 * The issuer's CAdES-BES signature over the document's canonical form without its `signatures`
 * member (ADR-0545). An invalid signature refuses the bill. Whether the certificate names the issuer
 * is reported and does **not** refuse: ETA's own published sample is signed under a certificate naming
 * its *receiver*, so a mismatch is not by itself evidence of forgery, and ETA — which validated the
 * document — is the authority on its signer.
 */
function etaSignatureChecks(doc: EtaObject, issuerId: string | null): ReceivedEinvoiceCheck[] {
  const sig = etaIssuerSignature(doc);
  if (sig === null) {
    return [
      {
        check: "signature",
        outcome: "absent",
        blocking: true,
        detail: "the document carries no issuer signature",
      },
      { check: "signer", outcome: "absent", blocking: false, detail: "no signature, so no signer" },
    ];
  }
  let canonical: string;
  try {
    canonical = etaCanonical(etaWithout(doc, "signatures"));
  } catch (err) {
    return [
      {
        check: "signature",
        outcome: "failed",
        blocking: true,
        detail: `the document's canonical form could not be made: ${errorText(err)}`,
      },
      { check: "signer", outcome: "not_checked", blocking: false, detail: null },
    ];
  }
  const v = verifyEtaCades(sig, canonical);
  const signature: ReceivedEinvoiceCheck = v.valid
    ? {
        check: "signature",
        outcome: "passed",
        blocking: true,
        detail:
          "the signature verifies under the certificate it carries; the certificate's chain to an Egyptian CA is not checked offline",
      }
    : {
        check: "signature",
        outcome: "failed",
        blocking: true,
        detail: `the signature does not verify (${v.problems.join(", ")})`,
      };
  const signer: ReceivedEinvoiceCheck =
    v.registrationNumber === null
      ? {
          check: "signer",
          outcome: "not_checked",
          blocking: false,
          detail: "the signing certificate names no Egyptian registration number",
        }
      : v.registrationNumber === issuerId
        ? {
            check: "signer",
            outcome: "passed",
            blocking: false,
            detail: "the signing certificate names the issuer's registration number",
          }
        : {
            check: "signer",
            outcome: "failed",
            blocking: false,
            detail: `the signing certificate names registration number ${v.registrationNumber}, not the issuer's`,
          };
  return [signature, signer];
}
