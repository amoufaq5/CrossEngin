import { generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";

/**
 * A minimal self-signed X.509 certificate, DER-encoded by hand (ADR-0581).
 *
 * Node can create keys and parse certificates but cannot create a certificate. A SAML service
 * provider needs one only as a **key container**: its metadata publishes the encryption and signing
 * keys inside `ds:X509Certificate`, an identity provider encrypts an assertion to the key in it and
 * verifies a logout message against it, and nothing chains it to an authority. So the encoder writes
 * exactly what that needs and no more — version 3, a random positive serial, `sha256WithRSAEncryption`,
 * one common name as both issuer and subject, a validity window, the key — with no extensions. The
 * result is checked by `X509Certificate` in the tests, which parses every field it writes.
 *
 * It was the test identity provider's helper (ADR-0576); it moved here when a deployment first needed
 * to mint a certificate of its own, so there is one encoder rather than a test copy and a production
 * copy that could disagree.
 */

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
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128))
      stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function certificateTime(d: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, "0");
  const year = d.getUTCFullYear();
  const body = `${p(year % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  // UTCTime covers 1950–2049; GeneralizedTime past that (RFC 5280 §4.1.2.5).
  return year < 2050
    ? tlv(0x17, Buffer.from(body))
    : tlv(0x18, Buffer.from(`${String(year)}${body.slice(2)}`));
}

const name = (cn: string): Buffer =>
  seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(cn, "utf8")))));
const SHA256_WITH_RSA = (): Buffer => seq(oid("1.2.840.113549.1.1.11"), nul());

/** A positive DER INTEGER of 16 random bytes: the top bit clear and the first byte non-zero, so it is minimal. */
function randomSerial(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = ((bytes[0] ?? 0) & 0x7f) | 0x40;
  return bytes;
}

export interface SelfSignedCertificateInput {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly commonName: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  /** Big-endian, positive, minimal; a random 16-byte serial when absent. */
  readonly serial?: Buffer;
}

/** The certificate as base64 DER — the form SAML metadata carries it in. */
export function encodeSelfSignedCertificate(input: SelfSignedCertificateInput): string {
  if (input.commonName.length === 0 || input.commonName.length > 64) {
    throw new Error("a certificate common name must be 1 to 64 characters");
  }
  if (input.notAfter.getTime() <= input.notBefore.getTime())
    throw new Error("notAfter must be later than notBefore");
  const spki = input.publicKey.export({ type: "spki", format: "der" });
  const subject = name(input.commonName);
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    tlv(0x02, input.serial ?? randomSerial()),
    SHA256_WITH_RSA(),
    subject,
    seq(certificateTime(input.notBefore), certificateTime(input.notAfter)),
    subject,
    spki,
  );
  const signature = cryptoSign("sha256", tbs, input.privateKey);
  return seq(
    tbs,
    SHA256_WITH_RSA(),
    tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])),
  ).toString("base64");
}

/** How long a generated service-provider certificate is valid. Rotation is generating a new one. */
export const SAML_SP_CERTIFICATE_DAYS = 1825;

export interface SamlServiceProviderCredential {
  /** PKCS#8 PEM. The caller seals it before it is stored. */
  readonly privateKeyPem: string;
  /** The self-signed certificate, base64 DER. */
  readonly certificate: string;
}

/**
 * A fresh RSA-3072 key and a certificate for it, for one use of one tenant's service provider.
 * 3072 bits rather than the 2048 the verifier accepts from an identity provider: these keys live for
 * years, and NIST SP 800-57 puts 2048-bit RSA's protection lifetime at the end of 2030.
 */
export function generateSamlServiceProviderCredential(input: {
  readonly commonName: string;
  readonly now: Date;
  readonly validDays?: number;
  readonly modulusLength?: number;
}): SamlServiceProviderCredential {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: input.modulusLength ?? 3072,
  });
  const notBefore = new Date(input.now.getTime() - 5 * 60_000);
  const notAfter = new Date(
    input.now.getTime() + (input.validDays ?? SAML_SP_CERTIFICATE_DAYS) * 86_400_000,
  );
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certificate: encodeSelfSignedCertificate({
      privateKey,
      publicKey,
      commonName: input.commonName,
      notBefore,
      notAfter,
    }),
  };
}
