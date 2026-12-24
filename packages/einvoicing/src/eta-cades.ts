import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  X509Certificate,
  type KeyObject,
} from "node:crypto";

import {
  bitString,
  children,
  concat,
  contextConstructed,
  integer,
  octetString,
  oid,
  printableString,
  readTlv,
  sequence,
  set,
  tlv,
  utf8String,
  type Der,
  type DerNode,
} from "./der.js";

/**
 * The issuer signature an Egyptian e-document carries (ADR-0545): a **CAdES-BES** detached CMS
 * `SignedData` over the document's canonical form, RSA with SHA-256, read from ETA's "Signature
 * Creation" page and from the structure of the signature in ETA's own sample (`one-doc-I.json`, whose
 * parse ETA publishes as `parsed-cades-bes.txt`):
 *
 * - `SignedData` version 3, digest algorithm SHA-256, encapsulated content type **`digestedData`**
 *   (1.2.840.113549.1.7.5) with the content left out (detached);
 * - the signer's certificate in `certificates`;
 * - one `SignerInfo` (version 1, issuer-and-serial) whose signed attributes are, in DER order:
 *   `contentType` = digestedData, `signingTime`, `messageDigest` = SHA-256 of the canonical string's
 *   UTF-8 bytes, and `signingCertificateV2` (ESSCertIDv2: the certificate's SHA-256 and its issuer and
 *   serial) — the attribute that makes a CMS signature CAdES-BES;
 * - signature algorithm `rsaEncryption`, the signature over the DER of the signed attributes as a SET.
 *
 * **In production the key does not live here.** ETA requires the signature be made with an approved
 * eSeal or a natural person's signing certificate issued by an Egyptian certification authority (Egypt
 * Trust, MCDR, Fixed Misr), and those keys are on a hardware token or HSM that will not export them.
 * {@link signEtaCades} is the software signer — for a key held in a file or for the tests — and a
 * deployment with a token uses a signing service beside the token behind the serving layer's signer
 * seam; either way {@link verifyEtaCades} checks what came back before it is submitted.
 */

const OID = {
  signedData: "1.2.840.113549.1.7.2",
  digestedData: "1.2.840.113549.1.7.5",
  sha256: "2.16.840.1.101.3.4.2.1",
  rsaEncryption: "1.2.840.113549.1.1.1",
  sha256WithRsa: "1.2.840.113549.1.1.11",
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  signingTime: "1.2.840.113549.1.9.5",
  signingCertificateV2: "1.2.840.113549.1.9.16.2.47",
  organizationIdentifier: "2.5.4.97",
  commonName: "2.5.4.3",
  countryName: "2.5.4.6",
  organizationName: "2.5.4.10",
} as const;

function utcTime(d: Date): Der {
  const p = (n: number): string => n.toString().padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(s));
}

