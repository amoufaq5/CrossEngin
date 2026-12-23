import type { X509Certificate } from "node:crypto";

import type { XmlElement } from "@crossengin/xml";

import { verifyEnvelopedSignature, type SamlSignatureRefusal } from "./saml-signature.js";
import {
  SAML_NS,
  SamlXmlRefused,
  attribute,
  childrenNamed,
  isElement,
  onlyChild,
  parseSamlDocument,
  simpleText,
  type SamlDocument,
} from "./saml-xml.js";

/**
 * Validating a SAML 2.0 `Response` posted to an assertion consumer service (ADR-0576): the pure half
 * of SAML sign-in. The I/O — which request this answers, whether it was already used, who the person
 * is — belongs to the caller; this answers whether the document is a valid, signed, current answer to
 * that request for this service provider, and what it asserts.
 *
 * Every check fails closed and names its refusal. The order is the order the facts become
 * trustworthy: shape first (one `Response`, exactly one `Assertion`, no encrypted assertion, unique
 * IDs, signatures only where a signature may be), then the signature — and only after the signature
 * holds is anything inside the assertion believed.
 *
 * ## Signature wrapping
 *
 * The classic attack keeps a validly signed element somewhere in the document and puts a forged
 * assertion where the consumer looks. Four facts close it here, together:
 *
 * 1. the document holds **exactly one** `saml:Assertion` element anywhere, and it is a direct child
 *    of the root `Response` — there is no second copy to sign or to read;
 * 2. every `ID`, `Id` and `id` value in the document is unique, so a reference resolves to one
 *    element;
 * 3. a signature is accepted only as a direct child of the root or of that assertion, and only over
 *    its own parent (enveloped) — a signature anywhere else is a refusal, not something skipped;
 * 4. the element read is the **same object** the signature was verified over: the root, whose one
 *    assertion is inside the signed bytes, or the assertion itself.
 *
 * Every signature present must verify; at least one must cover the assertion.
 *
 * Encrypted assertions are refused by name (`assertion_encrypted`): decrypting one needs a private key
 * per tenant that this deployment would have to hold and publish, which is a decision ADR-0576 does
 * not take.
 */

export const SAML_STATUS_SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
export const SAML_BEARER_METHOD = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
export const SAML_NAMEID_TRANSIENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";
export const SAML_NAMEID_PERSISTENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
export const SAML_NAMEID_EMAIL = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
export const SAML_NAMEID_UNSPECIFIED = "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified";
const ENTITY_FORMAT = "urn:oasis:names:tc:SAML:2.0:nameid-format:entity";

/**
 * Attribute names an identity provider puts an address under. Entra ID and ADFS use the WS-Federation
 * claim URI, Okta and Google commonly `email`, LDAP-flavoured providers `mail` or its OID.
 */
export const SAML_EMAIL_ATTRIBUTE_NAMES: readonly string[] = [
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
  "email",
  "mail",
  "emailaddress",
  "emailAddress",
];

export const SAML_RESPONSE_REFUSALS = [
  "xml_malformed",
  "not_a_response",
  "version_unsupported",
  "status_not_success",
  "assertion_encrypted",
  "assertion_count",
  "duplicate_id",
  "signature_absent",
  "signature_misplaced",
  "signature_malformed",
  "signature_algorithm_refused",
  "digest_algorithm_refused",
  "transform_refused",
  "canonicalization_refused",
  "reference_invalid",
  "digest_mismatch",
  "signature_invalid",
  "no_usable_certificate",
  "destination_mismatch",
  "in_response_to_mismatch",
  "issuer_mismatch",
  "conditions_absent",
  "not_yet_valid",
  "expired",
  "audience_mismatch",
  "subject_absent",
  "subject_confirmation_invalid",
  "name_id_transient",
  "authn_statement_absent",
  "assertion_too_old",
] as const;
export type SamlResponseRefusal = (typeof SAML_RESPONSE_REFUSALS)[number];

// Compile-time: every signature refusal is a response refusal, so a verifier refusal passes through.
type _SignatureRefusalsCovered = SamlSignatureRefusal extends SamlResponseRefusal ? true : never;
const _signatureRefusalsCovered: _SignatureRefusalsCovered = true;
void _signatureRefusalsCovered;

export interface SamlExpectations {
  /** The identity provider's entity ID, which the assertion's `Issuer` must equal exactly. */
  readonly idpEntityId: string;
  /** This service provider's entity ID for the tenant, which an `Audience` must equal. */
  readonly spEntityId: string;
  /** The ACS URL the response was posted to, which `Destination` and `Recipient` must equal. */
  readonly acsUrl: string;
  /** The `ID` of the `AuthnRequest` this server issued, which `InResponseTo` must equal. */
  readonly requestId: string;
}

