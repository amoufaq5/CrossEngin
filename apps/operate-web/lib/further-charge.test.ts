import { describe, expect, it } from "vitest";

import { FURTHER_CHARGE_ISSUED_STATES, furtherChargeHref } from "./further-charge";
import type { UiEntitySchema, UiFieldSchema } from "./schema";

function field(name: string, extra: Partial<UiFieldSchema> = {}): UiFieldSchema {
  return { name, label: name, input: "text", required: false, ...extra } as UiFieldSchema;
}

function invoiceEntity(fields: readonly UiFieldSchema[]): UiEntitySchema {
  return {
    name: "Invoice",
    slug: "invoices",
    label: "Invoices",
    singular: "Invoice",
    module: "finance",
    access: { list: [], read: [], create: [], update: [], delete: [] },
    fields,
    listColumns: [],
    sortableFields: [],
    filterableFields: [],
    searchableFields: [],
    stateField: "state",
    transitions: [],
    operationIds: {
      list: "invoice.list",
      read: "invoice.read",
      create: "invoice.create",
      update: "invoice.update",
      delete: "invoice.delete",
    },
  } as unknown as UiEntitySchema;
}

const FIELDS = [
  field("preceding_invoice_id", { input: "reference" as UiFieldSchema["input"] }),
  field("document_type"),
  field("account_id"),
  field("currency"),
  field("state"),
];
const ISSUED = {
  id: "inv-1",
  document_type: "invoice",
  state: "sent",
  account_id: "acct-1",
  currency: "AED",
};

describe("furtherChargeHref (ADR-0563)", () => {
  it("pre-fills the follower with the original, its customer and its currency", () => {
    const href = furtherChargeHref(invoiceEntity(FIELDS), ISSUED, "inv-1", true);
    expect(href).not.toBeNull();
    const url = new URL(href!, "https://x.test");
    expect(url.pathname).toBe("/e/invoices");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      new: "1",
      preceding_invoice_id: "inv-1",
      document_type: "invoice",
      account_id: "acct-1",
      currency: "AED",
    });
  });

  it("is offered on each issued state and on no other", () => {
    for (const state of FURTHER_CHARGE_ISSUED_STATES) {
      expect(
        furtherChargeHref(invoiceEntity(FIELDS), { ...ISSUED, state }, "inv-1", true),
        state,
      ).not.toBeNull();
    }
    for (const state of ["draft", "void", "", undefined]) {
      expect(
        furtherChargeHref(invoiceEntity(FIELDS), { ...ISSUED, state }, "inv-1", true),
        String(state),
      ).toBeNull();
    }
  });

  it("is not offered on a credit or debit note, but is on an invoice that states no type", () => {
    for (const type of ["credit_note", "debit_note"]) {
      expect(
        furtherChargeHref(invoiceEntity(FIELDS), { ...ISSUED, document_type: type }, "inv-1", true),
        type,
      ).toBeNull();
    }
    expect(
      furtherChargeHref(
        invoiceEntity(FIELDS),
        { ...ISSUED, document_type: undefined },
        "inv-1",
        true,
      ),
    ).not.toBeNull();
  });

  it("is not offered where the schema has no writable field, to a viewer who cannot create, or on another entity", () => {
    const without = FIELDS.filter((f) => f.name !== "preceding_invoice_id");
    expect(furtherChargeHref(invoiceEntity(without), ISSUED, "inv-1", true)).toBeNull();
    const readOnly = FIELDS.map((f) =>
      f.name === "preceding_invoice_id" ? { ...f, readOnly: true } : f,
    );
    expect(furtherChargeHref(invoiceEntity(readOnly), ISSUED, "inv-1", true)).toBeNull();
    expect(furtherChargeHref(invoiceEntity(FIELDS), ISSUED, "inv-1", false)).toBeNull();
    expect(
      furtherChargeHref({ ...invoiceEntity(FIELDS), name: "Bill" }, ISSUED, "inv-1", true),
    ).toBeNull();
    expect(furtherChargeHref(invoiceEntity(FIELDS), null, "inv-1", true)).toBeNull();
  });

  it("pre-fills only the fields the schema has and the record holds", () => {
    const minimal = [field("preceding_invoice_id")];
    const url = new URL(
      furtherChargeHref(invoiceEntity(minimal), { ...ISSUED, currency: "" }, "inv 1", true)!,
      "https://x.test",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      new: "1",
      preceding_invoice_id: "inv 1",
    });
  });
});
