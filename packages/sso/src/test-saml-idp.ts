import {
  X509Certificate,
  constants,
  createCipheriv,
  createHash,
  generateKeyPairSync,
  publicEncrypt,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";

import { canonicalize, el, namespaceScopes, type XmlElement, type XmlNode } from "@crossengin/xml";

import { encodeSelfSignedCertificate } from "./saml-certificate.js";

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

// ---- keys: the production certificate encoder (`saml-certificate.ts`) --------------------------

export interface TestIdpKeys {
  readonly privateKey: KeyObject;
  /** The self-signed certificate, base64 DER. */
  readonly certificate: string;
}

/** A fresh RSA key and a self-signed certificate valid from `notBefore` to `notAfter`. */
export function createTestIdpKeys(
  input: {
    readonly commonName?: string;
    readonly modulusLength?: number;
    readonly notBefore?: Date;
    readonly notAfter?: Date;
  } = {},
): TestIdpKeys {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: input.modulusLength ?? 2048,
  });
  const certificate = encodeSelfSignedCertificate({
    privateKey,
    publicKey,
    commonName: input.commonName ?? "CrossEngin Test IdP",
    notBefore: input.notBefore ?? new Date(Date.now() - 86_400_000),
    notAfter: input.notAfter ?? new Date(Date.now() + 365 * 86_400_000),
    serial: Buffer.from([0x01, 0x23, 0x45, 0x67]),
  });
  return { privateKey, certificate };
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
    el(
      "samlp:Status",
      null,
      el("samlp:StatusCode", { Value: "urn:oasis:names:tc:SAML:2.0:status:Success" }),
    ),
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
      el(
        "saml:AuthnStatement",
        { AuthnInstant: issued, SessionIndex: "_sess1" },
        el("saml:AuthnContext", null),
      ),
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
  for (const a of t.attributes)
    if (a.name.startsWith("xmlns:")) signedInfoScope.set(a.name.slice(6), a.value);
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

// ---- encryption (ADR-0581) -----------------------------------------------------------------------

export const TEST_XENC = {
  xenc: "http://www.w3.org/2001/04/xmlenc#",
  xenc11: "http://www.w3.org/2009/xmlenc11#",
} as const;

export type TestContentAlgorithm =
  | "aes128-gcm"
  | "aes256-gcm"
  | "aes256-cbc"
  | "aes128-cbc"
  | "tripledes-cbc";
export type TestKeyTransport = "rsa-oaep-mgf1p" | "rsa-oaep" | "rsa-1_5";

export interface EncryptOptions {
  readonly content?: TestContentAlgorithm;
  readonly transport?: TestKeyTransport;
  readonly oaepDigest?: "sha1" | "sha256";
  readonly mgfDigest?: "sha1" | "sha256";
  /** Where the EncryptedKey sits: inside the EncryptedData's KeyInfo (most IdPs) or beside it. */
  readonly keyPlacement?: "inside" | "sibling";
  /** Replaces the plaintext (to encrypt something other than the assertion). */
  readonly plaintext?: string;
  /** Replaces the content key's ciphertext after encryption (to forge a bad key). */
  readonly tamperKey?: boolean;
  /** Flips a byte of the content ciphertext after encryption. */
  readonly tamperContent?: boolean;
}

const CONTENT_URI: Readonly<Record<TestContentAlgorithm, string>> = {
  "aes128-gcm": `${TEST_XENC.xenc11}aes128-gcm`,
  "aes256-gcm": `${TEST_XENC.xenc11}aes256-gcm`,
  "aes256-cbc": `${TEST_XENC.xenc}aes256-cbc`,
  "aes128-cbc": `${TEST_XENC.xenc}aes128-cbc`,
  "tripledes-cbc": `${TEST_XENC.xenc}tripledes-cbc`,
};

function testMgf1(seed: Buffer, length: number, hash: "sha1" | "sha256"): Buffer {
  const out: Buffer[] = [];
  for (let c = 0; Buffer.concat(out).length < length; c++) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(c);
    out.push(createHash(hash).update(seed).update(counter).digest());
  }
  return Buffer.concat(out).subarray(0, length);
}

/** RSA-OAEP encryption written out, so a SHA-256 OAEP digest can be paired with an SHA-1 MGF1. */
function oaepEncrypt(
  publicKey: KeyObject,
  message: Buffer,
  hash: "sha1" | "sha256",
  mgfHash: "sha1" | "sha256",
): Buffer {
  const k = (publicKey.asymmetricKeyDetails?.modulusLength ?? 2048) / 8;
  const hLen = hash === "sha1" ? 20 : 32;
  const lHash = createHash(hash).digest();
  const ps = Buffer.alloc(k - message.length - 2 * hLen - 2);
  const db = Buffer.concat([lHash, ps, Buffer.from([1]), message]);
  const seed = randomBytes(hLen);
  const dbMask = testMgf1(seed, db.length, mgfHash);
  const maskedDb = Buffer.from(db.map((b, i) => b ^ (dbMask[i] ?? 0)));
  const seedMask = testMgf1(maskedDb, hLen, mgfHash);
  const maskedSeed = Buffer.from(seed.map((b, i) => b ^ (seedMask[i] ?? 0)));
  const em = Buffer.concat([Buffer.from([0]), maskedSeed, maskedDb]);
  return publicEncrypt({ key: publicKey, padding: constants.RSA_NO_PADDING }, em);
}

