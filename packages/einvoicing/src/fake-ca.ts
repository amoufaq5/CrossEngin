import {
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

import {
  bitString,
  children,
  concat,
  contextConstructed,
  integer,
  oid,
  readTlv,
  sequence,
  set,
  tlv,
  utf8String,
  type Der,
} from "./der.js";

/**
 * A certificate authority for **tests and the local fake ZATCA server only**. It parses a CSR, checks
 * its signature, and issues an X.509 v3 certificate carrying the CSR's subject, public key and
 * requested extensions, signed by a secp256k1 key it holds. ZATCA's real CSIDs are issued by its own
 * CA; nothing in a deployment constructs this. It exists because a stamp needs a certificate whose
 * signature and public key are real for the QR's tags 8 and 9 and for `verifyZatcaStamp` to check.
 */

const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const EXTENSION_REQUEST = "1.2.840.113549.1.9.14";

export interface ParsedCsr {
  readonly subjectDer: Uint8Array;
  readonly spkiDer: Uint8Array;
  /** The requested extensions' `Extensions` SEQUENCE, raw, or null when none were requested. */
  readonly extensionsDer: Uint8Array | null;
  readonly publicKey: KeyObject;
  readonly signatureValid: boolean;
}

function pemBody(pem: string, label: string): Buffer {
  const body = pem
    .replace(`-----BEGIN ${label}-----`, "")
    .replace(`-----END ${label}-----`, "")
    .replace(/\s+/g, "");
  return Buffer.from(body, "base64");
}

/** Reads a PKCS#10 request (PEM). */
export function parseCsr(pem: string): ParsedCsr {
  const der = new Uint8Array(pemBody(pem, "CERTIFICATE REQUEST"));
  const top = children(readTlv(der).node);
  const info = top[0];
  const sig = top[2];
  if (info === undefined || sig === undefined) throw new Error("not a certification request");
  const parts = children(info);
  const subject = parts[1];
  const spki = parts[2];
  if (subject === undefined || spki === undefined)
    throw new Error("certification request is missing its subject or key");
  let extensionsDer: Uint8Array | null = null;
  const attrs = parts[3];
  if (attrs !== undefined && attrs.tag === 0xa0) {
    for (const a of children(attrs)) {
      const [type, values] = children(a);
      if (
        type !== undefined &&
        Buffer.from(type.raw).equals(Buffer.from(oid(EXTENSION_REQUEST))) &&
        values !== undefined
      ) {
        const first = children(values)[0];
        if (first !== undefined) extensionsDer = first.raw;
      }
    }
  }
  const publicKey = createPublicKey({ key: Buffer.from(spki.raw), format: "der", type: "spki" });
  const signatureValid = cryptoVerify("sha256", info.raw, publicKey, sig.content.subarray(1));
  return { subjectDer: subject.raw, spkiDer: spki.raw, extensionsDer, publicKey, signatureValid };
}

function utcTime(d: Date): Der {
  const p = (n: number): string => String(n).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(s));
}

/** A DER INTEGER from unsigned big-endian bytes: minimal length, with a sign byte where needed. */
function positiveInteger(bytes: Uint8Array): Der {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  const trimmed = bytes.subarray(i);
  const b = (trimmed[0] ?? 0) & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
  return tlv(0x02, b);
}

export interface FakeCa {
  readonly name: Uint8Array;
  readonly privateKey: KeyObject;
  /** Issues a certificate for a CSR; refuses a CSR whose own signature does not verify. */
  issue(csrPem: string, serial: number, notBefore?: Date, notAfter?: Date): string;
}

export function createFakeCa(commonName = "CrossEngin Fake ZATCA CA"): FakeCa {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const name = sequence(
    set(sequence(oid("0.9.2342.19200300.100.1.25"), utf8String("local"))),
    set(sequence(oid("2.5.4.3"), utf8String(commonName))),
  );
  return {
    name,
    privateKey,
    issue(
      csrPem,
      serial,
      notBefore = new Date(Date.UTC(2026, 0, 1)),
      notAfter = new Date(Date.UTC(2031, 0, 1)),
    ): string {
      const csr = parseCsr(csrPem);
      if (!csr.signatureValid)
        throw new Error("the certification request's signature does not verify");
      const alg = sequence(oid(ECDSA_WITH_SHA256));
      const serialBytes = Buffer.alloc(8);
      serialBytes.writeBigUInt64BE(BigInt(serial));
      const tbs = sequence(
        contextConstructed(0, integer(2)),
        positiveInteger(new Uint8Array(serialBytes)),
        alg,
        name,
        sequence(utcTime(notBefore), utcTime(notAfter)),
        csr.subjectDer,
        csr.spkiDer,
        ...(csr.extensionsDer === null ? [] : [contextConstructed(3, csr.extensionsDer)]),
      );
      const signature = cryptoSign("sha256", tbs, privateKey);
      const cert = sequence(tbs, alg, bitString(new Uint8Array(signature)));
      return Buffer.from(cert).toString("base64");
    },
  };
}
