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
import { el, leaf, type XmlElement } from "./xml.js";

/**
 * ZATCA (FATOORA) Phase 2 invoices: the UBL 2.1 document, built from the facts the ERP holds.
 *
 * Sources, each cited where it decides something below:
 *  - **XIS** — ZATCA, *Electronic Invoice XML Implementation Standard*, v1.2, 2023-05-19
 *    (zatca.gov.sa …/20230519_ZATCA_Electronic_Invoice_XML_Implementation_Standard_ vF.pdf).
 *  - **SFIS** — ZATCA, *Electronic Invoice Security Features Implementation Standards*, v1.1
 *    (…/20220624_ZATCA_Electronic_Invoice_Security_Features_Implementation_Standards.pdf).
 *  - **DTG** — ZATCA, *E-Invoicing Detailed Technical Guideline* (…/E-invoicing-Detailed-Technical-Guideline.pdf).
 *
 * The builder **computes** the document's VAT and totals by the XIS rules (§9–10: VAT per category on
 * the document level, rounded half-up to two decimals) rather than copying the ERP's, and returns
 * both so the caller can refuse an invoice whose posted figures disagree with what the e-invoice
 * would state. An e-invoice that silently restated the ledger's numbers differently would be a tax
 * document disagreeing with the books.
 */

export const UBL_INVOICE_NS = "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2";
export const UBL_CAC_NS =
  "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2";
export const UBL_CBC_NS = "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2";
export const UBL_EXT_NS =
  "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2";

/** XIS §5.2: the two subtypes of KSA-2, positions 1–2. Standard = B2B (cleared), simplified = B2C (reported). */
export const ZATCA_INVOICE_KINDS = ["standard", "simplified"] as const;
export type ZatcaInvoiceKind = (typeof ZATCA_INVOICE_KINDS)[number];

export const ZATCA_KIND_SUBTYPE: Readonly<Record<ZatcaInvoiceKind, string>> = {
  standard: "01",
  simplified: "02",
};

/** XIS §11.2.1: the document types this platform issues (prepayment, 386, is not issued). */
export const ZATCA_DOCUMENT_TYPES = ["invoice", "debit_note", "credit_note"] as const;
export type ZatcaDocumentType = (typeof ZATCA_DOCUMENT_TYPES)[number];

export const ZATCA_TYPE_CODE: Readonly<Record<ZatcaDocumentType, string>> = {
  invoice: "388",
  debit_note: "383",
  credit_note: "381",
};

/** XIS §11.2.4: VAT category codes (UN/CEFACT 5305 subset) accepted in KSA. */
export const ZATCA_VAT_CATEGORIES = ["S", "Z", "E", "O"] as const;
export type ZatcaVatCategory = (typeof ZATCA_VAT_CATEGORIES)[number];

/**
 * XIS §11.2.4: the exemption (or exception) reason codes, by the category they may accompany, with
 * the English text the document carries in `TaxExemptionReason` (BR-KSA-83). `VATEX-SA-OOS`'s text is
 * free and supplied by the taxpayer.
 */
export const ZATCA_EXEMPTION_REASONS: Readonly<
  Record<string, { readonly category: ZatcaVatCategory; readonly text: string | null }>
> = {
  "VATEX-SA-29": {
    category: "E",
    text: "Financial services mentioned in Article 29 of the VAT Regulations",
  },
  "VATEX-SA-29-7": {
    category: "E",
    text: "Life insurance services mentioned in Article 29 of the VAT Regulations",
  },
  "VATEX-SA-30": {
    category: "E",
    text: "Real estate transactions mentioned in Article 30 of the VAT Regulations",
  },
  "VATEX-SA-32": { category: "Z", text: "Export of goods" },
  "VATEX-SA-33": { category: "Z", text: "Export of services" },
  "VATEX-SA-34-1": { category: "Z", text: "The international transport of Goods" },
  "VATEX-SA-34-2": { category: "Z", text: "international transport of passengers" },
  "VATEX-SA-34-3": {
    category: "Z",
    text: "services directly connected and incidental to a Supply of international passenger transport",
  },
  "VATEX-SA-34-4": { category: "Z", text: "Supply of a qualifying means of transport" },
  "VATEX-SA-34-5": {
    category: "Z",
    text: "Any services relating to Goods or passenger transportation, as defined in article twenty five of these Regulations",
  },
  "VATEX-SA-35": { category: "Z", text: "Medicines and medical equipment" },
  "VATEX-SA-36": { category: "Z", text: "Qualifying metals" },
  "VATEX-SA-EDU": { category: "Z", text: "Private education to citizen" },
  "VATEX-SA-HEA": { category: "Z", text: "Private healthcare to citizen" },
  "VATEX-SA-MLTRY": { category: "Z", text: "supply of qualified military goods" },
  "VATEX-SA-OOS": { category: "O", text: null },
};

