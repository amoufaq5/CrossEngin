import {
  add,
  dec,
  eq,
  isNegative,
  parseDec,
  percentOf,
  render,
  renderTrimmed,
  rescale,
  type Dec,
} from "./decimal.js";
import { all, at, attr, childElements, el, leaf, textOf, type XmlElement } from "./xml.js";
import { UBL_CAC_NS, UBL_CBC_NS } from "./zatca-invoice.js";

/**
 * The UAE's e-invoice: Peppol PINT AE (billing v1.0.4 for the TRN-bearing invoice and credit note), the
 * UBL 2.1 document the Ministry of Finance's five-corner model carries between Accredited Service
 * Providers (ADR-0531). This platform is corner 1: it builds the document and hands it to the tenant's
 * ASP by API. Transport, Peppol envelope (SBDH), signing at the access point and reporting to the FTA
 * (corner 5) are the ASP's.
 *
 * The element order and the required elements follow the official PINT AE examples and Schematron
 * (`PINT-UBL-validation-preprocessed.xslt`, `PINT-jurisdiction-aligned-rules.xslt`, release
 * `peppol-pint-ae` 1.0.4). This package's test suite checks a builder output against those rules
 * through a Saxon run recorded in ADR-0531; `validatePintAeInvoice` here implements the subset a
 * tenant's data can violate, so the ERP can refuse before it sends rather than learning it from an ASP.
 */

export const PINT_AE_CUSTOMIZATION_ID = "urn:peppol:pint:billing-1@ae-1";
export const PINT_AE_PROFILE_ID = "urn:peppol:bis:billing";
/** IBT-023's execution identifier: `00000000` for a standard invoice; a summary or self-billed invoice uses another. */
export const PINT_AE_PROFILE_EXECUTION_ID = "00000000";
export const UBL_CREDIT_NOTE_NS = "urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2";
const UBL_INVOICE_NS = "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2";

/** The Peppol participant scheme for a UAE TIN (the guidelines: participant ID `0235:<TIN>`). */
export const PINT_AE_ENDPOINT_SCHEME = "0235";

/** UAE VAT categories as PINT AE uses them (UNCL5305 subset): standard, zero, exempt, reverse charge, out of scope. */
export const PINT_AE_VAT_CATEGORIES = ["S", "Z", "E", "AE", "O"] as const;
export type PintAeVatCategory = (typeof PINT_AE_VAT_CATEGORIES)[number];

/** Emirate codes for `CountrySubentity` (BTAE-? seller/buyer emirate), from the PINT AE code list. */
export const PINT_AE_EMIRATES = ["AUH", "DXB", "SHJ", "AJM", "UAQ", "RAK", "FUJ"] as const;

/**
 * The document type codes PINT AE 1.0.4 admits (rule `ibr-cl-01`, code lists `UNCL1001-inv` and
 * `UNCL1001-cn` of the release's resources): 380 (commercial invoice) and 480 (invoice out of scope of
 * tax) for an invoice; 381 (credit note) and 81 (credit note related to goods or services) for a credit
 * note. There is no debit note — no 383 — so a further charge in the UAE is an invoice (ADR-0550).
 */
export const PINT_AE_INVOICE_TYPE_CODES = ["380", "480"] as const;
export const PINT_AE_CREDIT_NOTE_TYPE_CODES = ["381", "81"] as const;

export const PINT_AE_DOCUMENT_TYPES = ["invoice", "credit_note"] as const;
export type PintAeDocumentType = (typeof PINT_AE_DOCUMENT_TYPES)[number];

export interface PintAeAddress {
  readonly street: string;
  readonly city: string;
  /** For a UAE address, one of `PINT_AE_EMIRATES`. */
  readonly emirate?: string;
  readonly country: string;
}

export interface PintAeParty {
  readonly name: string;
  /** The 15-digit TRN (IBT-031 / IBT-048). The TIN is its first ten digits. */
  readonly trn?: string;
  /** The trade licence number (BTAE-15 / BTAE-16), stated with scheme agency `TL`. */
  readonly tradeLicence?: string;
  readonly tradeLicenceAuthority?: string;
  readonly address: PintAeAddress;
  /**
   * The Peppol endpoint (IBT-034 / IBT-049). Defaults to `0235:<TIN>`. A buyer without a TRN uses one of
   * the FTA's predefined endpoints (`9900000098` etc.), which the guidelines assign per case.
   */
  readonly endpoint?: string;
}

