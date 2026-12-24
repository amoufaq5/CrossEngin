import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { deflateRawSync } from "node:zlib";

import { canonicalize, el, type XmlElement } from "@crossengin/xml";

import { samlCertificateKeyRefusal, strictBase64 } from "./saml-signature.js";
import {
  SAML_NS,
  SamlXmlRefused,
  attribute,
  childrenNamed,
  isElement,
  parseSamlDocument,
  simpleText,
  type SamlDocument,
} from "./saml-xml.js";
import {
  SAML_NAMEID_EMAIL,
  SAML_NAMEID_PERSISTENT,
  SAML_NAMEID_UNSPECIFIED,
} from "./saml-response.js";

/**
 * The messages a service provider writes and the metadata it reads (ADR-0576): an `AuthnRequest` for
 * the HTTP-Redirect binding, this SP's own metadata, an identity provider's metadata, and the
 * certificates it names.
 */

export const SAML_HTTP_REDIRECT_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
export const SAML_HTTP_POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";

/** A request ID: `_` and 40 hex characters, an xs:ID (an NCName must not start with a digit). */
export const SAML_REQUEST_ID_RE = /^_[0-9a-f]{40}$/;

export function newSamlRequestId(): string {
  return `_${randomBytes(20).toString("hex")}`;
}

// ---- certificates -------------------------------------------------------------------------------

export interface SamlCertificateInfo {
  /** The DER bytes as base64, whitespace removed — the form stored and compared. */
  readonly der: string;
  /** SHA-256 of the DER, lower-case hex with colons, as an operator reads it in an IdP console. */
  readonly sha256Fingerprint: string;
  readonly subject: string;
  readonly notBefore: string;
  readonly notAfter: string;
}

export type SamlCertificateParse =
  | { readonly ok: true; readonly certificate: X509Certificate; readonly info: SamlCertificateInfo }
  | { readonly ok: false; readonly detail: string };

/**
 * A certificate given as base64 DER (what metadata's `X509Certificate` holds) or as a PEM block.
 * Refused unless it parses, holds an RSA key of 2048 bits or more, and is not expired at `now`.
 *
 * Expiry is enforced although SAML practice often treats a metadata certificate as a bare key: a key
 * whose own certificate says it stopped being valid is a key nobody is still vouching for, and an
 * identity provider rotating its signing certificate publishes the new one before the old expires.
 */
export function parseSamlCertificate(text: string, now: Date): SamlCertificateParse {
  const body = text
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "");
  const der = strictBase64(body);
  if (der === null) return { ok: false, detail: "the certificate is not base64 DER or PEM" };
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(der);
  } catch {
    return { ok: false, detail: "the certificate does not parse as X.509" };
  }
  const keyRefusal = samlCertificateKeyRefusal(cert);
  if (keyRefusal !== null) return { ok: false, detail: keyRefusal };
  const notAfter = Date.parse(cert.validTo);
  const notBefore = Date.parse(cert.validFrom);
  if (!Number.isFinite(notAfter) || notAfter <= now.getTime()) {
    return { ok: false, detail: `the certificate expired at ${cert.validTo}` };
  }
  const hex = createHash("sha256").update(der).digest("hex");
  return {
    ok: true,
    certificate: cert,
    info: {
      der: der.toString("base64"),
      sha256Fingerprint: (hex.match(/../g) ?? []).join(":"),
      subject: cert.subject.replace(/\n/g, ", "),
      notBefore: Number.isFinite(notBefore) ? new Date(notBefore).toISOString() : cert.validFrom,
      notAfter: new Date(notAfter).toISOString(),
    },
  };
}

// ---- identity provider metadata ---------------------------------------------------------------

export interface SamlIdpMetadata {
  readonly entityId: string;
  /** The `SingleSignOnService` location for the HTTP-Redirect binding. */
  readonly ssoUrl: string;
  /** Signing certificates as base64 DER, in document order, de-duplicated. */
  readonly certificates: readonly string[];
  /** The `SingleLogoutService` location for the HTTP-Redirect binding, or `null` when it offers none (ADR-0581). */
  readonly sloUrl: string | null;
}

export type SamlIdpMetadataParse =
  | { readonly ok: true; readonly metadata: SamlIdpMetadata }
  | { readonly ok: false; readonly detail: string };

/** Metadata documents are read to this size. Entra ID's federation metadata is around 30 KiB. */
export const SAML_METADATA_MAX_BYTES = 512 * 1024;