/** XIS BR-KSA-08: seller identification schemes, in the order the standard says to prefer them. */
export const ZATCA_SELLER_ID_SCHEMES = ["CRN", "MOM", "MLS", "700", "SAG", "OTH"] as const;
/** XIS BR-KSA-14: buyer identification schemes. */
export const ZATCA_BUYER_ID_SCHEMES = [
  "TIN",
  "CRN",
  "MOM",
  "MLS",
  "700",
  "SAG",
  "NAT",
  "GCC",
  "IQA",
  "PAS",
  "OTH",
] as const;

/**
 * XIS BR-KSA-26: the previous-invoice hash for the first document an EGS unit issues — the base64 of
 * the *hex text* of SHA-256("0"), exactly as the standard prints it. It is not the base64 of the raw
 * digest; the standard's own constant is quoted rather than recomputed so a reader can check it.
 */
export const ZATCA_FIRST_PREVIOUS_INVOICE_HASH =
  "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==";

export interface ZatcaAddress {
  readonly street: string;
  /** XIS BR-KSA-37: four digits for the seller. */
  readonly buildingNumber: string;
  /** XIS KSA-3 / KSA-4: the district (`CitySubdivisionName`). */
  readonly district: string;
  readonly city: string;
  /** XIS BR-KSA-66/67: five digits in Saudi Arabia. */
  readonly postalCode: string;
  /** ISO 3166-1 alpha-2. */
  readonly country: string;
  readonly additionalStreet?: string;
}

export interface ZatcaPartyId {
  readonly scheme: string;
  readonly id: string;
}

export interface ZatcaSeller {
  readonly name: string;
  /** BT-31: 15 digits, first and last `3` (BR-KSA-40). */
  readonly vatNumber: string;
  /** BT-29: one identification with a BR-KSA-08 scheme. */
  readonly identification: ZatcaPartyId;
  readonly address: ZatcaAddress;
}

export interface ZatcaBuyer {
  readonly name?: string;
  readonly vatNumber?: string;
  readonly identification?: ZatcaPartyId;
  readonly address?: Partial<ZatcaAddress> & { readonly country: string };
}

export interface ZatcaLineVat {
  readonly category: ZatcaVatCategory;
  /** Percent, e.g. `"15"`. Zero for Z, E and O (BR-KSA-11, BR-Z, BR-E). */
  readonly rate: string;
  readonly exemptionCode?: string;
  /** Required for `VATEX-SA-OOS`, whose text is the taxpayer's. */
  readonly exemptionText?: string;
}

export interface ZatcaLine {
  readonly id: string;
  readonly name: string;
  readonly quantity: string;
  /** UN/ECE Rec 20; `PCE` (piece) when the ERP records none. */
  readonly unitCode?: string;
  readonly unitPrice: string;
  /**
   * The line's net amount as the ERP states it. The builder computes quantity × price rounded to two
   * decimals and refuses a line whose stated amount differs — the e-invoice and the line must agree.
   */
  readonly netAmount: string;
  readonly vat: ZatcaLineVat;
}

export interface ZatcaInvoiceInput {
  readonly kind: ZatcaInvoiceKind;
  readonly type: ZatcaDocumentType;
  /** BT-1: the invoice number. */
  readonly id: string;
  /** KSA-1. */
  readonly uuid: string;
  /** BT-2, `YYYY-MM-DD`. */
  readonly issueDate: string;
  /** KSA-25, `hh:mm:ss` in Arabia Standard Time (BR-KSA-70). */
  readonly issueTime: string;
  /** KSA-5, the supply date; mandatory on a standard tax invoice (BR-KSA-15). */
  readonly supplyDate?: string;
  /** BT-5. This platform states SAR invoices only; see the open questions of ADR-0530. */
  readonly currency: string;
  /** KSA-16: the invoice counter value, the EGS unit's sequence. */
  readonly icv: number;
  /** KSA-13: the previous document's hash, base64. */
  readonly previousInvoiceHash: string;
  /** BT-25: the invoice a credit or debit note adjusts (BR-KSA-56). */
  readonly billingReference?: string;
  /** KSA-10: why a credit or debit note was issued (BR-KSA-17). */
  readonly reason?: string;
  /** BT-81: UNTDID 4461; `10` (cash) when the ERP records none. */
  readonly paymentMeansCode?: string;
  readonly seller: ZatcaSeller;
  readonly buyer: ZatcaBuyer;
  readonly lines: readonly ZatcaLine[];
}

