import {
  createDecipheriv,
  createHash,
  constants,
  privateDecrypt,
  randomBytes,
  type KeyObject,
} from "node:crypto";

import type { XmlElement } from "@crossengin/xml";

import { strictBase64 } from "./saml-signature.js";
import {
  SAML_NS,
  attribute,
  childrenNamed,
  isElement,
  simpleText,
  type SamlDocument,
} from "./saml-xml.js";

/**
 * Decrypting a SAML `EncryptedAssertion` (ADR-0581): XML Encryption with RSA-OAEP key transport and
 * AES content encryption, the profile identity providers actually emit, with `node:crypto` only.
 *
 * Like the signature verifier beside it, this accepts a narrow profile and refuses the rest by name:
 *
 * - **content**: AES-128-GCM and AES-256-GCM (XML Encryption 1.1), and AES-256-CBC (1.0), which
 *   ADFS and Entra ID still default to. Triple-DES, AES-128/192-CBC and every other algorithm are
 *   refused. `Type` must be `Element` (or absent) and the data inline (`CipherValue`, never a
 *   `CipherReference`, which would be a URL this server fetches for a stranger).
 * - **key transport**: `rsa-oaep-mgf1p` (1.0: MGF1 with SHA-1) and `xmlenc11#rsa-oaep` (MGF1 with
 *   SHA-1 or SHA-256), each with a SHA-1 or SHA-256 OAEP digest, and no OAEP label. RSA PKCS#1 v1.5
 *   transport (`rsa-1_5`) is refused: it is Bleichenbacher's oracle, and XML Encryption implementations
 *   have been broken through it.
 * - **one key**: exactly one `EncryptedKey`, either inside the `EncryptedData`'s `ds:KeyInfo` or as a
 *   sibling inside the `EncryptedAssertion` (then the `KeyInfo`, if any, may hold only a
 *   `RetrievalMethod`, which needs no resolving when there is only one key to name). The key's own
 *   `KeyInfo` is never read: the decryption keys are this tenant's, tried in order.
 *
 * ## Oracles
 *
 * Decrypting a message an attacker can modify and observing what fails is how XML Encryption was
 * broken (Jager & Somorovsky, *How to Break XML Encryption*, CCS 2011): CBC's malleability turns
 * "the plaintext did not parse" into a padding oracle, and RSA decoding errors into a key-transport
 * one. Three things here close it:
 *
 * 1. OAEP is decoded by hand over a raw RSA operation, scanning every byte and keeping one failure
 *    flag; on any failure the content key becomes **random bytes of the right length** and decryption
 *    proceeds, so a bad key-transport ciphertext and a good one with a bad content ciphertext take
 *    the same path and fail at the same step. (Node's own OAEP padding cannot mix an OAEP digest with
 *    a different MGF1 digest, which `rsa-oaep-mgf1p` with SHA-256 requires.)
 * 2. GCM authenticates the ciphertext, so a modified one fails its tag and yields no plaintext.
 * 3. CBC is accepted **only when the caller says the ciphertext is already authenticated** — the
 *    `Response` signature covering the `EncryptedAssertion` was verified before decryption — so no
 *    modified CBC ciphertext ever reaches this function. The caller refuses CBC otherwise
 *    (`encryption_unauthenticated`) and names the remedy: sign the response, or use GCM.
 *
 * Every refusal is answered to the browser as the same 401 (ADR-0576); the reason is logged.
 */

export const XMLENC_NS = "http://www.w3.org/2001/04/xmlenc#";
export const XMLENC11_NS = "http://www.w3.org/2009/xmlenc11#";

const ELEMENT_TYPE = `${XMLENC_NS}Element`;
const ENCRYPTED_KEY_TYPE = `${XMLENC_NS}EncryptedKey`;

