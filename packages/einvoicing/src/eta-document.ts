import { add, dec, mul, parseDec, percentOf, render, rescale, sub, type Dec } from "./decimal.js";
import {
  etaMember,
  etaNumber,
  etaObject,
  etaText,
  etaWith,
  type EtaJson,
  type EtaObject,
} from "./eta-json.js";

/**
 * An Egyptian Tax Authority e-invoice, credit note or debit note, document type version 1.0 (ADR-0545),
 * read from the ETA SDK's published structure ("Invoice v1.0", "Credit Note v1.0", "Debit Note v1.0")
 * and its sample documents. Pure: the builder computes every line and document total from the input
 * and returns the document **unsigned**; signing is a separate step ({@link etaWithSignature}) because
 * the signature is over the canonical form of exactly this object.
 *
 * Scope, stated rather than implied:
 *
 * - Two tax types are computed: **T1** (VAT, subtypes V001–V010) added to the line, and **T4**
 *   (withholding, subtypes W001–W016) subtracted from it, each `net × rate`. The other eighteen ETA tax
 *   types (table tax, stamp, entertainment, development and the rest) have their own bases and are
 *   refused by name rather than computed on a guessed base.
 * - **EGP only.** A foreign-currency document must state `amountSold` and the Central Bank rate per
 *   line; this builder does not convert, so it refuses.
 * - No line discount, item discount, value difference or taxable fee: each is written as zero.
 * - Amounts are written with **five** decimals, the precision the structure allows, so a figure the
 *   builder writes is the figure ETA reads back. Each line's tax is the line's net rounded to the
 *   piastre and multiplied by the rate, rounded to the piastre — the rule the ERP's own recognition
 *   posting uses (ADR-0378) — so the document states the tax the ledger posts.
 */

export const ETA_DOCUMENT_TYPE_VERSION = "1.0";

export type EtaDocumentType = "invoice" | "credit_note" | "debit_note";

/** The `documentType` code each type is written with (the SDK's samples use the upper-case letter). */
export const ETA_DOCUMENT_TYPE_CODE: Readonly<Record<EtaDocumentType, string>> = {
  invoice: "I",
  credit_note: "C",
  debit_note: "D",
};

export const ETA_PARTY_TYPES = ["B", "P", "F"] as const;
export type EtaPartyType = (typeof ETA_PARTY_TYPES)[number];

export const ETA_ITEM_CODE_TYPES = ["GS1", "EGS"] as const;
export type EtaItemCodeType = (typeof ETA_ITEM_CODE_TYPES)[number];

/** The tax types this builder computes. */
export const ETA_COMPUTED_TAX_TYPES = ["T1", "T4"] as const;
export type EtaComputedTaxType = (typeof ETA_COMPUTED_TAX_TYPES)[number];

/** Every ETA tax type code (the SDK's tax types code table). */
export const ETA_TAX_TYPES = [
  "T1",
  "T2",
  "T3",
  "T4",
  "T5",
  "T6",
  "T7",
  "T8",
  "T9",
  "T10",
  "T11",
  "T12",
  "T13",
  "T14",
  "T15",
  "T16",
  "T17",
  "T18",
  "T19",
  "T20",
] as const;
export type EtaTaxType = (typeof ETA_TAX_TYPES)[number];

/** A VAT subtype (`V001`..`V010`) or a withholding subtype (`W001`..`W016`). */
export const ETA_SUBTYPE_RE: Readonly<Record<EtaComputedTaxType, RegExp>> = {
  T1: /^V0(0[1-9]|10)$/,
  T4: /^W0(0[1-9]|1[0-6])$/,
};

/** The receiver-of-a-person threshold: above it a natural person must be identified (EGP). */
export const ETA_PERSON_RECEIVER_THRESHOLD_EGP = "50000";

export interface EtaAddress {
  readonly branchId?: string;
  readonly country: string;
  readonly governate: string;
  readonly regionCity: string;
  readonly street: string;
  readonly buildingNumber: string;
  readonly postalCode?: string;
  readonly floor?: string;
  readonly room?: string;
  readonly landmark?: string;
  readonly additionalInformation?: string;
}

export interface EtaParty {
  readonly type: EtaPartyType;
  readonly id?: string;
  readonly name?: string;
  readonly address?: EtaAddress;
}

export interface EtaLineTax {
  readonly taxType: EtaComputedTaxType;
  readonly subType: string;
  /** Percent, a plain decimal (`"14"`, `"14.00"`). */
  readonly rate: string;
}

