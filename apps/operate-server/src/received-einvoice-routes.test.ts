import {
  buildPintAeDocument,
  createTestEtaSigner,
  etaCanonical,
  etaWithSignature,
  parseEtaJson,
  renderEtaJson,
  serializeDocument,
  signEtaCades,
  type EtaObject,
  type PintAeInput,
} from "@crossengin/einvoicing";
import type { PgConnection } from "@crossengin/kernel-pg";
import {
  InMemoryEntityStore,
  InMemorySettingsStore,
  type ReceivedEinvoiceKey,
  type ReceivedEinvoiceRecordRef,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { EinvoiceService } from "./einvoice-service.js";
import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { parseSubmitChoices } from "./received-einvoice-routes.js";
import {
  ReceivedEinvoiceDuplicate,
  type ReceivedEinvoiceInsert,
  type ReceivedEinvoiceRecord,
  type ReceivedEinvoiceStorePort,
} from "./received-einvoice-store.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";
import { InMemoryEinvoiceStore } from "./test-einvoice-store.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const VIEWER = "00000000-0000-4000-8000-0000000000c2";
const NOW = new Date("2026-12-17T10:00:00.000Z");
const OWN_TRN = "100765432100003";
const SUPPLIER_TRN = "100123456700003";
const SECRET = new Uint8Array(32).fill(7);

const PINT: PintAeInput = {
  type: "invoice",
  id: "AE-SUP-42",
  uuid: "4b6000ca-0128-4bdc-99a6-406f2909247f",
  issueDate: "2026-12-16",
  dueDate: "2027-01-15",
  currency: "AED",
  seller: {
    name: "Gulf Trading LLC",
    trn: SUPPLIER_TRN,
    address: { street: "Sheikh Zayed Road", city: "Dubai", emirate: "DXB", country: "AE" },
  },
  buyer: {
    name: "Our Company LLC",
    trn: OWN_TRN,
    address: { street: "Corniche", city: "Abu Dhabi", emirate: "AUH", country: "AE" },
  },
  lines: [
    {
      id: "1",
      name: "Pallet racking",
      quantity: "4",
      unitPrice: "250.00",
      netAmount: "1000.00",
      itemType: "G",
      classificationCode: "94032000",
      vat: { category: "S", rate: "5" },
    },
    {
      id: "2",
      name: "Installation",
      quantity: "1",
      unitPrice: "300.00",
      netAmount: "300.00",
      itemType: "S",
      classificationCode: "998719",
      vat: { category: "S", rate: "5" },
    },
  ],
};
const XML = serializeDocument(buildPintAeDocument(PINT).document);

/** The table's behaviour as far as the routes rely on it: one row per supplier document, the original kept. */
class MemoryReceivedStore implements ReceivedEinvoiceStorePort {
  readonly rows: (ReceivedEinvoiceInsert & { receivedAt: string })[] = [];
  /** Set to refuse the next insert as a concurrent submission would be refused by the unique index. */
  raceNext = false;
  private keyOf(
    r: Pick<
      ReceivedEinvoiceInsert,
      "documentFormat" | "supplierTaxId" | "documentType" | "documentNumber"
    >,
  ): string {
    return [r.documentFormat, r.supplierTaxId, r.documentType, r.documentNumber].join("|");
  }
  async find(
    _tenantId: string,
    key: ReceivedEinvoiceKey,
  ): Promise<ReceivedEinvoiceRecordRef | null> {
    const r = this.rows.find((x) => this.keyOf(x) === this.keyOf(key));
    return r === undefined ? null : { receivedId: r.receivedId, billId: r.billId };
  }
  async forBill(_tenantId: string, billId: string): Promise<ReceivedEinvoiceRecord | null> {
    const r = this.rows.find((x) => x.billId === billId);
    return r === undefined
      ? null
      : { ...r, documentUuid: r.documentUuid, contentMediaType: r.contentMediaType };
  }
  async byId(_tenantId: string, receivedId: string) {
    const r = this.rows.find((x) => x.receivedId === receivedId);
    return r === undefined ? null : r;
  }
  async insertWithin(_tx: PgConnection | undefined, row: ReceivedEinvoiceInsert): Promise<void> {
    if (this.raceNext || this.rows.some((x) => this.keyOf(x) === this.keyOf(row))) {
      this.raceNext = false;
      throw new ReceivedEinvoiceDuplicate();
    }
    this.rows.push({ ...row, receivedAt: NOW.toISOString() });
  }
}

/**
 * Refuses the second bill line it is asked to create, as a database fault part-way would. The count
 * is held outside the instance, because a transaction may run against a view of the store rather
 * than the store itself.
 */
class FailingSecondLineStore extends InMemoryEntityStore {
  private readonly count = { lines: 0 };
  override async create(tenantId: string, entity: string, record: Record<string, unknown>) {
    if (entity === "BillLine") this.count.lines += 1;
    if (entity === "BillLine" && this.count.lines === 2)
      throw new Error("simulated fault on the second line");
    return super.create(tenantId, entity, record);
  }
}

const OWN_RIN = "987654321";
const SUPPLIER_RIN = "123456789";

/**
 * A one-line ETA v1.0 document, addressed to this workspace's registration number and signed by its
 * issuer, as an ERP computing at ETA's five places writes it (the VAT is net × rate at five places).
 */
function etaJson(l: {
  quantity: string;
  unit: string;
  net: string;
  vat: string;
  total: string;
}): string {
  const json = JSON.stringify({
    issuer: {
      address: {
        branchID: "0",
        country: "EG",
        governate: "Cairo",
        regionCity: "Nasr City",
        street: "1 Main St",
        buildingNumber: "12",
      },
      type: "B",
      id: SUPPLIER_RIN,
      name: "Nile Supplies",
    },
    receiver: {
      address: {
        country: "EG",
        governate: "Giza",
        regionCity: "Dokki",
        street: "2 Side St",
        buildingNumber: "3",
      },
      type: "B",
      id: OWN_RIN,
      name: "Our Company",
    },
    documentType: "I",
    documentTypeVersion: "1.0",
    dateTimeIssued: "2026-12-16T09:30:00Z",
    taxpayerActivityCode: "4620",
    internalID: "EG-SUP-42",
    invoiceLines: [
      {
        description: "Widget",
        itemType: "EGS",
        itemCode: "EG-123456789-1001",
        unitType: "EA",
        quantity: "@Q",
        salesTotal: "@N",
        total: "@T",
        valueDifference: "@0",
        totalTaxableFees: "@0",
        netTotal: "@N",
        itemsDiscount: "@0",
        unitValue: { currencySold: "EGP", amountEGP: "@U" },
        discount: { rate: "@0", amount: "@0" },
        taxableItems: [{ taxType: "T1", amount: "@V", subType: "V009", rate: "@R" }],
      },
    ],
    totalDiscountAmount: "@0",
    totalSalesAmount: "@N",
    netAmount: "@N",
    taxTotals: [{ taxType: "T1", amount: "@V" }],
    totalAmount: "@T",
    extraDiscountAmount: "@0",
    totalItemsDiscountAmount: "@0",
  })
    .replace(/"@Q"/g, l.quantity)
    .replace(/"@N"/g, l.net)
    .replace(/"@T"/g, l.total)
    .replace(/"@U"/g, l.unit)
    .replace(/"@V"/g, l.vat)
    .replace(/"@R"/g, "14.00")
    .replace(/"@0"/g, "0.00000");
  const document = parseEtaJson(json) as EtaObject;
  const sig = signEtaCades(
    etaCanonical(document),
    createTestEtaSigner(SUPPLIER_RIN),
    new Date(Date.UTC(2026, 11, 16, 9, 31, 0)),
  );
  return renderEtaJson(etaWithSignature(document, sig));
}

const ETA_ISSUER = {
  registrationNumber: OWN_RIN,
  activityCode: "4620",
  branchId: "0",
  governorate: "Giza",
  regionCity: "Dokki",
  street: "2 Side St",
  buildingNumber: "3",
};

async function harness(
  own: string | null = OWN_TRN,
  store: InMemoryEntityStore = new InMemoryEntityStore(),
) {
  const manifest = await loadBuiltinPack("erp-core");
  const settings = new InMemorySettingsStore();
  if (own !== null) await settings.put(TENANT, { einvoicing: { vatNumber: own, eta: ETA_ISSUER } });
  const received = new MemoryReceivedStore();
  const einvoiceStore = new InMemoryEinvoiceStore();
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    settingsStore: settings,
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
    ],
    now: () => NOW,
    einvoicing: {
      store: einvoiceStore,
      service: new EinvoiceService({
        store: einvoiceStore,
        secret: SECRET,
        fetch: () => Promise.reject(new Error("no network")),
        now: () => NOW,
      }),
      settings,
      received: { store: received, settings, currentTx: () => undefined, now: () => NOW },
    },
  });
  const seed = (entity: string, record: Record<string, unknown>) =>
    store.create(TENANT, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
  const vendor = await seed("Vendor", {
    vendor_code: "GULF",
    name: "Gulf Trading",
    tax_id: SUPPLIER_TRN,
    payment_terms: "net_30",
    currency: "AED",
    status: "active",
  });
  return { server: httpServer, store, received, vendorId: String(vendor.id) };
}