export interface SamlVerifyInput {
  /** The decoded `SAMLResponse` — UTF-8 XML, already base64-decoded by the caller. */
  readonly xml: string;
  readonly certificates: readonly X509Certificate[];
  readonly expected: SamlExpectations;
  readonly now: Date;
  readonly clockSkewSeconds: number;
  /** How old the assertion's `IssueInstant` may be. */
  readonly maxAssertionAgeSeconds: number;
}

export interface SamlAssertedIdentity {
  readonly nameId: string;
  readonly nameIdFormat: string | null;
  /** The address the assertion carries, lower-cased, or `null` when it carries none. */
  readonly email: string | null;
  readonly assertionId: string;
  readonly sessionIndex: string | null;
  /** Which element the accepted signature covered. */
  readonly signedBy: "response" | "assertion";
}

export type SamlResponseVerification =
  | ({ readonly ok: true } & SamlAssertedIdentity)
  | { readonly ok: false; readonly refusal: SamlResponseRefusal; readonly detail: string };

const no = (refusal: SamlResponseRefusal, detail: string): SamlResponseVerification => ({ ok: false, refusal, detail });

const ID_ATTRIBUTES = ["ID", "Id", "id"];

/** xs:dateTime as SAML writes it: UTC, `Z`, optional fraction. Anything else is not an instant here. */
function instant(value: string | null): number | null {
  if (value === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function textOfOnly(doc: SamlDocument, node: XmlElement, ns: string, local: string): string | null {
  const child = onlyChild(doc, node, ns, local);
  if (child === null) return null;
  const t = simpleText(child);
  return t === null ? null : t.trim();
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}$/;

function emailFrom(doc: SamlDocument, assertion: XmlElement, nameId: string, format: string | null): string | null {
  if (format === SAML_NAMEID_EMAIL && EMAIL_RE.test(nameId)) return nameId.toLowerCase();
  for (const statement of childrenNamed(doc, assertion, SAML_NS.assertion, "AttributeStatement")) {
    for (const attr of childrenNamed(doc, statement, SAML_NS.assertion, "Attribute")) {
      const name = attribute(attr, "Name");
      if (name === null || !SAML_EMAIL_ATTRIBUTE_NAMES.includes(name)) continue;
      const values = childrenNamed(doc, attr, SAML_NS.assertion, "AttributeValue")
        .map((v) => simpleText(v)?.trim() ?? "")
        .filter((v) => v !== "");
      // Two different addresses under one name is not an address; one address repeated is.
      const distinct = [...new Set(values.map((v) => v.toLowerCase()))];
      if (distinct.length === 1 && distinct[0] !== undefined && EMAIL_RE.test(distinct[0])) return distinct[0];
      return null;
    }
  }
  return null;
}

function verifyStructure(doc: SamlDocument): SamlResponseVerification | XmlElement {
  const root = doc.root;
  if (!isElement(doc, root, SAML_NS.protocol, "Response")) return no("not_a_response", "the document is not a samlp:Response");
  if (attribute(root, "Version") !== "2.0") return no("version_unsupported", "the Response is not SAML 2.0");

  // Duplicate IDs anywhere make "the element with this ID" ambiguous, and a reference resolved to the
  // wrong one is exactly how a wrapped signature verifies.
  const seen = new Set<string>();
  for (const node of doc.elements) {
    for (const name of ID_ATTRIBUTES) {
      const v = attribute(node, name);
      if (v === null) continue;
      if (seen.has(v)) return no("duplicate_id", `the ID ${JSON.stringify(v)} appears more than once`);
      seen.add(v);
    }
  }

  const encrypted = doc.elements.filter((n) => isElement(doc, n, SAML_NS.assertion, "EncryptedAssertion"));
  if (encrypted.length > 0) {
    return no("assertion_encrypted", "encrypted assertions are not accepted; configure the identity provider to sign without encrypting");
  }
  const assertions = doc.elements.filter((n) => isElement(doc, n, SAML_NS.assertion, "Assertion"));
  const assertion = assertions[0];
  if (assertions.length !== 1 || assertion === undefined || doc.parentOf(assertion) !== root) {
    return no(
      "assertion_count",
      `a Response must carry exactly one Assertion, as a direct child; this one carries ${assertions.length.toString()}`,
    );
  }

  const statuses = childrenNamed(doc, root, SAML_NS.protocol, "Status");
  const statusCode = statuses.length === 1 && statuses[0] !== undefined
    ? childrenNamed(doc, statuses[0], SAML_NS.protocol, "StatusCode")
    : [];
  const code = statusCode.length === 1 && statusCode[0] !== undefined ? attribute(statusCode[0], "Value") : null;
  if (code !== SAML_STATUS_SUCCESS) return no("status_not_success", `the Response status is ${code ?? "(absent)"}`);
  return assertion;
}

/** Verifies a SAML `Response`. Never throws for anything in the document. */
export function verifySamlResponse(input: SamlVerifyInput): SamlResponseVerification {
  let doc: SamlDocument;
  try {
    doc = parseSamlDocument(input.xml);
  } catch (err) {
    if (err instanceof SamlXmlRefused) return no("xml_malformed", err.detail);
    throw err;
  }
  try {
    return verifyParsed(doc, input);
  } catch (err) {
    // `onlyChild` refuses a second copy of a singular element by throwing; that is a malformed message.
    if (err instanceof SamlXmlRefused) return no("xml_malformed", err.detail);
    throw err;
  }
}

function verifyParsed(doc: SamlDocument, input: SamlVerifyInput): SamlResponseVerification {
  const structure = verifyStructure(doc);
  if (!("kind" in structure)) return structure;
  const assertion = structure;
  const root = doc.root;
  const { expected } = input;

  // ---- signatures ---------------------------------------------------------------------------------
  const signatures = doc.elements.filter((n) => isElement(doc, n, SAML_NS.dsig, "Signature"));
  if (signatures.length === 0) return no("signature_absent", "neither the Response nor the Assertion is signed");
  for (const sig of signatures) {
    const parent = doc.parentOf(sig);
    if (parent !== root && parent !== assertion) {
      return no("signature_misplaced", "a Signature appears somewhere other than the Response or its Assertion");
    }
  }
  if (signatures.filter((s) => doc.parentOf(s) === root).length > 1 || signatures.filter((s) => doc.parentOf(s) === assertion).length > 1) {
    return no("signature_misplaced", "an element carries more than one Signature");
  }
  const idIndex = new Map<string, XmlElement>();
  for (const node of doc.elements) {
    for (const name of ID_ATTRIBUTES) {
      const v = attribute(node, name);
      if (v !== null) idIndex.set(v, node);
    }
  }
  let coversAssertion: "response" | "assertion" | null = null;
  for (const sig of signatures) {
    const verified = verifyEnvelopedSignature({ doc, signature: sig, idIndex, certificates: input.certificates });
    if (!verified.ok) return no(verified.refusal, verified.detail);
    if (verified.signedElement === root) coversAssertion = coversAssertion ?? "response";
    else if (verified.signedElement === assertion) coversAssertion = "assertion";
    else return no("reference_invalid", "a signature covers neither the Response nor its Assertion");
  }
  if (coversAssertion === null) return no("signature_absent", "no signature covers the Assertion");

  // ---- from here on the assertion is the signed object, and its contents are believed ------------
  const nowMs = input.now.getTime();
  const skewMs = input.clockSkewSeconds * 1000;

  const destination = attribute(root, "Destination");
  if (destination !== null && destination !== expected.acsUrl) {
    return no("destination_mismatch", `the Response was addressed to ${destination}`);
  }
  // Without a signature over the Response its Destination is not evidence, so its absence is only
  // tolerated when the assertion is what was signed (its Recipient is checked below).
  if (destination === null && coversAssertion === "response") {
    return no("destination_mismatch", "a signed Response must name its Destination");
  }
  const responseInResponseTo = attribute(root, "InResponseTo");
  if (responseInResponseTo !== null && responseInResponseTo !== expected.requestId) {
    return no("in_response_to_mismatch", "the Response answers a different request");
  }
  const responseIssuer = textOfOnly(doc, root, SAML_NS.assertion, "Issuer");
  if (responseIssuer !== null && responseIssuer !== expected.idpEntityId) {
    return no("issuer_mismatch", `the Response was issued by ${responseIssuer}`);
  }

  if (attribute(assertion, "Version") !== "2.0") return no("version_unsupported", "the Assertion is not SAML 2.0");
  const assertionId = attribute(assertion, "ID");
  if (assertionId === null || assertionId === "") return no("xml_malformed", "the Assertion has no ID");
  const issuerEl = onlyChild(doc, assertion, SAML_NS.assertion, "Issuer");
  const issuer = issuerEl === null ? null : simpleText(issuerEl)?.trim() ?? null;
  const issuerFormat = issuerEl === null ? null : attribute(issuerEl, "Format");
  if (issuer !== expected.idpEntityId || (issuerFormat !== null && issuerFormat !== ENTITY_FORMAT)) {
    return no("issuer_mismatch", `the Assertion was issued by ${issuer ?? "(nobody)"}`);
  }

  const issued = instant(attribute(assertion, "IssueInstant"));
  if (issued === null) return no("xml_malformed", "the Assertion's IssueInstant is not a UTC instant");
  if (issued > nowMs + skewMs) return no("not_yet_valid", "the Assertion was issued in the future");
  if (nowMs - issued > input.maxAssertionAgeSeconds * 1000 + skewMs) {
    return no("assertion_too_old", "the Assertion was issued too long ago to be a fresh sign-in");
  }

  const conditions = onlyChild(doc, assertion, SAML_NS.assertion, "Conditions");
  if (conditions === null) return no("conditions_absent", "the Assertion carries no Conditions");
  const notBefore = attribute(conditions, "NotBefore");
  const notOnOrAfter = attribute(conditions, "NotOnOrAfter");
  const nb = notBefore === null ? null : instant(notBefore);
  const noa = notOnOrAfter === null ? null : instant(notOnOrAfter);
  if ((notBefore !== null && nb === null) || (notOnOrAfter !== null && noa === null)) {
    return no("xml_malformed", "a Conditions bound is not a UTC instant");
  }
  if (nb !== null && nb > nowMs + skewMs) return no("not_yet_valid", "the Assertion's Conditions are not yet valid");
  if (noa !== null && nowMs - skewMs >= noa) return no("expired", "the Assertion's Conditions have expired");
  // Several AudienceRestrictions are ANDed (SAML core §2.5.1.4), so every one must name this SP.
  const restrictions = childrenNamed(doc, conditions, SAML_NS.assertion, "AudienceRestriction");
  if (restrictions.length === 0) return no("audience_mismatch", "the Assertion is restricted to no audience");
  for (const r of restrictions) {
    const audiences = childrenNamed(doc, r, SAML_NS.assertion, "Audience").map((a) => simpleText(a)?.trim() ?? "");
    if (!audiences.includes(expected.spEntityId)) {
      return no("audience_mismatch", `the Assertion is for ${audiences.join(", ") || "(no audience)"}`);
    }
  }

  const subject = onlyChild(doc, assertion, SAML_NS.assertion, "Subject");
  const nameIdEl = subject === null ? null : onlyChild(doc, subject, SAML_NS.assertion, "NameID");
  const nameId = nameIdEl === null ? null : simpleText(nameIdEl)?.trim() ?? null;
  if (subject === null || nameIdEl === null || nameId === null || nameId === "" || nameId.length > 1024) {
    return no("subject_absent", "the Assertion names no subject");
  }
  const nameIdFormat = attribute(nameIdEl, "Format");
  // A transient identifier changes every sign-in, so it cannot be linked to a person and every second
  // sign-in would look like an address moving to a new account.
  if (nameIdFormat === SAML_NAMEID_TRANSIENT) {
    return no("name_id_transient", "a transient NameID cannot be linked to a user; configure a persistent or email NameID");
  }
  const confirmations = childrenNamed(doc, subject, SAML_NS.assertion, "SubjectConfirmation");
  const confirmed = confirmations.some((c) => {
    if (attribute(c, "Method") !== SAML_BEARER_METHOD) return false;
    const data = childrenNamed(doc, c, SAML_NS.assertion, "SubjectConfirmationData");
    const d = data[0];
    if (data.length !== 1 || d === undefined) return false;
    // A bearer confirmation must not carry NotBefore (Web Browser SSO profile §4.1.4.2).
    if (attribute(d, "NotBefore") !== null) return false;
    const until = instant(attribute(d, "NotOnOrAfter"));
    return (
      attribute(d, "Recipient") === expected.acsUrl &&
      attribute(d, "InResponseTo") === expected.requestId &&
      until !== null &&
      nowMs - skewMs < until
    );
  });
  if (!confirmed) {
    return no(
      "subject_confirmation_invalid",
      "no bearer SubjectConfirmation names this ACS URL and this request and is still valid",
    );
  }

  const authn = childrenNamed(doc, assertion, SAML_NS.assertion, "AuthnStatement");
  const firstAuthn = authn[0];
  if (firstAuthn === undefined) return no("authn_statement_absent", "the Assertion carries no AuthnStatement");

  return {
    ok: true,
    nameId,
    nameIdFormat,
    email: emailFrom(doc, assertion, nameId, nameIdFormat),
    assertionId,
    sessionIndex: attribute(firstAuthn, "SessionIndex"),
    signedBy: coversAssertion,
  };
}
