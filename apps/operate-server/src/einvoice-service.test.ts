import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  parseXml,
  validatePintAeDocument,
  verifyZatcaStamp,
  decodeZatcaQr,
} from "@crossengin/einvoicing";
import type { TenantSettings } from "@crossengin/operate-runtime";

import type { FetchLike } from "./einvoice-clients.js";
import {
  startFakeAsp,
  startFakeZatca,
  type FakeAspState,
  type FakeZatcaState,
  type RunningFake,
} from "./einvoice-fakes.js";
import { EinvoiceRefused } from "./einvoice-mapping.js";
import { openEinvoiceSecret } from "./einvoice-model.js";
import {
  complianceSamples,
  EinvoiceService,
  qrModuleRows,
  ZATCA_REPORTING_WINDOW_MS,
} from "./einvoice-service.js";
import { InMemoryEinvoiceStore } from "./test-einvoice-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SECRET = new TextEncoder().encode("crossengin-einvoice-test-secret-0123456789abcdef");
const fetchLike: FetchLike = (url, init) => fetch(url, init);

const SA_SETTINGS: TenantSettings = {
  company: { legalName: "Maximum Speed Tech Supply LTD" },
  einvoicing: {
    vatNumber: "399999999900003",
    registrationScheme: "CRN",
    registrationId: "1010010000",
    street: "Prince Sultan",
    buildingNumber: "2322",
    district: "Al-Murabba",
    city: "Riyadh",
    postalCode: "23333",
  },
};

const AE_SETTINGS: TenantSettings = {
  company: { legalName: "Gulf Trading LLC" },
  einvoicing: {
    vatNumber: "100000000000003",
    tradeLicence: "TL-12345",
    tradeLicenceAuthority: "DED",
    street: "Sheikh Zayed Road",
    city: "Dubai",
    emirate: "DXB",
    iban: "AE070331234567890123456",
  },
};

function invoice(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    invoice_number: `INV-2026-${id}`,
    state: "draft",
    document_type: "invoice",
    currency: "SAR",
    issue_date: "2026-12-16",
    due_date: "2027-01-15",
    subtotal: "200.00",
    tax_total: "30.00",
    total: "230.00",
    account_id: "acc1",
    ...extra,
  };
}

const LINES = [
  {
    id: "l1",
    invoice_id: "x",
    position: 1,
    description: "Widget",
    quantity: "2",
    unit_price: "50.0000",
    tax_rate_pct: "15.00",
    line_total: "100.00",
    item_type: "goods",
    classification_code: "84713000",
  },
  {
    id: "l2",
    invoice_id: "x",
    position: 2,
    description: "Support",
    quantity: "1",
    unit_price: "100.0000",
    tax_rate_pct: "15.00",
    line_total: "100.00",
    item_type: "services",
    classification_code: "998313",
  },
];

const B2B_ACCOUNT = {
  id: "acc1",
  name: "Fatoora Samples LTD",
  vat_number: "399999999800003",
  street: "Salah Al-Din",
  building_number: "1111",
  district: "Al-Murooj",
  city: "Riyadh",
  postal_code: "12222",
  country: "SA",
};

const AE_ACCOUNT = {
  id: "acc2",
  name: "Buyer Trading LLC",
  vat_number: "100000000100003",
  street: "Corniche",
  city: "Abu Dhabi",
  emirate: "AUH",
  country: "AE",
};

const csr = {
  commonName: "EGS-1",
  serialNumber: "1-CrossEngin|2-ERP|3-egs-1",
  organizationUnit: "Riyadh Branch",
  invoiceTypes: "1100",
  location: "RRRD2929",
  industry: "Supply activities",
};

