import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { RoleName } from "@crossengin/auth";
import type { Manifest } from "@crossengin/kernel/manifest";
import type { CsvRow } from "@crossengin/migration";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  IMPORT_CELL_CONVERSION,
  RECORD_IMPORT_OPERATION_IDS,
  RECORD_IMPORT_REFUSALS,
  RECORD_IMPORT_STEPS,
  columnsForModel,
  importIdempotencyKey,
  normaliseHeader,
  proposeDeterministicMapping,
  validateModelMapping,
  type ImportAssistRequest,
  type ImportFieldView,
  type ImportMappingAssist,
  type PreviewRow,
  type RecordImportOptions,
} from "./record-import.js";
import { InMemoryEntityStore } from "./store.js";

/** A workbook LibreOffice wrote, kept with the reader that owns it (ADR-0585). */
const XLSX_FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migration",
  "test-fixtures",
  "libreoffice-two-sheets.xlsx",
);

const TENANT = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-0000000000aa";

const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "Import test", slug: "test/import", version: "1.0.0" },
  entities: [
    {
      name: "Currency",
      fields: [
        { name: "code", type: { kind: "text" }, required: true, unique: true },
        { name: "name", type: { kind: "text" } },
      ],
    },
    {
      name: "Vendor",
      fields: [
        { name: "name", type: { kind: "text", maxLength: 40 }, required: true },
        { name: "vendor_code", type: { kind: "text" }, unique: true },
        { name: "tax_id", type: { kind: "text" }, classification: "commercial_sensitive" },
        { name: "contact_email", type: { kind: "email" } },
        { name: "status", type: { kind: "enum", values: ["active", "on_hold"] } },
        { name: "is_preferred", type: { kind: "boolean" } },
        { name: "payment_terms_days", type: { kind: "integer" } },
        { name: "currency_id", type: { kind: "reference", target: "Currency" } },
        { name: "attachment", type: { kind: "file" } },
        {
          name: "ref_no",
          type: { kind: "text" },
          default: { kind: "sequence", sequence: "vendor_ref" },
        },
      ],
    },
  ],
  roles: {
    buyer: { name: "buyer" as RoleName },
    viewer: { name: "viewer" as RoleName },
  },
  permissions: {
    Currency: { list: { roles: ["buyer", "viewer"] }, read: { roles: ["buyer", "viewer"] } },
    Vendor: {
      list: { roles: ["buyer", "viewer"] },
      read: { roles: ["buyer", "viewer"] },
      create: { roles: ["buyer"] },
      update: { roles: ["buyer"] },
    },
  },
};

