import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { renderLedgerUnits, splitFullName, weightedUnits } from "./crm-routes.js";
import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const REP = "00000000-0000-4000-8000-0000000000c2";
const ACCOUNTANT = "00000000-0000-4000-8000-0000000000c3";
const VIEWER = "00000000-0000-4000-8000-0000000000c4";
const NOW = new Date("2026-12-13T10:00:00.000Z");

class FailingStore extends InMemoryEntityStore {
  failEntity: string | null = null;
  override async create(tenantId: string, entity: string, record: Record<string, unknown>) {
    if (entity === this.failEntity) throw new Error("injected database fault");
    return super.create(tenantId, entity, record);
  }
}

async function harness(store: InMemoryEntityStore = new InMemoryEntityStore()) {
  const manifest = await loadBuiltinPack("erp-core");
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-rep:sales_rep:${TENANT}:${REP}`),
      parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`),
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

const LEAD = {
  full_name: "Mary Ann Jones",
  company: "Jones Trading",
  email: "mary@jones.example",
  phone: "+15555550100",
  source: "web",
  state: "qualified",
};

describe("lead conversion (ADR-0565)", () => {
  it("creates an account, a contact and an opportunity from a qualified lead and marks it converted", async () => {
    const { server, store, seed } = await harness();
    const lead = await seed("Lead", LEAD);
    const res = await send(server, "POST", `/v1/crm/leads/${lead.id}/convert`, "key-rep", {
      opportunity: { amount: "1200", currency: "USD" },
    });
    expect(res.status).toBe(201);
    const out = res.json as {
      account: { id: string; created: boolean };
      contact: { id: string };
      opportunity: { id: string };
    };
    expect(out.account.created).toBe(true);
    const account = await store.get(TENANT, "Account", out.account.id);
    expect(account?.["name"]).toBe("Jones Trading");
    expect(account?.["billing_email"]).toBe("mary@jones.example");
    const contact = await store.get(TENANT, "Contact", out.contact.id);
    expect([contact?.["given_name"], contact?.["family_name"], contact?.["account_id"]]).toEqual([
      "Mary Ann",
      "Jones",
      out.account.id,
    ]);
    const opportunity = await store.get(TENANT, "Opportunity", out.opportunity.id);
    expect(opportunity?.["account_id"]).toBe(out.account.id);
    const after = await store.get(TENANT, "Lead", String(lead.id));
    expect(after?.["state"]).toBe("converted");
    expect(after?.["converted_opportunity_id"]).toBe(out.opportunity.id);
  });

  it("links to an existing account and creates no opportunity when asked", async () => {
    const { server, store, seed } = await harness();
    const account = await seed("Account", {
      name: "Existing",
      billing_email: "ap@existing.example",
      status: "active",
    });
    const lead = await seed("Lead", LEAD);
    const res = await send(server, "POST", `/v1/crm/leads/${lead.id}/convert`, "key-rep", {
      accountId: account.id,
      opportunity: null,
    });
    expect(res.status).toBe(201);
    expect(res.json["opportunity"]).toBeNull();
    expect((res.json["account"] as { created: boolean }).created).toBe(false);
    expect((await store.get(TENANT, "Lead", String(lead.id)))?.["converted_account_id"]).toBe(
      account.id,
    );
  });

  it("refuses a lead that is not qualified, and one converted already", async () => {
    const { server, seed } = await harness();
    const fresh = await seed("Lead", { ...LEAD, state: "new" });
    expect(
      (await send(server, "POST", `/v1/crm/leads/${fresh.id}/convert`, "key-rep", {})).json[
        "error"
      ],
    ).toBe("crm_lead_not_qualified");
    const done = await seed("Lead", { ...LEAD, state: "converted" });
    const res = await send(server, "POST", `/v1/crm/leads/${done.id}/convert`, "key-rep", {});
    expect([res.status, res.json["error"]]).toEqual([409, "crm_lead_already_converted"]);
  });

  it("records nothing when a step is refused part-way", async () => {
    const store = new FailingStore();
    const { server, seed } = await harness(store);
    const lead = await seed("Lead", LEAD);
    store.failEntity = "Opportunity";
    const res = await send(server, "POST", `/v1/crm/leads/${lead.id}/convert`, "key-rep", {});
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.json["step"]).toBe("the opportunity");
    expect(String(res.json["detail"])).toContain("nothing in this conversion was recorded");
    expect((await store.list(TENANT, "Account")).length).toBe(0);
    expect((await store.list(TENANT, "Contact")).length).toBe(0);
    expect((await store.get(TENANT, "Lead", String(lead.id)))?.["state"]).toBe("qualified");
  });

  it("refuses a contact that belongs to another account than the one converted to", async () => {
    const { server, seed } = await harness();
    const other = await seed("Account", {
      name: "Other",
      billing_email: "x@other.example",
      status: "active",
    });
    const contact = await seed("Contact", {
      account_id: other.id,
      given_name: "A",
      family_name: "B",
      email: "a@other.example",
      is_primary: false,
    });
    const lead = await seed("Lead", LEAD);
    const res = await send(server, "POST", `/v1/crm/leads/${lead.id}/convert`, "key-rep", {
      contactId: contact.id,
    });
    expect([res.status, res.json["error"]]).toEqual([422, "crm_contact_other_account"]);
  });

  it("is refused to a role that may not convert, through the transition's own grant", async () => {
    const { server, store, seed } = await harness();
    const lead = await seed("Lead", LEAD);
    const res = await send(server, "POST", `/v1/crm/leads/${lead.id}/convert`, "key-viewer", {});
    expect(res.status).toBe(403);
    expect((await store.list(TENANT, "Account")).length).toBe(0);
  });

  it("refuses an unreadable body", async () => {
    const { server, seed } = await harness();
    const lead = await seed("Lead", LEAD);
    const res = await send(server, "POST", `/v1/crm/leads/${lead.id}/convert`, "key-rep", {
      accountId: "a",
      account: {},
    });
    expect([res.status, res.json["error"]]).toEqual([400, "crm_convert_invalid"]);
  });
});

