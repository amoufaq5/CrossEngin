import {
  createHash,
  createPrivateKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  X509Certificate,
  type KeyObject,
} from "node:crypto";

import { certificateSignature } from "./der.js";
import {
  at,
  attr,
  canonicalize,
  childElements,
  el,
  leaf,
  namespaceScopes,
  textOf,
  without,
  type XmlElement,
} from "./xml.js";

/**
 * The cryptographic stamp, the invoice hash and the QR code of a ZATCA Phase 2 document.
 *
 * Sources: SFIS §2.3.3 (XAdES structure and the three transforms), §3 (previous invoice hash), §4.1
 * (QR TLV); XIS BR-KSA-26 (hash recipe) and BR-KSA-28..30 (signature identifiers); DTG §5.2
 * (signing steps 1–6) and §6 (QR).
 *
 * What is **verified** against a primary source and what is **convention**, said once here:
 *  - Invoice hash — XIS BR-KSA-26 spells the recipe out: drop `ext:UBLExtensions`, the QR
 *    `cac:AdditionalDocumentReference` and `cac:Signature`, canonicalise with C14N 1.1, SHA-256,
 *    base64 of the binary digest. Implemented as written.
 *  - Signature — DTG §5.2 step 2: "Sign the generated invoice hash with ECDSA using the private key".
 *    The signed message is the hash's 32 bytes, hashed again by ECDSA-with-SHA256: ZATCA's stamp is
 *    over the invoice hash, not over a canonicalised `ds:SignedInfo` as XMLDSig would have it.
 *  - Certificate digest — DTG §5.2 step 3's worked example (`NjlhOTVm…`) is the base64 of the
 *    *hexadecimal text* of the SHA-256 digest; implemented in that form, over the certificate's
 *    base64 text.
 *  - Signed-properties digest — **unverified convention.** DTG step 5's example shows the base64 of
 *    the binary digest, while every third-party client inspected for this work (and the samples they
 *    were tested against) uses the base64 of the hexadecimal text, like the certificate digest. The
 *    hex form is used, over the Exclusive-C14N form of `xades:SignedProperties`. Only ZATCA's
 *    compliance API can settle it, which is the owner's first onboarding step (ADR-0530).
 */

export const XADES_NS = "http://uri.etsi.org/01903/v1.3.2#";
export const DS_NS = "http://www.w3.org/2000/09/xmldsig#";
export const SIG_NS = "urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2";
export const SAC_NS = "urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2";
export const SBC_NS = "urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2";

/** XIS BR-KSA-28/29/30: the exact identifiers the stamp carries. */
export const ZATCA_SIGNATURE_INFORMATION_ID = "urn:oasis:names:specification:ubl:signature:1";
export const ZATCA_REFERENCED_SIGNATURE_ID = "urn:oasis:names:specification:ubl:signature:Invoice";
export const ZATCA_SIGNATURE_METHOD = "urn:oasis:names:specification:ubl:dsig:enveloped:xades";

/** SFIS §2.3.3 / XIS BR-KSA-26: the three parts the invoice hash and the stamp do not cover. */
export function isExcludedFromInvoiceHash(node: XmlElement, parent: XmlElement): boolean {
  if (parent.name !== "Invoice") return false;
  if (node.name === "ext:UBLExtensions" || node.name === "cac:Signature") return true;
  if (node.name === "cac:AdditionalDocumentReference")
    return textOf(at(node, "cbc:ID"))?.trim() === "QR";
  return false;
}

/** The document with the three excluded parts removed, canonicalised: what the invoice hash is over. */
export function zatcaHashInput(document: XmlElement): string {
  return canonicalize(without(document, isExcludedFromInvoiceHash), "inclusive");
}

/** XIS BR-KSA-26: SHA-256 of the hash input, base64 of the binary digest. */
export function zatcaInvoiceHash(document: XmlElement): string {
  return createHash("sha256").update(zatcaHashInput(document), "utf8").digest("base64");
}

/** A secp256k1 private key, as the DTG's own OpenSSL line generates one (`ecparam -name secp256k1`). */
export function loadEcPrivateKey(pem: string): KeyObject {
  const key = createPrivateKey(pem);
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (key.asymmetricKeyType !== "ec" || curve !== "secp256k1") {
    throw new Error(
      `the stamp key must be an EC key on secp256k1 (got ${key.asymmetricKeyType ?? "?"} ${curve ?? ""})`,
    );
  }
  return key;
}

