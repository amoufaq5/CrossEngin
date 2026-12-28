import { describe, expect, it } from "vitest";
import { PayrollRefusal, type PaymentFileEntry, type PaymentFileInput } from "../contract.js";
import {
  bacsJulian,
  bacsName,
  bacsProcessingDay,
  gbBacsStandard18File,
  GB_BACS_STANDARD18_FORMAT,
} from "./gb-bacs.js";
import { gbPayroll } from "./gb.js";
import { installGbBankHolidays } from "./gb-bank-holidays.js";

const day = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;

function entry(id: string, netMinor: number, bankFacts: Record<string, unknown>): PaymentFileEntry {
  return {
    employee: {
      employeeId: id,
      jurisdiction: "GB",
      nationality: "GB",
      birthDate: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: { taxCode: "1257L", niCategory: "A" },
    },
    displayName: "Zoë O'Brien-Smith",
    netMinor,
    basicMinor: netMinor,
    allowancesMinor: 0,
    deductionsMinor: 0,
    daysOnLeave: 0,
    bankFacts,
  };
}

const bacs = {
  serviceUserNumber: "123456",
  originatingSortCode: "107999",
  originatingAccountNumber: "88837491",
  originatingAccountName: "Acme Trading Ltd",
};

function input(over: Partial<PaymentFileInput> = {}): PaymentFileInput {
  return {
    period: {
      frequency: "monthly",
      periodStart: "2027-01-06",
      periodEnd: "2027-02-05",
      payDate: "2027-01-29",
      taxYear: "2026-27",
      periodNumber: 10,
    },
    currency: "GBP",
    employerFacts: { bacs },
    entries: [
      entry("e1", 245_364, { sortCode: "089999", accountNumber: "66374958" }),
      entry("e2", 0, { sortCode: "200000", accountNumber: "11111111" }),
      entry("e3", 100_001, {
        sortCode: "202959",
        accountNumber: "63748472",
        accountName: "J Smith",
        rollNumber: "ROLL/123-A",
      }),
    ],
    createdAt: "2027-01-20T10:15:00.000Z",
    ...over,
  };
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return `${e.code}: ${e.message}`;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("Bacs helpers", () => {
  it("writes a Julian date as a space, two-digit year and day of year", () => {
    expect(bacsJulian(day("2027-01-28"))).toBe(" 27028");
    expect(bacsJulian(day("2024-12-31"))).toBe(" 24366");
  });

  it("takes the processing day as the banking day before the pay date, skipping a weekend", () => {
    expect(bacsProcessingDay(day("2027-01-29"))).toBe(day("2027-01-28")); // Friday → Thursday
    expect(bacsProcessingDay(day("2027-02-01"))).toBe(day("2027-01-29")); // Monday → Friday
  });

  it("folds a name into the Bacs character set and 18 characters", () => {
    expect(bacsName("Zoë O'Brien-Smith")).toBe("ZOE O BRIEN-SMITH");
    expect(bacsName("Bartholomew Montgomery-Featherstonehaugh")).toBe("BARTHOLOMEW MONTGO");
    expect(bacsName("李")).toBe("");
  });
});

describe("Bacs Standard 18 file", () => {
  it("is the GB module's payment file", () => {
    expect(gbPayroll.paymentFile).toBe(gbBacsStandard18File);
  });

  it("lays out labels, one credit per employee paid, a contra and the trailer", () => {
    const f = gbBacsStandard18File(input());
    expect(f.format).toBe(GB_BACS_STANDARD18_FORMAT);
    expect(f.fileName).toBe("BACS18-2026-27-M10.txt");
    expect(f.content.endsWith("\r\n")).toBe(true);
    const lines = f.content.slice(0, -2).split("\r\n");
    expect(lines.map((l) => l.slice(0, 4))).toEqual([
      "VOL1",
      "HDR1",
      "HDR2",
      "UHL1",
      "0899",
      "2029",
      "1079",
      "EOF1",
      "EOF2",
      "UTL1",
    ]);
    for (const l of [...lines.slice(0, 4), ...lines.slice(7)]) expect(l).toHaveLength(80);
    for (const l of lines.slice(4, 7)) expect(l).toHaveLength(100);
    for (const l of lines) expect(l).toMatch(/^[A-Z0-9 .&/-]+$/);

    const [vol1, hdr1, hdr2, uhl1, credit1, credit2, contra, eof1, eof2, utl1] = lines as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const serial = vol1.slice(4, 10);
    expect(vol1.slice(41, 47)).toBe("123456");
    expect(vol1[79]).toBe("1");
    expect(hdr1.slice(4, 21)).toBe("A123456S  1123456");
    expect(hdr1.slice(21, 27)).toBe(serial);
    expect(hdr1.slice(27, 35)).toBe("00010001");
    expect(hdr1.slice(41, 47)).toBe(" 27020"); // created 20 January
    expect(hdr1.slice(47, 53)).toBe(" 27058"); // processing day + 30
    expect(hdr2).toBe(`HDR2F0200000100${" ".repeat(35)}00${" ".repeat(28)}`);
    expect(uhl1.slice(4, 10)).toBe(" 27028"); // processing day 28 January
    expect(uhl1.slice(10, 40)).toBe("999999    00000000" + "1 DAILY  001");
    // Credit: destination, account type, code 99, originator, free format, amount, names.
    expect(credit1.slice(0, 17)).toBe("0899996637495809" + "9");
    expect(credit1.slice(17, 31)).toBe("10799988837491");
    expect(credit1.slice(31, 35)).toBe("    ");
    expect(credit1.slice(35, 46)).toBe("00000245364");
    expect(credit1.slice(46, 64)).toBe("ACME TRADING LTD  ");
    expect(credit1.slice(64, 82)).toBe("SALARY            ");
    expect(credit1.slice(82, 100)).toBe("ZOE O BRIEN-SMITH ");
    // A roll number replaces the reference; an account name replaces the employee's name.
    expect(credit2.slice(64, 82)).toBe("ROLL/123-A        ");
    expect(credit2.slice(82, 100)).toBe("J SMITH           ");
    // Contra debits the employer for the total.
    expect(contra.slice(0, 17)).toBe("10799988837491017");
    expect(contra.slice(35, 46)).toBe("00000345365");
    expect(contra.slice(46, 64)).toBe("PAYROLL 26-27 M10 ");
    expect(contra.slice(64, 82)).toBe("CONTRA            ");
    expect(contra.slice(82, 100)).toBe("ACME TRADING LTD  ");
    expect(eof1.slice(4)).toBe(hdr1.slice(4));
    expect(eof2.slice(4)).toBe(hdr2.slice(4));
    expect(utl1.slice(0, 44)).toBe(
      "UTL1" + "0000000345365" + "0000000345365" + "0000001" + "0000002",
    );
  });

  it("takes a processing day from the employer facts", () => {
    const f = gbBacsStandard18File(
      input({ employerFacts: { bacs: { ...bacs, processingDay: "2027-01-27" } } }),
    );
    expect(f.content.split("\r\n")[3]!.slice(4, 10)).toBe(" 27027");
  });

  it("refuses by name, never naming a value", () => {
    expect(refusal(() => gbBacsStandard18File(input({ employerFacts: {} })))).toContain(
      "set payroll.employerFacts.GB.bacs",
    );
    expect(
      refusal(() =>
        gbBacsStandard18File(
          input({ employerFacts: { bacs: { ...bacs, serviceUserNumber: "12A" } } }),
        ),
      ),
    ).toContain("bacs.serviceUserNumber");
    expect(
      refusal(() =>
        gbBacsStandard18File(
          input({ employerFacts: { bacs: { ...bacs, originatingAccountName: "Acme £ Ltd" } } }),
        ),
      ),
    ).toContain("originatingAccountName");
    const badBank = refusal(() =>
      gbBacsStandard18File(
        input({ entries: [entry("e9", 100, { sortCode: "20-00-00", accountNumber: "12345678" })] }),
      ),
    );
    expect(badBank).toContain("e9 (sortCode)");
    expect(badBank).not.toContain("20-00-00");
    expect(refusal(() => gbBacsStandard18File(input({ currency: "EUR" })))).toMatch(
      /^currency_mismatch/,
    );
    expect(
      refusal(() => gbBacsStandard18File(input({ createdAt: "2027-01-29T08:00:00.000Z" }))),
    ).toContain("has passed");
    expect(
      refusal(() =>
        gbBacsStandard18File(input({ period: { ...input().period, payDate: "2027-01-30" } })),
      ),
    ).toContain("weekend");
    expect(
      refusal(() =>
        gbBacsStandard18File(
          input({ entries: [entry("e2", 0, { sortCode: "200000", accountNumber: "11111111" })] }),
        ),
      ),
    ).toContain("no employee");
  });
});

describe("Bacs processing day and bank holidays (ADR-0626)", () => {
  it("skips an England and Wales bank holiday as well as a weekend", () => {
    // Tuesday 29 December 2026: Monday 28th is the Boxing Day substitute, Christmas is Friday 25th.
    expect(bacsProcessingDay(day("2026-12-29"))).toBe(day("2026-12-24"));
    // Tuesday 30 March 2027: Easter Monday 29th, the weekend and Good Friday 26th are skipped.
    expect(bacsProcessingDay(day("2027-03-30"))).toBe(day("2027-03-25"));
    // Tuesday 4 January 2028: the New Year's Day substitute on Monday 3rd.
    expect(bacsProcessingDay(day("2028-01-04"))).toBe(day("2027-12-31"));
    // Tuesday 3 April 2029 (ADR-0635): Easter Monday 2nd, the weekend and Good Friday 30 March.
    expect(bacsProcessingDay(day("2029-04-03"))).toBe(day("2029-03-29"));
    // Wednesday 2 January 2029: New Year's Day on Monday 1st, so Monday is skipped too.
    expect(bacsProcessingDay(day("2029-01-02"))).toBe(day("2028-12-29"));
  });

  it("refuses a day outside the years the holiday table covers rather than guessing", () => {
    expect(refusal(() => bacsProcessingDay(day("2030-01-31")))).toMatch(/^bank_holidays_unknown/);
    // 2 January 2030: 1 January is a 2030 day, which the table does not cover.
    expect(refusal(() => bacsProcessingDay(day("2030-01-02")))).toMatch(/^bank_holidays_unknown/);
    // 2 January 2025: the day before is a holiday, and the one before that is 2024.
    expect(refusal(() => bacsProcessingDay(day("2025-01-02")))).toMatch(/^bank_holidays_unknown/);
    expect(
      refusal(() =>
        gbBacsStandard18File(
          input({
            period: { ...input().period, payDate: "2030-01-31" },
            createdAt: "2030-01-20T10:00:00.000Z",
          }),
        ),
      ),
    ).toMatch(/^bank_holidays_unknown.*2025 to 2029/);
  });

  it("names what to supply for a later year, and makes the file once a supplied list covers it (ADR-0645)", () => {
    const later = (): string =>
      refusal(() =>
        gbBacsStandard18File(
          input({
            period: { ...input().period, payDate: "2030-01-31" },
            createdAt: "2030-01-20T10:00:00.000Z",
          }),
        ),
      );
    expect(later()).toMatch(
      /GOV\.UK publishes 2030 at https:\/\/www\.gov\.uk\/bank-holidays\.json/,
    );
    expect(later()).toMatch(/GB_BANK_HOLIDAYS_FILE/);
    expect(refusal(() => bacsProcessingDay(day("2025-01-02")))).toMatch(/before the table starts/);
    // A test fixture shaped as every England and Wales year is, not GOV.UK's 2030.
    installGbBankHolidays({
      added: [
        { date: "2030-01-01", title: "New Year’s Day" },
        { date: "2030-04-19", title: "Good Friday" },
        { date: "2030-04-22", title: "Easter Monday" },
        { date: "2030-05-06", title: "Early May bank holiday" },
        { date: "2030-05-27", title: "Spring bank holiday" },
        { date: "2030-08-26", title: "Summer bank holiday" },
        { date: "2030-12-25", title: "Christmas Day" },
        { date: "2030-12-26", title: "Boxing Day" },
      ],
      location: "/fixture.json",
    });
    try {
      // Tuesday 23 April 2030: Easter Monday 22nd, the weekend and Good Friday 19th are skipped.
      expect(bacsProcessingDay(day("2030-04-23"))).toBe(day("2030-04-18"));
      expect(refusal(() => bacsProcessingDay(day("2031-01-02")))).toMatch(
        /2025 to 2030.*publishes 2031/,
      );
    } finally {
      installGbBankHolidays(null);
    }
  });

  it("refuses a pay date that is a bank holiday", () => {
    expect(
      refusal(() =>
        gbBacsStandard18File(
          input({
            period: { ...input().period, payDate: "2027-05-31" },
            createdAt: "2027-05-20T10:00:00.000Z",
          }),
        ),
      ),
    ).toMatch(/^payment_facts_invalid.*bank holiday \(Spring bank holiday\)/);
  });

  it("refuses a processing day override that is a bank holiday", () => {
    expect(
      refusal(() =>
        gbBacsStandard18File(
          input({
            period: { ...input().period, payDate: "2027-01-05" },
            employerFacts: { bacs: { ...bacs, processingDay: "2027-01-01" } },
            createdAt: "2026-12-20T10:00:00.000Z",
          }),
        ),
      ),
    ).toContain("must be a banking day");
  });
});

describe("Bacs file and modulus checking (ADR-0626)", () => {
  it("refuses an employee whose account fails the modulus check, naming the employee only", () => {
    const r = refusal(() =>
      gbBacsStandard18File(
        input({
          entries: [
            entry("e1", 100, { sortCode: "089999", accountNumber: "66374958" }),
            entry("e7", 100, { sortCode: "089999", accountNumber: "66374959" }),
          ],
        }),
      ),
    );
    expect(r).toMatch(/^bank_account_invalid: employee\(s\) e7:/);
    expect(r).not.toContain("66374959");
    expect(r).not.toContain("089999");
  });

  it("refuses the employer's own failing account before anything else is built", () => {
    const r = refusal(() =>
      gbBacsStandard18File(
        input({ employerFacts: { bacs: { ...bacs, originatingAccountNumber: "88837493" } } }),
      ),
    );
    expect(r).toMatch(/^bank_account_invalid: the employer's originating account/);
    expect(r).not.toContain("88837493");
  });

  it("lets a sort code the tables do not cover through, as the specification says", () => {
    const f = gbBacsStandard18File(
      input({ entries: [entry("e1", 100, { sortCode: "000001", accountNumber: "12345678" })] }),
    );
    expect(f.content).toContain("00000112345678099");
  });
});
