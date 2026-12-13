import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const VIEWER = "00000000-0000-4000-8000-0000000000c2";
const NOW = new Date("2026-12-13T10:00:00.000Z");

async function harness() {
  const manifest = await loadBuiltinPack("erp-core");
  const store = new InMemoryEntityStore();
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
    ],
    now: () => NOW,
  });
  const seed = (entity: string, record: Record<string, unknown>) =>
    store.create(TENANT, entity, { created_at: NOW.toISOString(), updated_at: NOW.toISOString(), ...record });
  return { server: httpServer, store, seed };
}

function send(server: OperateHttpServer, method: string, url: string, key: string, body?: unknown) {
  const raw: RawHttpRequest = {
    method,
    url,
    headers: { "x-api-key": key, host: "api.example.com", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    remoteAddress: "203.0.113.1",
  };
  return server.dispatch(raw, body === undefined ? null : new TextEncoder().encode(JSON.stringify(body))).then((res) => ({
    status: res.status,
    json: res.body === null || res.body.length === 0 ? {} : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
  }));
}

const CSV = "date,description,amount,reference,id\n2026-12-10,Acme Ltd,1250.00,INV-2026-00042,T1\n2026-12-11,Office rent,-900.00,,T2\n";

async function withAccount() {
  const h = await harness();
  const acct = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
    name: "Main EUR",
    currency: "EUR",
    account_identifier: "DE89 3704 0044 0532 0130 00",
  });
  expect(acct.status).toBe(201);
  return { ...h, accountId: String(acct.json["id"]) };
}

describe("importing a statement", () => {
  it("previews without writing, then writes each line once however often the file is imported", async () => {
    const h = await withAccount();
    const dry = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    expect(dry.json["lines"]).toHaveLength(2);
    expect((await h.store.listPage(TENANT, "BankStatementLine", { limit: 10, cursor: null, sort: [], filters: [] })).records).toHaveLength(0);

    const first = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "csv", content: CSV });
    expect(first).toMatchObject({ status: 200, json: { imported: 2, alreadyImported: 0, refused: [] } });
    const second = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "csv", content: CSV });
    expect(second).toMatchObject({ status: 200, json: { imported: 0, alreadyImported: 2 } });
  });

  it("refuses a file for another account, in another currency, or that it cannot read", async () => {
    const h = await withAccount();
    const camt = `<Document><BkToCstmrStmt><Stmt><Acct><Id><IBAN>GB00OTHER</IBAN></Id></Acct></Stmt></BkToCstmrStmt></Document>`;
    expect(await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "camt053", content: camt })).toMatchObject({
      status: 422,
      json: { error: "bank_account_mismatch" },
    });
    expect(
      await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
        bankAccountId: h.accountId,
        format: "csv",
        content: "date,amount,currency\n2026-12-10,5,USD\n",
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_statement_currency_mismatch" } });
    expect(
      await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "csv", content: "date,amount\n03/04/2026,5\n" }),
    ).toMatchObject({ status: 422, json: { error: "bank_statement_unreadable" } });
  });

  it("answers the caller's own refusal when their roles may not create a line", async () => {
    const h = await withAccount();
    const r = await send(h.server, "POST", "/v1/bank-statements/import", "key-viewer", { bankAccountId: h.accountId, format: "csv", content: CSV });
    expect(r.status).toBe(403);
  });
});