export interface EtaLine {
  readonly description: string;
  readonly itemType: EtaItemCodeType;
  readonly itemCode: string;
  readonly unitType: string;
  readonly quantity: string;
  /** Unit price in EGP. */
  readonly unitPrice: string;
  readonly internalCode?: string;
  readonly tax: EtaLineTax | null;
}

export interface EtaDocumentInput {
  readonly type: EtaDocumentType;
  /** The ERP's own document number (`internalID`). */
  readonly internalId: string;
  /** `YYYY-MM-DDThh:mm:ssZ`, UTC. */
  readonly dateTimeIssued: string;
  /** The issuer's ETA activity code (four digits). */
  readonly activityCode: string;
  readonly issuer: EtaParty;
  readonly receiver: EtaParty;
  /** For a credit or debit note, the ETA UUIDs of the documents it adjusts. */
  readonly references?: readonly string[];
  readonly lines: readonly EtaLine[];
}

export class EtaInputRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EtaInputRefused";
  }
}

export interface EtaTotals {
  readonly totalSales: Dec;
  readonly netAmount: Dec;
  /** T1 (added to the total). */
  readonly vat: Dec;
  /** T4 (subtracted from the total). */
  readonly withholding: Dec;
  readonly totalAmount: Dec;
}

const AMOUNT_SCALE = 5;

function amount(d: Dec): EtaJson {
  return etaNumber(render(rescale(d, AMOUNT_SCALE)));
}

function decOf(text: string, what: string): Dec {
  const d = parseDec(text);
  if (d === null) throw new EtaInputRefused(`${what} is not a plain decimal`);
  return d;
}

function address(a: EtaAddress): EtaObject {
  return etaObject([
    ["branchID", a.branchId],
    ["country", a.country],
    ["governate", a.governate],
    ["regionCity", a.regionCity],
    ["street", a.street],
    ["buildingNumber", a.buildingNumber],
    ["postalCode", a.postalCode],
    ["floor", a.floor],
    ["room", a.room],
    ["landmark", a.landmark],
    ["additionalInformation", a.additionalInformation],
  ]);
}

function party(p: EtaParty): EtaObject {
  return etaObject([
    ["address", p.address !== undefined ? address(p.address) : undefined],
    ["type", p.type],
    ["id", p.id],
    ["name", p.name],
  ]);
}

/** One line's figures: the net, its one tax, and the line total (net + VAT − withholding). */
export function computeEtaLine(line: EtaLine): {
  readonly sales: Dec;
  readonly net: Dec;
  readonly tax: Dec;
  readonly total: Dec;
} {
  const q = decOf(line.quantity, "a line quantity");
  const p = decOf(line.unitPrice, "a line unit price");
  if (q.units <= 0n) throw new EtaInputRefused("a line quantity must be larger than zero");
  if (p.units < 0n) throw new EtaInputRefused("a line unit price cannot be negative");
  const sales = rescale(mul(q, p), AMOUNT_SCALE);
  const net = sales;
  let tax = dec(0, 2);
  if (line.tax !== null) {
    const rate = decOf(line.tax.rate, "a tax rate");
    if (rate.units < 0n) throw new EtaInputRefused("a tax rate cannot be negative");
    tax = percentOf(rescale(net, 2), rate, 2);
  }
  const total = line.tax?.taxType === "T4" ? sub(net, tax) : add(net, tax);
  return { sales, net, tax, total };
}

/** The document's totals, from its lines (what the builder writes and the mapping checks the ERP against). */
export function computeEtaTotals(lines: readonly EtaLine[]): EtaTotals {
  let totalSales = dec(0, AMOUNT_SCALE);
  let vat = dec(0, 2);
  let withholding = dec(0, 2);
  for (const line of lines) {
    const c = computeEtaLine(line);
    totalSales = add(totalSales, c.sales);
    if (line.tax?.taxType === "T1") vat = add(vat, c.tax);
    if (line.tax?.taxType === "T4") withholding = add(withholding, c.tax);
  }
  const netAmount = totalSales;
  return {
    totalSales,
    netAmount,
    vat,
    withholding,
    totalAmount: sub(add(netAmount, vat), withholding),
  };
}