export interface PintAeLine {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly quantity: string;
  readonly unitCode?: string;
  readonly unitPrice: string;
  readonly netAmount: string;
  /** `G` goods, `S` services (the PINT AE item type, BTAE-13, `CommodityCode`). */
  readonly itemType: "G" | "S";
  /**
   * For goods the HS code (IBT-158, `ItemClassificationCode listID="HS"`, rule ibr-184-ae); for services
   * the service accounting code (BTAE-17, `AdditionalItemIdentification schemeID="SAC"`, ibr-185-ae).
   */
  readonly classificationCode: string;
  readonly vat: {
    readonly category: PintAeVatCategory;
    readonly rate: string;
    readonly exemptionReason?: string;
  };
}

export interface PintAeInput {
  readonly type: PintAeDocumentType;
  readonly id: string;
  readonly uuid: string;
  readonly issueDate: string;
  /** `hh:mm:ss+04:00` (UAE time). */
  readonly issueTime?: string;
  readonly dueDate?: string;
  /** This platform states AED documents only; see ADR-0531's open questions. */
  readonly currency: string;
  readonly billingReference?: { readonly id: string; readonly issueDate: string };
  readonly reason?: string;
  /**
   * BTAE-03, the credit note reason (ibr-158-ae), from the PINT AE list `DL8.61.1.A`–`E` (Federal
   * Decree-Law No. 8 of 2017, Art. 61(1)) or `VD` (volume discount). Defaults to `DL8.61.1.C`, which the
   * guidelines name "consideration altered for any reason"; the other codes' meanings are not stated in
   * the documents this platform was built from (ADR-0531).
   */
  readonly creditReasonCode?: string;
  /**
   * BT-81. Defaults to `30` (credit transfer) when the seller has an IBAN — which then must be stated
   * (ibr-192-ae) — and to `1` (instrument not defined) otherwise.
   */
  readonly paymentMeansCode?: string;
  /** The seller's IBAN (IBT-084), stated for a credit transfer. */
  readonly sellerIban?: string;
  readonly seller: PintAeParty;
  readonly buyer: PintAeParty;
  readonly lines: readonly PintAeLine[];
}

export class PintAeInputRefused extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "PintAeInputRefused";
  }
}

const cbc = (
  name: string,
  value: string | null | undefined,
  attrs?: Readonly<Record<string, string | undefined>>,
) => leaf(`cbc:${name}`, value, attrs);
const amt = (name: string, d: Dec, cur: string): XmlElement =>
  el(`cbc:${name}`, { currencyID: cur }, render(rescale(d, 2)));

/** The TIN a TRN carries: its first ten digits (UAE e-invoicing guidelines, participant identifiers). */
export function tinFromTrn(trn: string): string {
  if (!/^\d{15}$/.test(trn))
    throw new PintAeInputRefused("trn_malformed", "a UAE TRN is 15 digits");
  return trn.slice(0, 10);
}

function endpointOf(p: PintAeParty, role: string): string {
  if (p.endpoint !== undefined) return p.endpoint;
  if (p.trn === undefined)
    throw new PintAeInputRefused(
      "endpoint_absent",
      `the ${role} has no TRN and no Peppol endpoint`,
    );
  return tinFromTrn(p.trn);
}

function lineNet(line: PintAeLine): Dec {
  const q = parseDec(line.quantity);
  const p = parseDec(line.unitPrice);
  const stated = parseDec(line.netAmount);
  if (q === null || p === null || stated === null)
    throw new PintAeInputRefused("line_amount_unreadable", `line ${line.id} is unreadable`);
  const computed = rescale({ units: q.units * p.units, scale: q.scale + p.scale }, 2);
  if (!eq(computed, rescale(stated, 2))) {
    throw new PintAeInputRefused(
      "line_amount_disagrees",
      `line ${line.id} states ${render(rescale(stated, 2))} where quantity × price is ${render(computed)}`,
    );
  }
  return computed;
}

