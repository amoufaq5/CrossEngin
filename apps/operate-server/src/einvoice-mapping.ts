import {
  computePintAeTotals,
  computeZatcaTotals,
  PINT_AE_EMIRATES,
  render,
  rescale,
  type Dec,
  type PintAeInput,
  type PintAeLine,
  type ZatcaBuyer,
  type ZatcaInvoiceInput,
  type ZatcaLine,
  type ZatcaVatCategory,
} from "@crossengin/einvoicing";
import { parseDecimal, type TenantSettings } from "@crossengin/operate-runtime";

import {
  UAE_DEBIT_NOTE_REMEDY,
  type EinvoiceDocumentKind,
  type EinvoiceDocumentType,
  type EinvoiceJurisdiction,
} from "./einvoice-model.js";

/**
 * From the ERP's own records to what an e-invoice states (ADR-0530, ADR-0531). Pure: every fact comes
 * from the invoice, its lines, its account, the lines' tax codes and the tenant's settings, so the same
 * records map to the same document on every replica, and a refusal names the field to fix rather than
 * a value.
 *
 * Three rules carry the design:
 *
 * - **The e-invoice states what the ERP posts.** The totals computed from the lines must equal the
 *   invoice's own `subtotal`, `tax_total` and `total` to the halala/fils, or the issue is refused: the
 *   GL entry the `send` transition posts is built from those header figures, and a tax invoice stating
 *   other figures than the books is the one mismatch an audit is certain to find.
 * - **Saudi standard or simplified is decided by the buyer.** A buyer recorded with a VAT number is a
 *   business and gets a standard (cleared) tax invoice; one without gets a simplified invoice. ZATCA's
 *   own split is B2B/B2C, and the VAT number is the fact this ERP holds that decides it.
 * - **One currency per jurisdiction.** SAR in Saudi Arabia and AED in the UAE. A foreign-currency tax
 *   invoice must also state the VAT in the local currency at a stated rate, which this mapping does not
 *   do yet, so it refuses rather than states a figure it did not convert.
 */

export class EinvoiceRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly facts?: Readonly<Record<string, unknown>>,
  ) {
    super(`${code}: ${detail}`);
    this.name = "EinvoiceRefused";
  }
}

type Rec = Readonly<Record<string, unknown>>;

export interface EinvoiceSourceRecords {
  readonly invoice: Rec;
  /** The invoice's lines, in any order; mapped by `position`. */
  readonly lines: readonly Rec[];
  readonly account: Rec;
  /** The tax codes the lines name, by record id. */
  readonly taxCodes: ReadonlyMap<string, Rec>;
  /**
   * The invoice this document references: for a credit note the invoice it credits, for a debit note
   * the one it adjusts, and for an ordinary invoice the one it follows (`preceding_invoice_id`,
   * ADR-0556) — stated on a UAE invoice as its preceding invoice reference (IBG-03) and on no Saudi or
   * Egyptian invoice, whose formats ask for a reference on a credit or debit note only.
   */
  readonly original: Rec | null;
  readonly settings: TenantSettings;
  /** When the document is issued: its `IssueTime` is this instant in the jurisdiction's own time. */
  readonly at: Date;
}

export type MappedDocument =
  | {
      readonly jurisdiction: "SA";
      readonly kind: Extract<EinvoiceDocumentKind, "zatca_standard" | "zatca_simplified">;
      readonly type: EinvoiceDocumentType;
      /** Everything but the chain facts (`uuid`, `icv`, `previousInvoiceHash`), which the unit supplies. */
      readonly input: Omit<ZatcaInvoiceInput, "uuid" | "icv" | "previousInvoiceHash">;
    }
  | {
      readonly jurisdiction: "AE";
      readonly kind: "pint_ae";
      readonly type: EinvoiceDocumentType;
      readonly input: Omit<PintAeInput, "uuid">;
    };

const JURISDICTION_CURRENCY: Readonly<Record<EinvoiceJurisdiction, string>> = {
  SA: "SAR",
  AE: "AED",
  EG: "EGP",
};
// Egypt observes daylight saving, so its documents are timed in UTC by `einvoice-eta-mapping.ts`.
const JURISDICTION_OFFSET_HOURS: Readonly<Record<EinvoiceJurisdiction, number>> = {
  SA: 3,
  AE: 4,
  EG: 2,
};