export interface ZatcaCategoryTotal {
  readonly category: ZatcaVatCategory;
  readonly rate: Dec;
  readonly exemptionCode: string | null;
  readonly exemptionText: string | null;
  readonly taxable: Dec;
  readonly tax: Dec;
}

export interface ZatcaTotals {
  readonly lineExtension: Dec;
  readonly taxExclusive: Dec;
  readonly tax: Dec;
  readonly taxInclusive: Dec;
  readonly payable: Dec;
  readonly categories: readonly ZatcaCategoryTotal[];
}

/** An input that cannot become a compliant document, named by the field and never by a value. */
export class ZatcaInputRefused extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "ZatcaInputRefused";
  }
}

const cbc = (
  name: string,
  value: string | null | undefined,
  attrs?: Readonly<Record<string, string | undefined>>,
) => leaf(`cbc:${name}`, value, attrs);

function amount(name: string, d: Dec, currency: string): XmlElement {
  return el(`cbc:${name}`, { currencyID: currency }, render(rescale(d, 2)));
}

/** KSA-2 (`InvoiceTypeCode/@name`): `NNPNESB` — subtype, then third-party, nominal, export, summary, self-billed. */
export function zatcaTransactionCode(kind: ZatcaInvoiceKind): string {
  return `${ZATCA_KIND_SUBTYPE[kind]}00000`;
}

function lineNet(line: ZatcaLine): Dec {
  const q = parseDec(line.quantity);
  const p = parseDec(line.unitPrice);
  if (q === null || p === null)
    throw new ZatcaInputRefused(
      "line_amount_unreadable",
      `line ${line.id} has an unreadable quantity or price`,
    );
  const computed = rescale({ units: q.units * p.units, scale: q.scale + p.scale }, 2);
  const stated = parseDec(line.netAmount);
  if (stated === null)
    throw new ZatcaInputRefused(
      "line_amount_unreadable",
      `line ${line.id} has an unreadable net amount`,
    );
  if (!eq(computed, rescale(stated, 2))) {
    throw new ZatcaInputRefused(
      "line_amount_disagrees",
      `line ${line.id} states a net amount of ${render(rescale(stated, 2))} where quantity × price is ${render(computed)}`,
    );
  }
  return computed;
}

/**
 * The document's VAT breakdown and totals by XIS §9–10: each line's net rounded to two decimals, a
 * category's VAT computed once on the category's taxable total (BR-CO-17, and §10 "VAT category tax
 * amount shall be rounded on document level and not as a summation of rounded Invoice line VAT
 * amounts"). No allowances, charges or prepayments: the ERP records none on an invoice.
 */
export function computeZatcaTotals(lines: readonly ZatcaLine[]): ZatcaTotals {
  const groups = new Map<string, { cat: ZatcaCategoryTotal; taxable: Dec }>();
  let lineExtension = dec(0);
  for (const line of lines) {
    const net = lineNet(line);
    lineExtension = add(lineExtension, net);
    const rate = parseDec(line.vat.rate);
    if (rate === null)
      throw new ZatcaInputRefused(
        "vat_rate_unreadable",
        `line ${line.id} has an unreadable VAT rate`,
      );
    const code = line.vat.exemptionCode ?? null;
    const key = `${line.vat.category}|${render(rescale(rate, 2))}|${code ?? ""}`;
    const existing = groups.get(key);
    const text =
      code === null
        ? null
        : (ZATCA_EXEMPTION_REASONS[code]?.text ?? line.vat.exemptionText ?? null);
    if (existing === undefined) {
      groups.set(key, {
        taxable: net,
        cat: {
          category: line.vat.category,
          rate: rescale(rate, 2),
          exemptionCode: code,
          exemptionText: text,
          taxable: net,
          tax: dec(0),
        },
      });
    } else {
      existing.taxable = add(existing.taxable, net);
    }
  }
  const categories: ZatcaCategoryTotal[] = [];
  let tax = dec(0);
  for (const { cat, taxable } of groups.values()) {
    const t = percentOf(taxable, cat.rate, 2);
    tax = add(tax, t);
    categories.push({ ...cat, taxable, tax: t });
  }
  const taxInclusive = add(lineExtension, tax);
  return {
    lineExtension,
    taxExclusive: lineExtension,
    tax,
    taxInclusive,
    payable: taxInclusive,
    categories,
  };
}

