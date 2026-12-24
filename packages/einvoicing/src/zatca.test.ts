import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createFakeCa, parseCsr } from "./fake-ca.js";
import { at, canonicalize, parseXml, serializeDocument, textOf, without } from "./xml.js";
import {
  buildZatcaCsr,
  csrForZatcaApi,
  generateZatcaKeyPair,
  ZatcaCsrRefused,
  type ZatcaCsrInput,
} from "./zatca-csr.js";
import {
  buildZatcaInvoice,
  ZATCA_FIRST_PREVIOUS_INVOICE_HASH,
  ZatcaInputRefused,
  zatcaFileName,
  type ZatcaInvoiceInput,
} from "./zatca-invoice.js";
import {
  decodeZatcaQr,
  encodeTlv,
  isExcludedFromInvoiceHash,
  loadEcPrivateKey,
  readStampCertificate,
  stampZatcaInvoice,
  verifyZatcaStamp,
  zatcaHashInput,
  zatcaInvoiceHash,
} from "./zatca-stamp.js";
import { validateZatcaInvoice } from "./zatca-validate.js";

const CSR_INPUT: ZatcaCsrInput = {
  environment: "simulation",
  commonName: "EGS1-886431145",
  serialNumber: "1-CrossEngin|2-ERP|3-a1b2c3",
  vatNumber: "399999999900003",
  organizationUnit: "Riyadh Branch",
  organizationName: "Maximum Speed Tech Supply LTD",
  country: "SA",
  invoiceTypes: "1100",
  location: "RRRD2929",
  industry: "Supply activities",
};

const SELLER = {
  name: "Maximum Speed Tech Supply LTD",
  vatNumber: "399999999900003",
  identification: { scheme: "CRN", id: "1010010000" },
  address: {
    street: "Prince Sultan",
    buildingNumber: "2322",
    district: "Al-Murabba",
    city: "Riyadh",
    postalCode: "23333",
    country: "SA",
  },
};

