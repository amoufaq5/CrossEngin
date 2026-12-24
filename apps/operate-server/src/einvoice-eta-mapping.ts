import {
  computeEtaLine,
  ETA_COMPUTED_TAX_TYPES,
  ETA_PERSON_RECEIVER_THRESHOLD_EGP,
  ETA_SUBTYPE_RE,
  parseDec,
  rescale,
  type Dec,
  type EtaComputedTaxType,
  type EtaDocumentInput,
  type EtaDocumentType,
  type EtaLine,
  type EtaParty,
} from "@crossengin/einvoicing";
import { parseDecimal } from "@crossengin/operate-runtime";

import { EinvoiceRefused, type EinvoiceSourceRecords } from "./einvoice-mapping.js";

/**
 * From the ERP's records to what an Egyptian e-document states (ADR-0545). Pure, and refusing by the
 * name of the field to fix, as ADR-0530's mapping does — and holding the same rule that the e-document
 * states what the ledger posts: each line's net must equal its `line_total`, and the VAT, the
 * withholding and the totals must equal the invoice's own header figures to the piastre.
 *
 * What decides the receiver: a buyer in Egypt with a registration number is a business (`B`); a buyer
 * outside Egypt is a foreigner (`F`), identified by its own VAT or registration id; anyone else is a
 * natural person (`P`), whose national ID ETA requires only at or above 50,000 EGP.
 */

type Rec = Readonly<Record<string, unknown>>;

