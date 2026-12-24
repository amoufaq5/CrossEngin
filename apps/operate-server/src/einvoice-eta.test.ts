import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createTestEtaSigner,
  etaCanonical,
  etaIssuerSignature,
  etaMember,
  etaText,
  etaWithout,
  parseEtaDocument,
  verifyEtaCades,
} from "@crossengin/einvoicing";
import type { TenantSettings } from "@crossengin/operate-runtime";

import type { FetchLike } from "./einvoice-clients.js";
import { einvoiceCommand } from "./einvoice-command.js";
import { RemoteEtaSigner, type EtaUnitCredentials } from "./einvoice-eta.js";
import { startFakeEta, startFakeEtaSigner, type FakeEtaState } from "./einvoice-eta-fake.js";
import { cairoDate, etaDateTimeIssued, mapEtaDocument } from "./einvoice-eta-mapping.js";
import type { RunningFake } from "./einvoice-fakes.js";
import { einvoiceGuard } from "./einvoice-guard.js";
import { EinvoiceRefused, type EinvoiceSourceRecords } from "./einvoice-mapping.js";
import {
  sealEinvoiceSecret,
  statusAdmitsSending,
  type EinvoiceDocument,
} from "./einvoice-model.js";
import { EinvoiceService } from "./einvoice-service.js";
import { InMemoryEinvoiceStore } from "./test-einvoice-store.js";

const TENANT = "22222222-2222-4222-8222-222222222222";
const RIN = "123456789";
const SECRET = new TextEncoder().encode("crossengin-einvoice-test-secret-0123456789abcdef");
const fetchLike: FetchLike = (url, init) => fetch(url, init);
const AT = new Date(Date.UTC(2026, 11, 17, 9, 30, 0));

const EG_SETTINGS: TenantSettings = {
  company: { legalName: "Nile Trading SAE" },
  einvoicing: {
    eta: {
      registrationNumber: RIN,
      activityCode: "4620",
      branchId: "0",
      governorate: "Cairo",
      regionCity: "Nasr City",
      street: "1 Abbas El Akkad",
      buildingNumber: "12",
    },
  },
};

const ACCOUNT = {
  id: "acc1",
  name: "Delta Buyer SAE",
  country: "EG",
  vat_number: "987654321",
  governorate: "Giza",
  city: "Dokki",
  street: "2 Tahrir St",
  building_number: "3",
};

const VAT: Record<string, unknown> = {
  id: "tc-vat",
  code: "VAT14",
  rate_pct: "14.000",
  kind: "vat",
};
const WHT: Record<string, unknown> = {
  id: "tc-wht",
  code: "WHT1",
  rate_pct: "1.000",
  kind: "withholding",
  eta_tax_type: "T4",
  eta_tax_subtype: "W010",
};

function invoice(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    invoice_number: `INV-EG-${id}`,
    state: "draft",
    document_type: "invoice",
    currency: "EGP",
    issue_date: "2026-12-17",
    due_date: "2027-01-16",
    subtotal: "300.00",
    tax_total: "28.00",
    total: "328.00",
    account_id: "acc1",
    ...extra,
  };
}

const LINES = [
  {
    id: "l1",
    position: 1,
    description: "Widget",
    quantity: "2",
    unit_price: "100",
    line_total: "200.00",
    tax_code_id: "tc-vat",
    item_code_type: "EGS",
    item_code: `EG-${RIN}-1001`,
    unit_type: "EA",
  },
  {
    id: "l2",
    position: 2,
    description: "Advice",
    quantity: "1",
    unit_price: "100",
    line_total: "100.00",
    tax_code_id: "tc-wht",
    item_code_type: "GS1",
    item_code: "10003752",
    unit_type: "EA",
  },
];

function records(
  inv: Record<string, unknown>,
  over: Partial<EinvoiceSourceRecords> = {},
): EinvoiceSourceRecords {
  return {
    invoice: inv,
    lines: LINES,
    account: ACCOUNT,
    taxCodes: new Map([
      ["tc-vat", VAT],
      ["tc-wht", WHT],
    ]),
    original: null,
    settings: EG_SETTINGS,
    at: AT,
    ...over,
  };
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof EinvoiceRefused) return err.code;
    throw err;
  }
  return "none";
}

