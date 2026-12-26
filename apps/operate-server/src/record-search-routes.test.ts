import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { decideAgentAutonomy } from "./agent-autonomy.js";
import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import {
  RECORD_SEARCH_BOUNDS,
  RECORD_SEARCH_OPERATION,
  RECORD_SEARCH_REFUSAL_CODES,
  RECORD_SEARCH_ROUTE_REFUSALS,
  foldForMatch,
  searchHitOf,
  type RecordSearchAnswer,
  type RecordSearchWiring,
} from "./record-search-routes.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000a2";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const VIEWER = "00000000-0000-4000-8000-0000000000c4";
const HR = "00000000-0000-4000-8000-0000000000c5";
const NOW = new Date("2026-12-26T10:00:00.000Z");

async function harness(wiring: RecordSearchWiring = {}) {
  const manifest = await loadBuiltinPack("erp-core");
  const store = new InMemoryEntityStore();
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    recordSearch: wiring,
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
      parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
      parseApiKeySpec(`key-other:erp_admin:${OTHER_TENANT}:${ADMIN}`),
    ],
    now: () => NOW,
  });
  const seed = (entity: string, record: Record<string, unknown>, tenant = TENANT) =>
    store.create(tenant, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
  return { server: httpServer, seed };
}

async function get(server: OperateHttpServer, url: string, key: string) {
  const raw: RawHttpRequest = {
    method: "GET",
    url,
    headers: { "x-api-key": key, host: "api.example.com" },
    remoteAddress: "203.0.113.1",
  };
  const res = await server.dispatch(raw, null);
  const text = res.body === null ? "" : new TextDecoder().decode(res.body);
  return { status: res.status, text, json: text.length > 0 ? (JSON.parse(text) as unknown) : {} };
}

async function seedWorld(seed: Awaited<ReturnType<typeof harness>>["seed"]) {
  await seed("Account", {
    name: "Acme Trading",
    billing_email: "ap@acme.example",
    status: "active",
  });
  await seed("Account", { name: "Zeta Foods", billing_email: "ap@zeta.example", status: "active" });
  await seed(
    "Account",
    { name: "Acme Elsewhere", billing_email: "x@acme.example", status: "active" },
    OTHER_TENANT,
  );
  await seed("Employee", {
    employee_number: "EMP-0001",
    given_name: "Rana",
    family_name: "Haddad",
    work_email: "rana.secretive@acme.example",
    status: "active",
  });
}

