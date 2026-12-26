import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationResult,
  type PayrollEmployeeFacts,
  type PayrollFilingEntry,
  type PayrollFilingInput,
} from "../contract.js";
import { fpsMoney, gbRtiFpsDocument, GB_RTI_FPS_NAMESPACE } from "./gb-rti-fps.js";
import { gbPayroll } from "./gb.js";

const basic = (amountMinor: number): PayLineInput => ({
  code: "basic",
  label: "Basic salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: true,
  basic: true,
});

const rti = {
  nino: "AB123456C",
  gender: "F",
  hoursWorked: "D",
  address: { lines: ["1 High Street", "Leeds"], postcode: "LS1 1AA" },
};

function employee(
  id: string,
  facts: Record<string, unknown>,
  over: Partial<PayrollEmployeeFacts> = {},
): PayrollEmployeeFacts {
  return {
    employeeId: id,
    jurisdiction: "GB",
    nationality: "GB",
    birthDate: "1988-03-14",
    hireDate: "2019-09-01",
    terminationDate: null,
    jurisdictionFacts: facts,
    ...over,
  };
}

const period = {
  frequency: "monthly" as const,
  periodStart: "2026-12-06",
  periodEnd: "2027-01-05",
  payDate: "2026-12-24",
  taxYear: "2026-27",
  periodNumber: 9,
};

function calc(
  emp: PayrollEmployeeFacts,
  amount: number,
  ytd: Record<string, number>,
): PayrollCalculationResult {
  return gbPayroll.calculate(
    PayrollCalculationInputSchema.parse({
      employee: emp,
      period,
      currency: "GBP",
      lines: [basic(amount)],
      yearToDate: { taxYear: "2026-27", figures: ytd },
    }),
  );
}

function filingEntry(
  emp: PayrollEmployeeFacts,
  r: PayrollCalculationResult,
  names = ["Jane", "Doe"],
): PayrollFilingEntry {
  return {
    employee: emp,
    givenName: names[0]!,
    familyName: names[1]!,
    grossMinor: r.grossMinor,
    netMinor: r.netMinor,
    lines: r.lines,
    yearToDate: r.yearToDate.figures,
    filingFacts: r.filingFacts ?? null,
  };
}

const priorYtd = {
  gross_pay: 2_400_000,
  taxable_pay: 2_400_000,
  tax_paid: 312_160,
  ni_earnings: 2_400_000,
  ni_employee: 124_928,
  ni_employer: 309_960,
  ni_at_lel: 447_200,
  ni_lel_to_pt: 391_200,
  ni_pt_to_uel: 1_561_600,
  student_loan: 0,
  pension_employee: 0,
  pension_employer: 0,
};