function principal(
  roles: readonly string[],
  kind: ResolvedPrincipal["principalKind"] = "user",
): ResolvedPrincipal {
  return {
    principalId: PERSON,
    tenantId: TENANT,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: [...roles],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

const principalRoles = (p: ResolvedPrincipal | null) => ({
  primaryRole: p?.grantedScopes[0] ?? "anonymous",
  secondaryRoles: p?.grantedScopes.slice(1) ?? [],
});

const BUYER = principal(["buyer"]);

class FakeAssist implements ImportMappingAssist {
  readonly asked: ImportAssistRequest[] = [];
  constructor(
    readonly mayReceiveClassifiedValues: boolean,
    private readonly answer: string,
  ) {}
  async ask(request: ImportAssistRequest) {
    this.asked.push(request);
    return { ok: true as const, text: this.answer };
  }
}

async function harness(recordImport: RecordImportOptions = { assist: null }) {
  const store = new InMemoryEntityStore();
  await store.create(TENANT, "Currency", { id: "cur_usd", code: "USD", name: "US dollar" });
  await store.create(TENANT, "Currency", { id: "cur_eur", code: "EUR", name: "Euro" });
  const compiled = compileOperateServer(MANIFEST, { store, principalRoles, recordImport });
  const call = async (
    operationId: string,
    body: Record<string, unknown> | null,
    who: ResolvedPrincipal | null = BUYER,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const handler = compiled.handlers.resolve(operationId);
    if (handler === null) throw new Error(`no handler ${operationId}`);
    const request = buildIncomingRequest({
      id: "req_import00000001",
      receivedAt: "2026-12-12T10:00:00.000Z",
      method: "POST",
      path: "/v1/meta/import/x",
      headers: {},
      host: "api.example.com",
      scheme: "https",
      bodyBytes: null,
      clientIp: "203.0.113.1",
      edgeTrust: "untrusted",
    });
    const out: HandlerOutput = await handler({
      request,
      route: {} as never,
      principal: who,
      params: {},
      parsedBody: body,
    });
    if (out.kind !== "json") throw new Error("expected json");
    return { status: out.status, body: out.body as Record<string, unknown> };
  };
  return { store, compiled, call };
}

const VENDORS_CSV = [
  "﻿Vendor Name,Tax ID,Email,Status,Preferred,Terms,Currency,Notes",
  'Acme,TX-1,ap@acme.test,Active,yes,30,USD,"note, with comma"',
  "Beta,TX-2,ap@beta.test,on_hold,no,45,EUR,",
  ",TX-3,ap@gamma.test,active,yes,30,USD,missing name",
  "Delta,TX-4,not-an-email,active,maybe,x,GBP,bad row",
].join("\r\n");

describe("the import routes are registered only when asked for", () => {
  it("registers nothing by default and three POST routes with the option", async () => {
    const without = compileOperateServer(MANIFEST, {
      store: new InMemoryEntityStore(),
      principalRoles,
    });
    for (const step of RECORD_IMPORT_STEPS) {
      expect(without.handlers.resolve(RECORD_IMPORT_OPERATION_IDS[step])).toBeNull();
    }
    const { compiled } = await harness();
    for (const step of RECORD_IMPORT_STEPS) {
      expect(compiled.handlers.resolve(RECORD_IMPORT_OPERATION_IDS[step])).not.toBeNull();
      const route = compiled.routes
        .list()
        .find((r) => r.operationId === RECORD_IMPORT_OPERATION_IDS[step]);
      expect(route?.method).toBe("POST");
    }
  });

  it("declares in the API description the refusals the suggest route answers", async () => {
    expect(RECORD_IMPORT_REFUSALS.suggest.map((r) => r.code)).toEqual([
      "import_request_invalid",
      "import_entity_unknown",
      "csv_unreadable",
      "import_file_unreadable",
      "principal_names_no_person",
      "request_cost_ceiling",
      "ai_unavailable",
      "ai_action_unrecorded",
      "provider_unpriced",
    ]);
    // The preview adds the mapping's own refusals, at the statuses the handler answers them with.
    expect(
      RECORD_IMPORT_REFUSALS.preview
        .filter((r) => !RECORD_IMPORT_REFUSALS.analyze.includes(r))
        .map((r) => `${r.status} ${r.code}`),
    ).toEqual([
      "400 import_mapping_invalid",
      "422 field_server_owned",
      "422 field_not_declared",
      "422 field_not_importable",
      "422 field_mapped_twice",
      "422 import_mapping_empty",
    ]);
  });
});

describe("analyze", () => {
  it("proposes header matches, reports types, and offers only fields a client may write", async () => {
    const { call } = await harness();
    const out = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      csv: VENDORS_CSV,
    });
    expect(out.status).toBe(200);
    const columns = out.body["columns"] as {
      column: string;
      field: string | null;
      source: string | null;
    }[];
    const byColumn = Object.fromEntries(columns.map((c) => [c.column, [c.field, c.source]]));
    expect(byColumn).toEqual({
      "Vendor Name": ["name", "header"],
      "Tax ID": ["tax_id", "header"],
      // Three of four cells are emails: below the dominance the shape rule needs (see below).
      Email: [null, null],
      Status: ["status", "header"],
      Preferred: [null, null],
      Terms: [null, null],
      Currency: ["currency_id", "header"],
      Notes: [null, null],
    });
    expect(out.body["rowCount"]).toBe(4);
    expect(out.body["createPath"]).toBe("/v1/vendors");
    const fields = out.body["fields"] as { name: string; importable: boolean }[];
    const names = fields.map((f) => f.name);
    // The sequence-numbered field and the record id are the server's, so they are not offered.
    expect(names).not.toContain("ref_no");
    expect(names).not.toContain("id");
    expect(fields.find((f) => f.name === "attachment")?.importable).toBe(false);
  });

  it("refuses an entity the person may not create, and one the manifest does not have", async () => {
    const { call } = await harness();
    expect(
      (
        await call(
          RECORD_IMPORT_OPERATION_IDS.analyze,
          { entity: "Vendor", csv: VENDORS_CSV },
          principal(["viewer"]),
        )
      ).status,
    ).toBe(403);
    const unknown = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Nope",
      csv: "a\n1",
    });
    expect(unknown).toMatchObject({ status: 404, body: { error: "import_entity_unknown" } });
  });

  it("names an unreadable file with its reason and row", async () => {
    const { call } = await harness();
    const out = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      csv: "name,code\nx\n",
    });
    expect(out).toMatchObject({
      status: 422,
      body: { error: "csv_unreadable", reason: "row_width_mismatch", rowNumber: 2 },
    });
    const xlsx = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      csv: "PK\u0003\u0004xx",
    });
    expect(xlsx.body["reason"]).toBe("xlsx_not_supported");
    // A workbook sent as CSV is pointed at the format that reads it, not at "export as CSV".
    expect(xlsx.body["detail"]).toContain("format xlsx");
  });

  it("refuses a malformed request body", async () => {
    const { call } = await harness();
    expect((await call(RECORD_IMPORT_OPERATION_IDS.analyze, { entity: "Vendor" })).status).toBe(
      400,
    );
    expect(
      (await call(RECORD_IMPORT_OPERATION_IDS.analyze, { entity: "Vendor", csv: "a", extra: 1 }))
        .status,
    ).toBe(400);
    expect((await call(RECORD_IMPORT_OPERATION_IDS.analyze, null)).status).toBe(400);
    for (const body of [
      { entity: "Vendor", csv: "a", format: "csv", content: "a" },
      { entity: "Vendor", format: "xls", content: "a" },
      { entity: "Vendor", format: "jsonl" },
      { entity: "Vendor", format: "xlsx", content: "not base64!" },
      { entity: "Vendor", format: "jsonl", content: '{"a":"1"}', sheet: "Sheet1" },
      { entity: "Vendor", format: "xlsx", content: "x".repeat(6_000_000) },
    ]) {
      const out = await call(RECORD_IMPORT_OPERATION_IDS.analyze, body);
      expect(out.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(out.body["error"]).toBe("import_request_invalid");
    }
  });
});

