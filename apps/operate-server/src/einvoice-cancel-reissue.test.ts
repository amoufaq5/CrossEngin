import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerOutput } from "@crossengin/api-gateway-runtime";
import { createTestEtaSigner } from "@crossengin/einvoicing";
import type { TenantSettings } from "@crossengin/operate-runtime";

import type { FetchLike } from "./einvoice-clients.js";
import type { EtaUnitCredentials } from "./einvoice-eta.js";
import { startFakeEta, type FakeEtaState } from "./einvoice-eta-fake.js";
import type { RunningFake } from "./einvoice-fakes.js";
import { sealEinvoiceSecret } from "./einvoice-model.js";
import { buildEinvoiceRoutes, EINVOICE_OPERATIONS } from "./einvoice-routes.js";
import { EinvoiceService } from "./einvoice-service.js";
import type { OperationDispatcher, OperationDispatchRequest } from "./operation-dispatch.js";
import { InMemoryEinvoiceStore } from "./test-einvoice-store.js";

/**
 * ADR-0550 Q3, run (ADR-0563): an Egyptian invoice whose document was cancelled at ETA, whose void then
 * failed, and which was issued again with a document ETA rejected. A repeat cancel takes the cancelled
 * document as the record of the cancellation and voids the invoice — correct, because the only other
 * document ETA holds for it is invalid, so nothing is live there. These are the real routes over the
 * local fake ETA, with a fake dispatcher standing in for the gateway's own invoice handlers (the void is
 * refused while a live e-document exists, as `einvoiceGuard` refuses it, and can be made to fail once).
 */

const TENANT = "22222222-2222-4222-8222-222222222222";
const RIN = "123456789";
const SECRET = new TextEncoder().encode("crossengin-einvoice-test-secret-0123456789abcdef");
const fetchLike: FetchLike = (url, init) => fetch(url, init);
const AT = new Date(Date.UTC(2026, 11, 17, 9, 30, 0));

