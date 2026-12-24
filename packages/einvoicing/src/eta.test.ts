import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createTestEtaSigner, signEtaCades, verifyEtaCades } from "./eta-cades.js";
import {
  buildEtaDocument,
  computeEtaTotals,
  ETA_RULES_CHECKED,
  EtaInputRefused,
  etaIssuerSignature,
  etaWithSignature,
  validateEtaDocument,
  type EtaDocumentInput,
} from "./eta-document.js";
import {
  etaCanonical,
  etaMember,
  etaNumber,
  etaObject,
  etaText,
  parseEtaDocument,
  parseEtaJson,
  renderEtaJson,
} from "./eta-json.js";
import { render } from "./decimal.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`./eta-fixtures/${name}`, import.meta.url), "utf8");

describe("ETA canonical serialisation", () => {
  it("reproduces ETA's own serialised sample byte for byte (one-doc.json → one-doc-serialized.json.txt)", () => {
    const doc = parseEtaDocument(fixture("one-doc.json"));
    expect(etaCanonical(doc)).toBe(fixture("one-doc-serialized.json.txt"));
  });

  it("keeps each number's literal, which a JavaScript number would lose", () => {
    const doc = parseEtaDocument('{"a":120.00,"b":14.0,"c":7}');
    expect(etaCanonical(doc)).toBe('"A""120.00""B""14.0""C""7"');
    expect(renderEtaJson(doc)).toBe('{"a":120.00,"b":14.0,"c":7}');
  });

  it("names an array per element, for objects and for simple values", () => {
    const doc = etaObject([
      ["references", ["X1", "X2"]],
      ["lines", [etaObject([["n", etaNumber("1")]]), etaObject([["n", etaNumber("2")]])]],
    ]);
    expect(etaCanonical(doc)).toBe(
      '"REFERENCES""REFERENCES""X1""REFERENCES""X2""LINES""LINES""N""1""LINES""N""2"',
    );
  });

  it("writes a string as a JSON literal, so a quote in a value cannot end it", () => {
    expect(etaCanonical(etaObject([["name", 'A "quoted" name']]))).toBe(
      '"NAME""A \\"quoted\\" name"',
    );
  });

  it("round-trips JSON text with member order and number literals intact", () => {
    const text = '{"z":1.50,"a":[1,2.0,{"k":"v"}],"t":true,"n":null}';
    expect(renderEtaJson(parseEtaJson(text))).toBe(text);
  });
});

describe("ETA CAdES-BES", () => {
  it("verifies ETA's own sample signature against the canonical form of its sample document", () => {
    const r = verifyEtaCades(
      fixture("one-doc-I.signature.txt"),
      fixture("one-doc-serialized.json.txt"),
    );
    expect(r.problems).toEqual([]);
    expect(r.valid).toBe(true);
    // The sample's signing certificate names 313717919 — the sample document's *receiver*, not its
    // issuer — which is why the serving layer checks the RIN against the unit's own registration
    // rather than trusting that a signature that verifies was made by the issuer.
    expect(r.organizationIdentifier).toBe("VATEG-313717919");
    expect(r.registrationNumber).toBe("313717919");
  });

  it("refuses ETA's sample signature over a document one character different", () => {
    const r = verifyEtaCades(
      fixture("one-doc-I.signature.txt"),
      fixture("one-doc-serialized.json.txt").replace("Computer1", "Computer9"),
    );
    expect(r.valid).toBe(false);
    expect(r.problems).toContain("message_digest_mismatch");
  });

  it("signs a canonical string so that the signature verifies, names the RIN and carries the document's digest", () => {
    const signer = createTestEtaSigner("123456789");
    const canonical = '"A""1"';
    const value = signEtaCades(canonical, signer, new Date(Date.UTC(2026, 11, 17, 10, 0, 0)));
    const r = verifyEtaCades(value, canonical);
    expect(r.problems).toEqual([]);
    expect(r.registrationNumber).toBe("123456789");
    expect(r.signingTime).toBe("261217100000Z");
    expect(verifyEtaCades(value, '"A""2"').problems).toContain("message_digest_mismatch");
  });

  it("refuses a signature made by another key under the same certificate", () => {
    const a = createTestEtaSigner("123456789");
    const b = createTestEtaSigner("123456789");
    const forged = signEtaCades(
      '"A""1"',
      { privateKey: b.privateKey, certificate: a.certificate },
      new Date(),
    );
    expect(verifyEtaCades(forged, '"A""1"').problems).toContain("signature_invalid");
  });

  it("refuses something that is not a CMS structure", () => {
    expect(verifyEtaCades(Buffer.from("nope").toString("base64"), "").valid).toBe(false);
  });
});