function positiveInteger(bytes: Uint8Array): Der {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  const trimmed = bytes.subarray(i);
  return tlv(0x02, (trimmed[0] ?? 0) & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return (a[i] ?? 0) - (b[i] ?? 0);
  return a.length - b.length;
}

/** A DER SET OF: its elements sorted by their encodings, as X.690 §11.6 requires. */
function setOf(items: readonly Der[]): Der {
  return set(...[...items].sort(compareBytes));
}

const sha256 = (b: Uint8Array): Uint8Array =>
  new Uint8Array(createHash("sha256").update(b).digest());

/** The certificate's issuer Name and serial INTEGER, as DER, read from its TBSCertificate. */
function issuerAndSerial(certDer: Uint8Array): {
  readonly issuer: DerNode;
  readonly serial: DerNode;
} {
  const tbs = children(readTlv(certDer).node)[0];
  if (tbs === undefined) throw new Error("not an X.509 certificate");
  const f = children(tbs);
  const offset = f[0]?.tag === 0xa0 ? 1 : 0;
  const serial = f[offset];
  const issuer = f[offset + 2];
  if (serial === undefined || issuer === undefined) throw new Error("not an X.509 certificate");
  return { issuer, serial };
}

export interface EtaSigningMaterial {
  /** The RSA private key. */
  readonly privateKey: KeyObject;
  /** The signing certificate, DER. */
  readonly certificate: Uint8Array;
}

/**
 * The CAdES-BES signature over `canonical` (ETA's canonical string), base64 — the value of the
 * document's `signatures[I].value`. Software signer: the key is in this process.
 */
export function signEtaCades(
  canonical: string,
  material: EtaSigningMaterial,
  signingTime: Date,
): string {
  const content = new TextEncoder().encode(canonical);
  const cert = material.certificate;
  const { issuer, serial } = issuerAndSerial(cert);
  const sha256Alg = sequence(oid(OID.sha256));
  // ESSCertIDv2: hashAlgorithm omitted (its DEFAULT is SHA-256), certHash, and IssuerSerial —
  // GeneralNames holding the issuer as a directoryName ([4] EXPLICIT Name), then the serial.
  const essCertIdV2 = sequence(
    octetString(sha256(cert)),
    sequence(sequence(contextConstructed(4, issuer.raw)), serial.raw),
  );
  const attributes: Der[] = [
    sequence(oid(OID.contentType), set(oid(OID.digestedData))),
    sequence(oid(OID.signingTime), set(utcTime(signingTime))),
    sequence(oid(OID.messageDigest), set(octetString(sha256(content)))),
    sequence(oid(OID.signingCertificateV2), set(sequence(sequence(essCertIdV2)))),
  ];
  const signedAttrsSet = setOf(attributes);
  const signature = new Uint8Array(cryptoSign("sha256", signedAttrsSet, material.privateKey));
  // [0] IMPLICIT: the SET's own tag (0x31) replaced by the context tag (0xa0), contents unchanged.
  const signedAttrsImplicit = concat(Uint8Array.of(0xa0), signedAttrsSet.subarray(1));
  const signerInfo = sequence(
    integer(1),
    sequence(issuer.raw, serial.raw),
    sha256Alg,
    signedAttrsImplicit,
    sequence(oid(OID.rsaEncryption)),
    octetString(signature),
  );
  const signedData = sequence(
    integer(3),
    set(sha256Alg),
    sequence(oid(OID.digestedData)),
    contextConstructed(0, cert),
    set(signerInfo),
  );
  const contentInfo = sequence(oid(OID.signedData), contextConstructed(0, signedData));
  return Buffer.from(contentInfo).toString("base64");
}

export interface EtaCadesVerification {
  readonly valid: boolean;
  /** Why it is not valid, by name; empty when valid. */
  readonly problems: readonly string[];
  /** The signing certificate, base64 DER, when one was found. */
  readonly certificate: string | null;
  /** The certificate subject's organizationIdentifier (e.g. `VATEG-113317713`), when stated. */
  readonly organizationIdentifier: string | null;
  /** The registration number the organizationIdentifier names (`VATEG-<rin>`), when it does. */
  readonly registrationNumber: string | null;
  readonly signingTime: string | null;
}

function oidText(node: DerNode): string {
  const b = node.content;
  const parts: number[] = [Math.floor((b[0] ?? 0) / 40), (b[0] ?? 0) % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + ((b[i] ?? 0) & 0x7f);
    if (((b[i] ?? 0) & 0x80) === 0) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join(".");
}

/** The value of `attrOid` in an X.509 Name, as text (any string type), or null. */
function nameAttribute(name: DerNode, attrOid: string): string | null {
  for (const rdn of children(name)) {
    for (const atv of children(rdn)) {
      const [type, value] = children(atv);
      if (type !== undefined && value !== undefined && oidText(type) === attrOid) {
        return new TextDecoder().decode(value.content);
      }
    }
  }
  return null;
}

function subjectOf(certDer: Uint8Array): DerNode | null {
  try {
    const tbs = children(readTlv(certDer).node)[0];
    if (tbs === undefined) return null;
    const f = children(tbs);
    return f[(f[0]?.tag === 0xa0 ? 1 : 0) + 4] ?? null;
  } catch {
    return null;
  }
}

/**
 * Checks a CAdES-BES value against the canonical string it should sign: the structure, that the
 * `messageDigest` is the canonical string's SHA-256, and that the RSA signature over the signed
 * attributes verifies under the embedded certificate's key. It does **not** check the certificate's
 * chain to an Egyptian CA or its revocation — ETA does — so `valid` means "this signature is over this
 * document, by the holder of this certificate", which is what a signing service's answer must prove
 * before it is submitted.
 */
export function verifyEtaCades(cadesBase64: string, canonical: string): EtaCadesVerification {
  const problems: string[] = [];
  let certificate: string | null = null;
  let organizationIdentifier: string | null = null;
  let signingTime: string | null = null;
  try {
    const der = new Uint8Array(Buffer.from(cadesBase64, "base64"));
    const [ctype, explicit] = children(readTlv(der).node);
    if (ctype === undefined || oidText(ctype) !== OID.signedData || explicit === undefined)
      throw new Error("not a CMS SignedData");
    const sd = children(explicit)[0];
    if (sd === undefined) throw new Error("not a CMS SignedData");
    const parts = children(sd);
    const encap = parts[2];
    if (encap === undefined || oidText(children(encap)[0]!) !== OID.digestedData)
      problems.push("encapsulated_content_type");
    if (encap !== undefined && children(encap).length > 1) problems.push("content_not_detached");
    const certs = parts.find((p) => p.tag === 0xa0);
    const certNode = certs !== undefined ? children(certs)[0] : undefined;
    if (certNode === undefined) throw new Error("no certificate");
    certificate = Buffer.from(certNode.raw).toString("base64");
    const subject = subjectOf(certNode.raw);
    organizationIdentifier =
      subject !== null ? nameAttribute(subject, OID.organizationIdentifier) : null;
    const signerInfos = parts[parts.length - 1];
    const si = signerInfos !== undefined ? children(signerInfos)[0] : undefined;
    if (si === undefined) throw new Error("no signer");
    const siParts = children(si);
    const attrs = siParts.find((p) => p.tag === 0xa0);
    const sig = siParts[siParts.length - 1];
    if (attrs === undefined || sig === undefined || sig.tag !== 0x04)
      throw new Error("no signed attributes");
    let digestOk = false;
    let hasSigningCertificate = false;
    for (const attr of children(attrs)) {
      const [type, values] = children(attr);
      if (type === undefined || values === undefined) continue;
      const t = oidText(type);
      const first = children(values)[0];
      if (t === OID.messageDigest && first !== undefined) {
        digestOk = Buffer.from(first.content).equals(
          Buffer.from(sha256(new TextEncoder().encode(canonical))),
        );
      }
      if (t === OID.signingTime && first !== undefined)
        signingTime = new TextDecoder().decode(first.content);
      if (t === OID.signingCertificateV2) hasSigningCertificate = true;
    }
    if (!digestOk) problems.push("message_digest_mismatch");
    if (!hasSigningCertificate) problems.push("signing_certificate_v2_absent");
    const toVerify = concat(Uint8Array.of(0x31), attrs.raw.subarray(1));
    const key = createPublicKey(
      new X509Certificate(Buffer.from(certNode.raw)).publicKey.export({
        format: "pem",
        type: "spki",
      }),
    );
    if (!cryptoVerify("sha256", toVerify, key, sig.content)) problems.push("signature_invalid");
  } catch (err) {
    problems.push(`structure: ${err instanceof Error ? err.message : String(err)}`);
  }
  const rin =
    organizationIdentifier !== null
      ? (/^VATEG-([0-9]{9})$/.exec(organizationIdentifier)?.[1] ?? null)
      : null;
  return {
    valid: problems.length === 0,
    problems,
    certificate,
    organizationIdentifier,
    registrationNumber: rin,
    signingTime,
  };
}

/**
 * **Tests only**: a self-signed RSA signing certificate whose subject names `VATEG-<rin>` as an
 * approved Egyptian eSeal does. ETA would refuse it (no Egyptian CA issued it); it exists so the
 * signing, the verification and the local fake can be exercised without a token.
 */
export function createTestEtaSigner(
  rin: string,
  commonName = "CrossEngin Test eSeal",
): EtaSigningMaterial & { readonly privateKeyPem: string; readonly certificateBase64: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
  const name = sequence(
    set(sequence(oid(OID.organizationName), utf8String("CrossEngin Test"))),
    set(sequence(oid(OID.organizationIdentifier), utf8String(`VATEG-${rin}`))),
    set(sequence(oid(OID.countryName), printableString("EG"))),
    set(sequence(oid(OID.commonName), utf8String(commonName))),
  );
  const alg = sequence(oid(OID.sha256WithRsa), tlv(0x05, new Uint8Array()));
  const serial = new Uint8Array(createHash("sha256").update(spki).digest().subarray(0, 12));
  const tbs = sequence(
    contextConstructed(0, integer(2)),
    positiveInteger(serial),
    alg,
    name,
    sequence(utcTime(new Date(Date.UTC(2026, 0, 1))), utcTime(new Date(Date.UTC(2036, 0, 1)))),
    name,
    spki,
  );
  const signature = new Uint8Array(cryptoSign("sha256", tbs, privateKey));
  const certificate = sequence(tbs, alg, bitString(signature));
  return {
    privateKey,
    certificate,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    certificateBase64: Buffer.from(certificate).toString("base64"),
  };
}