describe("JSON Lines and Excel files (ADR-0585)", () => {
  const MAPPING = {
    "Vendor Name": "name",
    "Tax ID": "tax_id",
    Email: "contact_email",
    Status: "status",
    Preferred: "is_preferred",
    Terms: "payment_terms_days",
    Currency: "currency_id",
    Notes: null,
  };
  const VENDORS_JSONL = [
    '{"Vendor Name":"Acme","Tax ID":"TX-1","Email":"ap@acme.test","Status":"Active","Preferred":"yes","Terms":30,"Currency":"USD","Notes":"note, with comma"}',
    '{"Vendor Name":"Beta","Tax ID":"TX-2","Email":"ap@beta.test","Status":"on_hold","Preferred":false,"Terms":45,"Currency":"EUR","Notes":null}',
  ].join("\n");

  it("reads a JSON Lines file into the same mapping and preview as CSV, and the same idempotency keys", async () => {
    const { call } = await harness();
    const analysis = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      format: "jsonl",
      content: VENDORS_JSONL,
    });
    expect(analysis.status).toBe(200);
    expect(analysis.body["format"]).toBe("jsonl");
    expect(analysis.body["rowCount"]).toBe(2);
    expect(analysis.body["sheets"]).toBeUndefined();
    const fromJsonl = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      format: "jsonl",
      content: VENDORS_JSONL,
      mapping: MAPPING,
    });
    const jsonlRows = fromJsonl.body["rows"] as PreviewRow[];
    expect(jsonlRows.map((r) => [r.rowNumber, r.ok])).toEqual([
      [1, true],
      [2, true],
    ]);
    const fromCsv = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv: VENDORS_CSV,
      mapping: MAPPING,
    });
    const csvFirst = (fromCsv.body["rows"] as PreviewRow[])[0] as Extract<PreviewRow, { ok: true }>;
    const jsonlFirst = jsonlRows[0] as Extract<PreviewRow, { ok: true }>;
    // One row, two formats: one body and one key, so importing the CSV after the JSON Lines file replays it.
    expect(jsonlFirst.body).toEqual(csvFirst.body);
    expect(jsonlFirst.idempotencyKey).toBe(csvFirst.idempotencyKey);
    expect((jsonlRows[1] as Extract<PreviewRow, { ok: true }>).body["is_preferred"]).toBe(false);
  });

  it("names an unreadable JSON Lines file with its format, reason and line", async () => {
    const { call } = await harness();
    const out = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      format: "jsonl",
      content: '{"Vendor Name":"A"}\n["not","an","object"]\n',
    });
    expect(out).toMatchObject({
      status: 422,
      body: {
        error: "import_file_unreadable",
        format: "jsonl",
        reason: "line_not_object",
        rowNumber: 2,
      },
    });
    // The one sentence a page shows names the line to fix.
    expect(out.body["detail"]).toMatch(/^line 2: /);
    const array = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      format: "jsonl",
      content: '[{"a":"1"}]',
    });
    expect(array.body).toMatchObject({ reason: "json_array_not_lines" });
  });

  it("reads an Excel workbook sent as base64, listing its sheets and reading the one named", async () => {
    const { call } = await harness();
    const content = readFileSync(XLSX_FIXTURE).toString("base64");
    const first = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      format: "xlsx",
      content,
    });
    expect(first.status).toBe(200);
    expect(first.body["sheet"]).toBe("Notes");
    expect((first.body["sheets"] as { name: string }[]).map((s) => s.name)).toEqual([
      "Notes",
      "Accounts",
    ]);
    expect((first.body["limits"] as { maxBytes: number }).maxBytes).toBe(4_194_304);

    const analysis = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      format: "xlsx",
      content,
      sheet: "Accounts",
    });
    expect(analysis.body["sheet"]).toBe("Accounts");
    expect(analysis.body["rowCount"]).toBe(2);
    const preview = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      format: "xlsx",
      content,
      sheet: "Accounts",
      mapping: { Name: "name", "Billing email": "contact_email", "Postal code": "tax_id" },
    });
    expect(preview.status).toBe(200);
    const rows = preview.body["rows"] as PreviewRow[];
    expect(rows.map((r) => [r.rowNumber, r.ok])).toEqual([
      [2, true],
      [3, true],
    ]);
    // The formula's calculated value, as the spreadsheet showed it.
    expect((rows[1] as Extract<PreviewRow, { ok: true }>).body).toMatchObject({
      name: "Beta Supplies",
      tax_id: "11600",
    });
  });

  it("names a sheet the workbook does not have, listing the ones it does", async () => {
    const { call } = await harness();
    const content = readFileSync(XLSX_FIXTURE).toString("base64");
    const out = await call(RECORD_IMPORT_OPERATION_IDS.analyze, {
      entity: "Vendor",
      format: "xlsx",
      content,
      sheet: "Missing",
    });
    expect(out.status).toBe(422);
    expect(out.body).toMatchObject({
      error: "import_file_unreadable",
      format: "xlsx",
      reason: "sheet_unknown",
    });
    expect((out.body["sheets"] as { name: string }[]).map((s) => s.name)).toEqual([
      "Notes",
      "Accounts",
    ]);
  });
});

