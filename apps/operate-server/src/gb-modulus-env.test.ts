import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  GB_MODULUS_TABLE_SOURCE,
  gbModulusTableSource,
  gbShippedModulusTable,
  installGbModulusTable,
} from "@crossengin/operate-runtime";

import {
  GB_MODULUS_FILE_MAX_BYTES,
  GB_MODULUS_TABLE_REFUSAL_REASONS,
  GbModulusTableRefused,
  formatGbBankHolidayCoverage,
  formatGbModulusTable,
  resolveGbModulusTable,
  type GbModulusFileReader,
  type GbModulusTableRefusalReason,
} from "./gb-modulus-env.js";

/** The shipped table rendered back to Vocalink's text, so a supplied copy can be built from it. */
function shippedValacdos(): string {
  return gbShippedModulusTable()
    .rows.map((r) =>
      [
        r.start,
        r.end,
        r.algorithm,
        ...r.weights.map(String),
        ...(r.exception !== null ? [String(r.exception)] : []),
      ].join(" "),
    )
    .join("\r\n");
}

function shippedScsubtab(): string {
  return [...gbShippedModulusTable().substitutions].map(([a, b]) => `${a} ${b}`).join("\r\n");
}

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gb-modulus-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  installGbModulusTable(null);
});

async function supply(valacdos: string, scsubtab: string): Promise<string> {
  const d = await mkdtemp(join(dir, "t-"));
  await writeFile(join(d, "valacdos.txt"), valacdos, "latin1");
  await writeFile(join(d, "scsubtab.txt"), scsubtab, "latin1");
  return d;
}

async function refusedReason(
  env: Record<string, string>,
  reader?: GbModulusFileReader,
): Promise<{ reason: GbModulusTableRefusalReason; message: string }> {
  try {
    await resolveGbModulusTable(env, reader);
  } catch (e) {
    if (e instanceof GbModulusTableRefused) return { reason: e.reason, message: e.message };
    throw e;
  }
  throw new Error("not refused");
}

describe("resolveGbModulusTable (ADR-0635)", () => {
  it("uses the shipped table when neither variable is set, or both are blank", async () => {
    expect(await resolveGbModulusTable({})).toEqual({ kind: "shipped" });
    expect(
      await resolveGbModulusTable({ GB_MODULUS_TABLE_DIR: " ", GB_MODULUS_TABLE_VERSION: "" }),
    ).toEqual({ kind: "shipped" });
  });

  it("reads a whole supplied table, with the digest of each file", async () => {
    const d = await supply(shippedValacdos(), shippedScsubtab());
    const r = await resolveGbModulusTable({
      GB_MODULUS_TABLE_DIR: d,
      GB_MODULUS_TABLE_VERSION: "9.30",
    });
    expect(r.kind).toBe("supplied");
    if (r.kind !== "supplied") return;
    expect(r.version).toBe("9.30");
    expect(r.directory).toBe(d);
    expect(r.table.rows).toHaveLength(gbShippedModulusTable().rows.length);
    expect(r.table.substitutions.size).toBe(21);
    expect(r.digests.weights).toMatch(/^[0-9a-f]{64}$/);
    expect(r.digests.substitutions).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses one variable without the other, a malformed version and a relative directory", async () => {
    expect((await refusedReason({ GB_MODULUS_TABLE_DIR: "/x" })).reason).toBe("version_absent");
    expect((await refusedReason({ GB_MODULUS_TABLE_VERSION: "9.30" })).reason).toBe(
      "directory_absent",
    );
    for (const v of ["9.3", "v9.30", "latest"]) {
      expect(
        (await refusedReason({ GB_MODULUS_TABLE_DIR: "/x", GB_MODULUS_TABLE_VERSION: v })).reason,
      ).toBe("version_malformed");
    }
    expect(
      (await refusedReason({ GB_MODULUS_TABLE_DIR: "tables", GB_MODULUS_TABLE_VERSION: "9.30" }))
        .reason,
    ).toBe("directory_not_absolute");
  });

  it("refuses a directory missing a file, naming the file", async () => {
    const d = await mkdtemp(join(dir, "half-"));
    await writeFile(join(d, "valacdos.txt"), shippedValacdos());
    const r = await refusedReason({ GB_MODULUS_TABLE_DIR: d, GB_MODULUS_TABLE_VERSION: "9.30" });
    expect(r.reason).toBe("file_unreadable");
    expect(r.message).toContain("scsubtab.txt");
  });

  it("refuses the whole table on one unreadable line, naming the line", async () => {
    const lines = shippedValacdos().split("\r\n");
    lines[499] = lines[499]!.replace(/MOD1[01]|DBLAL/, "MODXX");
    const d = await supply(lines.join("\r\n"), shippedScsubtab());
    const r = await refusedReason({ GB_MODULUS_TABLE_DIR: d, GB_MODULUS_TABLE_VERSION: "9.30" });
    expect(r.reason).toBe("table_invalid");
    expect(r.message).toContain("valacdos line 500");
    const bad = await supply(shippedValacdos(), `${shippedScsubtab()}\r\n938999 93899`);
    expect(
      (await refusedReason({ GB_MODULUS_TABLE_DIR: bad, GB_MODULUS_TABLE_VERSION: "9.30" })).reason,
    ).toBe("table_invalid");
  });

  it("refuses a file that is not plain ASCII, such as one saved with a byte order mark", async () => {
    const d = await supply(shippedValacdos(), shippedScsubtab());
    // The UTF-8 bytes of a byte order mark ahead of the text, as some editors save it.
    await writeFile(
      join(d, "valacdos.txt"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(shippedValacdos())]),
    );
    const r = await refusedReason({ GB_MODULUS_TABLE_DIR: d, GB_MODULUS_TABLE_VERSION: "9.30" });
    expect(r.reason).toBe("file_not_text");
    expect(r.message).toContain("byte 0 is 0xef");
  });

  it("refuses a weight table cut to under half the shipped rows, and an empty substitution table", async () => {
    const lines = shippedValacdos().split("\r\n");
    const cut = await supply(lines.slice(0, 400).join("\r\n"), shippedScsubtab());
    const r = await refusedReason({ GB_MODULUS_TABLE_DIR: cut, GB_MODULUS_TABLE_VERSION: "9.30" });
    expect(r.reason).toBe("table_incomplete");
    expect(r.message).toContain("400 rows");
    const empty = await supply(shippedValacdos(), "");
    expect(
      (await refusedReason({ GB_MODULUS_TABLE_DIR: empty, GB_MODULUS_TABLE_VERSION: "9.30" }))
        .reason,
    ).toBe("table_incomplete");
  });

  it("refuses a file larger than a Vocalink table can be, before reading it", async () => {
    let read = false;
    const reader: GbModulusFileReader = {
      size: async () => GB_MODULUS_FILE_MAX_BYTES + 1,
      read: async () => {
        read = true;
        return new Uint8Array();
      },
    };
    const r = await refusedReason(
      { GB_MODULUS_TABLE_DIR: "/tables", GB_MODULUS_TABLE_VERSION: "9.30" },
      reader,
    );
    expect(r.reason).toBe("file_too_large");
    expect(read).toBe(false);
  });

  it("names every refusal reason by a test above", () => {
    expect([...GB_MODULUS_TABLE_REFUSAL_REASONS].sort()).toEqual(
      [
        "directory_absent",
        "directory_not_absolute",
        "file_not_text",
        "file_too_large",
        "file_unreadable",
        "table_incomplete",
        "table_invalid",
        "version_absent",
        "version_malformed",
      ].sort(),
    );
  });
});