/** DTG §5.2 step 2: ECDSA (SHA-256) over the invoice hash's 32 bytes; base64 DER signature. */
export function signInvoiceHash(invoiceHashBase64: string, privateKey: KeyObject): string {
  return cryptoSign("sha256", Buffer.from(invoiceHashBase64, "base64"), privateKey).toString(
    "base64",
  );
}

export function verifyInvoiceHashSignature(
  invoiceHashBase64: string,
  signatureBase64: string,
  publicKey: KeyObject,
): boolean {
  return cryptoVerify(
    "sha256",
    Buffer.from(invoiceHashBase64, "base64"),
    publicKey,
    Buffer.from(signatureBase64, "base64"),
  );
}

/** What the stamp and the QR code take out of a certificate. */
export interface StampCertificate {
  /** The certificate's DER, base64 — the `ds:X509Certificate` text and the digest's input. */
  readonly base64: string;
  /** RFC 4514-style, most significant RDN last reversed: `CN=…, DC=…`, as ZATCA's issuer DN reads. */
  readonly issuerName: string;
  /** The serial number in decimal, as `ds:X509SerialNumber` takes it. */
  readonly serialNumber: string;
  /** SubjectPublicKeyInfo DER (QR tag 8). */
  readonly publicKeySpki: Uint8Array;
  /** The issuing CA's signature over this certificate (QR tag 9). */
  readonly signature: Uint8Array;
  readonly publicKey: KeyObject;
}