const input = (over: Partial<EtaDocumentInput> = {}): EtaDocumentInput => ({
  type: "invoice",
  internalId: "INV-2026-00001",
  dateTimeIssued: "2026-12-17T09:30:00Z",
  activityCode: "4620",
  issuer: {
    type: "B",
    id: "123456789",
    name: "Seller Co",
    address: {
      branchId: "0",
      country: "EG",
      governate: "Cairo",
      regionCity: "Nasr City",
      street: "1 Main St",
      buildingNumber: "12",
    },
  },
  receiver: {
    type: "B",
    id: "987654321",
    name: "Buyer Co",
    address: {
      country: "EG",
      governate: "Giza",
      regionCity: "Dokki",
      street: "2 Side St",
      buildingNumber: "3",
    },
  },
  lines: [
    {
      description: "Widget",
      itemType: "EGS",
      itemCode: "EG-123456789-1001",
      unitType: "EA",
      quantity: "3",
      unitPrice: "33.335",
      tax: { taxType: "T1", subType: "V009", rate: "14" },
    },
    {
      description: "Service",
      itemType: "GS1",
      itemCode: "10003752",
      unitType: "EA",
      quantity: "1",
      unitPrice: "50",
      tax: { taxType: "T4", subType: "W010", rate: "3" },
    },
  ],
  ...over,
});

describe("ETA document builder", () => {
  it("computes each line and the document totals at the precision it writes", () => {
    const { document, totals } = buildEtaDocument(input());
    // 3 × 33.335 = 100.005 net; VAT 14% of 100.01 = 14.00; WHT 3% of 50 = 1.50
    expect(render(totals.netAmount)).toBe("150.00500");
    expect(render(totals.vat)).toBe("14.00");
    expect(render(totals.withholding)).toBe("1.50");
    expect(etaText(document, "totalAmount")).toBe("162.50500");
    expect(etaText(document, "documentType")).toBe("I");
    expect(etaText(document, "documentTypeVersion")).toBe("1.0");
    const line = (etaMember(document, "invoiceLines") as readonly unknown[])[0];
    expect(etaText(line as never, "salesTotal")).toBe("100.00500");
    expect(etaText(line as never, "total")).toBe("114.00500");
    expect(validateEtaDocument(document)).toEqual([]);
  });

  it("states a credit note's references and refuses one with none", () => {
    const { document } = buildEtaDocument(
      input({ type: "credit_note", references: ["ABCDEFGHJKMNPQRSTVWXYZ0110"] }),
    );
    expect(etaText(document, "documentType")).toBe("C");
    expect(etaMember(document, "references")).toEqual(["ABCDEFGHJKMNPQRSTVWXYZ0110"]);
    expect(() => buildEtaDocument(input({ type: "debit_note" }))).toThrow(EtaInputRefused);
  });

  it("refuses a subtype that is not of its tax type", () => {
    const bad = input();
    expect(() =>
      buildEtaDocument({
        ...bad,
        lines: [{ ...bad.lines[0]!, tax: { taxType: "T1", subType: "W010", rate: "14" } }],
      }),
    ).toThrow(/not a subtype of T1/);
  });

  it("puts the signature on the document after the canonical form it signs", () => {
    const signer = createTestEtaSigner("123456789");
    const { document } = buildEtaDocument(input());
    const canonical = etaCanonical(document);
    const signed = etaWithSignature(document, signEtaCades(canonical, signer, new Date()));
    expect(verifyEtaCades(etaIssuerSignature(signed)!, canonical).valid).toBe(true);
    // The canonical form of the signed document is not the signed bytes: the signature is outside them.
    expect(etaCanonical(signed)).not.toBe(canonical);
    expect(createHash("sha256").update(canonical).digest("hex")).toHaveLength(64);
  });

  it("finds what its own rules check, by name", () => {
    const { document } = buildEtaDocument(
      input({ activityCode: "4620", receiver: { type: "B", id: "123456789", name: "Self" } }),
    );
    const rules = validateEtaDocument(document).map((f) => f.rule);
    expect(rules).toContain("eta-receiver-not-issuer");
    for (const r of rules) expect(ETA_RULES_CHECKED).toContain(r);
  });

  it("requires a person receiver's national ID at or above the threshold", () => {
    const big = input({
      receiver: { type: "P", name: "Person" },
      lines: [
        {
          description: "Car",
          itemType: "GS1",
          itemCode: "10000000",
          unitType: "EA",
          quantity: "1",
          unitPrice: "60000",
          tax: null,
        },
      ],
    });
    expect(validateEtaDocument(buildEtaDocument(big).document).map((f) => f.rule)).toContain(
      "eta-receiver-identified",
    );
    expect(render(computeEtaTotals(big.lines).totalAmount)).toBe("60000.00000");
  });
});
