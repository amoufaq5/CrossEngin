import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createTestEtaSigner, signEtaCades } from "./eta-cades.js";
import { buildEtaDocument, etaWithSignature, type EtaDocumentInput } from "./eta-document.js";
import { etaCanonical, renderEtaJson } from "./eta-json.js";
import { createFakeCa } from "./fake-ca.js";
import { buildPintAeDocument, type PintAeInput } from "./pint-ae.js";
import {
  RECEIVED_EINVOICE_CHECKS,
  RECEIVED_EINVOICE_ELEMENT_CEILING,
  RECEIVED_EINVOICE_LINE_CEILING,
  RECEIVED_EINVOICE_MAX_BYTES,
  readReceivedEinvoice,
  receivedEinvoiceBlockingFailures,
  stripXmlComments,
  type ReceivedEinvoice,
  type ReceivedEinvoiceCheck,
} from "./received.js";
import { serializeDocument } from "./xml.js";
import { buildZatcaCsr, generateZatcaKeyPair, type ZatcaCsrInput } from "./zatca-csr.js";
import {
  buildZatcaInvoice,
  ZATCA_FIRST_PREVIOUS_INVOICE_HASH,
  type ZatcaInvoiceInput,
} from "./zatca-invoice.js";
import { loadEcPrivateKey, readStampCertificate, stampZatcaInvoice } from "./zatca-stamp.js";

const SELLER_VAT = "399999999900003";
const BUYER_VAT = "399999999800003";

const CSR: ZatcaCsrInput = {
  environment: "simulation",
  commonName: "EGS1-886431145",
  serialNumber: "1-CrossEngin|2-ERP|3-a1b2c3",
  vatNumber: SELLER_VAT,
  organizationUnit: "Riyadh Branch",
  organizationName: "Maximum Speed Tech Supply LTD",
  country: "SA",
  invoiceTypes: "1100",
  location: "RRRD2929",
  industry: "Supply activities",
};

function zatcaInput(over: Partial<ZatcaInvoiceInput> = {}): ZatcaInvoiceInput {
  return {
    kind: "standard",
    type: "invoice",
    id: "SUP-2026-0007",
    uuid: "3cf5ee18-ee25-44ea-a444-2c37ba7f28be",
    issueDate: "2026-12-16",
    issueTime: "14:40:40",
    supplyDate: "2026-12-16",
    currency: "SAR",
    icv: 7,
    previousInvoiceHash: ZATCA_FIRST_PREVIOUS_INVOICE_HASH,
    seller: {
      name: "Maximum Speed Tech Supply LTD",
      vatNumber: SELLER_VAT,
      identification: { scheme: "CRN", id: "1010010000" },
      address: {
        street: "Prince Sultan",
        buildingNumber: "2322",
        district: "Al-Murabba",
        city: "Riyadh",
        postalCode: "23333",
        country: "SA",
      },
    },
    buyer: {
      name: "Our Company LTD",
      vatNumber: BUYER_VAT,
      address: {
        street: "Salah Al-Din",
        buildingNumber: "1111",
        district: "Al-Murooj",
        city: "Riyadh",
        postalCode: "12222",
        country: "SA",
      },
    },
    lines: [
      {
        id: "1",
        name: "Laptop",
        quantity: "2",
        unitPrice: "1500.00",
        netAmount: "3000.00",
        vat: { category: "S", rate: "15" },
      },
      {
        id: "2",
        name: "Book",
        quantity: "1",
        unitPrice: "40.00",
        netAmount: "40.00",
        vat: { category: "Z", rate: "0", exemptionCode: "VATEX-SA-EDU" },
      },
    ],
    ...over,
  } as ZatcaInvoiceInput;
}

