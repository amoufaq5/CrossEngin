import { describe, expect, it } from "vitest";
import { PayrollRefusal, type PaymentFileEntry, type PaymentFileInput } from "../contract.js";
import { aePayroll } from "./ae.js";
import type { AeFilingFacts } from "./ae-filing-facts.js";

function employee(personCode: string): PaymentFileEntry["employee"] {
  return {
    employeeId: personCode,
    jurisdiction: "AE",
    nationality: "IN",
    birthDate: null,
    hireDate: "2020-01-01",
    terminationDate: null,
    jurisdictionFacts: {
      emirate: "dubai",
      pensionScheme: "none",
      pensionRegistrationDate: null,
      molPersonCode: personCode,
    },
  };
}

/** The snapshot a payslip of this employee stored at calculation (ADR-0643). */
function frozen(personCode: string): AeFilingFacts {
  return {
    v: 1,
    nationality: "IN",
    emirate: "dubai",
    pensionScheme: "none",
    pensionRegistrationDate: null,
    pensionLaw: null,
    contributionSalarySource: null,
    contributionAccountSalaryMinor: null,
    gccEmployeeRate: null,
    gccEmployerRate: null,
    molPersonCode: personCode,
    hireDate: "2020-01-01",
    terminationDate: null,
  };
}

function fixture(): PaymentFileInput {
  return {
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-26",
      taxYear: "2026",
      periodNumber: 3,
    },
    currency: "AED",
    employerFacts: {
      employerUniqueId: "0000000123456",
      employerBankRoutingCode: "802420101",
      employerReference: "Acme Trading",
    },
    createdAt: "2026-03-26T11:30:15",
    entries: [
      {
        employee: employee("00915012345663"),
        filingFacts: frozen("00915012345663"),
        displayName: "Ravi Kumar",
        netMinor: 650_000,
        basicMinor: 400_000,
        allowancesMinor: 250_000,
        deductionsMinor: 0,
        daysOnLeave: 0,
        bankFacts: {
          agentRoutingCode: "802420101",
          accountWithAgent: "AE250260001015023456701",
          variableIncomeMinor: 250_000,
        },
      },
      {
        employee: employee("00915012345664"),
        filingFacts: frozen("00915012345664"),
        displayName: "Maria Santos",
        netMinor: 420_050,
        basicMinor: 420_050,
        allowancesMinor: 0,
        deductionsMinor: 0,
        daysOnLeave: 2,
        bankFacts: { agentRoutingCode: "803320101", accountWithAgent: "AE290330000012345678901" },
      },
    ],
  };
}