describe("matching a line", () => {
  it("suggests the open invoice that owes exactly the line's amount, records the payment, and holds the line matched", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "csv", content: CSV });
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-2026-00042",
      account_id: account["id"],
      currency: "EUR",
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
      subtotal: "1250.00",
      tax_total: "0.00",
      total: "1250.00",
      state: "sent",
    });
    await h.seed("Invoice", {
      invoice_number: "INV-2026-00043",
      account_id: account["id"],
      currency: "EUR",
      issue_date: "2026-12-01",
      due_date: "2026-12-20",
      subtotal: "1250.00",
      tax_total: "0.00",
      total: "1250.00",
      state: "sent",
    });
    await h.seed("Invoice", { invoice_number: "INV-2026-00044", account_id: account["id"], currency: "USD", total: "1250.00", state: "sent" });

    const rec = await send(h.server, "GET", `/v1/bank-statements/reconciliation?bankAccountId=${h.accountId}&status=unmatched`, "key-admin");
    expect(rec.status).toBe(200);
    const lines = rec.json["data"] as Record<string, unknown>[];
    const inLine = lines.find((l) => l["amount"] === "1250.00");
    expect(inLine).toBeDefined();

    const cand = await send(h.server, "GET", `/v1/bank-statements/lines/${String(inLine?.["id"])}/candidates`, "key-admin");
    expect(cand.status).toBe(200);
    const c = cand.json["candidates"] as Record<string, unknown>[];
    expect(c.map((x) => x["number"])).toEqual(["INV-2026-00042", "INV-2026-00043"]);
    expect(c[0]).toMatchObject({ documentType: "invoice", referenceMatches: true, outstanding: "1250.00" });

    const matched = await send(h.server, "POST", `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`, "key-admin", {
      documentType: "invoice",
      documentId: inv["id"],
    });
    expect(matched.status).toBe(201);
    expect(matched.json).toMatchObject({ state: "completed" });
    const payment = await h.store.get(TENANT, "Payment", String(matched.json["paymentId"]));
    expect(payment).toMatchObject({
      direction: "inbound",
      amount: "1250.00",
      currency: "EUR",
      invoice_id: inv["id"],
      bank_statement_line_id: inLine?.["id"],
      created_by: ADMIN,
    });
    // Completing the payment settled the invoice, as a payment recorded by hand does.
    expect((await h.store.get(TENANT, "Invoice", String(inv["id"])))?.["state"]).toBe("paid");

    const again = await send(h.server, "POST", `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`, "key-admin", {
      documentType: "invoice",
      documentId: inv["id"],
    });
    expect(again).toMatchObject({ status: 409, json: { error: "bank_line_already_matched" } });
    const after = await send(h.server, "GET", `/v1/bank-statements/reconciliation?bankAccountId=${h.accountId}`, "key-admin");
    expect(after.json["totals"]).toEqual({ lines: 2, matched: 1 });
  });

  it("refuses money in against a bill, and a document that does not owe the line's amount", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "csv", content: CSV });
    const lines = (await h.store.listPage(TENANT, "BankStatementLine", { limit: 10, cursor: null, sort: [], filters: [] })).records;
    const inLine = lines.find((l) => l["amount"] === "1250.00");
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const small = await h.seed("Invoice", { invoice_number: "INV-9", account_id: account["id"], currency: "EUR", total: "10.00", state: "sent" });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`, "key-admin", { documentType: "bill", documentId: "x" }),
    ).toMatchObject({ status: 422, json: { error: "bank_match_amount_differs" } });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`, "key-admin", {
        documentType: "invoice",
        documentId: small["id"],
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_match_amount_differs" } });
  });

  it("refuses a payment written by hand that does not move the line's money", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", { bankAccountId: h.accountId, format: "csv", content: CSV });
    const lines = (await h.store.listPage(TENANT, "BankStatementLine", { limit: 10, cursor: null, sort: [], filters: [] })).records;
    const inLine = lines.find((l) => l["amount"] === "1250.00");
    const r = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      bank_statement_line_id: inLine?.["id"],
    });
    expect(r).toMatchObject({ status: 422, json: { error: "bank_line_mismatch" } });
    const edit = await send(h.server, "PATCH", `/v1/bank-statement-lines/${String(inLine?.["id"])}`, "key-admin", { amount: "1.00" });
    expect(edit).toMatchObject({ status: 409, json: { error: "bank_line_fixed" } });
  });
});