function zatcaXml(input = zatcaInput(), vat = SELLER_VAT): string {
  const keys = generateZatcaKeyPair();
  const csr = buildZatcaCsr({ ...CSR, vatNumber: vat }, loadEcPrivateKey(keys.privateKeyPem));
  const cert = createFakeCa().issue(csr, 1);
  const built = buildZatcaInvoice(input);
  const stamped = stampZatcaInvoice({
    document: built.document,
    privateKey: loadEcPrivateKey(keys.privateKeyPem),
    certificate: readStampCertificate(cert),
    signingTime: "2026-12-16T14:40:41",
    simplified: input.kind === "simplified",
  });
  return serializeDocument(stamped.document);
}

const PINT: PintAeInput = {
  type: "invoice",
  id: "AE-SUP-42",
  uuid: "4b6000ca-0128-4bdc-99a6-406f2909247f",
  issueDate: "2026-12-16",
  dueDate: "2027-01-15",
  currency: "AED",
  seller: {
    name: "Gulf Trading LLC",
    trn: "100123456700003",
    address: { street: "Sheikh Zayed Road", city: "Dubai", emirate: "DXB", country: "AE" },
  },
  buyer: {
    name: "Abu Dhabi Retail LLC",
    trn: "100765432100003",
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

const ETA: EtaDocumentInput = {
  type: "invoice",
  internalId: "EG-SUP-11",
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
};

function etaJson(signerRin = "123456789", input = ETA): string {
  const { document } = buildEtaDocument(input);
  const sig = signEtaCades(
    etaCanonical(document),
    createTestEtaSigner(signerRin),
    new Date(Date.UTC(2026, 11, 17, 9, 31, 0)),
  );
  return renderEtaJson(etaWithSignature(document, sig));
}

function read(text: string): ReceivedEinvoice {
  const r = readReceivedEinvoice(text);
  if (!r.ok) throw new Error(`${r.code}: ${r.detail}`);
  return r.document;
}

function check(doc: ReceivedEinvoice, name: string): ReceivedEinvoiceCheck {
  const c = doc.checks.find((x) => x.check === name);
  if (c === undefined) throw new Error(`no ${name} check`);
  return c;
}

describe("reading a received ZATCA document", () => {
  it("reads the supplier, the buyer, the lines and the totals, and every check passes on an untouched stamp", () => {
    const doc = read(zatcaXml());
    expect(doc.format).toBe("zatca");
    expect(doc.documentType).toBe("invoice");
    expect(doc.transactionCode).toBe("0100000");
    expect(doc.number).toBe("SUP-2026-0007");
    expect(doc.supplier.taxId).toBe(SELLER_VAT);
    expect(doc.buyer.taxId).toBe(BUYER_VAT);
    expect(doc.currency).toBe("SAR");
    expect(
      doc.lines.map((l) => [
        l.description,
        l.quantity,
        l.unitPrice,
        l.netAmount,
        l.taxCategory,
        l.taxRate,
      ]),
    ).toEqual([
      ["Laptop", "2", "1500", "3000.00", "S", "15.00"],
      ["Book", "1", "40", "40.00", "Z", "0.00"],
    ]);
    expect(doc.totals.taxExclusive).toBe("3040.00");
    expect(doc.totals.tax).toBe("450.00");
    expect(doc.totals.payable).toBe("3490.00");
    for (const name of [
      "totals",
      "line_amounts",
      "invoice_hash",
      "signature",
      "qr_code",
      "signer",
    ]) {
      expect(check(doc, name).outcome, name).toBe("passed");
    }
    expect(receivedEinvoiceBlockingFailures(doc)).toEqual([]);
    expect(doc.checks.map((c) => c.check).sort()).toEqual([...RECEIVED_EINVOICE_CHECKS].sort());
  });

  it("refuses the hash when a line was changed after signing, and the totals with it", () => {
    const tampered = zatcaXml().replace(
      '<cbc:PriceAmount currencyID="SAR">1500</cbc:PriceAmount>',
      '<cbc:PriceAmount currencyID="SAR">1400</cbc:PriceAmount>',
    );
    expect(tampered).toContain(">1400<");
    const doc = read(tampered);
    expect(check(doc, "invoice_hash").outcome).toBe("failed");
    expect(receivedEinvoiceBlockingFailures(doc).map((c) => c.check)).toContain("invoice_hash");
    // A changed price alone leaves the stated totals consistent; the hash is what catches it.
    expect(check(doc, "line_amounts").outcome).toBe("failed");
  });

  it("refuses a stamp whose certificate names another VAT number", () => {
    const doc = read(zatcaXml(zatcaInput(), "311111111100003"));
    expect(check(doc, "signature").outcome).toBe("passed");
    expect(check(doc, "signer").outcome).toBe("failed");
    expect(check(doc, "qr_code").outcome).toBe("passed");
  });

  it("refuses a QR code stating another total", () => {
    const xml = zatcaXml();
    const qr =
      /<cbc:ID>QR<\/cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text\/plain">([^<]+)</.exec(
        xml,
      )?.[1];
    expect(qr).toBeDefined();
    const buf = Buffer.from(qr!, "base64");
    const at = buf.indexOf(Buffer.from("3490.00"));
    expect(at).toBeGreaterThan(0);
    buf.write("3499.00", at);
    const doc = read(xml.replace(qr!, buf.toString("base64")));
    expect(check(doc, "qr_code").outcome).toBe("failed");
    expect(check(doc, "qr_code").detail).toContain("total with VAT");
    // The QR is outside the hash, so the hash still passes: the QR check is what catches it.
    expect(check(doc, "invoice_hash").outcome).toBe("passed");
  });

  it("reads a document whose comments sit inside the signed content and hashes it as ZATCA does", () => {
    const xml = zatcaXml().replace("<cbc:ProfileID>", "<!-- KSA-2 --><cbc:ProfileID>");
    expect(xml).toContain("<!-- KSA-2 -->");
    expect(check(read(xml), "invoice_hash").outcome).toBe("passed");
  });

  it("names a debit note and its reference", () => {
    const doc = read(
      zatcaXml(
        zatcaInput({
          type: "debit_note",
          billingReference: "SUP-2026-0001",
          reason: "Price correction",
        } as Partial<ZatcaInvoiceInput>),
      ),
    );
    expect(doc.documentType).toBe("debit_note");
    expect(doc.references).toEqual(["SUP-2026-0001"]);
  });
});

describe("reading a received PINT AE document", () => {
  it("reads it, checks its totals, and says it carries no signature of its own", () => {
    const doc = read(serializeDocument(buildPintAeDocument(PINT).document));
    expect(doc.format).toBe("pint_ae");
    expect(doc.supplier.taxId).toBe("100123456700003");
    expect(doc.buyer.taxId).toBe("100765432100003");
    expect(doc.dueDate).toBe("2027-01-15");
    expect(doc.totals.taxInclusive).toBe("1365.00");
    expect(check(doc, "totals").outcome).toBe("passed");
    expect(check(doc, "signature").outcome).toBe("not_applicable");
    expect(receivedEinvoiceBlockingFailures(doc)).toEqual([]);
  });

  it("refuses a document whose stated total was changed", () => {
    const xml = serializeDocument(buildPintAeDocument(PINT).document).replace(
      '<cbc:PayableAmount currencyID="AED">1365.00</cbc:PayableAmount>',
      '<cbc:PayableAmount currencyID="AED">1265.00</cbc:PayableAmount>',
    );
    const doc = read(xml);
    expect(check(doc, "totals").outcome).toBe("failed");
    expect(check(doc, "totals").detail).toContain("BR-CO-16");
  });

  it("reads a credit note as a credit note", () => {
    const doc = read(
      serializeDocument(
        buildPintAeDocument({
          ...PINT,
          type: "credit_note",
          billingReference: { id: "AE-SUP-40", issueDate: "2026-12-01" },
        }).document,
      ),
    );
    expect(doc.documentType).toBe("credit_note");
    expect(doc.references).toEqual(["AE-SUP-40"]);
  });

  it("reads the official PINT AE example with its comments and its own namespace prefixes", () => {
    const xml = readFileSync(
      new URL("./received-fixtures/pint-ae-standard-tax-invoice.xml", import.meta.url),
      "utf8",
    );
    const doc = read(xml);
    expect(doc.format).toBe("pint_ae");
    expect(doc.number).toBe("AE-01TEST");
    expect(doc.supplier.taxId).toBe("198765432102003");
    expect(doc.buyer.taxId).toBe("134567890123003");
    expect(check(doc, "totals").outcome).toBe("passed");
  });

  it("reads a document that binds the UBL namespaces to other prefixes", () => {
    const xml = serializeDocument(buildPintAeDocument(PINT).document)
      .replace(/cbc:/g, "b:")
      .replace(/xmlns:cbc=/, "xmlns:b=");
    const doc = read(xml);
    expect(doc.number).toBe("AE-SUP-42");
    expect(check(doc, "totals").outcome).toBe("passed");
  });
});

describe("reading a received ETA document", () => {
  it("reads it and verifies the issuer's signature", () => {
    const doc = read(etaJson());
    expect(doc.format).toBe("eta");
    expect(doc.number).toBe("EG-SUP-11");
    expect(doc.issueDate).toBe("2026-12-17");
    expect(doc.currency).toBe("EGP");
    expect(doc.supplier.taxId).toBe("123456789");
    expect(doc.buyer.taxId).toBe("987654321");
    expect(doc.totals.tax).toBe("14.00000");
    expect(doc.totals.withholding).toBe("1.50000");
    expect(doc.lines[1]?.standardItemId).toBe("10003752");
    expect(check(doc, "totals").outcome).toBe("passed");
    expect(check(doc, "signature").outcome).toBe("passed");
    expect(check(doc, "signer").outcome).toBe("passed");
    expect(receivedEinvoiceBlockingFailures(doc)).toEqual([]);
  });

  it("refuses a document changed after it was signed", () => {
    const doc = read(etaJson().replace('"description":"Widget"', '"description":"Widgets"'));
    expect(check(doc, "signature").outcome).toBe("failed");
    expect(receivedEinvoiceBlockingFailures(doc).map((c) => c.check)).toEqual(["signature"]);
  });

  it("reports, without refusing, a signer whose certificate names another registration number", () => {
    const doc = read(etaJson("111111111"));
    expect(check(doc, "signature").outcome).toBe("passed");
    expect(check(doc, "signer").outcome).toBe("failed");
    expect(check(doc, "signer").blocking).toBe(false);
  });

  it("reads ETA's own published sample with its own signature", () => {
    const dir = new URL("./eta-fixtures/", import.meta.url);
    const text = readFileSync(new URL("one-doc.json", dir), "utf8").replace(/^\uFEFF/, "");
    const sig = readFileSync(new URL("one-doc-I.signature.txt", dir), "utf8").trim();
    const signed = text
      .trimEnd()
      .replace(/\}$/, `,"signatures":[{"signatureType":"I","value":"${sig}"}]}`);
    const doc = read(signed);
    expect(check(doc, "signature").outcome).toBe("passed");
    // The sample is signed under its receiver's certificate (eta.test.ts), so the signer is reported.
    expect(check(doc, "signer").outcome).toBe("failed");
  });
});

