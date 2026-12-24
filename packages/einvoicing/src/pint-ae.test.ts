import { describe, expect, it } from "vitest";

import {
  buildPintAeDocument,
  PINT_AE_CREDIT_NOTE_TYPE_CODES,
  PINT_AE_DOCUMENT_TYPES,
  PINT_AE_INVOICE_TYPE_CODES,
  PintAeInputRefused,
  tinFromTrn,
  validatePintAeDocument,
  type PintAeInput,
} from "./pint-ae.js";
import { at, parseXml, serializeDocument, textOf } from "./xml.js";

export const PINT_SAMPLE: PintAeInput = {
  type: "invoice",
  id: "INV-2026-00042",
  uuid: "4b6000ca-0128-4bdc-99a6-406f2909247f",
  issueDate: "2026-12-16",
  dueDate: "2027-01-15",
  currency: "AED",
  sellerIban: "AE070331234567890123456",
  seller: {
    name: "Gulf Trading LLC",
    trn: "100123456700003",
    tradeLicence: "112345678900003",
    address: { street: "Sheikh Zayed Road", city: "Dubai", emirate: "DXB", country: "AE" },
  },
  buyer: {
    name: "Abu Dhabi Retail LLC",
    trn: "100765432100003",
    tradeLicence: "112345679000001",
    address: { street: "Corniche", city: "Abu Dhabi", emirate: "AUH", country: "AE" },
  },
  lines: [
    {
      id: "1",
      name: "Pallet racking",
      quantity: "4",
      unitPrice: "250.00",
      netAmount: "1000.00",
      itemType: "G",
      classificationCode: "94032000",
      vat: { category: "S", rate: "5" },
    },
    {
      id: "2",
      name: "Installation",
      quantity: "1",
      unitPrice: "300.00",
      netAmount: "300.00",
      itemType: "S",
      classificationCode: "998719",
      vat: { category: "S", rate: "5" },
    },
  ],
};

describe("PINT AE", () => {
  it("states only the type codes PINT AE 1.0.4 admits, and no debit note (ADR-0550)", () => {
    // ibr-cl-01 and the release's UNCL1001-inv / UNCL1001-cn code lists.
    expect(PINT_AE_INVOICE_TYPE_CODES).toEqual(["380", "480"]);
    expect(PINT_AE_CREDIT_NOTE_TYPE_CODES).toEqual(["381", "81"]);
    expect([...PINT_AE_INVOICE_TYPE_CODES, ...PINT_AE_CREDIT_NOTE_TYPE_CODES]).not.toContain("383");
    expect(PINT_AE_DOCUMENT_TYPES).toEqual(["invoice", "credit_note"]);
  });

  it("builds an invoice with the PINT AE identifiers, endpoints and totals", () => {
    const { document, totals } = buildPintAeDocument(PINT_SAMPLE);
    expect(document.name).toBe("Invoice");
    expect(textOf(at(document, "cbc:CustomizationID"))).toBe("urn:peppol:pint:billing-1@ae-1");
    expect(textOf(at(document, "cac:AccountingSupplierParty/cac:Party/cbc:EndpointID"))).toBe(
      "1001234567",
    );
    expect(totals.tax.units).toBe(6500n);
    expect(textOf(at(document, "cac:LegalMonetaryTotal/cbc:PayableAmount"))).toBe("1365.00");
    expect(validatePintAeDocument(document)).toEqual([]);
  });

  it("builds a credit note as a CreditNote root referencing the invoice", () => {
    const { document } = buildPintAeDocument({
      ...PINT_SAMPLE,
      type: "credit_note",
      id: "CN-2026-00001",
      reason: "Returned racking",
      billingReference: { id: "INV-2026-00042", issueDate: "2026-12-16" },
      lines: [PINT_SAMPLE.lines[0]!],
    });
    expect(document.name).toBe("CreditNote");
    expect(textOf(at(document, "cbc:CreditNoteTypeCode"))).toBe("381");
    expect(textOf(at(document, "cac:BillingReference/cac:InvoiceDocumentReference/cbc:ID"))).toBe(
      "INV-2026-00042",
    );
    expect(validatePintAeDocument(parseXml(serializeDocument(document)))).toEqual([]);
  });

  it("derives the participant TIN from the TRN and refuses a malformed TRN", () => {
    expect(tinFromTrn("100123456700003")).toBe("1001234567");
    expect(() => tinFromTrn("12345")).toThrow(PintAeInputRefused);
  });

  it("refuses a credit note without a reference and names a missing emirate", () => {
    expect(() => buildPintAeDocument({ ...PINT_SAMPLE, type: "credit_note" })).toThrow(
      PintAeInputRefused,
    );
    const { document } = buildPintAeDocument({
      ...PINT_SAMPLE,
      buyer: { ...PINT_SAMPLE.buyer, address: { street: "x", city: "y", country: "AE" } },
    });
    expect(validatePintAeDocument(document).map((f) => f.rule)).toContain("aligned-ibrp-emirate");
  });
});