function address(a: Partial<ZatcaAddress> & { readonly country: string }): XmlElement {
  return el(
    "cac:PostalAddress",
    null,
    cbc("StreetName", a.street),
    cbc("AdditionalStreetName", a.additionalStreet),
    cbc("BuildingNumber", a.buildingNumber),
    cbc("CitySubdivisionName", a.district),
    cbc("CityName", a.city),
    cbc("PostalZone", a.postalCode),
    el("cac:Country", null, cbc("IdentificationCode", a.country)),
  );
}

function taxScheme(): XmlElement {
  return el("cac:TaxScheme", null, cbc("ID", "VAT"));
}

/**
 * The unsigned document: everything but the UBL extensions (the stamp), the `cac:Signature` marker and
 * the QR reference, which are exactly the three parts the invoice hash excludes (XIS BR-KSA-26).
 * `signZatcaInvoice` adds them.
 */
export function buildZatcaInvoice(input: ZatcaInvoiceInput): {
  readonly document: XmlElement;
  readonly totals: ZatcaTotals;
} {
  if (input.lines.length === 0)
    throw new ZatcaInputRefused("no_lines", "an invoice needs at least one line");
  const totals = computeZatcaTotals(input.lines);
  for (const c of [totals.lineExtension, totals.tax, totals.taxInclusive]) {
    if (isNegative(c))
      throw new ZatcaInputRefused(
        "negative_amount",
        "document amounts must be positive (BR-KSA-F-04)",
      );
  }
  const cur = input.currency;
  const isNote = input.type !== "invoice";
  const buyer = input.buyer;

  const lines = input.lines.map((line) => {
    const net = lineNet(line);
    const rate = parseDec(line.vat.rate) ?? dec(0);
    const lineVat = percentOf(net, rate, 2);
    return el(
      "cac:InvoiceLine",
      null,
      cbc("ID", line.id),
      el(
        "cbc:InvoicedQuantity",
        { unitCode: line.unitCode ?? "PCE" },
        renderTrimmed(parseDec(line.quantity) ?? dec(0)),
      ),
      amount("LineExtensionAmount", net, cur),
      el(
        "cac:TaxTotal",
        null,
        amount("TaxAmount", lineVat, cur),
        amount("RoundingAmount", add(net, lineVat), cur),
      ),
      el(
        "cac:Item",
        null,
        cbc("Name", line.name),
        el(
          "cac:ClassifiedTaxCategory",
          null,
          cbc("ID", line.vat.category),
          cbc("Percent", render(rescale(rate, 2))),
          taxScheme(),
        ),
      ),
      el(
        "cac:Price",
        null,
        el(
          "cbc:PriceAmount",
          { currencyID: cur },
          renderTrimmed(parseDec(line.unitPrice) ?? dec(0)),
        ),
      ),
    );
  });

  const document = el(
    "Invoice",
    {
      xmlns: UBL_INVOICE_NS,
      "xmlns:cac": UBL_CAC_NS,
      "xmlns:cbc": UBL_CBC_NS,
      "xmlns:ext": UBL_EXT_NS,
    },
    cbc("ProfileID", "reporting:1.0"),
    cbc("ID", input.id),
    cbc("UUID", input.uuid),
    cbc("IssueDate", input.issueDate),
    cbc("IssueTime", input.issueTime),
    el(
      "cbc:InvoiceTypeCode",
      { name: zatcaTransactionCode(input.kind) },
      ZATCA_TYPE_CODE[input.type],
    ),
    cbc("DocumentCurrencyCode", cur),
    cbc("TaxCurrencyCode", "SAR"),
    isNote && input.billingReference !== undefined
      ? el(
          "cac:BillingReference",
          null,
          el("cac:InvoiceDocumentReference", null, cbc("ID", input.billingReference)),
        )
      : null,
    el("cac:AdditionalDocumentReference", null, cbc("ID", "ICV"), cbc("UUID", String(input.icv))),
    el(
      "cac:AdditionalDocumentReference",
      null,
      cbc("ID", "PIH"),
      el(
        "cac:Attachment",
        null,
        el(
          "cbc:EmbeddedDocumentBinaryObject",
          { mimeCode: "text/plain" },
          input.previousInvoiceHash,
        ),
      ),
    ),
    el(
      "cac:AccountingSupplierParty",
      null,
      el(
        "cac:Party",
        null,
        el(
          "cac:PartyIdentification",
          null,
          el(
            "cbc:ID",
            { schemeID: input.seller.identification.scheme },
            input.seller.identification.id,
          ),
        ),
        address(input.seller.address),
        el("cac:PartyTaxScheme", null, cbc("CompanyID", input.seller.vatNumber), taxScheme()),
        el("cac:PartyLegalEntity", null, cbc("RegistrationName", input.seller.name)),
      ),
    ),
    el(
      "cac:AccountingCustomerParty",
      null,
      el(
        "cac:Party",
        null,
        buyer.identification !== undefined
          ? el(
              "cac:PartyIdentification",
              null,
              el("cbc:ID", { schemeID: buyer.identification.scheme }, buyer.identification.id),
            )
          : null,
        buyer.address !== undefined ? address(buyer.address) : null,
        buyer.vatNumber !== undefined
          ? el("cac:PartyTaxScheme", null, cbc("CompanyID", buyer.vatNumber), taxScheme())
          : null,
        buyer.name !== undefined
          ? el("cac:PartyLegalEntity", null, cbc("RegistrationName", buyer.name))
          : null,
        // A simplified invoice to an anonymous consumer names no buyer, while UBL 2.1 requires the
        // party element and BR-KSA-F-03 forbids it empty: the tax scheme alone is the least the party
        // can say. Unverified against ZATCA's samples (ADR-0530, open questions).
        buyer.identification === undefined &&
          buyer.address === undefined &&
          buyer.vatNumber === undefined &&
          buyer.name === undefined
          ? el("cac:PartyTaxScheme", null, taxScheme())
          : null,
      ),
    ),
    input.supplyDate !== undefined
      ? el("cac:Delivery", null, cbc("ActualDeliveryDate", input.supplyDate))
      : null,
    el(
      "cac:PaymentMeans",
      null,
      cbc("PaymentMeansCode", input.paymentMeansCode ?? "10"),
      isNote ? cbc("InstructionNote", input.reason) : null,
    ),
    // BT-111, the VAT total in the tax currency, then BT-110 with the breakdown. With the document in
    // SAR the two state one figure (BR-KSA-68 makes the tax currency mandatory).
    el("cac:TaxTotal", null, amount("TaxAmount", totals.tax, "SAR")),
    el(
      "cac:TaxTotal",
      null,
      amount("TaxAmount", totals.tax, cur),
      ...totals.categories.map((c) =>
        el(
          "cac:TaxSubtotal",
          null,
          amount("TaxableAmount", c.taxable, cur),
          amount("TaxAmount", c.tax, cur),
          el(
            "cac:TaxCategory",
            null,
            cbc("ID", c.category),
            cbc("Percent", render(c.rate)),
            cbc("TaxExemptionReasonCode", c.exemptionCode),
            cbc("TaxExemptionReason", c.exemptionText),
            taxScheme(),
          ),
        ),
      ),
    ),
    el(
      "cac:LegalMonetaryTotal",
      null,
      amount("LineExtensionAmount", totals.lineExtension, cur),
      amount("TaxExclusiveAmount", totals.taxExclusive, cur),
      amount("TaxInclusiveAmount", totals.taxInclusive, cur),
      amount("AllowanceTotalAmount", dec(0), cur),
      amount("PrepaidAmount", dec(0), cur),
      amount("PayableAmount", totals.payable, cur),
    ),
    ...lines,
  );
  return { document, totals };
}

/** XIS §14: `<seller VAT>_<date without dashes>T<time without colons>_<invoice number, non-alphanumerics as ->.xml`. */
export function zatcaFileName(input: {
  readonly sellerVat: string;
  readonly issueDate: string;
  readonly issueTime: string;
  readonly id: string;
}): string {
  return `${input.sellerVat}_${input.issueDate.replace(/-/g, "")}T${input.issueTime.replace(/:/g, "")}_${input.id.replace(/[^A-Za-z0-9]/g, "-")}.xml`;
}