function str(r: Rec | null | undefined, field: string): string | null {
  const v = r?.[field];
  if (typeof v === "string") return v.trim().length > 0 ? v.trim() : null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function decText(r: Rec, field: string, where: string): string {
  const v = r[field];
  if (parseDecimal(v) === null)
    throw new EinvoiceRefused(
      422,
      "einvoice_amount_unreadable",
      `${where} has no readable ${field}`,
    );
  return typeof v === "string" ? v.trim() : String(v);
}

function centsOf(value: unknown): bigint | null {
  const d = parseDec(typeof value === "number" ? String(value) : value);
  return d === null ? null : rescale(d, 2).units;
}

function cents(d: Dec): bigint {
  return rescale(d, 2).units;
}

function missingIn(
  what: string,
  code: string,
  fields: Readonly<Record<string, string | null | undefined>>,
): void {
  const missing = Object.entries(fields)
    .filter(([, v]) => v === null || v === undefined || v === "")
    .map(([k]) => k);
  if (missing.length > 0)
    throw new EinvoiceRefused(422, code, `${what} is missing ${missing.join(", ")}`, { missing });
}

/** `YYYY-MM-DD` of `at` in Cairo, which observes daylight saving (so not a fixed offset). */
export function cairoDate(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * `dateTimeIssued`: the issue instant when the invoice is dated today in Cairo, and a moment late on
 * its own date otherwise (20:59:59 UTC is 22:59 or 23:59 in Cairo, on that date whichever offset is in
 * force) — so the e-document states the invoice's date, never a time in the future, which ETA refuses.
 */
export function etaDateTimeIssued(issueDate: string, at: Date): string {
  const today = cairoDate(at);
  if (issueDate > today) {
    throw new EinvoiceRefused(
      422,
      "einvoice_issue_date_in_future",
      `the invoice is dated ${issueDate}, after today in Cairo (${today}); ETA refuses a document issued in the future`,
    );
  }
  return issueDate === today ? `${at.toISOString().slice(0, 19)}Z` : `${issueDate}T20:59:59Z`;
}

interface LineTax {
  readonly tax: EtaLine["tax"];
}

function lineTax(line: Rec, codes: ReadonlyMap<string, Rec>, where: string): LineTax {
  const codeId = str(line, "tax_code_id");
  if (codeId === null) {
    const rate = decText(line, "tax_rate_pct", where);
    if (parseDecimal(rate)?.units === 0n) {
      throw new EinvoiceRefused(
        422,
        "einvoice_eta_tax_type_required",
        `${where} carries no tax and names no tax code; an exempt, zero-rated or out-of-scope Egyptian line names a tax code with its eta_tax_subtype`,
      );
    }
    return { tax: { taxType: "T1", subType: "V009", rate } };
  }
  const code = codes.get(codeId);
  const name = str(code, "code") ?? codeId;
  if (code === undefined)
    throw new EinvoiceRefused(
      422,
      "einvoice_tax_code_unreadable",
      `${where} names a tax code that could not be read`,
    );
  const rate = decText(code, "rate_pct", `tax code ${name}`);
  const withholding = str(code, "kind") === "withholding";
  const declared = str(code, "eta_tax_type");
  const taxType = declared ?? (withholding ? "T4" : "T1");
  if (!(ETA_COMPUTED_TAX_TYPES as readonly string[]).includes(taxType)) {
    throw new EinvoiceRefused(
      422,
      "einvoice_eta_tax_type_unsupported",
      `tax code ${name} is ETA tax type ${taxType}; this platform computes T1 (VAT) and T4 (withholding) only`,
    );
  }
  if ((taxType === "T4") !== withholding) {
    throw new EinvoiceRefused(
      422,
      "einvoice_eta_tax_type_unsupported",
      `tax code ${name}: ETA type T4 is withholding, and the code's kind must say so (and only T4 may)`,
    );
  }
  const zero = parseDecimal(rate)?.units === 0n;
  const subType = str(code, "eta_tax_subtype") ?? (taxType === "T1" && !zero ? "V009" : null);
  if (subType === null) {
    throw new EinvoiceRefused(
      422,
      "einvoice_eta_tax_type_required",
      `tax code ${name} must name its eta_tax_subtype (${taxType === "T4" ? "W001–W016" : "V001–V010 for a zero-rated or exempt supply"})`,
    );
  }
  if (!ETA_SUBTYPE_RE[taxType as EtaComputedTaxType].test(subType)) {
    throw new EinvoiceRefused(
      422,
      "einvoice_eta_tax_type_unsupported",
      `tax code ${name}: ${subType} is not a subtype of ${taxType}`,
    );
  }
  return { tax: { taxType: taxType as EtaComputedTaxType, subType, rate } };
}

function receiverOf(acct: Rec, totalCents: bigint): EtaParty {
  const name = str(acct, "legal_name") ?? str(acct, "name");
  const country = (str(acct, "country") ?? "EG").toUpperCase();
  const rin = str(acct, "vat_number");
  const address = {
    country,
    governate: str(acct, "governorate"),
    regionCity: str(acct, "city"),
    street: str(acct, "street"),
    buildingNumber: str(acct, "building_number"),
  };
  const fullAddress = (): EtaParty["address"] => {
    missingIn("the buyer's account", "einvoice_buyer_incomplete", {
      governorate: address.governate,
      city: address.regionCity,
      street: address.street,
      building_number: address.buildingNumber,
    });
    const postal = str(acct, "postal_code");
    return {
      country,
      governate: address.governate!,
      regionCity: address.regionCity!,
      street: address.street!,
      buildingNumber: address.buildingNumber!,
      ...(postal !== null ? { postalCode: postal } : {}),
    };
  };
  if (country === "EG" && rin !== null) {
    if (!/^[0-9]{9}$/.test(rin)) {
      throw new EinvoiceRefused(
        422,
        "einvoice_buyer_incomplete",
        "an Egyptian business buyer's vat_number is its nine-digit tax registration number",
      );
    }
    missingIn("the buyer's account", "einvoice_buyer_incomplete", { name });
    return { type: "B", id: rin, name: name!, address: fullAddress() };
  }
  if (country !== "EG") {
    const id = rin ?? str(acct, "registration_id");
    missingIn("the foreign buyer's account", "einvoice_buyer_incomplete", { name, vat_number: id });
    return { type: "F", id: id!, name: name!, address: fullAddress() };
  }
  const nationalId =
    str(acct, "registration_scheme") === "NAT" ? str(acct, "registration_id") : null;
  const threshold = BigInt(ETA_PERSON_RECEIVER_THRESHOLD_EGP) * 100n;
  if (totalCents >= threshold) {
    if (nationalId === null || !/^[0-9]{14}$/.test(nationalId)) {
      throw new EinvoiceRefused(
        422,
        "einvoice_buyer_incomplete",
        `a person buying ${ETA_PERSON_RECEIVER_THRESHOLD_EGP} EGP or more is identified by their 14-digit national ID (registration_scheme NAT, registration_id)`,
      );
    }
    missingIn("the buyer's account", "einvoice_buyer_incomplete", { name });
    return { type: "P", id: nationalId, name: name!, address: fullAddress() };
  }
  return {
    type: "P",
    ...(nationalId !== null ? { id: nationalId } : {}),
    ...(name !== null ? { name } : {}),
  };
}

export interface MappedEtaDocument {
  readonly type: EtaDocumentType;
  /** Everything but the references, which the issuer looks up from the referenced invoice's e-invoice. */
  readonly input: Omit<EtaDocumentInput, "references">;
  /** For a credit or debit note, the ERP id of the invoice it adjusts. */
  readonly referencesSourceId: string | null;
}

export function mapEtaDocument(records: EinvoiceSourceRecords): MappedEtaDocument {
  const inv = records.invoice;
  const number = str(inv, "invoice_number");
  const issueDate = str(inv, "issue_date");
  if (number === null || issueDate === null)
    throw new EinvoiceRefused(
      422,
      "einvoice_invoice_incomplete",
      "the invoice has no invoice_number or issue_date",
    );
  const currency = str(inv, "currency");
  if (currency !== "EGP") {
    throw new EinvoiceRefused(
      422,
      "einvoice_currency_unsupported",
      `an Egyptian e-document is issued in EGP here; this invoice is in ${currency ?? "no currency"}`,
    );
  }
  const docType = str(inv, "document_type");
  const type: EtaDocumentType =
    docType === "credit_note" ? "credit_note" : docType === "debit_note" ? "debit_note" : "invoice";
  let referencesSourceId: string | null = null;
  if (type !== "invoice") {
    if (records.original === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_credit_reference_required",
        `a ${type.replace("_", " ")} must name the invoice it adjusts`,
      );
    }
    referencesSourceId = str(records.original, "id");
  }
  const eta = records.settings.einvoicing?.eta;
  const sellerName =
    records.settings.einvoicing?.sellerName ??
    records.settings.company?.legalName ??
    records.settings.company?.name ??
    null;
  if (eta === undefined || sellerName === null) {
    throw new EinvoiceRefused(
      422,
      "einvoice_seller_incomplete",
      "set the seller's name and its Egyptian e-invoicing settings (registration number, activity code, branch and address) first",
      {
        missing: [
          ...(eta === undefined ? ["einvoicing.eta"] : []),
          ...(sellerName === null ? ["sellerName"] : []),
        ],
      },
    );
  }
  const lines = [...records.lines].sort(
    (a, b) => Number(a["position"] ?? 0) - Number(b["position"] ?? 0),
  );
  if (lines.length === 0)
    throw new EinvoiceRefused(422, "einvoice_no_lines", "the invoice has no lines");
  let net = 0n;
  let vat = 0n;
  let withholding = 0n;
  const etaLines: EtaLine[] = lines.map((l, i) => {
    const where = `line ${(i + 1).toString()}`;
    const itemType = str(l, "item_code_type");
    const itemCode = str(l, "item_code");
    const unitType = str(l, "unit_type");
    if ((itemType !== "GS1" && itemType !== "EGS") || itemCode === null || unitType === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_line_item_code_required",
        `${where} needs item_code_type (GS1 or EGS), item_code and unit_type (ETA's unit code, e.g. EA)`,
      );
    }
    const line: EtaLine = {
      description: str(l, "description") ?? where,
      itemType,
      itemCode,
      unitType,
      quantity: decText(l, "quantity", where),
      unitPrice: decText(l, "unit_price", where),
      tax: lineTax(l, records.taxCodes, where).tax,
    };
    const c = computeEtaLine(line);
    if (cents(c.net) !== centsOf(l["line_total"])) {
      throw new EinvoiceRefused(
        409,
        "einvoice_totals_mismatch",
        `${where}'s quantity × unit price does not round to its line_total; correct the line so the e-document states what the ledger posts`,
        {
          fields: [`${where}.line_total`],
        },
      );
    }
    net += cents(c.net);
    if (line.tax?.taxType === "T1") vat += cents(c.tax);
    if (line.tax?.taxType === "T4") withholding += cents(c.tax);
    return line;
  });
  const differing = (
    [
      ["subtotal", centsOf(inv["subtotal"]), net],
      ["tax_total", centsOf(inv["tax_total"]), vat],
      ["total", centsOf(inv["total"]), net + vat],
      ...(inv["withholding_total"] !== undefined && inv["withholding_total"] !== null
        ? [["withholding_total", centsOf(inv["withholding_total"]), withholding] as const]
        : []),
    ] as const
  )
    .filter(([, stated, computed]) => stated !== computed)
    .map(([f]) => f);
  if (differing.length > 0) {
    throw new EinvoiceRefused(
      409,
      "einvoice_totals_mismatch",
      `the invoice's ${differing.join(", ")} differ from what its lines add up to; correct the lines or the header so the e-document states what the ledger posts`,
      { fields: differing },
    );
  }
  return {
    type,
    referencesSourceId,
    input: {
      type,
      internalId: number,
      dateTimeIssued: etaDateTimeIssued(issueDate, records.at),
      activityCode: eta.activityCode,
      issuer: {
        type: "B",
        id: eta.registrationNumber,
        name: sellerName,
        address: {
          branchId: eta.branchId,
          country: "EG",
          governate: eta.governorate,
          regionCity: eta.regionCity,
          street: eta.street,
          buildingNumber: eta.buildingNumber,
          ...(eta.postalCode !== undefined ? { postalCode: eta.postalCode } : {}),
          ...(eta.floor !== undefined ? { floor: eta.floor } : {}),
          ...(eta.room !== undefined ? { room: eta.room } : {}),
        },
      },
      receiver: receiverOf(records.account, net + vat - withholding),
      lines: etaLines,
    },
  };
}