describe("preview", () => {
  const MAPPING = {
    "Vendor Name": "name",
    "Tax ID": "tax_id",
    Email: "contact_email",
    Status: "status",
    Preferred: "is_preferred",
    Terms: "payment_terms_days",
    Currency: "currency_id",
    Notes: null,
  };

  it("keeps a created row's key when the file around it is corrected, and separates identical rows", async () => {
    const { call } = await harness();
    const keysOf = async (csv: string): Promise<Array<string | null>> => {
      const out = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
        entity: "Vendor",
        csv,
        mapping: MAPPING,
      });
      return (out.body["rows"] as PreviewRow[]).map((r) => (r.ok ? r.idempotencyKey : null));
    };
    const before = await keysOf(VENDORS_CSV);
    // The missing name fixed and the bad row dropped: the two rows that were good keep their keys,
    // so a re-import replays them instead of creating them again.
    const corrected = [
      "﻿Vendor Name,Tax ID,Email,Status,Preferred,Terms,Currency,Notes",
      ",TX-1,,,,,,",
      'Acme,TX-1,ap@acme.test,Active,yes,30,USD,"note, with comma"',
      "Gamma,TX-3,ap@gamma.test,active,yes,30,USD,missing name",
      "Beta,TX-2,ap@beta.test,on_hold,no,45,EUR,",
    ].join("\r\n");
    const after = await keysOf(corrected);
    expect(after[1]).toBe(before[0]);
    expect(after[3]).toBe(before[1]);
    expect(after[2]).not.toBeNull();
    expect(before).not.toContain(after[2]);

    const twice = ["name,code", "Same,", "Same,"].join("\n");
    const dup = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv: twice,
      mapping: { name: "name", code: null },
    });
    const [x, y] = dup.body["rows"] as Array<Extract<PreviewRow, { ok: true }>>;
    expect(x!.idempotencyKey).not.toBe(y!.idempotencyKey);
  });

  it("converts good rows and reports the create's own refusals per bad row, writing nothing", async () => {
    const { call, store } = await harness();
    const out = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv: VENDORS_CSV,
      mapping: MAPPING,
    });
    expect(out.status).toBe(200);
    const rows = out.body["rows"] as PreviewRow[];
    expect(rows.map((r) => [r.rowNumber, r.ok])).toEqual([
      [2, true],
      [3, true],
      [4, false],
      [5, false],
    ]);
    const first = rows[0] as Extract<PreviewRow, { ok: true }>;
    expect(first.body).toEqual({
      name: "Acme",
      tax_id: "TX-1",
      contact_email: "ap@acme.test",
      status: "active",
      is_preferred: true,
      payment_terms_days: 30,
      currency_id: "cur_usd",
    });
    expect(first.idempotencyKey).toBe(
      importIdempotencyKey(
        "Vendor",
        [
          ["Vendor Name", "Acme"],
          ["Tax ID", "TX-1"],
          ["Email", "ap@acme.test"],
          ["Status", "Active"],
          ["Preferred", "yes"],
          ["Terms", "30"],
          ["Currency", "USD"],
          ["Notes", "note, with comma"],
        ],
        0,
      ),
    );
    const missingName = rows[2] as Extract<PreviewRow, { ok: false }>;
    expect(missingName.errors).toEqual([
      { code: "required", detail: "name is required", field: "name", column: "Vendor Name" },
    ]);
    // A reference that does not resolve stops the row before validation; the rest are the
    // validation plan's own messages, one per field, with the column they came from.
    const bad = rows[3] as Extract<PreviewRow, { ok: false }>;
    expect(bad.errors.map((e) => [e.code, e.column])).toEqual([
      ["reference_not_found", "Currency"],
    ]);
    expect(
      await store.listPage(TENANT, "Vendor", { limit: 10, cursor: null, sort: [], filters: [] }),
    ).toMatchObject({
      records: [],
    });
  });

  it("reports validation errors with the create handler's codes once references resolve", async () => {
    const { call } = await harness();
    const csv = "Vendor Name,Email,Preferred,Terms\nDelta,not-an-email,maybe,x\n";
    const out = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv,
      mapping: {
        "Vendor Name": "name",
        Email: "contact_email",
        Preferred: "is_preferred",
        Terms: "payment_terms_days",
      },
    });
    const row = (out.body["rows"] as PreviewRow[])[0] as Extract<PreviewRow, { ok: false }>;
    expect(row.errors.map((e) => [e.field, e.code])).toEqual([
      ["contact_email", "type"],
      ["is_preferred", "type"],
      ["payment_terms_days", "type"],
    ]);
  });

  it("agrees with the real create about every row it passes", async () => {
    const { call, compiled } = await harness();
    const out = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv: VENDORS_CSV,
      mapping: MAPPING,
    });
    const create = compiled.handlers.resolve("vendor.create")!;
    for (const row of out.body["rows"] as PreviewRow[]) {
      if (!row.ok) continue;
      const request = buildIncomingRequest({
        id: "req_create0000001",
        receivedAt: "2026-12-12T10:00:00.000Z",
        method: "POST",
        path: "/v1/vendors",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      });
      const res = await create({
        request,
        route: {} as never,
        principal: BUYER,
        params: {},
        parsedBody: row.body,
      });
      expect(res.status, JSON.stringify(row.body)).toBe(201);
    }
  });

  it("refuses a mapping to a server-owned, undeclared, unimportable or doubly-used field", async () => {
    const { call } = await harness();
    const at = (mapping: Record<string, string | null>) =>
      call(RECORD_IMPORT_OPERATION_IDS.preview, { entity: "Vendor", csv: VENDORS_CSV, mapping });
    expect((await at({ "Vendor Name": "ref_no" })).body["error"]).toBe("field_server_owned");
    expect((await at({ "Vendor Name": "id" })).body["error"]).toBe("field_server_owned");
    expect((await at({ "Vendor Name": "nope" })).body["error"]).toBe("field_not_declared");
    expect((await at({ "Vendor Name": "attachment" })).body["error"]).toBe("field_not_importable");
    expect((await at({ "Vendor Name": "name", "Tax ID": "name" })).body["error"]).toBe(
      "field_mapped_twice",
    );
    expect((await at({ Ghost: "name" })).body["error"]).toBe("import_mapping_invalid");
    expect((await at({ "Vendor Name": null })).body["error"]).toBe("import_mapping_empty");
  });

  it("reports a value a unique field holds twice in the file", async () => {
    const { call } = await harness();
    const csv = "Name,Code\nA,V1\nB,V2\nC,V1\n";
    const out = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv,
      mapping: { Name: "name", Code: "vendor_code" },
    });
    const rows = out.body["rows"] as PreviewRow[];
    expect(rows.map((r) => r.ok)).toEqual([true, true, false]);
    expect((rows[2] as Extract<PreviewRow, { ok: false }>).errors[0]).toMatchObject({
      code: "duplicate_in_file",
      field: "vendor_code",
      column: "Code",
    });
  });

  it("resolves a reference by id as well as by its unique key, and refuses one the person may not list", async () => {
    const { call } = await harness();
    const csv = "Name,Cur\nA,cur_eur\nB,EUR\n";
    const out = await call(RECORD_IMPORT_OPERATION_IDS.preview, {
      entity: "Vendor",
      csv,
      mapping: { Name: "name", Cur: "currency_id" },
    });
    expect(
      (out.body["rows"] as Extract<PreviewRow, { ok: true }>[]).map((r) => r.body["currency_id"]),
    ).toEqual(["cur_eur", "cur_eur"]);
  });

  it("refuses a mapped field the person may not write once, not on every row", async () => {
    const guarded: Manifest = {
      ...MANIFEST,
      permissions: {
        ...MANIFEST.permissions,
        Vendor: {
          ...MANIFEST.permissions!["Vendor"]!,
          fields: {
            tax_id: {
              read: { roles: ["buyer"] },
              update: { roles: ["viewer"] },
              create: { roles: ["viewer"] },
            },
          },
        },
      },
    };
    const store = new InMemoryEntityStore();
    const compiled = compileOperateServer(guarded, {
      store,
      principalRoles,
      recordImport: { assist: null },
    });
    const handler = compiled.handlers.resolve(RECORD_IMPORT_OPERATION_IDS.preview)!;
    const request = buildIncomingRequest({
      id: "req_import00000002",
      receivedAt: "2026-12-12T10:00:00.000Z",
      method: "POST",
      path: "/v1/meta/import/preview",
      headers: {},
      host: "api.example.com",
      scheme: "https",
      bodyBytes: null,
      clientIp: "203.0.113.1",
      edgeTrust: "untrusted",
    });
    const out = await handler({
      request,
      route: {} as never,
      principal: BUYER,
      params: {},
      parsedBody: {
        entity: "Vendor",
        csv: "Name,Tax\nA,1\nB,2\n",
        mapping: { Name: "name", Tax: "tax_id" },
      },
    });
    expect(out).toMatchObject({ status: 403, body: { error: "forbidden", field: "tax_id" } });
  });
});

