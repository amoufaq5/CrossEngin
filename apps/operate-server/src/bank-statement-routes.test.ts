import {
  InMemoryEntityStore,
  InMemorySettingsStore,
  type SettingsStore,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

/** Two amounts equal as numbers: a stored money field reads at its scale, `"1250.000"` (ADR-0528). */
function sameAmount(stored: unknown, amount: string): boolean {
  return stored !== undefined && stored !== null && Number(stored) === Number(amount);
}

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const VIEWER = "00000000-0000-4000-8000-0000000000c2";
const NOW = new Date("2026-12-13T10:00:00.000Z");

async function harness(
  store: InMemoryEntityStore = new InMemoryEntityStore(),
  options: { readonly segregationOfDuties?: boolean; readonly settingsStore?: SettingsStore } = {},
) {
  const manifest = await loadBuiltinPack("erp-core");
  const { httpServer } = buildOperateHttpServer({
    ...options,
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
    store.create(TENANT, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
  return { server: httpServer, store, seed };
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
      json:
        res.body === null || res.body.length === 0
          ? {}
          : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
    }));
}

/**
 * A store that runs a hook as a payment is updated, or as a record is created, inside whatever
 * transaction the write is in — after the write's guards have decided, so a hook can stand in for
 * another person writing at the same moment.
 */
class HookedStore extends InMemoryEntityStore {
  onPaymentUpdate: ((id: string) => Promise<void>) | null = null;
  onCreate: ((entity: string, record: Record<string, unknown>) => Promise<void>) | null = null;
  override async update(
    tenantId: string,
    entity: string,
    id: string,
    patch: Record<string, unknown>,
  ) {
    if (entity === "Payment" && this.onPaymentUpdate !== null) await this.onPaymentUpdate(id);
    return super.update(tenantId, entity, id, patch);
  }
  override async updateIf(
    tenantId: string,
    entity: string,
    id: string,
    patch: Record<string, unknown>,
    expected: Readonly<Record<string, unknown>>,
  ) {
    if (entity === "Payment" && this.onPaymentUpdate !== null) await this.onPaymentUpdate(id);
    return super.updateIf(tenantId, entity, id, patch, expected);
  }
  override async create(tenantId: string, entity: string, record: Record<string, unknown>) {
    if (this.onCreate !== null) await this.onCreate(entity, record);
    return super.create(tenantId, entity, record);
  }
}

/** Writes a draft payment straight into the store, bypassing every hook: another person's write. */
const otherPersonsPayment = (
  store: InMemoryEntityStore,
  id: string,
  line: string,
  amount: string,
) =>
  InMemoryEntityStore.prototype.create.call(store, TENANT, "Payment", {
    id,
    direction: "inbound",
    amount,
    currency: "EUR",
    state: "draft",
    bank_statement_line_id: line,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  });

const CSV =
  "date,description,amount,reference,id\n2026-12-10,Acme Ltd,1250.00,INV-2026-00042,T1\n2026-12-11,Office rent,-900.00,,T2\n";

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
    expect(
      (
        await h.store.listPage(TENANT, "BankStatementLine", {
          limit: 10,
          cursor: null,
          sort: [],
          filters: [],
        })
      ).records,
    ).toHaveLength(0);

    const first = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
    expect(first).toMatchObject({
      status: 200,
      json: { imported: 2, alreadyImported: 0, refused: [] },
    });
    const second = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
    expect(second).toMatchObject({ status: 200, json: { imported: 0, alreadyImported: 2 } });
  });

  it("refuses a file for another account, in another currency, or that it cannot read", async () => {
    const h = await withAccount();
    const camt = `<Document><BkToCstmrStmt><Stmt><Acct><Id><IBAN>GB00OTHER</IBAN></Id></Acct></Stmt></BkToCstmrStmt></Document>`;
    expect(
      await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
        bankAccountId: h.accountId,
        format: "camt053",
        content: camt,
      }),
    ).toMatchObject({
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
      await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
        bankAccountId: h.accountId,
        format: "csv",
        content: "date,amount\n03/04/2026,5\n",
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_statement_unreadable" } });
  });

  it("answers the caller's own refusal when their roles may not create a line", async () => {
    const h = await withAccount();
    const r = await send(h.server, "POST", "/v1/bank-statements/import", "key-viewer", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
    expect(r.status).toBe(403);
  });
});

