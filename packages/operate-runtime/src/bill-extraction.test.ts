import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleDefinition, RoleName } from "@crossengin/auth";
import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import {
  BILL_EXTRACTION_FORMAT,
  BILL_EXTRACTION_OPERATION_ID,
  BILL_EXTRACTION_REFUSALS,
  BillDocumentSchema,
  buildBillExtractionHandler,
  checkBillFigures,
  manifestServesBillExtraction,
  normaliseTaxId,
  normaliseVendorName,
  type BillDocumentRead,
  type BillDocumentReadInput,
  type BillExtractionAnswer,
} from "./bill-extraction.js";
import { compileOperateServer } from "./compile.js";
import { OPENAPI_OPERATION_ID, routeRefusalComponent } from "./openapi.js";
import { InMemoryEntityStore } from "./store.js";
import { buildClassifiedFieldIndex } from "./write-mask.js";
import { buildWriteSurfaces } from "./write-surface.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-0000000000aa";

const roles = (...r: string[]) => ({ roles: r });

const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Bills", slug: "test/bills", version: "1.0.0" },
  entities: [
    {
      name: "Vendor",
      fields: [
        { name: "name", type: { kind: "text", maxLength: 200 }, required: true },
        { name: "legal_name", type: { kind: "text", maxLength: 200 } },
        {
          name: "tax_id",
          type: { kind: "text", maxLength: 64 },
          classification: "commercial_sensitive",
        },
      ],
    },
    {
      name: "Bill",
      traits: ["auditable"],
      fields: [
        {
          name: "bill_number",
          type: { kind: "text", maxLength: 50 },
          required: true,
          default: { kind: "sequence", sequence: "erp.bill", format: "BILL-{SEQ:5}" },
        },
        { name: "vendor_id", type: { kind: "reference", target: "Vendor" }, required: true },
        { name: "bill_date", type: { kind: "date" }, required: true },
        { name: "due_date", type: { kind: "date" }, required: true },
        { name: "subtotal", type: { kind: "decimal", precision: 16, scale: 2 } },
        { name: "tax_total", type: { kind: "decimal", precision: 16, scale: 2 } },
        { name: "total", type: { kind: "decimal", precision: 16, scale: 2 } },
        {
          name: "currency",
          type: { kind: "text", maxLength: 3 },
          required: true,
          default: { kind: "literal", value: "USD" },
        },
      ],
    },
    {
      name: "BillLine",
      fields: [
        { name: "bill_id", type: { kind: "reference", target: "Bill" }, required: true },
        { name: "description", type: { kind: "text", maxLength: 300 }, required: true },
        { name: "quantity", type: { kind: "decimal", precision: 16, scale: 3 } },
        { name: "unit_price", type: { kind: "decimal", precision: 14, scale: 4 }, required: true },
        { name: "amount", type: { kind: "decimal", precision: 16, scale: 2 } },
      ],
    },
  ],
  roles: {
    ap_clerk: { name: "ap_clerk" as RoleName },
    viewer: { name: "viewer" as RoleName },
    junior: { name: "junior" as RoleName },
  },
  permissions: {
    Vendor: {
      list: roles("ap_clerk", "junior"),
      read: roles("ap_clerk", "junior"),
      fields: { tax_id: { read: roles("ap_clerk") } },
    },
    Bill: {
      create: roles("ap_clerk", "junior"),
      read: roles("ap_clerk", "junior", "viewer"),
      // A junior may raise a bill and may not set its total by hand.
      fields: { total: { read: roles("ap_clerk", "junior", "viewer"), update: roles("ap_clerk") } },
    },
    BillLine: { create: roles("ap_clerk"), read: roles("ap_clerk") },
  },
};

