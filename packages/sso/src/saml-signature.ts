import {
  createHash,
  timingSafeEqual,
  verify as verifySignature,
  type X509Certificate,
} from "node:crypto";

import { canonicalize, without, type XmlElement } from "@crossengin/xml";

import {
  SAML_NS,
  attribute,
  childrenNamed,
  isElement,
  simpleText,
  type SamlDocument,
} from "./saml-xml.js";

/**
 * XML Signature verification for one enveloped signature, as SAML uses it (ADR-0576) — and nothing
 * wider.
 *
 * XML Signature is a large specification and every optional part of it is a place a signature can
 * verify over bytes the consumer then does not read. So this accepts exactly the profile identity
 * providers emit for Web Browser SSO and refuses the rest by name:
 *
 * - one `Reference`, whose `URI` is `#<id>` naming the element the `Signature` is a **direct child
 *   of** — an enveloped signature over its own parent, resolved through an ID index the caller built
 *   with duplicates refused, so "the element signed" is one object in the tree and the caller reads
 *   that same object;
 * - transforms exactly `enveloped-signature` then Exclusive C14N (an `InclusiveNamespaces` list
 *   honoured), canonicalisation of `SignedInfo` by Exclusive C14N — no XPath, no XSLT, no
 *   `#WithComments`, no inclusive C14N;
 * - `rsa-sha256` or `rsa-sha512` over SHA-256 or SHA-512 digests; SHA-1 in either place is refused;
 * - the key is one of the certificates the tenant configured. `KeyInfo` is never read: a key the
 *   message carries is a key the message's author chose.
 *
 * The canonical bytes come from `@crossengin/xml`, the canonicaliser e-invoicing signs with, so there
 * is one canonical form in the workspace.
 */

export const SAML_SIGNATURE_METHODS: Readonly<Record<string, "sha256" | "sha512">> = Object.freeze({
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": "sha256",
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": "sha512",
});

export const SAML_DIGEST_METHODS: Readonly<Record<string, "sha256" | "sha512">> = Object.freeze({
  "http://www.w3.org/2001/04/xmlenc#sha256": "sha256",
  "http://www.w3.org/2001/04/xmlenc#sha512": "sha512",
});

const ENVELOPED_TRANSFORM = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

/** RSA keys shorter than this are refused, as `id-token-verify.ts` refuses them for OIDC. */
export const SAML_MIN_RSA_BITS = 2048;

export const SAML_SIGNATURE_REFUSALS = [
  "signature_malformed",
  "signature_algorithm_refused",
  "digest_algorithm_refused",
  "transform_refused",
  "canonicalization_refused",
  "reference_invalid",
  "digest_mismatch",
  "signature_invalid",
  "no_usable_certificate",
] as const;
export type SamlSignatureRefusal = (typeof SAML_SIGNATURE_REFUSALS)[number];

export type SamlSignatureVerification =
  | { readonly ok: true; readonly signedElement: XmlElement; readonly certificateIndex: number }
  | { readonly ok: false; readonly refusal: SamlSignatureRefusal; readonly detail: string };

const fail = (refusal: SamlSignatureRefusal, detail: string): SamlSignatureVerification => ({
  ok: false,
  refusal,
  detail,
});

/**
 * Strict base64: whitespace (which XML Signature allows inside the value) removed, then nothing but
 * the alphabet and padding. `Buffer.from(…, "base64")` alone skips characters it does not know, so
 * two different strings would decode to one value.
 */
export function strictBase64(text: string): Buffer | null {
  const compact = text.replace(/[\s]/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact))
    return null;
  return Buffer.from(compact, "base64");
}

/** Whether a certificate's key can verify a SAML signature here: RSA of at least 2048 bits. */
export function samlCertificateKeyRefusal(cert: X509Certificate): string | null {
  const key = cert.publicKey;
  if (key.asymmetricKeyType !== "rsa")
    return `the certificate's key is ${key.asymmetricKeyType ?? "unknown"}, not RSA`;
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < SAML_MIN_RSA_BITS)
    return `the certificate's RSA key is ${bits.toString()} bits; at least ${SAML_MIN_RSA_BITS.toString()} are required`;
  return null;
}

/** The `PrefixList` of an `ec:InclusiveNamespaces` child, which is the only child a C14N method may carry. */
function inclusivePrefixesOf(doc: SamlDocument, method: XmlElement): readonly string[] | null {
  const kids = method.children.filter((c) => c.kind === "element");
  if (kids.length === 0) return [];
  if (kids.length > 1) return null;
  const only = kids[0];
  if (only?.kind !== "element" || !isElement(doc, only, SAML_NS.excC14n, "InclusiveNamespaces"))
    return null;
  const list = attribute(only, "PrefixList") ?? "";
  return list.split(/\s+/).filter((p) => p !== "");
}