function str(r: Rec | null | undefined, field: string): string | null {
  const v = r?.[field];
  if (typeof v === "string") return v.trim().length > 0 ? v.trim() : null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/** A decimal field as the plain-decimal text the builders take; refused by name when unreadable. */
function dec(r: Rec, field: string, where: string): string {
  const v = r[field];
  const d = parseDecimal(v);
  if (d === null)
    throw new EinvoiceRefused(
      422,
      "einvoice_amount_unreadable",
      `${where} has no readable ${field}`,
    );
  return typeof v === "string" ? v.trim() : String(v);
}

function cents(value: unknown): bigint | null {
  const d = parseDecimal(value);
  if (d === null) return null;
  let u = d.units;
  if (d.scale < 2) u *= 10n ** BigInt(2 - d.scale);
  else if (d.scale > 2) {
    const div = 10n ** BigInt(d.scale - 2);
    u = (u * 2n + div) / (2n * div);
  }
  return d.negative ? -u : u;
}

/** `hh:mm:ss` of `at` in a fixed UTC offset — both jurisdictions observe no daylight saving. */
export function localTime(at: Date, offsetHours: number): string {
  const shifted = new Date(at.getTime() + offsetHours * 3_600_000);
  return shifted.toISOString().slice(11, 19);
}

interface LineVat {
  readonly category: ZatcaVatCategory | "AE";
  readonly rate: string;
  readonly exemptionCode: string | null;
}

function lineVat(line: Rec, codes: ReadonlyMap<string, Rec>, where: string): LineVat {
  const codeId = str(line, "tax_code_id");
  if (codeId !== null) {
    const code = codes.get(codeId);
    if (code === undefined)
      throw new EinvoiceRefused(
        422,
        "einvoice_tax_code_unreadable",
        `${where} names a tax code that could not be read`,
      );
    const rate = dec(code, "rate_pct", `tax code ${str(code, "code") ?? codeId}`);
    const declared = str(code, "vat_category");
    const category = (declared ?? (parseDecimal(rate)?.units === 0n ? null : "S")) as
      | LineVat["category"]
      | null;
    if (category === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_vat_category_required",
        `${where}'s tax code ${str(code, "code") ?? codeId} has a zero rate and no vat_category: set it to Z, E or O with its exemption_code`,
      );
    }
    return { category, rate, exemptionCode: str(code, "exemption_code") };
  }
  const rate = dec(line, "tax_rate_pct", where);
  if (parseDecimal(rate)?.units === 0n) {
    throw new EinvoiceRefused(
      422,
      "einvoice_vat_category_required",
      `${where} carries no tax and names no tax code; a zero-rated, exempt or out-of-scope line must name a tax code with its vat_category and exemption_code`,
    );
  }
  return { category: "S", rate, exemptionCode: null };
}

function sortedLines(lines: readonly Rec[]): readonly Rec[] {
  return [...lines].sort((a, b) => Number(a["position"] ?? 0) - Number(b["position"] ?? 0));
}

function requireAll(
  what: string,
  code: string,
  fields: Readonly<Record<string, string | null | undefined>>,
): void {
  const missing = Object.entries(fields)
    .filter(([, v]) => v === null || v === undefined || v === "")
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new EinvoiceRefused(422, code, `${what} is missing ${missing.join(", ")}`, { missing });
  }
}

function sellerName(settings: TenantSettings): string | null {
  return (
    settings.einvoicing?.sellerName ?? settings.company?.legalName ?? settings.company?.name ?? null
  );
}

function checkTotals(
  records: EinvoiceSourceRecords,
  taxExclusive: bigint,
  tax: bigint,
  taxInclusive: bigint,
): void {
  const inv = records.invoice;
  const pairs: readonly (readonly [string, bigint | null, bigint])[] = [
    ["subtotal", cents(inv["subtotal"]), taxExclusive],
    ["tax_total", cents(inv["tax_total"]), tax],
    ["total", cents(inv["total"]), taxInclusive],
  ];
  const differing = pairs.filter(([, stated, computed]) => stated !== computed).map(([f]) => f);
  if (differing.length > 0) {
    throw new EinvoiceRefused(
      409,
      "einvoice_totals_mismatch",
      `the invoice's ${differing.join(", ")} differ from what its lines add up to; correct the lines or the header so the e-invoice states what the ledger posts`,
      { fields: differing },
    );
  }
}

