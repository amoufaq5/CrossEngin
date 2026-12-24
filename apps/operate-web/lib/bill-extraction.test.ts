import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BILL_EXTRACTION_PATH,
  DOCUMENT_MEDIA_TYPES,
  MAX_DOCUMENT_BYTES,
  base64OfBytes,
  billPrefill,
  checkSentences,
  documentFileRefusal,
  lineCreateHref,
  vendorSentence,
  type BillExtraction,
} from "./bill-extraction";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const source = (path: string): string => readFileSync(`${REPO}${path}`, "utf8");

describe("the mirrors of server constants", () => {
  it("names the route the runtime registers", () => {
    const m = /BILL_EXTRACTION_PATH_SEGMENTS = \[([^\]]*)\]/.exec(
      source("packages/operate-runtime/src/bill-extraction.ts"),
    );
    const segments = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(BILL_EXTRACTION_PATH).toBe(`/api/${segments.join("/")}`);
  });

  it("offers the media types and the size the provider contract accepts", () => {
    const text = source("packages/ai-providers/src/attachments.ts");
    const m = /ATTACHMENT_MEDIA_TYPES = \[([^\]]*)\]/.exec(text);
    expect([...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1])).toEqual([
      ...DOCUMENT_MEDIA_TYPES,
    ]);
    expect(text).toContain("export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;");
    expect(MAX_DOCUMENT_BYTES).toBe(3 * 1024 * 1024);
  });
});

describe("documentFileRefusal", () => {
  it("refuses another type and an oversized scan, and accepts a PDF", () => {
    expect(documentFileRefusal({ type: "image/gif", size: 10 })).toMatch(/PNG, JPEG or PDF/);
    expect(documentFileRefusal({ type: "image/png", size: MAX_DOCUMENT_BYTES + 1 })).toMatch(
      /larger than 3 MB/,
    );
    expect(documentFileRefusal({ type: "application/pdf", size: 10 })).toBeNull();
  });
});

describe("base64OfBytes", () => {
  it("encodes past one chunk", () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    expect(atob(base64OfBytes(bytes)).length).toBe(70_000);
  });
});

const EXTRACTION: BillExtraction = {
  format: "crossengin.bill-extraction.v1",
  created: false,
  provider: "local/vision",
  bill: { fields: { bill_date: "2026-12-01", total: "150.00" }, stillRequired: ["vendor_id"] },
  lines: [{ fields: { description: "Widgets & bolts", amount: "100.00" }, stillRequired: [] }],
  linesWithheld: null,
  vendor: { status: "new", name: "ACME", taxId: null, searched: 3, complete: true },
  documentReference: "INV-1",
  checks: [
    { check: "subtotal_plus_tax_is_total", agrees: false, computed: "144.00", stated: "150.00" },
    { check: "line_amount", line: 0, agrees: true, computed: "100.00", stated: "100.00" },
  ],
  withheld: [],
  issues: [],
};

describe("rendering a proposal", () => {
  it("prefills the form with the proposed fields only", () => {
    expect(billPrefill(EXTRACTION)).toEqual({ bill_date: "2026-12-01", total: "150.00" });
  });

  it("names each disagreement in the document's own figures, and nothing that agrees", () => {
    expect(checkSentences(EXTRACTION.checks)).toEqual([
      "Subtotal plus tax is 144.00, the document's total says 150.00.",
    ]);
  });

  it("says a new vendor was not created", () => {
    expect(vendorSentence(EXTRACTION.vendor)).toMatch(/New vendor: ACME.*nothing was created/);
    expect(
      vendorSentence({
        status: "ambiguous",
        by: "name",
        vendorIds: ["a", "b"],
        searched: 5000,
        complete: false,
      }),
    ).toContain("among the first 5000 vendors");
  });

  it("links a line to the line create form, encoded", () => {
    expect(lineCreateHref("bill-lines", EXTRACTION.lines![0]!)).toBe(
      "/e/bill-lines?new=1&description=Widgets+%26+bolts&amount=100.00",
    );
  });
});
