import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseXml, verifyZatcaStamp } from "@crossengin/einvoicing";
import type { TenantSettings } from "@crossengin/operate-runtime";

import type { FetchLike } from "./einvoice-clients.js";
import { startFakeZatca, type FakeZatcaState, type RunningFake } from "./einvoice-fakes.js";
import { einvoiceCertificateStanding, openEinvoiceSecret } from "./einvoice-model.js";
import { EinvoiceService } from "./einvoice-service.js";
import { surveyEinvoiceCertificates } from "./einvoice-wiring.js";
import { InMemoryEinvoiceStore } from "./test-einvoice-store.js";

/**
 * ADR-0539: a ZATCA production CSID renewed with the chain kept continuous, a certificate's expiry
 * said before it bites, and a debit note issued as ZATCA's type 383. Against the local fake ZATCA,
 * which keys a chain by EGS unit rather than by certificate so a renewal that restarted the chain
 * would show as a chain problem there. **Not ZATCA's behaviour**: the renewal call is built from the
 * flow ZATCA's portal manual describes and was not exercised against ZATCA.
 */

const SECRET = new TextEncoder().encode("crossengin-einvoice-test-secret-0123456789abcdef");
const fetchLike: FetchLike = (url, init) => fetch(url, init);
const NOW = new Date("2026-12-16T09:00:00Z");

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
  },
};

const csr = {
  commonName: "EGS-1",
  serialNumber: "1-CrossEngin|2-ERP|3-egs-1",
  organizationUnit: "Riyadh Branch",
  invoiceTypes: "1100",
  location: "RRRD2929",
  industry: "Supply activities",
};
const { serialNumber: _serial, ...renewCsr } = csr;

