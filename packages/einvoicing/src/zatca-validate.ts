import { add, eq, parseDec, percentOf, rescale, writtenScale, type Dec } from "./decimal.js";
import { all, at, attr, childElements, descendants, textOf, type XmlElement } from "./xml.js";
import {
  ZATCA_BUYER_ID_SCHEMES,
  ZATCA_EXEMPTION_REASONS,
  ZATCA_SELLER_ID_SCHEMES,
} from "./zatca-invoice.js";

/**
 * The rules this platform checks a ZATCA document against before it is signed or sent, each named by
 * the identifier the *XML Implementation Standard* v1.2 (§13) gives it.
 *
 * **This is not ZATCA's validator.** ZATCA's SDK runs the UBL 2.1 XSD and its Schematron (EN 16931
 * subset plus the KSA rules); neither is published outside the SDK download, which sits behind a
 * registration form. What is here is the subset of §13's rules this platform's documents can violate
 * — the KSA rules (§13.3.1, 13.3.2, 13.3.5) on identification, addresses, subtypes, references,
 * counters, the hash chain and dates, and the EN 16931 totals and VAT-breakdown rules (§13.2.2,
 * BR-CO-10..17) — implemented from the rule text. A document passing it can still fail ZATCA's
 * validation on a rule not listed in `ZATCA_RULES_CHECKED`; the compliance API at onboarding is the
 * authority (ADR-0530).
 */

export interface ZatcaFinding {
  readonly rule: string;
  readonly message: string;
}

/** The rule identifiers this validator implements, so a reader can see the coverage without reading code. */
export const ZATCA_RULES_CHECKED = [
  "BR-KSA-03",
  "BR-KSA-04",
  "BR-KSA-05",
  "BR-KSA-06",
  "BR-KSA-07",
  "BR-KSA-08",
  "BR-KSA-09",
  "BR-KSA-10",
  "BR-KSA-14",
  "BR-KSA-15",
  "BR-KSA-17",
  "BR-KSA-18",
  "BR-KSA-23",
  "BR-KSA-24",
  "BR-KSA-26",
  "BR-KSA-27",
  "BR-KSA-28",
  "BR-KSA-29",
  "BR-KSA-30",
  "BR-KSA-31",
  "BR-KSA-33",
  "BR-KSA-34",
  "BR-KSA-37",
  "BR-KSA-39",
  "BR-KSA-40",
  "BR-KSA-42",
  "BR-KSA-44",
  "BR-KSA-46",
  "BR-KSA-51",
  "BR-KSA-52",
  "BR-KSA-53",
  "BR-KSA-56",
  "BR-KSA-60",
  "BR-KSA-61",
  "BR-KSA-63",
  "BR-KSA-66",
  "BR-KSA-67",
  "BR-KSA-68",
  "BR-KSA-69",
  "BR-KSA-70",
  "BR-KSA-81",
  "BR-KSA-83",
  "BR-KSA-DEC-02",
  "BR-KSA-DEC-03",
  "BR-KSA-DEC-04",
  "BR-KSA-F-01",
  "BR-KSA-F-03",
  "BR-KSA-F-04",
  "BR-CO-10",
  "BR-CO-13",
  "BR-CO-14",
  "BR-CO-15",
  "BR-CO-16",
  "BR-CO-17",
  "BR-CO-18",
] as const;