export type SamlContentAlgorithm =
  | {
      readonly mode: "gcm";
      readonly keyBytes: 16 | 32;
      readonly cipher: "aes-128-gcm" | "aes-256-gcm";
    }
  | { readonly mode: "cbc"; readonly keyBytes: 32; readonly cipher: "aes-256-cbc" };

export const SAML_CONTENT_ALGORITHMS: Readonly<Record<string, SamlContentAlgorithm>> =
  Object.freeze({
    [`${XMLENC11_NS}aes128-gcm`]: { mode: "gcm", keyBytes: 16, cipher: "aes-128-gcm" },
    [`${XMLENC11_NS}aes256-gcm`]: { mode: "gcm", keyBytes: 32, cipher: "aes-256-gcm" },
    [`${XMLENC_NS}aes256-cbc`]: { mode: "cbc", keyBytes: 32, cipher: "aes-256-cbc" },
  });

export const SAML_KEY_TRANSPORT_RSA_OAEP_MGF1P = `${XMLENC_NS}rsa-oaep-mgf1p`;
export const SAML_KEY_TRANSPORT_RSA_OAEP = `${XMLENC11_NS}rsa-oaep`;

const OAEP_DIGESTS: Readonly<Record<string, "sha1" | "sha256">> = Object.freeze({
  "http://www.w3.org/2000/09/xmldsig#sha1": "sha1",
  [`${XMLENC_NS}sha256`]: "sha256",
});

const MGF_ALGORITHMS: Readonly<Record<string, "sha1" | "sha256">> = Object.freeze({
  [`${XMLENC11_NS}mgf1sha1`]: "sha1",
  [`${XMLENC11_NS}mgf1sha256`]: "sha256",
});

export const SAML_ENCRYPTION_REFUSALS = [
  "encryption_malformed",
  "encryption_algorithm_refused",
  "key_transport_refused",
  "decryption_failed",
] as const;
export type SamlEncryptionRefusal = (typeof SAML_ENCRYPTION_REFUSALS)[number];

export interface SamlEncryptionParts {
  readonly content: SamlContentAlgorithm;
  readonly contentAlgorithm: string;
  readonly cipherValue: Buffer;
  readonly encryptedKey: Buffer;
  readonly oaepDigest: "sha1" | "sha256";
  readonly mgfDigest: "sha1" | "sha256";
}

export type SamlEncryptionRead =
  | { readonly ok: true; readonly parts: SamlEncryptionParts }
  | { readonly ok: false; readonly refusal: SamlEncryptionRefusal; readonly detail: string };

export type SamlDecryption =
  | { readonly ok: true; readonly plaintext: string; readonly keyIndex: number }
  | { readonly ok: false; readonly refusal: SamlEncryptionRefusal; readonly detail: string };

const refuse = (
  refusal: SamlEncryptionRefusal,
  detail: string,
): { ok: false; refusal: SamlEncryptionRefusal; detail: string } => ({
  ok: false,
  refusal,
  detail,
});

/** The element children of `node`, with any non-whitespace text a refusal (`null`). */
function elementChildren(node: XmlElement): XmlElement[] | null {
  const out: XmlElement[] = [];
  for (const c of node.children) {
    if (c.kind === "text") {
      if (c.value.trim() !== "") return null;
    } else out.push(c);
  }
  return out;
}

function onlyOf(
  kids: readonly XmlElement[],
  doc: SamlDocument,
  allowed: ReadonlyArray<readonly [string, string]>,
): boolean {
  return kids.every((k) => allowed.some(([ns, local]) => isElement(doc, k, ns, local)));
}

