import type { KeyObject, X509Certificate } from "node:crypto";

import {
  canonicalize,
  escapeAttribute,
  parseXml,
  XmlParseError,
  type XmlElement,
  type XmlNode,
} from "@crossengin/xml";

import {
  decryptSamlAssertion,
  readEncryptedAssertion,
  type SamlEncryptionRefusal,
} from "./saml-encryption.js";
import { verifyEnvelopedSignature, type SamlSignatureRefusal } from "./saml-signature.js";
import {
  SAML_MAX_XML_DEPTH,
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
 * ## Encrypted assertions (ADR-0581)
 *
 * The one assertion may instead arrive as one `EncryptedAssertion`, a direct child of the root. It is
 * decrypted with the tenant's service-provider keys and the decrypted `Assertion` takes its place, and
 * the document is then held to every rule above a second time — one assertion, unique IDs, signatures
 * only where a signature may be. What the two signatures cover is the subtle part, and decides
 * everything:
 *
 * - a **`Response` signature covers the ciphertext**, not the plaintext. It is verified over the
 *   document as received, *before* decrypting. Because the plaintext is a function of the signed
 *   ciphertext and this service provider's private key, a verified `Response` signature also
 *   authenticates the decrypted assertion — and it is the only thing that can, if the assertion
 *   inside carries no signature of its own. Once decrypted, that signature no longer matches the
 *   document (the bytes it signed are gone), so it is not verified again and never counts twice.
 * - an **`Assertion` signature is inside the ciphertext** and is verified over the decrypted
 *   assertion, against the configured certificates, exactly as an unencrypted one.
 * - anyone can encrypt anything to this service provider: its encryption certificate is published in
 *   its metadata. So encryption is never evidence of who wrote an assertion; with neither signature
 *   the response is `signature_absent`, as it would be unencrypted.
 * - **AES-CBC is decrypted only under a verified `Response` signature** (`encryption_unauthenticated`
 *   otherwise), so a modified CBC ciphertext is refused before any key touches it — CBC's
 *   malleability is the padding oracle that broke XML Encryption. GCM authenticates itself.
 *
 * A tenant that requires encryption refuses an unencrypted assertion (`assertion_not_encrypted`), and
 * one that holds no decryption key refuses an encrypted one (`assertion_encrypted`).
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
  "assertion_not_encrypted",
  "encryption_unauthenticated",
  "encryption_malformed",
  "encryption_algorithm_refused",
  "key_transport_refused",
  "decryption_failed",
] as const;
export type SamlResponseRefusal = (typeof SAML_RESPONSE_REFUSALS)[number];

// Compile-time: every signature refusal is a response refusal, so a verifier refusal passes through.
type _SignatureRefusalsCovered = SamlSignatureRefusal extends SamlResponseRefusal ? true : never;
const _signatureRefusalsCovered: _SignatureRefusalsCovered = true;
void _signatureRefusalsCovered;
type _EncryptionRefusalsCovered = SamlEncryptionRefusal extends SamlResponseRefusal ? true : never;
const _encryptionRefusalsCovered: _EncryptionRefusalsCovered = true;
void _encryptionRefusalsCovered;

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
  /**
   * This tenant's service-provider decryption keys, current first. Empty is the claim that the tenant
   * holds none, and an encrypted assertion is then refused (`assertion_encrypted`).
   */
  readonly decryptionKeys: readonly KeyObject[];
  /** The tenant requires encrypted assertions: an unencrypted one is refused (`assertion_not_encrypted`). */
  readonly requireEncryptedAssertion: boolean;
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
  /** The content encryption algorithm URI when the assertion arrived encrypted, else `null`. */
  readonly encryptedWith: string | null;
}

export type SamlResponseVerification =
  | ({ readonly ok: true } & SamlAssertedIdentity)
  | { readonly ok: false; readonly refusal: SamlResponseRefusal; readonly detail: string };

