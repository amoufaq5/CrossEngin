import { readFileSync } from "node:fs";
import { parseXml } from "@crossengin/xml";
import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayrollEmployeeFacts,
  type PayrollFilingInput,
} from "../contract.js";
import {
  base32,
  buildGovTalkFps,
  checkIrmarkOfText,
  computeIrmark,
  GB_RTI_FPS_GOVTALK_FORMAT,
  gbRtiFpsGovTalkDocument,
  irmarkPayload,
  LocalGovTalkTransport,
  statedIrmark,
  submitGovTalkMessage,
  withSenderDetails,
  type GovTalkTransport,
} from "./gb-govtalk.js";
import { gbRtiFpsDocument } from "./gb-rti-fps.js";
import { gbPayroll } from "./gb.js";

/**
 * ADR-0653. The IRmark is checked against HMRC's own published example for Gateway protocol services
 * (the three files under `fixtures/hmrc-irmark`, downloaded from GOV.UK's "HMRC IRmark for Gateway
 * Protocol services" publication): the full submission, the canonical payload HMRC hashed, and
 * HMRC's response, whose receipt states the IRmark in base 32 and whose signature carries it in
 * base 64.
 */

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/hmrc-irmark/${name}`, import.meta.url), "utf8");

describe("the IRmark, against HMRC's published example", () => {
  const submission = parseXml(fixture("irmarkexample-submission.xml"));

  it("produces HMRC's canonical payload byte for byte", () => {
    expect(irmarkPayload(submission)).toBe(fixture("irmarkexample-canonicalised.xml"));
  });

  it("computes the IRmark the submission states, in both encodings HMRC publishes", () => {
    const mark = computeIrmark(submission);
    expect(mark.base64).toBe("RPfWtxHeCZRcwfitnIJmK9xc4OQ=");
    expect(statedIrmark(submission)).toBe(mark.base64);
    expect(mark.base32).toBe("IT35NNYR3YEZIXGB7CWZZATGFPOFZYHE");
    // HMRC's receipt carries both: the base 64 digest in its signature and the base 32 in its message.
    const response = fixture("irmarkexample-response.xml");
    expect(response).toContain(`<dsig:DigestValue>${mark.base64}</dsig:DigestValue>`);
    expect(response).toContain(`IRmark was: ${mark.base32}`);
  });

  it("does not depend on the IRmark's own value, nor on anything outside the Body", () => {
    const blanked = parseXml(
      fixture("irmarkexample-submission.xml")
        .replace("RPfWtxHeCZRcwfitnIJmK9xc4OQ=", "")
        .replace("<SenderID>ctfuser001</SenderID>", "<SenderID>someone-else</SenderID>"),
    );
    expect(computeIrmark(blanked).base64).toBe("RPfWtxHeCZRcwfitnIJmK9xc4OQ=");
  });

  it("changes when one character of the Body changes", () => {
    const edited = parseXml(
      fixture("irmarkexample-submission.xml").replace(
        "<Amount>250.00</Amount>",
        "<Amount>250.01</Amount>",
      ),
    );
    expect(computeIrmark(edited).base64).not.toBe("RPfWtxHeCZRcwfitnIJmK9xc4OQ=");
  });

  it("refuses a document that is not a GovTalk message", () => {
    expect(() => computeIrmark(parseXml("<Body><x/></Body>"))).toThrow(PayrollRefusal);
    expect(() =>
      computeIrmark(parseXml('<GovTalkMessage xmlns="urn:other"><Body/></GovTalkMessage>')),
    ).toThrow(/not a GovTalk message/);
  });
});

describe("base 32 (RFC 4648 §10 test vectors)", () => {
  const vectors: [string, string][] = [
    ["", ""],
    ["f", "MY======"],
    ["fo", "MZXQ===="],
    ["foo", "MZXW6==="],
    ["foob", "MZXW6YQ="],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI======"],
  ];
  for (const [input, out] of vectors) {
    it(`encodes "${input}"`, () => {
      expect(base32(new TextEncoder().encode(input))).toBe(out);
    });
  }
});

// ---- the enveloped FPS ---------------------------------------------------------------------------

const rti = {
  nino: "AB123456C",
  gender: "F",
  hoursWorked: "D",
  address: { lines: ["1 High Street", "Leeds"], postcode: "LS1 1AA" },
};

const employee: PayrollEmployeeFacts = {
  employeeId: "e1",
  jurisdiction: "GB",
  nationality: "GB",
  birthDate: "1988-03-14",
  hireDate: "2019-09-01",
  terminationDate: null,
  jurisdictionFacts: { taxCode: "1257L", niCategory: "A", payrollId: "P001", rti },
};

const period = {
  frequency: "monthly" as const,
  periodStart: "2026-12-06",
  periodEnd: "2027-01-05",
  payDate: "2026-12-24",
  taxYear: "2026-27",
  periodNumber: 9,
};

// Months 1–8 at the same pay, as `gb-rti-fps.test.ts` carries them, so month 9 is cumulative.
const PRIOR_YEAR_TO_DATE = {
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

const govTalk = {
  vendorId: "1234",
  productName: "CrossEngin",
  productVersion: "1.0",
  gatewayTest: true,
};

function filingInput(employerFacts: Record<string, unknown> = { govTalk }): PayrollFilingInput {
  const r = gbPayroll.calculate(
    PayrollCalculationInputSchema.parse({
      employee,
      period,
      currency: "GBP",
      lines: [
        {
          code: "basic",
          label: "Basic salary",
          kind: "earning",
          amountMinor: 300_000,
          taxable: true,
          insurable: true,
          pensionable: true,
          basic: true,
        },
      ],
      yearToDate: { taxYear: "2026-27", figures: PRIOR_YEAR_TO_DATE },
    }),
  );
  return {
    period,
    currency: "GBP",
    employerFacts: {
      rti: { payeReference: "123/AB456", accountsOfficeReference: "123PA00045678" },
      ...employerFacts,
    },
    entries: [
      {
        employee,
        givenName: "Jane",
        familyName: "Doe",
        grossMinor: r.grossMinor,
        netMinor: r.netMinor,
        lines: r.lines,
        yearToDate: r.yearToDate.figures,
        filingFacts: r.filingFacts ?? null,
      },
    ],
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

describe("the rti_fps_govtalk document", () => {
  it("is offered by the GB module beside the bare FPS", () => {
    expect(Object.keys(gbPayroll.filings ?? {})).toEqual(["rti_fps", GB_RTI_FPS_GOVTALK_FORMAT]);
  });

  it("wraps the FPS in a GovTalk envelope with an IRmark that matches its Body", () => {
    const doc = gbRtiFpsGovTalkDocument(filingInput());
    expect(doc.format).toBe(GB_RTI_FPS_GOVTALK_FORMAT);
    expect(doc.fileName).toBe("FPS-2026-27-M9-govtalk.xml");
    expect(doc.mediaType).toBe("application/xml");
    const c = doc.content;
    expect(
      c.startsWith(
        '<?xml version="1.0" encoding="UTF-8"?>\n<GovTalkMessage xmlns="http://www.govtalk.gov.uk/CM/envelope">',
      ),
    ).toBe(true);
    expect(c).toContain("<Class>HMRC-PAYE-RTI-FPS</Class>");
    expect(c).toContain(
      "<Qualifier>request</Qualifier><Function>submit</Function><CorrelationID></CorrelationID>",
    );
    expect(c).toContain("<GatewayTest>1</GatewayTest>");
    expect(c).toContain(
      '<Key Type="TaxOfficeNumber">123</Key><Key Type="TaxOfficeReference">AB456</Key>',
    );
    expect(c).toContain("<URI>1234</URI><Product>CrossEngin</Product><Version>1.0</Version>");
    // No credentials in the document: they belong to whoever submits it.
    expect(c).not.toContain("SenderDetails");
    expect(c).not.toContain("IDAuthentication");
    const parsed = parseXml(c);
    const mark = computeIrmark(parsed);
    expect(doc.irmark).toEqual(mark);
    expect(statedIrmark(parsed)).toBe(mark.base64);
    expect(mark.base64).toMatch(/^[A-Za-z0-9+/]{27}=$/);
    expect(mark.base32).toMatch(/^[A-Z2-7]{32}$/);
    // The IRmark sits in the IRheader before Sender, where the schema puts it.
    expect(c).toMatch(
      /<DefaultCurrency>GBP<\/DefaultCurrency>\s*<IRmark Type="generic">[^<]{28}<\/IRmark>\s*<Sender>Employer<\/Sender>/,
    );
  });

  it("carries the bare FPS unchanged inside the Body", () => {
    const input = filingInput();
    const bare = gbRtiFpsDocument(input).content.replace(/^<\?xml[^>]*>\n/, "");
    const enveloped = gbRtiFpsGovTalkDocument(input).content;
    const withoutMark = enveloped.replace(/<IRmark Type="generic">[^<]*<\/IRmark>\s*/, "");
    expect(withoutMark).toContain(bare.trimEnd());
  });

  it("addresses the live gateway only when the employer facts say so", () => {
    const doc = gbRtiFpsGovTalkDocument(
      filingInput({ govTalk: { ...govTalk, gatewayTest: false } }),
    );
    expect(doc.content).toContain("<GatewayTest>0</GatewayTest>");
  });

  it("refuses without the GovTalk facts, and names the path of a bad one, never its value", () => {
    expect(refusal(() => gbRtiFpsGovTalkDocument(filingInput({})))).toMatch(
      /^payment_facts_invalid: set payroll\.employerFacts\.GB\.govTalk/,
    );
    const bad = refusal(() =>
      gbRtiFpsGovTalkDocument(filingInput({ govTalk: { ...govTalk, vendorId: "12AB" } })),
    );
    expect(bad).toBe(
      "payment_facts_invalid: payroll.employerFacts.GB.govTalk is invalid at: vendorId",
    );
    expect(
      refusal(() => gbRtiFpsGovTalkDocument(filingInput({ govTalk: { vendorId: "1234" } }))),
    ).toMatch(/productName, productVersion, gatewayTest/);
  });

  it("refuses what the bare FPS refuses", () => {
    const input = filingInput();
    const unfrozen = { ...input, entries: input.entries.map((e) => ({ ...e, filingFacts: null })) };
    expect(refusal(() => gbRtiFpsGovTalkDocument(unfrozen))).toMatch(/^filing_facts_missing/);
  });

  it("builds the same document from the same FPS every time", () => {
    const fps = gbRtiFpsDocument(filingInput()).content;
    const a = buildGovTalkFps({
      fps,
      taxOfficeNumber: "123",
      taxOfficeReference: "AB456",
      govTalk,
    });
    const b = buildGovTalkFps({
      fps,
      taxOfficeNumber: "123",
      taxOfficeReference: "AB456",
      govTalk,
    });
    expect(a).toEqual(b);
  });
});

describe("the submission seam (local only)", () => {
  const credentials = { senderId: "test-user", password: "not-a-real-password" };

  it("adds sender details outside the Body, so the IRmark is unchanged", () => {
    const doc = gbRtiFpsGovTalkDocument(filingInput());
    const withSender = withSenderDetails(doc.content, credentials);
    expect(withSender).toContain(
      "</MessageDetails><SenderDetails><IDAuthentication><SenderID>test-user</SenderID><Authentication><Method>clear</Method><Role>principal</Role>",
    );
    expect(computeIrmark(parseXml(withSender))).toEqual(doc.irmark);
    expect(() => withSenderDetails(withSender, credentials)).toThrow(
      /already carries sender details/,
    );
    expect(() => withSenderDetails(doc.content, { senderId: " ", password: "x" })).toThrow(
      PayrollRefusal,
    );
  });

  it("submits to the local stand-in, which acknowledges and keeps no password", async () => {
    const doc = gbRtiFpsGovTalkDocument(filingInput());
    const transport = new LocalGovTalkTransport();
    const reply = await submitGovTalkMessage(doc.content, credentials, transport);
    expect(reply).toEqual({
      qualifier: "acknowledgement",
      correlationId: "LOCAL00000000001",
      irmark: doc.irmark?.base32,
      errors: [],
    });
    expect(transport.received).toHaveLength(1);
    expect(transport.received[0]).not.toContain("not-a-real-password");
    expect(transport.received[0]).not.toContain("SenderDetails");
  });

  it("refuses to send a document whose IRmark does not match, before using the credentials", async () => {
    const doc = gbRtiFpsGovTalkDocument(filingInput());
    const tampered = doc.content.replace("<PayId>P001</PayId>", "<PayId>P002</PayId>");
    let sent = 0;
    const counting: GovTalkTransport = {
      send: () => {
        sent += 1;
        return Promise.reject(new Error("must not be called"));
      },
    };
    await expect(submitGovTalkMessage(tampered, credentials, counting)).rejects.toThrow(
      /IRmark does not match/,
    );
    const unmarked = doc.content.replace(/<IRmark Type="generic">[^<]*<\/IRmark>/, "");
    await expect(submitGovTalkMessage(unmarked, credentials, counting)).rejects.toThrow(
      /no IRmark/,
    );
    expect(sent).toBe(0);
  });

  it("answers the gateway's IRmark errors when handed a bad message directly", async () => {
    const doc = gbRtiFpsGovTalkDocument(filingInput());
    const transport = new LocalGovTalkTransport();
    const tampered = await transport.send(
      doc.content.replace("<PayId>P001</PayId>", "<PayId>P002</PayId>"),
    );
    expect(tampered.qualifier).toBe("error");
    expect(tampered.errors).toEqual([{ code: "2021", text: "The supplied IRmark is incorrect" }]);
    const unmarked = await transport.send(
      doc.content.replace(/<IRmark Type="generic">[^<]*<\/IRmark>/, ""),
    );
    expect(unmarked.errors).toEqual([{ code: "2022", text: "IRmark not found" }]);
  });
});

describe("checkIrmarkOfText", () => {
  it("reproduces HMRC's published IRmark from the example message's text", () => {
    const { computed, stated } = checkIrmarkOfText(fixture("irmarkexample-submission.xml"));
    expect(stated).toBe(computed.base64);
    expect(computed.base64).toBe("RPfWtxHeCZRcwfitnIJmK9xc4OQ=");
    expect(computed.base32).toBe("IT35NNYR3YEZIXGB7CWZZATGFPOFZYHE");
  });
});
