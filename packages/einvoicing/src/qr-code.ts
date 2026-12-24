/**
 * A QR code encoder (ISO/IEC 18004), byte mode only, versions 1–40, error-correction level L or M —
 * enough to draw the ZATCA QR (≤700 base64 characters, SFIS §4) on a printed invoice. The repo carries
 * no QR dependency and this one has no runtime dependencies; its matrices are checked module for module
 * against an independent encoder in the test suite (ADR-0530). The algorithm follows the standard:
 * data codewords, Reed–Solomon over GF(256) with the 0x11D polynomial, block interleaving, function
 * patterns, the eight masks scored by the four penalty rules, format and version information.
 */

export type QrErrorCorrection = "L" | "M";

const ECL_INDEX: Readonly<Record<QrErrorCorrection, number>> = { L: 0, M: 1 };
const ECL_FORMAT: Readonly<Record<QrErrorCorrection, number>> = { L: 1, M: 0 };

// ISO/IEC 18004 Table 9, by level then version (index 0 unused).
const ECC_PER_BLOCK: readonly (readonly number[])[] = [
  [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30,
    30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
];
const BLOCKS: readonly (readonly number[])[] = [
  [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14,
    15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
  ],
  [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23,
    25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
];

function rawDataModules(ver: number): number {
  let r = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    r -= (25 * n - 10) * n - 55;
    if (ver >= 7) r -= 36;
  }
  return r;
}

function dataCodewords(ver: number, ecl: QrErrorCorrection): number {
  const e = ECL_INDEX[ecl];
  return (
    Math.floor(rawDataModules(ver) / 8) - (ECC_PER_BLOCK[e]?.[ver] ?? 0) * (BLOCKS[e]?.[ver] ?? 0)
  );
}

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree: number): number[] {
  const r = new Array<number>(degree).fill(0);
  r[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) {
      r[j] = gfMul(r[j] ?? 0, root);
      if (j + 1 < r.length) r[j] = (r[j] ?? 0) ^ (r[j + 1] ?? 0);
    }
    root = gfMul(root, 0x02);
  }
  return r;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const r = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ (r.shift() ?? 0);
    r.push(0);
    for (let i = 0; i < divisor.length; i++) r[i] = (r[i] ?? 0) ^ gfMul(divisor[i] ?? 0, factor);
  }
  return r;
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const n = Math.floor(ver / 7) + 2;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
  const out = [6];
  for (let pos = ver * 4 + 17 - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

export interface QrCode {
  readonly version: number;
  readonly size: number;
  readonly mask: number;
  readonly errorCorrection: QrErrorCorrection;
  /** `modules[y][x]`, true for dark. */
  readonly modules: readonly (readonly boolean[])[];
}

export interface QrOptions {
  readonly errorCorrection?: QrErrorCorrection;
  /** Forces a version (test use); otherwise the smallest that fits. */
  readonly version?: number;
  /** Forces a mask 0–7 (test use); otherwise the lowest-penalty one. */
  readonly mask?: number;
}

export function encodeQr(data: Uint8Array | string, options: QrOptions = {}): QrCode {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const ecl = options.errorCorrection ?? "M";
  let version = options.version ?? 0;
  if (version === 0) {
    for (let v = 1; v <= 40; v++) {
      const ccBits = v <= 9 ? 8 : 16;
      if (4 + ccBits + bytes.length * 8 <= dataCodewords(v, ecl) * 8) {
        version = v;
        break;
      }
    }
    if (version === 0) throw new Error("data too long for a QR code");
  }
  const ccBits = version <= 9 ? 8 : 16;
  const capacityBits = dataCodewords(version, ecl) * 8;
  if (4 + ccBits + bytes.length * 8 > capacityBits)
    throw new Error("data does not fit the requested version");
  const bits: number[] = [];
  const put = (value: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, ccBits);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacityBits - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) put(pad, 8);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | (bits[i + j] ?? 0);
    codewords.push(b);
  }

  // Blocks and interleaving.
  const e = ECL_INDEX[ecl];
  const numBlocks = BLOCKS[e]?.[version] ?? 1;
  const eccLen = ECC_PER_BLOCK[e]?.[version] ?? 0;
  const rawCodewords = Math.floor(rawDataModules(version) / 8);
  const numShort = numBlocks - (rawCodewords % numBlocks);
  const shortLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(eccLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = codewords.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, divisor);
    if (i < numShort) dat.push(-1);
    blocks.push([...dat, ...ecc]);
  }
  const final: number[] = [];
  for (let i = 0; i < (blocks[0]?.length ?? 0); i++) {
    blocks.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= numShort) {
        const v = block[i];
        if (v !== undefined) final.push(v);
      }
    });
  }

  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean): void => {
    const row = modules[y];
    const frow = isFunction[y];
    if (row === undefined || frow === undefined) return;
    row[x] = dark;
    frow[x] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  const finder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  const align = alignmentPositions(version);
  const n = align.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      const ax = align[i] ?? 0;
      const ay = align[j] ?? 0;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++)
          set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  const drawFormat = (mask: number): void => {
    const data5 = (ECL_FORMAT[ecl] << 3) | mask;
    let rem = data5;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fbits = ((data5 << 10) | rem) ^ 0x5412;
    const bit = (i: number): boolean => ((fbits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vbits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const b = ((vbits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const c = Math.floor(i / 3);
      set(a, c, b);
      set(c, a, b);
    }
  }
  // Codewords, in the zigzag.
  let bi = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        const row = modules[y];
        if (row !== undefined && !(isFunction[y]?.[x] ?? true) && bi < final.length * 8) {
          row[x] = (((final[bi >>> 3] ?? 0) >>> (7 - (bi & 7))) & 1) !== 0;
          bi++;
        }
      }
    }
  }
  const maskFn = (m: number, x: number, y: number): boolean => {
    switch (m) {
      case 0:
        return (x + y) % 2 === 0;
      case 1:
        return y % 2 === 0;
      case 2:
        return x % 3 === 0;
      case 3:
        return (x + y) % 3 === 0;
      case 4:
        return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5:
        return ((x * y) % 2) + ((x * y) % 3) === 0;
      case 6:
        return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
      default:
        return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    }
  };
  const applyMask = (m: number): void => {
    for (let y = 0; y < size; y++) {
      const row = modules[y];
      for (let x = 0; x < size; x++)
        if (row !== undefined && !(isFunction[y]?.[x] ?? true) && maskFn(m, x, y)) row[x] = !row[x];
    }
  };
  let mask = options.mask ?? -1;
  if (mask < 0) {
    let best = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFormat(m);
      const p = penalty(modules);
      if (p < best) {
        best = p;
        mask = m;
      }
      applyMask(m);
    }
  }
  applyMask(mask);
  drawFormat(mask);
  return { version, size, mask, errorCorrection: ecl, modules };
}