describe("e-invoicing against the local fake ZATCA and fake ASP (ADR-0530, ADR-0531)", () => {
  let zatca: RunningFake<FakeZatcaState>;
  let asp: RunningFake<FakeAspState>;
  let store: InMemoryEinvoiceStore;
  let service: EinvoiceService;
  const rejected: string[] = [];

  beforeAll(async () => {
    zatca = await startFakeZatca();
    asp = await startFakeAsp();
    store = new InMemoryEinvoiceStore();
    service = new EinvoiceService({
      store,
      secret: SECRET,
      fetch: fetchLike,
      onRejected: (d) => rejected.push(d.documentId),
    });
  });
  afterAll(async () => {
    await zatca.close();
    await asp.close();
  });

  it("lists the six compliance samples for a standard-and-simplified unit", () => {
    expect(complianceSamples("1100")).toHaveLength(6);
    expect(complianceSamples("0100").map((s) => s.kind)).toEqual([
      "simplified",
      "simplified",
      "simplified",
    ]);
  });

  it("refuses a wrong OTP and leaves the unit onboarding", async () => {
    await expect(
      service.onboardZatcaUnit({
        tenantId: TENANT,
        unitId: "egs-1",
        environment: "sandbox",
        endpoint: zatca.url,
        otp: "000000",
        settings: SA_SETTINGS,
        csr,
        createdBy: null,
      }),
    ).rejects.toThrow(/Invalid-OTP/);
    expect((await store.getUnit(TENANT, "egs-1"))?.status).toBe("onboarding");
  });

  it("onboards a unit end to end: compliance CSID, six compliance checks, production CSID — and seals the key", async () => {
    const out = await service.onboardZatcaUnit({
      tenantId: TENANT,
      unitId: "egs-1",
      environment: "sandbox",
      endpoint: zatca.url,
      otp: "123345",
      settings: SA_SETTINGS,
      csr,
      createdBy: null,
    });
    expect(out.unit.status).toBe("active");
    expect(out.checks.map((c) => c.result)).toEqual(Array(6).fill("accepted"));
    expect(out.unit.privateKeySealed).not.toContain("PRIVATE");
    expect(
      openEinvoiceSecret(SECRET, TENANT, "egs-1", "private_key", out.unit.privateKeySealed!),
    ).toContain("BEGIN EC PRIVATE KEY");
    // Sealed under its own field: the private key's ciphertext does not open as the token.
    expect(() =>
      openEinvoiceSecret(SECRET, TENANT, "egs-1", "production_token", out.unit.privateKeySealed!),
    ).toThrow(/does not open/);
    expect(out.unit.lastIcv).toBe(0);
  });

  it("clears a standard invoice: signed, chained from genesis, QR from the cleared document", async () => {
    const doc = await service.issue({
      tenantId: TENANT,
      sourceId: "inv1",
      records: {
        invoice: invoice("inv1"),
        lines: LINES,
        account: B2B_ACCOUNT,
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: "u1",
    });
    expect(doc.documentKind).toBe("zatca_standard");
    expect(doc.icv).toBe(1);
    expect(doc.status).toBe("pending");
    expect(verifyZatcaStamp(parseXml(doc.documentXml)).ok).toBe(true);
    const cleared = await service.submit(doc);
    expect(cleared.status).toBe("cleared");
    expect(cleared.authorityXml).not.toBeNull();
    expect(cleared.qr).not.toBeNull();
    expect(decodeZatcaQr(cleared.qr!).has(9)).toBe(false);
    expect((await store.activeUnit(TENANT))?.lastIcv).toBe(1);
    expect(qrModuleRows(cleared.qr!).length).toBeGreaterThan(20);
  });

  it("issues a simplified invoice for a buyer with no VAT number, with a reporting deadline, and reports it", async () => {
    const at = new Date("2026-12-16T10:00:00Z");
    const doc = await service.issue({
      tenantId: TENANT,
      sourceId: "inv2",
      records: {
        invoice: invoice("inv2"),
        lines: LINES,
        account: { id: "acc3", name: "Walk-in" },
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at,
      },
      createdBy: null,
    });
    expect(doc.documentKind).toBe("zatca_simplified");
    expect(Date.parse(doc.reportDeadlineAt!) - at.getTime()).toBe(ZATCA_REPORTING_WINDOW_MS);
    expect(decodeZatcaQr(doc.qr!).has(9)).toBe(true);
    expect((await service.submit(doc)).status).toBe("reported");
  });

  it("records a rejection with the authority's messages and tells the administrators, and the chain keeps the link", async () => {
    await fetch(`${zatca.url}/__control`, {
      method: "POST",
      body: JSON.stringify({ clearance: "reject" }),
    });
    const doc = await service.issue({
      tenantId: TENANT,
      sourceId: "inv3",
      records: {
        invoice: invoice("inv3"),
        lines: LINES,
        account: B2B_ACCOUNT,
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at: new Date("2026-12-16T11:00:00Z"),
      },
      createdBy: null,
    });
    const out = await service.submit(doc);
    expect(out.status).toBe("rejected");
    expect(out.messages.some((m) => m.code === "BR-KSA-FAKE" && m.level === "error")).toBe(true);
    expect(rejected).toContain(doc.documentId);
    await fetch(`${zatca.url}/__control`, {
      method: "POST",
      body: JSON.stringify({ clearance: "ok" }),
    });
    // Re-issuing the invoice is a new document on the next link.
    const again = await service.issue({
      tenantId: TENANT,
      sourceId: "inv3",
      records: {
        invoice: invoice("inv3"),
        lines: LINES,
        account: B2B_ACCOUNT,
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at: new Date("2026-12-16T11:05:00Z"),
      },
      createdBy: null,
    });
    expect(again.icv).toBe((doc.icv ?? 0) + 1);
    expect(again.previousInvoiceHash).toBe(doc.invoiceHash);
    expect((await service.submit(again)).status).toBe("cleared");
  });

  it("leaves a document pending while ZATCA is down and resubmits it unchanged", async () => {
    await fetch(`${zatca.url}/__control`, {
      method: "POST",
      body: JSON.stringify({ reporting: "down" }),
    });
    const doc = await service.issue({
      tenantId: TENANT,
      sourceId: "inv4",
      records: {
        invoice: invoice("inv4"),
        lines: LINES,
        account: { id: "acc3", name: "Walk-in" },
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at: new Date("2026-12-16T12:00:00Z"),
      },
      createdBy: null,
    });
    const first = await service.submit(doc);
    expect(first.status).toBe("pending");
    expect(first.lastFailure).toBe("authority_http_503");
    await fetch(`${zatca.url}/__control`, {
      method: "POST",
      body: JSON.stringify({ reporting: "ok" }),
    });
    const run = await service.submitPending(TENANT);
    expect(run.byStatus["reported"]).toBe(1);
    const after = await store.documentById(TENANT, doc.documentId);
    expect(after?.documentXml).toBe(doc.documentXml);
    expect(after?.attempts).toBe(2);
  });

  it("keeps one chain under concurrent issues: consecutive ICVs and no chain problem at the fake", async () => {
    const before = (await store.activeUnit(TENANT))!.lastIcv;
    const docs = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        service.issue({
          tenantId: TENANT,
          sourceId: `conc${i.toString()}`,
          records: {
            invoice: invoice(`conc${i.toString()}`),
            lines: LINES,
            account: { id: "acc3", name: "Walk-in" },
            taxCodes: new Map(),
            original: null,
            settings: SA_SETTINGS,
            at: new Date("2026-12-16T13:00:00Z"),
          },
          createdBy: null,
        }),
      ),
    );
    expect(docs.map((d) => d.icv).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
      Array.from({ length: 8 }, (_, i) => before + i + 1),
    );
    // Submit in chain order (the job's oldest-first order), then the fake has seen one unbroken chain.
    const ordered = [...docs].sort((a, b) => (a.icv ?? 0) - (b.icv ?? 0));
    for (const d of ordered) expect((await service.submit(d)).status).toBe("reported");
    expect(zatca.state.chainProblems).toEqual([]);
  });

  it("refuses an invoice whose header disagrees with its lines, and spends no chain link", async () => {
    const before = (await store.activeUnit(TENANT))!.lastIcv;
    await expect(
      service.issue({
        tenantId: TENANT,
        sourceId: "bad",
        records: {
          invoice: invoice("bad", { total: "231.00" }),
          lines: LINES,
          account: B2B_ACCOUNT,
          taxCodes: new Map(),
          original: null,
          settings: SA_SETTINGS,
          at: new Date("2026-12-16T14:00:00Z"),
        },
        createdBy: null,
      }),
    ).rejects.toMatchObject({ code: "einvoice_totals_mismatch" });
    expect((await store.activeUnit(TENANT))!.lastIcv).toBe(before);
  });

  it("issues a credit note referencing the original and stating its reason", async () => {
    const doc = await service.issue({
      tenantId: TENANT,
      sourceId: "cn1",
      records: {
        invoice: invoice("cn1", {
          document_type: "credit_note",
          credit_note_of: "inv1",
          notes: "Returned goods",
        }),
        lines: LINES,
        account: B2B_ACCOUNT,
        taxCodes: new Map(),
        original: invoice("inv1"),
        settings: SA_SETTINGS,
        at: new Date("2026-12-16T15:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentType).toBe("credit_note");
    expect(doc.documentXml).toContain(">381<");
    expect(doc.documentXml).toContain("INV-2026-inv1");
    expect((await service.submit(doc)).status).toBe("cleared");
  });

  it("refuses a credit note with no reason", async () => {
    await expect(
      service.issue({
        tenantId: TENANT,
        sourceId: "cn2",
        records: {
          invoice: invoice("cn2", { document_type: "credit_note", credit_note_of: "inv1" }),
          lines: LINES,
          account: B2B_ACCOUNT,
          taxCodes: new Map(),
          original: invoice("inv1"),
          settings: SA_SETTINGS,
          at: new Date(),
        },
        createdBy: null,
      }),
    ).rejects.toBeInstanceOf(EinvoiceRefused);
  });

  it("sends a UAE invoice to the ASP, and a retry carries the same idempotency key", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    await service.registerAspUnit({
      tenantId: T2,
      unitId: "asp-1",
      environment: "sandbox",
      endpoint: asp.url,
      token: "fake-asp-token",
      createdBy: null,
    });
    await fetch(`${asp.url}/__control`, { method: "POST", body: JSON.stringify({ mode: "down" }) });
    const doc = await service.issue({
      tenantId: T2,
      sourceId: "ae1",
      records: {
        invoice: invoice("ae1", { currency: "AED" }),
        lines: LINES,
        account: AE_ACCOUNT,
        taxCodes: new Map(),
        original: null,
        settings: AE_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentKind).toBe("pint_ae");
    expect((await service.submit(doc)).status).toBe("pending");
    await fetch(`${asp.url}/__control`, { method: "POST", body: JSON.stringify({ mode: "ok" }) });
    expect((await service.submit((await store.documentById(T2, doc.documentId))!)).status).toBe(
      "accepted",
    );
    expect(asp.state.received.filter((r) => r.status === 202)).toHaveLength(1);
  });

  it("carries a UAE invoice's notes as its document note, where a further charge names its original (ADR-0550)", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    const doc = await service.issue({
      tenantId: T2,
      sourceId: "ae-further",
      records: {
        invoice: invoice("ae-further", {
          currency: "AED",
          notes: "Further charge on INV-2026-ae1: freight",
        }),
        lines: LINES,
        account: AE_ACCOUNT,
        taxCodes: new Map(),
        original: null,
        settings: AE_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentType).toBe("invoice");
    expect(doc.documentXml).toContain(
      "<cbc:Note>Further charge on INV-2026-ae1: freight</cbc:Note>",
    );
    expect(doc.documentXml.indexOf("<cbc:InvoiceTypeCode>380<")).toBeLessThan(
      doc.documentXml.indexOf("<cbc:Note>"),
    );
    expect(validatePintAeDocument(parseXml(doc.documentXml))).toEqual([]);
  });

  it("states the invoice a UAE invoice follows as its preceding invoice reference (ADR-0556)", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    const doc = await service.issue({
      tenantId: T2,
      sourceId: "ae-follow",
      records: {
        invoice: invoice("ae-follow", {
          currency: "AED",
          preceding_invoice_id: "ae1",
          notes: "Freight",
        }),
        lines: LINES,
        account: AE_ACCOUNT,
        taxCodes: new Map(),
        original: invoice("ae1", { currency: "AED", state: "sent", issue_date: "2026-12-10" }),
        settings: AE_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentType).toBe("invoice");
    expect(doc.documentXml).toContain(
      "<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>INV-2026-ae1</cbc:ID><cbc:IssueDate>2026-12-10</cbc:IssueDate></cac:InvoiceDocumentReference></cac:BillingReference>",
    );
    expect(doc.documentXml).toContain("<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>");
    expect(doc.documentXml).toContain("<cbc:Note>Freight</cbc:Note>");
    // Still an invoice: its due date stays (ibr-127-ae), and no credit-note reason code appears.
    expect(doc.documentXml).toContain("<cbc:DueDate>2027-01-15</cbc:DueDate>");
    expect(doc.documentXml).not.toContain("DiscrepancyResponse");
    expect(validatePintAeDocument(parseXml(doc.documentXml))).toEqual([]);
  });

  it("admits a preceding invoice issued before the unit existed, which has no e-invoice", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    const doc = await service.issue({
      tenantId: T2,
      sourceId: "ae-follow-old",
      records: {
        invoice: invoice("ae-follow-old", { currency: "AED", preceding_invoice_id: "legacy" }),
        lines: LINES,
        account: AE_ACCOUNT,
        taxCodes: new Map(),
        original: invoice("legacy", { currency: "AED", state: "paid" }),
        settings: AE_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentXml).toContain("<cbc:ID>INV-2026-legacy</cbc:ID>");
  });

  it("refuses a preceding invoice that is a draft or voided, or whose only e-invoice was rejected", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    const follow = (sourceId: string, original: Record<string, unknown>) =>
      service.issue({
        tenantId: T2,
        sourceId,
        records: {
          invoice: invoice(sourceId, { currency: "AED", preceding_invoice_id: original["id"] }),
          lines: LINES,
          account: AE_ACCOUNT,
          taxCodes: new Map(),
          original,
          settings: AE_SETTINGS,
          at: new Date("2026-12-16T09:00:00Z"),
        },
        createdBy: null,
      });
    for (const state of ["draft", "void"]) {
      await expect(
        follow(`ae-f-${state}`, invoice("p-draft", { currency: "AED", state })),
        state,
      ).rejects.toMatchObject({
        code: "einvoice_preceding_invoice_not_issued",
        status: 409,
      });
    }
    // An invoice whose one e-invoice the ASP rejected.
    await fetch(`${asp.url}/__control`, {
      method: "POST",
      body: JSON.stringify({ mode: "reject" }),
    });
    const refused = await service.issue({
      tenantId: T2,
      sourceId: "ae-rej",
      records: {
        invoice: invoice("ae-rej", { currency: "AED" }),
        lines: LINES,
        account: AE_ACCOUNT,
        taxCodes: new Map(),
        original: null,
        settings: AE_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: null,
    });
    expect((await service.submit(refused)).status).toBe("rejected");
    await fetch(`${asp.url}/__control`, { method: "POST", body: JSON.stringify({ mode: "ok" }) });
    await expect(
      follow("ae-f-rej", invoice("ae-rej", { currency: "AED", state: "sent" })),
    ).rejects.toMatchObject({
      code: "einvoice_preceding_invoice_not_issued",
    });
    // The same original with a document that stands is admitted.
    expect(
      (await follow("ae-f-ok", invoice("ae1", { currency: "AED", state: "sent" }))).documentXml,
    ).toContain("<cbc:ID>INV-2026-ae1</cbc:ID>");
  });

  it("leaves a UAE credit note's reference to the invoice it credits alone, even a voided one", async () => {
    // The preceding-invoice rule is an ordinary invoice's; a credit note is the remedy for a voided
    // invoice, so its original being `void` must not refuse it.
    const T2 = "22222222-2222-4222-8222-222222222222";
    const doc = await service.issue({
      tenantId: T2,
      sourceId: "ae-cn",
      records: {
        invoice: invoice("ae-cn", {
          currency: "AED",
          document_type: "credit_note",
          credit_note_of: "ae-void",
          notes: "Cancelled order",
        }),
        lines: LINES,
        account: AE_ACCOUNT,
        taxCodes: new Map(),
        original: invoice("ae-void", { currency: "AED", state: "void" }),
        settings: AE_SETTINGS,
        at: new Date("2026-12-16T09:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentType).toBe("credit_note");
    expect(doc.documentXml).toContain("<cbc:ID>INV-2026-ae-void</cbc:ID>");
  });

  it("states no preceding invoice on a Saudi invoice, whose format asks for a reference on a credit or debit note only", async () => {
    const doc = await service.issue({
      tenantId: TENANT,
      sourceId: "sa-follow",
      records: {
        invoice: invoice("sa-follow", { preceding_invoice_id: "inv1" }),
        lines: LINES,
        account: B2B_ACCOUNT,
        taxCodes: new Map(),
        original: invoice("inv1", { state: "sent" }),
        settings: SA_SETTINGS,
        at: new Date("2026-12-16T15:00:00Z"),
      },
      createdBy: null,
    });
    expect(doc.documentXml).not.toContain("BillingReference");
  });

  it("refuses a UAE line with no classification", async () => {
    const T2 = "22222222-2222-4222-8222-222222222222";
    await expect(
      service.issue({
        tenantId: T2,
        sourceId: "ae2",
        records: {
          invoice: invoice("ae2", { currency: "AED" }),
          lines: LINES.map((l) => ({ ...l, item_type: null })),
          account: AE_ACCOUNT,
          taxCodes: new Map(),
          original: null,
          settings: AE_SETTINGS,
          at: new Date(),
        },
        createdBy: null,
      }),
    ).rejects.toMatchObject({ code: "einvoice_line_classification_required" });
  });

  it("refuses to issue with no active unit", async () => {
    await expect(
      service.issue({
        tenantId: "33333333-3333-4333-8333-333333333333",
        sourceId: "x",
        records: {
          invoice: invoice("x"),
          lines: LINES,
          account: B2B_ACCOUNT,
          taxCodes: new Map(),
          original: null,
          settings: SA_SETTINGS,
          at: new Date(),
        },
        createdBy: null,
      }),
    ).rejects.toMatchObject({ code: "einvoice_unit_absent" });
  });
});
