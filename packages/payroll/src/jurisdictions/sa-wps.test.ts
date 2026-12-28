import { describe, expect, it } from "vitest";
import { PayrollRefusal, type PaymentFileEntry, type PaymentFileInput } from "../contract.js";
import { saPayroll } from "./sa.js";
import type { SaFilingFacts } from "./sa-filing-facts.js";

function employee(
  id: string,
  nationality: string,
  nationalId: string,
): PaymentFileEntry["employee"] {
  return {
    employeeId: id,
    jurisdiction: "SA",
    nationality,
    birthDate: null,
    hireDate: "2020-01-01",
    terminationDate: null,
    jurisdictionFacts: {
      gosiNumber: "123456789",
      gosiRegistrationDate: nationality === "SA" ? "2020-01-01" : null,
      housingAllowanceInContributoryWage: true,
      iqamaOrNationalId: nationalId,
    },
  };
}

/** The snapshot a payslip of this employee stored at calculation (ADR-0643). */
function frozen(emp: PaymentFileEntry["employee"]): SaFilingFacts {
  const f = emp.jurisdictionFacts as {
    gosiNumber: string;
    gosiRegistrationDate: string | null;
    housingAllowanceInContributoryWage: boolean;
    iqamaOrNationalId: string;
  };
  const saudi = emp.nationality === "SA";
  return {
    v: 1,
    nationality: emp.nationality,
    iqamaOrNationalId: f.iqamaOrNationalId,
    gosiNumber: f.gosiNumber,
    gosiRegistrationDate: f.gosiRegistrationDate,
    gosiCoverage: saudi ? "annuities_saned_hazards" : "occupational_hazards_only",
    annuityScheme: saudi ? "legacy" : null,
    gccExtension: false,
    housingAllowanceInContributoryWage: f.housingAllowanceInContributoryWage,
    hireDate: emp.hireDate,
    terminationDate: emp.terminationDate,
  };
}

function fixture(): PaymentFileInput {
  return {
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-27",
      taxYear: "2026",
      periodNumber: 3,
    },
    currency: "SAR",
    employerFacts: {
      destinationBankId: "RJHI",
      establishmentBankId: "1234567",
      establishmentIban: "SA0380000000608010167519",
      fileReference: "MAR2026-001",
      molEstablishmentId: "1-123456",
    },
    createdAt: "2026-03-25T09:30:00Z",
    entries: [
      {
        employee: employee("e1", "SA", "1012345678"),
        filingFacts: frozen(employee("e1", "SA", "1012345678")),
        displayName: "Ahmed Al-Saud",
        netMinor: 1_178_125,
        basicMinor: 1_000_000,
        allowancesMinor: 300_000,
        deductionsMinor: 121_875,
        daysOnLeave: 0,
        bankFacts: { account: "SA4420000001234567891234", housingAllowanceMinor: 250_000 },
      },
      {
        employee: employee("e2", "EG", "2012345678"),
        filingFacts: frozen(employee("e2", "EG", "2012345678")),
        displayName: "Omar Hassan",
        netMinor: 500_000,
        basicMinor: 400_000,
        allowancesMinor: 150_000,
        deductionsMinor: 50_000,
        daysOnLeave: 0,
        bankFacts: {
          account: "SA3510000000123456789012",
          beneficiaryBankId: "NCBK",
          housingAllowanceMinor: 100_000,
          paymentDescription: "March salary",
        },
      },
    ],
  };
}

function file(input: PaymentFileInput) {
  const build = saPayroll.paymentFile;
  if (build === undefined) throw new Error("SA module has no paymentFile");
  return build(input);
}