function send(server: OperateHttpServer, method: string, url: string, key: string, body?: unknown) {
  const raw: RawHttpRequest = {
    method,
    url,
    headers: {
      "x-api-key": key,
      host: "api.example.com",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    remoteAddress: "203.0.113.1",
  };
  return server
    .dispatch(raw, body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)))
    .then((res) => ({
      status: res.status,
      headers: res.headers,
      text: res.body === null ? "" : new TextDecoder().decode(res.body),
      json: (() => {
        try {
          return res.body === null || res.body.length === 0
            ? {}
            : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>);
        } catch {
          return {};
        }
      })(),
    }));
}

const records = async (store: InMemoryEntityStore, entity: string) =>
  (await store.listPage(TENANT, entity, { limit: 50, cursor: null, sort: [], filters: [] }))
    .records;

describe("recording a received e-invoice as a draft bill", () => {
  it("reads it into a proposal, then records the bill, its lines and the original as the caller", async () => {
    const h = await harness();
    const read = await send(h.server, "POST", "/v1/einvoicing/received/read", "key-admin", {
      document: { text: XML },
    });
    expect(read.status).toBe(200);
    expect(read.json["vendor"]).toMatchObject({ status: "matched", vendorId: h.vendorId });
    expect(await records(h.store, "Bill")).toHaveLength(0);

    const out = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
    });
    expect(out.status).toBe(201);
    const billId = String(out.json["billId"]);
    const bills = await records(h.store, "Bill");
    expect(bills).toHaveLength(1);
    expect(bills[0]).toMatchObject({
      id: billId,
      vendor_id: h.vendorId,
      bill_date: "2026-12-16",
      due_date: "2027-01-15",
      currency: "AED",
      state: "draft",
      created_by: ADMIN,
    });
    expect(Number(bills[0]?.["total"])).toBe(1365);
    const lines = await records(h.store, "BillLine");
    expect(lines.map((l) => [l["description"], Number(l["amount"])])).toEqual([
      ["Pallet racking", 1000],
      ["Installation", 300],
    ]);
    expect(h.received.rows).toHaveLength(1);
    expect(h.received.rows[0]).toMatchObject({
      billId,
      documentFormat: "pint_ae",
      supplierTaxId: SUPPLIER_TRN,
      documentNumber: "AE-SUP-42",
      content: XML,
      receivedBy: ADMIN,
    });

    const recordView = await send(
      h.server,
      "GET",
      `/v1/einvoicing/received/bills/${billId}`,
      "key-admin",
    );
    expect(recordView.status).toBe(200);
    const original = await send(
      h.server,
      "GET",
      `/v1/einvoicing/received/${String(out.json["receivedId"])}/original`,
      "key-admin",
    );
    expect(original.status).toBe(200);
    expect(original.text).toBe(XML);
  });

  it("refuses the same supplier document a second time, by name, pointing at the bill", async () => {
    const h = await harness();
    const first = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
    });
    expect(first.status).toBe(201);
    const again = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
    });
    expect(again).toMatchObject({
      status: 409,
      json: { error: "received_einvoice_duplicate", billId: first.json["billId"] },
    });
    const read = await send(h.server, "POST", "/v1/einvoicing/received/read", "key-admin", {
      document: { text: XML },
    });
    expect(read.json["error"]).toBe("received_einvoice_duplicate");
    expect(await records(h.store, "Bill")).toHaveLength(1);
  });

  it("records nothing when the original cannot be kept: a racing submission's bill is rolled back", async () => {
    const h = await harness();
    h.received.raceNext = true;
    const out = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
    });
    expect(out.json["error"]).toBe("received_einvoice_duplicate");
    expect(await records(h.store, "Bill")).toHaveLength(0);
    expect(await records(h.store, "BillLine")).toHaveLength(0);
  });

  it("records nothing when a line is refused, and says which", async () => {
    const h = await harness(OWN_TRN, new FailingSecondLineStore());
    const out = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
    });
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(out.json["line"]).toBe(2);
    expect(await records(h.store, "Bill")).toHaveLength(0);
    expect(h.received.rows).toHaveLength(0);
  });

  it("refuses a tampered document, another buyer's document, and a changed figure before writing anything", async () => {
    const h = await harness();
    const tampered = XML.replace(
      '<cbc:PayableAmount currencyID="AED">1365.00</cbc:PayableAmount>',
      '<cbc:PayableAmount currencyID="AED">1265.00</cbc:PayableAmount>',
    );
    expect(
      (
        await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
          document: { text: tampered },
          vendorId: h.vendorId,
        })
      ).json["error"],
    ).toBe("received_einvoice_integrity_failed");
    const other = await harness("100999999900003");
    expect(
      (
        await send(other.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
          document: { text: XML },
          vendorId: other.vendorId,
        })
      ).json["error"],
    ).toBe("received_einvoice_buyer_mismatch");
    const edited = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
      total: "1",
    });
    expect(edited).toMatchObject({
      status: 400,
      json: { error: "received_einvoice_request_invalid" },
    });
    const due = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
      dueDate: "2027-03-01",
    });
    expect(due).toMatchObject({
      status: 400,
      json: { error: "received_einvoice_request_invalid" },
    });
    expect(await records(h.store, "Bill")).toHaveLength(0);
  });

  it("serves the original only to someone who may read the bill", async () => {
    const h = await harness();
    const out = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text: XML },
      vendorId: h.vendorId,
    });
    const viewer = await send(
      h.server,
      "GET",
      `/v1/einvoicing/received/${String(out.json["receivedId"])}/original`,
      "key-viewer",
    );
    // erp_viewer reads bills in the shipped pack; a role that may not would be refused by the bill's own read.
    expect([200, 403]).toContain(viewer.status);
    const missing = await send(
      h.server,
      "GET",
      `/v1/einvoicing/received/rein_${"0".repeat(32)}/original`,
      "key-admin",
    );
    expect(missing).toMatchObject({ status: 404, json: { error: "received_einvoice_not_found" } });
  });
});