describe("pipeline forecast (ADR-0565)", () => {
  async function seeded() {
    const h = await harness();
    const account = await h.seed("Account", {
      name: "A",
      billing_email: "a@a.example",
      status: "active",
    });
    const opp = (r: Record<string, unknown>) =>
      h.seed("Opportunity", {
        name: "o",
        account_id: account.id,
        currency: "USD",
        probability_pct: "0",
        ...r,
      });
    await opp({
      amount: "1000",
      stage: "proposal",
      expected_close_date: "2027-01-15",
      probability_pct: "40",
      owner_id: "emp_1",
    });
    await opp({
      amount: "200",
      stage: "prospecting",
      expected_close_date: "2027-01-20",
      owner_id: "emp_2",
    });
    await opp({
      amount: "500",
      stage: "won",
      expected_close_date: "2027-01-02",
      owner_id: "emp_1",
    });
    await opp({ amount: "999", stage: "lost", expected_close_date: "2027-01-02" });
    await opp({
      amount: "300",
      currency: "EUR",
      stage: "negotiation",
      expected_close_date: "2027-02-01",
    });
    return h;
  }

  it("weights open opportunities by their probability, or their stage's when they carry none, per currency", async () => {
    const { server } = await seeded();
    const res = await send(server, "GET", "/v1/crm/forecast", "key-rep");
    expect(res.status).toBe(200);
    const currencies = res.json["currencies"] as {
      currency: string;
      pipeline: string;
      weighted: string;
      won: string;
      openCount: number;
    }[];
    expect(currencies).toEqual([
      { currency: "EUR", openCount: 1, pipeline: "300.000", weighted: "225.000", won: "0.000" },
      // 1000 × 40% + 200 × 10% (prospecting's default) = 420; the won 500 beside it, the lost one nowhere.
      { currency: "USD", openCount: 2, pipeline: "1200.000", weighted: "420.000", won: "500.000" },
    ]);
    expect(res.json["stageDefaultedCount"]).toBe(2);
    const months = res.json["byMonth"] as { currency: string; month: string }[];
    expect(months.map((m) => `${m.currency} ${m.month}`)).toEqual(["EUR 2027-02", "USD 2027-01"]);
  });

  it("narrows to one owner and a window of months", async () => {
    const { server } = await seeded();
    const res = await send(
      server,
      "GET",
      "/v1/crm/forecast?owner=emp_1&from=2027-01&to=2027-01",
      "key-rep",
    );
    const currencies = res.json["currencies"] as { currency: string; weighted: string }[];
    expect(currencies).toEqual([
      { currency: "USD", openCount: 1, pipeline: "1000.000", weighted: "400.000", won: "500.000" },
    ]);
  });

  it("refuses a caller who may not read opportunity amounts, rather than summing what it cannot see", async () => {
    const { server } = await seeded();
    const res = await send(server, "GET", "/v1/crm/forecast", "key-viewer");
    expect([res.status, res.json["error"]]).toEqual([403, "crm_forecast_amount_not_readable"]);
  });

  it("refuses a malformed month", async () => {
    const { server } = await seeded();
    expect(
      (await send(server, "GET", "/v1/crm/forecast?from=2027-13", "key-rep")).json["error"],
    ).toBe("crm_forecast_invalid");
  });
});

describe("conversion arithmetic", () => {
  it("splits a full name on its last space", () => {
    expect(splitFullName("Mary Ann Jones")).toEqual({ given: "Mary Ann", family: "Jones" });
    expect(splitFullName("Cher")).toEqual({ given: "Cher", family: "Cher" });
  });

  it("weights in ledger units, rounding half away from zero", () => {
    expect(renderLedgerUnits(weightedUnits(1_000n, 3_333n))).toBe("0.333");
    expect(renderLedgerUnits(weightedUnits(15n, 5_000n))).toBe("0.008");
    expect(renderLedgerUnits(weightedUnits(-15n, 5_000n))).toBe("-0.008");
  });
});