describe("matching a line", () => {
  it("suggests the open invoice that owes exactly the line's amount, records the payment, and holds the line matched", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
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
    await h.seed("Invoice", {
      invoice_number: "INV-2026-00044",
      account_id: account["id"],
      currency: "USD",
      total: "1250.00",
      state: "sent",
    });

    const rec = await send(
      h.server,
      "GET",
      `/v1/bank-statements/reconciliation?bankAccountId=${h.accountId}&status=unmatched`,
      "key-admin",
    );
    expect(rec.status).toBe(200);
    const lines = rec.json["data"] as Record<string, unknown>[];
    const inLine = lines.find((l) => sameAmount(l["amount"], "1250.00"));
    expect(inLine).toBeDefined();

    const cand = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${String(inLine?.["id"])}/candidates`,
      "key-admin",
    );
    expect(cand.status).toBe(200);
    const c = cand.json["candidates"] as Record<string, unknown>[];
    expect(c.map((x) => x["number"])).toEqual(["INV-2026-00042", "INV-2026-00043"]);
    expect(c[0]).toMatchObject({
      documentType: "invoice",
      referenceMatches: true,
      outstanding: "1250.00",
    });

    const matched = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`,
      "key-admin",
      {
        documentType: "invoice",
        documentId: inv["id"],
      },
    );
    expect(matched.status).toBe(201);
    expect(matched.json).toMatchObject({ state: "completed" });
    const payment = await h.store.get(TENANT, "Payment", String(matched.json["paymentId"]));
    expect(payment).toMatchObject({
      direction: "inbound",
      amount: "1250.000",
      currency: "EUR",
      invoice_id: inv["id"],
      bank_statement_line_id: inLine?.["id"],
      created_by: ADMIN,
    });
    // Completing the payment settled the invoice, as a payment recorded by hand does.
    expect((await h.store.get(TENANT, "Invoice", String(inv["id"])))?.["state"]).toBe("paid");

    const again = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`,
      "key-admin",
      {
        documentType: "invoice",
        documentId: inv["id"],
      },
    );
    expect(again).toMatchObject({ status: 409, json: { error: "bank_line_already_matched" } });
    const after = await send(
      h.server,
      "GET",
      `/v1/bank-statements/reconciliation?bankAccountId=${h.accountId}`,
      "key-admin",
    );
    expect(after.json["totals"]).toEqual({ lines: 2, matched: 1, partial: 0 });
  });

  it("refuses money in against a bill, and a document that does not owe the line's amount", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const inLine = lines.find((l) => sameAmount(l["amount"], "1250.00"));
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const small = await h.seed("Invoice", {
      invoice_number: "INV-9",
      account_id: account["id"],
      currency: "EUR",
      total: "10.00",
      state: "sent",
    });
    expect(
      await send(
        h.server,
        "POST",
        `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`,
        "key-admin",
        { documentType: "bill", documentId: "x" },
      ),
    ).toMatchObject({ status: 422, json: { error: "bank_match_amount_differs" } });
    expect(
      await send(
        h.server,
        "POST",
        `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`,
        "key-admin",
        {
          documentType: "invoice",
          documentId: small["id"],
        },
      ),
    ).toMatchObject({ status: 422, json: { error: "bank_match_amount_differs" } });
  });

  it("refuses a payment written by hand that does not move the line's money", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const inLine = lines.find((l) => sameAmount(l["amount"], "1250.00"));
    const over = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1250.01",
      currency: "EUR",
      bank_statement_line_id: inLine?.["id"],
    });
    expect(over).toMatchObject({ status: 422, json: { error: "bank_line_overallocated" } });
    const wrongWay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "outbound",
      amount: "10.00",
      currency: "EUR",
      bank_statement_line_id: inLine?.["id"],
    });
    expect(wrongWay).toMatchObject({ status: 422, json: { error: "bank_line_mismatch" } });
    const edit = await send(
      h.server,
      "PATCH",
      `/v1/bank-statement-lines/${String(inLine?.["id"])}`,
      "key-admin",
      { amount: "1.00" },
    );
    expect(edit).toMatchObject({ status: 409, json: { error: "bank_line_fixed" } });
  });
});

describe("splitting a line (ADR-0505)", () => {
  const SPLIT_CSV =
    "date,description,amount,reference,id\n" +
    "2026-12-10,Acme Ltd,300.00,,S1\n" +
    "2026-12-11,Acme Ltd,98.00,INV-F,S2\n" +
    "2026-12-12,Acme Ltd,60.00,INV-P,S3\n";

  async function seeded(
    store?: InMemoryEntityStore,
    options?: { readonly segregationOfDuties?: boolean },
  ) {
    const h0 = await harness(store, options);
    const acct = await send(h0.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    const h = { ...h0, accountId: String(acct.json["id"]) };
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: SPLIT_CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (amount: string) =>
      String(lines.find((l) => sameAmount(l["amount"], amount))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = (n: string, total: string, due = "2026-12-20") =>
      h.seed("Invoice", {
        invoice_number: n,
        account_id: account["id"],
        currency: "EUR",
        due_date: due,
        total,
        state: "sent",
      });
    return { ...h, lineOf, inv };
  }

  it("suggests and records one transfer settling two invoices", async () => {
    const h = await seeded();
    const a = await h.inv("INV-A", "100.00", "2026-12-01");
    const b = await h.inv("INV-B", "200.00", "2026-12-05");
    const line = h.lineOf("300.00");
    const cand = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${line}/candidates`,
      "key-admin",
    );
    expect(cand.json["candidates"]).toEqual([]);
    const suggestions = cand.json["suggestions"] as {
      kind: string;
      allocations: { documentId: string; amount: string }[];
    }[];
    expect(suggestions[0]?.kind).toBe("split");
    expect(suggestions[0]?.allocations.map((x) => [x.documentId, x.amount])).toEqual([
      [a["id"], "100.00"],
      [b["id"], "200.00"],
    ]);
    const rec = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${line}/match`,
      "key-admin",
      {
        allocations: suggestions[0]?.allocations.map((x) => ({
          documentType: "invoice",
          documentId: x.documentId,
          amount: x.amount,
        })),
      },
    );
    expect(rec).toMatchObject({
      status: 201,
      json: { allocated: "300.00", remaining: "0.00", matchStatus: "matched" },
    });
    expect((await h.store.get(TENANT, "Invoice", String(a["id"])))?.["state"]).toBe("paid");
    expect((await h.store.get(TENANT, "Invoice", String(b["id"])))?.["state"]).toBe("paid");
    const again = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${line}/match`,
      "key-admin",
      {
        allocations: [{ documentType: "invoice", documentId: a["id"], amount: "1.00" }],
      },
    );
    expect(again).toMatchObject({ status: 409, json: { error: "bank_line_already_matched" } });
  });

  it("settles a whole invoice from a receipt the bank took its fee from, posting the fee to bank charges", async () => {
    const h = await seeded();
    const f = await h.inv("INV-F", "100.00");
    const line = h.lineOf("98.00");
    const cand = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${line}/candidates`,
      "key-admin",
    );
    const s = (cand.json["suggestions"] as Record<string, unknown>[])[0];
    expect(s).toMatchObject({ kind: "fee_netted", fee: "2.00", namedByLine: true });
    const rec = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${line}/match`,
      "key-admin",
      {
        allocations: [{ documentType: "invoice", documentId: f["id"], amount: "100.00" }],
        fee: "2.00",
      },
    );
    expect(rec).toMatchObject({
      status: 201,
      json: { remaining: "0.00", matchStatus: "matched", fee: "2.00" },
    });
    const payments = (rec.json["payments"] as { paymentId: string }[]).map((p) => p.paymentId);
    expect(await h.store.get(TENANT, "Payment", payments[0]!)).toMatchObject({
      amount: "100.000",
      fee_amount: "2.000",
    });
    expect((await h.store.get(TENANT, "Invoice", String(f["id"])))?.["state"]).toBe("paid");
  });

  it("records part of an invoice and leaves the rest owed", async () => {
    const h = await seeded();
    const p = await h.inv("INV-P", "100.00");
    const line = h.lineOf("60.00");
    const cand = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${line}/candidates`,
      "key-admin",
    );
    expect((cand.json["suggestions"] as Record<string, unknown>[])[0]).toMatchObject({
      kind: "part_payment",
      allocations: [{ documentId: p["id"], amount: "60.00" }],
    });
    const rec = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${line}/match`,
      "key-admin",
      {
        allocations: [{ documentType: "invoice", documentId: p["id"], amount: "60.00" }],
      },
    );
    expect(rec).toMatchObject({ status: 201, json: { matchStatus: "matched" } });
    expect((await h.store.get(TENANT, "Invoice", String(p["id"])))?.["state"]).toBe("sent");
  });

  it("records part of a line, says what is left, and refuses a split worth more than the line", async () => {
    const h = await seeded();
    const a = await h.inv("INV-A", "100.00");
    await h.inv("INV-B", "500.00");
    const line = h.lineOf("300.00");
    const part = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${line}/match`,
      "key-admin",
      {
        allocations: [{ documentType: "invoice", documentId: a["id"], amount: "100.00" }],
      },
    );
    expect(part).toMatchObject({
      status: 201,
      json: { allocated: "100.00", remaining: "200.00", matchStatus: "partial" },
    });
    const rec = await send(
      h.server,
      "GET",
      `/v1/bank-statements/reconciliation?bankAccountId=${h.accountId}&status=unmatched`,
      "key-admin",
    );
    expect(
      (rec.json["data"] as Record<string, unknown>[]).find((l) => l["id"] === line),
    ).toMatchObject({ matchStatus: "partial", remaining: "200.00" });
    const b = (
      await h.store.listPage(TENANT, "Invoice", { limit: 10, cursor: null, sort: [], filters: [] })
    ).records.find((r) => r["invoice_number"] === "INV-B");
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${line}/match`, "key-admin", {
        allocations: [{ documentType: "invoice", documentId: b?.["id"], amount: "200.01" }],
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_allocation_exceeds_line" } });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${line}/match`, "key-admin", {
        allocations: [{ documentType: "invoice", documentId: a["id"], amount: "1.00" }],
      }),
    ).toMatchObject({ status: 404, json: { error: "bank_match_document_unknown" } });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${line}/match`, "key-admin", {
        allocations: [{ documentType: "bill", documentId: "x", amount: "1.00" }],
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_allocation_invalid" } });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${line}/match`, "key-viewer", {
        allocations: [{ documentType: "invoice", documentId: b?.["id"], amount: "10.00" }],
      }),
    ).toMatchObject({ status: 403 });
  });
  const paymentsFor = async (store: InMemoryEntityStore, documentId: unknown) =>
    (
      await store.listPage(TENANT, "Payment", { limit: 20, cursor: null, sort: [], filters: [] })
    ).records.filter((p) => p["invoice_id"] === documentId);

  it("rolls back the payments already created when a later one is refused, and records none (ADR-0512)", async () => {
    const store = new HookedStore();
    const h = await seeded(store);
    const a = await h.inv("INV-A", "100.00");
    const b = await h.inv("INV-B", "200.00");
    const line = h.lineOf("300.00");
    // Another clerk records 100.00 of the line while the first payment is written — after the
    // split's checks — so the guard refuses the second payment; the first must not stand.
    let raced = false;
    store.onCreate = async (entity, record) => {
      if (entity !== "Payment" || record["invoice_id"] !== a["id"] || raced) return;
      raced = true;
      await otherPersonsPayment(store, "pay-race", line, "100.00");
    };
    const r = await send(h.server, "POST", `/v1/bank-statements/lines/${line}/match`, "key-admin", {
      allocations: [
        { documentType: "invoice", documentId: a["id"], amount: "100.00" },
        { documentType: "invoice", documentId: b["id"], amount: "200.00" },
      ],
    });
    expect(raced).toBe(true);
    expect(r.status).toBe(422);
    expect(r.json).toMatchObject({ error: "bank_line_overallocated", documentId: b["id"] });
    expect(String(r.json["detail"])).toContain("the payment for invoice INV-B was refused");
    expect(String(r.json["detail"])).toContain("nothing in this split was recorded");
    expect(await paymentsFor(store, a["id"])).toEqual([]);
    expect(await paymentsFor(store, b["id"])).toEqual([]);
    expect((await store.get(TENANT, "Invoice", String(a["id"])))?.["state"]).toBe("sent");
  });

  it("keeps a payment its creator may not complete, still recording the line, under segregation of duties", async () => {
    // Payment.complete is approve-class, so with segregation of duties the person recording the
    // split cannot complete what they created: each payment stops at pending, the line is recorded,
    // and another person completes them. Only the creates are one transaction (ADR-0512).
    const h = await seeded(undefined, { segregationOfDuties: true });
    const a = await h.inv("INV-A", "100.00");
    const b = await h.inv("INV-B", "200.00");
    const line = h.lineOf("300.00");
    const r = await send(h.server, "POST", `/v1/bank-statements/lines/${line}/match`, "key-admin", {
      allocations: [
        { documentType: "invoice", documentId: a["id"], amount: "100.00" },
        { documentType: "invoice", documentId: b["id"], amount: "200.00" },
      ],
    });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({
      allocated: "300.00",
      remaining: "0.00",
      matchStatus: "matched",
    });
    expect(
      (r.json["payments"] as { state: string; stoppedAt?: string }[]).map((p) => [
        p.state,
        p.stoppedAt,
      ]),
    ).toEqual([
      ["pending", "complete"],
      ["pending", "complete"],
    ]);
  });
});