function filingInput(
  entries: PayrollFilingEntry[],
  employerFacts: Record<string, unknown> = {},
): PayrollFilingInput {
  return {
    period,
    currency: "GBP",
    employerFacts: {
      rti: { payeReference: "123/AB456", accountsOfficeReference: "123PA00045678" },
      ...employerFacts,
    },
    entries,
    createdAt: "2026-12-20T09:00:00.000Z",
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

describe("RTI Full Payment Submission", () => {
  it("formats money as the schema's decimal", () => {
    expect(fpsMoney(0)).toBe("0.00");
    expect(fpsMoney(123_456)).toBe("1234.56");
    expect(fpsMoney(-5)).toBe("-0.05");
  });

  it("reports a month-9 payment with its year to date and NI bands", () => {
    const emp = employee("e1", {
      taxCode: "1257L",
      niCategory: "A",
      payrollId: "P001",
      studentLoanPlans: ["plan2"],
      rti,
    });
    const r = calc(emp, 300_000, priorYtd);
    const doc = gbRtiFpsDocument(filingInput([filingEntry(emp, r)]));
    if (process.env["FPS_SAMPLE_OUT"] !== undefined)
      writeFileSync(process.env["FPS_SAMPLE_OUT"], doc.content);
    expect(doc.fileName).toBe("FPS-2026-27-M9.xml");
    expect(doc.mediaType).toBe("application/xml");
    const c = doc.content;
    expect(c).toContain(`<IRenvelope xmlns="${GB_RTI_FPS_NAMESPACE}">`);
    expect(c).toContain('<Key Type="TaxOfficeNumber">123</Key>');
    expect(c).toContain("<AORef>123PA00045678</AORef>");
    expect(c).toContain("<RelatedTaxYear>26-27</RelatedTaxYear>");
    expect(c).toContain("<NINO>AB123456C</NINO>");
    expect(c).toContain("<PayId>P001</PayId>");
    expect(c).toContain("<PayFreq>M1</PayFreq>");
    expect(c).toContain("<MonthNo>9</MonthNo>");
    expect(c).toContain("<TaxCode>1257L</TaxCode>");
    expect(c).toContain("<TaxablePay>3000.00</TaxablePay>");
    expect(c).toContain(
      `<TaxablePay>${fpsMoney(r.yearToDate.figures["taxable_pay"]!)}</TaxablePay>`,
    );
    expect(c).toContain(
      `<TaxDeductedOrRefunded>${fpsMoney(r.lines.find((l) => l.code === "income_tax")!.amountMinor)}</TaxDeductedOrRefunded>`,
    );
    expect(c).toContain('<StudentLoanRecovered PlanType="02">');
    expect(c).toContain("<AtLELYTD>5031.00</AtLELYTD>"); // 8 × 559 + 559
    expect(c).toContain("<LELtoPTYTD>4401.00</LELtoPTYTD>"); // 9 × 489
    expect(c).toContain("<PTtoUELYTD>17568.00</PTtoUELYTD>"); // 9 × 1,952
    expect(c).toContain("<GrossEarningsForNICsInPd>3000.00</GrossEarningsForNICsInPd>");
    expect(c).not.toContain("IRmark");
    expect(c).not.toContain("Starter");
  });

  it("writes the regime, the basis and a director's method", () => {
    const emp = employee("e2", {
      taxCode: "S1257L M1",
      niCategory: "A",
      director: true,
      directorSince: "2026-12-01",
      rti,
    });
    const r = calc(emp, 300_000, { taxable_pay: 0, tax_paid: 0, ni_earnings: 0 });
    const c = gbRtiFpsDocument(filingInput([filingEntry(emp, r)])).content;
    expect(c).toContain('<TaxCode BasisNonCumulative="yes" TaxRegime="S">1257L</TaxCode>');
    expect(c).toContain("<DirectorsNIC>AN</DirectorsNIC>");
    expect(c).toContain("<TaxWkOfApptOfDirector>35</TaxWkOfApptOfDirector>");
  });

  it("reports a starter's first payment with the declaration", () => {
    const emp = employee(
      "e3",
      { taxCode: "1257L", niCategory: "A", rti: { ...rti, starterDeclaration: "B" } },
      { hireDate: "2026-12-07" },
    );
    const r = calc(emp, 300_000, { taxable_pay: 0, tax_paid: 0 });
    const c = gbRtiFpsDocument(filingInput([filingEntry(emp, r)])).content;
    expect(c).toContain("<StartDate>2026-12-07</StartDate>");
    expect(c).toContain("<StartDec>B</StartDec>");
  });

  it("refuses naming each employee and what is missing, never a value", () => {
    const emp = employee("e4", { taxCode: "1257L", niCategory: "A", rti: { nino: "AB123456C" } });
    const r = calc(emp, 300_000, priorYtd);
    const msg = refusal(() => gbRtiFpsDocument(filingInput([filingEntry(emp, r, ["Jane", "Dœ"])])));
    expect(msg).toMatch(/^facts_invalid/);
    expect(msg).toContain("e4: rti.gender");
    expect(msg).toContain("e4: rti.hoursWorked");
    expect(msg).not.toContain("AB123456C");
  });

  it("refuses NI band figures it cannot know", () => {
    const emp = employee("e5", { taxCode: "1257L", niCategory: "A", rti });
    const { ni_at_lel: _a, ni_lel_to_pt: _b, ni_pt_to_uel: _c, ...noBands } = priorYtd;
    const r = calc(emp, 300_000, noBands);
    expect(r.warnings.some((w) => w.includes("NI earnings bands to date are unknown"))).toBe(true);
    expect(refusal(() => gbRtiFpsDocument(filingInput([filingEntry(emp, r)])))).toContain(
      "NI bands",
    );
  });

  it("refuses missing employer RTI facts", () => {
    const emp = employee("e6", { taxCode: "1257L", niCategory: "A", rti });
    const r = calc(emp, 300_000, priorYtd);
    const input = { ...filingInput([filingEntry(emp, r)]), employerFacts: {} };
    expect(refusal(() => gbRtiFpsDocument(input))).toContain("payroll.employerFacts.GB.rti");
  });
});

describe("RTI Full Payment Submission: NI letters", () => {
  it("refuses figures to date carried from another letter", () => {
    const emp = employee("e7", { taxCode: "1257L", niCategory: "X", rti });
    const r = calc(emp, 300_000, priorYtd);
    expect(refusal(() => gbRtiFpsDocument(filingInput([filingEntry(emp, r)])))).toContain(
      "per letter",
    );
  });
});