function file(input: PaymentFileInput) {
  const build = aePayroll.paymentFile;
  if (build === undefined) throw new Error("AE module has no paymentFile");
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

describe("UAE WPS Salary Information File", () => {
  it("matches the golden output byte for byte", () => {
    const out = file(fixture());
    expect(out.format).toBe("ae_wps_sif");
    expect(out.fileName).toBe("0000000123456260326113015.SIF");
    expect(out.content).toBe(
      [
        "EDR,00915012345663,802420101,AE250260001015023456701,2026-03-01,2026-03-31,31,4000.00,2500.00,0",
        "EDR,00915012345664,803320101,AE290330000012345678901,2026-03-01,2026-03-31,31,4200.50,0.00,2",
        "SCR,0000000123456,802420101,2026-03-26,1130,032026,2,10700.50,AED,Acme Trading",
        "",
      ].join("\n"),
    );
  });
  it("totals the SCR to the sum of fixed and variable income over every EDR", () => {
    const lines = file(fixture()).content.trimEnd().split("\n");
    const edr = lines.filter((l) => l.startsWith("EDR,")).map((l) => l.split(","));
    const sum = edr.reduce(
      (t, f) => t + Math.round(Number(f[7]) * 100) + Math.round(Number(f[8]) * 100),
      0,
    );
    const scr = lines.at(-1)?.split(",") ?? [];
    expect(Math.round(Number(scr[7]) * 100)).toBe(sum);
    expect(Number(scr[6])).toBe(edr.length);
    for (const f of edr) expect(f).toHaveLength(10);
    expect(scr).toHaveLength(10);
  });
  it("counts days for a part-month period", () => {
    const input = fixture();
    const out = file({ ...input, period: { ...input.period, periodStart: "2026-03-10" } });
    expect(out.content.split("\n")[0]).toContain(",2026-03-10,2026-03-31,22,");
  });
  it("leaves the employer reference empty when none is given", () => {
    const input = fixture();
    const out = file({
      ...input,
      employerFacts: { employerUniqueId: "0000000123456", employerBankRoutingCode: "802420101" },
    });
    expect(out.content.trimEnd().split("\n").at(-1)?.endsWith(",AED,")).toBe(true);
  });
});

describe("UAE SIF refusals", () => {
  const withEntry = (
    patch: Partial<PaymentFileEntry>,
    bank?: Record<string, unknown>,
  ): PaymentFileInput => {
    const input = fixture();
    const first = input.entries[0];
    if (first === undefined) throw new Error("fixture has no entry");
    return { ...input, entries: [{ ...first, ...patch, bankFacts: bank ?? first.bankFacts }] };
  };
  it("refuses a currency other than AED", () => {
    expect(refusal({ ...fixture(), currency: "USD" }).code).toBe("currency_mismatch");
  });
  it("refuses bad employer facts", () => {
    const input = fixture();
    for (const patch of [
      { employerUniqueId: "123" },
      { employerBankRoutingCode: "8024201" },
      { employerReference: "Acme, Trading" },
      { employerReference: "x".repeat(36) },
      { other: 1 },
    ]) {
      expect(refusal({ ...input, employerFacts: { ...input.employerFacts, ...patch } }).code).toBe(
        "payment_facts_invalid",
      );
    }
  });
  it("refuses a bad creation time or a period across months", () => {
    expect(refusal({ ...fixture(), createdAt: "2026-03-26" }).code).toBe("payment_facts_invalid");
    expect(refusal({ ...fixture(), createdAt: "2026-03-26T25:00:00" }).code).toBe(
      "payment_facts_invalid",
    );
    const input = fixture();
    expect(refusal({ ...input, period: { ...input.period, periodEnd: "2026-04-02" } }).code).toBe(
      "payment_facts_invalid",
    );
  });
  it("refuses bad bank facts and amounts", () => {
    expect(
      refusal(withEntry({}, { agentRoutingCode: "1", accountWithAgent: "AE250260001015023456701" }))
        .code,
    ).toBe("payment_facts_invalid");
    expect(
      refusal(
        withEntry(
          {},
          { agentRoutingCode: "802420101", accountWithAgent: "AE260260001015023456701" },
        ),
      ).code,
    ).toBe("payment_facts_invalid");
    expect(
      refusal(
        withEntry(
          {},
          {
            agentRoutingCode: "802420101",
            accountWithAgent: "AE250260001015023456701",
            variableIncomeMinor: 700_000,
          },
        ),
      ).code,
    ).toBe("payment_facts_invalid");
    expect(refusal(withEntry({ netMinor: -1 })).code).toBe("payment_facts_invalid");
    expect(refusal(withEntry({ daysOnLeave: 40 })).code).toBe("payment_facts_invalid");
  });
  it("refuses a duplicate person code, a malformed one, and an empty file", () => {
    const input = fixture();
    const first = input.entries[0];
    if (first === undefined) throw new Error("fixture has no entry");
    expect(refusal({ ...input, entries: [first, first] }).code).toBe("payment_facts_invalid");
    expect(refusal(withEntry({ filingFacts: frozen("123") })).code).toBe("payment_facts_invalid");
    expect(refusal({ ...input, entries: [] }).code).toBe("payment_facts_invalid");
  });
});

describe("the UAE SIF reads the payslip's frozen facts (ADR-0643)", () => {
  it("reports the person code frozen at calculation, not the profile's current one", () => {
    const input = fixture();
    const [first, second] = input.entries;
    if (first === undefined || second === undefined) throw new Error("fixture has two entries");
    const out = file({
      ...input,
      entries: [{ ...first, employee: employee("00915099999999") }, second],
    });
    expect(out.content).toContain("EDR,00915012345663,");
    expect(out.content).not.toContain("00915099999999");
  });
  it("refuses payslips with no snapshot by name", () => {
    const input = fixture();
    const [first, second] = input.entries;
    if (first === undefined || second === undefined) throw new Error("fixture has two entries");
    const { filingFacts: _a, ...noneAtAll } = second;
    const e = refusal({ ...input, entries: [first, noneAtAll] });
    expect(e.code).toBe("filing_facts_missing");
    expect(e.message).toContain("00915012345664");
  });
  it("builds a file from what aePayroll.calculate stored, for a GPSSA member", () => {
    const emp: PaymentFileEntry["employee"] = {
      employeeId: "n1",
      jurisdiction: "AE",
      nationality: "AE",
      birthDate: null,
      hireDate: "2024-01-01",
      terminationDate: null,
      jurisdictionFacts: {
        emirate: "dubai",
        pensionScheme: "gpssa",
        pensionRegistrationDate: "2024-01-01",
        molPersonCode: "00915012345665",
      },
    };
    const result = aePayroll.calculate({
      employee: emp,
      period: fixture().period,
      currency: "AED",
      lines: [
        {
          code: "basic",
          label: "Basic",
          kind: "earning",
          amountMinor: 2_000_000,
          taxable: false,
          insurable: true,
          pensionable: false,
          basic: true,
        },
      ],
      yearToDate: { taxYear: "2026", figures: {} },
    });
    expect(result.filingFacts).toMatchObject({
      pensionScheme: "gpssa",
      pensionLaw: "decree_law_57_2023",
      contributionSalarySource: "period_earnings",
      molPersonCode: "00915012345665",
    });
    const input = fixture();
    const [first] = input.entries;
    if (first === undefined) throw new Error("fixture has an entry");
    expect(
      file({
        ...input,
        entries: [{ ...first, employee: emp, filingFacts: result.filingFacts ?? null }],
      }).content,
    ).toContain("EDR,00915012345665,");
  });
});