export interface PintAeTotals {
  readonly lineExtension: Dec;
  readonly tax: Dec;
  readonly taxInclusive: Dec;
  readonly categories: readonly {
    readonly category: PintAeVatCategory;
    readonly rate: Dec;
    readonly reason: string | null;
    readonly taxable: Dec;
    readonly tax: Dec;
  }[];
}

export function computePintAeTotals(lines: readonly PintAeLine[]): PintAeTotals {
  const groups = new Map<
    string,
    { category: PintAeVatCategory; rate: Dec; reason: string | null; taxable: Dec }
  >();
  let lineExtension = dec(0);
  for (const line of lines) {
    const net = lineNet(line);
    lineExtension = add(lineExtension, net);
    const rate = parseDec(line.vat.rate);
    if (rate === null)
      throw new PintAeInputRefused(
        "vat_rate_unreadable",
        `line ${line.id} has an unreadable VAT rate`,
      );
    const key = `${line.vat.category}|${render(rescale(rate, 2))}`;
    const g = groups.get(key);
    if (g === undefined)
      groups.set(key, {
        category: line.vat.category,
        rate: rescale(rate, 2),
        reason: line.vat.exemptionReason ?? null,
        taxable: net,
      });
    else g.taxable = add(g.taxable, net);
  }
  let tax = dec(0);
  const categories = [...groups.values()].map((g) => {
    const t = percentOf(g.taxable, g.rate, 2);
    tax = add(tax, t);
    return { ...g, tax: t };
  });
  return { lineExtension, tax, taxInclusive: add(lineExtension, tax), categories };
}

function party(p: PintAeParty, role: string): XmlElement {
  return el(
    "cac:Party",
    null,
    el("cbc:EndpointID", { schemeID: PINT_AE_ENDPOINT_SCHEME }, endpointOf(p, role)),
    el(
      "cac:PostalAddress",
      null,
      cbc("StreetName", p.address.street),
      cbc("CityName", p.address.city),
      cbc("CountrySubentity", p.address.emirate),
      el("cac:Country", null, cbc("IdentificationCode", p.address.country)),
    ),
    p.trn !== undefined
      ? el(
          "cac:PartyTaxScheme",
          null,
          cbc("CompanyID", p.trn),
          el("cac:TaxScheme", null, cbc("ID", "VAT")),
        )
      : null,
    el(
      "cac:PartyLegalEntity",
      null,
      cbc("RegistrationName", p.name),
      p.tradeLicence !== undefined
        ? el(
            "cbc:CompanyID",
            {
              schemeAgencyID: "TL",
              schemeAgencyName: p.tradeLicenceAuthority ?? "Trade License issuing Authority",
            },
            p.tradeLicence,
          )
        : null,
    ),
  );
}