function penalty(m: readonly (readonly boolean[])[]): number {
  const size = m.length;
  let score = 0;
  const get = (x: number, y: number): boolean => m[y]?.[x] ?? false;
  const line = (horizontal: boolean, k: number): boolean[] =>
    Array.from({ length: size }, (_, i) => (horizontal ? get(i, k) : get(k, i)));
  const finderLike = [true, false, true, true, true, false, true];
  for (let k = 0; k < size; k++) {
    for (const horizontal of [true, false]) {
      const l = line(horizontal, k);
      let run = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && l[i] === l[i - 1]) run++;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      for (let i = 0; i + 7 <= size; i++) {
        if (!finderLike.every((v, j) => l[i + j] === v)) continue;
        const lightBefore = i >= 4 && [1, 2, 3, 4].every((d) => l[i - d] === false);
        const lightAfter = i + 11 <= size && [7, 8, 9, 10].every((d) => l[i + d] === false);
        if (lightBefore || lightAfter) score += 40;
      }
    }
  }
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const c = get(x, y);
      if (c === get(x + 1, y) && c === get(x, y + 1) && c === get(x + 1, y + 1)) score += 3;
    }
  }
  let dark = 0;
  for (const row of m) for (const c of row) if (c) dark++;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  return score + Math.max(0, k) * 10;
}

/** An SVG of the code with a four-module quiet zone, dark modules as one path. */
export function qrToSvg(qr: QrCode, modulePx = 4): string {
  const quiet = 4;
  const dim = (qr.size + quiet * 2) * modulePx;
  const parts: string[] = [];
  qr.modules.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark)
        parts.push(
          `M${(x + quiet) * modulePx} ${(y + quiet) * modulePx}h${modulePx}v${modulePx}h-${modulePx}z`,
        );
    }),
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${parts.join("")}" fill="#000"/></svg>`;
}