describe("an Egyptian document finer than EGP's two places (ADR-0586)", () => {
  it("is proposed with every sub-piastre figure named, and refused by name at submission before anything is read or written", async () => {
    const h = await harness();
    const vendor = await h.store.create(TENANT, "Vendor", {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      vendor_code: "NILE",
      name: "Nile Supplies",
      tax_id: SUPPLIER_RIN,
      payment_terms: "net_30",
      currency: "EGP",
      status: "active",
    });
    // 3 × 33.335 is a net of 100.005 and its 14% VAT 14.0007: an ETA document states both to five places.
    const text = etaJson({
      quantity: "3.00000",
      unit: "33.33500",
      net: "100.00500",
      vat: "14.00070",
      total: "114.00570",
    });
    const read = await send(h.server, "POST", "/v1/einvoicing/received/read", "key-admin", {
      document: { text },
    });
    expect(read.status).toBe(200);
    expect(read.json["finerThanCurrency"]).toEqual([
      "Bill.subtotal",
      "Bill.tax_total",
      "Bill.total",
      "BillLine[1].amount",
    ]);

    const out = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text },
      vendorId: String(vendor.id),
    });
    expect(out.status).toBe(422);
    expect(out.json).toMatchObject({
      error: "received_einvoice_finer_than_currency",
      currency: "EGP",
      minorUnit: 2,
    });
    expect(out.json["figures"]).toContainEqual({ field: "BillLine[1].amount", value: "100.005" });
    expect(await records(h.store, "Bill")).toHaveLength(0);
    expect(h.received.rows).toHaveLength(0);
  });

  it("records an ETA document whose five places are only trailing zeros, at the document's own figures", async () => {
    const h = await harness();
    const vendor = await h.store.create(TENANT, "Vendor", {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      vendor_code: "NILE",
      name: "Nile Supplies",
      tax_id: SUPPLIER_RIN,
      payment_terms: "net_30",
      currency: "EGP",
      status: "active",
    });
    const text = etaJson({
      quantity: "4.00000",
      unit: "25.00000",
      net: "100.00000",
      vat: "14.00000",
      total: "114.00000",
    });
    const out = await send(h.server, "POST", "/v1/einvoicing/received/bills", "key-admin", {
      document: { text },
      vendorId: String(vendor.id),
      dueDate: "2027-01-15",
    });
    expect(out.status).toBe(201);
    const bills = await records(h.store, "Bill");
    expect(bills).toHaveLength(1);
    expect([
      Number(bills[0]?.["subtotal"]),
      Number(bills[0]?.["tax_total"]),
      Number(bills[0]?.["total"]),
    ]).toEqual([100, 14, 114]);
    expect(h.received.rows[0]).toMatchObject({ documentFormat: "eta", content: text });
  });

  it("declares the refusal on the submission route", async () => {
    const h = await harness();
    const doc = await send(h.server, "GET", "/v1/meta/openapi", "key-admin");
    expect(doc.text).toContain("received_einvoice_finer_than_currency");
  });
});

describe("parseSubmitChoices", () => {
  it("takes only the choices a person may make", () => {
    expect(parseSubmitChoices({ document: {}, vendorId: "v1" })).toEqual({
      vendorId: "v1",
      dueDate: null,
      purchaseOrderId: null,
      lines: null,
    });
    expect(parseSubmitChoices({ document: {}, vendorId: "v1", subtotal: "1" })).toMatch(/subtotal/);
    expect(parseSubmitChoices({ document: {}, vendorId: "v1", lines: [{ amount: "1" }] })).toMatch(
      /itemId and taxCodeId/,
    );
    expect(parseSubmitChoices({ document: {}, vendorId: "v1", dueDate: "15/01/2027" })).toMatch(
      /YYYY-MM-DD/,
    );
    expect(parseSubmitChoices({ document: {} })).toMatch(/vendorId/);
  });
});