function onlyElementChildren(
  doc: SamlDocument,
  node: XmlElement,
  allowed: readonly string[],
): boolean {
  for (const c of node.children) {
    if (c.kind === "text") {
      if (c.value.trim() !== "") return false;
      continue;
    }
    if (doc.namespaceOf(c) !== SAML_NS.dsig || !allowed.includes(doc.localOf(c))) return false;
  }
  return true;
}

/**
 * Verifies `signature` (a `ds:Signature` element in `doc`) against the configured certificates.
 * `idIndex` is the document's ID attributes, built by the caller with duplicates already refused.
 */
export function verifyEnvelopedSignature(input: {
  readonly doc: SamlDocument;
  readonly signature: XmlElement;
  readonly idIndex: ReadonlyMap<string, XmlElement>;
  readonly certificates: readonly X509Certificate[];
}): SamlSignatureVerification {
  const { doc, signature } = input;
  if (!isElement(doc, signature, SAML_NS.dsig, "Signature"))
    return fail("signature_malformed", "not a ds:Signature");
  // ds:Object is where a wrapping attack hides a second copy of the signed content; nothing SAML
  // needs lives there, so its presence is a refusal rather than something to ignore.
  if (!onlyElementChildren(doc, signature, ["SignedInfo", "SignatureValue", "KeyInfo"])) {
    return fail(
      "signature_malformed",
      "a Signature may hold SignedInfo, SignatureValue and KeyInfo only",
    );
  }
  const signedInfos = childrenNamed(doc, signature, SAML_NS.dsig, "SignedInfo");
  const values = childrenNamed(doc, signature, SAML_NS.dsig, "SignatureValue");
  const signedInfo = signedInfos[0];
  const valueEl = values[0];
  if (
    signedInfos.length !== 1 ||
    values.length !== 1 ||
    signedInfo === undefined ||
    valueEl === undefined
  ) {
    return fail(
      "signature_malformed",
      "a Signature needs exactly one SignedInfo and one SignatureValue",
    );
  }
  if (
    !onlyElementChildren(doc, signedInfo, [
      "CanonicalizationMethod",
      "SignatureMethod",
      "Reference",
    ])
  ) {
    return fail(
      "signature_malformed",
      "SignedInfo holds something other than its method and one Reference",
    );
  }

  const c14nMethods = childrenNamed(doc, signedInfo, SAML_NS.dsig, "CanonicalizationMethod");
  const c14n = c14nMethods[0];
  if (
    c14nMethods.length !== 1 ||
    c14n === undefined ||
    attribute(c14n, "Algorithm") !== SAML_NS.excC14n
  ) {
    return fail(
      "canonicalization_refused",
      "SignedInfo must be canonicalised by Exclusive C14N without comments",
    );
  }
  const signedInfoPrefixes = inclusivePrefixesOf(doc, c14n);
  if (signedInfoPrefixes === null)
    return fail(
      "canonicalization_refused",
      "the canonicalisation method carries an unexpected child",
    );

  const sigMethods = childrenNamed(doc, signedInfo, SAML_NS.dsig, "SignatureMethod");
  const sigMethod = sigMethods[0];
  const sigAlgorithm = sigMethod === undefined ? null : attribute(sigMethod, "Algorithm");
  const sigHash = sigAlgorithm === null ? undefined : SAML_SIGNATURE_METHODS[sigAlgorithm];
  if (sigMethods.length !== 1 || sigHash === undefined) {
    return fail(
      "signature_algorithm_refused",
      `signature method ${sigAlgorithm ?? "(none)"} is not rsa-sha256 or rsa-sha512`,
    );
  }

  const references = childrenNamed(doc, signedInfo, SAML_NS.dsig, "Reference");
  const reference = references[0];
  if (references.length !== 1 || reference === undefined) {
    return fail(
      "reference_invalid",
      `SignedInfo must carry exactly one Reference, not ${references.length.toString()}`,
    );
  }
  if (!onlyElementChildren(doc, reference, ["Transforms", "DigestMethod", "DigestValue"])) {
    return fail(
      "reference_invalid",
      "the Reference holds something other than its transforms and digest",
    );
  }
  const uri = attribute(reference, "URI") ?? "";
  const match = /^#([A-Za-z_][\w.-]*)$/.exec(uri);
  const target = match?.[1] === undefined ? undefined : input.idIndex.get(match[1]);
  if (target === undefined)
    return fail("reference_invalid", `the Reference URI ${JSON.stringify(uri)} names no element`);
  if (doc.parentOf(signature) !== target) {
    return fail(
      "reference_invalid",
      "the Signature is not enveloped in the element its Reference names",
    );
  }

  const transformsEls = childrenNamed(doc, reference, SAML_NS.dsig, "Transforms");
  const transforms = transformsEls[0];
  if (
    transformsEls.length !== 1 ||
    transforms === undefined ||
    !onlyElementChildren(doc, transforms, ["Transform"])
  ) {
    return fail("transform_refused", "the Reference must carry one Transforms list");
  }
  const steps = childrenNamed(doc, transforms, SAML_NS.dsig, "Transform");
  const [first, second] = steps;
  if (
    steps.length !== 2 ||
    first === undefined ||
    second === undefined ||
    attribute(first, "Algorithm") !== ENVELOPED_TRANSFORM ||
    first.children.some((c) => c.kind === "element") ||
    attribute(second, "Algorithm") !== SAML_NS.excC14n
  ) {
    return fail(
      "transform_refused",
      "the transforms must be exactly enveloped-signature then Exclusive C14N",
    );
  }
  const referencePrefixes = inclusivePrefixesOf(doc, second);
  if (referencePrefixes === null)
    return fail("transform_refused", "the Exclusive C14N transform carries an unexpected child");

  const digestMethods = childrenNamed(doc, reference, SAML_NS.dsig, "DigestMethod");
  const digestMethod = digestMethods[0];
  const digestAlgorithm = digestMethod === undefined ? null : attribute(digestMethod, "Algorithm");
  const digestHash = digestAlgorithm === null ? undefined : SAML_DIGEST_METHODS[digestAlgorithm];
  if (digestMethods.length !== 1 || digestHash === undefined) {
    return fail(
      "digest_algorithm_refused",
      `digest method ${digestAlgorithm ?? "(none)"} is not SHA-256 or SHA-512`,
    );
  }
  const digestValues = childrenNamed(doc, reference, SAML_NS.dsig, "DigestValue");
  const digestText = digestValues[0] === undefined ? null : simpleText(digestValues[0]);
  const expectedDigest = digestText === null ? null : strictBase64(digestText);
  if (digestValues.length !== 1 || expectedDigest === null)
    return fail("signature_malformed", "the DigestValue is not base64");

  const valueText = simpleText(valueEl);
  const signatureBytes = valueText === null ? null : strictBase64(valueText);
  if (signatureBytes === null)
    return fail("signature_malformed", "the SignatureValue is not base64");

  const usable = input.certificates.filter((c) => samlCertificateKeyRefusal(c) === null);
  if (usable.length === 0)
    return fail(
      "no_usable_certificate",
      "no configured certificate holds an RSA key of 2048 bits or more",
    );

  let canonicalSignedInfo: string;
  let canonicalTarget: string;
  try {
    canonicalSignedInfo = canonicalize(signedInfo, "exclusive", doc.inheritedScopeOf(signedInfo), {
      inclusivePrefixes: signedInfoPrefixes,
    });
    // The enveloped-signature transform removes this Signature and nothing else.
    canonicalTarget = canonicalize(
      without(target, (n) => n === signature),
      "exclusive",
      doc.inheritedScopeOf(target),
      { inclusivePrefixes: referencePrefixes },
    );
  } catch (err) {
    return fail(
      "signature_malformed",
      `the signed content could not be canonicalised: ${(err as Error).message}`,
    );
  }

  let certificateIndex = -1;
  for (let i = 0; i < input.certificates.length; i++) {
    const cert = input.certificates[i];
    if (cert === undefined || !usable.includes(cert)) continue;
    let good: boolean;
    try {
      good = verifySignature(
        sigHash,
        Buffer.from(canonicalSignedInfo, "utf8"),
        cert.publicKey,
        signatureBytes,
      );
    } catch {
      good = false;
    }
    if (good) {
      certificateIndex = i;
      break;
    }
  }
  if (certificateIndex < 0)
    return fail("signature_invalid", "no configured certificate verifies the SignedInfo");

  const actualDigest = createHash(digestHash).update(canonicalTarget, "utf8").digest();
  if (
    actualDigest.length !== expectedDigest.length ||
    !timingSafeEqual(actualDigest, expectedDigest)
  ) {
    return fail("digest_mismatch", "the signed element's digest does not match the Reference");
  }
  return { ok: true, signedElement: target, certificateIndex };
}
