import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  MAX_RECEIVED_EINVOICE_BYTES,
  RECEIVED_EINVOICE_READ_PATH,
  RECEIVED_EINVOICE_SUBMIT_PATH,
  checksToShow,
  initialChoice,
  receivedFileRefusal,
  submittable,
  type ReceivedProposal,
} from "./received-einvoice";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const source = (path: string): string => readFileSync(`${REPO}${path}`, "utf8");

describe("the mirrors of server constants", () => {
  it("names the read route the runtime registers and the submit route the server registers", () => {
    const m = /RECEIVED_EINVOICE_READ_PATH_SEGMENTS = \[([^\]]*)\]/.exec(
      source("packages/operate-runtime/src/received-einvoice.ts"),
    );
    const segments = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(RECEIVED_EINVOICE_READ_PATH).toBe(`/api/${segments.join("/")}`);
    // Whitespace-insensitive: the formatter may break the array across lines (P3.7).
    expect(
      source("apps/operate-server/src/received-einvoice-routes.ts")
        .replace(/\s+/g, "")
        .replace(/,\]/g, "]"),
    ).toContain('["v1","einvoicing","received","bills"]');
    expect(RECEIVED_EINVOICE_SUBMIT_PATH).toBe("/api/v1/einvoicing/received/bills");
  });

  it("refuses a file larger than the reader reads", () => {
    expect(source("packages/einvoicing/src/received.ts")).toContain(
      "export const RECEIVED_EINVOICE_MAX_BYTES = 2 * 1024 * 1024;",
    );
    expect(MAX_RECEIVED_EINVOICE_BYTES).toBe(2 * 1024 * 1024);
    expect(receivedFileRefusal({ size: MAX_RECEIVED_EINVOICE_BYTES + 1 })).not.toBeNull();
    expect(receivedFileRefusal({ size: 4000 })).toBeNull();
  });
});

const PROPOSAL: ReceivedProposal = {
  format: "crossengin.received-einvoice.v1",
  created: false,
  document: {
    format: "pint_ae",
    documentType: "invoice",
    number: "AE-1",
    issueDate: "2026-12-16",
    dueDate: null,
    currency: "AED",
    supplier: { taxId: "100123456700003", name: "Gulf" },
    references: [],
    totals: { taxInclusive: "105.00", payable: "105.00", withholding: null },
  },
  checks: [
    { check: "totals", outcome: "passed", blocking: true, detail: null },
    { check: "signature", outcome: "not_applicable", blocking: false, detail: "x" },
  ],
  vendor: { status: "matched", by: "tax_id", vendorId: "ven_1", name: "Gulf" },
  bill: { fields: {}, stillRequired: [] },
  lines: [
    {
      fields: {},
      stillRequired: [],
      item: { status: "matched", id: "itm_1", by: "sku", label: "Rack" },
      taxCode: { status: "none" },
    },
  ],
  linesWithheld: null,
  adjusts: [],
  finerThanCurrency: [],
  withheld: [],
  issues: [],
};

describe("the proposal's choices", () => {
  it("starts from the matches and needs a due date only when the document states none", () => {
    const choice = initialChoice(PROPOSAL);
    expect(choice).toEqual({
      vendorId: "ven_1",
      dueDate: null,
      lines: [{ itemId: "itm_1", taxCodeId: null }],
    });
    expect(submittable(PROPOSAL, choice)).toBe(false);
    expect(submittable(PROPOSAL, { ...choice, dueDate: "2027-01-15" })).toBe(true);
    expect(
      submittable(
        { ...PROPOSAL, document: { ...PROPOSAL.document, dueDate: "2027-01-15" } },
        choice,
      ),
    ).toBe(true);
  });

  it("cannot be submitted with a failed blocking check, with no vendor, when the lines were withheld, or with an amount finer than the currency", () => {
    const choice = { ...initialChoice(PROPOSAL), dueDate: "2027-01-15" };
    expect(
      submittable(
        {
          ...PROPOSAL,
          checks: [{ check: "invoice_hash", outcome: "failed", blocking: true, detail: null }],
        },
        choice,
      ),
    ).toBe(false);
    expect(submittable(PROPOSAL, { ...choice, vendorId: "" })).toBe(false);
    expect(submittable({ ...PROPOSAL, lines: null }, choice)).toBe(false);
    expect(submittable({ ...PROPOSAL, finerThanCurrency: ["Bill.subtotal"] }, choice)).toBe(false);
  });

  it("shows every check but the ones the format has no such thing for", () => {
    expect(checksToShow(PROPOSAL.checks).map((c) => c.check)).toEqual(["totals"]);
  });
});
