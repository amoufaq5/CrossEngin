import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleDefinition, RoleName } from "@crossengin/auth";
import {
  buildPintAeDocument,
  createTestEtaSigner,
  etaCanonical,
  etaWithSignature,
  parseEtaJson,
  readReceivedEinvoice,
  renderEtaJson,
  serializeDocument,
  signEtaCades,
  type EtaObject,
  type PintAeInput,
  type ReceivedEinvoice,
} from "@crossengin/einvoicing";
import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import { OPENAPI_OPERATION_ID } from "./openapi.js";
import {
  buildReceivedEinvoiceReadHandler,
  decodeReceivedEinvoiceUpload,
  manifestServesReceivedEinvoices,
  matchReceivedTaxCode,
  normaliseTaxNumber,
  receivedBillFields,
  receivedFigure,
  receivedFinerFigures,
  receivedFinerThanCurrency,
  receivedFinerThanCurrencyRefusal,
  RECEIVED_EINVOICE_PROPOSAL_FORMAT,
  RECEIVED_EINVOICE_REFUSALS,
  RECEIVED_EINVOICE_READ_OPERATION_ID,
  type ReceivedEinvoiceKey,
  type ReceivedEinvoiceProposal,
  type ReceivedEinvoiceRecordRef,
} from "./received-einvoice.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore } from "./store.js";
import { buildClassifiedFieldIndex } from "./write-mask.js";
import { buildWriteSurfaces } from "./write-surface.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-0000000000aa";
const OWN_TRN = "100765432100003";
const SUPPLIER_TRN = "100123456700003";

const roles = (...r: string[]) => ({ roles: r });

const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Bills", slug: "test/received", version: "1.0.0" },
  entities: [
    {
      name: "Vendor",
      fields: [
        { name: "name", type: { kind: "text", maxLength: 200 }, required: true },
        {
          name: "tax_id",
          type: { kind: "text", maxLength: 64 },
          classification: "commercial_sensitive",
        },
      ],
    },
    {
      name: "Item",
      fields: [
        { name: "sku", type: { kind: "text", maxLength: 64 }, required: true },
        { name: "name", type: { kind: "text", maxLength: 200 }, required: true },
        { name: "barcode", type: { kind: "text", maxLength: 64 } },
      ],
    },
    {
      name: "TaxCode",
      fields: [
        { name: "code", type: { kind: "text", maxLength: 32 }, required: true },
        { name: "rate_pct", type: { kind: "decimal", precision: 7, scale: 4 }, required: true },
        { name: "kind", type: { kind: "text", maxLength: 32 }, required: true },
        { name: "vat_category", type: { kind: "text", maxLength: 2 } },
        { name: "is_active", type: { kind: "boolean" } },
      ],
    },
    {
      name: "Bill",
      fields: [
        { name: "vendor_id", type: { kind: "reference", target: "Vendor" }, required: true },
        { name: "bill_date", type: { kind: "date" }, required: true },
        { name: "due_date", type: { kind: "date" }, required: true },
        { name: "subtotal", type: { kind: "decimal", precision: 17, scale: 3 } },
        { name: "tax_total", type: { kind: "decimal", precision: 17, scale: 3 } },
        { name: "total", type: { kind: "decimal", precision: 17, scale: 3 } },
        { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
      ],
    },
    {
      name: "BillLine",
      fields: [
        { name: "bill_id", type: { kind: "reference", target: "Bill" }, required: true },
        { name: "item_id", type: { kind: "reference", target: "Item" } },
        { name: "tax_code_id", type: { kind: "reference", target: "TaxCode" } },
        { name: "description", type: { kind: "text", maxLength: 300 }, required: true },
        { name: "quantity", type: { kind: "decimal", precision: 16, scale: 3 } },
        { name: "unit_price", type: { kind: "decimal", precision: 14, scale: 4 }, required: true },
        { name: "amount", type: { kind: "decimal", precision: 17, scale: 3 } },
      ],
    },
  ],
  roles: { ap_clerk: { name: "ap_clerk" as RoleName }, viewer: { name: "viewer" as RoleName } },
  permissions: {
    Vendor: {
      list: roles("ap_clerk"),
      read: roles("ap_clerk"),
      fields: { tax_id: { read: roles("ap_clerk") } },
    },
    Item: { list: roles("ap_clerk"), read: roles("ap_clerk") },
    TaxCode: { list: roles("ap_clerk"), read: roles("ap_clerk") },
    Bill: { create: roles("ap_clerk"), read: roles("ap_clerk", "viewer") },
    BillLine: { create: roles("ap_clerk"), read: roles("ap_clerk") },
  },
};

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
    name: "Abu Dhabi Retail LLC",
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