function cipherValueOf(doc: SamlDocument, owner: XmlElement, what: string): Buffer | string {
  const cipherData = childrenNamed(doc, owner, XMLENC_NS, "CipherData");
  const only = cipherData[0];
  if (cipherData.length !== 1 || only === undefined)
    return `${what} must carry exactly one CipherData`;
  const kids = elementChildren(only);
  const value = kids?.[0];
  if (
    kids === null ||
    kids.length !== 1 ||
    value === undefined ||
    !isElement(doc, value, XMLENC_NS, "CipherValue")
  ) {
    return `${what}'s CipherData must hold one inline CipherValue (a CipherReference is not followed)`;
  }
  const bytes = strictBase64(simpleText(value) ?? "");
  if (bytes === null) return `${what}'s CipherValue is not base64`;
  return bytes;
}

function readKeyTransport(
  doc: SamlDocument,
  encryptedKey: XmlElement,
):
  | { oaepDigest: "sha1" | "sha256"; mgfDigest: "sha1" | "sha256"; cipher: Buffer }
  | { refusal: SamlEncryptionRefusal; detail: string } {
  const kids = elementChildren(encryptedKey);
  if (
    kids === null ||
    !onlyOf(kids, doc, [
      [XMLENC_NS, "EncryptionMethod"],
      [SAML_NS.dsig, "KeyInfo"],
      [XMLENC_NS, "CipherData"],
      [XMLENC_NS, "ReferenceList"],
      [XMLENC_NS, "CarriedKeyName"],
    ])
  ) {
    return {
      refusal: "encryption_malformed",
      detail: "the EncryptedKey holds something other than its method, key info and cipher data",
    };
  }
  const methods = childrenNamed(doc, encryptedKey, XMLENC_NS, "EncryptionMethod");
  const method = methods[0];
  if (methods.length !== 1 || method === undefined) {
    return {
      refusal: "encryption_malformed",
      detail: "the EncryptedKey must name exactly one EncryptionMethod",
    };
  }
  const algorithm = attribute(method, "Algorithm");
  if (
    algorithm !== SAML_KEY_TRANSPORT_RSA_OAEP_MGF1P &&
    algorithm !== SAML_KEY_TRANSPORT_RSA_OAEP
  ) {
    return {
      refusal: "key_transport_refused",
      detail: `key transport ${algorithm ?? "(none)"} is not RSA-OAEP; RSA PKCS#1 v1.5 (rsa-1_5) is refused`,
    };
  }
  const methodKids = elementChildren(method);
  if (methodKids === null)
    return { refusal: "encryption_malformed", detail: "the key transport method carries text" };
  let oaepDigest: "sha1" | "sha256" = "sha1";
  let mgfDigest: "sha1" | "sha256" = "sha1";
  let digestSeen = false;
  let mgfSeen = false;
  for (const k of methodKids) {
    if (isElement(doc, k, SAML_NS.dsig, "DigestMethod") && !digestSeen) {
      digestSeen = true;
      const d = OAEP_DIGESTS[attribute(k, "Algorithm") ?? ""];
      if (d === undefined)
        return {
          refusal: "key_transport_refused",
          detail: `OAEP digest ${attribute(k, "Algorithm") ?? "(none)"} is not SHA-1 or SHA-256`,
        };
      oaepDigest = d;
    } else if (
      isElement(doc, k, XMLENC11_NS, "MGF") &&
      !mgfSeen &&
      algorithm === SAML_KEY_TRANSPORT_RSA_OAEP
    ) {
      mgfSeen = true;
      const m = MGF_ALGORITHMS[attribute(k, "Algorithm") ?? ""];
      if (m === undefined)
        return {
          refusal: "key_transport_refused",
          detail: `mask generation ${attribute(k, "Algorithm") ?? "(none)"} is not MGF1 with SHA-1 or SHA-256`,
        };
      mgfDigest = m;
    } else if (isElement(doc, k, XMLENC_NS, "OAEPparams")) {
      return {
        refusal: "key_transport_refused",
        detail: "an OAEP label (OAEPparams) is not accepted",
      };
    } else {
      return {
        refusal: "encryption_malformed",
        detail: "the key transport method carries an unexpected or repeated child",
      };
    }
  }
  const cipher = cipherValueOf(doc, encryptedKey, "the EncryptedKey");
  if (typeof cipher === "string") return { refusal: "encryption_malformed", detail: cipher };
  return { oaepDigest, mgfDigest, cipher };
}