describe("record search (ADR-0642)", () => {
  it("finds a record the caller may list, and nothing from another tenant", async () => {
    const { server, seed } = await harness();
    await seedWorld(seed);
    const res = await get(server, "/v1/search?q=acme", "key-admin");
    expect(res.status).toBe(200);
    const answer = res.json as RecordSearchAnswer;
    expect(answer.query).toBe("acme");
    const accounts = answer.groups.find((g) => g.entity === "Account");
    expect(accounts?.slug).toBe("accounts");
    expect(accounts?.records.map((r) => r.label)).toEqual(["Acme Trading"]);
    expect(accounts?.records[0]?.labelField).toBe("name");
    expect(accounts?.records[0]?.match).toEqual({ field: "name", text: "Acme Trading" });
    expect(res.text).not.toContain("Acme Elsewhere");
    expect(answer.searched).toBeGreaterThan(10);
    // erp-core fits under the entity cap, so nothing is left out of a plain search.
    expect(answer.notSearched).toEqual([]);
    // An entity the caller may list that declares no searchable field is named, not omitted.
    for (const s of answer.skipped) expect(s.reason).not.toBe("failed");
  });

  it("never shows a classified field the caller may not read, in a label or a snippet", async () => {
    const { server, seed } = await harness();
    await seedWorld(seed);
    const viewer = await get(server, "/v1/search?q=secretive", "key-viewer");
    expect(viewer.status).toBe(200);
    const vAnswer = viewer.json as RecordSearchAnswer;
    const vEmployees = vAnswer.groups.find((g) => g.entity === "Employee");
    // The list matched the hidden field (the list's own `?q`), so the record comes back, labelled by
    // a field the viewer may read, with no snippet.
    expect(vEmployees?.records).toEqual([
      { id: expect.any(String), label: "EMP-0001", labelField: "employee_number", match: null },
    ]);
    expect(viewer.text).not.toContain("rana.secretive");
    expect(viewer.text).not.toContain("work_email");

    // Positive control: a role granted `work_email` sees the snippet.
    const hr = await get(server, "/v1/search?q=secretive", "key-hr");
    const hEmployees = (hr.json as RecordSearchAnswer).groups.find((g) => g.entity === "Employee");
    expect(hEmployees?.records[0]?.match).toEqual({
      field: "work_email",
      text: "rana.secretive@acme.example",
    });
  });

  it("searches only entities the caller may list, and names one it asked for and may not", async () => {
    const { server, seed } = await harness();
    await seedWorld(seed);
    const hr = await get(server, "/v1/search?q=acme", "key-hr");
    const answer = hr.json as RecordSearchAnswer;
    expect(answer.groups.find((g) => g.entity === "Account")).toBeUndefined();
    expect(answer.skipped.find((s) => s.entity === "Account")).toBeUndefined();
    const named = await get(server, "/v1/search?q=acme&entity=Account,Employee", "key-hr");
    const n = named.json as RecordSearchAnswer;
    expect(n.skipped).toContainEqual({ entity: "Account", reason: "not_listable" });
    expect(n.searched).toBe(1);
  });

  it("refuses a short, long or malformed request before searching anything", async () => {
    const { server } = await harness();
    const cases: [string, string][] = [
      ["/v1/search", "search_query_too_short"],
      ["/v1/search?q=%20a%20", "search_query_too_short"],
      [`/v1/search?q=${"x".repeat(101)}`, "search_query_too_long"],
      ["/v1/search?q=ab&limit=0", "search_request_invalid"],
      ["/v1/search?q=ab&limit=11", "search_request_invalid"],
      ["/v1/search?q=ab&limit=2.5", "search_request_invalid"],
      ["/v1/search?q=ab&q=cd", "search_request_invalid"],
      ["/v1/search?q=ab&limit=1&limit=2", "search_request_invalid"],
      ["/v1/search?q=ab&entity=account", "search_request_invalid"],
      ["/v1/search?q=ab&entity=Nonesuch", "search_entity_unknown"],
    ];
    for (const [url, code] of cases) {
      const res = await get(server, url, "key-admin");
      expect(res.status, url).toBe(400);
      expect((res.json as { error: string }).error, url).toBe(code);
    }
  });

  it("caps hits in total across entities, and says which group it cut", async () => {
    const { server, seed } = await harness();
    const entities = ["Account", "Vendor", "Warehouse", "Department", "Project", "Item", "Lead"];
    for (const entity of entities)
      for (let i = 0; i < 11; i++)
        await seed(entity, {
          name: `Gizmo ${i.toString()}`,
          full_name: `Gizmo ${i.toString()}`,
          title: `Gizmo ${i.toString()}`,
          status: "active",
        });
    const res = await get(server, "/v1/search?q=gizmo&limit=10", "key-admin");
    const answer = res.json as RecordSearchAnswer;
    const shown = answer.groups.reduce((n, g) => n + g.records.length, 0);
    expect(answer.groups.length).toBeGreaterThanOrEqual(6);
    expect(shown).toBe(RECORD_SEARCH_BOUNDS.maxTotal);
    expect(answer.truncated).toBe(true);
    expect(answer.groups.some((g) => g.cutByTotal)).toBe(true);
    for (const g of answer.groups.filter((x) => x.cutByTotal)) expect(g.hasMore).toBe(true);
  });

  it("caps hits per entity, and says there are more", async () => {
    const { server, seed } = await harness();
    for (let i = 0; i < 12; i++)
      await seed("Account", { name: `Widget ${i.toString()}`, status: "active" });
    const res = await get(server, "/v1/search?q=widget&limit=3", "key-admin");
    const accounts = (res.json as RecordSearchAnswer).groups.find((g) => g.entity === "Account");
    expect(accounts?.records).toHaveLength(3);
    expect(accounts?.hasMore).toBe(true);
    expect(accounts?.cutByTotal).toBe(false);
  });

  it("names every entity the time budget left out rather than dropping it", async () => {
    const { server, seed } = await harness({ budgetMs: 0 });
    await seedWorld(seed);
    const res = await get(server, "/v1/search?q=acme", "key-admin");
    const answer = res.json as RecordSearchAnswer;
    expect(res.status).toBe(200);
    expect(answer.groups).toEqual([]);
    expect(answer.searched).toBe(0);
    expect(answer.notSearched.length).toBeGreaterThan(0);
    expect(answer.notSearched.every((n) => n.reason === "time_budget")).toBe(true);
  });

  it("reports a list that throws as failed, with the cause handed to the operator", async () => {
    const failures: string[] = [];
    const manifest = await loadBuiltinPack("erp-core");
    const store = new InMemoryEntityStore();
    const broken = Object.create(store) as InMemoryEntityStore;
    broken.listPage = async (tenant, entity, query) => {
      if (entity === "Account") throw new Error("disk on fire");
      return store.listPage(tenant, entity, query);
    };
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: broken,
      recordSearch: { onFailure: (f) => failures.push(`${f.entity}:${String(f.error)}`) },
      apiKeys: [parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`)],
      now: () => NOW,
    });
    const res = await get(httpServer, "/v1/search?q=acme", "key-admin");
    expect(res.status).toBe(200);
    const answer = res.json as RecordSearchAnswer;
    expect(answer.skipped).toContainEqual({ entity: "Account", reason: "failed" });
    expect(res.text).not.toContain("disk on fire");
    expect(failures).toEqual(["Account:Error: disk on fire"]);
  });

  it("declares exactly the codes it answers, and lets an agent search as a read", () => {
    expect(RECORD_SEARCH_ROUTE_REFUSALS.map((r) => r.code).sort()).toEqual(
      [...RECORD_SEARCH_REFUSAL_CODES].sort(),
    );
    expect(decideAgentAutonomy(new Map(), RECORD_SEARCH_OPERATION, new Set()).level).toBe(
      "automatic",
    );
  });

  it("is described in the API document with its refusals and its success body", async () => {
    const { server } = await harness();
    const res = await get(server, "/v1/meta/openapi", "key-admin");
    expect(res.status).toBe(200);
    const doc = res.json as {
      paths: Record<string, { get?: { responses: Record<string, unknown> } }>;
    };
    const op = doc.paths["/v1/search"]?.get;
    expect(op).toBeDefined();
    expect(Object.keys(op?.responses ?? {})).toEqual(expect.arrayContaining(["200", "400", "503"]));
    for (const code of RECORD_SEARCH_REFUSAL_CODES) expect(res.text).toContain(code);
  });

  it("is absent unless a deployment mounts it", async () => {
    const manifest = await loadBuiltinPack("erp-core");
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: [parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`)],
      now: () => NOW,
    });
    expect((await get(httpServer, "/v1/search?q=acme", "key-admin")).status).toBe(404);
  });
});

