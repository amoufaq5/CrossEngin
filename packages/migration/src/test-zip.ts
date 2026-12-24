import { deflateRawSync } from "node:zlib";

import { crc32 } from "./zip.js";

/**
 * A minimal ZIP writer for the reader's tests (ADR-0585): stored and deflate entries, with every
 * header field the reader checks overridable, so a test can build the malformed and hostile archives
 * — a lying size, a bad checksum, a `..` path, a ZIP64 marker — that no spreadsheet program writes.
 * Not exported from the package; it is here rather than in a test file so two test files can use it.
 */

export interface TestZipEntry {
  readonly name: string;
  readonly data: Uint8Array | string;
  readonly method?: 0 | 8 | number;
  readonly flags?: number;
  /** Overrides of what is written into the headers. */
  readonly declaredUncompressedSize?: number;
  readonly declaredCrc?: number;
}

export interface TestZipOptions {
  readonly totalEntriesOverride?: number;
  readonly zip64Locator?: boolean;
}

export function writeTestZip(
  entries: readonly TestZipEntry[],
  options: TestZipOptions = {},
): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : Buffer.from(e.data);
    const method = e.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(e.name, "utf8");
    const crc = e.declaredCrc ?? crc32(raw);
    const usize = e.declaredUncompressedSize ?? raw.length;
    const flags = (e.flags ?? 0) | 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(usize >>> 0, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(usize >>> 0, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const tail: Buffer[] = [];
  if (options.zip64Locator === true) {
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    tail.push(locator);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = options.totalEntriesOverride ?? entries.length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, ...tail, eocd]));
}

/** The smallest workbook the reader accepts: one sheet whose XML the test supplies. */
export function minimalWorkbook(
  sheetXml: string,
  extra: {
    readonly sharedStrings?: string;
    readonly styles?: string;
    readonly workbookPr?: string;
  } = {},
): Uint8Array {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const entries: TestZipEntry[] = [
    {
      name: "_rels/.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      data: `<?xml version="1.0"?><workbook ${ns} xmlns:r="${rel}">${extra.workbookPr ?? ""}<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: `<?xml version="1.0"?><worksheet ${ns}><sheetData>${sheetXml}</sheetData></worksheet>`,
    },
  ];
  if (extra.sharedStrings !== undefined) {
    entries.push({ name: "xl/sharedStrings.xml", data: `<sst ${ns}>${extra.sharedStrings}</sst>` });
  }
  if (extra.styles !== undefined)
    entries.push({ name: "xl/styles.xml", data: `<styleSheet ${ns}>${extra.styles}</styleSheet>` });
  return writeTestZip(entries);
}