describe("each bank account's own ledger account (ADR-0506)", () => {
  it("posts a matched line's cash to the bank account's ledger account, and refuses one that cannot hold cash", async () => {
    const h = await harness();
    const cashAcct = await send(h.server, "POST", "/v1/ledger-accounts", "key-admin", {
      account_code: "1010",
      name: "Main EUR",
      account_type: "asset",
    });
    expect(cashAcct.status).toBe(201);
    const income = await send(h.server, "POST", "/v1/ledger-accounts", "key-admin", {
      account_code: "4000",
      name: "Sales",
      account_type: "revenue",
    });
    expect(
      await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
        name: "Wrong",
        currency: "EUR",
        ledger_account_id: income.json["id"],
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_account_ledger_unusable" } });
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
      ledger_account_id: cashAcct.json["id"],
    });
    expect(bank.status).toBe(201);
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const inLine = lines.find((l) => sameAmount(l["amount"], "1250.00"));
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-2026-00042",
      account_id: account["id"],
      currency: "EUR",
      total: "1250.00",
      state: "sent",
    });
    const matched = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${String(inLine?.["id"])}/match`,
      "key-admin",
      {
        documentType: "invoice",
        documentId: inv["id"],
      },
    );
    expect(matched).toMatchObject({ status: 201, json: { state: "completed" } });
    const payment = await h.store.get(TENANT, "Payment", String(matched.json["paymentId"]));
    const entry = (
      await h.store.listPage(TENANT, "JournalEntry", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records.find(
      // The in-memory harness has no sequence allocator, so the entry is numbered by the payment's id.
      (e) =>
        e["entry_number"] === `${String(payment?.["payment_number"] ?? payment?.["id"])}-SETTLE`,
    );
    const jl = (
      await h.store.listPage(TENANT, "JournalLine", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records.filter((l) => l["journal_entry_id"] === entry?.["id"]);
    expect(jl.find((l) => Number(l["debit"]) > 0)?.["ledger_account_id"]).toBe(cashAcct.json["id"]);
  });
});

describe("linking a payment already recorded by hand (ADR-0507)", () => {
  it("offers the payment, links it, moves its cash to the bank's ledger account, and holds the link", async () => {
    const h = await harness();
    const ledger = await send(h.server, "POST", "/v1/ledger-accounts", "key-admin", {
      account_code: "1010",
      name: "Main EUR",
      account_type: "asset",
    });
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
      ledger_account_id: ledger.json["id"],
    });
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineId = String(lines.find((l) => sameAmount(l["amount"], "1250.00"))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-2026-00042",
      account_id: account["id"],
      currency: "EUR",
      total: "1250.00",
      state: "sent",
    });
    // Entered by hand before the statement arrived, and completed: its cash went to the default account.
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1250.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
      reference: "INV-2026-00042",
    });
    const payId = String(pay.json["id"]);
    for (const step of ["submit", "complete"]) {
      expect(
        (await send(h.server, "POST", `/v1/payments/${payId}/${step}`, "key-admin", {})).status,
      ).toBe(200);
    }
    const offered = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${lineId}/candidates`,
      "key-admin",
    );
    expect(offered.status).toBe(200);
    expect(offered.json["existingPayments"]).toEqual([
      expect.objectContaining({
        id: payId,
        state: "completed",
        net: "1250.00",
        fillsLine: true,
        referenceMatches: true,
      }),
    ]);

    const linked = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${lineId}/link`,
      "key-admin",
      { paymentId: payId },
    );
    expect(linked).toMatchObject({
      status: 200,
      json: { matchStatus: "matched", remaining: "0.00" },
    });
    const entries = (
      await h.store.listPage(TENANT, "JournalEntry", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const payment = await h.store.get(TENANT, "Payment", payId);
    const number = String(payment?.["payment_number"] ?? payId);
    const moved = entries.find((e) => e["entry_number"] === `${number}-BANK`);
    const jl = (
      await h.store.listPage(TENANT, "JournalLine", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records.filter((l) => l["journal_entry_id"] === moved?.["id"]);
    expect(jl.map((l) => [l["ledger_account_id"], l["debit"], l["credit"]])).toEqual([
      [ledger.json["id"], "1250.000", "0.000"],
      ["cash", "0.000", "1250.000"],
    ]);

    // Linked once: not again, not elsewhere, and not cleared.
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-admin", {
        paymentId: payId,
      }),
    ).toMatchObject({
      status: 409,
      json: { error: "bank_payment_already_linked" },
    });
    expect(
      await send(h.server, "PATCH", `/v1/payments/${payId}`, "key-admin", {
        bank_statement_line_id: null,
      }),
    ).toMatchObject({
      status: 422,
      json: { error: "payment_locked" },
    });
    // A refund returns the money from the bank account it was moved to.
    expect(
      (await send(h.server, "POST", `/v1/payments/${payId}/refund`, "key-admin", {})).status,
    ).toBe(200);
    const after = (
      await h.store.listPage(TENANT, "JournalEntry", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(after.map((e) => e["entry_number"])).toEqual(
      expect.arrayContaining([`${number}-BANK-REFUND`, `${number}-REFUND`]),
    );
  });

  it("refuses a payment that does not fit the line, one that moved no money, and one nobody can see", async () => {
    const h = await withAccount();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.accountId,
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineId = String(lines.find((l) => sameAmount(l["amount"], "1250.00"))?.["id"]);
    const over = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1300.00",
      currency: "EUR",
    });
    // Asking the line to record more than it is: refused by the guard that decides the fit.
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-admin", {
        paymentId: over.json["id"],
        amount: "1300.00",
      }),
    ).toMatchObject({
      status: 422,
      json: { error: "bank_line_overallocated" },
    });
    const out = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "outbound",
      amount: "10.00",
      currency: "EUR",
    });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-admin", {
        paymentId: out.json["id"],
      }),
    ).toMatchObject({
      status: 422,
      json: { error: "bank_line_mismatch" },
    });
    const failed = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "10.00",
      currency: "EUR",
    });
    await send(
      h.server,
      "POST",
      `/v1/payments/${String(failed.json["id"])}/submit`,
      "key-admin",
      {},
    );
    expect(
      (
        await send(
          h.server,
          "POST",
          `/v1/payments/${String(failed.json["id"])}/fail`,
          "key-admin",
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-admin", {
        paymentId: failed.json["id"],
      }),
    ).toMatchObject({
      status: 422,
      json: { error: "bank_link_payment_released" },
    });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-admin", {
        paymentId: "pay_nope",
      }),
    ).toMatchObject({
      status: 404,
      json: { error: "bank_link_payment_unknown" },
    });
    // A viewer may read but not update a payment: the link is refused as their own update is.
    const ok = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "100.00",
      currency: "EUR",
    });
    expect(
      (
        await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-viewer", {
          paymentId: ok.json["id"],
        })
      ).status,
    ).toBe(403);
    // A draft one fits, and links.
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${lineId}/link`, "key-admin", {
        paymentId: ok.json["id"],
      }),
    ).toMatchObject({
      status: 200,
      json: { matchStatus: "partial", remaining: "1150.00" },
    });
  });
});

