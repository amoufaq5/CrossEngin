import { describe, expect, it } from "vitest";

import {
  BANK_SPLIT_SEARCH_BUDGET,
  suggestBankMatches,
  type OpenDocument,
} from "./bank-match-suggestions.js";

const doc = (
  id: string,
  outstanding: string,
  party: string | null = "acme",
  due = "2026-12-20",
): OpenDocument => ({
  documentType: "invoice",
  documentId: id,
  number: `INV-${id}`,
  // A two-decimal amount as ledger units (thousandths, ADR-0528).
  outstandingCents: BigInt(outstanding.replace(".", "")) * 10n,
  dueDate: due,
  partyId: party,
});

describe("suggestBankMatches", () => {
  it("finds one party's documents that add up to the line, and not a coincidental sum across parties", () => {
    const { suggestions } = suggestBankMatches({
      inbound: true,
      remainingCents: 300000n,
      narrative: "transfer",
      documents: [
        doc("A", "100.00"),
        doc("B", "200.00"),
        doc("C", "100.00", "other"),
        doc("D", "50.00", "other"),
      ],
    });
    expect(suggestions[0]).toMatchObject({
      kind: "split",
      fee: "0.00",
      leftOver: "0.00",
      namedByLine: false,
    });
    expect(suggestions[0]?.allocations.map((a) => [a.documentId, a.amount])).toEqual([
      ["A", "100.00"],
      ["B", "200.00"],
    ]);
    // C (other) + B (acme) is 300 too, and is not offered.
    expect(suggestions.some((s) => s.allocations.some((a) => a.documentId === "C"))).toBe(false);
  });

  it("puts documents the line names first, whoever they belong to", () => {
    const { suggestions } = suggestBankMatches({
      inbound: true,
      remainingCents: 300000n,
      narrative: "INV-X INV-Y",
      documents: [
        doc("A", "100.00"),
        doc("B", "200.00"),
        doc("X", "120.00", "p1"),
        doc("Y", "180.00", "p2"),
      ],
    });
    expect(suggestions[0]).toMatchObject({ kind: "split", namedByLine: true });
    expect(suggestions[0]?.allocations.map((a) => a.documentId)).toEqual(["X", "Y"]);
  });

  it("reads a short receipt as a fee the bank kept, and a long payment out as one it charged", () => {
    const inbound = suggestBankMatches({
      inbound: true,
      remainingCents: 98000n,
      narrative: "",
      documents: [doc("A", "100.00")],
    });
    expect(inbound.suggestions[0]).toMatchObject({
      kind: "fee_netted",
      fee: "2.00",
      allocations: [{ amount: "100.00" }],
    });
    const outbound = suggestBankMatches({
      inbound: false,
      remainingCents: 102000n,
      narrative: "",
      documents: [{ ...doc("B", "100.00"), documentType: "bill" }],
    });
    expect(outbound.suggestions[0]).toMatchObject({
      kind: "fee_netted",
      fee: "2.00",
      allocations: [{ amount: "100.00" }],
    });
    // More than 3% short is not a plausible fee and is not offered as one.
    expect(
      suggestBankMatches({
        inbound: true,
        remainingCents: 96000n,
        narrative: "",
        documents: [doc("A", "100.00")],
      }).suggestions,
    ).toEqual([]);
  });

  it("applies a line short of the named documents to them in due order, the last in part", () => {
    const { suggestions } = suggestBankMatches({
      inbound: true,
      remainingCents: 250000n,
      narrative: "Payment INV-A INV-B",
      documents: [
        doc("B", "200.00", "acme", "2026-12-30"),
        doc("A", "100.00", "acme", "2026-12-01"),
      ],
    });
    expect(suggestions[0]).toMatchObject({ kind: "part_payment", leftOver: "0.00" });
    expect(suggestions[0]?.allocations.map((a) => [a.documentId, a.amount])).toEqual([
      ["A", "100.00"],
      ["B", "150.00"],
    ]);
  });

  it("says what is left when the named documents do not explain the whole line", () => {
    const { suggestions } = suggestBankMatches({
      inbound: true,
      remainingCents: 500000n,
      narrative: "INV-A",
      documents: [doc("A", "100.00")],
    });
    expect(suggestions[0]).toMatchObject({ kind: "split", leftOver: "400.00", namedByLine: true });
  });

  it("stops at its budget and says so rather than searching for ever", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      doc(`D${i.toString()}`, `${(1 + i * 7).toString()}.13`),
    );
    const r = suggestBankMatches({
      inbound: true,
      remainingCents: 1n,
      narrative: "",
      documents: many,
    });
    expect(r.suggestions).toEqual([]);
    expect(BANK_SPLIT_SEARCH_BUDGET).toBeGreaterThan(0);
    const wide = suggestBankMatches({
      inbound: true,
      remainingCents: 99999999n,
      narrative: "",
      documents: many,
    });
    expect(wide.searchExhausted).toBe(true);
  });
});