/** Accepts a PEM certificate or its bare base64 body (the form ZATCA's `binarySecurityToken` decodes to). */
export function readStampCertificate(certificate: string): StampCertificate {
  const body = certificate
    .replace(/-----BEGIN CERTIFICATE-----/, "")
    .replace(/-----END CERTIFICATE-----/, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");
  const x509 = new X509Certificate(der);
  const issuerName = x509.issuer
    .split("\n")
    .filter((l) => l.length > 0)
    .reverse()
    .join(", ");
  const publicKey = x509.publicKey;
  return {
    base64: body,
    issuerName,
    serialNumber: BigInt(`0x${x509.serialNumber}`).toString(10),
    publicKeySpki: new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
    signature: certificateSignature(new Uint8Array(der)),
    publicKey,
  };
}

/** DTG §5.2 step 3: base64 of the hex text of SHA-256 over the certificate's base64 text. */
export function certificateDigest(cert: StampCertificate): string {
  const hex = createHash("sha256").update(cert.base64, "utf8").digest("hex");
  return Buffer.from(hex, "utf8").toString("base64");
}

/** The `xades:SignedProperties` element, as it sits inside the stamp. */
export function signedPropertiesElement(input: {
  readonly signingTime: string;
  readonly certificate: StampCertificate;
}): XmlElement {
  return el(
    "xades:SignedProperties",
    { Id: "xadesSignedProperties" },
    el(
      "xades:SignedSignatureProperties",
      null,
      leaf("xades:SigningTime", input.signingTime),
      el(
        "xades:SigningCertificate",
        null,
        el(
          "xades:Cert",
          null,
          el(
            "xades:CertDigest",
            null,
            el("ds:DigestMethod", { Algorithm: "http://www.w3.org/2001/04/xmlenc#sha256" }),
            leaf("ds:DigestValue", certificateDigest(input.certificate)),
          ),
          el(
            "xades:IssuerSerial",
            null,
            leaf("ds:X509IssuerName", input.certificate.issuerName),
            leaf("ds:X509SerialNumber", input.certificate.serialNumber),
          ),
        ),
      ),
    ),
  );
}

/** The signed-properties digest: base64 of the hex text of SHA-256 over its Exclusive-C14N form. */
export function signedPropertiesDigest(signedProperties: XmlElement): string {
  const scope = new Map([
    ["xades", XADES_NS],
    ["ds", DS_NS],
  ]);
  const canonical = canonicalize(signedProperties, "exclusive", scope);
  const hex = createHash("sha256").update(canonical, "utf8").digest("hex");
  return Buffer.from(hex, "utf8").toString("base64");
}

// ---- QR (SFIS §4.1) -----------------------------------------------------------------------------

export interface ZatcaQrFields {
  readonly sellerName: string;
  readonly vatNumber: string;
  /** ISO 8601, e.g. `2022-02-21T12:13:57Z`. */
  readonly timestamp: string;
  readonly total: string;
  readonly vatTotal: string;
  /** Tag 6 — the invoice hash, carried as its base64 text. */
  readonly invoiceHash: string;
  /** Tag 7 — the ECDSA signature, carried as its base64 text. */
  readonly signature: string;
  /** Tag 8 — the stamp's public key, SubjectPublicKeyInfo DER. */
  readonly publicKey: Uint8Array;
  /** Tag 9 — simplified documents only: the CA's signature over the stamp certificate. */
  readonly certificateSignature?: Uint8Array;
}

/** The QR payload is limited by SFIS §4.1 to 700 base64 characters. */
export const ZATCA_QR_MAX_LENGTH = 700;

/**
 * SFIS §4.1: one byte of tag, one byte of length, the value. Tags 1–5 are UTF-8 text; 6–9 are carried
 * as their value bytes. A value longer than 255 bytes cannot be written in one length byte and is
 * refused rather than truncated (a seller name that long would make the QR unreadable).
 *
 * Tags 6 and 7 hold the hash and signature as the **base64 text** the document carries. That is an
 * **unverified convention** and the one place this module departs from the letter of SFIS §4.1,
 * which says tag 6's length "is 32 bytes" (the binary digest): every third-party client inspected
 * writes the text form, as the samples they were tested against do. ZATCA's compliance API decides
 * it at onboarding (ADR-0530, open question 1); the choice is this one function.
 */
/** SFIS §4.1's TLV: one byte of tag, one byte of length, the value; base64 of the concatenation. */
export function encodeTlv(entries: readonly (readonly [number, Uint8Array])[]): string {
  const parts: Uint8Array[] = [];
  for (const [tag, value] of entries) {
    if (value.length > 255)
      throw new Error(
        `QR tag ${tag.toString()} is ${value.length.toString()} bytes; one length byte holds 255`,
      );
    parts.push(Uint8Array.of(tag, value.length), value);
  }
  return Buffer.concat(parts.map((p) => Buffer.from(p))).toString("base64");
}

export function encodeZatcaQr(fields: ZatcaQrFields): string {
  const enc = new TextEncoder();
  const entries: [number, Uint8Array][] = [
    [1, enc.encode(fields.sellerName)],
    [2, enc.encode(fields.vatNumber)],
    [3, enc.encode(fields.timestamp)],
    [4, enc.encode(fields.total)],
    [5, enc.encode(fields.vatTotal)],
    [6, enc.encode(fields.invoiceHash)],
    [7, enc.encode(fields.signature)],
    [8, fields.publicKey],
  ];
  if (fields.certificateSignature !== undefined) entries.push([9, fields.certificateSignature]);
  const b64 = encodeTlv(entries);
  if (b64.length > ZATCA_QR_MAX_LENGTH)
    throw new Error(
      `the QR payload is ${b64.length.toString()} characters; SFIS §4.1 allows ${ZATCA_QR_MAX_LENGTH.toString()}`,
    );
  return b64;
}

/** The TLV entries of a QR payload, by tag; values as raw bytes. */
export function decodeZatcaQr(base64: string): Map<number, Uint8Array> {
  const buf = Buffer.from(base64, "base64");
  const out = new Map<number, Uint8Array>();
  let i = 0;
  while (i < buf.length) {
    const tag = buf[i];
    const len = buf[i + 1];
    if (tag === undefined || len === undefined || i + 2 + len > buf.length)
      throw new Error("malformed QR TLV");
    out.set(tag, new Uint8Array(buf.subarray(i + 2, i + 2 + len)));
    i += 2 + len;
  }
  return out;
}

// ---- assembly ------------------------------------------------------------------------------------

export interface StampInput {
  readonly document: XmlElement;
  readonly privateKey: KeyObject;
  readonly certificate: StampCertificate;
  /** `YYYY-MM-DDThh:mm:ss` — SFIS §2.2.1 req. 13: the EGS clock at signing. */
  readonly signingTime: string;
  /** Whether QR tag 9 is written (simplified documents and their notes, SFIS §4.1). */
  readonly simplified: boolean;
}

export interface StampedInvoice {
  readonly document: XmlElement;
  readonly invoiceHash: string;
  readonly signatureValue: string;
  readonly qr: string;
}

function invoiceTimestamp(document: XmlElement): string {
  return `${textOf(at(document, "cbc:IssueDate")) ?? ""}T${textOf(at(document, "cbc:IssueTime")) ?? ""}`;
}

/** Reads the figures the QR states **from the document**, so the two cannot disagree. */
function qrFieldsFrom(
  document: XmlElement,
): Pick<ZatcaQrFields, "sellerName" | "vatNumber" | "timestamp" | "total" | "vatTotal"> {
  const seller = at(document, "cac:AccountingSupplierParty/cac:Party");
  const totals = at(document, "cac:LegalMonetaryTotal");
  const currency = textOf(at(document, "cbc:DocumentCurrencyCode"));
  const vat = childElements(document, "cac:TaxTotal")
    .map((t) => at(t, "cbc:TaxAmount"))
    .find((a) => attr(a, "currencyID") === currency);
  return {
    sellerName: textOf(at(seller, "cac:PartyLegalEntity/cbc:RegistrationName")) ?? "",
    vatNumber: textOf(at(seller, "cac:PartyTaxScheme/cbc:CompanyID")) ?? "",
    timestamp: invoiceTimestamp(document),
    total: textOf(at(totals, "cbc:TaxInclusiveAmount")) ?? "",
    vatTotal: textOf(vat ?? null) ?? "",
  };
}

/**
 * Stamps an unsigned document (XIS/SFIS): computes the invoice hash, signs it, builds the XAdES block
 * and the QR code, and returns the document with the UBL extensions first, the QR reference after the
 * PIH reference and the `cac:Signature` marker before the supplier — the positions UBL 2.1's schema
 * orders them in. The hash is computed on the unsigned document and is unchanged by stamping, because
 * the three parts added are the three the hash excludes; `stampZatcaInvoice`'s test asserts that.
 */
export function stampZatcaInvoice(input: StampInput): StampedInvoice {
  const { document } = input;
  if (document.name !== "Invoice") throw new Error("not a UBL Invoice");
  const invoiceHash = zatcaInvoiceHash(document);
  const signatureValue = signInvoiceHash(invoiceHash, input.privateKey);
  const signedProperties = signedPropertiesElement({
    signingTime: input.signingTime,
    certificate: input.certificate,
  });
  const qr = encodeZatcaQr({
    ...qrFieldsFrom(document),
    invoiceHash,
    signature: signatureValue,
    publicKey: input.certificate.publicKeySpki,
    ...(input.simplified ? { certificateSignature: input.certificate.signature } : {}),
  });
  const transform = (xpath: string): XmlElement =>
    el(
      "ds:Transform",
      { Algorithm: "http://www.w3.org/TR/1999/REC-xpath-19991116" },
      leaf("ds:XPath", xpath),
    );
  const extensions = el(
    "ext:UBLExtensions",
    null,
    el(
      "ext:UBLExtension",
      null,
      leaf("ext:ExtensionURI", ZATCA_SIGNATURE_METHOD),
      el(
        "ext:ExtensionContent",
        null,
        el(
          "sig:UBLDocumentSignatures",
          { "xmlns:sig": SIG_NS, "xmlns:sac": SAC_NS, "xmlns:sbc": SBC_NS },
          el(
            "sac:SignatureInformation",
            null,
            leaf("cbc:ID", ZATCA_SIGNATURE_INFORMATION_ID),
            leaf("sbc:ReferencedSignatureID", ZATCA_REFERENCED_SIGNATURE_ID),
            el(
              "ds:Signature",
              { "xmlns:ds": DS_NS, Id: "signature" },
              el(
                "ds:SignedInfo",
                null,
                el("ds:CanonicalizationMethod", {
                  Algorithm: "http://www.w3.org/2006/12/xml-c14n11",
                }),
                el("ds:SignatureMethod", {
                  Algorithm: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256",
                }),
                el(
                  "ds:Reference",
                  { Id: "invoiceSignedData", URI: "" },
                  el(
                    "ds:Transforms",
                    null,
                    transform("not(//ancestor-or-self::ext:UBLExtensions)"),
                    transform("not(//ancestor-or-self::cac:Signature)"),
                    transform(
                      "not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])",
                    ),
                    el("ds:Transform", { Algorithm: "http://www.w3.org/2006/12/xml-c14n11" }),
                  ),
                  el("ds:DigestMethod", { Algorithm: "http://www.w3.org/2001/04/xmlenc#sha256" }),
                  leaf("ds:DigestValue", invoiceHash),
                ),
                el(
                  "ds:Reference",
                  {
                    Type: "http://www.w3.org/2000/09/xmldsig#SignatureProperties",
                    URI: "#xadesSignedProperties",
                  },
                  el("ds:DigestMethod", { Algorithm: "http://www.w3.org/2001/04/xmlenc#sha256" }),
                  leaf("ds:DigestValue", signedPropertiesDigest(signedProperties)),
                ),
              ),
              leaf("ds:SignatureValue", signatureValue),
              el(
                "ds:KeyInfo",
                null,
                el("ds:X509Data", null, leaf("ds:X509Certificate", input.certificate.base64)),
              ),
              el(
                "ds:Object",
                null,
                el(
                  "xades:QualifyingProperties",
                  { "xmlns:xades": XADES_NS, Target: "signature" },
                  signedProperties,
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const qrRef = el(
    "cac:AdditionalDocumentReference",
    null,
    leaf("cbc:ID", "QR"),
    el(
      "cac:Attachment",
      null,
      el("cbc:EmbeddedDocumentBinaryObject", { mimeCode: "text/plain" }, qr),
    ),
  );
  const signatureMarker = el(
    "cac:Signature",
    null,
    leaf("cbc:ID", ZATCA_REFERENCED_SIGNATURE_ID),
    leaf("cbc:SignatureMethod", ZATCA_SIGNATURE_METHOD),
  );
  const kids = document.children.filter(
    (c) => c.kind === "text" || !isExcludedFromInvoiceHash(c, document),
  );
  const out: (typeof kids)[number][] = [extensions];
  let placedQr = false;
  let placedSig = false;
  for (const c of kids) {
    if (c.kind === "element" && c.name === "cac:AccountingSupplierParty") {
      if (!placedQr) {
        out.push(qrRef);
        placedQr = true;
      }
      out.push(signatureMarker);
      placedSig = true;
    }
    out.push(c);
  }
  if (!placedQr || !placedSig)
    throw new Error("the document has no AccountingSupplierParty to place the stamp before");
  const stamped: XmlElement = { ...document, children: out };
  return { document: stamped, invoiceHash, signatureValue, qr };
}

/**
 * Re-derives a stamped document's invoice hash and checks its stamp: the `ds:DigestValue` equals the
 * recomputed hash, the signature verifies under the embedded certificate, and the QR's tag 6 and 7
 * state the same hash and signature. Used on this platform's own output and on a cleared document
 * ZATCA returns, whose own stamp is a second `ds:Signature`-bearing extension only when ZATCA adds one.
 */
export function verifyZatcaStamp(document: XmlElement): {
  readonly ok: boolean;
  readonly problems: readonly string[];
} {
  const problems: string[] = [];
  const hash = zatcaInvoiceHash(document);
  const sig = at(
    document,
    "ext:UBLExtensions/ext:UBLExtension/ext:ExtensionContent/sig:UBLDocumentSignatures/sac:SignatureInformation/ds:Signature",
  );
  if (sig === null) return { ok: false, problems: ["no stamp"] };
  const digest = childElements(at(sig, "ds:SignedInfo") ?? sig, "ds:Reference").find(
    (r) => attr(r, "Id") === "invoiceSignedData",
  );
  if (textOf(at(digest ?? null, "ds:DigestValue")) !== hash)
    problems.push("invoice digest does not match the document");
  const certText = textOf(at(sig, "ds:KeyInfo/ds:X509Data/ds:X509Certificate"));
  const sigValue = textOf(at(sig, "ds:SignatureValue"));
  if (certText === null || sigValue === null) {
    problems.push("stamp is missing its certificate or signature");
  } else {
    const cert = readStampCertificate(certText);
    if (!verifyInvoiceHashSignature(hash, sigValue, cert.publicKey))
      problems.push("signature does not verify");
    const qrRef = childElements(document, "cac:AdditionalDocumentReference").find(
      (r) => textOf(at(r, "cbc:ID")) === "QR",
    );
    const qrText = textOf(at(qrRef ?? null, "cac:Attachment/cbc:EmbeddedDocumentBinaryObject"));
    if (qrText === null) problems.push("no QR code");
    else {
      const tlv = decodeZatcaQr(qrText);
      if (new TextDecoder().decode(tlv.get(6) ?? new Uint8Array()) !== hash)
        problems.push("QR hash differs from the document");
      if (new TextDecoder().decode(tlv.get(7) ?? new Uint8Array()) !== sigValue)
        problems.push("QR signature differs from the stamp");
    }
  }
  // Every prefix used in the stamp must resolve (a namespace error makes the document unreadable).
  namespaceScopes(document);
  return { ok: problems.length === 0, problems };
}
