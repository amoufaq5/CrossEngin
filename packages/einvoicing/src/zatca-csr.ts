import {
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";

import {
  bitString,
  contextConstructed,
  integer,
  octetString,
  oid,
  printableString,
  sequence,
  set,
  utf8String,
  type Der,
} from "./der.js";

/**
 * The certificate signing request an EGS unit sends to obtain a compliance CSID.
 *
 * Source: ZATCA *Developer Portal Manual* §5.3 (the OpenSSL configuration on p. 92: subject `C`, `OU`,
 * `O`, `CN`; extension `1.3.6.1.4.1.311.20.2` = PrintableString template name; `subjectAltName =
 * dirName` with `SN`, `UID`, `title`, `registeredAddress`, `businessCategory`), and the *Detailed
 * Technical Guideline* §3.3.3 (what each field holds: the EGS serial `1-…|2-…|3-…`, the VAT number,
 * the four-digit functionality map, the branch location, the industry). The key is secp256k1, which
 * the guideline's own command names (`openssl ecparam -name secp256k1`).
 *
 * In that configuration `req_extensions` is assigned twice and the second (`req_ext`) wins, so the
 * request carries exactly the template-name and alternative-name extensions — not the `v3_req` key
 * usage lines above them. Reproduced as OpenSSL would emit it.
 */

/** The template name, by environment. The production value is in the manual; the other two are the
 * values ZATCA's sandbox and simulation portals require (unverified against a primary source here). */
export const ZATCA_CERTIFICATE_TEMPLATES = {
  production: "ZATCA-Code-Signing",
  simulation: "PREZATCA-Code-Signing",
  sandbox: "TSTZATCA-Code-Signing",
} as const;
export type ZatcaEnvironment = keyof typeof ZATCA_CERTIFICATE_TEMPLATES;

export interface ZatcaCsrInput {
  readonly environment: ZatcaEnvironment;
  /** CN: unique name or asset tracking number of the EGS unit. */
  readonly commonName: string;
  /** SN: `1-<solution provider>|2-<model or version>|3-<serial>`. */
  readonly serialNumber: string;
  /** UID: the 15-digit VAT number. */
  readonly vatNumber: string;
  /** OU: the branch, or for a VAT group member the 10-digit TIN (when the VAT number's 11th digit is 1). */
  readonly organizationUnit: string;
  /** O: the taxpayer's name. */
  readonly organizationName: string;
  /** C: ISO 3166 alpha-2. */
  readonly country: string;
  /** title: the functionality map `TSCZ` — `1100` for standard and simplified, `1000` standard only, `0100` simplified only. */
  readonly invoiceTypes: string;
  /** registeredAddress: where the unit is, preferably the national short address. */
  readonly location: string;
  /** businessCategory: the industry. */
  readonly industry: string;
}

const OID = {
  ecPublicKey: "1.2.840.10045.2.1",
  secp256k1: "1.3.132.0.10",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  extensionRequest: "1.2.840.113549.1.9.14",
  certificateTemplateName: "1.3.6.1.4.1.311.20.2",
  subjectAltName: "2.5.29.17",
  country: "2.5.4.6",
  organization: "2.5.4.10",
  organizationUnit: "2.5.4.11",
  commonName: "2.5.4.3",
  surname: "2.5.4.4",
  userId: "0.9.2342.19200300.100.1.1",
  title: "2.5.4.12",
  registeredAddress: "2.5.4.26",
  businessCategory: "2.5.4.15",
} as const;

/** A CSR field this platform will not send, named by the field. */
export class ZatcaCsrRefused extends Error {
  constructor(
    readonly field: string,
    detail: string,
  ) {
    super(`${field}: ${detail}`);
    this.name = "ZatcaCsrRefused";
  }
}

/** DTG §3.3.3: the checks ZATCA states for the CSR inputs, applied before anything is signed. */
export function validateZatcaCsrInput(input: ZatcaCsrInput): void {
  if (!/^3\d{13}3$/.test(input.vatNumber))
    throw new ZatcaCsrRefused("vatNumber", "must be 15 digits, starting and ending with 3");
  if (!/^[01]{4}$/.test(input.invoiceTypes) || input.invoiceTypes === "0000") {
    throw new ZatcaCsrRefused(
      "invoiceTypes",
      "must be four binary digits, not all zero (e.g. 1100)",
    );
  }
  if (!/^1-[^|]+\|2-[^|]+\|3-[^|]+$/.test(input.serialNumber)) {
    throw new ZatcaCsrRefused("serialNumber", "must read 1-<provider>|2-<model>|3-<serial>");
  }
  if (input.vatNumber[10] === "1" && !/^\d{10}$/.test(input.organizationUnit)) {
    throw new ZatcaCsrRefused(
      "organizationUnit",
      "a VAT group member's unit name must be its 10-digit TIN",
    );
  }
  if (!/^[A-Z]{2}$/.test(input.country))
    throw new ZatcaCsrRefused("country", "must be an ISO 3166 alpha-2 code");
  for (const f of [
    "commonName",
    "organizationUnit",
    "organizationName",
    "location",
    "industry",
  ] as const) {
    if (input[f].trim().length === 0)
      throw new ZatcaCsrRefused(f, "is required (DTG: all CSR fields are mandatory)");
  }
}

function rdn(type: string, value: Der): Der {
  return set(sequence(oid(type), value));
}

/** A fresh secp256k1 key pair, PEM. The private half never leaves the caller except sealed. */
export function generateZatcaKeyPair(): {
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  return {
    privateKeyPem: privateKey.export({ type: "sec1", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

/** The CSR, PEM. ZATCA's compliance API takes the base64 of this PEM text (`csrForZatcaApi`). */
export function buildZatcaCsr(input: ZatcaCsrInput, privateKey: KeyObject): string {
  validateZatcaCsrInput(input);
  const subject = sequence(
    rdn(OID.country, printableString(input.country)),
    rdn(OID.organizationUnit, utf8String(input.organizationUnit)),
    rdn(OID.organization, utf8String(input.organizationName)),
    rdn(OID.commonName, utf8String(input.commonName)),
  );
  const spki = new Uint8Array(createPublicKey(privateKey).export({ type: "spki", format: "der" }));
  const dirName = sequence(
    rdn(OID.surname, utf8String(input.serialNumber)),
    rdn(OID.userId, utf8String(input.vatNumber)),
    rdn(OID.title, utf8String(input.invoiceTypes)),
    rdn(OID.registeredAddress, utf8String(input.location)),
    rdn(OID.businessCategory, utf8String(input.industry)),
  );
  const extensions = sequence(
    sequence(
      oid(OID.certificateTemplateName),
      octetString(printableString(ZATCA_CERTIFICATE_TEMPLATES[input.environment])),
    ),
    // GeneralNames ::= SEQUENCE OF GeneralName; directoryName [4] is explicit because Name is a CHOICE.
    sequence(oid(OID.subjectAltName), octetString(sequence(contextConstructed(4, dirName)))),
  );
  const attributes = contextConstructed(0, sequence(oid(OID.extensionRequest), set(extensions)));
  const info = sequence(integer(0), subject, spki, attributes);
  const signature = cryptoSign("sha256", info, privateKey);
  const csr = sequence(
    info,
    sequence(oid(OID.ecdsaWithSha256)),
    bitString(new Uint8Array(signature)),
  );
  const b64 = Buffer.from(csr).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE REQUEST-----\n${lines.join("\n")}\n-----END CERTIFICATE REQUEST-----\n`;
}

/** The compliance API's `csr` field: the base64 of the PEM text (Developer Portal Manual §2.3.10.1). */
export function csrForZatcaApi(csrPem: string): string {
  return Buffer.from(csrPem, "utf8").toString("base64");
}
