/**
 * The little DER this package needs: enough to write a PKCS#10 certificate signing request and to
 * read the two values ZATCA's QR code takes out of an X.509 certificate (its public key and its
 * signature). Node can parse a certificate but cannot build a CSR, and an ASN.1 dependency for two
 * structures is more surface than the structures themselves.
 */

export type Der = Uint8Array;

function lengthBytes(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  let v = n;
  while (v > 0) {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return [0x80 | out.length, ...out];
}

export function tlv(tag: number, content: Uint8Array): Der {
  const len = lengthBytes(content.length);
  const out = new Uint8Array(1 + len.length + content.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export const sequence = (...items: readonly Der[]): Der => tlv(0x30, concat(...items));
export const set = (...items: readonly Der[]): Der => tlv(0x31, concat(...items));
export const contextConstructed = (n: number, ...items: readonly Der[]): Der =>
  tlv(0xa0 | n, concat(...items));

export function integer(n: number): Der {
  if (!Number.isInteger(n) || n < 0 || n > 0x7fffffff)
    throw new Error("integer out of the range this encoder covers");
  const bytes: number[] = [];
  let v = n;
  do {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  if ((bytes[0] ?? 0) & 0x80) bytes.unshift(0);
  return tlv(0x02, Uint8Array.from(bytes));
}

export function oid(dotted: string): Der {
  const parts = dotted.split(".").map((p) => Number(p));
  if (parts.length < 2 || parts.some((p) => !Number.isInteger(p) || p < 0))
    throw new Error(`bad OID ${dotted}`);
  const bytes: number[] = [40 * (parts[0] ?? 0) + (parts[1] ?? 0)];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    let v = Math.floor(p / 128);
    while (v > 0) {
      chunk.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(bytes));
}

export const utf8String = (s: string): Der => tlv(0x0c, new TextEncoder().encode(s));

const PRINTABLE_RE = /^[A-Za-z0-9 '()+,\-./:=?]*$/;

export function printableString(s: string): Der {
  if (!PRINTABLE_RE.test(s)) throw new Error(`not a PrintableString: ${s}`);
  return tlv(0x13, new TextEncoder().encode(s));
}

export const octetString = (b: Uint8Array): Der => tlv(0x04, b);

export function bitString(b: Uint8Array, unusedBits = 0): Der {
  return tlv(0x03, concat(Uint8Array.of(unusedBits), b));
}

// ---- reading ------------------------------------------------------------------------------------

export interface DerNode {
  readonly tag: number;
  /** The content octets (excluding tag and length). */
  readonly content: Uint8Array;
  /** The whole encoding, tag and length included. */
  readonly raw: Uint8Array;
}

/** The TLV starting at `offset`, and the offset after it. */
export function readTlv(buf: Uint8Array, offset = 0): { node: DerNode; next: number } {
  const tag = buf[offset];
  if (tag === undefined) throw new Error("DER: unexpected end");
  let i = offset + 1;
  const first = buf[i++];
  if (first === undefined) throw new Error("DER: unexpected end");
  let len = first;
  if (first & 0x80) {
    const n = first & 0x7f;
    if (n === 0 || n > 4) throw new Error("DER: unsupported length");
    len = 0;
    for (let k = 0; k < n; k++) len = len * 256 + (buf[i++] ?? 0);
  }
  const end = i + len;
  if (end > buf.length) throw new Error("DER: length past the end");
  return {
    node: { tag, content: buf.subarray(i, end), raw: buf.subarray(offset, end) },
    next: end,
  };
}

/** The children of a constructed node. */
export function children(node: DerNode): DerNode[] {
  const out: DerNode[] = [];
  let off = 0;
  while (off < node.content.length) {
    const { node: c, next } = readTlv(node.content, off);
    out.push(c);
    off = next;
  }
  return out;
}

/**
 * The signature value of an X.509 certificate (`Certificate.signatureValue`'s bits), which is what
 * ZATCA's QR tag 9 carries for a simplified invoice: the technical CA's signature over the stamp
 * certificate. Node's `X509Certificate` does not expose it.
 */
export function certificateSignature(certDer: Uint8Array): Uint8Array {
  const top = children(readTlv(certDer).node);
  const sig = top[2];
  if (top.length !== 3 || sig === undefined || sig.tag !== 0x03)
    throw new Error("not an X.509 certificate");
  return sig.content.subarray(1);
}