describe("one payment over several lines (ADR-0508)", () => {
  const TWO =
    "date,description,amount,reference,id\n2026-12-10,Acme Ltd,600.00,PAY-SPLIT,M1\n2026-12-11,Acme Ltd,400.00,PAY-SPLIT,M2\n";

  async function spread() {
    const h = await harness();
    const l1010 = await send(h.server, "POST", "/v1/ledger-accounts", "key-admin", {
      account_code: "1010",
      name: "Main EUR",
      account_type: "asset",
    });
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
      ledger_account_id: l1010.json["id"],
    });
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: TWO,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-9",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
      reference: "PAY-SPLIT",
    });
    return {
      ...h,
      ledgerId: l1010.json["id"],
      a: lineOf("600.00"),
      b: lineOf("400.00"),
      payId: String(pay.json["id"]),
    };
  }

  it("records a completed payment across two lines and moves its cash as each is linked", async () => {
    const h = await spread();
    for (const step of ["submit", "complete"])
      await send(h.server, "POST", `/v1/payments/${h.payId}/${step}`, "key-admin", {});
    const offered = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.a}/candidates`,
      "key-admin",
    );
    expect(offered.json["existingPayments"]).toEqual([
      expect.objectContaining({
        id: h.payId,
        unrecorded: "1000.00",
        wouldRecord: "600.00",
        fillsLine: true,
        spreads: true,
      }),
    ]);
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${h.a}/link`, "key-admin", {
        paymentId: h.payId,
      }),
    ).toMatchObject({
      status: 200,
      json: { recorded: "600.00", matchStatus: "matched" },
    });
    // The other line is offered the 400.00 the first left, and records it.
    const next = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.b}/candidates`,
      "key-admin",
    );
    expect(next.json["existingPayments"]).toEqual([
      expect.objectContaining({ id: h.payId, unrecorded: "400.00", fillsLine: true }),
    ]);
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${h.b}/link`, "key-admin", {
        paymentId: h.payId,
      }),
    ).toMatchObject({
      status: 200,
      json: { recorded: "400.00", matchStatus: "matched" },
    });
    const rec = await send(
      h.server,
      "GET",
      `/v1/bank-statements/reconciliation?bankAccountId=${String((await h.store.get(TENANT, "BankStatementLine", h.a))?.["bank_account_id"])}`,
      "key-admin",
    );
    expect(rec.json["totals"]).toMatchObject({ lines: 2, matched: 2 });
    // All 1000.00 now sits in the bank's own ledger account, in two moves.
    const lines = (
      await h.store.listPage(TENANT, "JournalLine", {
        limit: 100,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const held = lines
      .filter((l) => l["ledger_account_id"] === h.ledgerId)
      .reduce((sum, l) => sum + Number(l["debit"]) - Number(l["credit"]), 0);
    expect(held).toBe(1000);
    const numbers = (
      await h.store.listPage(TENANT, "JournalEntry", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records.map((e) => String(e["entry_number"]));
    expect(numbers.filter((n) => /-BANK(-2)?$/.test(n))).toHaveLength(2);
    // Fully recorded: a third link is refused, and a share of a completed payment cannot be removed.
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${h.b}/link`, "key-admin", {
        paymentId: h.payId,
      }),
    ).toMatchObject({
      status: 409,
      json: { error: "bank_payment_already_linked" },
    });
    const share = (
      await h.store.listPage(TENANT, "PaymentBankLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records[0];
    expect(
      await send(
        h.server,
        "DELETE",
        `/v1/payment-bank-lines/${String(share?.["id"])}`,
        "key-admin",
      ),
    ).toMatchObject({
      status: 422,
      json: { error: "payment_bank_line_fixed" },
    });
  });

  it("settles a payment spread before it completes straight into the bank's account, and refuses more than the payment", async () => {
    const h = await spread();
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${h.a}/link`, "key-admin", {
        paymentId: h.payId,
        amount: "600.00",
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await send(h.server, "POST", "/v1/payment-bank-lines", "key-admin", {
        payment_id: h.payId,
        bank_statement_line_id: h.b,
        amount: "400.01",
      }),
    ).toMatchObject({
      status: 422,
      json: { error: "payment_bank_lines_exceed_payment" },
    });
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${h.b}/link`, "key-admin", {
        paymentId: h.payId,
      }),
    ).toMatchObject({ status: 200, json: { recorded: "400.00" } });
    for (const step of ["submit", "complete"]) {
      expect(
        (await send(h.server, "POST", `/v1/payments/${h.payId}/${step}`, "key-admin", {})).status,
      ).toBe(200);
    }
    const lines = (
      await h.store.listPage(TENANT, "JournalLine", {
        limit: 100,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const cash = lines.filter((l) => l["description"] === "Settlement — cash");
    expect(cash.map((l) => [l["ledger_account_id"], l["debit"]])).toEqual([
      [h.ledgerId, "1000.000"],
    ]);
    // A viewer reads the lines but may not record a share.
    expect(
      (
        await send(h.server, "POST", "/v1/payment-bank-lines", "key-viewer", {
          payment_id: h.payId,
          bank_statement_line_id: h.b,
          amount: "1.00",
        })
      ).status,
    ).toBe(403);
  });
});

describe("a wider search for one line (ADR-0515)", () => {
  // A 1000.00 payment booked as 600 + 250 + 150, with the 250 and 150 at the edge of the date window
  // and 35 small open lines nearer the 600 crowding them out of the standard 30-line pool.
  const crowd = Array.from(
    { length: 35 },
    (_, i) => `2026-12-10,Crowd,1.${String(i + 1).padStart(2, "0")},,K${i}\n`,
  ).join("");
  const CSV =
    "date,description,amount,reference,id\n" +
    "2026-12-10,Acme Ltd,600.00,,W1\n" +
    "2026-12-24,Acme Ltd,250.00,,W2\n" +
    "2026-12-24,Acme Ltd,150.00,,W3\n" +
    crowd;

  async function seeded() {
    const h = await harness();
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 100,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-88",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
    });
    return {
      ...h,
      w1: lineOf("600.00"),
      w2: lineOf("250.00"),
      w3: lineOf("150.00"),
      payId: String(pay.json["id"]),
    };
  }

  it("finds a spread the standard search cut off, and says which depth answered", async () => {
    const h = await seeded();
    const standard = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.w1}/candidates`,
      "key-admin",
    );
    expect(standard.status).toBe(200);
    expect(standard.json["searchDepth"]).toBe("standard");
    expect(standard.json["spreadSuggestions"]).toEqual([]);
    expect(standard.json["spreadPoolCuts"]).toEqual([
      { paymentId: h.payId, paymentNumber: null, linesSearched: 30, linesLeftOut: 7 },
    ]);

    const wide = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.w1}/candidates?search=wide`,
      "key-admin",
    );
    expect(wide.status).toBe(200);
    expect(wide.json["searchDepth"]).toBe("wide");
    expect(wide.json["spreadPoolCuts"]).toEqual([]);
    const spreads = wide.json["spreadSuggestions"] as {
      paymentId: string;
      lines: { lineId: string }[];
    }[];
    expect(spreads.map((s) => [s.paymentId, s.lines.map((l) => l.lineId)])).toEqual([
      [h.payId, [h.w1, h.w2, h.w3]],
    ]);
  });

  it("reads more lines around the date at the wide depth (ADR-0516)", async () => {
    const h = await harness();
    // 1,005 small lines on another account, booked nearer the line's date than the spread's own
    // lines, so they fill the standard 1,000-line read around the date, which takes the nearest first
    // (ADR-0517).
    const other = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Card EUR",
      currency: "EUR",
    });
    const flood =
      "date,description,amount,reference,id\n" +
      Array.from(
        { length: 1_005 },
        (_, i) => `2026-12-11,Flood,0.${String((i % 90) + 10)},,F${i}\n`,
      ).join("");
    expect(
      (
        await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
          bankAccountId: other.json["id"],
          format: "csv",
          content: flood,
        })
      ).status,
    ).toBe(200);
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    const own =
      "date,description,amount,reference,id\n" +
      "2026-12-10,Acme Ltd,600.00,,V1\n2026-12-08,Acme Ltd,250.00,,V2\n2026-12-08,Acme Ltd,150.00,,V3\n";
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: own,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 2_000,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-99",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
    });
    const url = `/v1/bank-statements/lines/${lineOf("600.00")}/candidates`;

    const standard = await send(h.server, "GET", url, "key-admin");
    expect(standard.json["spreadLinesTruncated"]).toBe(true);
    expect(standard.json["spreadSuggestions"]).toEqual([]);

    const wide = await send(h.server, "GET", `${url}?search=wide`, "key-admin");
    expect(wide.json["spreadLinesTruncated"]).toBe(false);
    const spreads = wide.json["spreadSuggestions"] as {
      paymentId: string;
      lines: { lineId: string }[];
    }[];
    expect(spreads.map((sp) => [sp.paymentId, sp.lines.map((l) => l.lineId)])).toEqual([
      [String(pay.json["id"]), [lineOf("600.00"), lineOf("250.00"), lineOf("150.00")]],
    ]);
  }, 60_000);

  it("reads the lines nearest the line's date first, not the newest (ADR-0517)", async () => {
    const h = await harness();
    // 1,005 small lines booked ten days after the line, still inside the window: newer than the
    // spread's own lines and farther from the date. A newest-first read took all of them first.
    const other = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Card EUR",
      currency: "EUR",
    });
    const flood =
      "date,description,amount,reference,id\n" +
      Array.from(
        { length: 1_005 },
        (_, i) => `2026-12-20,Flood,0.${String((i % 90) + 10)},,F${i}\n`,
      ).join("");
    expect(
      (
        await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
          bankAccountId: other.json["id"],
          format: "csv",
          content: flood,
        })
      ).status,
    ).toBe(200);
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    const own =
      "date,description,amount,reference,id\n" +
      "2026-12-10,Acme Ltd,600.00,,U1\n2026-12-08,Acme Ltd,250.00,,U2\n2026-12-08,Acme Ltd,150.00,,U3\n";
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: own,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 2_000,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-98",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
    });

    const standard = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${lineOf("600.00")}/candidates`,
      "key-admin",
    );
    // The read is still cut, and still says so; what it kept is the nearest lines.
    expect(standard.json["spreadLinesTruncated"]).toBe(true);
    const spreads = standard.json["spreadSuggestions"] as {
      paymentId: string;
      lines: { lineId: string }[];
    }[];
    expect(spreads.map((sp) => [sp.paymentId, sp.lines.map((l) => l.lineId)])).toEqual([
      [String(pay.json["id"]), [lineOf("600.00"), lineOf("250.00"), lineOf("150.00")]],
    ]);
  }, 60_000);

  it("reads only lines going the same way as this one (ADR-0518)", async () => {
    const h = await harness();
    // 1,005 supplier payments (money out) booked the day after the line: nearer its date than the
    // spread's own lines. Read regardless of direction, they took every place in the scan.
    const other = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Card EUR",
      currency: "EUR",
    });
    const flood =
      "date,description,amount,reference,id\n" +
      Array.from(
        { length: 1_005 },
        (_, i) => `2026-12-11,Supplier,-0.${String((i % 90) + 10)},,O${i}\n`,
      ).join("");
    expect(
      (
        await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
          bankAccountId: other.json["id"],
          format: "csv",
          content: flood,
        })
      ).status,
    ).toBe(200);
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    const own =
      "date,description,amount,reference,id\n" +
      "2026-12-10,Acme Ltd,600.00,,W1\n2026-12-06,Acme Ltd,250.00,,W2\n2026-12-06,Acme Ltd,150.00,,W3\n";
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: own,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 2_000,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-97",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
    });

    const standard = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${lineOf("600.00")}/candidates`,
      "key-admin",
    );
    // None of the 1,005 is read, so the scan is not cut and the spread is found.
    expect(standard.json["spreadLinesTruncated"]).toBe(false);
    const spreads = standard.json["spreadSuggestions"] as {
      paymentId: string;
      lines: { lineId: string }[];
    }[];
    expect(spreads.map((sp) => [sp.paymentId, sp.lines.map((l) => l.lineId)])).toEqual([
      [String(pay.json["id"]), [lineOf("600.00"), lineOf("250.00"), lineOf("150.00")]],
    ]);
  }, 60_000);

  it("refuses a depth it does not know rather than searching at the standard one", async () => {
    const h = await seeded();
    const r = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.w1}/candidates?search=deep`,
      "key-admin",
    );
    expect(r).toMatchObject({ status: 400, json: { error: "invalid_request" } });
  });
});