describe("the boot lines (ADR-0635)", () => {
  it("says the shipped table is in use and how to supply a newer one", async () => {
    const line = formatGbModulusTable(gbModulusTableSource(), { kind: "shipped" });
    expect(line.level).toBe("info");
    expect(line.line).toContain(`Vocalink ${GB_MODULUS_TABLE_SOURCE.version}`);
    expect(line.line).toContain("shipped with this build");
    expect(line.line).toContain("GB_MODULUS_TABLE_DIR");
  });

  it("says a supplied table's version, directory and digests once installed", async () => {
    const d = await supply(shippedValacdos(), shippedScsubtab());
    const r = await resolveGbModulusTable({
      GB_MODULUS_TABLE_DIR: d,
      GB_MODULUS_TABLE_VERSION: "9.30",
    });
    if (r.kind !== "supplied") throw new Error("not supplied");
    const source = installGbModulusTable({ table: r.table, version: r.version, location: d });
    const line = formatGbModulusTable(source, r);
    expect(line.level).toBe("info");
    expect(line.line).toContain("Vocalink 9.30 as declared, supplied from");
    expect(line.line).toContain(d);
    expect(line.line).toContain(r.digests.weights.slice(0, 16));
  });

  it("warns when a supplied table is not newer, or has fewer rows than the shipped one", async () => {
    const lines = shippedValacdos().split("\r\n");
    const d = await supply(lines.slice(0, lines.length - 10).join("\r\n"), shippedScsubtab());
    const r = await resolveGbModulusTable({
      GB_MODULUS_TABLE_DIR: d,
      GB_MODULUS_TABLE_VERSION: "9.10",
    });
    if (r.kind !== "supplied") throw new Error("not supplied");
    const source = installGbModulusTable({ table: r.table, version: r.version, location: d });
    const line = formatGbModulusTable(source, r);
    expect(line.level).toBe("warn");
    expect(line.line).toContain("not newer than the shipped 9.20");
    expect(line.line).toContain("fewer rows");
  });

  it("is quiet about the holiday table while it reaches beyond a year, and warns within one", () => {
    expect(formatGbBankHolidayCoverage("2026-12-26")).toEqual({
      level: "info",
      line: expect.stringContaining("known for 2025 to 2029") as unknown as string,
    });
    const soon = formatGbBankHolidayCoverage("2029-02-01");
    expect(soon.level).toBe("warn");
    expect(soon.line).toContain("runs out in 333 day(s), on 2029-12-31");
    expect(soon.line).toContain("bank_holidays_unknown");
    // It names exactly what to supply, and when (ADR-0645): never a date of its own.
    expect(soon.line).toContain("once GOV.UK lists 2030 at https://www.gov.uk/bank-holidays.json");
    expect(soon.line).toContain("GB_BANK_HOLIDAYS_FILE");
    expect(formatGbBankHolidayCoverage("2030-03-01").line).toContain("ran out on 2029-12-31");
    expect(formatGbBankHolidayCoverage("not-a-date").level).toBe("warn");
  });
});