describe("mapping an ERP invoice to an ETA document (ADR-0545)", () => {
  it("states the seller, a business receiver, coded lines and the taxes", () => {
    const m = mapEtaDocument(records(invoice("a")));
    expect(m.type).toBe("invoice");
    expect(m.input.issuer).toMatchObject({ type: "B", id: RIN, name: "Nile Trading SAE" });
    expect(m.input.receiver).toMatchObject({ type: "B", id: "987654321" });
    expect(m.input.lines.map((l) => l.tax)).toEqual([
      { taxType: "T1", subType: "V009", rate: "14.000" },
      { taxType: "T4", subType: "W010", rate: "1.000" },
    ]);
    expect(m.input.dateTimeIssued).toBe("2026-12-17T09:30:00Z");
  });

  it("dates a past invoice late on its own Cairo day, and refuses a future one", () => {
    expect(etaDateTimeIssued("2026-12-10", AT)).toBe("2026-12-10T20:59:59Z");
    expect(cairoDate(new Date(Date.UTC(2026, 11, 17, 22, 30)))).toBe("2026-12-18");
    expect(refusal(() => etaDateTimeIssued("2026-12-19", AT))).toBe(
      "einvoice_issue_date_in_future",
    );
  });

  it("refuses, by name, what ETA would need and the records do not hold", () => {
    expect(
      refusal(() =>
        mapEtaDocument(records(invoice("a"), { settings: { company: { name: "X" } } })),
      ),
    ).toBe("einvoice_seller_incomplete");
    expect(refusal(() => mapEtaDocument(records(invoice("a", { currency: "USD" }))))).toBe(
      "einvoice_currency_unsupported",
    );
    expect(
      refusal(() =>
        mapEtaDocument(records(invoice("a"), { lines: [{ ...LINES[0]!, item_code: undefined }] })),
      ),
    ).toBe("einvoice_line_item_code_required");
    expect(refusal(() => mapEtaDocument(records(invoice("a", { tax_total: "29.00" }))))).toBe(
      "einvoice_totals_mismatch",
    );
    expect(
      refusal(() =>
        mapEtaDocument(records(invoice("a"), { lines: [{ ...LINES[0]!, line_total: "200.01" }] })),
      ),
    ).toBe("einvoice_totals_mismatch");
    const noSubtype = new Map<string, Record<string, unknown>>([
      ["tc-vat", VAT],
      ["tc-wht", { ...WHT, eta_tax_subtype: undefined }],
    ]);
    expect(refusal(() => mapEtaDocument(records(invoice("a"), { taxCodes: noSubtype })))).toBe(
      "einvoice_eta_tax_type_required",
    );
    const tableTax = new Map<string, Record<string, unknown>>([
      ["tc-vat", { ...VAT, eta_tax_type: "T2" }],
      ["tc-wht", WHT],
    ]);
    expect(refusal(() => mapEtaDocument(records(invoice("a"), { taxCodes: tableTax })))).toBe(
      "einvoice_eta_tax_type_unsupported",
    );
    expect(
      refusal(() =>
        mapEtaDocument(
          records(invoice("a"), {
            lines: [{ ...LINES[0]!, tax_code_id: undefined, tax_rate_pct: "0" }],
          }),
        ),
      ),
    ).toBe("einvoice_eta_tax_type_required");
    expect(
      refusal(() => mapEtaDocument(records(invoice("a", { document_type: "credit_note" })))),
    ).toBe("einvoice_credit_reference_required");
  });

  it("identifies a person by national ID only at or above 50,000 EGP", () => {
    const person = { id: "acc9", name: "Mona Adel", country: "EG" };
    const small = mapEtaDocument(records(invoice("p"), { account: person }));
    expect(small.input.receiver).toEqual({ type: "P", name: "Mona Adel" });
    const bigLine = [{ ...LINES[0]!, quantity: "500", line_total: "50000.00" }];
    const big = invoice("q", { subtotal: "50000.00", tax_total: "7000.00", total: "57000.00" });
    expect(refusal(() => mapEtaDocument(records(big, { account: person, lines: bigLine })))).toBe(
      "einvoice_buyer_incomplete",
    );
    const identified = mapEtaDocument(
      records(big, {
        lines: bigLine,
        account: {
          ...person,
          registration_scheme: "NAT",
          registration_id: "29001011234567",
          governorate: "Cairo",
          city: "Maadi",
          street: "9 Road",
          building_number: "4",
        },
      }),
    );
    expect(identified.input.receiver).toMatchObject({ type: "P", id: "29001011234567" });
  });
});