/**
 * Reads an `EncryptedAssertion` into the parts decryption needs, or refuses it. Pure and decrypts
 * nothing, so a caller can learn the content algorithm (and refuse CBC) before any private key is used.
 */
export function readEncryptedAssertion(
  doc: SamlDocument,
  encryptedAssertion: XmlElement,
): SamlEncryptionRead {
  const kids = elementChildren(encryptedAssertion);
  if (
    kids === null ||
    !onlyOf(kids, doc, [
      [XMLENC_NS, "EncryptedData"],
      [XMLENC_NS, "EncryptedKey"],
    ])
  ) {
    return refuse(
      "encryption_malformed",
      "an EncryptedAssertion may hold one EncryptedData and at most one EncryptedKey",
    );
  }
  const datas = kids.filter((k) => isElement(doc, k, XMLENC_NS, "EncryptedData"));
  const siblingKeys = kids.filter((k) => isElement(doc, k, XMLENC_NS, "EncryptedKey"));
  const data = datas[0];
  if (datas.length !== 1 || data === undefined || siblingKeys.length > 1) {
    return refuse(
      "encryption_malformed",
      "an EncryptedAssertion may hold one EncryptedData and at most one EncryptedKey",
    );
  }
  // Exactly one EncryptedKey in the whole EncryptedAssertion, wherever it sits.
  const allKeys = doc.elements.filter(
    (n) => isElement(doc, n, XMLENC_NS, "EncryptedKey") && isWithin(doc, n, encryptedAssertion),
  );
  if (allKeys.length !== 1) {
    return refuse(
      "encryption_malformed",
      `an EncryptedAssertion must carry exactly one EncryptedKey, not ${allKeys.length.toString()}`,
    );
  }
  const type = attribute(data, "Type");
  if (type !== null && type !== ELEMENT_TYPE)
    return refuse("encryption_malformed", `the EncryptedData's Type is ${type}, not Element`);

  const dataKids = elementChildren(data);
  if (
    dataKids === null ||
    !onlyOf(dataKids, doc, [
      [XMLENC_NS, "EncryptionMethod"],
      [SAML_NS.dsig, "KeyInfo"],
      [XMLENC_NS, "CipherData"],
    ])
  ) {
    return refuse(
      "encryption_malformed",
      "the EncryptedData holds something other than its method, key info and cipher data",
    );
  }
  const methods = childrenNamed(doc, data, XMLENC_NS, "EncryptionMethod");
  const method = methods[0];
  if (methods.length !== 1 || method === undefined)
    return refuse(
      "encryption_malformed",
      "the EncryptedData must name exactly one EncryptionMethod",
    );
  const methodKids = elementChildren(method);
  if (methodKids === null || methodKids.length > 0) {
    return refuse("encryption_malformed", "the content encryption method carries children");
  }
  const contentAlgorithm = attribute(method, "Algorithm") ?? "";
  const content = SAML_CONTENT_ALGORITHMS[contentAlgorithm];
  if (content === undefined) {
    return refuse(
      "encryption_algorithm_refused",
      `content encryption ${contentAlgorithm === "" ? "(none)" : contentAlgorithm} is not AES-128-GCM, AES-256-GCM or AES-256-CBC`,
    );
  }

  const keyInfos = childrenNamed(doc, data, SAML_NS.dsig, "KeyInfo");
  if (keyInfos.length > 1)
    return refuse("encryption_malformed", "the EncryptedData carries more than one KeyInfo");
  const keyInfo = keyInfos[0];
  let encryptedKey: XmlElement;
  const sibling = siblingKeys[0];
  if (sibling !== undefined) {
    // The key sits beside the data. A KeyInfo here may only point at it.
    if (keyInfo !== undefined) {
      const kiKids = elementChildren(keyInfo);
      const ok =
        kiKids !== null &&
        kiKids.every(
          (k) =>
            isElement(doc, k, SAML_NS.dsig, "RetrievalMethod") &&
            (attribute(k, "Type") === null || attribute(k, "Type") === ENCRYPTED_KEY_TYPE) &&
            k.children.every((c) => c.kind === "text" && c.value.trim() === ""),
        );
      if (!ok)
        return refuse(
          "encryption_malformed",
          "with the EncryptedKey beside the data, its KeyInfo may only hold a RetrievalMethod",
        );
    }
    encryptedKey = sibling;
  } else {
    const kiKids = keyInfo === undefined ? null : elementChildren(keyInfo);
    const inner = kiKids?.[0];
    if (
      kiKids === null ||
      kiKids.length !== 1 ||
      inner === undefined ||
      !isElement(doc, inner, XMLENC_NS, "EncryptedKey")
    ) {
      return refuse(
        "encryption_malformed",
        "the EncryptedData's KeyInfo must hold the one EncryptedKey",
      );
    }
    encryptedKey = inner;
  }
  const transport = readKeyTransport(doc, encryptedKey);
  if ("refusal" in transport) return refuse(transport.refusal, transport.detail);

  const cipherValue = cipherValueOf(doc, data, "the EncryptedData");
  if (typeof cipherValue === "string") return refuse("encryption_malformed", cipherValue);
  return {
    ok: true,
    parts: {
      content,
      contentAlgorithm,
      cipherValue,
      encryptedKey: transport.cipher,
      oaepDigest: transport.oaepDigest,
      mgfDigest: transport.mgfDigest,
    },
  };
}