describe("a workspace's spread window (ADR-0519)", () => {
  /** A 1000.00 payment the bank booked as 600.00 on 12-30 and 400.00 `daysBefore` earlier. */
  async function spreadAcross(daysBefore: number, settingsStore?: SettingsStore) {
    const h = await harness(undefined, settingsStore !== undefined ? { settingsStore } : {});
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    const early = new Date(Date.UTC(2026, 11, 30 - daysBefore)).toISOString().slice(0, 10);
    const csv = `date,description,amount,reference,id\n2026-12-30,Acme Ltd,600.00,,W1\n${early},Acme Ltd,400.00,,W2\n`;
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: csv,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-98",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
    });
    const r = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${lineOf("600.00")}/candidates`,
      "key-admin",
    );
    expect(r.status).toBe(200);
    return {
      window: r.json["spreadWindowDays"],
      spreads: (r.json["spreadSuggestions"] as unknown[]).length,
    };
  }

  const withWindow = async (days: number) => {
    const s = new InMemorySettingsStore();
    await s.put(TENANT, { finance: { bankSpreadWindowDays: days } });
    return s;
  };

  it("searches 14 days either side when the workspace has not set a window, and says so", async () => {
    expect(await spreadAcross(20)).toEqual({ window: 14, spreads: 0 });
    expect(await spreadAcross(14)).toEqual({ window: 14, spreads: 1 });
    expect(await spreadAcross(20, new InMemorySettingsStore())).toEqual({ window: 14, spreads: 0 });
  });

  it("searches the workspace's own window, wider or narrower", async () => {
    expect(await spreadAcross(20, await withWindow(21))).toEqual({ window: 21, spreads: 1 });
    expect(await spreadAcross(4, await withWindow(3))).toEqual({ window: 3, spreads: 0 });
    expect(await spreadAcross(3, await withWindow(3))).toEqual({ window: 3, spreads: 1 });
  });

  it("refuses rather than searching the default when the workspace's settings cannot be read", async () => {
    // Readable while the line is set up, so only the candidates request meets the failure.
    const real = new InMemorySettingsStore();
    let down = false;
    const h = await harness(undefined, {
      settingsStore: {
        get: (t) => (down ? Promise.reject(new Error("down")) : real.get(t)),
        put: (t, v) => real.put(t, v),
        replaceIfRevision: (t, v, r) => real.replaceIfRevision(t, v, r),
      },
    });
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    expect(bank.status).toBe(201);
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: CSV,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(lines).toHaveLength(2);
    const url = `/v1/bank-statements/lines/${String(lines[0]?.["id"])}/candidates`;
    expect((await send(h.server, "GET", url, "key-admin")).status).toBe(200);
    down = true;
    expect(await send(h.server, "GET", url, "key-admin")).toMatchObject({
      status: 503,
      json: { error: "bank_statements_unavailable" },
    });
  });
});

describe("suggesting and recording a spread (ADR-0509)", () => {
  // A 1000.00 payment the bank booked as three credits; the 50.00 line is unrelated.
  const THREE =
    "date,description,amount,reference,id\n" +
    "2026-12-10,Acme Ltd,600.00,PAY-SPREAD,S1\n" +
    "2026-12-11,Acme Ltd,250.00,,S2\n" +
    "2026-12-12,Acme Ltd,150.00,,S3\n" +
    "2026-12-12,Other Co,50.00,,S4\n" +
    "2026-12-13,Supplier,-400.00,,S5\n";

  async function seeded(store?: InMemoryEntityStore) {
    const h = await harness(store);
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: THREE,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-77",
      account_id: account["id"],
      currency: "EUR",
      total: "1000.00",
      state: "sent",
    });
    const pay = await send(h.server, "POST", "/v1/payments", "key-admin", {
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
      invoice_id: inv["id"],
      account_id: account["id"],
      reference: "PAY-SPREAD",
    });
    return {
      ...h,
      s1: lineOf("600.00"),
      s2: lineOf("250.00"),
      s3: lineOf("150.00"),
      s4: lineOf("50.00"),
      out: lineOf("-400.00"),
      payId: String(pay.json["id"]),
    };
  }

  it("suggests the payment over the lines that add up to it, and records the spread", async () => {
    const h = await seeded();
    const c = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.s1}/candidates`,
      "key-admin",
    );
    expect(c.status).toBe(200);
    const spreads = c.json["spreadSuggestions"] as {
      paymentId: string;
      lines: { lineId: string; amount: string; thisLine: boolean }[];
      namedByLine: boolean;
    }[];
    expect(spreads).toHaveLength(1);
    expect(spreads[0]).toMatchObject({
      paymentId: h.payId,
      namedByLine: true,
      unrecorded: "1000.00",
    });
    expect(spreads[0]!.lines.map((l) => [l.lineId, l.amount, l.thisLine])).toEqual([
      [h.s1, "600.00", true],
      [h.s2, "250.00", false],
      [h.s3, "150.00", false],
    ]);
    expect(c.json["spreadSearchExhausted"]).toBe(false);
    expect(c.json["spreadPoolCuts"]).toEqual([]);

    const r = await send(
      h.server,
      "POST",
      `/v1/bank-statements/payments/${h.payId}/spread`,
      "key-admin",
      {
        lines: spreads[0]!.lines.map((l) => ({ lineId: l.lineId, amount: l.amount })),
      },
    );
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ recorded: "1000.00", unrecorded: "0.00" });
    expect((r.json["lines"] as { matchStatus: string }[]).map((l) => l.matchStatus)).toEqual([
      "matched",
      "matched",
      "matched",
    ]);
    const shares = (
      await h.store.listPage(TENANT, "PaymentBankLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(shares).toHaveLength(3);
    // Nothing left to suggest on a recorded line, and the unrelated line is offered no spread.
    const after = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.s4}/candidates`,
      "key-admin",
    );
    expect(after.json["spreadSuggestions"]).toEqual([]);
  });

  it("checks every line before writing any, and refuses more than the payment", async () => {
    const h = await seeded();
    const spreadOf = (lines: { lineId: string; amount: string }[]) =>
      send(h.server, "POST", `/v1/bank-statements/payments/${h.payId}/spread`, "key-admin", {
        lines,
      });
    const none = async () =>
      (
        await h.store.listPage(TENANT, "PaymentBankLine", {
          limit: 10,
          cursor: null,
          sort: [],
          filters: [],
        })
      ).records.length;
    expect(await spreadOf([{ lineId: h.s1, amount: "600.00" }])).toMatchObject({ status: 400 });
    expect(
      await spreadOf([
        { lineId: h.s1, amount: "600.00" },
        { lineId: h.s1, amount: "1.00" },
      ]),
    ).toMatchObject({
      status: 422,
      json: { error: "bank_spread_invalid" },
    });
    expect(
      await spreadOf([
        { lineId: h.s1, amount: "600.00" },
        { lineId: h.out, amount: "400.00" },
      ]),
    ).toMatchObject({
      status: 422,
      json: { error: "bank_spread_invalid" },
    });
    expect(
      await spreadOf([
        { lineId: h.s1, amount: "600.00" },
        { lineId: h.s2, amount: "250.01" },
      ]),
    ).toMatchObject({
      status: 422,
      json: { error: "bank_allocation_exceeds_line" },
    });
    expect(
      await spreadOf([
        { lineId: h.s1, amount: "600.00" },
        { lineId: h.s2, amount: "250.00" },
        { lineId: h.s3, amount: "150.00" },
        { lineId: h.s4, amount: "0.01" },
      ]),
    ).toMatchObject({ status: 422, json: { error: "bank_spread_exceeds_payment" } });
    expect(
      await spreadOf([
        { lineId: h.s1, amount: "600.00" },
        { lineId: "nope", amount: "1.00" },
      ]),
    ).toMatchObject({
      status: 404,
      json: { error: "bank_line_not_found" },
    });
    expect(await none()).toBe(0);
    // Part of the payment, then a spread naming a line it already records.
    expect(
      await spreadOf([
        { lineId: h.s1, amount: "600.00" },
        { lineId: h.s2, amount: "250.00" },
      ]),
    ).toMatchObject({
      status: 201,
      json: { unrecorded: "150.00" },
    });
    expect(
      await spreadOf([
        { lineId: h.s2, amount: "1.00" },
        { lineId: h.s3, amount: "150.00" },
      ]),
    ).toMatchObject({
      status: 409,
      json: { error: "bank_payment_already_linked" },
    });
    // The rest of it is offered on the third line as an ordinary link, not a spread.
    const c = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.s3}/candidates`,
      "key-admin",
    );
    expect(c.json["existingPayments"]).toEqual([
      expect.objectContaining({ id: h.payId, unrecorded: "150.00", fillsLine: true }),
    ]);
    expect(c.json["spreadSuggestions"]).toEqual([]);
    // A viewer may read candidates but not record a spread; an unknown payment is 404.
    expect(
      (
        await send(
          h.server,
          "POST",
          `/v1/bank-statements/payments/${h.payId}/spread`,
          "key-viewer",
          {
            lines: [
              { lineId: h.s3, amount: "75.00" },
              { lineId: h.s4, amount: "50.00" },
            ],
          },
        )
      ).status,
    ).toBe(403);
    expect(
      await send(h.server, "POST", "/v1/bank-statements/payments/nope/spread", "key-admin", {
        lines: [
          { lineId: h.s3, amount: "75.00" },
          { lineId: h.s4, amount: "50.00" },
        ],
      }),
    ).toMatchObject({ status: 404, json: { error: "bank_link_payment_unknown" } });
  });

  it("rolls back the shares already recorded when a later line is refused, and records none (ADR-0512)", async () => {
    const store = new HookedStore();
    const h = await seeded(store);
    // Another clerk records 100.00 of the second line while the first share is written — after the
    // spread's checks — so the second share no longer fits; the first must not stand.
    let raced = false;
    store.onCreate = async (entity, record) => {
      if (entity !== "PaymentBankLine" || record["bank_statement_line_id"] !== h.s1 || raced)
        return;
      raced = true;
      await otherPersonsPayment(store, "pay-race", h.s2, "100.00");
    };
    const r = await send(
      h.server,
      "POST",
      `/v1/bank-statements/payments/${h.payId}/spread`,
      "key-admin",
      {
        lines: [
          { lineId: h.s1, amount: "600.00" },
          { lineId: h.s2, amount: "250.00" },
          { lineId: h.s3, amount: "150.00" },
        ],
      },
    );
    expect(raced).toBe(true);
    expect(r.status).toBe(422);
    expect(r.json).toMatchObject({ error: "bank_line_overallocated", lineId: h.s2 });
    expect(String(r.json["detail"])).toContain(`the share on line ${h.s2} was refused`);
    expect(String(r.json["detail"])).toContain("nothing in this spread was recorded");
    const shares = (
      await store.listPage(TENANT, "PaymentBankLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(shares).toEqual([]);
  });
});