const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** Builds the unsigned document. Refuses (by message) an input the structure cannot state. */
export function buildEtaDocument(input: EtaDocumentInput): {
  readonly document: EtaObject;
  readonly totals: EtaTotals;
} {
  if (input.lines.length === 0) throw new EtaInputRefused("a document needs at least one line");
  if (!DATE_TIME_RE.test(input.dateTimeIssued))
    throw new EtaInputRefused("dateTimeIssued must be YYYY-MM-DDThh:mm:ssZ in UTC");
  if (!/^[0-9]{4}$/.test(input.activityCode))
    throw new EtaInputRefused("the activity code is four digits");
  if (
    input.type !== "invoice" &&
    (input.references === undefined || input.references.length === 0)
  ) {
    throw new EtaInputRefused(
      "a credit or debit note references the ETA UUID of the document it adjusts",
    );
  }
  const lines: EtaJson[] = input.lines.map((line, n) => {
    const where = `line ${(n + 1).toString()}`;
    if (line.tax !== null && !ETA_SUBTYPE_RE[line.tax.taxType].test(line.tax.subType)) {
      throw new EtaInputRefused(
        `${where}: ${line.tax.subType} is not a subtype of ${line.tax.taxType}`,
      );
    }
    const c = computeEtaLine(line);
    const rate = line.tax !== null ? rescale(decOf(line.tax.rate, "a tax rate"), 2) : null;
    return etaObject([
      ["description", line.description],
      ["itemType", line.itemType],
      ["itemCode", line.itemCode],
      ["unitType", line.unitType],
      ["quantity", amount(decOf(line.quantity, "a line quantity"))],
      ["internalCode", line.internalCode],
      ["salesTotal", amount(c.sales)],
      ["total", amount(c.total)],
      ["valueDifference", amount(dec(0))],
      ["totalTaxableFees", amount(dec(0))],
      ["netTotal", amount(c.net)],
      ["itemsDiscount", amount(dec(0))],
      [
        "unitValue",
        etaObject([
          ["currencySold", "EGP"],
          ["amountEGP", amount(decOf(line.unitPrice, "a line unit price"))],
        ]),
      ],
      [
        "discount",
        etaObject([
          ["rate", amount(dec(0))],
          ["amount", amount(dec(0))],
        ]),
      ],
      [
        "taxableItems",
        line.tax === null
          ? []
          : [
              etaObject([
                ["taxType", line.tax.taxType],
                ["amount", amount(c.tax)],
                ["subType", line.tax.subType],
                ["rate", etaNumber(render(rate!))],
              ]),
            ],
      ],
    ]);
  });
  const totals = computeEtaTotals(input.lines);
  const taxTotals: EtaJson[] = [];
  if (input.lines.some((l) => l.tax?.taxType === "T1"))
    taxTotals.push(
      etaObject([
        ["taxType", "T1"],
        ["amount", amount(totals.vat)],
      ]),
    );
  if (input.lines.some((l) => l.tax?.taxType === "T4"))
    taxTotals.push(
      etaObject([
        ["taxType", "T4"],
        ["amount", amount(totals.withholding)],
      ]),
    );
  const document = etaObject([
    ["issuer", party(input.issuer)],
    ["receiver", party(input.receiver)],
    ["documentType", ETA_DOCUMENT_TYPE_CODE[input.type]],
    ["documentTypeVersion", ETA_DOCUMENT_TYPE_VERSION],
    ["dateTimeIssued", input.dateTimeIssued],
    ["taxpayerActivityCode", input.activityCode],
    ["internalID", input.internalId],
    ["references", input.type === "invoice" ? undefined : [...(input.references ?? [])]],
    ["invoiceLines", lines],
    ["totalDiscountAmount", amount(dec(0))],
    ["totalSalesAmount", amount(totals.totalSales)],
    ["netAmount", amount(totals.netAmount)],
    ["taxTotals", taxTotals],
    ["totalAmount", amount(totals.totalAmount)],
    ["extraDiscountAmount", amount(dec(0))],
    ["totalItemsDiscountAmount", amount(dec(0))],
  ]);
  return { document, totals };
}

/** The document with the issuer's signature attached (`signatures: [{signatureType: "I", value}]`). */
export function etaWithSignature(document: EtaObject, cadesBase64: string): EtaObject {
  return etaWith(document, "signatures", [
    etaObject([
      ["signatureType", "I"],
      ["value", cadesBase64],
    ]),
  ]);
}

/** The issuer signature's value, or null when the document carries none. */
export function etaIssuerSignature(document: EtaObject): string | null {
  const list = etaMember(document, "signatures");
  if (!Array.isArray(list)) return null;
  for (const s of list as readonly EtaJson[])
    if (etaText(s, "signatureType") === "I") return etaText(s, "value");
  return null;
}

// ── This platform's own structural checks ────────────────────────────────────────────────────────

export interface EtaFinding {
  readonly rule: string;
  readonly message: string;
}