describe("refusing what cannot be read", () => {
  it("refuses a DTD before parsing anything", () => {
    const r = readReceivedEinvoice(
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><Invoice/>',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("received_einvoice_unreadable");
  });

  it("refuses an external entity reference even without a DOCTYPE", () => {
    const r = readReceivedEinvoice(
      serializeDocument(buildPintAeDocument(PINT).document).replace("Gulf Trading LLC", "&xxe;"),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("received_einvoice_unreadable");
  });

  it("refuses CDATA and processing instructions inside the document", () => {
    const base = serializeDocument(buildPintAeDocument(PINT).document);
    for (const insert of ["<![CDATA[x]]>", "<?evil x?>"]) {
      const r = readReceivedEinvoice(base.replace("<cbc:ProfileID>", `${insert}<cbc:ProfileID>`));
      expect(r.ok, insert).toBe(false);
    }
  });

  it("refuses absurd nesting and impossible character references rather than throwing", () => {
    const deep = `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">${"<a>".repeat(100_000)}${"</a>".repeat(100_000)}</Invoice>`;
    const r1 = readReceivedEinvoice(deep);
    expect(r1.ok).toBe(false);
    const r2 = readReceivedEinvoice(
      '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">&#x110000;</Invoice>',
    );
    expect(r2.ok).toBe(false);
  });

  it("refuses a document larger than it reads", () => {
    const r = readReceivedEinvoice(`<x>${"a".repeat(RECEIVED_EINVOICE_MAX_BYTES)}</x>`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("received_einvoice_too_large");
  });

  it("names a UBL document that is neither ZATCA nor PINT AE as unknown", () => {
    const xml = serializeDocument(buildPintAeDocument(PINT).document).replace(
      "urn:peppol:pint:billing-1@ae-1",
      "urn:cen.eu:en16931:2017",
    );
    const r = readReceivedEinvoice(xml);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("received_einvoice_format_unknown");
    const j = readReceivedEinvoice('{"hello":"world"}');
    if (!j.ok) expect(j.code).toBe("received_einvoice_format_unknown");
    const t = readReceivedEinvoice("plain text");
    if (!t.ok) expect(t.code).toBe("received_einvoice_format_unknown");
  });

  it("names what an incomplete document does not state", () => {
    const xml = serializeDocument(buildPintAeDocument(PINT).document).replace(
      /<cac:PartyTaxScheme><cbc:CompanyID>100123456700003<\/cbc:CompanyID>/,
      "<cac:PartyTaxScheme><cbc:CompanyID></cbc:CompanyID>",
    );
    const r = readReceivedEinvoice(xml);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("received_einvoice_incomplete");
      expect(r.missing).toEqual(["supplier_tax_id"]);
    }
  });

  it("refuses a document with more lines than the ceiling", () => {
    const lines = Array.from({ length: RECEIVED_EINVOICE_LINE_CEILING + 1 }, (_, i) => ({
      ...PINT.lines[0]!,
      id: String(i + 1),
    }));
    const r = readReceivedEinvoice(
      serializeDocument(buildPintAeDocument({ ...PINT, lines }).document),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("received_einvoice_too_many_lines");
  });

  it("refuses a flat file of many tiny elements before walking it", () => {
    const xml = `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">${"<a/>".repeat(RECEIVED_EINVOICE_ELEMENT_CEILING + 1)}</Invoice>`;
    const started = Date.now();
    const r = readReceivedEinvoice(xml);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("received_einvoice_too_large");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("refuses a document of many entity references before decoding them", () => {
    const xml = `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">${"&amp;".repeat(RECEIVED_EINVOICE_ELEMENT_CEILING + 1)}</Invoice>`;
    const r = readReceivedEinvoice(xml);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toMatch(/entity or character references/);
  });

  it("refuses an end tag with no closing bracket rather than reading past it", () => {
    const r = readReceivedEinvoice(
      '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"><b></bb',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("received_einvoice_unreadable");
      expect(r.detail).toMatch(/unterminated end tag/);
    }
  });
});

describe("stripXmlComments", () => {
  it("drops comments and counts the elements left", () => {
    expect(stripXmlComments('<?xml version="1.0"?><a><!-- x --><b/></a>')).toEqual({
      xml: '<?xml version="1.0"?><a><b/></a>',
      elements: 2,
      attributes: 1,
      references: 0,
    });
  });

  it("does not take a comment opener inside a quoted attribute value for a comment", () => {
    const xml = '<a t="<!--"><b/><!-- real --></a>';
    expect(stripXmlComments(xml)).toEqual({
      xml: '<a t="<!--"><b/></a>',
      elements: 2,
      attributes: 1,
      references: 0,
    });
  });

  it("leaves an unterminated comment for the parser to refuse", () => {
    expect(stripXmlComments("<a><!-- open").xml).toBe("<a><!-- open");
  });
});