function singleEntity(doc: SamlDocument): XmlElement | string {
  const root = doc.root;
  if (isElement(doc, root, SAML_NS.metadata, "EntityDescriptor")) return root;
  if (isElement(doc, root, SAML_NS.metadata, "EntitiesDescriptor")) {
    const inner = childrenNamed(doc, root, SAML_NS.metadata, "EntityDescriptor");
    const only = inner[0];
    if (inner.length === 1 && only !== undefined) return only;
    return `the metadata describes ${inner.length.toString()} entities; upload one identity provider's metadata`;
  }
  return "the document is not SAML metadata (no md:EntityDescriptor)";
}

/**
 * Reads an identity provider's metadata as an administrator uploads it. It is the administrator's
 * input, trusted as such: its own signature (if any) is not checked, and what was read is shown back
 * for them to confirm. Comments are stripped first — generated metadata carries them — but a DTD is
 * still refused by the strict parser.
 */
export function parseSamlIdpMetadata(xml: string): SamlIdpMetadataParse {
  if (Buffer.byteLength(xml, "utf8") > SAML_METADATA_MAX_BYTES) {
    return {
      ok: false,
      detail: `the metadata is larger than ${(SAML_METADATA_MAX_BYTES / 1024).toString()} KiB`,
    };
  }
  let doc: SamlDocument;
  try {
    doc = parseSamlDocument(xml.replace(/<!--[\s\S]*?-->/g, ""));
  } catch (err) {
    if (err instanceof SamlXmlRefused) return { ok: false, detail: err.detail };
    throw err;
  }
  const entity = singleEntity(doc);
  if (typeof entity === "string") return { ok: false, detail: entity };
  const entityId = attribute(entity, "entityID");
  if (entityId === null || entityId.trim() === "")
    return { ok: false, detail: "the EntityDescriptor has no entityID" };
  const idps = childrenNamed(doc, entity, SAML_NS.metadata, "IDPSSODescriptor").filter((d) =>
    (attribute(d, "protocolSupportEnumeration") ?? "").split(/\s+/).includes(SAML_NS.protocol),
  );
  const idp = idps[0];
  if (idps.length !== 1 || idp === undefined) {
    return { ok: false, detail: "the metadata has no single SAML 2.0 IDPSSODescriptor" };
  }
  const redirect = childrenNamed(doc, idp, SAML_NS.metadata, "SingleSignOnService").find(
    (s) => attribute(s, "Binding") === SAML_HTTP_REDIRECT_BINDING,
  );
  const ssoUrl = redirect === undefined ? null : attribute(redirect, "Location");
  if (ssoUrl === null || ssoUrl === "") {
    return {
      ok: false,
      detail: "the identity provider offers no SingleSignOnService for the HTTP-Redirect binding",
    };
  }
  const certificates: string[] = [];
  for (const kd of childrenNamed(doc, idp, SAML_NS.metadata, "KeyDescriptor")) {
    const use = attribute(kd, "use");
    if (use !== null && use !== "signing") continue;
    for (const ki of childrenNamed(doc, kd, SAML_NS.dsig, "KeyInfo")) {
      for (const xd of childrenNamed(doc, ki, SAML_NS.dsig, "X509Data")) {
        for (const xc of childrenNamed(doc, xd, SAML_NS.dsig, "X509Certificate")) {
          const der = strictBase64(simpleText(xc) ?? "");
          if (der === null)
            return { ok: false, detail: "an X509Certificate in the metadata is not base64" };
          const b64 = der.toString("base64");
          if (!certificates.includes(b64)) certificates.push(b64);
        }
      }
    }
  }
  if (certificates.length === 0)
    return { ok: false, detail: "the metadata names no signing certificate" };
  const sloService = childrenNamed(doc, idp, SAML_NS.metadata, "SingleLogoutService").find(
    (s) => attribute(s, "Binding") === SAML_HTTP_REDIRECT_BINDING,
  );
  const sloLocation = sloService === undefined ? null : attribute(sloService, "Location");
  return {
    ok: true,
    metadata: {
      entityId: entityId.trim(),
      ssoUrl,
      certificates,
      sloUrl: sloLocation === null || sloLocation === "" ? null : sloLocation,
    },
  };
}

// ---- this service provider ----------------------------------------------------------------------

/** The content-encryption algorithms this SP decrypts, in the order it prefers them (ADR-0581). */
export const SAML_SP_ENCRYPTION_METHODS: readonly string[] = [
  "http://www.w3.org/2009/xmlenc11#aes256-gcm",
  "http://www.w3.org/2009/xmlenc11#aes128-gcm",
  "http://www.w3.org/2001/04/xmlenc#aes256-cbc",
  "http://www.w3.org/2009/xmlenc11#rsa-oaep",
  "http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p",
];