/** The rules checked by {@link validateEtaDocument}, by name, so a reader knows the subset. */
export const ETA_RULES_CHECKED = [
  "eta-issuer-business",
  "eta-issuer-branch",
  "eta-issuer-rin",
  "eta-receiver-identified",
  "eta-receiver-not-issuer",
  "eta-activity-code",
  "eta-internal-id",
  "eta-lines",
  "eta-item-code",
  "eta-tax-unique",
  "eta-total",
] as const;

function num(o: EtaJson | undefined, name: string): Dec | null {
  const t = etaText(o, name);
  return t === null ? null : parseDec(t);
}

/**
 * A subset of ETA's validation that can be decided from the document alone — the structure, the
 * identifiers and the arithmetic. ETA validates far more (the activity code against the taxpayer's
 * registration, every item code against the GS1/EGS catalogues, the signing certificate), which only
 * ETA can; a document this function passes can still be found invalid.
 */
export function validateEtaDocument(document: EtaObject): readonly EtaFinding[] {
  const out: EtaFinding[] = [];
  const f = (rule: (typeof ETA_RULES_CHECKED)[number], message: string): void => {
    out.push({ rule, message });
  };
  const issuer = etaMember(document, "issuer");
  const receiver = etaMember(document, "receiver");
  if (etaText(issuer, "type") !== "B")
    f("eta-issuer-business", "the issuer must be a business registered in Egypt (type B)");
  if (etaText(etaMember(issuer, "address"), "branchID") === null)
    f("eta-issuer-branch", "a business issuer states its branch ID");
  if (!/^[0-9]{9}$/.test(etaText(issuer, "id") ?? ""))
    f("eta-issuer-rin", "the issuer's registration number is nine digits");
  const rType = etaText(receiver, "type");
  const total = num(document, "totalAmount");
  if (rType === "B" && !/^[0-9]{9}$/.test(etaText(receiver, "id") ?? ""))
    f("eta-receiver-identified", "a business receiver's registration number is nine digits");
  if (rType === "F" && (etaText(receiver, "id") ?? "") === "")
    f("eta-receiver-identified", "a foreign receiver states its VAT or registration id");
  if (rType === "P" && total !== null) {
    const threshold = dec(ETA_PERSON_RECEIVER_THRESHOLD_EGP, total.scale);
    if (total.units >= threshold.units && (etaText(receiver, "id") ?? "") === "") {
      f(
        "eta-receiver-identified",
        `a person receiver of a document of ${ETA_PERSON_RECEIVER_THRESHOLD_EGP} EGP or more states their national ID`,
      );
    }
  }
  if (
    rType !== null &&
    etaText(receiver, "id") !== null &&
    etaText(receiver, "id") === etaText(issuer, "id")
  ) {
    f("eta-receiver-not-issuer", "the receiver and the issuer cannot be the same");
  }
  if (!/^[0-9]{4}$/.test(etaText(document, "taxpayerActivityCode") ?? ""))
    f("eta-activity-code", "the activity code is four digits");
  if ((etaText(document, "internalID") ?? "") === "")
    f("eta-internal-id", "the document states its internal ID");
  const lines = etaMember(document, "invoiceLines");
  if (!Array.isArray(lines) || lines.length === 0) {
    f("eta-lines", "the document needs at least one line");
    return out;
  }
  let net = dec(0, AMOUNT_SCALE);
  let taxSigned = dec(0, AMOUNT_SCALE);
  for (const [n, line] of (lines as readonly EtaJson[]).entries()) {
    const where = `line ${(n + 1).toString()}`;
    const it = etaText(line, "itemType");
    if ((it !== "GS1" && it !== "EGS") || (etaText(line, "itemCode") ?? "") === "")
      f("eta-item-code", `${where} states a GS1 or EGS item code`);
    const items = etaMember(line, "taxableItems");
    const seen = new Set<string>();
    if (Array.isArray(items)) {
      for (const t of items as readonly EtaJson[]) {
        const type = etaText(t, "taxType") ?? "";
        if (seen.has(type)) f("eta-tax-unique", `${where} states tax type ${type} twice`);
        seen.add(type);
        const a = num(t, "amount") ?? dec(0);
        taxSigned = type === "T4" ? sub(taxSigned, a) : add(taxSigned, a);
      }
    }
    net = add(net, num(line, "netTotal") ?? dec(0));
  }
  const expected = add(net, taxSigned);
  if (
    total === null ||
    rescale(total, AMOUNT_SCALE).units !== rescale(expected, AMOUNT_SCALE).units
  ) {
    f("eta-total", "totalAmount is not the net amount plus the taxes (less withholding)");
  }
  return out;
}
