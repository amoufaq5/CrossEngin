import { describe, expect, it } from "vitest";

import { writeTestZip } from "./test-zip.js";
import {
  ZIP_REFUSALS,
  ZipRefused,
  crc32,
  isSafeEntryName,
  openZip,
  type ZipLimits,
} from "./zip.js";

const LIMITS: ZipLimits = {
  maxArchiveBytes: 1_000_000,
  maxEntries: 50,
  maxEntryBytes: 100_000,
  maxTotalInflatedBytes: 150_000,
};

function refusalOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ZipRefused) return err.refusal;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("crc32", () => {
  it("matches the published check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });
});

describe("isSafeEntryName", () => {
  it("accepts plain relative paths and refuses every way out of the archive", () => {
    expect(isSafeEntryName("xl/worksheets/sheet1.xml")).toBe(true);
    expect(isSafeEntryName("xl/")).toBe(true);
    for (const bad of [
      "../x",
      "xl/../x",
      "/xl/x",
      "xl\\x",
      "C:/x",
      "xl//x",
      "xl/./x",
      "",
      "a\u0000b",
    ]) {
      expect(isSafeEntryName(bad), bad).toBe(false);
    }
  });
});

describe("openZip", () => {
  it("reads deflate and stored entries and inflates only what is asked for", () => {
    const zip = openZip(
      writeTestZip([
        { name: "a.txt", data: "hello ".repeat(100) },
        { name: "b.txt", data: "stored", method: 0 },
      ]),
      LIMITS,
    );
    expect([...zip.entries.keys()]).toEqual(["a.txt", "b.txt"]);
    expect(new TextDecoder().decode(zip.read("a.txt") ?? new Uint8Array())).toBe(
      "hello ".repeat(100),
    );
    expect(new TextDecoder().decode(zip.read("b.txt") ?? new Uint8Array())).toBe("stored");
    expect(zip.read("missing")).toBeNull();
  });

  it("refuses a file that is not a ZIP at all", () => {
    expect(refusalOf(() => openZip(new TextEncoder().encode("name,code\nA,1\n"), LIMITS))).toBe(
      "not_a_zip",
    );
  });

  it("refuses a ZIP with no end-of-central-directory record", () => {
    const zip = writeTestZip([{ name: "a", data: "x" }]);
    expect(refusalOf(() => openZip(zip.subarray(0, zip.length - 22), LIMITS))).toBe(
      "zip_malformed",
    );
  });

  it("refuses ZIP64 by name, from the locator or from a maximal count", () => {
    expect(
      refusalOf(() =>
        openZip(writeTestZip([{ name: "a", data: "x" }], { zip64Locator: true }), LIMITS),
      ),
    ).toBe("zip64_not_supported");
    expect(
      refusalOf(() =>
        openZip(writeTestZip([{ name: "a", data: "x" }], { totalEntriesOverride: 0xffff }), LIMITS),
      ),
    ).toBe("zip64_not_supported");
  });

  it("refuses an encrypted entry and a compression method other than stored or deflate", () => {
    expect(
      refusalOf(() => openZip(writeTestZip([{ name: "a", data: "x", flags: 1 }]), LIMITS)),
    ).toBe("zip_encrypted");
    expect(
      refusalOf(() => openZip(writeTestZip([{ name: "a", data: "x", method: 12 }]), LIMITS)),
    ).toBe("zip_method_unsupported");
  });

  it("refuses a path that climbs out or names a part two ways, and a duplicated name", () => {
    expect(
      refusalOf(() => openZip(writeTestZip([{ name: "xl/../evil.xml", data: "x" }]), LIMITS)),
    ).toBe("zip_path_unsafe");
    expect(
      refusalOf(() =>
        openZip(
          writeTestZip([
            { name: "a", data: "x" },
            { name: "a", data: "y" },
          ]),
          LIMITS,
        ),
      ),
    ).toBe("zip_duplicate_entry");
  });

  it("refuses too many entries and an archive over its size", () => {
    const many = writeTestZip(
      Array.from({ length: 51 }, (_, i) => ({ name: `f${i.toString()}`, data: "x" })),
    );
    expect(refusalOf(() => openZip(many, LIMITS))).toBe("zip_too_many_entries");
    expect(
      refusalOf(() =>
        openZip(writeTestZip([{ name: "a", data: "x" }]), { ...LIMITS, maxArchiveBytes: 10 }),
      ),
    ).toBe("zip_too_large");
  });

  describe("a bomb", () => {
    // 50 MB of zeros deflates to about 50 KB: a ratio of a thousand to one.
    const zeros = new Uint8Array(50_000_000);

    it("is refused before inflating when it declares its real size", () => {
      const zip = openZip(writeTestZip([{ name: "bomb", data: zeros }]), LIMITS);
      expect(refusalOf(() => zip.read("bomb"))).toBe("zip_entry_too_large");
    });

    it("is refused after at most the declared size when it lies about its size", () => {
      const zip = openZip(
        writeTestZip([{ name: "bomb", data: zeros, declaredUncompressedSize: 1000 }]),
        LIMITS,
      );
      expect(refusalOf(() => zip.read("bomb"))).toBe("zip_entry_too_large");
    });

    it("cannot be assembled from many entries each under the per-entry cap", () => {
      const part = new Uint8Array(90_000);
      const zip = openZip(
        writeTestZip([
          { name: "a", data: part },
          { name: "b", data: part },
        ]),
        LIMITS,
      );
      expect(zip.read("a")?.length).toBe(90_000);
      expect(refusalOf(() => zip.read("b"))).toBe("zip_inflated_too_large");
    });
  });

  it("refuses an entry whose bytes do not match its checksum, or that overstates its size", () => {
    expect(
      refusalOf(() =>
        openZip(writeTestZip([{ name: "a", data: "hello", declaredCrc: 1 }]), LIMITS).read("a"),
      ),
    ).toBe("zip_crc_mismatch");
    expect(
      refusalOf(() =>
        openZip(
          writeTestZip([{ name: "a", data: "hello", declaredUncompressedSize: 9 }]),
          LIMITS,
        ).read("a"),
      ),
    ).toBe("zip_malformed");
  });

  it("says every refusal it can raise", () => {
    expect(new Set(ZIP_REFUSALS).size).toBe(ZIP_REFUSALS.length);
  });
});