describe("several recorded payments making up one line (ADR-0510)", () => {
  // One 500.00 credit for two invoices the clerk recorded a payment each for; a 50.00 credit and a
  // debit beside it.
  const ONE =
    "date,description,amount,reference,id\n" +
    "2026-12-10,Acme Ltd PAY-A PAY-B,500.00,,C1\n" +
    "2026-12-11,Other Co,50.00,,C2\n" +
    "2026-12-12,Supplier,-400.00,,C3\n";

  async function seeded(store?: InMemoryEntityStore) {
    const h = await harness(store);
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
    });
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: bank.json["id"],
      format: "csv",
      content: ONE,
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const lineOf = (a: string) => String(lines.find((l) => sameAmount(l["amount"], a))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const invA = await h.seed("Invoice", {
      invoice_number: "INV-A",
      account_id: account["id"],
      currency: "EUR",
      total: "300.00",
      state: "sent",
    });
    const invB = await h.seed("Invoice", {
      invoice_number: "INV-B",
      account_id: account["id"],
      currency: "EUR",
      total: "200.00",
      state: "sent",
    });
    const pay = async (
      inv: Record<string, unknown>,
      amount: string,
      reference: string,
      currency = "EUR",
    ) =>
      String(
        (
          await send(h.server, "POST", "/v1/payments", "key-admin", {
            direction: "inbound",
            amount,
            currency,
            invoice_id: inv["id"],
            account_id: account["id"],
            reference,
          })
        ).json["id"],
      );
    return {
      ...h,
      c1: lineOf("500.00"),
      c2: lineOf("50.00"),
      out: lineOf("-400.00"),
      a: await pay(invA, "300.00", "PAY-A"),
      b: await pay(invB, "200.00", "PAY-B"),
    };
  }

  it("suggests the payments that add up to the line, and records them together", async () => {
    const h = await seeded();
    const c = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.c1}/candidates`,
      "key-admin",
    );
    expect(c.status).toBe(200);
    const sets = c.json["combineSuggestions"] as {
      payments: { paymentId: string; unrecorded: string }[];
      namedCount: number;
      sameParty: boolean;
      total: string;
    }[];
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ namedCount: 2, sameParty: true, total: "500.00" });
    expect(sets[0]!.payments.map((p) => p.paymentId).sort()).toEqual([h.a, h.b].sort());
    expect(c.json["combineSearchExhausted"]).toBe(false);
    expect(c.json["combinePoolCut"]).toBeNull();

    const r = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${h.c1}/combine`,
      "key-admin",
      {
        paymentIds: sets[0]!.payments.map((p) => p.paymentId),
      },
    );
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ recorded: "500.00", remaining: "0.00", matchStatus: "matched" });
    expect((r.json["payments"] as { recordedAs: string }[]).map((p) => p.recordedAs)).toEqual([
      "reference",
      "reference",
    ]);
    const linked = (
      await h.store.listPage(TENANT, "Payment", { limit: 10, cursor: null, sort: [], filters: [] })
    ).records;
    expect(linked.map((p) => p["bank_statement_line_id"])).toEqual([h.c1, h.c1]);
    // The 50.00 line is offered no set: neither payment is less than it.
    const other = await send(
      h.server,
      "GET",
      `/v1/bank-statements/lines/${h.c2}/candidates`,
      "key-admin",
    );
    expect(other.json["combineSuggestions"]).toEqual([]);
  });

  it("checks every payment before writing any, and refuses more than the line", async () => {
    const h = await seeded();
    const combineOf = (paymentIds: string[], line = h.c1) =>
      send(h.server, "POST", `/v1/bank-statements/lines/${line}/combine`, "key-admin", {
        paymentIds,
      });
    const linkedCount = async () =>
      (
        await h.store.listPage(TENANT, "Payment", {
          limit: 10,
          cursor: null,
          sort: [],
          filters: [],
        })
      ).records.filter(
        (p) => p["bank_statement_line_id"] !== undefined && p["bank_statement_line_id"] !== null,
      ).length;
    expect(await combineOf([h.a])).toMatchObject({ status: 400 });
    expect(await combineOf([h.a, h.a])).toMatchObject({
      status: 422,
      json: { error: "bank_combine_invalid" },
    });
    expect(await combineOf([h.a, h.b], h.out)).toMatchObject({
      status: 422,
      json: { error: "bank_combine_invalid" },
    });
    expect(await combineOf([h.a, h.b], h.c2)).toMatchObject({
      status: 422,
      json: { error: "bank_allocation_exceeds_line" },
    });
    expect(await combineOf([h.a, "nope"])).toMatchObject({
      status: 404,
      json: { error: "bank_link_payment_unknown" },
    });
    expect(await combineOf([h.a, h.b], "nope")).toMatchObject({
      status: 404,
      json: { error: "bank_line_not_found" },
    });
    expect(await linkedCount()).toBe(0);
    // A viewer may read candidates but not record; their refusal is the payment route's own.
    expect(
      (
        await send(h.server, "POST", `/v1/bank-statements/lines/${h.c1}/combine`, "key-viewer", {
          paymentIds: [h.a, h.b],
        })
      ).status,
    ).toBe(403);
    expect(await linkedCount()).toBe(0);
    // Recorded once, the same payments cannot be combined again.
    expect(await combineOf([h.a, h.b])).toMatchObject({ status: 201 });
    expect(await combineOf([h.a, h.b])).toMatchObject({
      status: 409,
      json: { error: "bank_line_already_matched" },
    });
  });

  const linkedTo = async (store: InMemoryEntityStore, line: string) =>
    (
      await store.listPage(TENANT, "Payment", { limit: 20, cursor: null, sort: [], filters: [] })
    ).records
      .filter((p) => p["bank_statement_line_id"] === line)
      .map((p) => String(p["id"]));

  it("rolls back the payments already recorded when a later one is refused (ADR-0511)", async () => {
    const store = new HookedStore();
    const h = await seeded(store);
    // Another clerk records 100.00 of the line while the first payment is written — after the
    // combine's checks — so the guard refuses the second payment; the first must not stand.
    let raced = false;
    store.onPaymentUpdate = async (id) => {
      if (id !== h.a || raced) return;
      raced = true;
      await InMemoryEntityStore.prototype.create.call(store, TENANT, "Payment", {
        id: "pay-race",
        direction: "inbound",
        amount: "100.00",
        currency: "EUR",
        state: "draft",
        bank_statement_line_id: h.c1,
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
      });
    };
    const r = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${h.c1}/combine`,
      "key-admin",
      {
        paymentIds: [h.a, h.b],
      },
    );
    expect(raced).toBe(true);
    expect(r.status).toBe(422);
    expect(r.json).toMatchObject({ error: "bank_line_overallocated", paymentId: h.b });
    expect(String(r.json["detail"])).toContain("nothing in this combine was recorded");
    const linked = await linkedTo(store, h.c1);
    expect(linked).not.toContain(h.a);
    expect(linked).not.toContain(h.b);
  });

  it("rolls back when a later write fails outright, and answers that payment's failure (ADR-0511)", async () => {
    const store = new HookedStore();
    const h = await seeded(store);
    store.onPaymentUpdate = async (id) => {
      if (id === h.b) throw new Error("disk on fire");
    };
    const r = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${h.c1}/combine`,
      "key-admin",
      {
        paymentIds: [h.a, h.b],
      },
    );
    expect(r.status).toBe(500);
    expect(r.json).toMatchObject({ error: "write_failed", paymentId: h.b });
    expect(String(r.json["detail"])).not.toContain("disk on fire");
    expect(await linkedTo(store, h.c1)).toEqual([]);
    // Once the fault is gone the same request records both.
    store.onPaymentUpdate = null;
    const again = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${h.c1}/combine`,
      "key-admin",
      {
        paymentIds: [h.a, h.b],
      },
    );
    expect(again.status).toBe(201);
    expect((await linkedTo(store, h.c1)).sort()).toEqual([h.a, h.b].sort());
  });

  it("records a payment already part on another line as a share of what it has left", async () => {
    const h = await seeded();
    const part = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${h.c2}/link`,
      "key-admin",
      { paymentId: h.a, amount: "50.00" },
    );
    expect(part.status).toBe(200);
    const r = await send(
      h.server,
      "POST",
      `/v1/bank-statements/lines/${h.c1}/combine`,
      "key-admin",
      { paymentIds: [h.a, h.b] },
    );
    expect(r.status).toBe(201);
    expect(r.json["payments"]).toEqual([
      expect.objectContaining({
        paymentId: h.a,
        amount: "250.00",
        recordedAs: "share",
        recorded: true,
      }),
      expect.objectContaining({
        paymentId: h.b,
        amount: "200.00",
        recordedAs: "reference",
        recorded: true,
      }),
    ]);
    expect(r.json).toMatchObject({
      recorded: "450.00",
      remaining: "50.00",
      matchStatus: "partial",
    });
  });
});

