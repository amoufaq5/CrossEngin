import { describe, expect, it } from "vitest";

import { advance, GENESIS_CHAIN_HEAD, nextLink, verifyChain } from "./chain.js";
import { ZATCA_FIRST_PREVIOUS_INVOICE_HASH } from "./zatca-invoice.js";
import { createHash } from "node:crypto";

describe("hash chain", () => {
  it('starts from ZATCA\'s first-document constant, the base64 of the hex SHA-256 of "0"', () => {
    const hex = createHash("sha256").update("0").digest("hex");
    expect(ZATCA_FIRST_PREVIOUS_INVOICE_HASH).toBe(Buffer.from(hex).toString("base64"));
    expect(nextLink(GENESIS_CHAIN_HEAD)).toEqual({
      icv: 1,
      previousInvoiceHash: ZATCA_FIRST_PREVIOUS_INVOICE_HASH,
    });
  });

  it("advances one link per stamped document and refuses a link taken from a stale head", () => {
    const l1 = nextLink(GENESIS_CHAIN_HEAD);
    const h1 = advance(GENESIS_CHAIN_HEAD, l1, "H1");
    const l2 = nextLink(h1);
    expect(l2).toEqual({ icv: 2, previousInvoiceHash: "H1" });
    // A second writer that read the genesis head cannot append after h1.
    expect(() => advance(h1, l1, "H1b")).toThrow(/moved/);
  });

  it("verifies an unbroken chain and names where one breaks", () => {
    const docs = [
      { icv: 1, previousInvoiceHash: ZATCA_FIRST_PREVIOUS_INVOICE_HASH, invoiceHash: "A" },
      { icv: 2, previousInvoiceHash: "A", invoiceHash: "B" },
      { icv: 3, previousInvoiceHash: "B", invoiceHash: "C" },
    ];
    expect(verifyChain(GENESIS_CHAIN_HEAD, docs)).toEqual({ ok: true, brokenAt: null });
    expect(verifyChain(GENESIS_CHAIN_HEAD, [docs[0]!, docs[2]!])).toEqual({
      ok: false,
      brokenAt: 1,
    });
  });
});