describe("Egyptian e-invoices against the local fake ETA (ADR-0545)", () => {
  let eta: RunningFake<FakeEtaState>;
  let store: InMemoryEinvoiceStore;
  let service: EinvoiceService;
  const rejected: string[] = [];
  const signer = createTestEtaSigner(RIN);

  const register = async (
    unitId: string,
    creds: Partial<EtaUnitCredentials> = {},
    withKey = true,
  ): Promise<void> => {
    await store.createUnit({
      tenantId: TENANT,
      unitId,
      jurisdiction: "EG",
      environment: "sandbox",
      status: "onboarding",
      endpoint: eta.url,
      egsSerial: null,
      privateKeySealed: withKey
        ? sealEinvoiceSecret(SECRET, TENANT, unitId, "private_key", signer.privateKeyPem)
        : null,
      aspCredentialsSealed: null,
      createdBy: null,
    });
    await store.updateUnitCredentials(TENANT, unitId, {
      status: "active",
      certificate: signer.certificateBase64,
      complianceTokenSealed: null,
      productionTokenSealed: sealEinvoiceSecret(
        SECRET,
        TENANT,
        unitId,
        "production_token",
        JSON.stringify({
          clientId: "fake-client",
          clientSecret: "fake-secret",
          identityUrl: eta.url,
          ...creds,
        } satisfies EtaUnitCredentials),
      ),
    });
  };

  const issue = (
    id: string,
    over: Partial<EinvoiceSourceRecords> = {},
    extra: Record<string, unknown> = {},
  ): Promise<EinvoiceDocument> =>
    service.issue({
      tenantId: TENANT,
      sourceId: id,
      records: records(invoice(id, extra), over),
      createdBy: "u1",
    });

  beforeAll(async () => {
    eta = await startFakeEta({ rin: RIN });
  });
  afterAll(async () => {
    await eta.close();
  });
  beforeEach(async () => {
    eta.state.mode = "ok";
    eta.state.validationReads = 0;
    eta.state.dropNextAnswers = 0;
    eta.state.dropNextCancelAnswers = 0;
    eta.state.cancelWindowMs = 7 * 24 * 3_600_000;
    eta.state.duplicateWindowMs = 10 * 60_000;
    store = new InMemoryEinvoiceStore();
    rejected.length = 0;
    service = new EinvoiceService({
      store,
      secret: SECRET,
      fetch: fetchLike,
      now: () => AT,
      onRejected: (d) => rejected.push(d.documentId),
      etaValidationPolls: 2,
      etaValidationPollDelayMs: 0,
    });
    await register("eta-1");
  });

  it("issues a signed document whose signature verifies over its own canonical form", async () => {
    const doc = await issue("i1");
    expect(doc).toMatchObject({
      documentKind: "eta",
      documentType: "invoice",
      status: "pending",
      icv: null,
    });
    const parsed = parseEtaDocument(doc.documentXml);
    const canonical = etaCanonical(etaWithout(parsed, "signatures"));
    const v = verifyEtaCades(etaIssuerSignature(parsed)!, canonical);
    expect(v.valid).toBe(true);
    expect(v.registrationNumber).toBe(RIN);
    expect(etaText(parsed, "totalAmount")).toBe("327.00000");
    expect(doc.invoiceHash).toBe(
      Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
      ).toString("base64"),
    );
    // ETA keeps no chain: the unit's head did not move.
    expect((await store.getUnit(TENANT, "eta-1"))?.lastIcv).toBe(0);
  });

  it("submits, follows ETA's validation to valid, and only then lets the invoice be sent", async () => {
    const doc = await issue("i2");
    expect(statusAdmitsSending("eta", doc.status)).toBe(false);
    const done = await service.submit(doc, { awaitValidation: true });
    expect(done.status).toBe("valid");
    expect(done.authorityUuid).toMatch(/^[0-9A-Z]{26}$/);
    expect(done.authorityLongId).toMatch(/^[0-9A-Z]{42}$/);
    expect(statusAdmitsSending("eta", done.status)).toBe(true);
    expect(eta.state.tokensIssued).toBeGreaterThan(0);
  });

  it("leaves a slow validation submitted, and the job decides it", async () => {
    eta.state.validationReads = 5;
    const after = await service.submit(await issue("i3"), { awaitValidation: true });
    expect(after.status).toBe("submitted");
    eta.state.validationReads = 0;
    for (const d of eta.state.documents.values()) d.pendingReads = 0;
    const run = await service.submitPending(TENANT);
    expect(run.byStatus).toMatchObject({ valid: 1 });
    expect((await store.liveDocument(TENANT, "i3"))?.status).toBe("valid");
  });

  it("records ETA's invalid verdict as rejected with its messages, notifies, and lets the invoice be issued again", async () => {
    eta.state.mode = "invalid";
    const after = await service.submit(await issue("i4"), { awaitValidation: true });
    expect(after.status).toBe("rejected");
    expect(after.messages.map((m) => m.code)).toContain("GS1CodeValidator");
    expect(rejected).toEqual([after.documentId]);
    eta.state.mode = "ok";
    // The same bytes again within ten minutes would be ETA's DuplicateSubmission; a re-issue a little
    // later carries a new signing time and is a new payload.
    const same = await service.submit(await issue("i4"));
    expect(same).toMatchObject({ status: "pending", lastFailure: "eta_duplicate_submission" });
    // Once the window has passed the job retries: it searches first, finds only the invalid one (not
    // adoptable), and submits again.
    eta.state.duplicateWindowMs = 0;
    const run = await service.submitPending(TENANT);
    expect(run.byStatus["submitted"] ?? 0).toBe(1);
    await service.submitPending(TENANT);
    const again = (await store.liveDocument(TENANT, "i4"))!;
    expect(again.status).toBe("valid");
    expect(again.documentId).not.toBe(after.documentId);
  });

  it("records a submission ETA refuses outright as rejected", async () => {
    eta.state.mode = "reject";
    const after = await service.submit(await issue("i5"));
    expect(after.status).toBe("rejected");
    expect(after.messages[0]?.code).toBe("BadArgument");
  });

  it("keeps a document pending through an outage and submits it once ETA is back", async () => {
    eta.state.mode = "down";
    const after = await service.submit(await issue("i6"));
    expect(after).toMatchObject({ status: "pending", lastFailure: "eta_http_503" });
    eta.state.mode = "ok";
    const run = await service.submitPending(TENANT);
    expect(run.byStatus["submitted"] ?? 0).toBe(1);
  });

  it("adopts a submission whose answer was lost instead of submitting the invoice a second time", async () => {
    eta.state.dropNextAnswers = 1;
    const before = eta.state.documents.size;
    const lost = await service.submit(await issue("i7"));
    expect(lost).toMatchObject({ status: "pending", lastFailure: "transport_error" });
    const adopted = await service.submit(lost, { awaitValidation: true });
    expect(adopted.status).toBe("valid");
    expect(eta.state.documents.size).toBe(before + 1);
  });

  it("issues a credit note that references the valid invoice's ETA UUID, and refuses one for an invoice ETA has not validated", async () => {
    const original = await service.submit(await issue("i8"), { awaitValidation: true });
    const credit = await issue(
      "c8",
      { original: invoice("i8") },
      { document_type: "credit_note", credit_note_of: "i8", notes: "Returned goods" },
    );
    const parsed = parseEtaDocument(credit.documentXml);
    expect(etaText(parsed, "documentType")).toBe("C");
    expect(etaMember(parsed, "references")).toEqual([original.authorityUuid]);
    expect((await service.submit(credit, { awaitValidation: true })).status).toBe("valid");
    await issue("i9");
    await expect(
      issue(
        "c9",
        { original: invoice("i9") },
        { document_type: "credit_note", credit_note_of: "i9" },
      ),
    ).rejects.toMatchObject({
      code: "einvoice_reference_not_valid",
    });
  });

  it("cancels a valid document at ETA, freeing the invoice; ETA's refusals are named", async () => {
    const valid = await service.submit(await issue("i10"), { awaitValidation: true });
    const unit = (await store.getUnit(TENANT, "eta-1"))!;
    const cancelled = await service.eta.cancel(unit, valid, "Wrong buyer details");
    expect(cancelled.status).toBe("cancelled");
    expect(await store.liveDocument(TENANT, "i10")).toBeNull();
    // Out of window.
    const late = await service.submit(await issue("i11"), { awaitValidation: true });
    eta.state.cancelWindowMs = -1;
    await expect(service.eta.cancel(unit, late, "Wrong invoice details")).rejects.toMatchObject({
      code: "einvoice_cancel_refused",
      facts: { authorityCode: "OperationPeriodOver" },
    });
    // Referenced by a valid credit note.
    eta.state.cancelWindowMs = 7 * 24 * 3_600_000;
    const credit = await issue(
      "c11",
      { original: invoice("i11") },
      { document_type: "credit_note", credit_note_of: "i11", notes: "Discount" },
    );
    await service.submit(credit, { awaitValidation: true });
    await expect(service.eta.cancel(unit, late, "Wrong invoice details")).rejects.toMatchObject({
      facts: { authorityCode: "ActiveReferencingDocuments" },
    });
  });

  it("records a cancellation ETA took whose answer was lost, rather than refusing the retry for ever (ADR-0550)", async () => {
    const valid = await service.submit(await issue("i12"), { awaitValidation: true });
    const unit = (await store.getUnit(TENANT, "eta-1"))!;
    eta.state.dropNextCancelAnswers = 1;
    await expect(service.eta.cancel(unit, valid, "Wrong buyer details")).rejects.toMatchObject({
      code: "einvoice_authority_unreachable",
    });
    // ETA holds it cancelled; this side still holds it valid, which is what the retry meets.
    expect(
      [...eta.state.documents.values()].find((d) => d.uuid === valid.authorityUuid)?.status,
    ).toBe("Cancelled");
    expect((await store.liveDocument(TENANT, "i12"))?.status).toBe("valid");
    const retried = await service.eta.cancel(
      unit,
      (await store.liveDocument(TENANT, "i12"))!,
      "Wrong buyer details",
    );
    expect(retried.status).toBe("cancelled");
    expect(retried.messages.map((m) => m.code)).toContain("cancelled_at_eta");
    expect(await store.liveDocument(TENANT, "i12")).toBeNull();
    // A refusal ETA means is still a refusal: a valid document out of its window stays valid.
    const late = await service.submit(await issue("i13"), { awaitValidation: true });
    eta.state.cancelWindowMs = -1;
    await expect(service.eta.cancel(unit, late, "Wrong invoice details")).rejects.toMatchObject({
      facts: { authorityCode: "OperationPeriodOver" },
    });
    expect((await store.liveDocument(TENANT, "i13"))?.status).toBe("valid");
  });

  it("signs through a signing service beside the token, and refuses one that answers with another taxpayer's certificate", async () => {
    const token = "signer-token";
    const good = await startFakeEtaSigner(signer, token);
    const wrong = await startFakeEtaSigner(createTestEtaSigner("555555555"), token);
    try {
      store = new InMemoryEinvoiceStore();
      service = new EinvoiceService({
        store,
        secret: SECRET,
        fetch: fetchLike,
        now: () => AT,
        etaValidationPolls: 1,
        etaValidationPollDelayMs: 0,
      });
      await register("eta-remote", { signer: { url: good.url, token } }, false);
      const doc = await issue("r1");
      expect(good.state.signed).toBe(1);
      expect((await service.submit(doc, { awaitValidation: true })).status).toBe("valid");
      const other = new RemoteEtaSigner(wrong.url, token, fetchLike);
      service = new EinvoiceService({
        store,
        secret: SECRET,
        fetch: fetchLike,
        now: () => AT,
        etaSignerFor: () => other,
      });
      await expect(issue("r2")).rejects.toMatchObject({ code: "einvoice_signature_invalid" });
      expect(await store.liveDocument(TENANT, "r2")).toBeNull();
    } finally {
      await good.close();
      await wrong.close();
    }
  });
});