const SETTINGS: TenantSettings = {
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

const PRINCIPAL: ResolvedPrincipal = {
  principalId: "33333333-3333-4333-8333-333333333333",
  tenantId: TENANT,
  principalKind: "user",
  authScheme: "bearer_jwt",
  grantedScopes: ["erp_admin"],
  mfaProofAgeSeconds: null,
  resolvedAt: AT.toISOString(),
};

type Rec = Record<string, unknown>;

function ok(body: unknown): HandlerOutput {
  return { kind: "json", status: 200, body } as HandlerOutput;
}

describe("a repeat ETA cancel after a failed void and a rejected re-issue (ADR-0550 Q3, ADR-0563)", () => {
  let eta: RunningFake<FakeEtaState>;
  let store: InMemoryEinvoiceStore;
  let service: EinvoiceService;
  const signer = createTestEtaSigner(RIN);
  const records = new Map<string, Rec>();
  let failNextVoid = false;
  const voids: number[] = [];

  const dispatcher: OperationDispatcher = {
    atomically: null,
    spec: () => undefined,
    async dispatch(req: OperationDispatchRequest) {
      const [entity, action] = req.operationId.split(".") as [string, string];
      if (action === "read") {
        const r = records.get(`${entity}:${req.params["id"] ?? ""}`);
        return {
          kind: "answered",
          output:
            r === undefined
              ? ({ kind: "json", status: 404, body: { error: "not_found" } } as HandlerOutput)
              : ok(r),
        };
      }
      if (req.operationId === "invoiceLine.list") {
        const data = [...records.entries()]
          .filter(([k]) => k.startsWith("invoiceLine:"))
          .map(([, v]) => v);
        return { kind: "answered", output: ok({ data, page: { nextCursor: null } }) };
      }
      if (req.operationId === "invoice.send" || req.operationId === "invoice.void") {
        const id = req.params["id"] ?? "";
        const inv = records.get(`invoice:${id}`)!;
        if (req.operationId === "invoice.void") {
          voids.push(Date.now());
          if ((await store.liveDocument(TENANT, id)) !== null) {
            return {
              kind: "answered",
              output: {
                kind: "json",
                status: 409,
                body: { error: "einvoice_void_refused", detail: "cancel it at /cancel" },
              } as HandlerOutput,
            };
          }
          if (failNextVoid) {
            failNextVoid = false;
            return {
              kind: "answered",
              output: {
                kind: "json",
                status: 500,
                body: { error: "write_failed" },
              } as HandlerOutput,
            };
          }
          records.set(`invoice:${id}`, { ...inv, state: "void" });
        } else {
          records.set(`invoice:${id}`, { ...inv, state: "sent" });
        }
        return { kind: "answered", output: ok(records.get(`invoice:${id}`)) };
      }
      return { kind: "not_served", operationId: req.operationId };
    },
  };

  const routes = () =>
    buildEinvoiceRoutes(
      { store, service, settings: { get: () => Promise.resolve(SETTINGS) }, now: () => AT },
      () => dispatcher,
    );

  const ask = async (
    operationId: string,
    id: string,
    body: Rec | null = null,
  ): Promise<{ status: number; body: Rec }> => {
    const r = routes().find((x) => x.route.operationId === operationId);
    if (r === undefined) throw new Error(`no route ${operationId}`);
    const out = (await r.handler({
      principal: PRINCIPAL,
      request: { id: "req_1" },
      params: { id },
      parsedBody: body,
    } as never)) as HandlerOutput;
    if (out.kind !== "json") throw new Error("expected a json answer");
    return { status: out.status, body: out.body as Rec };
  };

  beforeAll(async () => {
    eta = await startFakeEta({ rin: RIN });
  });
  afterAll(async () => {
    await eta.close();
  });
  beforeEach(async () => {
    eta.state.mode = "ok";
    eta.state.validationReads = 0;
    eta.state.duplicateWindowMs = 0;
    store = new InMemoryEinvoiceStore();
    service = new EinvoiceService({
      store,
      secret: SECRET,
      fetch: fetchLike,
      now: () => AT,
      etaValidationPolls: 2,
      etaValidationPollDelayMs: 0,
    });
    records.clear();
    voids.length = 0;
    failNextVoid = false;
    records.set("invoice:i1", {
      id: "i1",
      invoice_number: "INV-EG-i1",
      state: "draft",
      document_type: "invoice",
      currency: "EGP",
      issue_date: "2026-12-17",
      due_date: "2027-01-16",
      subtotal: "200.00",
      tax_total: "28.00",
      total: "228.00",
      account_id: "acc1",
    });
    records.set("invoiceLine:l1", {
      id: "l1",
      invoice_id: "i1",
      position: 1,
      description: "Widget",
      quantity: "2",
      unit_price: "100",
      line_total: "200.00",
      tax_code_id: "tc-vat",
      item_code_type: "EGS",
      item_code: `EG-${RIN}-1001`,
      unit_type: "EA",
    });
    records.set("account:acc1", {
      id: "acc1",
      name: "Delta Buyer SAE",
      country: "EG",
      vat_number: "987654321",
      governorate: "Giza",
      city: "Dokki",
      street: "2 Tahrir St",
      building_number: "3",
    });
    records.set("taxCode:tc-vat", { id: "tc-vat", code: "VAT14", rate_pct: "14.000", kind: "vat" });
    await store.createUnit({
      tenantId: TENANT,
      unitId: "eta-1",
      jurisdiction: "EG",
      environment: "sandbox",
      status: "onboarding",
      endpoint: eta.url,
      egsSerial: null,
      privateKeySealed: sealEinvoiceSecret(
        SECRET,
        TENANT,
        "eta-1",
        "private_key",
        signer.privateKeyPem,
      ),
      aspCredentialsSealed: null,
      createdBy: null,
    });
    await store.updateUnitCredentials(TENANT, "eta-1", {
      status: "active",
      certificate: signer.certificateBase64,
      complianceTokenSealed: null,
      productionTokenSealed: sealEinvoiceSecret(
        SECRET,
        TENANT,
        "eta-1",
        "production_token",
        JSON.stringify({
          clientId: "fake-client",
          clientSecret: "fake-secret",
          identityUrl: eta.url,
        } satisfies EtaUnitCredentials),
      ),
    });
  });

  it("voids the invoice, naming the cancelled document, and leaves the rejected one as history", async () => {
    // Issued, validated, sent.
    const issued = await ask(EINVOICE_OPERATIONS.invoiceIssue, "i1");
    expect(issued.status).toBe(200);
    expect(records.get("invoice:i1")?.["state"]).toBe("sent");
    const first = (await store.liveDocument(TENANT, "i1"))!;
    expect(first.status).toBe("valid");

    // Cancelled at ETA; the void after it fails.
    failNextVoid = true;
    const cancelled = await ask(EINVOICE_OPERATIONS.invoiceCancel, "i1", {
      reason: "Wrong buyer details",
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ voided: false, voidRefusal: { code: "write_failed" } });
    expect(records.get("invoice:i1")?.["state"]).toBe("sent");
    expect(await store.liveDocument(TENANT, "i1")).toBeNull();

    // Issued again; ETA rejects the second document.
    eta.state.mode = "invalid";
    const reissued = await ask(EINVOICE_OPERATIONS.invoiceIssue, "i1");
    expect(reissued.status).toBe(422);
    expect(reissued.body["error"]).toBe("einvoice_rejected");
    const docs = await store.documentsForSource(TENANT, "i1");
    expect(docs.map((d) => d.status)).toEqual(["rejected", "cancelled"]);
    expect(await store.liveDocument(TENANT, "i1")).toBeNull();

    // A repeat cancel: nothing is live at ETA, so the invoice is voided and the cancelled document named.
    eta.state.mode = "ok";
    const repeat = await ask(EINVOICE_OPERATIONS.invoiceCancel, "i1", {
      reason: "Wrong buyer details",
    });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ voided: true, alreadyCancelled: true });
    expect((repeat.body["document"] as Rec)["documentId"]).toBe(first.documentId);
    expect(records.get("invoice:i1")?.["state"]).toBe("void");
    // And a third ask answers the same without voiding again.
    const third = await ask(EINVOICE_OPERATIONS.invoiceCancel, "i1", {
      reason: "Wrong buyer details",
    });
    expect(third.body).toMatchObject({ voided: true, alreadyCancelled: true });
    expect(voids.length).toBe(3);
  });

  it("cancels at ETA again when the re-issued document was validated instead", async () => {
    await ask(EINVOICE_OPERATIONS.invoiceIssue, "i1");
    failNextVoid = true;
    await ask(EINVOICE_OPERATIONS.invoiceCancel, "i1", { reason: "Wrong buyer details" });
    const reissued = await ask(EINVOICE_OPERATIONS.invoiceIssue, "i1");
    expect(reissued.status).toBe(200);
    const second = (await store.liveDocument(TENANT, "i1"))!;
    expect(second.status).toBe("valid");
    const repeat = await ask(EINVOICE_OPERATIONS.invoiceCancel, "i1", {
      reason: "Wrong buyer details",
    });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ voided: true });
    expect(repeat.body["alreadyCancelled"]).toBeUndefined();
    expect((repeat.body["document"] as Rec)["documentId"]).toBe(second.documentId);
    expect((await store.documentsForSource(TENANT, "i1")).map((d) => d.status)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });
});