const LINES = [
  {
    id: "l1",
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
const WALK_IN = { id: "acc3", name: "Walk-in" };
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

function invoice(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    invoice_number: `INV-2026-${id}`,
    state: "draft",
    document_type: "invoice",
    currency: "SAR",
    issue_date: "2026-12-16",
    subtotal: "200.00",
    tax_total: "30.00",
    total: "230.00",
    account_id: "acc1",
    ...extra,
  };
}

async function control(
  fake: RunningFake<FakeZatcaState>,
  body: Record<string, unknown>,
): Promise<void> {
  await fetch(`${fake.url}/__control`, { method: "POST", body: JSON.stringify(body) });
}

describe("renewing a ZATCA unit's production CSID (ADR-0539)", () => {
  const TENANT = "44444444-4444-4444-8444-444444444444";
  let zatca: RunningFake<FakeZatcaState>;
  let store: InMemoryEinvoiceStore;
  let service: EinvoiceService;

  beforeAll(async () => {
    zatca = await startFakeZatca();
    store = new InMemoryEinvoiceStore();
    service = new EinvoiceService({ store, secret: SECRET, fetch: fetchLike, now: () => NOW });
    // A certificate twenty days from expiry, so the warning has something to say.
    await control(zatca, { certificateNotAfter: "2027-01-05T00:00:00Z" });
    await service.onboardZatcaUnit({
      tenantId: TENANT,
      unitId: "egs-1",
      environment: "sandbox",
      endpoint: zatca.url,
      otp: "123345",
      settings: SA_SETTINGS,
      csr,
      createdBy: null,
    });
    await control(zatca, { certificateNotAfter: "2031-06-01T00:00:00Z" });
  });
  afterAll(async () => {
    await zatca.close();
  });

  const issue = (id: string, at: Date, account: Record<string, unknown> = WALK_IN) =>
    service.issue({
      tenantId: TENANT,
      sourceId: id,
      records: {
        invoice: invoice(id),
        lines: LINES,
        account,
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at,
      },
      createdBy: null,
    });

  it("reads the certificate's expiry from the certificate and says it is expiring", async () => {
    const standing = await service.certificateStanding(TENANT);
    expect(standing?.standing).toEqual({
      notAfter: "2027-01-05T00:00:00.000Z",
      daysLeft: 19,
      state: "expiring",
    });
    expect(
      einvoiceCertificateStanding(standing!.unit.certificate, new Date("2027-01-06T00:00:00Z"))
        ?.state,
    ).toBe("expired");
    expect(
      einvoiceCertificateStanding(standing!.unit.certificate, new Date("2026-06-01T00:00:00Z"))
        ?.state,
    ).toBe("valid");
    expect(einvoiceCertificateStanding(null, NOW)).toBeNull();
    expect(einvoiceCertificateStanding("not a certificate", NOW)).toBeNull();
  });

  it("names the expiring certificate in the boot survey, and counts a tenant it could not read", async () => {
    const lines: string[] = [];
    const log = {
      info: (m: string) => lines.push(`info ${m}`),
      warn: (m: string) => lines.push(`warn ${m}`),
      error: (m: string) => lines.push(`error ${m}`),
    };
    const broken = "55555555-5555-4555-8555-555555555555";
    const survey = await surveyEinvoiceCertificates({
      tenantIds: async () => [TENANT, broken, "66666666-6666-4666-8666-666666666666"],
      store: {
        activeUnit: async (t) =>
          t === broken ? Promise.reject(new Error("permission denied")) : store.activeUnit(t),
      },
      now: NOW,
      log,
    });
    expect(survey).toEqual({
      examined: 3,
      units: 1,
      expiring: 1,
      expired: 0,
      unreadable: 1,
      truncated: false,
    });
    expect(
      lines.some(
        (l) =>
          l.startsWith("warn") &&
          l.includes("egs-1") &&
          l.includes("in 19 day(s)") &&
          l.includes("renew-zatca"),
      ),
    ).toBe(true);
    expect(lines.some((l) => l.startsWith("error") && l.includes(broken))).toBe(true);
    expect(lines.at(-1)).toContain("1 expiring within 30 days, 1 tenant(s) unreadable");
  });

  it("refuses to renew while documents signed under a still-valid certificate are pending", async () => {
    await control(zatca, { reporting: "down" });
    const doc = await issue("r1", NOW);
    expect((await service.submit(doc)).status).toBe("pending");
    await expect(
      service.renewZatcaUnit({
        tenantId: TENANT,
        otp: "123345",
        settings: SA_SETTINGS,
        csr: renewCsr,
      }),
    ).rejects.toMatchObject({
      code: "einvoice_renewal_documents_pending",
    });
    // A document signed after the first read and before the lock: the read under the lock still
    // finds it, and nothing reaches ZATCA.
    let reads = 0;
    const racing = Object.create(store, {
      pendingDocuments: {
        value: async (tenantId: string, limit: number) =>
          ++reads === 1 ? [] : store.pendingDocuments(tenantId, limit),
      },
    }) as InMemoryEinvoiceStore;
    const raced = new EinvoiceService({
      store: racing,
      secret: SECRET,
      fetch: fetchLike,
      now: () => NOW,
    });
    const renewalsBefore = zatca.state.renewals.length;
    await expect(
      raced.renewZatcaUnit({
        tenantId: TENANT,
        otp: "123345",
        settings: SA_SETTINGS,
        csr: renewCsr,
      }),
    ).rejects.toMatchObject({
      code: "einvoice_renewal_documents_pending",
    });
    expect(reads).toBe(2);
    expect(zatca.state.renewals.length).toBe(renewalsBefore);
    await control(zatca, { reporting: "ok" });
    expect((await service.submitPending(TENANT)).byStatus["reported"]).toBe(1);
  });

  it("refuses a wrong OTP and changes nothing", async () => {
    const before = await store.activeUnit(TENANT);
    await expect(
      service.renewZatcaUnit({
        tenantId: TENANT,
        otp: "000000",
        settings: SA_SETTINGS,
        csr: renewCsr,
      }),
    ).rejects.toMatchObject({
      code: "einvoice_csid_refused",
    });
    expect(await store.activeUnit(TENANT)).toEqual(before);
  });

  it("refuses a renewal naming another device", async () => {
    await expect(
      service.renewZatcaUnit({
        tenantId: TENANT,
        otp: "123345",
        settings: SA_SETTINGS,
        csr: { ...renewCsr, serialNumber: "1-Other|2-ERP|3-x" },
      }),
    ).rejects.toMatchObject({ code: "einvoice_csr_invalid" });
  });

  it("renews: a new key and certificate, the old CSID retired, and the chain continuing from the last document", async () => {
    const before = (await store.activeUnit(TENANT))!;
    const last = (await issue("r2", NOW, B2B_ACCOUNT))!;
    expect((await service.submit(last)).status).toBe("cleared");
    const head = (await store.activeUnit(TENANT))!;
    const out = await service.renewZatcaUnit({
      tenantId: TENANT,
      otp: "123345",
      settings: SA_SETTINGS,
      csr: renewCsr,
    });
    expect(out.previous?.state).toBe("expiring");
    expect(out.current).toEqual({
      notAfter: "2031-06-01T00:00:00.000Z",
      daysLeft: expect.any(Number),
      state: "valid",
    });
    expect(out.pendingUnderOldCertificate).toBe(0);
    expect(out.unit.certificate).not.toBe(before.certificate);
    expect(
      openEinvoiceSecret(SECRET, TENANT, "egs-1", "private_key", out.unit.privateKeySealed!),
    ).not.toBe(
      openEinvoiceSecret(SECRET, TENANT, "egs-1", "private_key", before.privateKeySealed!),
    );
    // The chain head is the renewal's to leave alone.
    expect(out.unit.lastIcv).toBe(head.lastIcv);
    expect(out.unit.lastInvoiceHash).toBe(head.lastInvoiceHash);
    expect(out.unit.status).toBe("active");
    expect(zatca.state.renewals).toHaveLength(1);

    const next = await issue("r3", NOW, B2B_ACCOUNT);
    expect(next.icv).toBe(head.lastIcv + 1);
    expect(next.previousInvoiceHash).toBe(head.lastInvoiceHash);
    expect(verifyZatcaStamp(parseXml(next.documentXml)).ok).toBe(true);
    expect(next.documentXml).toContain(out.unit.certificate!.slice(0, 40));
    expect((await service.submit(next)).status).toBe("cleared");
    // One unbroken chain across the two certificates, as the fake keys it by unit.
    expect(zatca.state.chainProblems).toEqual([]);
  });

  it("leaves the retired production CSID unusable at the fake", async () => {
    const res = await fetch(`${zatca.url}/production/csids`, {
      method: "PATCH",
      headers: {
        "Accept-Version": "V2",
        OTP: "123345",
        "Content-Type": "application/json",
        Authorization: "Basic eDp5",
      },
      body: JSON.stringify({ csr: "" }),
    });
    expect(res.status).toBe(401);
  });

  it("renews an expired certificate even with documents pending, and submits them under the renewed CSID", async () => {
    const T = "77777777-7777-4777-8777-777777777777";
    const svc = new EinvoiceService({ store, secret: SECRET, fetch: fetchLike, now: () => NOW });
    await control(zatca, { certificateNotAfter: "2026-12-20T00:00:00Z" });
    await svc.onboardZatcaUnit({
      tenantId: T,
      unitId: "egs-x",
      environment: "sandbox",
      endpoint: zatca.url,
      otp: "123345",
      settings: SA_SETTINGS,
      csr: { ...csr, serialNumber: "1-CrossEngin|2-ERP|3-egs-x" },
      createdBy: null,
    });
    await control(zatca, { certificateNotAfter: "2031-06-01T00:00:00Z", reporting: "down" });
    const doc = await svc.issue({
      tenantId: T,
      sourceId: "x1",
      records: {
        invoice: invoice("x1"),
        lines: LINES,
        account: WALK_IN,
        taxCodes: new Map(),
        original: null,
        settings: SA_SETTINGS,
        at: NOW,
      },
      createdBy: null,
    });
    expect((await svc.submit(doc)).status).toBe("pending");
    await control(zatca, { reporting: "ok" });
    // Four days later the certificate has expired; the pending document can no longer wait for it.
    const later = new EinvoiceService({
      store,
      secret: SECRET,
      fetch: fetchLike,
      now: () => new Date("2026-12-21T00:00:00Z"),
    });
    const out = await later.renewZatcaUnit({
      tenantId: T,
      otp: "123345",
      settings: SA_SETTINGS,
      csr: renewCsr,
    });
    expect(out.previous?.state).toBe("expired");
    expect(out.pendingUnderOldCertificate).toBe(1);
    expect((await later.submitPending(T)).byStatus["reported"]).toBe(1);
  });

  it("refuses to renew a UAE unit or a workspace with none", async () => {
    const T2 = "88888888-8888-4888-8888-888888888888";
    await expect(
      service.renewZatcaUnit({ tenantId: T2, otp: "123345", settings: SA_SETTINGS, csr: renewCsr }),
    ).rejects.toMatchObject({
      code: "einvoice_unit_absent",
    });
    await service.registerAspUnit({
      tenantId: T2,
      unitId: "asp-1",
      environment: "sandbox",
      endpoint: "http://127.0.0.1:9",
      token: "t",
      createdBy: null,
    });
    await expect(
      service.renewZatcaUnit({ tenantId: T2, otp: "123345", settings: AE_SETTINGS, csr: renewCsr }),
    ).rejects.toMatchObject({
      code: "einvoice_unit_jurisdiction",
    });
  });
});

describe("a debit note (ADR-0539)", () => {
  const TENANT = "99999999-9999-4999-8999-999999999999";
  let zatca: RunningFake<FakeZatcaState>;
  let store: InMemoryEinvoiceStore;
  let service: EinvoiceService;

  beforeAll(async () => {
    zatca = await startFakeZatca();
    store = new InMemoryEinvoiceStore();
    service = new EinvoiceService({ store, secret: SECRET, fetch: fetchLike, now: () => NOW });
    await service.onboardZatcaUnit({
      tenantId: TENANT,
      unitId: "egs-1",
      environment: "sandbox",
      endpoint: zatca.url,
      otp: "123345",
      settings: SA_SETTINGS,
      csr,
      createdBy: null,
    });
  });
  afterAll(async () => {
    await zatca.close();
  });

  const debit = (extra: Record<string, unknown>, original: Record<string, unknown> | null) =>
    service.issue({
      tenantId: TENANT,
      sourceId: String(extra["id"] ?? "dn1"),
      records: {
        invoice: invoice(String(extra["id"] ?? "dn1"), {
          document_type: "debit_note",
          debit_note_of: "inv1",
          ...extra,
        }),
        lines: LINES,
        account: B2B_ACCOUNT,
        taxCodes: new Map(),
        original,
        settings: SA_SETTINGS,
        at: NOW,
      },
      createdBy: null,
    });

  it("issues ZATCA type 383 referencing the invoice it adjusts, and it clears", async () => {
    const doc = await debit(
      { notes: "Freight charged after delivery" },
      invoice("inv1", { state: "sent" }),
    );
    expect(doc.documentType).toBe("debit_note");
    expect(doc.documentXml).toContain(">383<");
    expect(doc.documentXml).toContain("INV-2026-inv1");
    expect(doc.documentXml).toContain("Freight charged after delivery");
    expect((await service.submit(doc)).status).toBe("cleared");
  });

  it("refuses a debit note naming no invoice, or stating no reason, and spends no link", async () => {
    const before = (await store.activeUnit(TENANT))!.lastIcv;
    await expect(debit({ id: "dn2", notes: "x" }, null)).rejects.toMatchObject({
      code: "einvoice_debit_reference_required",
    });
    await expect(debit({ id: "dn3" }, invoice("inv1"))).rejects.toMatchObject({
      code: "einvoice_debit_reason_required",
    });
    expect((await store.activeUnit(TENANT))!.lastIcv).toBe(before);
  });

  it("refuses a UAE debit note by name rather than issuing it as a sale", async () => {
    const T2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await service.registerAspUnit({
      tenantId: T2,
      unitId: "asp-1",
      environment: "sandbox",
      endpoint: "http://127.0.0.1:9",
      token: "t",
      createdBy: null,
    });
    await expect(
      service.issue({
        tenantId: T2,
        sourceId: "ae-dn",
        records: {
          invoice: invoice("ae-dn", {
            currency: "AED",
            document_type: "debit_note",
            debit_note_of: "ae1",
            notes: "x",
          }),
          lines: LINES,
          account: AE_ACCOUNT,
          taxCodes: new Map(),
          original: invoice("ae1", { currency: "AED" }),
          settings: AE_SETTINGS,
          at: NOW,
        },
        createdBy: null,
      }),
    ).rejects.toMatchObject({ code: "einvoice_debit_note_unsupported" });
  });
});