describe("the send guard over an Egyptian document (ADR-0545)", () => {
  const guard = (status: EinvoiceDocument["status"]) =>
    einvoiceGuard(
      {
        guardFacts: () =>
          Promise.resolve({
            activeUnit: true,
            activeJurisdiction: "EG" as const,
            live: { documentId: "edoc_x", documentKind: "eta", status },
          }),
      },
      () => undefined,
    );

  it("refuses sending until ETA has validated, and voiding until the document is cancelled", async () => {
    const send = {
      tenantId: TENANT,
      entity: "Invoice",
      id: "i1",
      operation: "transition" as const,
      before: { state: "draft" },
      after: { state: "sent" },
    };
    const pending = await guard("submitted")(send as never);
    expect(pending).toMatchObject({ error: "einvoice_clearance_pending" });
    expect(pending?.detail).toMatch(/ETA has validated/);
    expect(await guard("valid")(send as never)).toBeNull();
    const voided = await guard("valid")({ ...send, after: { state: "void" } } as never);
    expect(voided).toMatchObject({ error: "einvoice_void_refused" });
    expect(voided?.detail).toMatch(/\/cancel/);
  });
});

describe("operate-server einvoice onboard-eta refusals (ADR-0545)", () => {
  const io = (env: Record<string, string>) => {
    const err: string[] = [];
    return {
      err,
      io: {
        env,
        stdout: () => undefined,
        stderr: (t: string) => err.push(t),
        connect: () => {
          throw new Error("must not connect");
        },
      },
    };
  };
  const argv = [
    "onboard-eta",
    "--tenant",
    TENANT,
    "--unit",
    "eta-1",
    "--environment",
    "sandbox",
    "--client-id",
    "cid",
    "--certificate-file",
    "/nonexistent",
  ];

  it("refuses before connecting when a secret or a signer is missing, or the environment is not ETA's", async () => {
    const base = { EINVOICE_SECRET: Buffer.from(SECRET).toString("base64") };
    let r = io(base);
    expect(await einvoiceCommand(argv, r.io)).toBe(2);
    expect(r.err.join("")).toMatch(/ETA_CLIENT_SECRET/);
    r = io({ ...base, ETA_CLIENT_SECRET: "s" });
    expect(await einvoiceCommand(argv, r.io)).toBe(2);
    expect(r.err.join("")).toMatch(/exactly one signer/);
    r = io({ ...base, ETA_CLIENT_SECRET: "s", ETA_SIGNING_KEY: "k" });
    expect(await einvoiceCommand(argv, r.io)).toBe(2);
    expect(r.err.join("")).toMatch(/certificate-file/);
    r = io(base);
    expect(
      await einvoiceCommand(
        argv.map((a) => (a === "sandbox" ? "simulation" : a)),
        r.io,
      ),
    ).toBe(2);
    expect(r.err.join("")).toMatch(/sandbox \(ETA preproduction\) or production/);
  });
});