const no = (refusal: SamlResponseRefusal, detail: string): SamlResponseVerification => ({
  ok: false,
  refusal,
  detail,
});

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

function emailFrom(
  doc: SamlDocument,
  assertion: XmlElement,
  nameId: string,
  format: string | null,
): string | null {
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
      if (distinct.length === 1 && distinct[0] !== undefined && EMAIL_RE.test(distinct[0]))
        return distinct[0];
      return null;
    }
  }
  return null;
}

/** What the structural pass found: the one assertion, in the clear or encrypted. */
type Structure =
  | { readonly kind: "plain"; readonly assertion: XmlElement }
  | { readonly kind: "encrypted"; readonly encrypted: XmlElement };

function verifyStructure(doc: SamlDocument): SamlResponseVerification | Structure {
  const root = doc.root;
  if (!isElement(doc, root, SAML_NS.protocol, "Response"))
    return no("not_a_response", "the document is not a samlp:Response");
  if (attribute(root, "Version") !== "2.0")
    return no("version_unsupported", "the Response is not SAML 2.0");

  // Duplicate IDs anywhere make "the element with this ID" ambiguous, and a reference resolved to the
  // wrong one is exactly how a wrapped signature verifies.
  const seen = new Set<string>();
  for (const node of doc.elements) {
    for (const name of ID_ATTRIBUTES) {
      const v = attribute(node, name);
      if (v === null) continue;
      if (seen.has(v))
        return no("duplicate_id", `the ID ${JSON.stringify(v)} appears more than once`);
      seen.add(v);
    }
  }

  // Exactly one assertion in the whole document — in the clear or encrypted, never both and never two
  // — and it is a direct child of the root. Counting the two kinds together is what stops a signed
  // plaintext assertion riding beside an encrypted one the reader would decrypt and believe.
  const assertions = doc.elements.filter(
    (n) =>
      isElement(doc, n, SAML_NS.assertion, "Assertion") ||
      isElement(doc, n, SAML_NS.assertion, "EncryptedAssertion"),
  );
  const only = assertions[0];
  if (assertions.length !== 1 || only === undefined || doc.parentOf(only) !== root) {
    return no(
      "assertion_count",
      `a Response must carry exactly one Assertion or EncryptedAssertion, as a direct child; this one carries ${assertions.length.toString()}`,
    );
  }

  const statuses = childrenNamed(doc, root, SAML_NS.protocol, "Status");
  const statusCode =
    statuses.length === 1 && statuses[0] !== undefined
      ? childrenNamed(doc, statuses[0], SAML_NS.protocol, "StatusCode")
      : [];
  const code =
    statusCode.length === 1 && statusCode[0] !== undefined
      ? attribute(statusCode[0], "Value")
      : null;
  if (code !== SAML_STATUS_SUCCESS)
    return no("status_not_success", `the Response status is ${code ?? "(absent)"}`);
  return isElement(doc, only, SAML_NS.assertion, "EncryptedAssertion")
    ? { kind: "encrypted", encrypted: only }
    : { kind: "plain", assertion: only };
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

function idIndexOf(doc: SamlDocument): Map<string, XmlElement> {
  const idIndex = new Map<string, XmlElement>();
  for (const node of doc.elements) {
    for (const name of ID_ATTRIBUTES) {
      const v = attribute(node, name);
      if (v !== null) idIndex.set(v, node);
    }
  }
  return idIndex;
}

/**
 * The signatures of `doc` that may be present, each verified. `allowedParents` is where a signature
 * may sit; `skip` is a signature already verified elsewhere (the `Response` signature over the
 * ciphertext, in a decrypted document) and not verified again. Answers which elements the verified
 * signatures covered.
 */
function verifySignatures(
  doc: SamlDocument,
  allowedParents: readonly XmlElement[],
  certificates: readonly X509Certificate[],
  skip: (parent: XmlElement) => boolean,
): SamlResponseVerification | Set<XmlElement> {
  const signatures = doc.elements.filter((n) => isElement(doc, n, SAML_NS.dsig, "Signature"));
  const byParent = new Map<XmlElement, number>();
  for (const sig of signatures) {
    const parent = doc.parentOf(sig);
    if (parent === null || !allowedParents.includes(parent)) {
      return no(
        "signature_misplaced",
        "a Signature appears somewhere other than the Response or its Assertion",
      );
    }
    byParent.set(parent, (byParent.get(parent) ?? 0) + 1);
  }
  if ([...byParent.values()].some((n) => n > 1))
    return no("signature_misplaced", "an element carries more than one Signature");
  const idIndex = idIndexOf(doc);
  const covered = new Set<XmlElement>();
  for (const sig of signatures) {
    const parent = doc.parentOf(sig);
    if (parent === null || skip(parent)) continue;
    const verified = verifyEnvelopedSignature({ doc, signature: sig, idIndex, certificates });
    if (!verified.ok) return no(verified.refusal, verified.detail);
    if (verified.signedElement !== parent)
      return no("reference_invalid", "a signature does not cover the element it is enveloped in");
    covered.add(verified.signedElement);
  }
  return covered;
}

/** The namespace bindings in scope **at** `node`: its parent's, then its own declarations. */
function scopeAt(doc: SamlDocument, node: XmlElement): Map<string, string> {
  const scope = new Map(doc.inheritedScopeOf(node));
  for (const a of node.attributes) {
    if (a.name === "xmlns") scope.set("", a.value);
    else if (a.name.startsWith("xmlns:")) scope.set(a.name.slice(6), a.value);
  }
  return scope;
}

/**
 * The document with the `EncryptedAssertion` replaced by the decrypted element, re-parsed, so the
 * second pass reads a document like any other. The plaintext is parsed in the namespace context the
 * `EncryptedAssertion` had (XML Encryption's decrypt-and-replace), by the same strict reader, and the
 * declarations that context held are carried onto the element so its prefixes still resolve after
 * the splice. Exclusive C14N renders a namespace where it is used, not where it is declared, so the
 * carried declarations do not change what the assertion's own signature covers.
 */
function spliceDecrypted(
  doc: SamlDocument,
  encrypted: XmlElement,
  plaintext: string,
): SamlDocument | SamlResponseVerification {
  const scope = scopeAt(doc, encrypted);
  scope.delete("xml");
  const decls = [...scope.entries()]
    .map(([p, uri]) => `${p === "" ? "xmlns" : `xmlns:${p}`}="${escapeAttribute(uri)}"`)
    .join(" ");
  let wrapper: XmlElement;
  try {
    wrapper = parseXml(`<w ${decls}>${plaintext}</w>`, { maxDepth: SAML_MAX_XML_DEPTH + 1 });
  } catch (err) {
    if (err instanceof XmlParseError || err instanceof RangeError) {
      return no(
        "decryption_failed",
        `the decrypted content is not one well-formed element: ${err.message}`,
      );
    }
    throw err;
  }
  const kids = wrapper.children.filter((c) => c.kind === "element" || c.value.trim() !== "");
  const element = kids[0];
  if (kids.length !== 1 || element === undefined || element.kind !== "element") {
    return no("decryption_failed", "the decrypted content is not exactly one element");
  }
  const own = new Set(
    element.attributes
      .filter((a) => a.name === "xmlns" || a.name.startsWith("xmlns:"))
      .map((a) => a.name),
  );
  const carried = [...scope.entries()]
    .map(([p, uri]) => ({ name: p === "" ? "xmlns" : `xmlns:${p}`, value: uri }))
    .filter((a) => !own.has(a.name));
  const decrypted: XmlElement = { ...element, attributes: [...carried, ...element.attributes] };
  const replace = (n: XmlElement): XmlElement => ({
    ...n,
    children: n.children.map(
      (c): XmlNode => (c === encrypted ? decrypted : c.kind === "element" ? replace(c) : c),
    ),
  });
  const spliced = replace(doc.root);
  try {
    return parseSamlDocument(canonicalize(spliced, "inclusive"));
  } catch (err) {
    if (err instanceof SamlXmlRefused)
      return no("decryption_failed", `the decrypted assertion could not be read: ${err.detail}`);
    if (err instanceof Error)
      return no("decryption_failed", `the decrypted assertion could not be read: ${err.message}`);
    throw err;
  }
}

function verifyParsed(doc: SamlDocument, input: SamlVerifyInput): SamlResponseVerification {
  const structure = verifyStructure(doc);
  if (!("kind" in structure)) return structure;
  const root = doc.root;

  if (structure.kind === "plain") {
    if (input.requireEncryptedAssertion) {
      return no(
        "assertion_not_encrypted",
        "this workspace requires encrypted assertions; the identity provider sent one in the clear",
      );
    }
    const assertion = structure.assertion;
    const signatures = doc.elements.filter((n) => isElement(doc, n, SAML_NS.dsig, "Signature"));
    if (signatures.length === 0)
      return no("signature_absent", "neither the Response nor the Assertion is signed");
    const covered = verifySignatures(doc, [root, assertion], input.certificates, () => false);
    if (!(covered instanceof Set)) return covered;
    const signedBy = covered.has(assertion) ? "assertion" : covered.has(root) ? "response" : null;
    if (signedBy === null) return no("signature_absent", "no signature covers the Assertion");
    return verifyClaims(doc, assertion, signedBy, null, input);
  }

  // ---- encrypted: authenticate what can be authenticated before decrypting -----------------------
  if (input.decryptionKeys.length === 0) {
    return no(
      "assertion_encrypted",
      "the assertion is encrypted and this workspace holds no service-provider decryption key; generate the keys, or configure the identity provider not to encrypt",
    );
  }
  // In the document as received, the only place a signature may be is the root: the assertion is
  // ciphertext, and a signature inside the EncryptedAssertion's clear structure covers nothing.
  const outer = verifySignatures(doc, [root], input.certificates, () => false);
  if (!(outer instanceof Set)) return outer;
  const responseSigned = outer.has(root);

  const read = readEncryptedAssertion(doc, structure.encrypted);
  if (!read.ok) return no(read.refusal, read.detail);
  if (read.parts.content.mode === "cbc" && !responseSigned) {
    return no(
      "encryption_unauthenticated",
      "AES-CBC is accepted only when the Response is signed, so a modified ciphertext is refused before it is decrypted; sign the response, or encrypt with AES-GCM",
    );
  }
  const decrypted = decryptSamlAssertion({
    parts: read.parts,
    keys: input.decryptionKeys,
    ciphertextAuthenticated: responseSigned,
  });
  if (!decrypted.ok) return no(decrypted.refusal, decrypted.detail);

  // ---- the second pass, over the decrypted document ----------------------------------------------
  const inner = spliceDecrypted(doc, structure.encrypted, decrypted.plaintext);
  if ("ok" in inner) return inner;
  const second = verifyStructure(inner);
  if (!("kind" in second)) return second;
  if (second.kind !== "plain")
    return no("assertion_count", "the decrypted content is itself encrypted");
  const assertion = second.assertion;
  const innerRoot = inner.root;
  // The Response signature was verified over the ciphertext; over the decrypted bytes it cannot match,
  // so it is skipped here — it already counted. A Response that was unsigned cannot gain a root
  // signature by decryption, since the root is outside the ciphertext.
  const covered = verifySignatures(
    inner,
    [innerRoot, assertion],
    input.certificates,
    (parent) => parent === innerRoot,
  );
  if (!(covered instanceof Set)) return covered;
  const signedBy = covered.has(assertion) ? "assertion" : responseSigned ? "response" : null;
  if (signedBy === null) {
    return no(
      "signature_absent",
      "neither the Response nor the decrypted Assertion is signed; an encrypted assertion proves nothing about its author",
    );
  }
  return verifyClaims(inner, assertion, signedBy, read.parts.contentAlgorithm, input);
}

function verifyClaims(
  doc: SamlDocument,
  assertion: XmlElement,
  coversAssertion: "response" | "assertion",
  encryptedWith: string | null,
  input: SamlVerifyInput,
): SamlResponseVerification {
  const root = doc.root;
  const { expected } = input;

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

  if (attribute(assertion, "Version") !== "2.0")
    return no("version_unsupported", "the Assertion is not SAML 2.0");
  const assertionId = attribute(assertion, "ID");
  if (assertionId === null || assertionId === "")
    return no("xml_malformed", "the Assertion has no ID");
  const issuerEl = onlyChild(doc, assertion, SAML_NS.assertion, "Issuer");
  const issuer = issuerEl === null ? null : (simpleText(issuerEl)?.trim() ?? null);
  const issuerFormat = issuerEl === null ? null : attribute(issuerEl, "Format");
  if (
    issuer !== expected.idpEntityId ||
    (issuerFormat !== null && issuerFormat !== ENTITY_FORMAT)
  ) {
    return no("issuer_mismatch", `the Assertion was issued by ${issuer ?? "(nobody)"}`);
  }

  const issued = instant(attribute(assertion, "IssueInstant"));
  if (issued === null)
    return no("xml_malformed", "the Assertion's IssueInstant is not a UTC instant");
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
  if (nb !== null && nb > nowMs + skewMs)
    return no("not_yet_valid", "the Assertion's Conditions are not yet valid");
  if (noa !== null && nowMs - skewMs >= noa)
    return no("expired", "the Assertion's Conditions have expired");
  // Several AudienceRestrictions are ANDed (SAML core §2.5.1.4), so every one must name this SP.
  const restrictions = childrenNamed(doc, conditions, SAML_NS.assertion, "AudienceRestriction");
  if (restrictions.length === 0)
    return no("audience_mismatch", "the Assertion is restricted to no audience");
  for (const r of restrictions) {
    const audiences = childrenNamed(doc, r, SAML_NS.assertion, "Audience").map(
      (a) => simpleText(a)?.trim() ?? "",
    );
    if (!audiences.includes(expected.spEntityId)) {
      return no(
        "audience_mismatch",
        `the Assertion is for ${audiences.join(", ") || "(no audience)"}`,
      );
    }
  }

  const subject = onlyChild(doc, assertion, SAML_NS.assertion, "Subject");
  const nameIdEl = subject === null ? null : onlyChild(doc, subject, SAML_NS.assertion, "NameID");
  const nameId = nameIdEl === null ? null : (simpleText(nameIdEl)?.trim() ?? null);
  if (
    subject === null ||
    nameIdEl === null ||
    nameId === null ||
    nameId === "" ||
    nameId.length > 1024
  ) {
    return no("subject_absent", "the Assertion names no subject");
  }
  const nameIdFormat = attribute(nameIdEl, "Format");
  // A transient identifier changes every sign-in, so it cannot be linked to a person and every second
  // sign-in would look like an address moving to a new account.
  if (nameIdFormat === SAML_NAMEID_TRANSIENT) {
    return no(
      "name_id_transient",
      "a transient NameID cannot be linked to a user; configure a persistent or email NameID",
    );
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
  if (firstAuthn === undefined)
    return no("authn_statement_absent", "the Assertion carries no AuthnStatement");

  return {
    ok: true,
    nameId,
    nameIdFormat,
    email: emailFrom(doc, assertion, nameId, nameIdFormat),
    assertionId,
    sessionIndex: attribute(firstAuthn, "SessionIndex"),
    signedBy: coversAssertion,
    encryptedWith,
  };
}