/** Builds the PINT AE document: `Invoice` (380) or `CreditNote` (381) as the type says. */
export function buildPintAeDocument(input: PintAeInput): {
  readonly document: XmlElement;
  readonly totals: PintAeTotals;
} {
  if (input.lines.length === 0)
    throw new PintAeInputRefused("no_lines", "a document needs at least one line");
  if (input.type === "credit_note" && input.billingReference === undefined) {
    throw new PintAeInputRefused(
      "billing_reference_absent",
      "a credit note must reference the invoice it credits",
    );
  }
  const totals = computePintAeTotals(input.lines);
  if (isNegative(totals.taxInclusive))
    throw new PintAeInputRefused("negative_amount", "document amounts must be positive");
  const cur = input.currency;
  const isCredit = input.type === "credit_note";
  const lineName = isCredit ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  const qtyName = isCredit ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity";
  const lines = input.lines.map((line) => {
    const net = lineNet(line);
    const rate = parseDec(line.vat.rate) ?? dec(0);
    const lineVat = percentOf(net, rate, 2);
    const unit = line.unitCode ?? "H87";
    const price = parseDec(line.unitPrice) ?? dec(0);
    return el(
      lineName,
      null,
      cbc("ID", line.id),
      el(qtyName, { unitCode: unit }, renderTrimmed(parseDec(line.quantity) ?? dec(0))),
      amt("LineExtensionAmount", net, cur),
      el(
        "cac:Item",
        null,
        cbc("Description", line.description ?? line.name),
        cbc("Name", line.name),
        line.itemType === "S"
          ? el(
              "cac:AdditionalItemIdentification",
              null,
              el("cbc:ID", { schemeID: "SAC" }, line.classificationCode),
            )
          : null,
        el(
          "cac:CommodityClassification",
          null,
          cbc("CommodityCode", line.itemType),
          line.itemType === "G"
            ? el("cbc:ItemClassificationCode", { listID: "HS" }, line.classificationCode)
            : null,
        ),
        el(
          "cac:ClassifiedTaxCategory",
          null,
          cbc("ID", line.vat.category),
          line.vat.category === "O" ? null : cbc("Percent", renderTrimmed(rate)),
          el("cac:TaxScheme", null, cbc("ID", "VAT")),
        ),
      ),
      el(
        "cac:Price",
        null,
        el("cbc:PriceAmount", { currencyID: cur }, renderTrimmed(price)),
        el("cbc:BaseQuantity", { unitCode: unit }, "1"),
        el(
          "cac:AllowanceCharge",
          null,
          cbc("ChargeIndicator", "false"),
          el("cbc:Amount", { currencyID: cur }, "0"),
          el("cbc:BaseAmount", { currencyID: cur }, renderTrimmed(price)),
        ),
      ),
      el(
        "cac:ItemPriceExtension",
        null,
        amt("Amount", add(net, lineVat), cur),
        el("cac:TaxTotal", null, amt("TaxAmount", lineVat, cur)),
      ),
    );
  });
  const document = el(
    isCredit ? "CreditNote" : "Invoice",
    {
      xmlns: isCredit ? UBL_CREDIT_NOTE_NS : UBL_INVOICE_NS,
      "xmlns:cac": UBL_CAC_NS,
      "xmlns:cbc": UBL_CBC_NS,
    },
    cbc("CustomizationID", PINT_AE_CUSTOMIZATION_ID),
    cbc("ProfileID", PINT_AE_PROFILE_ID),
    cbc("ProfileExecutionID", PINT_AE_PROFILE_EXECUTION_ID),
    cbc("ID", input.id),
    cbc("UUID", input.uuid),
    cbc("IssueDate", input.issueDate),
    cbc("IssueTime", input.issueTime),
    isCredit ? null : cbc("DueDate", input.dueDate),
    cbc(isCredit ? "CreditNoteTypeCode" : "InvoiceTypeCode", isCredit ? "381" : "380"),
    cbc("Note", input.reason),
    cbc("DocumentCurrencyCode", cur),
    isCredit
      ? el(
          "cac:DiscrepancyResponse",
          null,
          cbc("ResponseCode", input.creditReasonCode ?? "DL8.61.1.C"),
        )
      : null,
    input.billingReference !== undefined
      ? el(
          "cac:BillingReference",
          null,
          el(
            "cac:InvoiceDocumentReference",
            null,
            cbc("ID", input.billingReference.id),
            cbc("IssueDate", input.billingReference.issueDate),
          ),
        )
      : null,
    el("cac:AccountingSupplierParty", null, party(input.seller, "seller")),
    el("cac:AccountingCustomerParty", null, party(input.buyer, "buyer")),
    el(
      "cac:PaymentMeans",
      null,
      cbc(
        "PaymentMeansCode",
        input.paymentMeansCode ?? (input.sellerIban !== undefined ? "30" : "1"),
      ),
      input.sellerIban !== undefined
        ? el(
            "cac:PayeeFinancialAccount",
            null,
            el("cbc:ID", { schemeID: "IBAN" }, input.sellerIban),
          )
        : null,
    ),
    isCredit && input.dueDate !== undefined
      ? el("cac:PaymentTerms", null, cbc("Note", `Due ${input.dueDate}`))
      : null,
    el(
      "cac:TaxTotal",
      null,
      amt("TaxAmount", totals.tax, cur),
      cbc("TaxIncludedIndicator", "false"),
      ...totals.categories.map((c) =>
        el(
          "cac:TaxSubtotal",
          null,
          amt("TaxableAmount", c.taxable, cur),
          amt("TaxAmount", c.tax, cur),
          el(
            "cac:TaxCategory",
            null,
            cbc("ID", c.category),
            c.category === "O" ? null : cbc("Percent", renderTrimmed(c.rate)),
            ["E", "O", "AE"].includes(c.category)
              ? cbc("TaxExemptionReason", c.reason ?? defaultReason(c.category))
              : null,
            el("cac:TaxScheme", null, cbc("ID", "VAT")),
          ),
        ),
      ),
    ),
    el(
      "cac:LegalMonetaryTotal",
      null,
      amt("LineExtensionAmount", totals.lineExtension, cur),
      amt("TaxExclusiveAmount", totals.lineExtension, cur),
      amt("TaxInclusiveAmount", totals.taxInclusive, cur),
      amt("PayableAmount", totals.taxInclusive, cur),
    ),
    ...lines,
  );
  return { document, totals };
}