function principal(r: readonly string[]): ResolvedPrincipal {
  return {
    principalId: PERSON,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [...r],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

const principalRoles = (p: ResolvedPrincipal | null) => ({
  primaryRole: p?.grantedScopes[0] ?? "anonymous",
  secondaryRoles: p?.grantedScopes.slice(1) ?? [],
});

async function harness(
  opts: { readonly own?: string | null; readonly received?: ReceivedEinvoiceRecordRef | null } = {},
) {
  const store = new InMemoryEntityStore();
  const settings = new InMemorySettingsStore();
  if (opts.own !== null)
    await settings.put(TENANT, { einvoicing: { vatNumber: opts.own ?? OWN_TRN } });
  const asked: ReceivedEinvoiceKey[] = [];
  const handler = buildReceivedEinvoiceReadHandler({
    store,
    permissions: MANIFEST.permissions ?? {},
    roles: new Map(Object.entries(MANIFEST.roles ?? {})) as ReadonlyMap<RoleName, RoleDefinition>,
    principalRoles,
    classifiedFields: buildClassifiedFieldIndex(MANIFEST),
    writeMaskMode: "explicit_only",
    writeSurfaces: buildWriteSurfaces(MANIFEST, []),
    manifest: MANIFEST,
    settings,
    options: {
      findReceived: async (_tenant, key) => {
        asked.push(key);
        return key.documentType === "invoice" && key.documentNumber === PINT.id
          ? (opts.received ?? null)
          : null;
      },
    },
  });
  const call = (
    p: ResolvedPrincipal | null,
    body: Record<string, unknown> | null,
  ): Promise<HandlerOutput> => {
    const request = buildIncomingRequest({
      id: "req_rein00000000001",
      receivedAt: "2026-12-17T10:00:00.000Z",
      method: "POST",
      path: "/v1/einvoicing/received/read",
      headers: {},
      host: "api.example.com",
      scheme: "https",
      bodyBytes: null,
      clientIp: "203.0.113.1",
      edgeTrust: "untrusted",
    });
    return Promise.resolve(
      handler({ request, route: {} as never, principal: p, params: {}, parsedBody: body }),
    );
  };
  return { store, call, asked };
}

function body(out: HandlerOutput): Record<string, unknown> {
  if (out.kind !== "json") throw new Error("expected json");
  return out.body as Record<string, unknown>;
}

describe("reading a received e-invoice into a proposal", () => {
  it("proposes the bill and its lines from the document, matches the vendor, item and tax code, and writes nothing", async () => {
    const h = await harness();
    await h.store.create(TENANT, "Vendor", { name: "Gulf Trading", tax_id: "100-1234-5670-0003" });
    const item = await h.store.create(TENANT, "Item", {
      sku: "RACK-4",
      name: "Racking",
      barcode: "123",
    });
    const code = await h.store.create(TENANT, "TaxCode", {
      code: "AE-S5",
      rate_pct: "5.0000",
      kind: "purchase",
      vat_category: "S",
      is_active: true,
    });
    await h.store.create(TENANT, "TaxCode", {
      code: "AE-SALES5",
      rate_pct: "5",
      kind: "sales",
      vat_category: "S",
      is_active: true,
    });
    const xml = XML.replace(
      "<cbc:Name>Pallet racking</cbc:Name>",
      "<cbc:Name>Pallet racking</cbc:Name><cac:BuyersItemIdentification><cbc:ID>RACK-4</cbc:ID></cac:BuyersItemIdentification>",
    );
    expect(xml).toContain("RACK-4");
    const out = await h.call(principal(["ap_clerk"]), { document: { text: xml } });
    expect(out.kind === "json" && out.status).toBe(200);
    const p = body(out) as unknown as ReceivedEinvoiceProposal;
    expect(p.format).toBe(RECEIVED_EINVOICE_PROPOSAL_FORMAT);
    expect(p.created).toBe(false);
    expect(p.vendor).toMatchObject({ status: "matched", by: "tax_id" });
    expect(p.bill.fields).toMatchObject({
      bill_date: "2026-12-16",
      due_date: "2027-01-15",
      currency: "AED",
      subtotal: "1300",
      tax_total: "65",
      total: "1365",
    });
    expect(p.bill.stillRequired).toEqual([]);
    expect(p.lines?.[0]?.item).toMatchObject({ status: "matched", id: item.id, by: "sku" });
    expect(p.lines?.[0]?.taxCode).toMatchObject({ status: "matched", id: code.id });
    expect(p.lines?.[0]?.fields).toMatchObject({
      description: "Pallet racking",
      quantity: "4",
      unit_price: "250",
      amount: "1000",
      item_id: item.id,
      tax_code_id: code.id,
    });
    expect(p.lines?.[1]?.item).toEqual({ status: "none" });
    expect(p.checks.find((c) => c.check === "totals")?.outcome).toBe("passed");
    expect(
      (await h.store.listPage(TENANT, "Bill", { limit: 10, cursor: null, sort: [], filters: [] }))
        .records,
    ).toEqual([]);
  });

  it("refuses a document addressed to another buyer, and says so when this workspace's own number is unset", async () => {
    const other = await harness({ own: "100999999900003" });
    expect(
      body(await other.call(principal(["ap_clerk"]), { document: { text: XML } }))["error"],
    ).toBe("received_einvoice_buyer_mismatch");
    const unset = await harness({ own: null });
    expect(
      body(await unset.call(principal(["ap_clerk"]), { document: { text: XML } }))["error"],
    ).toBe("received_einvoice_buyer_unknown");
  });

  it("refuses a duplicate by name, pointing at the bill it became", async () => {
    const h = await harness({
      received: { receivedId: "rein_" + "a".repeat(32), billId: "bill_1" },
    });
    const out = await h.call(principal(["ap_clerk"]), { document: { text: XML } });
    expect(out.kind === "json" && out.status).toBe(409);
    expect(body(out)).toMatchObject({ error: "received_einvoice_duplicate", billId: "bill_1" });
    expect(h.asked[0]).toEqual({
      documentFormat: "pint_ae",
      supplierTaxId: SUPPLIER_TRN,
      documentType: "invoice",
      documentNumber: "AE-SUP-42",
    });
  });

  it("refuses a document whose totals do not add up, and a supplier credit note", async () => {
    const h = await harness();
    const changed = XML.replace(
      '<cbc:PayableAmount currencyID="AED">1365.00</cbc:PayableAmount>',
      '<cbc:PayableAmount currencyID="AED">1265.00</cbc:PayableAmount>',
    );
    expect(
      body(await h.call(principal(["ap_clerk"]), { document: { text: changed } }))["error"],
    ).toBe("received_einvoice_integrity_failed");
    const credit = serializeDocument(
      buildPintAeDocument({
        ...PINT,
        type: "credit_note",
        billingReference: { id: "AE-SUP-40", issueDate: "2026-12-01" },
      }).document,
    );
    expect(
      body(await h.call(principal(["ap_clerk"]), { document: { text: credit } }))["error"],
    ).toBe("received_einvoice_credit_note_unsupported");
  });

  it("refuses someone who may not create a bill before reading anything, and a body that is not one document", async () => {
    const h = await harness();
    expect(body(await h.call(principal(["viewer"]), { document: { text: XML } }))["error"]).toBe(
      "forbidden",
    );
    expect(
      body(await h.call(principal(["ap_clerk"]), { document: { text: XML }, vendorId: "x" }))[
        "error"
      ],
    ).toBe("received_einvoice_request_invalid");
    expect(
      body(await h.call(principal(["ap_clerk"]), { document: { text: XML, base64: "eA==" } }))[
        "error"
      ],
    ).toBe("received_einvoice_request_invalid");
    expect(
      body(await h.call(principal(["ap_clerk"]), { document: { text: "<!DOCTYPE x><x/>" } }))[
        "error"
      ],
    ).toBe("received_einvoice_unreadable");
    expect(h.asked).toEqual([]);
  });
});

describe("the pieces", () => {
  it("decodes base64 as UTF-8 and refuses bytes that are not text", () => {
    expect(
      decodeReceivedEinvoiceUpload({ base64: Buffer.from("<a/>").toString("base64") }),
    ).toEqual({ text: "<a/>" });
    expect(
      decodeReceivedEinvoiceUpload({ base64: Buffer.from([0xff, 0xfe, 0x00]).toString("base64") }),
    ).toMatchObject({ code: "received_einvoice_unreadable" });
  });

  it("trims a figure's trailing zeros and nothing else", () => {
    expect(receivedFigure("120.00000")).toBe("120");
    expect(receivedFigure("0.50")).toBe("0.5");
    expect(receivedFigure("1000")).toBe("1000");
    expect(receivedFigure("-3.10")).toBe("-3.1");
  });

  it("normalises a tax number's punctuation, not its digits", () => {
    expect(normaliseTaxNumber(" 100-1234 5670 0003 ")).toBe("100123456700003");
  });

  it("matches a tax code only when exactly one active purchase-side code has the line's rate and category", () => {
    const line = { taxRate: "5", taxCategory: "S" } as never;
    const codes = [
      { id: "a", rate_pct: "5", kind: "vat", vat_category: "S", is_active: true },
      { id: "b", rate_pct: "5", kind: "vat", vat_category: "S", is_active: true },
    ];
    expect(matchReceivedTaxCode(line, "pint_ae", codes as never).status).toBe("ambiguous");
    expect(
      matchReceivedTaxCode(line, "pint_ae", [{ ...codes[0], is_active: false }, codes[1]] as never),
    ).toMatchObject({ status: "matched", id: "b" });
    expect(
      matchReceivedTaxCode(line, "pint_ae", [{ ...codes[0], vat_category: "Z" }] as never).status,
    ).toBe("none");
  });

  it("states the bill's fields from the document alone", () => {
    const fields = receivedBillFields({
      issueDate: "2026-12-16",
      dueDate: null,
      currency: "AED",
      totals: { taxExclusive: "10.00", tax: "0.50", taxInclusive: "10.50" },
      lines: [],
    } as never);
    expect(fields.bill).toEqual({
      bill_date: "2026-12-16",
      currency: "AED",
      subtotal: "10",
      tax_total: "0.5",
      total: "10.5",
    });
  });
});

/** Signs an ETA v1.0 document's JSON as its issuer and reads it back as a received document. */
function signedEta(json: string): ReceivedEinvoice {
  const document = parseEtaJson(json) as EtaObject;
  const sig = signEtaCades(
    etaCanonical(document),
    createTestEtaSigner("123456789"),
    new Date(Date.UTC(2026, 11, 17, 9, 31, 0)),
  );
  const r = readReceivedEinvoice(renderEtaJson(etaWithSignature(document, sig)));
  if (!r.ok) throw new Error(`${r.code}: ${r.detail}`);
  return r.document;
}

/**
 * A one-line ETA v1.0 document as an ERP computing at ETA's five places writes it: the VAT is the
 * line's net times the rate at five places, not rounded to the piastre first (this repository's own
 * issuer rounds to the piastre, so it never writes one of these).
 */
function fivePlaceEta(l: {
  quantity: string;
  unit: string;
  net: string;
  vat: string;
  total: string;
}): string {
  return (
    JSON.stringify({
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
        id: "123456789",
        name: "Seller Co",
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
        id: "987654321",
        name: "Buyer Co",
      },
      documentType: "I",
      documentTypeVersion: "1.0",
      dateTimeIssued: "2026-12-17T09:30:00Z",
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
      // ETA writes its amounts as JSON numbers at five places; JSON.stringify cannot, so they are spliced in.
      .replace(/"@Q"/g, l.quantity)
      .replace(/"@N"/g, l.net)
      .replace(/"@T"/g, l.total)
      .replace(/"@U"/g, l.unit)
      .replace(/"@V"/g, l.vat)
      .replace(/"@R"/g, "14.00")
      .replace(/"@0"/g, "0.00000")
  );
}

describe("an ETA document finer than EGP's two places (ADR-0586)", () => {
  it("names every figure a five-place ETA document states below the piastre, and refuses it at submission", () => {
    // 3 × 33.335 is a net of 100.005, and 14% of it a VAT of 14.0007: genuine sub-piastre figures.
    const doc = signedEta(
      fivePlaceEta({
        quantity: "3.00000",
        unit: "33.33500",
        net: "100.00500",
        vat: "14.00070",
        total: "114.00570",
      }),
    );
    // The document's own arithmetic holds at ETA's five places; the refusal is about the bill, not the document.
    expect(doc.checks.find((c) => c.check === "totals")?.outcome).toBe("passed");
    expect(doc.checks.find((c) => c.check === "signature")?.outcome).toBe("passed");
    const figures = receivedFinerFigures(doc);
    expect(figures).toEqual([
      { field: "Bill.subtotal", value: "100.005" },
      { field: "Bill.tax_total", value: "14.0007" },
      { field: "Bill.total", value: "114.0057" },
      { field: "BillLine[1].amount", value: "100.005" },
    ]);
    expect(receivedFinerThanCurrency(doc)).toEqual(figures.map((f) => f.field));
    const refusal = receivedFinerThanCurrencyRefusal(doc);
    expect(refusal).toMatchObject({
      status: 422,
      code: "received_einvoice_finer_than_currency",
      extra: { currency: "EGP", minorUnit: 2, figures },
    });
    expect(refusal?.detail).toContain("BillLine[1].amount 100.005");
    expect(refusal?.detail).toContain("record this bill by hand");
    expect(RECEIVED_EINVOICE_REFUSALS.finerThanCurrency.code).toBe(refusal?.code);
  });

  it("does not round: a VAT one place finer than the piastre is refused, not taken to the nearest one", () => {
    // 14% of 10.05 is 1.407: the net is whole piastres, the VAT alone is the finer figure.
    const doc = signedEta(
      fivePlaceEta({
        quantity: "1.00000",
        unit: "10.05000",
        net: "10.05000",
        vat: "1.40700",
        total: "11.45700",
      }),
    );
    expect(receivedFinerFigures(doc)).toEqual([
      { field: "Bill.tax_total", value: "1.407" },
      { field: "Bill.total", value: "11.457" },
    ]);
    expect(receivedFinerThanCurrencyRefusal(doc)?.code).toBe(
      "received_einvoice_finer_than_currency",
    );
  });

  it("records an ETA document whose five places are trailing zeros: 114.00000 is 114", () => {
    const doc = signedEta(
      fivePlaceEta({
        quantity: "4.00000",
        unit: "25.00000",
        net: "100.00000",
        vat: "14.00000",
        total: "114.00000",
      }),
    );
    expect(doc.lines[0]?.netAmount).toBe("100.00000");
    expect(receivedFinerFigures(doc)).toEqual([]);
    expect(receivedFinerThanCurrencyRefusal(doc)).toBeNull();
    expect(receivedBillFields(doc).bill).toMatchObject({
      subtotal: "100",
      tax_total: "14",
      total: "114",
    });
  });
});

describe("mounting", () => {
  it("is mounted only with the option and a manifest declaring Bill, BillLine and Vendor, and its refusals are declared", async () => {
    expect(manifestServesReceivedEinvoices(MANIFEST)).toBe(true);
    const opts = {
      store: new InMemoryEntityStore(),
      principalRoles,
      settingsStore: new InMemorySettingsStore(),
    };
    const without = compileOperateServer(MANIFEST, opts);
    expect(
      without.routes.list().some((r) => r.operationId === RECEIVED_EINVOICE_READ_OPERATION_ID),
    ).toBe(false);
    const withIt = compileOperateServer(MANIFEST, {
      ...opts,
      receivedEinvoices: { findReceived: async () => null },
    });
    expect(
      withIt.routes.list().some((r) => r.operationId === RECEIVED_EINVOICE_READ_OPERATION_ID),
    ).toBe(true);
    const doc = await withIt.handlers.resolve(OPENAPI_OPERATION_ID)!({
      request: buildIncomingRequest({
        id: "req_rein00000000002",
        receivedAt: "2026-12-17T10:00:00.000Z",
        method: "GET",
        path: "/v1/meta/openapi",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      }),
      route: withIt.routes.list().find((r) => r.operationId === OPENAPI_OPERATION_ID)!,
      principal: principal(["ap_clerk"]),
      params: {},
      parsedBody: null,
    });
    if (doc.kind !== "json" || doc.status !== 200) throw new Error(JSON.stringify(doc));
    expect(JSON.stringify(doc.body)).toContain("received_einvoice_duplicate");
  });
});
