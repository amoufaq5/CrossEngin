import {
  GB_ENGLAND_WALES_BANK_HOLIDAYS,
  gbBankHolidaySource,
  installGbBankHolidays,
} from "@crossengin/operate-runtime";
import { afterEach, describe, expect, it } from "vitest";

import {
  GB_BANK_HOLIDAYS_FILE_VAR,
  GbBankHolidaysRefused,
  formatGbBankHolidaySource,
  resolveGbBankHolidays,
  type GbBankHolidaysFileReader,
  type GbBankHolidaysRefusalReason,
} from "./gb-bank-holidays-env.js";

/**
 * A **test fixture**, not GOV.UK data: a 2030 shaped as every England and Wales year is. GOV.UK had
 * not published 2030 when this was written, which is why the shipped table stops at 2029.
 */
const FIXTURE_2030 = [
  { date: "2030-01-01", title: "New Year’s Day" },
  { date: "2030-04-19", title: "Good Friday" },
  { date: "2030-04-22", title: "Easter Monday" },
  { date: "2030-05-06", title: "Early May bank holiday" },
  { date: "2030-05-27", title: "Spring bank holiday" },
  { date: "2030-08-26", title: "Summer bank holiday" },
  { date: "2030-12-25", title: "Christmas Day" },
  { date: "2030-12-26", title: "Boxing Day" },
];

function govUk(events: readonly { date: string; title: string }[]): string {
  return JSON.stringify({
    "england-and-wales": {
      division: "england-and-wales",
      events: events.map((e) => ({ ...e, notes: "", bunting: true })),
    },
  });
}

function readerOf(text: string | Uint8Array, size?: number): GbBankHolidaysFileReader {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return {
    size: () => Promise.resolve(size ?? bytes.byteLength),
    read: () => Promise.resolve(bytes),
  };
}

const PATH = "/srv/govuk/bank-holidays.json";
const env = { [GB_BANK_HOLIDAYS_FILE_VAR]: PATH };

async function reasonOf(p: Promise<unknown>): Promise<GbBankHolidaysRefusalReason> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GbBankHolidaysRefused) return e.reason;
    throw e;
  }
  throw new Error("expected a refusal");
}

afterEach(() => {
  installGbBankHolidays(null);
});

describe("resolveGbBankHolidays (ADR-0645)", () => {
  it("is the shipped table when the variable is unset or blank", async () => {
    expect(await resolveGbBankHolidays({})).toEqual({ kind: "shipped" });
    expect(await resolveGbBankHolidays({ [GB_BANK_HOLIDAYS_FILE_VAR]: "  " })).toEqual({
      kind: "shipped",
    });
  });

  it("reads the later years a GOV.UK file adds, with the file's digest", async () => {
    const r = await resolveGbBankHolidays(
      env,
      readerOf(govUk([...GB_ENGLAND_WALES_BANK_HOLIDAYS, ...FIXTURE_2030])),
    );
    expect(r.kind).toBe("supplied");
    if (r.kind !== "supplied") return;
    expect(r.path).toBe(PATH);
    expect(r.added.map((a) => a.date)).toEqual(FIXTURE_2030.map((a) => a.date));
    expect(r.digest).toMatch(/^[0-9a-f]{64}$/);
    const source = installGbBankHolidays({ added: r.added, location: r.path });
    expect(source.lastYear).toBe(2030);
    const line = formatGbBankHolidaySource(source, r);
    expect(line.level).toBe("info");
    expect(line.line).toContain("adds 2030 to the shipped table, which now covers 2025 to 2030");
  });

  it("warns, and refuses nothing, for a file that adds no year", async () => {
    const r = await resolveGbBankHolidays(env, readerOf(govUk(GB_ENGLAND_WALES_BANK_HOLIDAYS)));
    if (r.kind !== "supplied") throw new Error("expected supplied");
    expect(r.added).toEqual([]);
    const source = installGbBankHolidays({ added: r.added, location: r.path });
    const line = formatGbBankHolidaySource(source, r);
    expect(line.level).toBe("warn");
    expect(line.line).toContain("adds no year after 2029");
    expect(line.line).toContain("once GOV.UK lists 2030");
  });

  it("says where the shipped table comes from when no file is named", () => {
    expect(formatGbBankHolidaySource(gbBankHolidaySource(), { kind: "shipped" }).line).toContain(
      GB_BANK_HOLIDAYS_FILE_VAR,
    );
  });

  it.each<[GbBankHolidaysRefusalReason, Record<string, string>, GbBankHolidaysFileReader]>([
    ["file_not_absolute", { [GB_BANK_HOLIDAYS_FILE_VAR]: "govuk.json" }, readerOf("{}")],
    [
      "file_unreadable",
      env,
      {
        size: () => Promise.reject(new Error("ENOENT")),
        read: () => Promise.resolve(new Uint8Array()),
      },
    ],
    ["file_too_large", env, readerOf("{}", 2_000_000)],
    ["file_not_json", env, readerOf("not json")],
    ["file_not_json", env, readerOf(new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]))],
    ["list_invalid", env, readerOf(JSON.stringify({ scotland: {} }))],
    [
      "list_invalid",
      env,
      readerOf(govUk([...GB_ENGLAND_WALES_BANK_HOLIDAYS, ...FIXTURE_2030.slice(0, 5)])),
    ],
  ])("refuses the boot with %s", async (reason, e, reader) => {
    expect(await reasonOf(resolveGbBankHolidays(e, reader))).toBe(reason);
  });

  it("names the incomplete year and why it was refused", async () => {
    await expect(
      resolveGbBankHolidays(
        env,
        readerOf(govUk([...GB_ENGLAND_WALES_BANK_HOLIDAYS, ...FIXTURE_2030.slice(0, 7)])),
      ),
    ).rejects.toThrow(/2030 is incomplete \(.*fewer than two December holidays/);
  });
});