function refusal(input: PaymentFileInput): PayrollRefusal {
  try {
    file(input);
  } catch (e) {
    if (e instanceof PayrollRefusal) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("Saudi WPS wages file", () => {
  it("matches the golden output byte for byte", () => {
    const out = file(fixture());
    expect(out.format).toBe("sa_wps_wages_file");
    expect(out.fileName).toBe("MAR2026-001.txt");
    expect(out.mediaType).toBe("text/plain; charset=utf-8");
    expect(out.content).toBe(
      [
        "RJHI\t1234567\tSA0380000000608010167519\tSAR\t20260327\t16781,25\t\tMAR2026-001\t\t1-123456",
        "11781,25\tSA4420000001234567891234\tAhmed Al-Saud\t\tSalary\t\t10000,00\t2500,00\t500,00\t1218,75\t1012345678\t\t\t",
        "5000,00\tSA3510000000123456789012\tOmar Hassan\tNCBK\tMarch salary\t\t4000,00\t1000,00\t500,00\t500,00\t2012345678\t\t\t",
        "",
      ].join("\n"),
    );
  });
  it("has ten header fields and fourteen content fields", () => {
    const [header, ...rows] = file(fixture()).content.split("\n").slice(0, -1);
    expect(header?.split("\t")).toHaveLength(10);
    for (const r of rows) expect(r.split("\t")).toHaveLength(14);
  });
  it("carries a debit date when given", () => {
    const input = fixture();
    const out = file({
      ...input,
      employerFacts: { ...input.employerFacts, debitDate: "2026-03-26" },
    });
    expect(out.content.split("\n")[0]?.split("\t")[6]).toBe("20260326");
  });
});

describe("Saudi WPS refusals", () => {
  const withEntry = (
    patch: Partial<PaymentFileEntry>,
    bank?: Record<string, unknown>,
  ): PaymentFileInput => {
    const input = fixture();
    const first = input.entries[0];
    if (first === undefined) throw new Error("fixture has no entry");
    return {
      ...input,
      entries: [{ ...first, ...patch, bankFacts: bank ?? first.bankFacts }],
    };
  };
  it("refuses a currency other than SAR", () => {
    expect(refusal({ ...fixture(), currency: "AED" }).code).toBe("currency_mismatch");
  });
  it("refuses bad employer facts", () => {
    const input = fixture();
    for (const patch of [
      { destinationBankId: "rjhi" },
      { establishmentIban: "SA0480000000608010167519" },
      { fileReference: "a reference that is far too long" },
      { molEstablishmentId: "123456" },
      { debitDate: "2026-03-30" },
      { debitDate: "2026-03-20" },
      { unexpected: true },
    ]) {
      expect(refusal({ ...input, employerFacts: { ...input.employerFacts, ...patch } }).code).toBe(
        "payment_facts_invalid",
      );
    }
  });
  it("refuses a value date before the sending date", () => {
    expect(refusal({ ...fixture(), createdAt: "2026-03-28T09:00:00Z" }).code).toBe(
      "payment_facts_invalid",
    );
  });
  it("refuses an entry whose amounts do not add up", () => {
    expect(refusal(withEntry({ netMinor: 1_000_000 })).code).toBe("payment_facts_invalid");
    expect(refusal(withEntry({ deductionsMinor: -1 })).code).toBe("payment_facts_invalid");
  });
  it("refuses bad bank facts", () => {
    expect(
      refusal(withEntry({}, { account: "SA0000000000000000000000", housingAllowanceMinor: 0 }))
        .code,
    ).toBe("payment_facts_invalid");
    expect(
      refusal(
        withEntry({}, { account: "SA4420000001234567891234", housingAllowanceMinor: 400_000 }),
      ).code,
    ).toBe("payment_facts_invalid");
    expect(refusal(withEntry({}, { account: "SA4420000001234567891234" })).code).toBe(
      "payment_facts_invalid",
    );
  });
  it("accepts a 20-digit prepaid record number", () => {
    expect(
      file(withEntry({}, { account: "12345678901234567890", housingAllowanceMinor: 250_000 }))
        .content,
    ).toContain("\t12345678901234567890\t");
  });
  it("refuses a name with a tab, an ID that disagrees with nationality, a duplicate and an empty file", () => {
    expect(refusal(withEntry({ displayName: "Ahmed\tAl-Saud" })).code).toBe(
      "payment_facts_invalid",
    );
    // An ID that disagrees with the nationality cannot be stored in a snapshot at all, so it is
    // refused as an unreadable snapshot.
    expect(
      refusal(
        withEntry({
          filingFacts: {
            ...frozen(employee("e1", "SA", "1012345678")),
            iqamaOrNationalId: "2012345678",
          },
        }),
      ).code,
    ).toBe("payment_facts_invalid");
    const input = fixture();
    const first = input.entries[0];
    if (first === undefined) throw new Error("fixture has no entry");
    expect(refusal({ ...input, entries: [first, first] }).code).toBe("payment_facts_invalid");
    expect(refusal({ ...input, entries: [] }).code).toBe("payment_facts_invalid");
  });
});

describe("the Saudi WPS file reads the payslip's frozen facts (ADR-0643)", () => {
  it("reports the worker ID frozen at calculation, not the profile's current one", () => {
    const input = fixture();
    const [first, second] = input.entries;
    if (first === undefined || second === undefined) throw new Error("fixture has two entries");
    // The profile's ID was corrected after the pay was calculated; the file still reports whose
    // wage this was when it was calculated.
    const changed = {
      ...first,
      employee: employee("e1", "SA", "1099999999"),
    };
    const out = file({ ...input, entries: [changed, second] });
    expect(out.content).toContain("\t1012345678\t");
    expect(out.content).not.toContain("1099999999");
  });
  it("does not read the profile's current facts at all", () => {
    const input = fixture();
    const [first, second] = input.entries;
    if (first === undefined || second === undefined) throw new Error("fixture has two entries");
    const unreadable = { ...first, employee: { ...first.employee, jurisdictionFacts: {} } };
    expect(file({ ...input, entries: [unreadable, second] }).content).toContain("\t1012345678\t");
  });
  it("refuses payslips with no snapshot by name, naming the employees", () => {
    const input = fixture();
    const [first, second] = input.entries;
    if (first === undefined || second === undefined) throw new Error("fixture has two entries");
    const { filingFacts: _a, ...noneAtAll } = first;
    const e = refusal({ ...input, entries: [noneAtAll, { ...second, filingFacts: null }] });
    expect(e.code).toBe("filing_facts_missing");
    expect(e.message).toContain("e1, e2");
  });
  it("refuses an unreadable snapshot", () => {
    const input = fixture();
    const [first, second] = input.entries;
    if (first === undefined || second === undefined) throw new Error("fixture has two entries");
    const e = refusal({ ...input, entries: [first, { ...second, filingFacts: { v: 1 } }] });
    expect(e.code).toBe("payment_facts_invalid");
    expect(e.message).toContain("entry 2");
    expect(e.message).not.toContain("2012345678");
  });
  it("builds a file from what saPayroll.calculate stored", () => {
    const emp = employee("e1", "SA", "1012345678");
    const result = saPayroll.calculate({
      employee: emp,
      period: fixture().period,
      currency: "SAR",
      lines: [
        {
          code: "basic",
          label: "Basic",
          kind: "earning",
          amountMinor: 1_000_000,
          taxable: false,
          insurable: true,
          pensionable: false,
          basic: true,
        },
        {
          code: "housing",
          label: "Housing",
          kind: "earning",
          amountMinor: 250_000,
          taxable: false,
          insurable: true,
          pensionable: false,
          basic: false,
        },
      ],
      yearToDate: { taxYear: "2026", figures: {} },
    });
    // The calculation also freezes the contributory wage (ADR-0653); the WPS file does not read it.
    expect(result.filingFacts).toEqual({ ...frozen(emp), contributionBaseMinor: 1_250_000 });
    const input = fixture();
    const [first] = input.entries;
    if (first === undefined) throw new Error("fixture has an entry");
    expect(
      file({ ...input, entries: [{ ...first, filingFacts: result.filingFacts ?? null }] }).content,
    ).toContain("\t1012345678\t");
  });
});