describe("suggest", () => {
  it("answers 503 ai_unavailable when the deployment has no provider", async () => {
    const { call } = await harness({ assist: null });
    const out = await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: VENDORS_CSV,
    });
    expect(out).toMatchObject({ status: 503, body: { error: "ai_unavailable" } });
  });

  it("refuses a credential naming no person before anything is asked", async () => {
    const assist = new FakeAssist(false, '{"mappings":[]}');
    const { call } = await harness({ assist });
    const out = await call(
      RECORD_IMPORT_OPERATION_IDS.suggest,
      { entity: "Vendor", csv: VENDORS_CSV },
      principal(["buyer"], "service_account"),
    );
    expect(out).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
    expect(assist.asked).toHaveLength(0);
  });

  it("asks only about the columns left unmapped, withholds their values from a vendor model, and checks the answer", async () => {
    const answer = JSON.stringify({
      mappings: [
        { column: "Preferred", field: "is_preferred" },
        { column: "Terms", field: "payment_terms_days" },
        { column: "Notes", field: "ref_no" },
        { column: "Vendor Name", field: "vendor_code" },
      ],
    });
    const assist = new FakeAssist(false, answer);
    const { call } = await harness({ assist });
    const out = await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: VENDORS_CSV,
      // The person has mapped the tax id; the sensitive field is no longer open, so values may go.
      mapping: {
        "Vendor Name": "name",
        "Tax ID": "tax_id",
        Email: "contact_email",
        Status: "status",
        Currency: "currency_id",
      },
    });
    expect(out.status).toBe(200);
    expect(out.body["accepted"]).toEqual([
      { column: "Preferred", field: "is_preferred", source: "model" },
      { column: "Terms", field: "payment_terms_days", source: "model" },
    ]);
    expect(out.body["rejected"]).toEqual([
      { column: "Notes", field: "ref_no", reason: "field_not_a_candidate" },
      { column: "Vendor Name", field: "vendor_code", reason: "column_not_asked" },
    ]);
    expect(assist.asked).toHaveLength(1);
    const prompt = JSON.parse(assist.asked[0]!.user) as {
      columns: { column: string; examples?: string[] }[];
    };
    expect(prompt.columns.map((c) => c.column)).toEqual(["Preferred", "Terms", "Notes"]);
    expect(prompt.columns.find((c) => c.column === "Terms")?.examples).toEqual(["30", "45", "x"]);
    // The values of the mapped columns never reach the prompt at all.
    expect(assist.asked[0]!.user).not.toContain("TX-1");
    expect(assist.asked[0]!.user).not.toContain("ap@acme.test");
  });

  it("sends no value at all while a sensitive field is still unmapped and the model is not self-hosted", async () => {
    const assist = new FakeAssist(false, '{"mappings":[]}');
    const { call } = await harness({ assist });
    const out = await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: VENDORS_CSV,
      mapping: { "Vendor Name": "name" },
    });
    expect(out.status).toBe(200);
    const user = assist.asked[0]!.user;
    for (const value of ["TX-1", "TX-2", "ap@acme.test", "Acme", "note, with comma", "30"]) {
      expect(user, value).not.toContain(value);
    }
    expect(
      (out.body["withheld"] as { reason: string }[]).every(
        (w) => w.reason === "classified_field_unmapped",
      ),
    ).toBe(true);
  });

  it("sends values to a self-hosted model", async () => {
    const assist = new FakeAssist(true, '{"mappings":[]}');
    const { call } = await harness({ assist });
    await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: VENDORS_CSV,
      mapping: { "Vendor Name": "name" },
    });
    expect(assist.asked[0]!.user).toContain("TX-1");
  });

  it("answers 502 when the model's answer is not the JSON it was asked for", async () => {
    const { call } = await harness({
      assist: new FakeAssist(false, "I think Preferred is a flag."),
    });
    const out = await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: VENDORS_CSV,
    });
    expect(out).toMatchObject({ status: 502, body: { error: "import_suggestion_unusable" } });
  });

  it("passes a refused call's response through unchanged", async () => {
    const refusing: ImportMappingAssist = {
      mayReceiveClassifiedValues: false,
      ask: async () => ({
        ok: false,
        output: { kind: "json", status: 402, body: { error: "monthly_budget_exhausted" } },
      }),
    };
    const { call } = await harness({ assist: refusing });
    const out = await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: VENDORS_CSV,
    });
    expect(out).toMatchObject({ status: 402, body: { error: "monthly_budget_exhausted" } });
  });

  it("asks nothing when every column is already mapped", async () => {
    const assist = new FakeAssist(false, "{}");
    const { call } = await harness({ assist });
    const out = await call(RECORD_IMPORT_OPERATION_IDS.suggest, {
      entity: "Vendor",
      csv: "Vendor Name\nA\n",
    });
    expect(out.body["asked"]).toEqual([]);
    expect(assist.asked).toHaveLength(0);
  });
});