function invoice(over: Partial<ZatcaInvoiceInput> = {}): ZatcaInvoiceInput {
  return {
    kind: "standard",
    type: "invoice",
    id: "INV-2026-00001",
    uuid: "3cf5ee18-ee25-44ea-a444-2c37ba7f28be",
    issueDate: "2026-12-16",
    issueTime: "14:40:40",
    supplyDate: "2026-12-16",
    currency: "SAR",
    icv: 1,
    previousInvoiceHash: ZATCA_FIRST_PREVIOUS_INVOICE_HASH,
    seller: SELLER,
    buyer: {
      name: "Fatoora Samples LTD",
      vatNumber: "399999999800003",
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

function egs(): { privateKeyPem: string; certificate: string } {
  const keys = generateZatcaKeyPair();
  const csr = buildZatcaCsr(CSR_INPUT, loadEcPrivateKey(keys.privateKeyPem));
  const ca = createFakeCa();
  return { privateKeyPem: keys.privateKeyPem, certificate: ca.issue(csr, 1) };
}

function stamped(input: ZatcaInvoiceInput, unit = egs()) {
  const built = buildZatcaInvoice(input);
  return {
    built,
    ...stampZatcaInvoice({
      document: built.document,
      privateKey: loadEcPrivateKey(unit.privateKeyPem),
      certificate: readStampCertificate(unit.certificate),
      signingTime: "2026-12-16T14:40:41",
      simplified: input.kind === "simplified",
    }),
  };
}

const OPTS = { today: "2026-12-17", requireStamp: true };

describe("ZATCA invoice builder", () => {
  it("computes category VAT on the category total and states the totals", () => {
    const { totals, document } = buildZatcaInvoice(invoice());
    expect(
      totals.categories.map(
        (c) => `${c.category}:${c.taxable.units.toString()}:${c.tax.units.toString()}`,
      ),
    ).toEqual(["S:300000:45000", "Z:4000:0"]);
    expect(textOf(at(document, "cac:LegalMonetaryTotal/cbc:PayableAmount"))).toBe("3490.00");
    expect(textOf(at(document, "cbc:InvoiceTypeCode"))).toBe("388");
  });

  it("refuses a line whose stated amount disagrees with quantity × price", () => {
    const bad = invoice({
      lines: [
        {
          id: "1",
          name: "x",
          quantity: "3",
          unitPrice: "1.10",
          netAmount: "3.31",
          vat: { category: "S", rate: "15" },
        },
      ],
    });
    expect(() => buildZatcaInvoice(bad)).toThrow(ZatcaInputRefused);
  });

  it("names the file as XIS §14 does", () => {
    expect(
      zatcaFileName({
        sellerVat: "399999999900003",
        issueDate: "2026-12-16",
        issueTime: "14:40:40",
        id: "INV/2026/1",
      }),
    ).toBe("399999999900003_20261216T144040_INV-2026-1.xml");
  });
});

describe("ZATCA stamp", () => {
  it("leaves the invoice hash unchanged by stamping, because it adds exactly the three excluded parts", () => {
    const { built, document, invoiceHash } = stamped(invoice());
    expect(zatcaInvoiceHash(built.document)).toBe(invoiceHash);
    expect(zatcaInvoiceHash(document)).toBe(invoiceHash);
    const excluded = document.children.filter(
      (c) => c.kind === "element" && isExcludedFromInvoiceHash(c, document),
    );
    expect(excluded.map((c) => (c.kind === "element" ? c.name : ""))).toEqual([
      "ext:UBLExtensions",
      "cac:AdditionalDocumentReference",
      "cac:Signature",
    ]);
  });

  it("hashes the canonical document with the stamp, the QR and the signature marker removed", () => {
    const { document } = stamped(invoice());
    const input = zatcaHashInput(document);
    expect(input).not.toContain("UBLExtensions");
    expect(input).not.toContain("<cbc:ID>QR</cbc:ID>");
    expect(input).toContain("<cbc:ID>PIH</cbc:ID>");
  });

  it("verifies its own output, including after a serialise and parse round trip", () => {
    const { document } = stamped(invoice());
    expect(verifyZatcaStamp(document)).toEqual({ ok: true, problems: [] });
    const back = parseXml(serializeDocument(document));
    expect(verifyZatcaStamp(back)).toEqual({ ok: true, problems: [] });
    expect(canonicalize(back)).toBe(canonicalize(document));
  });

  it("detects an edit after signing", () => {
    const { document } = stamped(invoice());
    const text = serializeDocument(document).replace(
      '<cbc:PayableAmount currencyID="SAR">3490.00',
      '<cbc:PayableAmount currencyID="SAR">3400.00',
    );
    const result = verifyZatcaStamp(parseXml(text));
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("invoice digest does not match the document");
  });

  it("writes the QR's nine tags for a simplified invoice and eight for a standard one", () => {
    const simplified = stamped(invoice({ kind: "simplified", supplyDate: undefined }));
    const tags = decodeZatcaQr(simplified.qr);
    expect([...tags.keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(new TextDecoder().decode(tags.get(4))).toBe("3490.00");
    expect(new TextDecoder().decode(tags.get(5))).toBe("450.00");
    expect(new TextDecoder().decode(tags.get(3))).toBe("2026-12-16T14:40:40");
    expect([...decodeZatcaQr(stamped(invoice()).qr).keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(simplified.qr.length).toBeLessThanOrEqual(700);
  });

  it("matches the Detailed Technical Guideline's TLV example byte for byte (§6.4)", () => {
    const enc = new TextEncoder();
    const b64 = encodeTlv([
      [1, enc.encode("Bobs Basement Records")],
      [2, enc.encode("100025906700003")],
      [3, enc.encode("2022-04-25T15:30:00Z")],
      [4, enc.encode("2100100.99")],
      [5, enc.encode("315015.15")],
    ]);
    expect(b64).toBe(
      "ARVCb2JzIEJhc2VtZW50IFJlY29yZHMCDzEwMDAyNTkwNjcwMDAwMwMUMjAyMi0wNC0yNVQxNTozMDowMFoECjIxMDAxMDAuOTkFCTMxNTAxNS4xNQ==",
    );
  });
});

describe("ZATCA validation", () => {
  it("passes a stamped standard invoice, a simplified invoice and a credit note", () => {
    expect(validateZatcaInvoice(stamped(invoice()).document, OPTS)).toEqual([]);
    expect(
      validateZatcaInvoice(
        stamped(invoice({ kind: "simplified", supplyDate: undefined, buyer: {} })).document,
        OPTS,
      ),
    ).toEqual([]);
    const note = invoice({
      type: "credit_note",
      id: "CN-1",
      billingReference: "INV-2026-00001",
      reason: "Returned goods",
      icv: 2,
    });
    expect(validateZatcaInvoice(stamped(note).document, OPTS)).toEqual([]);
  });

  it("names the rule a defective document breaks", () => {
    const rules = (input: ZatcaInvoiceInput, opts = OPTS) =>
      validateZatcaInvoice(stamped(input).document, opts).map((f) => f.rule);
    expect(rules(invoice({ type: "credit_note", id: "CN-1" }))).toEqual(
      expect.arrayContaining(["BR-KSA-56", "BR-KSA-17"]),
    );
    expect(rules(invoice({ supplyDate: undefined }))).toContain("BR-KSA-15");
    expect(rules(invoice({ issueDate: "2027-01-01" }))).toContain("BR-KSA-04");
    expect(rules(invoice({ issueTime: "2:40" }))).toContain("BR-KSA-70");
    expect(rules(invoice({ seller: { ...SELLER, vatNumber: "123" } }))).toContain("BR-KSA-40");
    expect(
      rules(
        invoice({ seller: { ...SELLER, address: { ...SELLER.address, buildingNumber: "12" } } }),
      ),
    ).toContain("BR-KSA-37");
    expect(
      rules(
        invoice({
          buyer: { name: "Fatoora", address: { country: "SA", street: "x", city: "Riyadh" } },
        }),
      ),
    ).toEqual(expect.arrayContaining(["BR-KSA-63", "BR-KSA-81"]));
    expect(
      rules(
        invoice({
          lines: [
            {
              id: "1",
              name: "x",
              quantity: "1",
              unitPrice: "1",
              netAmount: "1",
              vat: { category: "E", rate: "0" },
            },
          ],
        }),
      ),
    ).toContain("BR-KSA-23");
  });

  it("refuses an unstamped document when a stamp is required", () => {
    const { document } = buildZatcaInvoice(invoice());
    expect(validateZatcaInvoice(document, OPTS).map((f) => f.rule)).toEqual(
      expect.arrayContaining(["BR-KSA-60", "BR-KSA-27"]),
    );
    expect(validateZatcaInvoice(document, { ...OPTS, requireStamp: false })).toEqual([]);
  });

  it("catches a total that no longer adds up", () => {
    const { document } = stamped(invoice());
    const text = serializeDocument(document).replace(
      '<cbc:TaxInclusiveAmount currencyID="SAR">3490.00',
      '<cbc:TaxInclusiveAmount currencyID="SAR">3491.00',
    );
    expect(validateZatcaInvoice(parseXml(text), OPTS).map((f) => f.rule)).toEqual(
      expect.arrayContaining(["BR-CO-15"]),
    );
  });

  it("is unaffected by removing nothing from a document", () => {
    const { document } = stamped(invoice());
    expect(canonicalize(without(document, () => false))).toBe(canonicalize(document));
  });
});

describe("ZATCA CSR", () => {
  it("builds a request OpenSSL accepts, with the template and the EGS's identity in the alternative name", () => {
    const keys = generateZatcaKeyPair();
    const pem = buildZatcaCsr(CSR_INPUT, loadEcPrivateKey(keys.privateKeyPem));
    expect(parseCsr(pem).signatureValid).toBe(true);
    expect(Buffer.from(csrForZatcaApi(pem), "base64").toString("utf8")).toBe(pem);
    let text: string;
    try {
      const dir = mkdtempSync(join(tmpdir(), "zatca-csr-"));
      writeFileSync(join(dir, "r.csr"), pem);
      text = execFileSync(
        "openssl",
        ["req", "-in", join(dir, "r.csr"), "-noout", "-text", "-verify"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // no openssl on this machine
      throw e;
    }
    expect(text).toContain("secp256k1");
    expect(text).toContain("PREZATCA-Code-Signing");
    expect(text).toContain("UID=399999999900003");
    expect(text).toContain("title=1100");
    expect(text).toMatch(/C\s*=\s*SA/);
  });

  it("refuses a malformed VAT number or functionality map before anything is generated", () => {
    const key = loadEcPrivateKey(generateZatcaKeyPair().privateKeyPem);
    expect(() => buildZatcaCsr({ ...CSR_INPUT, vatNumber: "123" }, key)).toThrow(ZatcaCsrRefused);
    expect(() => buildZatcaCsr({ ...CSR_INPUT, invoiceTypes: "0000" }, key)).toThrow(
      ZatcaCsrRefused,
    );
    expect(() => buildZatcaCsr({ ...CSR_INPUT, serialNumber: "abc" }, key)).toThrow(
      ZatcaCsrRefused,
    );
  });

  it("the fake CA issues a certificate carrying the request's key, which the stamp can use", () => {
    const unit = egs();
    const cert = readStampCertificate(unit.certificate);
    expect(cert.issuerName).toContain("CN=CrossEngin Fake ZATCA CA");
    expect(cert.serialNumber).toBe("1");
    expect(cert.signature.length).toBeGreaterThan(60);
  });
});