function isWithin(doc: SamlDocument, node: XmlElement, ancestor: XmlElement): boolean {
  for (let n: XmlElement | null = node; n !== null; n = doc.parentOf(n))
    if (n === ancestor) return true;
  return false;
}

function mgf1(seed: Buffer, length: number, hash: "sha1" | "sha256"): Buffer {
  const out: Buffer[] = [];
  let produced = 0;
  for (let counter = 0; produced < length; counter++) {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(counter);
    const block = createHash(hash).update(seed).update(c).digest();
    out.push(block);
    produced += block.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

/**
 * EME-OAEP decoding (RFC 8017 §7.1.2 step 3) over the raw RSA output, with an empty label. Every byte
 * is visited whatever it holds and the outcome is one flag, so the work does not depend on where a
 * malformed encoding first goes wrong.
 */
export function oaepDecode(
  em: Buffer,
  hash: "sha1" | "sha256",
  mgfHash: "sha1" | "sha256",
): Buffer | null {
  const hLen = hash === "sha1" ? 20 : 32;
  const k = em.length;
  if (k < 2 * hLen + 2) return null;
  const y = em[0] ?? 1;
  const maskedSeed = em.subarray(1, 1 + hLen);
  const maskedDb = em.subarray(1 + hLen);
  const seedMask = mgf1(maskedDb, hLen, mgfHash);
  const seed = Buffer.alloc(hLen);
  for (let i = 0; i < hLen; i++) seed[i] = (maskedSeed[i] ?? 0) ^ (seedMask[i] ?? 0);
  const dbMask = mgf1(seed, maskedDb.length, mgfHash);
  const db = Buffer.alloc(maskedDb.length);
  for (let i = 0; i < db.length; i++) db[i] = (maskedDb[i] ?? 0) ^ (dbMask[i] ?? 0);
  const lHash = createHash(hash).digest();
  let bad = y;
  for (let i = 0; i < hLen; i++) bad |= (db[i] ?? 0) ^ (lHash[i] ?? 0);
  // Find the 0x01 separator after a run of zeros, without stopping early.
  let separator = -1;
  let inPadding = 1;
  for (let i = hLen; i < db.length; i++) {
    const b = db[i] ?? 0;
    const isOne = b === 1 ? 1 : 0;
    const isZero = b === 0 ? 1 : 0;
    if (inPadding === 1 && isOne === 1 && separator < 0) separator = i;
    if (inPadding === 1 && isZero === 0) {
      if (isOne === 0) bad |= 1;
      inPadding = 0;
    }
  }
  if (separator < 0) bad |= 1;
  return bad === 0 ? Buffer.from(db.subarray(separator + 1)) : null;
}

function rsaRaw(key: KeyObject, ciphertext: Buffer): Buffer | null {
  try {
    return privateDecrypt({ key, padding: constants.RSA_NO_PADDING }, ciphertext);
  } catch {
    return null;
  }
}

/** The content key, or random bytes of the right length when no key unwraps it (see "Oracles"). */
function unwrapContentKey(
  parts: SamlEncryptionParts,
  keys: readonly KeyObject[],
): { key: Buffer; index: number } {
  let found: Buffer | null = null;
  let index = -1;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const em = rsaRaw(key, parts.encryptedKey);
    const decoded = em === null ? null : oaepDecode(em, parts.oaepDigest, parts.mgfDigest);
    if (found === null && decoded !== null && decoded.length === parts.content.keyBytes) {
      found = decoded;
      index = i;
    }
  }
  return found === null
    ? { key: randomBytes(parts.content.keyBytes), index: -1 }
    : { key: found, index };
}

/**
 * Decrypts the parts with this tenant's keys. `ciphertextAuthenticated` says the caller verified a
 * signature over the encrypted content before calling; CBC is decrypted only then.
 */
export function decryptSamlAssertion(input: {
  readonly parts: SamlEncryptionParts;
  readonly keys: readonly KeyObject[];
  readonly ciphertextAuthenticated: boolean;
}): SamlDecryption {
  const { parts } = input;
  if (parts.content.mode === "cbc" && !input.ciphertextAuthenticated) {
    // Unreachable through `verifySamlResponse`, which refuses first; kept so this function is safe alone.
    return refuse(
      "encryption_algorithm_refused",
      "AES-CBC is decrypted only when a verified signature covers the ciphertext",
    );
  }
  const { key, index } = unwrapContentKey(parts, input.keys);
  const data = parts.cipherValue;
  let plain: Buffer;
  try {
    const content = parts.content;
    if (content.mode === "gcm") {
      if (data.length < 12 + 16)
        return refuse("decryption_failed", "the GCM ciphertext is shorter than its nonce and tag");
      const iv = data.subarray(0, 12);
      const tag = data.subarray(data.length - 16);
      const decipher = createDecipheriv(content.cipher, key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      plain = Buffer.concat([
        decipher.update(data.subarray(12, data.length - 16)),
        decipher.final(),
      ]);
    } else {
      if (data.length < 32 || data.length % 16 !== 0)
        return refuse("decryption_failed", "the CBC ciphertext is not whole blocks after its IV");
      const decipher = createDecipheriv(content.cipher, key, data.subarray(0, 16));
      decipher.setAutoPadding(false);
      const padded = Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
      // XML Encryption padding: the last octet is the pad length (1–16); the others are arbitrary.
      const pad = padded[padded.length - 1] ?? 0;
      if (pad < 1 || pad > 16 || pad > padded.length)
        return refuse("decryption_failed", "the CBC padding is not valid");
      plain = padded.subarray(0, padded.length - pad);
    }
  } catch {
    return refuse(
      "decryption_failed",
      "the assertion did not decrypt under this service provider's key",
    );
  }
  if (index < 0)
    return refuse(
      "decryption_failed",
      "the assertion did not decrypt under this service provider's key",
    );
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    return refuse("decryption_failed", "the decrypted assertion is not UTF-8");
  }
  return { ok: true, plaintext: text, keyIndex: index };
}
