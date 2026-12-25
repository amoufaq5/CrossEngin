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
  originatingSortCode: "401234",
  originatingAccountNumber: "87654321",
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
      entry("e1", 245_364, { sortCode: "200000", accountNumber: "12345678" }),
      entry("e2", 0, { sortCode: "200000", accountNumber: "11111111" }),
      entry("e3", 100_001, {
        sortCode: "309999",
        accountNumber: "22222222",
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
      "2000",
      "3099",
      "4012",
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
    expect(credit1.slice(0, 17)).toBe("2000001234567809" + "9");
    expect(credit1.slice(17, 31)).toBe("40123487654321");
    expect(credit1.slice(31, 35)).toBe("    ");
    expect(credit1.slice(35, 46)).toBe("00000245364");
    expect(credit1.slice(46, 64)).toBe("ACME TRADING LTD  ");
    expect(credit1.slice(64, 82)).toBe("SALARY            ");
    expect(credit1.slice(82, 100)).toBe("ZOE O BRIEN-SMITH ");
    // A roll number replaces the reference; an account name replaces the employee's name.
    expect(credit2.slice(64, 82)).toBe("ROLL/123-A        ");
    expect(credit2.slice(82, 100)).toBe("J SMITH           ");
    // Contra debits the employer for the total.
    expect(contra.slice(0, 17)).toBe("40123487654321017");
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