/**
 * Returns a copy of `root` whose `saml:Assertion` is replaced by an `EncryptedAssertion` encrypted to
 * the certificate (base64 DER) — the shapes ADFS, Entra ID, Shibboleth and Okta write.
 */
export function encryptTestAssertion(
  root: XmlElement,
  certificate: string,
  options: EncryptOptions = {},
): XmlElement {
  const content = options.content ?? "aes256-gcm";
  const transport = options.transport ?? "rsa-oaep-mgf1p";
  const scopes = namespaceScopes(root);
  let assertion: XmlElement | null = null;
  const find = (n: XmlElement): void => {
    for (const c of n.children) {
      if (c.kind !== "element") continue;
      if (c.name === "saml:Assertion" && assertion === null) assertion = c;
      find(c);
    }
  };
  find(root);
  if (assertion === null) throw new Error("no assertion to encrypt");
  const target: XmlElement = assertion;
  const publicKey = new X509Certificate(Buffer.from(certificate, "base64")).publicKey;
  const plaintext = Buffer.from(
    options.plaintext ?? canonicalize(target, "exclusive", new Map(scopes.get(root) ?? [])),
    "utf8",
  );
  const keyBytes =
    content === "aes128-gcm" || content === "aes128-cbc"
      ? 16
      : content === "tripledes-cbc"
        ? 24
        : 32;
  const cek = randomBytes(keyBytes);
  let data: Buffer;
  if (content.endsWith("gcm")) {
    const iv = randomBytes(12);
    const cipher = createCipheriv(
      content === "aes128-gcm" ? "aes-128-gcm" : "aes-256-gcm",
      cek,
      iv,
      { authTagLength: 16 },
    );
    data = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  } else {
    const iv = randomBytes(content === "tripledes-cbc" ? 8 : 16);
    const name =
      content === "aes128-cbc"
        ? "aes-128-cbc"
        : content === "tripledes-cbc"
          ? "des-ede3-cbc"
          : "aes-256-cbc";
    const c = createCipheriv(name, cek, iv);
    data = Buffer.concat([iv, c.update(plaintext), c.final()]);
  }
  if (options.tamperContent === true) {
    const i = Math.floor(data.length / 2);
    data[i] = (data[i] ?? 0) ^ 0x01;
  }
  let wrapped: Buffer =
    transport === "rsa-1_5"
      ? publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, cek)
      : oaepEncrypt(
          publicKey,
          cek,
          options.oaepDigest ?? "sha1",
          transport === "rsa-oaep" ? (options.mgfDigest ?? "sha1") : "sha1",
        );
  if (options.tamperKey === true) wrapped = randomBytes(wrapped.length);
  const transportUri =
    transport === "rsa-oaep" ? `${TEST_XENC.xenc11}rsa-oaep` : `${TEST_XENC.xenc}${transport}`;
  const digestUri =
    options.oaepDigest === "sha256"
      ? `${TEST_XENC.xenc}sha256`
      : "http://www.w3.org/2000/09/xmldsig#sha1";
  const encryptedKey = el(
    "xenc:EncryptedKey",
    { "xmlns:xenc": TEST_XENC.xenc, Id: "_ek1" },
    el(
      "xenc:EncryptionMethod",
      { Algorithm: transportUri },
      el("ds:DigestMethod", { "xmlns:ds": TEST_NS.ds, Algorithm: digestUri }),
      transport === "rsa-oaep" && options.mgfDigest !== undefined
        ? el("xenc11:MGF", {
            "xmlns:xenc11": TEST_XENC.xenc11,
            Algorithm: `${TEST_XENC.xenc11}mgf1${options.mgfDigest}`,
          })
        : null,
    ),
    el(
      "ds:KeyInfo",
      { "xmlns:ds": TEST_NS.ds },
      el("ds:X509Data", null, el("ds:X509Certificate", null, certificate)),
    ),
    el("xenc:CipherData", null, el("xenc:CipherValue", null, wrapped.toString("base64"))),
  );
  const inside = (options.keyPlacement ?? "inside") === "inside";
  const encryptedData = el(
    "xenc:EncryptedData",
    { "xmlns:xenc": TEST_XENC.xenc, Id: "_ed1", Type: `${TEST_XENC.xenc}Element` },
    el("xenc:EncryptionMethod", { Algorithm: CONTENT_URI[content] }),
    inside
      ? el("ds:KeyInfo", { "xmlns:ds": TEST_NS.ds }, encryptedKey)
      : el(
          "ds:KeyInfo",
          { "xmlns:ds": TEST_NS.ds },
          el("ds:RetrievalMethod", { URI: "#_ek1", Type: `${TEST_XENC.xenc}EncryptedKey` }),
        ),
    el("xenc:CipherData", null, el("xenc:CipherValue", null, data.toString("base64"))),
  );
  const replacement = el(
    "saml:EncryptedAssertion",
    null,
    encryptedData,
    inside ? null : encryptedKey,
  );
  const rebuild = (n: XmlElement): XmlElement => ({
    ...n,
    children: n.children.map((c) =>
      c === target ? replacement : c.kind === "element" ? rebuild(c) : c,
    ),
  });
  return rebuild(root);
}