function defaultReason(category: PintAeVatCategory): string {
  return category === "E"
    ? "Exempt supply"
    : category === "AE"
      ? "Reverse charge"
      : "Not subject to VAT";
}

export interface PintAeFinding {
  readonly rule: string;
  readonly message: string;
}

/**
 * The PINT AE rules this platform checks before sending, a subset of the official Schematron named by
 * its identifiers (`ibr-*` the international PINT rules, `aligned-ibrp-*` the UAE-aligned ones). The
 * ASP runs the full set; this exists so a tenant's missing TRN or emirate is refused in the ERP.
 */
export function validatePintAeDocument(doc: XmlElement): readonly PintAeFinding[] {
  const f: PintAeFinding[] = [];
  const fail = (rule: string, message: string): void => void f.push({ rule, message });
  const isCredit = doc.name === "CreditNote";
  if (doc.name !== "Invoice" && !isCredit)
    fail("ibr-structure", "the root must be a UBL Invoice or CreditNote");
  const t = (p: string): string | null => textOf(at(doc, p))?.trim() ?? null;
  if (t("cbc:CustomizationID") !== PINT_AE_CUSTOMIZATION_ID)
    fail("ibr-001", "CustomizationID must be the PINT AE billing identifier");
  if (t("cbc:ProfileID") !== PINT_AE_PROFILE_ID)
    fail("ibr-002", "ProfileID must be urn:peppol:bis:billing");
  if (t("cbc:ID") === null) fail("ibr-003", "the document number (IBT-001) is required");
  if (t("cbc:IssueDate") === null || !/^\d{4}-\d{2}-\d{2}$/.test(t("cbc:IssueDate") ?? ""))
    fail("ibr-004", "IssueDate (IBT-002) must be YYYY-MM-DD");
  if (t("cbc:UUID") === null) fail("aligned-ibrp-uuid", "the document UUID (BTAE-07) is required");
  const type = t(isCredit ? "cbc:CreditNoteTypeCode" : "cbc:InvoiceTypeCode");
  if (type !== (isCredit ? "381" : "380"))
    fail("ibr-005", "the document type code must be 380 (invoice) or 381 (credit note)");
  if (isCredit) {
    const reason = t("cac:DiscrepancyResponse/cbc:ResponseCode");
    if (reason === null) fail("ibr-158-ae", "a credit note must state its reason code (BTAE-03)");
    else if (!/^(DL8\.61\.1\.[A-E]|VD)$/.test(reason))
      fail("ibr-158-ae", "the credit note reason code is not on the PINT AE list");
    if (reason !== "VD" && t("cac:BillingReference/cac:InvoiceDocumentReference/cbc:ID") === null) {
      fail("ibr-055-ae", "a credit note must reference the invoice it credits (IBG-03)");
    }
  }
  if (
    t("cac:PaymentMeans/cbc:PaymentMeansCode") === "30" &&
    t("cac:PaymentMeans/cac:PayeeFinancialAccount/cbc:ID") === null
  ) {
    fail("ibr-192-ae", "a credit transfer must state the payee account (IBT-084)");
  }
  for (const role of ["AccountingSupplierParty", "AccountingCustomerParty"] as const) {
    const p = at(doc, `cac:${role}/cac:Party`);
    const name = role === "AccountingSupplierParty" ? "seller" : "buyer";
    const endpoint = at(p, "cbc:EndpointID");
    if (endpoint === null || attr(endpoint, "schemeID") !== PINT_AE_ENDPOINT_SCHEME)
      fail("ibr-endpoint", `the ${name} endpoint must use scheme 0235`);
    if (textOf(at(p, "cac:PartyLegalEntity/cbc:RegistrationName")) === null)
      fail("ibr-name", `the ${name} legal name is required`);
    const country = textOf(at(p, "cac:PostalAddress/cac:Country/cbc:IdentificationCode"));
    if (country === null) fail("ibr-country", `the ${name} country is required`);
    if (
      country === "AE" &&
      !(PINT_AE_EMIRATES as readonly string[]).includes(
        textOf(at(p, "cac:PostalAddress/cbc:CountrySubentity")) ?? "",
      )
    ) {
      fail(
        "aligned-ibrp-emirate",
        `the ${name}'s emirate must be one of ${PINT_AE_EMIRATES.join(", ")}`,
      );
    }
    const trn = textOf(at(p, "cac:PartyTaxScheme/cbc:CompanyID"));
    if (name === "seller" && trn === null)
      fail("aligned-ibrp-trn", "the seller's TRN (IBT-031) is required on a tax invoice");
    if (trn !== null && !/^\d{15}$/.test(trn))
      fail("aligned-ibrp-trn", `the ${name}'s TRN must be 15 digits`);
  }
  // Totals.
  const cur = t("cbc:DocumentCurrencyCode");
  const lineName = isCredit ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  let sum = dec(0);
  for (const line of childElements(doc, lineName)) {
    const n = parseDec(textOf(at(line, "cbc:LineExtensionAmount")));
    if (n !== null) sum = add(sum, n);
    const itemType = textOf(at(line, "cac:Item/cac:CommodityClassification/cbc:CommodityCode"));
    if (itemType === null)
      fail(
        "ibr-183-ae",
        "each line must state whether it is goods or services (CommodityCode G or S)",
      );
    if (textOf(at(line, "cac:Item/cbc:Description")) === null)
      fail("ibr-125-ae", "each line's item must have a description");
    if (
      itemType === "G" &&
      textOf(at(line, "cac:Item/cac:CommodityClassification/cbc:ItemClassificationCode")) === null
    ) {
      fail("ibr-184-ae", "a goods line must state its HS code");
    }
    if (
      itemType === "S" &&
      textOf(at(line, "cac:Item/cac:AdditionalItemIdentification/cbc:ID")) === null
    ) {
      fail("ibr-185-ae", "a services line must state its service accounting code");
    }
  }
  const total = (p: string): Dec | null =>
    parseDec(textOf(at(doc, `cac:LegalMonetaryTotal/cbc:${p}`)));
  const ext = total("LineExtensionAmount");
  if (ext === null || !eq(ext, sum))
    fail("ibr-co-10", "LineExtensionAmount must equal the sum of line net amounts");
  const tax = parseDec(textOf(at(doc, "cac:TaxTotal/cbc:TaxAmount")));
  let catSum = dec(0);
  for (const st of all(doc, "cac:TaxTotal/cac:TaxSubtotal")) {
    const ta = parseDec(textOf(at(st, "cbc:TaxableAmount")));
    const tx = parseDec(textOf(at(st, "cbc:TaxAmount")));
    const pct = parseDec(textOf(at(st, "cac:TaxCategory/cbc:Percent")) ?? "0");
    if (ta !== null && tx !== null && pct !== null && !eq(percentOf(ta, pct, 2), rescale(tx, 2))) {
      fail("ibr-co-17", "a VAT breakdown's tax amount must equal its taxable amount × rate / 100");
    }
    if (tx !== null) catSum = add(catSum, tx);
  }
  if (tax === null || !eq(tax, catSum))
    fail("ibr-co-14", "the VAT total must equal the sum of the breakdown amounts");
  const incl = total("TaxInclusiveAmount");
  if (ext !== null && tax !== null && incl !== null && !eq(incl, add(ext, tax)))
    fail("ibr-co-15", "TaxInclusiveAmount must equal the net total plus VAT");
  for (const a of all(doc, "cac:LegalMonetaryTotal/cbc:PayableAmount")) {
    if (attr(a, "currencyID") !== cur)
      fail("ibr-currency", "amounts must be in the document currency");
  }
  return f;
}