export interface ZatcaValidationOptions {
  /** Today's date in Arabia Standard Time, `YYYY-MM-DD` (BR-KSA-04). */
  readonly today: string;
  /** Whether the stamp must be present: always for simplified documents (BR-KSA-60), and for any document about to be sent. */
  readonly requireStamp: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(Z)?$/;

function dec2(text: string | null): Dec | null {
  if (text === null) return null;
  const d = parseDec(text);
  return d === null ? null : d;
}

export function validateZatcaInvoice(
  doc: XmlElement,
  options: ZatcaValidationOptions,
): readonly ZatcaFinding[] {
  const f: ZatcaFinding[] = [];
  const fail = (rule: string, message: string): void => {
    f.push({ rule, message });
  };
  const t = (path: string): string | null => {
    const v = textOf(at(doc, path));
    return v === null ? null : v.trim();
  };

  if (doc.name !== "Invoice") fail("BR-KSA-05", "the root element must be a UBL Invoice");

  // Identification and type.
  const uuid = t("cbc:UUID");
  if (uuid === null || !/^[A-Za-z0-9-]+$/.test(uuid))
    fail("BR-KSA-03", "UUID (KSA-1) must exist and contain only letters, digits and dashes");
  const issueDate = t("cbc:IssueDate");
  if (issueDate === null || !DATE_RE.test(issueDate))
    fail("BR-KSA-F-01", "IssueDate must be YYYY-MM-DD");
  else if (issueDate > options.today)
    fail("BR-KSA-04", "the issue date must be on or before the current date");
  const issueTime = t("cbc:IssueTime");
  if (issueTime === null || !TIME_RE.test(issueTime))
    fail("BR-KSA-70", "IssueTime (KSA-25) must be hh:mm:ss or hh:mm:ssZ");
  const typeEl = at(doc, "cbc:InvoiceTypeCode");
  const typeCode = textOf(typeEl)?.trim() ?? "";
  if (!["388", "383", "381", "386"].includes(typeCode))
    fail("BR-KSA-05", "InvoiceTypeCode (BT-3) must be 388, 386, 383 or 381");
  const subtype = attr(typeEl, "name") ?? "";
  if (!/^0[12][01]{5}$/.test(subtype))
    fail("BR-KSA-06", "the transaction code (KSA-2) must be NNPNESB with NN 01 or 02");
  const simplified = subtype.startsWith("02");
  const standard = subtype.startsWith("01");
  if (subtype[4] === "1" && subtype[6] === "1")
    fail("BR-KSA-07", "self-billing is not allowed for an export invoice");
  if (simplified && (subtype[4] === "1" || subtype[6] === "1")) {
    fail("BR-KSA-31", "a simplified document may flag only third party, nominal and summary");
  }
  const isNote = typeCode === "381" || typeCode === "383";
  if (isNote) {
    if (t("cac:BillingReference/cac:InvoiceDocumentReference/cbc:ID") === null) {
      fail("BR-KSA-56", "a credit or debit note must reference the invoice it adjusts (BT-25)");
    }
    const notes = all(doc, "cac:PaymentMeans/cbc:InstructionNote");
    if (notes.length === 0 || notes.every((n) => (textOf(n) ?? "").trim() === "")) {
      fail("BR-KSA-17", "a credit or debit note must state its reason (KSA-10)");
    }
  }
  if (t("cbc:TaxCurrencyCode") === null) fail("BR-KSA-68", "TaxCurrencyCode (BT-6) must exist");

  // Counter, chain, stamp, QR.
  const refs = childElements(doc, "cac:AdditionalDocumentReference");
  const ref = (id: string): XmlElement | undefined =>
    refs.find((r) => (textOf(at(r, "cbc:ID")) ?? "").trim() === id);
  const icv = textOf(at(ref("ICV") ?? null, "cbc:UUID"))?.trim() ?? null;
  if (icv === null) fail("BR-KSA-33", "the invoice counter value (KSA-16) must exist");
  else if (!/^\d+$/.test(icv))
    fail("BR-KSA-34", "the invoice counter value must contain only digits");
  const pih =
    textOf(at(ref("PIH") ?? null, "cac:Attachment/cbc:EmbeddedDocumentBinaryObject"))?.trim() ??
    null;
  if (pih === null) fail("BR-KSA-61", "the previous invoice hash (KSA-13) must exist");
  else if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pih) || Buffer.from(pih, "base64").length < 32) {
    fail("BR-KSA-26", "the previous invoice hash must be a base64-encoded SHA-256");
  }
  const qr =
    textOf(at(ref("QR") ?? null, "cac:Attachment/cbc:EmbeddedDocumentBinaryObject"))?.trim() ??
    null;
  const signature = at(doc, "cac:Signature");
  if (options.requireStamp || simplified) {
    if (signature === null) fail("BR-KSA-60", "the cryptographic stamp (KSA-15) must exist");
    if (qr === null || !/^[A-Za-z0-9+/]+={0,2}$/.test(qr))
      fail("BR-KSA-27", "the document must contain a base64 QR code (KSA-14)");
  }
  if (signature !== null) {
    if (t("cac:Signature/cbc:ID") !== "urn:oasis:names:specification:ubl:signature:Invoice") {
      fail(
        "BR-KSA-29",
        "cac:Signature/cbc:ID must be urn:oasis:names:specification:ubl:signature:Invoice",
      );
    }
    if (
      t("cac:Signature/cbc:SignatureMethod") !==
      "urn:oasis:names:specification:ubl:dsig:enveloped:xades"
    ) {
      fail(
        "BR-KSA-30",
        "the signature method must be urn:oasis:names:specification:ubl:dsig:enveloped:xades",
      );
    }
    const info = at(
      doc,
      "ext:UBLExtensions/ext:UBLExtension/ext:ExtensionContent/sig:UBLDocumentSignatures/sac:SignatureInformation",
    );
    if (textOf(at(info, "cbc:ID"))?.trim() !== "urn:oasis:names:specification:ubl:signature:1") {
      fail(
        "BR-KSA-28",
        "the signature information ID must be urn:oasis:names:specification:ubl:signature:1",
      );
    }
    if (
      textOf(at(info, "sbc:ReferencedSignatureID"))?.trim() !==
      "urn:oasis:names:specification:ubl:signature:Invoice"
    ) {
      fail(
        "BR-KSA-29",
        "the referenced signature ID must be urn:oasis:names:specification:ubl:signature:Invoice",
      );
    }
  }

  // Seller.
  const seller = at(doc, "cac:AccountingSupplierParty/cac:Party");
  const sellerIds = all(seller ?? doc, "cac:PartyIdentification/cbc:ID");
  const sid = sellerIds[0];
  if (
    seller === null ||
    sellerIds.length !== 1 ||
    sid === undefined ||
    !(ZATCA_SELLER_ID_SCHEMES as readonly string[]).includes(attr(sid, "schemeID") ?? "") ||
    !/^[A-Za-z0-9]+$/.test((textOf(sid) ?? "").trim())
  ) {
    fail(
      "BR-KSA-08",
      "the seller identification (BT-29) must exist once, alphanumeric, with scheme CRN, MOM, MLS, 700, SAG or OTH",
    );
  }
  const sAddr = (p: string): string | null =>
    textOf(at(seller, `cac:PostalAddress/${p}`))?.trim() ?? null;
  if (
    [
      "cbc:StreetName",
      "cbc:BuildingNumber",
      "cbc:PostalZone",
      "cbc:CityName",
      "cbc:CitySubdivisionName",
      "cac:Country/cbc:IdentificationCode",
    ].some((p) => !sAddr(p))
  ) {
    fail(
      "BR-KSA-09",
      "the seller address must contain street, building number, postal code, city, district and country",
    );
  }
  if (sAddr("cbc:BuildingNumber") !== null && !/^\d{4}$/.test(sAddr("cbc:BuildingNumber") ?? "")) {
    fail("BR-KSA-37", "the seller building number must contain 4 digits");
  }
  if (sAddr("cbc:PostalZone") !== null && !/^\d{5}$/.test(sAddr("cbc:PostalZone") ?? "")) {
    fail("BR-KSA-66", "the seller postal code must be 5 digits");
  }
  const sellerVat = textOf(at(seller, "cac:PartyTaxScheme/cbc:CompanyID"))?.trim() ?? null;
  if (sellerVat === null)
    fail("BR-KSA-39", "the seller VAT registration number (BT-31) must exist");
  else if (!/^3\d{13}3$/.test(sellerVat))
    fail("BR-KSA-40", "the seller VAT number must be 15 digits, first and last 3");

  // Buyer.
  const buyer = at(doc, "cac:AccountingCustomerParty/cac:Party");
  const bAddr = (p: string): string | null =>
    textOf(at(buyer, `cac:PostalAddress/${p}`))?.trim() ?? null;
  const buyerVat = textOf(at(buyer, "cac:PartyTaxScheme/cbc:CompanyID"))?.trim() ?? null;
  const buyerName = textOf(at(buyer, "cac:PartyLegalEntity/cbc:RegistrationName"))?.trim() ?? null;
  const buyerIdEl = at(buyer, "cac:PartyIdentification/cbc:ID");
  const exportFlag = subtype[4] === "1";
  if (standard) {
    if (
      ["cbc:StreetName", "cbc:CityName", "cac:Country/cbc:IdentificationCode"].some(
        (p) => !bAddr(p),
      )
    ) {
      fail(
        "BR-KSA-10",
        "the buyer address must contain street, city and country on a standard document",
      );
    }
    if (!buyerName)
      fail("BR-KSA-42", "the buyer name (BT-44) must be present on a standard document");
    if (buyerVat === null && buyerIdEl === null)
      fail(
        "BR-KSA-81",
        "a standard document without a buyer VAT number must carry another buyer ID (BT-46)",
      );
  }
  if (buyerIdEl !== null) {
    if (
      !(ZATCA_BUYER_ID_SCHEMES as readonly string[]).includes(attr(buyerIdEl, "schemeID") ?? "") ||
      !/^[A-Za-z0-9]+$/.test((textOf(buyerIdEl) ?? "").trim())
    ) {
      fail("BR-KSA-14", "the buyer identification must be alphanumeric with a BR-KSA-14 scheme");
    }
  }
  if (buyerVat !== null) {
    if (exportFlag) fail("BR-KSA-46", "an export invoice must not carry the buyer VAT number");
    else if (!/^3\d{13}3$/.test(buyerVat))
      fail("BR-KSA-44", "the buyer VAT number must be 15 digits, first and last 3");
  }
  if (bAddr("cac:Country/cbc:IdentificationCode") === "SA") {
    if (
      [
        "cbc:StreetName",
        "cbc:BuildingNumber",
        "cbc:PostalZone",
        "cbc:CityName",
        "cbc:CitySubdivisionName",
      ].some((p) => !bAddr(p))
    ) {
      fail(
        "BR-KSA-63",
        "a Saudi buyer address must contain street, building number, postal code, city and district",
      );
    }
    if (bAddr("cbc:PostalZone") !== null && !/^\d{5}$/.test(bAddr("cbc:PostalZone") ?? "")) {
      fail("BR-KSA-67", "a Saudi buyer postal code must be 5 digits");
    }
  }

  // Supply date.
  if (typeCode === "388" && standard && t("cac:Delivery/cbc:ActualDeliveryDate") === null) {
    fail("BR-KSA-15", "a standard tax invoice must contain the supply date (KSA-5)");
  }

  // VAT breakdown and categories.
  const currency = t("cbc:DocumentCurrencyCode");
  const taxTotals = childElements(doc, "cac:TaxTotal");
  const breakdownTotal = taxTotals.find((tt) => childElements(tt, "cac:TaxSubtotal").length > 0);
  const subtotals =
    breakdownTotal === undefined ? [] : childElements(breakdownTotal, "cac:TaxSubtotal");
  if (subtotals.length === 0) fail("BR-CO-18", "an invoice must have at least one VAT breakdown");
  let sumCategoryTax: Dec = { units: 0n, scale: 2 };
  for (const st of subtotals) {
    const cat = textOf(at(st, "cac:TaxCategory/cbc:ID"))?.trim() ?? "";
    if (!["S", "Z", "E", "O"].includes(cat))
      fail("BR-KSA-18", "a VAT category code must be S, Z, E or O");
    const pctText = textOf(at(st, "cac:TaxCategory/cbc:Percent"))?.trim() ?? null;
    if (pctText !== null && writtenScale(pctText) > 2)
      fail("BR-KSA-DEC-02", "a VAT rate has at most two decimals");
    const code = textOf(at(st, "cac:TaxCategory/cbc:TaxExemptionReasonCode"))?.trim() ?? null;
    const reasonText = textOf(at(st, "cac:TaxCategory/cbc:TaxExemptionReason"))?.trim() ?? null;
    if (cat === "E" && code === null)
      fail("BR-KSA-23", "an exempt VAT breakdown must carry an exemption reason code");
    if (cat === "O" && code === null)
      fail("BR-KSA-24", "a not-subject VAT breakdown must carry an exception reason code");
    if (cat === "Z" && code === null)
      fail("BR-KSA-69", "a zero-rated VAT breakdown must carry an exemption reason code");
    if (["E", "Z", "O"].includes(cat)) {
      const known = code === null ? undefined : ZATCA_EXEMPTION_REASONS[code];
      if (
        known === undefined ||
        known.category !== cat ||
        reasonText === null ||
        (known.text !== null && known.text !== reasonText)
      ) {
        fail("BR-KSA-83", "an E, Z or O breakdown must carry a §11.2.4 reason code and its text");
      }
    }
    const taxable = dec2(textOf(at(st, "cbc:TaxableAmount")));
    const tax = dec2(textOf(at(st, "cbc:TaxAmount")));
    const pct = dec2(pctText);
    if (taxable !== null && tax !== null && pct !== null) {
      if (!eq(percentOf(taxable, pct, 2), rescale(tax, 2))) {
        fail(
          "BR-CO-17",
          "a VAT category tax amount must equal its taxable amount × rate / 100, rounded to two decimals",
        );
      }
      sumCategoryTax = add(sumCategoryTax, tax);
    }
  }
  const docTax =
    breakdownTotal === undefined ? null : dec2(textOf(at(breakdownTotal, "cbc:TaxAmount")));
  if (docTax !== null && !eq(docTax, sumCategoryTax))
    fail("BR-CO-14", "the invoice VAT total must equal the sum of the category VAT amounts");

  // Lines and totals.
  let sumLines: Dec = { units: 0n, scale: 2 };
  for (const line of childElements(doc, "cac:InvoiceLine")) {
    const net = dec2(textOf(at(line, "cbc:LineExtensionAmount")));
    if (net !== null) sumLines = add(sumLines, net);
    const cat = textOf(at(line, "cac:Item/cac:ClassifiedTaxCategory/cbc:ID"))?.trim() ?? "";
    if (!["S", "Z", "E", "O"].includes(cat))
      fail("BR-KSA-18", "a line VAT category code must be S, Z, E or O");
    const lineVat = textOf(at(line, "cac:TaxTotal/cbc:TaxAmount"))?.trim() ?? null;
    const lineGross = textOf(at(line, "cac:TaxTotal/cbc:RoundingAmount"))?.trim() ?? null;
    if (standard && lineVat === null)
      fail("BR-KSA-52", "a standard document's line must carry its VAT amount (KSA-11)");
    if (standard && lineGross === null)
      fail("BR-KSA-53", "a standard document's line must carry its amount with VAT (KSA-12)");
    if (lineVat !== null && writtenScale(lineVat) > 2)
      fail("BR-KSA-DEC-03", "a line VAT amount has at most two decimals");
    if (lineGross !== null && writtenScale(lineGross) > 2)
      fail("BR-KSA-DEC-04", "a line amount with VAT has at most two decimals");
    if (net !== null && lineVat !== null && lineGross !== null) {
      const v = dec2(lineVat);
      const g = dec2(lineGross);
      if (v !== null && g !== null && !eq(add(net, v), g))
        fail("BR-KSA-51", "a line's amount with VAT must equal its net amount plus its VAT");
    }
  }
  const lmt = (p: string): Dec | null => dec2(textOf(at(doc, `cac:LegalMonetaryTotal/cbc:${p}`)));
  const lineExt = lmt("LineExtensionAmount");
  const taxExcl = lmt("TaxExclusiveAmount");
  const taxIncl = lmt("TaxInclusiveAmount");
  const allowances = lmt("AllowanceTotalAmount") ?? { units: 0n, scale: 2 };
  const charges = lmt("ChargeTotalAmount") ?? { units: 0n, scale: 2 };
  const prepaid = lmt("PrepaidAmount") ?? { units: 0n, scale: 2 };
  const rounding = lmt("PayableRoundingAmount") ?? { units: 0n, scale: 2 };
  const payable = lmt("PayableAmount");
  if (lineExt === null || !eq(lineExt, sumLines))
    fail("BR-CO-10", "the sum of line net amounts must equal LineExtensionAmount");
  if (
    lineExt !== null &&
    taxExcl !== null &&
    !eq(taxExcl, add(lineExt, add(charges, { units: -allowances.units, scale: allowances.scale })))
  ) {
    fail("BR-CO-13", "TaxExclusiveAmount must equal the line total less allowances plus charges");
  }
  if (
    taxExcl !== null &&
    taxIncl !== null &&
    docTax !== null &&
    !eq(taxIncl, add(taxExcl, docTax))
  ) {
    fail("BR-CO-15", "TaxInclusiveAmount must equal TaxExclusiveAmount plus the VAT total");
  }
  if (
    taxIncl !== null &&
    payable !== null &&
    !eq(payable, add(add(taxIncl, { units: -prepaid.units, scale: prepaid.scale }), rounding))
  ) {
    fail("BR-CO-16", "PayableAmount must equal TaxInclusiveAmount less prepaid plus rounding");
  }

  // Formats.
  for (const node of descendants(doc)) {
    const kids = node.children;
    if (kids.length === 0 && node.attributes.length === 0)
      fail("BR-KSA-F-03", `${node.name} must not be empty`);
    if (
      kids.length > 0 &&
      kids.every((c) => c.kind === "text") &&
      (textOf(node) ?? "").trim() === "" &&
      node.name !== "cbc:InstructionNote"
    ) {
      fail("BR-KSA-F-03", `${node.name} must not be empty`);
    }
    if (attr(node, "currencyID") !== null) {
      const v = parseDec((textOf(node) ?? "").trim());
      if (v === null || v.units < 0n)
        fail("BR-KSA-F-04", `${node.name} must be a non-negative amount`);
      if (
        currency !== null &&
        attr(node, "currencyID") !== currency &&
        attr(node, "currencyID") !== "SAR"
      ) {
        fail("BR-KSA-F-04", `${node.name} is in a currency the document does not declare`);
      }
    }
  }
  return dedupe(f);
}

function dedupe(findings: readonly ZatcaFinding[]): ZatcaFinding[] {
  const seen = new Set<string>();
  const out: ZatcaFinding[] = [];
  for (const x of findings) {
    const k = `${x.rule}|${x.message}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(x);
    }
  }
  return out;
}