export interface SamlSpMetadataInput {
  readonly entityId: string;
  readonly acsUrl: string;
  /** The SP's signing certificate (base64 DER), published with `use="signing"`; logout messages are signed with it. */
  readonly signingCertificate?: string | null;
  /**
   * Encryption certificates, current first then the previous one during a rotation, each published
   * with `use="encryption"`. An identity provider encrypts to whichever it imported; both still decrypt.
   */
  readonly encryptionCertificates?: readonly string[];
  /** The SingleLogoutService URL, HTTP-Redirect; published only when the SP can sign its logout messages. */
  readonly sloUrl?: string | null;
}

function keyDescriptor(
  use: "signing" | "encryption",
  certificate: string,
  withMethods: boolean,
): XmlElement {
  return el(
    "md:KeyDescriptor",
    { use },
    el("ds:KeyInfo", null, el("ds:X509Data", null, el("ds:X509Certificate", null, certificate))),
    withMethods
      ? SAML_SP_ENCRYPTION_METHODS.map((alg) => el("md:EncryptionMethod", { Algorithm: alg }))
      : null,
  );
}

/** This SP's metadata for one tenant, as an identity provider's administrator imports it. */
export function buildSamlSpMetadata(input: SamlSpMetadataInput): string {
  const signing = input.signingCertificate ?? null;
  const encryption = input.encryptionCertificates ?? [];
  const hasKeys = signing !== null || encryption.length > 0;
  const tree = el(
    "md:EntityDescriptor",
    hasKeys
      ? { "xmlns:md": SAML_NS.metadata, "xmlns:ds": SAML_NS.dsig, entityID: input.entityId }
      : { "xmlns:md": SAML_NS.metadata, entityID: input.entityId },
    el(
      "md:SPSSODescriptor",
      {
        AuthnRequestsSigned: "false",
        WantAssertionsSigned: "true",
        protocolSupportEnumeration: SAML_NS.protocol,
      },
      signing === null ? null : keyDescriptor("signing", signing, false),
      encryption.map((c) => keyDescriptor("encryption", c, true)),
      signing === null || input.sloUrl === undefined || input.sloUrl === null
        ? null
        : el("md:SingleLogoutService", {
            Binding: SAML_HTTP_REDIRECT_BINDING,
            Location: input.sloUrl,
          }),
      el("md:NameIDFormat", null, SAML_NAMEID_PERSISTENT),
      el("md:NameIDFormat", null, SAML_NAMEID_EMAIL),
      el("md:AssertionConsumerService", {
        Binding: SAML_HTTP_POST_BINDING,
        Location: input.acsUrl,
        index: "0",
        isDefault: "true",
      }),
    ),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n${canonicalize(tree, "inclusive")}`;
}

export interface SamlAuthnRequestInput {
  readonly requestId: string;
  readonly issueInstant: Date;
  readonly spEntityId: string;
  readonly acsUrl: string;
  readonly idpSsoUrl: string;
  readonly relayState: string;
}

/** The `AuthnRequest` XML, unsigned (`AuthnRequestsSigned="false"` in this SP's metadata). */
export function buildSamlAuthnRequestXml(input: Omit<SamlAuthnRequestInput, "relayState">): string {
  const tree = el(
    "samlp:AuthnRequest",
    {
      "xmlns:samlp": SAML_NS.protocol,
      "xmlns:saml": SAML_NS.assertion,
      ID: input.requestId,
      Version: "2.0",
      IssueInstant: input.issueInstant.toISOString(),
      Destination: input.idpSsoUrl,
      AssertionConsumerServiceURL: input.acsUrl,
      ProtocolBinding: SAML_HTTP_POST_BINDING,
    },
    el("saml:Issuer", null, input.spEntityId),
    el("samlp:NameIDPolicy", { Format: SAML_NAMEID_UNSPECIFIED, AllowCreate: "false" }),
  );
  return canonicalize(tree, "inclusive");
}

/**
 * The URL that sends a browser to the identity provider with the request, by the HTTP-Redirect
 * binding: the XML deflated (raw DEFLATE, RFC 1951), base64, as `SAMLRequest`, plus `RelayState`.
 * The IdP's own query parameters, if its URL carries any, are kept.
 */
export function buildSamlRedirectUrl(input: SamlAuthnRequestInput): string {
  const xml = buildSamlAuthnRequestXml(input);
  const url = new URL(input.idpSsoUrl);
  url.searchParams.set("SAMLRequest", deflateRawSync(Buffer.from(xml, "utf8")).toString("base64"));
  url.searchParams.set("RelayState", input.relayState);
  return url.toString();
}
