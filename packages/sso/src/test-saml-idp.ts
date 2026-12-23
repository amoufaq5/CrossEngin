import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";

import { canonicalize, el, namespaceScopes, type XmlElement, type XmlNode } from "@crossengin/xml";

/**
 * A throwaway SAML identity provider for **tests and live verification only** (ADR-0576): an RSA key,
 * a self-signed X.509 certificate for it, and `Response` documents signed with an enveloped XML
 * Signature the way identity providers write them. Nothing in a deployment imports this module; it is
 * not exported from the package's index.
 *
 * Its signatures are computed with the same canonicaliser the verifier uses, so a test built on it
 * shows that signing and verifying agree with each other. That they agree with everybody else is shown
 * separately, by a fixture signed with libxml2's Exclusive C14N (`saml-fixtures/`).
 */

// ---- a little DER, enough for one self-signed certificate ---------------------------------------

function tlv(tag: number, content: Buffer): Buffer {
  const len = content.length;
  let header: Buffer;
  if (len < 0x80) header = Buffer.from([tag, len]);
  else {
    const bytes: number[] = [];
    for (let n = len; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
    header = Buffer.from([tag, 0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([header, content]);
}

const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
const nul = (): Buffer => Buffer.from([0x05, 0x00]);

function oid(dotted: string): Buffer {
  const parts = dotted.split(".").map(Number);
  const [a = 0, b = 0, ...rest] = parts;
  const out: number[] = [a * 40 + b];
  for (const p of rest) {
    const stack: number[] = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function utcTime(d: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, "0");
  const year = d.getUTCFullYear();
  const body = `${p(year % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  // UTCTime covers 1950–2049; GeneralizedTime past that.
  return year < 2050 ? tlv(0x17, Buffer.from(body)) : tlv(0x18, Buffer.from(`${String(year)}${body.slice(2)}`));
}

const name = (cn: string): Buffer => seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(cn, "utf8")))));
const SHA256_WITH_RSA = (): Buffer => seq(oid("1.2.840.113549.1.1.11"), nul());

export interface TestIdpKeys {
  readonly privateKey: KeyObject;
  /** The self-signed certificate, base64 DER. */
  readonly certificate: string;
}

/** A fresh RSA key and a self-signed certificate valid from `notBefore` to `notAfter`. */
export function createTestIdpKeys(input: {
  readonly commonName?: string;
  readonly modulusLength?: number;
  readonly notBefore?: Date;
  readonly notAfter?: Date;
} = {}): TestIdpKeys {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: input.modulusLength ?? 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const notBefore = input.notBefore ?? new Date(Date.now() - 86_400_000);
  const notAfter = input.notAfter ?? new Date(Date.now() + 365 * 86_400_000);
  const subject = name(input.commonName ?? "CrossEngin Test IdP");
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    tlv(0x02, Buffer.from([0x01, 0x23, 0x45, 0x67])),
    SHA256_WITH_RSA(),
    subject,
    seq(utcTime(notBefore), utcTime(notAfter)),
    subject,
    spki,
  );
  const signature = cryptoSign("sha256", tbs, privateKey);
  const cert = seq(tbs, SHA256_WITH_RSA(), tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  return { privateKey, certificate: cert.toString("base64") };
}

// ---- documents -----------------------------------------------------------------------------------

export const TEST_NS = {
  samlp: "urn:oasis:names:tc:SAML:2.0:protocol",
  saml: "urn:oasis:names:tc:SAML:2.0:assertion",
  ds: "http://www.w3.org/2000/09/xmldsig#",
  excC14n: "http://www.w3.org/2001/10/xml-exc-c14n#",
} as const;

export interface TestResponseInput {
  readonly idpEntityId: string;
  readonly spEntityId: string;
  readonly acsUrl: string;
  readonly requestId: string;
  readonly nameId: string;
  readonly nameIdFormat?: string;
  readonly email?: string | null;
  readonly now: Date;
  /** How long the assertion and its bearer confirmation are valid, from `now`. */
  readonly validSeconds?: number;
  readonly responseId?: string;
  readonly assertionId?: string;
}

/** An unsigned `Response` tree: one assertion, every field the verifier checks set to agree. */
export function buildTestResponse(input: TestResponseInput): XmlElement {
  const until = new Date(input.now.getTime() + (input.validSeconds ?? 300) * 1000).toISOString();
  const issued = input.now.toISOString();
  const email = input.email === undefined ? input.nameId : input.email;
  return el(
    "samlp:Response",
    {
      "xmlns:samlp": TEST_NS.samlp,
      "xmlns:saml": TEST_NS.saml,
      ID: input.responseId ?? "_resp1",
      Version: "2.0",
      IssueInstant: issued,
      Destination: input.acsUrl,
      InResponseTo: input.requestId,
    },
    el("saml:Issuer", null, input.idpEntityId),
    el("samlp:Status", null, el("samlp:StatusCode", { Value: "urn:oasis:names:tc:SAML:2.0:status:Success" })),
    el(
      "saml:Assertion",
      { ID: input.assertionId ?? "_assert1", Version: "2.0", IssueInstant: issued },
      el("saml:Issuer", null, input.idpEntityId),
      el(
        "saml:Subject",
        null,
        el(
          "saml:NameID",
          { Format: input.nameIdFormat ?? "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent" },
          input.nameId,
        ),
        el(
          "saml:SubjectConfirmation",
          { Method: "urn:oasis:names:tc:SAML:2.0:cm:bearer" },
          el("saml:SubjectConfirmationData", {
            InResponseTo: input.requestId,
            NotOnOrAfter: until,
            Recipient: input.acsUrl,
          }),
        ),
      ),
      el(
        "saml:Conditions",
        { NotBefore: issued, NotOnOrAfter: until },
        el("saml:AudienceRestriction", null, el("saml:Audience", null, input.spEntityId)),
      ),
      el("saml:AuthnStatement", { AuthnInstant: issued, SessionIndex: "_sess1" }, el("saml:AuthnContext", null)),
      email === null
        ? null
        : el(
            "saml:AttributeStatement",
            null,
            el(
              "saml:Attribute",
              { Name: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress" },
              el("saml:AttributeValue", null, email),
            ),
          ),
    ),
  );
}

export interface SignOptions {
  readonly signatureAlgorithm?: string;
  readonly digestAlgorithm?: string;
  /** Overrides the hash the signature is computed with (to forge an algorithm mismatch). */
  readonly signHash?: "sha1" | "sha256" | "sha512";
  readonly digestHash?: "sha1" | "sha256" | "sha512";
  /** The Reference URI; defaults to `#` + the signed element's `ID`. */
  readonly referenceUri?: string;
}

function attr(node: XmlElement, nm: string): string | null {
  return node.attributes.find((a) => a.name === nm)?.value ?? null;
}

function scopeOfParent(root: XmlElement, target: XmlElement): Map<string, string> {
  const scopes = namespaceScopes(root);
  let parent: XmlElement | null = null;
  const find = (n: XmlElement): void => {
    for (const c of n.children) {
      if (c.kind !== "element") continue;
      if (c === target) parent = n;
      else find(c);
    }
  };
  find(root);
  return parent === null ? new Map() : new Map(scopes.get(parent) ?? []);
}

/**
 * Returns a copy of `root` in which the element matching `which` carries an enveloped signature,
 * inserted after its `Issuer` as SAML's schema places it.
 */
export function signTestElement(
  root: XmlElement,
  which: (node: XmlElement) => boolean,
  key: KeyObject,
  options: SignOptions = {},
): XmlElement {
  const sigAlg = options.signatureAlgorithm ?? "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
  const digAlg = options.digestAlgorithm ?? "http://www.w3.org/2001/04/xmlenc#sha256";
  let target: XmlElement | null = null;
  const findTarget = (n: XmlElement): void => {
    if (target !== null) return;
    if (which(n)) {
      target = n;
      return;
    }
    for (const c of n.children) if (c.kind === "element") findTarget(c);
  };
  findTarget(root);
  if (target === null) throw new Error("no element to sign");
  const t: XmlElement = target;
  const inherited = scopeOfParent(root, t);
  const digest = createHash(options.digestHash ?? "sha256")
    .update(canonicalize(t, "exclusive", inherited), "utf8")
    .digest("base64");
  const signedInfo = el(
    "ds:SignedInfo",
    { "xmlns:ds": TEST_NS.ds },
    el("ds:CanonicalizationMethod", { Algorithm: TEST_NS.excC14n }),
    el("ds:SignatureMethod", { Algorithm: sigAlg }),
    el(
      "ds:Reference",
      { URI: options.referenceUri ?? `#${attr(t, "ID") ?? ""}` },
      el(
        "ds:Transforms",
        null,
        el("ds:Transform", { Algorithm: "http://www.w3.org/2000/09/xmldsig#enveloped-signature" }),
        el("ds:Transform", { Algorithm: TEST_NS.excC14n }),
      ),
      el("ds:DigestMethod", { Algorithm: digAlg }),
      el("ds:DigestValue", null, digest),
    ),
  );
  const signedInfoScope = new Map(inherited);
  for (const a of t.attributes) if (a.name.startsWith("xmlns:")) signedInfoScope.set(a.name.slice(6), a.value);
  const signatureValue = cryptoSign(
    options.signHash ?? "sha256",
    Buffer.from(canonicalize(signedInfo, "exclusive", signedInfoScope), "utf8"),
    key,
  ).toString("base64");
  const signature = el(
    "ds:Signature",
    { "xmlns:ds": TEST_NS.ds },
    // The SignedInfo is re-declared under the Signature; its canonical form is unchanged because
    // Exclusive C14N renders `ds` at SignedInfo either way.
    { ...signedInfo, attributes: [] },
    el("ds:SignatureValue", null, signatureValue),
  );
  const insertAfterIssuer = (n: XmlElement): XmlElement => {
    const kids: XmlNode[] = [...n.children];
    const issuerIndex = kids.findIndex((c) => c.kind === "element" && c.name.endsWith(":Issuer"));
    kids.splice(issuerIndex + 1, 0, signature);
    return { ...n, children: kids };
  };
  const rebuild = (n: XmlElement): XmlElement =>
    n === t
      ? insertAfterIssuer(n)
      : { ...n, children: n.children.map((c) => (c.kind === "element" ? rebuild(c) : c)) };
  return rebuild(root);
}

/** The document as an identity provider would post it: canonical bytes, base64 for the form field. */
export function serializeTestResponse(root: XmlElement): string {
  // Inclusive, so every declaration stays on the element that carries it, as an IdP writes it.
  return canonicalize(root, "inclusive");
}