function principal(
  r: readonly string[],
  kind: ResolvedPrincipal["principalKind"] = "user",
): ResolvedPrincipal {
  return {
    principalId: PERSON,
    tenantId: TENANT,
    principalKind: kind,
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

const PNG = { mediaType: "image/png", dataBase64: "iVBORw0KGgo=" };

const GOOD_DOC = {
  vendorName: "ACME Supplies, Ltd.",
  vendorTaxId: "GB 123-456",
  documentNumber: "INV-7781",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  currency: "gbp",
  subtotal: 120,
  taxTotal: "24.00",
  total: "144.00",
  lines: [
    { description: "Widgets", quantity: 10, unitPrice: "10.00", amount: "100.00" },
    { description: "Delivery", quantity: 1, unitPrice: 20, amount: 20 },
  ],
};

function harness(answer: BillDocumentRead | ((input: BillDocumentReadInput) => BillDocumentRead)) {
  const store = new InMemoryEntityStore();
  const calls: BillDocumentReadInput[] = [];
  const handler = buildBillExtractionHandler({
    store,
    permissions: MANIFEST.permissions ?? {},
    roles: new Map(Object.entries(MANIFEST.roles ?? {})) as ReadonlyMap<RoleName, RoleDefinition>,
    principalRoles,
    classifiedFields: buildClassifiedFieldIndex(MANIFEST),
    writeMaskMode: "explicit_only",
    writeSurfaces: buildWriteSurfaces(MANIFEST, []),
    manifest: MANIFEST,
    options: {
      readDocument: async (input) => {
        calls.push(input);
        return typeof answer === "function" ? answer(input) : answer;
      },
    },
  });
  const call = (
    p: ResolvedPrincipal | null,
    body: Record<string, unknown> | null,
  ): Promise<HandlerOutput> => {
    const request = buildIncomingRequest({
      id: "req_bill0000000001",
      receivedAt: "2026-12-12T10:00:00.000Z",
      method: "POST",
      path: "/v1/ai/document-extraction/bill",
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
  return { store, calls, call };
}

const read = (document: unknown): BillDocumentRead => ({
  ok: true,
  document,
  provider: "local/test",
});

function answerOf(out: HandlerOutput): BillExtractionAnswer {
  if (out.kind !== "json" || out.status !== 200)
    throw new Error(`expected 200, got ${JSON.stringify(out)}`);
  return out.body as BillExtractionAnswer;
}

function errorOf(out: HandlerOutput): { status: number; error: string } {
  if (out.kind !== "json") throw new Error("expected json");
  return { status: out.status, error: String((out.body as Record<string, unknown>)["error"]) };
}

describe("bill extraction preconditions", () => {
  it("refuses a credential naming no person before anything is read", async () => {
    const h = harness(read(GOOD_DOC));
    expect(
      errorOf(await h.call(principal(["ap_clerk"], "service_account"), { document: PNG })),
    ).toEqual({
      status: 403,
      error: "principal_names_no_person",
    });
    expect(h.calls).toHaveLength(0);
  });

  it("refuses a person with no create grant on Bill before the model is called", async () => {
    const h = harness(read(GOOD_DOC));
    expect(errorOf(await h.call(principal(["viewer"]), { document: PNG }))).toMatchObject({
      status: 403,
      error: "forbidden",
    });
    expect(h.calls).toHaveLength(0);
  });

  it("refuses a body that is not {document}", async () => {
    const h = harness(read(GOOD_DOC));
    expect(errorOf(await h.call(principal(["ap_clerk"]), null)).status).toBe(400);
    expect(errorOf(await h.call(principal(["ap_clerk"]), { document: PNG, extra: 1 })).status).toBe(
      400,
    );
    expect(h.calls).toHaveLength(0);
  });

  it("passes the reader's own refusal through unchanged and hands it the person", async () => {
    const h = harness({
      ok: false,
      output: { kind: "json", status: 503, body: { error: "ai_unavailable", detail: "x" } },
    });
    expect(errorOf(await h.call(principal(["ap_clerk"]), { document: PNG }))).toEqual({
      status: 503,
      error: "ai_unavailable",
    });
    expect(h.calls[0]).toMatchObject({ tenantId: TENANT, principalUserId: PERSON, document: PNG });
  });

  it("answers 502 when the model's answer is not the bill shape, naming paths and no values", async () => {
    const h = harness(read({ lines: "not a list", total: { secret: "tax id 9" } }));
    const out = await h.call(principal(["ap_clerk"]), { document: PNG });
    expect(errorOf(out)).toEqual({ status: 502, error: "extraction_unreadable" });
    expect(JSON.stringify(out)).not.toContain("tax id 9");
  });
});

describe("the proposal", () => {
  it("maps what the document prints onto the person's writable Bill and BillLine fields, creating nothing", async () => {
    const h = harness(read(GOOD_DOC));
    const a = answerOf(await h.call(principal(["ap_clerk"]), { document: PNG }));
    expect(a.format).toBe(BILL_EXTRACTION_FORMAT);
    expect(a.created).toBe(false);
    expect(a.provider).toBe("local/test");
    expect(a.bill.fields).toEqual({
      bill_date: "2026-12-01",
      due_date: "2026-12-31",
      currency: "GBP",
      subtotal: "120",
      tax_total: "24.00",
      total: "144.00",
    });
    // No vendor exists yet, so the person must pick or add one; the sequence number is the server's.
    expect(a.bill.stillRequired).toEqual(["vendor_id"]);
    expect(a.vendor).toMatchObject({
      status: "new",
      name: "ACME Supplies, Ltd.",
      taxId: "GB 123-456",
    });
    expect(a.lines).toEqual([
      {
        fields: { description: "Widgets", quantity: "10", unit_price: "10.00", amount: "100.00" },
        stillRequired: [],
      },
      {
        fields: { description: "Delivery", quantity: "1", unit_price: "20", amount: "20" },
        stillRequired: [],
      },
    ]);
    expect(a.documentReference).toBe("INV-7781");
    expect(a.checks.every((c) => c.agrees)).toBe(true);
    expect(a.issues).toEqual([]);
    expect(
      (await h.store.listPage(TENANT, "Bill", { limit: 10, cursor: null, sort: [], filters: [] }))
        .records,
    ).toEqual([]);
  });

  it("withholds a field the person may not write, and every line when they may not create one", async () => {
    const h = harness(read(GOOD_DOC));
    const a = answerOf(await h.call(principal(["junior"]), { document: PNG }));
    expect(a.bill.fields["total"]).toBeUndefined();
    expect(a.withheld).toContainEqual({ entity: "Bill", field: "total", reason: "not_writable" });
    expect(a.lines).toBeNull();
    expect(a.linesWithheld).toMatch(/BillLine/);
  });

  it("reports a value the field cannot hold rather than proposing it", async () => {
    const h = harness(
      read({
        ...GOOD_DOC,
        billDate: "01/12/2026",
        lines: [{ description: "x", unitPrice: "ten" }],
      }),
    );
    const a = answerOf(await h.call(principal(["ap_clerk"]), { document: PNG }));
    expect(a.bill.fields["bill_date"]).toBeUndefined();
    expect(a.issues).toContainEqual({
      entity: "Bill",
      field: "bill_date",
      read: "01/12/2026",
      reason: "not_a_valid_value",
    });
    expect(a.issues).toContainEqual({
      entity: "BillLine",
      field: "unit_price",
      line: 0,
      read: "ten",
      reason: "not_a_valid_value",
    });
    expect(a.bill.stillRequired).toContain("bill_date");
    expect(a.lines?.[0]?.stillRequired).toEqual(["unit_price"]);
  });

  it("flags a total that disagrees with the document's own figures and does not fix it", async () => {
    const h = harness(read({ ...GOOD_DOC, total: "150.00" }));
    const a = answerOf(await h.call(principal(["ap_clerk"]), { document: PNG }));
    expect(a.bill.fields["total"]).toBe("150.00");
    expect(a.checks).toContainEqual({
      check: "subtotal_plus_tax_is_total",
      agrees: false,
      computed: "144.00",
      stated: "150.00",
    });
  });
});

describe("vendor matching, as the person", () => {
  async function seeded(doc: unknown) {
    const h = harness(read(doc));
    await h.store.create(TENANT, "Vendor", {
      id: "v1",
      name: "Acme Supplies Ltd",
      tax_id: "GB123456",
    });
    await h.store.create(TENANT, "Vendor", {
      id: "v2",
      name: "Other Co",
      legal_name: "ACME SUPPLIES LTD.",
    });
    await h.store.create(TENANT, "Vendor", { id: "v3", name: "Third", tax_id: "XX999" });
    return h;
  }

  it("matches by tax id first, normalised, and proposes the vendor", async () => {
    const h = await seeded(GOOD_DOC);
    const a = answerOf(await h.call(principal(["ap_clerk"]), { document: PNG }));
    expect(a.vendor).toMatchObject({
      status: "matched",
      by: "tax_id",
      vendorId: "v1",
      searched: 3,
      complete: true,
    });
    expect(a.bill.fields["vendor_id"]).toBe("v1");
    expect(a.bill.stillRequired).toEqual([]);
  });

  it("does not compare a tax id the person may not read, and falls to an ambiguous name", async () => {
    const h = await seeded(GOOD_DOC);
    const a = answerOf(await h.call(principal(["junior"]), { document: PNG }));
    // `junior` cannot read tax_id, so v1 is not found by it; two vendors carry the name.
    expect(a.vendor).toMatchObject({ status: "ambiguous", by: "name", vendorIds: ["v1", "v2"] });
    expect(a.bill.fields["vendor_id"]).toBeUndefined();
  });

  it("matches a single vendor by normalised name when no tax id is printed", async () => {
    const h = await seeded({ ...GOOD_DOC, vendorTaxId: null, vendorName: "third" });
    const a = answerOf(await h.call(principal(["ap_clerk"]), { document: PNG }));
    expect(a.vendor).toMatchObject({
      status: "matched",
      by: "name",
      vendorId: "v3",
      name: "Third",
    });
  });

  it("does not search for a vendor the document does not name", async () => {
    const h = await seeded({ ...GOOD_DOC, vendorName: null, vendorTaxId: null });
    expect(answerOf(await h.call(principal(["ap_clerk"]), { document: PNG })).vendor.status).toBe(
      "not_searched",
    );
  });
});

describe("helpers", () => {
  it("normalises names and tax ids", () => {
    expect(normaliseVendorName("ACME Supplies, Ltd.")).toBe(
      normaliseVendorName("acme supplies ltd"),
    );
    expect(normaliseTaxId("gb 123-456")).toBe("GB123456");
  });

  it("checks a line within one unit at the printed scale", () => {
    const checks = checkBillFigures(
      BillDocumentSchema.parse({
        lines: [
          { quantity: "3", unitPrice: "0.3333", amount: "1.00" },
          { quantity: 2, unitPrice: 5, amount: 11 },
        ],
      }),
    );
    expect(checks.map((c) => c.agrees)).toEqual([true, false]);
  });

  it("is mounted only on a manifest with a Bill and a BillLine", () => {
    expect(manifestServesBillExtraction(MANIFEST)).toBe(true);
    expect(
      manifestServesBillExtraction({
        ...MANIFEST,
        entities: (MANIFEST.entities ?? []).filter((e) => e.name !== "BillLine"),
      }),
    ).toBe(false);
  });

  it("declares its 400, 403, 422 and 503 refusals, and no 413/415/502 a declaration cannot carry (ADR-0559)", () => {
    expect(BILL_EXTRACTION_OPERATION_ID).toBe("ai.documentExtraction.bill");
    expect(new Set(BILL_EXTRACTION_REFUSALS.map((r) => r.status))).toEqual(
      new Set(["400", "403", "422", "503"]),
    );
    expect(BILL_EXTRACTION_REFUSALS.map((r) => r.code)).toEqual(
      expect.arrayContaining([
        "bill_extraction_request_invalid",
        "document_invalid",
        "request_cost_ceiling",
      ]),
    );
  });
});

describe("compiled", () => {
  const compile = (withExtraction: boolean, manifest: Manifest = MANIFEST) =>
    compileOperateServer(manifest, {
      store: new InMemoryEntityStore(),
      principalRoles,
      ...(withExtraction ? { billExtraction: { readDocument: async () => read(GOOD_DOC) } } : {}),
    });

  it("registers the route only when configured and the manifest has a Bill and a BillLine", () => {
    const has = (c: ReturnType<typeof compile>) =>
      c.routes.list().some((r) => r.operationId === BILL_EXTRACTION_OPERATION_ID);
    expect(has(compile(true))).toBe(true);
    expect(compile(true).handlers.resolve(BILL_EXTRACTION_OPERATION_ID)).not.toBeNull();
    expect(has(compile(false))).toBe(false);
    const noLines = {
      ...MANIFEST,
      entities: (MANIFEST.entities ?? []).filter((e) => e.name !== "BillLine"),
    };
    expect(has(compile(true, noLines))).toBe(false);
  });

  it("declares its refusals in the API description exactly when mounted", async () => {
    const documentOf = async (c: ReturnType<typeof compile>) => {
      const route = c.routes.list().find((r) => r.operationId === OPENAPI_OPERATION_ID)!;
      const out = await c.handlers.resolve(OPENAPI_OPERATION_ID)!({
        request: buildIncomingRequest({
          id: "req_bill0000000002",
          receivedAt: "2026-12-12T10:00:00.000Z",
          method: "GET",
          path: "/v1/meta/openapi",
          headers: {},
          host: "api.example.com",
          scheme: "https",
          bodyBytes: null,
          clientIp: "203.0.113.1",
          edgeTrust: "untrusted",
        }),
        route,
        principal: principal(["ap_clerk"]),
        params: {},
        parsedBody: null,
      });
      if (out.kind !== "json" || out.status !== 200) throw new Error(JSON.stringify(out));
      return JSON.stringify(out.body);
    };
    const mounted = await documentOf(compile(true));
    for (const r of BILL_EXTRACTION_REFUSALS)
      expect(mounted).toContain(routeRefusalComponent(r.code));
    expect(await documentOf(compile(false))).not.toContain(
      routeRefusalComponent("document_extraction_vendor_not_acknowledged"),
    );
  });
});