describe("a bank account's ledger balance against its statement (ADR-0594)", () => {
  const CAMT_WITH_BALANCES = (
    closing: string,
    closingDate = "2026-12-13",
  ) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>M1</MsgId></GrpHdr>
<Stmt><Id>STMT-${closingDate}</Id>
<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">0.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-09</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${closing}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${closingDate}</Dt></Dt></Bal>
<Ntry><Amt Ccy="EUR">1250.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-12-10</Dt></BookgDt><AcctSvcrRef>B-1</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>INV-2026-00042</EndToEndId></Refs></TxDtls></NtryDtls></Ntry>
<Ntry><Amt Ccy="EUR">80.50</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-12-11</Dt></BookgDt><AcctSvcrRef>B-2</AcctSvcrRef></Ntry>
</Stmt></BkToCstmrStmt></Document>`;

  async function bankWithLedger() {
    const h = await harness();
    const ledger = await send(h.server, "POST", "/v1/ledger-accounts", "key-admin", {
      account_code: "1010",
      name: "Main EUR",
      account_type: "asset",
    });
    const bank = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
      account_identifier: "DE89 3704 0044 0532 0130 00",
      ledger_account_id: ledger.json["id"],
    });
    expect(bank.status).toBe(201);
    return { ...h, ledgerId: String(ledger.json["id"]), bankId: String(bank.json["id"]) };
  }
  const reconcile = (h: { server: OperateHttpServer }, bankId: string, asOf?: string) =>
    send(
      h.server,
      "GET",
      `/v1/bank-statements/ledger-reconciliation?bankAccountId=${bankId}${asOf === undefined ? "" : `&asOf=${asOf}`}`,
      "key-admin",
    );

  it("records a statement's balances on import, once, and compares them with the ledger, naming why they differ", async () => {
    const h = await bankWithLedger();
    const imported = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.bankId,
      format: "camt053",
      content: CAMT_WITH_BALANCES("1169.50"),
    });
    expect(imported.status).toBe(200);
    expect(imported.json["statements"]).toMatchObject({
      stated: 1,
      recorded: 1,
      alreadyRecorded: 0,
      notAddingUp: [],
    });
    const again = await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.bankId,
      format: "camt053",
      content: CAMT_WITH_BALANCES("1169.50"),
    });
    expect(again.json["statements"]).toMatchObject({ stated: 1, recorded: 0, alreadyRecorded: 1 });
    const stored = (
      await h.store.listPage(TENANT, "BankStatementBalance", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      statement_reference: "STMT-2026-12-13",
      closing_date: "2026-12-13",
      lines_add_up: true,
    });

    // Nothing posted yet: both lines are in the statement and not in the ledger.
    const first = await reconcile(h, h.bankId);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      status: "differs",
      comparedIn: "functional",
      statementBalance: "1169.50",
      ledgerBalance: "0.00",
      difference: "1169.50",
      explained: "1169.50",
      unexplained: "0.00",
    });
    expect(first.json["causes"]).toMatchObject({
      linesNotInLedger: { count: 2, total: "1169.50" },
      ledgerWithoutLine: { count: 0 },
    });

    // Match both lines: the ledger account now holds what the statement says.
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const inLine = String(lines.find((l) => sameAmount(l["amount"], "1250.00"))?.["id"]);
    const outLine = String(lines.find((l) => sameAmount(l["amount"], "-80.50"))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-2026-00042",
      account_id: account["id"],
      currency: "EUR",
      total: "1250.00",
      state: "sent",
    });
    const vendor = await h.seed("Vendor", { name: "Office Supplies Ltd" });
    const bill = await h.seed("Bill", {
      bill_number: "BILL-77",
      vendor_id: vendor["id"],
      currency: "EUR",
      total: "80.50",
      state: "approved",
    });
    for (const [lineId, documentType, documentId] of [
      [inLine, "invoice", inv["id"]],
      [outLine, "bill", bill["id"]],
    ] as const) {
      const m = await send(
        h.server,
        "POST",
        `/v1/bank-statements/lines/${lineId}/match`,
        "key-admin",
        { documentType, documentId },
      );
      expect(m).toMatchObject({ status: 201, json: { state: "completed" } });
    }
    const agrees = await reconcile(h, h.bankId);
    expect(agrees.json).toMatchObject({
      status: "agrees",
      statementBalance: "1169.50",
      ledgerBalance: "1169.50",
      difference: "0.00",
    });
    expect(agrees.json["causes"]).toMatchObject({
      linesNotInLedger: { count: 0 },
      ledgerWithoutLine: { count: 0 },
    });

    // A journal posted to the bank's ledger account that no statement line records.
    const entry = await h.seed("JournalEntry", {
      entry_number: "JE-MANUAL-1",
      entry_date: "2026-12-12",
      state: "posted",
      source: "manual",
    });
    await h.seed("JournalLine", {
      journal_entry_id: entry["id"],
      ledger_account_id: h.ledgerId,
      debit: "5.000",
      credit: "0.000",
      currency: "EUR",
    });
    // A draft entry is not in the ledger balance, and an entry dated after the statement is not either.
    const draft = await h.seed("JournalEntry", {
      entry_number: "JE-DRAFT-1",
      entry_date: "2026-12-12",
      state: "draft",
      source: "manual",
    });
    await h.seed("JournalLine", {
      journal_entry_id: draft["id"],
      ledger_account_id: h.ledgerId,
      debit: "99.000",
      credit: "0.000",
      currency: "EUR",
    });
    const later = await h.seed("JournalEntry", {
      entry_number: "JE-LATER-1",
      entry_date: "2026-12-20",
      state: "posted",
      source: "manual",
    });
    await h.seed("JournalLine", {
      journal_entry_id: later["id"],
      ledger_account_id: h.ledgerId,
      debit: "7.000",
      credit: "0.000",
      currency: "EUR",
    });
    const differs = await reconcile(h, h.bankId);
    expect(differs.json).toMatchObject({
      status: "differs",
      ledgerBalance: "1174.50",
      difference: "-5.00",
      explained: "-5.00",
      unexplained: "0.00",
    });
    expect((differs.json["causes"] as Record<string, unknown>)["ledgerWithoutLine"]).toMatchObject({
      count: 1,
      items: [
        expect.objectContaining({
          entryNumber: "JE-MANUAL-1",
          kind: "entry_without_line",
          amount: "-5.00",
        }),
      ],
    });
  });

  it("names a payment the statement records and the ledger posted after the statement's date", async () => {
    const h = await bankWithLedger();
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.bankId,
      format: "camt053",
      content: CAMT_WITH_BALANCES("1169.50", "2026-12-12"),
    });
    const lines = (
      await h.store.listPage(TENANT, "BankStatementLine", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const inLine = String(lines.find((l) => sameAmount(l["amount"], "1250.00"))?.["id"]);
    const account = await h.seed("Account", { name: "Acme Ltd" });
    const inv = await h.seed("Invoice", {
      invoice_number: "INV-2026-00042",
      account_id: account["id"],
      currency: "EUR",
      total: "1250.00",
      state: "sent",
    });
    // The harness's clock is 2026-12-13, so the settlement is posted the day after the statement closes.
    expect(
      await send(h.server, "POST", `/v1/bank-statements/lines/${inLine}/match`, "key-admin", {
        documentType: "invoice",
        documentId: inv["id"],
      }),
    ).toMatchObject({ status: 201 });
    const r = await reconcile(h, h.bankId);
    expect(r.json).toMatchObject({
      status: "differs",
      ledgerBalance: "0.00",
      difference: "1169.50",
      explained: "1169.50",
      unexplained: "0.00",
    });
    expect(r.json["causes"]).toMatchObject({
      postedAfterStatementDate: { count: 1, total: "1250.00" },
      linesNotInLedger: {
        count: 1,
        total: "-80.50",
        items: [expect.objectContaining({ kind: "unmatched" })],
      },
    });
  });

  it("says when there is nothing to compare, and refuses an unreadable request", async () => {
    const h = await bankWithLedger();
    expect((await reconcile(h, h.bankId)).json).toMatchObject({
      status: "no_statement_balance",
      statement: null,
    });
    await send(h.server, "POST", "/v1/bank-statements/import", "key-admin", {
      bankAccountId: h.bankId,
      format: "camt053",
      content: CAMT_WITH_BALANCES("1169.50"),
    });
    expect((await reconcile(h, h.bankId, "2026-12-01")).json).toMatchObject({
      status: "no_statement_balance",
    });
    const plain = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Petty",
      currency: "EUR",
    });
    expect((await reconcile(h, String(plain.json["id"]))).json).toMatchObject({
      status: "no_ledger_account",
    });
    expect(await reconcile(h, h.bankId, "12/12/2026")).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
    expect(await reconcile(h, "00000000-0000-4000-8000-00000000dead")).toMatchObject({
      status: 404,
      json: { error: "bank_account_unknown" },
    });
  });

  it("holds a recorded statement's figures fixed and to the account's currency", async () => {
    const h = await bankWithLedger();
    const stmt = await send(h.server, "POST", "/v1/bank-statement-balances", "key-admin", {
      bank_account_id: h.bankId,
      statement_reference: "MANUAL-1",
      closing_date: "2026-12-12",
      closing_balance: "10.00",
      currency: "EUR",
    });
    expect(stmt.status).toBe(201);
    expect(
      await send(
        h.server,
        "PATCH",
        `/v1/bank-statement-balances/${String(stmt.json["id"])}`,
        "key-admin",
        { closing_balance: "11.00" },
      ),
    ).toMatchObject({ status: 409, json: { error: "bank_statement_fixed" } });
    expect(
      await send(h.server, "POST", "/v1/bank-statement-balances", "key-admin", {
        bank_account_id: h.bankId,
        statement_reference: "MANUAL-2",
        closing_date: "2026-12-12",
        closing_balance: "10.00",
        currency: "USD",
      }),
    ).toMatchObject({ status: 422, json: { error: "bank_statement_currency_mismatch" } });
  });
});

describe("statement history, sources and picking a statement (ADR-0599)", () => {
  class CountingStore extends InMemoryEntityStore {
    entryReads = 0;
    override async get(tenantId: string, entity: string, id: string) {
      if (entity === "JournalEntry") this.entryReads += 1;
      return super.get(tenantId, entity, id);
    }
  }

  async function bank(store: InMemoryEntityStore = new InMemoryEntityStore()) {
    const h = await harness(store);
    const ledger = await send(h.server, "POST", "/v1/ledger-accounts", "key-admin", {
      account_code: "1010",
      name: "Main EUR",
      account_type: "asset",
    });
    const bankAcct = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Main EUR",
      currency: "EUR",
      ledger_account_id: ledger.json["id"],
    });
    expect(bankAcct.status).toBe(201);
    return { ...h, ledgerId: String(ledger.json["id"]), bankId: String(bankAcct.json["id"]) };
  }
  const statement = (
    h: Awaited<ReturnType<typeof bank>>,
    ref: string,
    openingDate: string,
    opening: string,
    closingDate: string,
    closing: string,
  ) =>
    h.seed("BankStatementBalance", {
      bank_account_id: h.bankId,
      statement_reference: ref,
      file_format: "camt053",
      opening_date: openingDate,
      opening_balance: opening,
      closing_date: closingDate,
      closing_balance: closing,
      currency: "EUR",
    });
  const posting = async (
    h: Awaited<ReturnType<typeof bank>>,
    number: string,
    date: string,
    debit: string,
    source = "manual",
    ledgerId = h.ledgerId,
  ) => {
    const entry = await h.seed("JournalEntry", {
      entry_number: number,
      entry_date: date,
      state: "posted",
      source,
    });
    await h.seed("JournalLine", {
      journal_entry_id: entry["id"],
      ledger_account_id: ledgerId,
      debit,
      credit: "0.000",
      currency: "EUR",
    });
    return entry;
  };
  const get = (h: { server: OperateHttpServer }, query: string) =>
    send(h.server, "GET", `/v1/bank-statements/ledger-reconciliation?${query}`, "key-admin");

  it("lists an account's statements newest first, each with how it follows on from the one before", async () => {
    const h = await bank();
    const a = await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-03", "100.00");
    const b = await statement(h, "S-2", "2026-12-03", "100.00", "2026-12-05", "150.00");
    const c = await statement(h, "S-3", "2026-12-08", "175.00", "2026-12-09", "180.00");
    const list = await send(
      h.server,
      "GET",
      `/v1/bank-statements/statements?bankAccountId=${h.bankId}`,
      "key-admin",
    );
    expect(list.status).toBe(200);
    expect(list.json["served"]).toBe(true);
    expect(
      (list.json["data"] as Record<string, unknown>[]).map((r) => [
        r["id"],
        r["continuity"],
        r["breakAmount"],
        r["uncoveredDays"],
      ]),
    ).toEqual([
      [c["id"], "balance_break", "25.00", 2],
      [b["id"], "continuous", null, 0],
      [a["id"], "first", null, 0],
    ]);
    expect(
      await send(h.server, "GET", "/v1/bank-statements/statements", "key-admin"),
    ).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
    expect(
      await send(
        h.server,
        "GET",
        "/v1/bank-statements/statements?bankAccountId=00000000-0000-4000-8000-00000000dead",
        "key-admin",
      ),
    ).toMatchObject({ status: 404, json: { error: "bank_account_unknown" } });
  });

  it("pages the list, chaining a page's oldest statement to the one after it (ADR-0624)", async () => {
    const h = await bank();
    const a = await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-03", "100.00");
    const b = await statement(h, "S-2", "2026-12-03", "100.00", "2026-12-05", "150.00");
    const c = await statement(h, "S-3", "2026-12-05", "150.00", "2026-12-07", "160.00");
    const page = (q: string) =>
      send(
        h.server,
        "GET",
        `/v1/bank-statements/statements?bankAccountId=${h.bankId}&${q}`,
        "key-admin",
      );
    const first = await page("limit=2");
    expect(first.status).toBe(200);
    const firstRows = first.json["data"] as Record<string, unknown>[];
    expect(firstRows.map((r) => [r["id"], r["continuity"]])).toEqual([
      [c["id"], "continuous"],
      // Not "first": the statement after the page is read to chain it.
      [b["id"], "continuous"],
    ]);
    const next = (first.json["page"] as { nextCursor: string | null }).nextCursor;
    expect(next).not.toBeNull();
    const second = await page(`limit=2&cursor=${encodeURIComponent(String(next))}`);
    expect((second.json["data"] as Record<string, unknown>[]).map((r) => r["id"])).toEqual([
      a["id"],
    ]);
    expect((second.json["page"] as { nextCursor: string | null }).nextCursor).toBeNull();
    for (const bad of ["limit=0", "limit=201", "limit=abc"]) {
      expect(await page(bad)).toMatchObject({ status: 400, json: { error: "invalid_request" } });
    }
  });

  it("compares against a picked statement, and refuses one that is not this account's or two ways of naming one", async () => {
    const h = await bank();
    const older = await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-03", "100.00");
    await statement(h, "S-2", "2026-12-03", "100.00", "2026-12-05", "150.00");
    const latest = await get(h, `bankAccountId=${h.bankId}`);
    expect(latest.json).toMatchObject({
      statement: { reference: "S-2" },
      statementBalance: "150.00",
    });
    const picked = await get(h, `bankAccountId=${h.bankId}&statementId=${String(older["id"])}`);
    expect(picked.json).toMatchObject({
      statement: { reference: "S-1" },
      statementBalance: "100.00",
      asOf: "2026-12-03",
    });
    expect(await get(h, `bankAccountId=${h.bankId}&statementId=nope`)).toMatchObject({
      status: 404,
      json: { error: "bank_statement_unknown" },
    });
    expect(
      await get(h, `bankAccountId=${h.bankId}&statementId=${String(older["id"])}&asOf=2026-12-05`),
    ).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
  });

  it("keeps a bank feed's interim readings out of the chain and the comparison (ADR-0619)", async () => {
    const h = await bank();
    const closing = await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-03", "100.00");
    const interim = await h.seed("BankStatementBalance", {
      bank_account_id: h.bankId,
      statement_reference: "tl:interim_booked:2026-12-06",
      file_format: "open_banking",
      balance_type: "interim_booked",
      closing_date: "2026-12-06",
      closing_balance: "999.00",
      currency: "EUR",
    });
    const list = await send(
      h.server,
      "GET",
      `/v1/bank-statements/statements?bankAccountId=${h.bankId}`,
      "key-admin",
    );
    expect(
      (list.json["data"] as Record<string, unknown>[]).map((r) => [r["id"], r["continuity"]]),
    ).toEqual([[closing["id"], "first"]]);
    expect(list.json["interimReadings"]).toEqual([
      { id: interim["id"], balanceType: "interim_booked", date: "2026-12-06", balance: "999.00" },
    ]);
    expect((await get(h, `bankAccountId=${h.bankId}`)).json).toMatchObject({
      statement: { reference: "S-1" },
      statementBalance: "100.00",
    });
    expect(
      await get(h, `bankAccountId=${h.bankId}&statementId=${String(interim["id"])}`),
    ).toMatchObject({ status: 404, json: { error: "bank_statement_unknown" } });
  });

  it("names a break in the statement history as a cause, without adding it to what is explained", async () => {
    const h = await bank();
    await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-03", "100.00");
    // The statement for 4–9 December was never imported: the next one opens at 175, not 100.
    await statement(h, "S-3", "2026-12-10", "175.00", "2026-12-11", "180.00");
    await posting(h, "JE-1", "2026-12-02", "100.000");
    await posting(h, "JE-2", "2026-12-06", "75.000");
    await posting(h, "JE-3", "2026-12-11", "5.000");
    const r = await get(h, `bankAccountId=${h.bankId}`);
    expect(r.json).toMatchObject({ status: "agrees", difference: "0.00" });
    const gaps = (r.json["causes"] as Record<string, Record<string, unknown>>)["statementGaps"];
    expect(gaps).toMatchObject({
      count: 1,
      total: "75.00",
      items: [
        expect.objectContaining({
          kind: "balance_break",
          previousReference: "S-1",
          reference: "S-3",
          uncoveredFrom: "2026-12-04",
          uncoveredTo: "2026-12-09",
          postingsWithoutLineInGap: 1,
          postingsWithoutLineInGapTotal: "-75.00",
        }),
      ],
    });
  });

  it("reports a date gap only when something in the ledger is dated inside it", async () => {
    const h = await bank();
    await statement(h, "FRI", "2026-12-04", "0.00", "2026-12-04", "10.00");
    await statement(h, "MON", "2026-12-07", "10.00", "2026-12-07", "10.00");
    await posting(h, "JE-1", "2026-12-04", "10.000");
    const weekend = await get(h, `bankAccountId=${h.bankId}`);
    expect(
      (weekend.json["causes"] as Record<string, Record<string, unknown>>)["statementGaps"],
    ).toMatchObject({ count: 0 });
    await posting(h, "JE-SAT", "2026-12-05", "3.000");
    const r = await get(h, `bankAccountId=${h.bankId}`);
    expect(
      (r.json["causes"] as Record<string, Record<string, unknown>>)["statementGaps"],
    ).toMatchObject({
      count: 1,
      items: [
        expect.objectContaining({
          kind: "date_gap",
          uncoveredDays: 2,
          postingsWithoutLineInGap: 1,
        }),
      ],
    });
  });

  it("groups postings with no line by where they came from, naming another bank account on the same ledger account", async () => {
    const h = await bank();
    await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-10", "0.00");
    const other = await send(h.server, "POST", "/v1/bank-accounts", "key-admin", {
      name: "Second EUR",
      currency: "EUR",
      ledger_account_id: h.ledgerId,
    });
    const otherLine = await h.seed("BankStatementLine", {
      bank_account_id: other.json["id"],
      external_id: "X-1",
      booking_date: "2026-12-05",
      amount: "40.00",
      currency: "EUR",
    });
    await h.seed("Payment", {
      payment_number: "PAY-9",
      direction: "inbound",
      amount: "40.00",
      currency: "EUR",
      state: "completed",
      bank_statement_line_id: otherLine["id"],
    });
    await posting(h, "PAY-9-SETTLE", "2026-12-05", "40.000", "payment");
    await posting(h, "PAY-10-SETTLE", "2026-12-06", "15.000", "payment");
    await posting(h, "JE-HAND", "2026-12-07", "2.000");
    await posting(h, "DEP-1", "2026-12-08", "1.000", "depreciation");
    const r = await get(h, `bankAccountId=${h.bankId}`);
    const without = (r.json["causes"] as Record<string, Record<string, unknown>>)[
      "ledgerWithoutLine"
    ]!;
    expect(without["count"]).toBe(4);
    expect(without["bySource"]).toEqual([
      {
        group: "other_bank_account",
        bankAccountId: other.json["id"],
        bankAccountName: "Second EUR",
        total: "-40.00",
        count: 1,
      },
      {
        group: "payment_without_line",
        bankAccountId: null,
        bankAccountName: null,
        total: "-15.00",
        count: 1,
      },
      {
        group: "manual_journal",
        bankAccountId: null,
        bankAccountName: null,
        total: "-2.00",
        count: 1,
      },
      {
        group: "depreciation",
        bankAccountId: null,
        bankAccountName: null,
        total: "-1.00",
        count: 1,
      },
    ]);
  });

  it("reads the journal entries in batches by id rather than one at a time", async () => {
    const store = new CountingStore();
    const h = await bank(store);
    await statement(h, "S-1", "2026-12-01", "0.00", "2026-12-10", "250.00");
    for (let i = 0; i < 250; i++) await posting(h, `JE-${i.toString()}`, "2026-12-05", "1.000");
    store.entryReads = 0;
    const r = await get(h, `bankAccountId=${h.bankId}`);
    expect(r.json).toMatchObject({ status: "agrees", ledgerBalance: "250.00" });
    expect(store.entryReads).toBe(0);
  });
});