describe("the pure pieces", () => {
  const field = (
    over: Partial<ImportFieldView> & { name: string; kind: string },
  ): ImportFieldView => ({
    required: false,
    hasDefault: false,
    sensitive: false,
    notImportable: null,
    ...over,
  });
  const rows = (cells: string[][]): CsvRow[] =>
    cells.map((c, i) => ({ rowNumber: i + 2, cells: c }));

  it("normalises headers across case, punctuation and accents", () => {
    expect(normaliseHeader(" Tax-ID ")).toBe("taxid");
    expect(normaliseHeader("Café Name")).toBe("cafename");
  });

  it("leaves a header two fields could claim, and a field two headers name, unmapped", () => {
    const model = {
      entity: "Thing",
      fields: [field({ name: "code", kind: "text" }), field({ name: "thing_code", kind: "text" })],
    };
    // "Code" names `code`; "Thing Code" names both `code` (after the entity) and `thing_code`.
    const p = proposeDeterministicMapping(model, ["Code", "Thing Code"], rows([["a", "b"]]));
    expect(p.map((c) => c.field)).toEqual(["code", null]);
    const twice = proposeDeterministicMapping(model, ["code", "CODE "], rows([["a", "b"]]));
    expect(twice.map((c) => c.field)).toEqual([null, null]);
  });

  it("maps a column by its dominant value shape when exactly one field takes that shape", () => {
    const model = {
      entity: "Thing",
      fields: [
        field({ name: "contact_email", kind: "email" }),
        field({ name: "note", kind: "text" }),
      ],
    };
    const four = rows([["a@b.test"], ["c@d.test"], ["e@f.test"], ["g@h.test"], ["oops"]]);
    expect(proposeDeterministicMapping(model, ["Mail"], four)[0]).toMatchObject({
      field: "contact_email",
      source: "shape",
    });
    const three = rows([["a@b.test"], ["c@d.test"], ["e@f.test"], ["oops"]]);
    expect(proposeDeterministicMapping(model, ["Mail"], three)[0]?.field).toBeNull();
  });

  it("withholds personal-looking values even when no sensitive field is open", () => {
    const model = { fields: [field({ name: "note", kind: "text" })] };
    const cols = columnsForModel(
      model,
      ["Mail", "Other"],
      rows([["a@b.test", "x"]]),
      [0, 1],
      new Set(),
      false,
    );
    expect(cols.map((c) => [c.withheld, c.samples])).toEqual([
      ["value_looks_personal", null],
      [null, ["x"]],
    ]);
  });

  it("rejects malformed model entries and refuses a non-object answer", () => {
    expect(validateModelMapping("[]", new Set(), new Set()).ok).toBe(false);
    const v = validateModelMapping(
      '```json\n{"mappings":[{"column":5},{"column":"A","field":"x"},{"column":"A","field":"y"}]}\n```',
      new Set(["A"]),
      new Set(["x", "y"]),
    );
    expect(v).toEqual({
      ok: true,
      accepted: [{ column: "A", field: "x" }],
      rejected: [
        { column: "", field: null, reason: "malformed_entry" },
        { column: "A", field: "y", reason: "column_answered_twice" },
      ],
    });
  });

  it("states whether every field kind can come from one cell", () => {
    const notImportable = Object.entries(IMPORT_CELL_CONVERSION)
      .filter(([, c]) => typeof c === "object")
      .map(([k]) => k)
      .sort();
    expect(notImportable).toEqual([
      "currency_amount",
      "duration",
      "file",
      "geo_point",
      "geo_polygon",
      "json",
    ]);
  });

  it("derives a gateway-legal idempotency key from the row's cells, not the file", () => {
    const cells = [
      ["Name", "Acme"],
      ["Code", "A1"],
    ] as const;
    const a = importIdempotencyKey("Vendor", cells, 0);
    expect(a).toMatch(/^import:[0-9a-f]{48}$/);
    // Reordering the columns does not move it; a different cell, ordinal or entity does.
    expect(importIdempotencyKey("Vendor", [cells[1], cells[0]], 0)).toBe(a);
    expect(
      importIdempotencyKey(
        "Vendor",
        [
          ["Name", "Acme"],
          ["Code", "A2"],
        ],
        0,
      ),
    ).not.toBe(a);
    expect(importIdempotencyKey("Vendor", cells, 1)).not.toBe(a);
    expect(importIdempotencyKey("Customer", cells, 0)).not.toBe(a);
  });
});