describe("searchHitOf", () => {
  const base = {
    entity: "Employee",
    searchable: ["employee_number", "work_email"],
    term: "secret",
  };

  it("builds a hit only from fields the caller may read", () => {
    const hit = searchHitOf({
      ...base,
      record: { id: "e1", employee_number: "EMP-1", work_email: "secret@x.example" },
      readable: new Set(["employee_number"]),
      searchable: ["employee_number"],
    });
    expect(hit).toEqual({ id: "e1", label: "EMP-1", labelField: "employee_number", match: null });
    expect(JSON.stringify(hit)).not.toContain("secret@");
  });

  it("finds the snippet across case and accents, as the store's folded match does", () => {
    expect(foldForMatch("Café Ångström")).toBe("cafe angstrom");
    const hit = searchHitOf({
      entity: "Account",
      record: { id: "a1", name: "Café Ångström" },
      readable: new Set(["name"]),
      searchable: ["name"],
      term: "ANGSTROM",
    });
    expect(hit?.match).toEqual({ field: "name", text: "Café Ångström" });
  });

  it("falls back to the id when no readable field gives a label", () => {
    const hit = searchHitOf({
      ...base,
      record: { id: "e1", work_email: "secret@x.example" },
      readable: new Set(),
      searchable: [],
    });
    expect(hit).toEqual({ id: "e1", label: "e1", labelField: null, match: null });
  });

  it("truncates a long snippet and ignores a record with no id", () => {
    const long = `secret ${"y".repeat(400)}`;
    const hit = searchHitOf({
      ...base,
      record: { id: "e1", work_email: long },
      readable: new Set(["work_email"]),
    });
    expect([...(hit?.match?.text ?? "")].length).toBe(RECORD_SEARCH_BOUNDS.snippetLength);
    expect(searchHitOf({ ...base, record: {}, readable: new Set() })).toBeNull();
  });
});