function decToCents(d: Dec): bigint {
  return cents(render(rescale(d, 2))) ?? 0n;
}

/** The states of an invoice that make it a preceding invoice an e-invoice may state (ADR-0556). */
export const PRECEDING_ISSUED_STATES: readonly string[] = ["sent", "paid", "overdue"];

export function mapEinvoiceDocument(
  jurisdiction: EinvoiceJurisdiction,
  records: EinvoiceSourceRecords,
): MappedDocument {
  if (jurisdiction === "EG")
    throw new Error("an Egyptian document is mapped by einvoice-eta-mapping.ts (ADR-0545)");
  const inv = records.invoice;
  const number = str(inv, "invoice_number");
  const issueDate = str(inv, "issue_date");
  if (number === null || issueDate === null) {
    throw new EinvoiceRefused(
      422,
      "einvoice_invoice_incomplete",
      "the invoice has no invoice_number or issue_date",
    );
  }
  const currency = str(inv, "currency");
  if (currency !== JURISDICTION_CURRENCY[jurisdiction]) {
    throw new EinvoiceRefused(
      422,
      "einvoice_currency_unsupported",
      `an e-invoice is issued in ${JURISDICTION_CURRENCY[jurisdiction]} here; this invoice is in ${currency ?? "no currency"}`,
    );
  }
  const declaredType = str(inv, "document_type");
  const type: EinvoiceDocumentType =
    declaredType === "credit_note"
      ? "credit_note"
      : declaredType === "debit_note"
        ? "debit_note"
        : "invoice";
  const lines = sortedLines(records.lines);
  if (lines.length === 0)
    throw new EinvoiceRefused(422, "einvoice_no_lines", "the invoice has no lines");
  const reason = str(inv, "notes");
  if (type === "credit_note") {
    if (records.original === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_credit_reference_required",
        "a credit note must name the invoice it credits (credit_note_of)",
      );
    }
    if (reason === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_credit_reason_required",
        "a credit note must state its reason in notes (BR-KSA-17, ibr-158-ae)",
      );
    }
  }
  if (type === "debit_note") {
    // ADR-0539, ADR-0550. PINT AE 1.0.4's code lists admit invoice type codes 380 and 480 and credit
    // note type codes 381 and 81 (ibr-cl-01) and no debit note, so a UAE debit note is refused by name
    // rather than issued as a type 380 that would read as a new sale. The guard refuses it earlier,
    // when it is written; this is the backstop for a draft written before a UAE unit was onboarded.
    if (jurisdiction !== "SA") {
      throw new EinvoiceRefused(
        422,
        "einvoice_debit_note_unsupported",
        `a debit note cannot be e-invoiced in the UAE: ${UAE_DEBIT_NOTE_REMEDY}`,
      );
    }
    if (records.original === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_debit_reference_required",
        "a debit note must name the invoice it adjusts (debit_note_of)",
      );
    }
    if (reason === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_debit_reason_required",
        "a debit note must state its reason in notes (BR-KSA-17)",
      );
    }
  }
  const s = records.settings.einvoicing ?? {};
  const time = localTime(records.at, JURISDICTION_OFFSET_HOURS[jurisdiction]);
  const acct = records.account;

  if (jurisdiction === "SA") {
    requireAll("the seller's e-invoicing settings", "einvoice_seller_incomplete", {
      sellerName: sellerName(records.settings),
      vatNumber: s.vatNumber,
      registrationScheme: s.registrationScheme,
      registrationId: s.registrationId,
      street: s.street,
      buildingNumber: s.buildingNumber,
      district: s.district,
      city: s.city,
      postalCode: s.postalCode,
    });
    const buyerVat = str(acct, "vat_number");
    const kind = buyerVat !== null ? "zatca_standard" : "zatca_simplified";
    const address = {
      street: str(acct, "street"),
      buildingNumber: str(acct, "building_number"),
      district: str(acct, "district"),
      city: str(acct, "city"),
      postalCode: str(acct, "postal_code"),
    };
    let buyer: ZatcaBuyer;
    const buyerName = str(acct, "legal_name") ?? str(acct, "name");
    if (kind === "zatca_standard") {
      requireAll("the buyer's account", "einvoice_buyer_incomplete", {
        name: buyerName,
        ...address,
      });
      const scheme = str(acct, "registration_scheme");
      const regId = str(acct, "registration_id");
      buyer = {
        name: buyerName!,
        vatNumber: buyerVat!,
        ...(scheme !== null && regId !== null && scheme !== "TL"
          ? { identification: { scheme, id: regId } }
          : {}),
        address: {
          street: address.street!,
          buildingNumber: address.buildingNumber!,
          district: address.district!,
          city: address.city!,
          postalCode: address.postalCode!,
          country: str(acct, "country") ?? "SA",
        },
      };
    } else {
      // A simplified invoice's buyer is optional; a Saudi address is stated only when it is whole,
      // because a partial one is refused (BR-KSA-63) where an absent one is not.
      const whole = Object.values(address).every((v) => v !== null);
      buyer = whole
        ? {
            ...(buyerName !== null ? { name: buyerName } : {}),
            address: {
              street: address.street!,
              buildingNumber: address.buildingNumber!,
              district: address.district!,
              city: address.city!,
              postalCode: address.postalCode!,
              country: str(acct, "country") ?? "SA",
            },
          }
        : {};
    }
    const zLines: ZatcaLine[] = lines.map((l, i) => {
      const where = `line ${(i + 1).toString()}`;
      const vat = lineVat(l, records.taxCodes, where);
      if (vat.category === "AE") {
        throw new EinvoiceRefused(
          422,
          "einvoice_vat_category_unsupported",
          `${where}'s tax code is a UAE reverse charge (AE), which a Saudi invoice cannot state`,
        );
      }
      return {
        id: String(i + 1),
        name: str(l, "description") ?? where,
        quantity: dec(l, "quantity", where),
        unitPrice: dec(l, "unit_price", where),
        netAmount: dec(l, "line_total", where),
        vat: {
          category: vat.category,
          rate: vat.rate,
          ...(vat.exemptionCode !== null ? { exemptionCode: vat.exemptionCode } : {}),
        },
      };
    });
    const totals = computeZatcaTotals(zLines);
    checkTotals(
      records,
      decToCents(totals.taxExclusive),
      decToCents(totals.tax),
      decToCents(totals.taxInclusive),
    );
    return {
      jurisdiction: "SA",
      kind,
      type,
      input: {
        kind: kind === "zatca_standard" ? "standard" : "simplified",
        type,
        id: number,
        issueDate,
        issueTime: time,
        ...(kind === "zatca_standard" ? { supplyDate: issueDate } : {}),
        currency: "SAR",
        ...(type === "credit_note" || type === "debit_note"
          ? { billingReference: str(records.original, "invoice_number") ?? "", reason: reason! }
          : {}),
        seller: {
          name: sellerName(records.settings)!,
          vatNumber: s.vatNumber!,
          identification: { scheme: s.registrationScheme!, id: s.registrationId! },
          address: {
            street: s.street!,
            buildingNumber: s.buildingNumber!,
            district: s.district!,
            city: s.city!,
            postalCode: s.postalCode!,
            country: "SA",
          },
        },
        buyer,
        lines: zLines,
      },
    };
  }
  // Refused above for the UAE; narrowed here for PINT AE's two document types.
  const aeType = type === "credit_note" ? "credit_note" : "invoice";
  // ADR-0556. An invoice that follows another (a further charge, the UAE's answer to a debit note)
  // states it as its preceding invoice reference. The write guard held the reference to an issued
  // invoice when it was written; this is the backstop for one voided or drafted since, because a
  // reference to a withdrawn invoice is not one a buyer can read as a link.
  const preceding = type === "invoice" ? records.original : null;
  if (preceding !== null) {
    const state = str(preceding, "state");
    if (state === null || !PRECEDING_ISSUED_STATES.includes(state)) {
      throw new EinvoiceRefused(
        409,
        "einvoice_preceding_invoice_not_issued",
        `the invoice this one follows (preceding_invoice_id) must be issued (${PRECEDING_ISSUED_STATES.join(", ")}) to be stated as its preceding invoice; it is ${state ?? "in no state"}`,
        { precedingInvoiceId: str(preceding, "id") },
      );
    }
    if (str(preceding, "invoice_number") === null || str(preceding, "issue_date") === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_invoice_incomplete",
        "the invoice this one follows has no invoice_number or issue_date",
      );
    }
  }

  requireAll("the seller's e-invoicing settings", "einvoice_seller_incomplete", {
    sellerName: sellerName(records.settings),
    vatNumber: s.vatNumber,
    street: s.street,
    city: s.city,
    emirate: s.emirate,
  });
  const buyerName = str(acct, "legal_name") ?? str(acct, "name");
  const buyerCountry = str(acct, "country") ?? "AE";
  const buyerEmirate = str(acct, "emirate");
  requireAll("the buyer's account", "einvoice_buyer_incomplete", {
    name: buyerName,
    street: str(acct, "street"),
    city: str(acct, "city"),
    ...(buyerCountry === "AE" ? { emirate: buyerEmirate } : {}),
  });
  if (buyerEmirate !== null && !(PINT_AE_EMIRATES as readonly string[]).includes(buyerEmirate)) {
    throw new EinvoiceRefused(
      422,
      "einvoice_buyer_incomplete",
      "the buyer's emirate is not one of AUH, DXB, SHJ, AJM, UAQ, RAK, FUJ",
    );
  }
  const aLines: PintAeLine[] = lines.map((l, i) => {
    const where = `line ${(i + 1).toString()}`;
    const vat = lineVat(l, records.taxCodes, where);
    const itemType = str(l, "item_type");
    const classification = str(l, "classification_code");
    if (itemType === null || classification === null) {
      throw new EinvoiceRefused(
        422,
        "einvoice_line_classification_required",
        `${where} needs item_type (goods or services) and classification_code (an HS code for goods, a service accounting code for services)`,
      );
    }
    return {
      id: String(i + 1),
      name: str(l, "description") ?? where,
      quantity: dec(l, "quantity", where),
      unitPrice: dec(l, "unit_price", where),
      netAmount: dec(l, "line_total", where),
      itemType: itemType === "goods" ? "G" : "S",
      classificationCode: classification,
      vat: {
        category: vat.category,
        rate: vat.rate,
        ...(vat.exemptionCode !== null ? { exemptionReason: vat.exemptionCode } : {}),
      },
    };
  });
  const totals = computePintAeTotals(aLines);
  checkTotals(
    records,
    decToCents(totals.lineExtension),
    decToCents(totals.tax),
    decToCents(totals.taxInclusive),
  );
  const buyerScheme = str(acct, "registration_scheme");
  const buyerTrn = str(acct, "vat_number");
  return {
    jurisdiction: "AE",
    kind: "pint_ae",
    type: aeType,
    input: {
      type: aeType,
      id: number,
      issueDate,
      issueTime: `${time}+04:00`,
      ...(str(inv, "due_date") !== null && type === "invoice"
        ? { dueDate: str(inv, "due_date")! }
        : {}),
      currency: "AED",
      ...(type === "credit_note"
        ? {
            billingReference: {
              id: str(records.original, "invoice_number") ?? "",
              issueDate: str(records.original, "issue_date") ?? issueDate,
            },
            reason: reason!,
          }
        : {
            // ADR-0556: the invoice this one follows, as IBG-03 (number IBT-025, issue date IBT-026).
            ...(preceding !== null
              ? {
                  billingReference: {
                    id: str(preceding, "invoice_number")!,
                    issueDate: str(preceding, "issue_date")!,
                  },
                }
              : {}),
            // An invoice's notes ride as its document note (IBT-022) (ADR-0550).
            ...(reason !== null ? { reason } : {}),
          }),
      ...(s.iban !== undefined ? { sellerIban: s.iban } : {}),
      seller: {
        name: sellerName(records.settings)!,
        trn: s.vatNumber!,
        ...(s.tradeLicence !== undefined ? { tradeLicence: s.tradeLicence } : {}),
        ...(s.tradeLicenceAuthority !== undefined
          ? { tradeLicenceAuthority: s.tradeLicenceAuthority }
          : {}),
        address: { street: s.street!, city: s.city!, emirate: s.emirate!, country: "AE" },
      },
      buyer: {
        name: buyerName!,
        ...(buyerTrn !== null ? { trn: buyerTrn } : {}),
        ...(buyerScheme === "TL" && str(acct, "registration_id") !== null
          ? { tradeLicence: str(acct, "registration_id")! }
          : {}),
        address: {
          street: str(acct, "street")!,
          city: str(acct, "city")!,
          ...(buyerEmirate !== null ? { emirate: buyerEmirate } : {}),
          country: buyerCountry,
        },
      },
      lines: aLines,
    },
  };
}
