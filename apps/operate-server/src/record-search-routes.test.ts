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
  RecordSearchRateLimiter,
  buildRecordSearchRoutes,
  containsAsWritten,
  fieldWeight,
  foldForMatch,
  matchTier,
  recordSearchScore,
  searchHitOf,
  termComparableAsWritten,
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

async function harness(wiring: RecordSearchWiring = { limiter: null }) {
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
      {
        id: expect.any(String),
        label: "EMP-0001",
        labelField: "employee_number",
        match: null,
        score: 0,
      },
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
    const { server, seed } = await harness({ budgetMs: 0, limiter: null });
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
      recordSearch: {
        limiter: null,
        onFailure: (f) => failures.push(`${f.entity}:${String(f.error)}`),
      },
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
    expect(Object.keys(op?.responses ?? {})).toEqual(
      expect.arrayContaining(["200", "400", "429", "503"]),
    );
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
    expect(hit).toEqual({
      id: "e1",
      label: "EMP-1",
      labelField: "employee_number",
      match: null,
      score: 0,
    });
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
    expect(hit).toEqual({ id: "e1", label: "e1", labelField: null, match: null, score: 0 });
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

describe("record search ranking (ADR-0651)", () => {
  it("scores exact over prefix over word start over contains, a name over a note", () => {
    expect(matchTier("acme", "acme")).toBe(4);
    expect(matchTier("acme trading", "acme")).toBe(3);
    expect(matchTier("trading acme", "acme")).toBe(2);
    expect(matchTier("ap@acme.example", "acme")).toBe(2);
    expect(matchTier("bacmes", "acme")).toBe(1);
    expect(matchTier("zeta", "acme")).toBe(0);
    expect(fieldWeight("name")).toBe(3);
    expect(fieldWeight("invoice_number")).toBe(2);
    expect(fieldWeight("notes")).toBe(1);
    // The kind of match outranks the kind of field.
    expect(recordSearchScore("notes", "Acme", "acme")).toBeGreaterThan(
      recordSearchScore("name", "Acme Trading", "acme"),
    );
    expect(recordSearchScore("name", "Café", "CAFE")).toBe(43);
  });

  it("orders records and groups best first, with a stable tie-break", async () => {
    const { server, seed } = await harness();
    await seed("Account", { name: "Bacmes Holdings", status: "active" });
    await seed("Account", { name: "Trading Acme", status: "active" });
    await seed("Account", { name: "Acme Trading", status: "active" });
    await seed("Vendor", { vendor_code: "V-1", name: "Acme", status: "active" });
    const res = await get(server, "/v1/search?q=acme", "key-admin");
    const answer = res.json as RecordSearchAnswer;
    expect(answer.groups.map((g) => g.entity).slice(0, 2)).toEqual(["Vendor", "Account"]);
    const accounts = answer.groups.find((g) => g.entity === "Account");
    expect(accounts?.records.map((r) => r.label)).toEqual([
      "Acme Trading",
      "Trading Acme",
      "Bacmes Holdings",
    ]);
    const scores = answer.groups.flatMap((g) => g.records.map((r) => r.score));
    expect(scores[0]).toBe(43);
    // Same request, same order.
    const again = (await get(server, "/v1/search?q=acme", "key-admin")).json as RecordSearchAnswer;
    expect(again.groups).toEqual(answer.groups);
  });

  it("keeps the best hits across entities when the total cap cuts", async () => {
    const { server, seed } = await harness();
    for (const entity of ["Account", "Warehouse", "Department", "Project", "Item", "Lead"])
      for (let i = 0; i < 10; i++)
        await seed(entity, {
          name: `Big gizmo ${i.toString()}`,
          full_name: `Big gizmo ${i.toString()}`,
          status: "active",
        });
    await seed("Vendor", { vendor_code: "V-9", name: "Gizmo", status: "active" });
    const answer = (await get(server, "/v1/search?q=gizmo&limit=10", "key-admin"))
      .json as RecordSearchAnswer;
    expect(answer.truncated).toBe(true);
    expect(answer.groups[0]?.entity).toBe("Vendor");
    expect(answer.groups[0]?.records[0]?.score).toBe(43);
    const shown = answer.groups.reduce((n, g) => n + g.records.length, 0);
    expect(shown).toBe(RECORD_SEARCH_BOUNDS.maxTotal);
  });
});

describe("record search per-person limit (ADR-0651)", () => {
  it("admits a window's worth, then refuses with when to come back, per tenant and principal", () => {
    let now = 1_000_000;
    const limiter = new RecordSearchRateLimiter(
      { searches: 2, windowSeconds: 60, concurrent: 5 },
      () => now,
    );
    const a = limiter.admit(TENANT, ADMIN);
    const b = limiter.admit(TENANT, ADMIN);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok) a.release();
    if (b.ok) b.release();
    const c = limiter.admit(TENANT, ADMIN);
    expect(c).toEqual({ ok: false, reason: "rate", retryAfterSeconds: 60 });
    // Another principal, and the same principal in another tenant, have their own budget.
    expect(limiter.admit(TENANT, VIEWER).ok).toBe(true);
    expect(limiter.admit(OTHER_TENANT, ADMIN).ok).toBe(true);
    now += 30_000;
    expect(limiter.admit(TENANT, ADMIN)).toEqual({
      ok: false,
      reason: "rate",
      retryAfterSeconds: 30,
    });
    now += 30_000;
    expect(limiter.admit(TENANT, ADMIN).ok).toBe(true);
  });

  it("refuses a search past the running cap until one is released", () => {
    const limiter = new RecordSearchRateLimiter({ searches: 100, windowSeconds: 60, concurrent: 1 });
    const first = limiter.admit(TENANT, ADMIN);
    expect(first.ok).toBe(true);
    expect(limiter.admit(TENANT, ADMIN)).toEqual({
      ok: false,
      reason: "concurrent",
      retryAfterSeconds: 1,
    });
    if (first.ok) {
      first.release();
      first.release(); // releasing twice frees one slot, not two
    }
    const second = limiter.admit(TENANT, ADMIN);
    expect(second.ok).toBe(true);
    expect(limiter.admit(TENANT, ADMIN).ok).toBe(false);
  });

  it("answers 429 with retry-after, and a malformed request spends no budget", async () => {
    const limiter = new RecordSearchRateLimiter({ searches: 1, windowSeconds: 60, concurrent: 1 });
    const { server } = await harness({ limiter });
    expect((await get(server, "/v1/search?q=a", "key-admin")).status).toBe(400);
    expect((await get(server, "/v1/search?q=acme", "key-admin")).status).toBe(200);
    const raw: RawHttpRequest = {
      method: "GET",
      url: "/v1/search?q=acme",
      headers: { "x-api-key": "key-admin", host: "api.example.com" },
      remoteAddress: "203.0.113.1",
    };
    const res = await server.dispatch(raw, null);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toMatch(/^\d+$/);
    const body = JSON.parse(new TextDecoder().decode(res.body ?? new Uint8Array())) as {
      error: string;
      reason: string;
      retryAfterSeconds: number;
    };
    expect(body.error).toBe("search_rate_limited");
    expect(body.reason).toBe("rate");
    // The viewer is not charged for the admin's searches.
    expect((await get(server, "/v1/search?q=acme", "key-viewer")).status).toBe(200);
  });

  it("names its gateway rate-limit policy on the route when one is given", () => {
    const [named] = buildRecordSearchRoutes({ rateLimitPolicyId: "rlp_search" }, () => null);
    const [plain] = buildRecordSearchRoutes({}, () => null);
    expect(named?.route.rateLimitPolicyId).toBe("rlp_search");
    expect(plain?.route.rateLimitPolicyId).toBeNull();
  });
});

describe("record search continuation (ADR-0651)", () => {
  it("continues past the entity cap page by page, covering every searchable entity once", async () => {
    const { server, seed } = await harness({ limiter: null, maxEntities: 10 });
    await seedWorld(seed);
    const first = (await get(server, "/v1/search?q=acme", "key-admin")).json as RecordSearchAnswer;
    expect(first.searched).toBe(10);
    expect(first.continuation).toMatch(/^c1\./);
    expect(first.notSearched.every((n) => n.reason === "entity_cap")).toBe(true);
    const total = first.searched + first.notSearched.length;
    const seen = new Set<string>();
    let page: RecordSearchAnswer = first;
    let pages = 1;
    const groupsSeen: string[] = [];
    for (;;) {
      groupsSeen.push(...page.groups.map((g) => g.entity));
      for (const s of page.skipped) seen.add(s.entity);
      if (page.continuation === null) break;
      const next = await get(
        server,
        `/v1/search?q=acme&cursor=${encodeURIComponent(page.continuation)}`,
        "key-admin",
      );
      expect(next.status).toBe(200);
      page = next.json as RecordSearchAnswer;
      pages += 1;
      // Entities with no searchable field are named on the first page only.
      expect(page.skipped.some((s) => s.reason === "no_searchable_fields")).toBe(false);
    }
    expect(pages).toBe(Math.ceil(total / 10));
    expect(groupsSeen).toEqual(expect.arrayContaining(["Account", "Employee"]));
    expect(new Set(groupsSeen).size).toBe(groupsSeen.length);
  });

  it("refuses a cursor for another term, a foreign cursor and a cursor with entity", async () => {
    const { server, seed } = await harness({ limiter: null, maxEntities: 10 });
    await seedWorld(seed);
    const first = (await get(server, "/v1/search?q=acme", "key-admin")).json as RecordSearchAnswer;
    const cursor = encodeURIComponent(first.continuation ?? "");
    const other = await get(server, `/v1/search?q=zeta&cursor=${cursor}`, "key-admin");
    expect((other.json as { error: string }).error).toBe("search_cursor_stale");
    // A role that may search other entities holds a different list, so the cursor is stale for it.
    const viewer = await get(server, `/v1/search?q=acme&cursor=${cursor}`, "key-viewer");
    expect((viewer.json as { error: string }).error).toBe("search_cursor_stale");
    for (const url of [
      "/v1/search?q=acme&cursor=garbage",
      `/v1/search?q=acme&cursor=${cursor}&entity=Account`,
      "/v1/search?q=acme&match=hidden",
    ]) {
      const res = await get(server, url, "key-admin");
      expect(res.status, url).toBe(400);
      expect((res.json as { error: string }).error, url).toBe("search_request_invalid");
    }
  });
});

describe("record search readable-only matching (ADR-0651)", () => {
  it("does not match a field the caller may not read, and still finds a readable one", async () => {
    const { server, seed } = await harness();
    await seedWorld(seed);
    const hidden = await get(server, "/v1/search?q=secretive&match=readable", "key-viewer");
    const h = hidden.json as RecordSearchAnswer;
    expect(h.match).toBe("readable");
    expect(h.groups.find((g) => g.entity === "Employee")).toBeUndefined();
    expect(hidden.text).not.toContain("rana.secretive");
    const readable = await get(server, "/v1/search?q=haddad&match=readable", "key-viewer");
    const r = readable.json as RecordSearchAnswer;
    const employees = r.groups.find((g) => g.entity === "Employee");
    expect(employees?.records[0]?.match).toEqual({ field: "family_name", text: "Haddad" });
    // The default still answers as the list's own ?q= does.
    const all = (await get(server, "/v1/search?q=secretive", "key-viewer"))
      .json as RecordSearchAnswer;
    expect(all.match).toBe("all");
    expect(all.groups.find((g) => g.entity === "Employee")?.records).toHaveLength(1);
  });

  it("answers as the default for a caller who may read every searchable field", async () => {
    const { server, seed } = await harness();
    await seedWorld(seed);
    const hr = await get(server, "/v1/search?q=secretive&match=readable", "key-hr");
    const employees = (hr.json as RecordSearchAnswer).groups.find((g) => g.entity === "Employee");
    expect(employees?.records[0]?.match?.field).toBe("work_email");
  });
});

describe("record search ranks past the list's first page (ADR-0659)", () => {
  it("ranks an exact match that sits past the first 20 rows of the list's default order", async () => {
    const { server, seed } = await harness();
    for (let i = 1; i <= 25; i++)
      await seed("Account", { name: `Alpha zed ${String(i).padStart(2, "0")}`, status: "active" });
    // Sorts after every "Alpha …" row under the Account list's name order, so a 20-row read missed it.
    await seed("Account", { name: "Zed", status: "active" });
    const answer = (await get(server, "/v1/search?q=zed&entity=Account", "key-admin"))
      .json as RecordSearchAnswer;
    const accounts = answer.groups.find((g) => g.entity === "Account");
    expect(accounts?.records[0]?.label).toBe("Zed");
    expect(accounts?.records[0]?.score).toBe(43);
    expect(accounts?.rankingComplete).toBe(true);
    expect(accounts?.hasMore).toBe(true);
    expect(RECORD_SEARCH_BOUNDS.rankCandidates).toBe(100);
  });

  it("says the ranking is incomplete when the list has more matching rows than it read", async () => {
    const { server, seed } = await harness();
    for (let i = 1; i <= RECORD_SEARCH_BOUNDS.rankCandidates + 1; i++)
      await seed("Account", { name: `Beta qux ${String(i).padStart(3, "0")}`, status: "active" });
    const answer = (await get(server, "/v1/search?q=qux&entity=Account", "key-admin"))
      .json as RecordSearchAnswer;
    const accounts = answer.groups.find((g) => g.entity === "Account");
    expect(accounts?.rankingComplete).toBe(false);
    expect(accounts?.hasMore).toBe(true);
    expect(accounts?.records).toHaveLength(RECORD_SEARCH_BOUNDS.defaultPerEntity);
  });
});

describe("record search matches a readable field the list cannot filter by, as written (ADR-0659)", () => {
  it("compares ASCII letters but I case-insensitively, and everything else exactly", () => {
    expect(containsAsWritten("Acme Operating", "acme")).toBe(true);
    expect(containsAsWritten("ACME", "acme")).toBe(true);
    // `I` and `i` lower differently under a Turkish collation, so they match only as written.
    expect(containsAsWritten("ISTANBUL", "istanbul")).toBe(false);
    expect(containsAsWritten("Istanbul", "Istanbul")).toBe(true);
    // An accent is not folded: narrower than the store's match, never wider.
    expect(containsAsWritten("Ácme", "acme")).toBe(false);
    expect(containsAsWritten("Ácme", "Ácme")).toBe(true);
    expect(containsAsWritten("anything", "")).toBe(false);
    expect(termComparableAsWritten("acme")).toBe(true);
    expect(termComparableAsWritten("a\\b")).toBe(false);
    expect(termComparableAsWritten("e\u0301")).toBe(false);
  });

  async function bankWorld() {
    const h = await harness();
    // BankAccount has no list view, so its text fields are searchable and none is filterable; the
    // viewer may not read `account_identifier` (commercial_sensitive).
    await h.seed("BankAccount", {
      name: "Acme Operating",
      currency: "USD",
      account_identifier: "GB33ZEBU0000001",
      is_active: true,
    });
    await h.seed("BankAccount", {
      name: "Payroll",
      currency: "EUR",
      account_identifier: "GB33ACME0000002",
      is_active: true,
    });
    return h;
  }

  it("finds a record by a readable field the list cannot filter by", async () => {
    const { server } = await bankWorld();
    const res = await get(
      server,
      "/v1/search?q=ACME&match=readable&entity=BankAccount",
      "key-viewer",
    );
    const answer = res.json as RecordSearchAnswer;
    expect(answer.skipped).toEqual([]);
    const banks = answer.groups.find((g) => g.entity === "BankAccount");
    // "Payroll" matched `?q=acme` only through the hidden identifier, so it is dropped.
    expect(banks?.records.map((r) => r.label)).toEqual(["Acme Operating"]);
    expect(banks?.records[0]?.match).toEqual({ field: "name", text: "Acme Operating" });
    expect(banks?.matchedAsWritten).toEqual(["name", "currency"]);
    expect(banks?.unmatchedFields).toBeUndefined();
    // The `?q=` list's fullness counts hidden matches, so it is never told.
    expect(banks?.rankingComplete).toBe(false);
    expect(banks?.hasMore).toBe(true);
    expect(res.text).not.toContain("GB33");
    expect(res.text).not.toContain("account_identifier");
  });

  it("returns nothing for a term only a hidden field holds", async () => {
    const { server } = await bankWorld();
    const res = await get(
      server,
      "/v1/search?q=zebu&match=readable&entity=BankAccount",
      "key-viewer",
    );
    const answer = res.json as RecordSearchAnswer;
    expect(answer.groups.find((g) => g.entity === "BankAccount")).toBeUndefined();
    // The default still answers as the list's own ?q= does, which matches the hidden field.
    const all = (await get(server, "/v1/search?q=zebu&entity=BankAccount", "key-viewer"))
      .json as RecordSearchAnswer;
    expect(all.groups.find((g) => g.entity === "BankAccount")?.records).toHaveLength(1);
  });

  it("does not compare a term the store reads differently, and says so", async () => {
    const { server } = await bankWorld();
    const res = await get(
      server,
      `/v1/search?q=${encodeURIComponent("acme\\")}&match=readable&entity=BankAccount`,
      "key-viewer",
    );
    const answer = res.json as RecordSearchAnswer;
    expect(answer.groups).toEqual([]);
    expect(answer.skipped).toEqual([{ entity: "BankAccount", reason: "no_readable_match" }]);
  });

  it("answers as the default for a caller who may read every searchable field", async () => {
    const { server } = await bankWorld();
    const res = await get(
      server,
      "/v1/search?q=acme&match=readable&entity=BankAccount",
      "key-admin",
    );
    const banks = (res.json as RecordSearchAnswer).groups.find((g) => g.entity === "BankAccount");
    expect(banks?.records.map((r) => r.label).sort()).toEqual(["Acme Operating", "Payroll"]);
    expect(banks?.matchedAsWritten).toBeUndefined();
  });
});

describe("record search folds accents the database is checked to fold (ADR-0664)", () => {
  // The in-memory store folds no accents, so node.ts never wires `accent_folded` for it; here it is
  // wired to exercise the comparison. The `?q=` list returns both rows because their hidden
  // identifier holds the term; the readable name decides which survive.
  async function cafeWorld(readableFold?: "as_written" | "accent_folded") {
    const h = await harness({
      limiter: null,
      ...(readableFold === undefined ? {} : { readableFold }),
    });
    await h.seed("BankAccount", {
      name: "Café Operating",
      currency: "USD",
      account_identifier: "GB33CAFE0000001",
      is_active: true,
    });
    await h.seed("BankAccount", {
      name: "Payroll",
      currency: "EUR",
      account_identifier: "GB33CAFE0000002",
      is_active: true,
    });
    return h;
  }

  it("finds an accented readable value for an unaccented term once the fold is proven", async () => {
    const { server } = await cafeWorld("accent_folded");
    const res = await get(
      server,
      "/v1/search?q=CAFE&match=readable&entity=BankAccount",
      "key-viewer",
    );
    const banks = (res.json as RecordSearchAnswer).groups.find((g) => g.entity === "BankAccount");
    expect(banks?.records.map((r) => r.label)).toEqual(["Café Operating"]);
    expect(banks?.records[0]?.match).toEqual({ field: "name", text: "Café Operating" });
    expect(banks?.matchedAsWritten).toEqual(["name", "currency"]);
    expect(banks?.matchedBy).toBe("accent_folded");
    // The row the list returned only through the hidden identifier is still dropped.
    expect(res.text).not.toContain("Payroll");
    expect(res.text).not.toContain("GB33");
  });

  it("compares as written where the fold was not proven, and says so", async () => {
    for (const fold of [undefined, "as_written"] as const) {
      const { server } = await cafeWorld(fold);
      const miss = await get(
        server,
        "/v1/search?q=cafe&match=readable&entity=BankAccount",
        "key-viewer",
      );
      expect((miss.json as RecordSearchAnswer).groups).toEqual([]);
      const hit = await get(
        server,
        `/v1/search?q=${encodeURIComponent("Café")}&match=readable&entity=BankAccount`,
        "key-viewer",
      );
      // Spelled as stored, it matches as written.
      const banks = (hit.json as RecordSearchAnswer).groups.find((g) => g.entity === "BankAccount");
      expect(banks?.records.map((r) => r.label)).toEqual(["Café Operating"]);
      expect(banks?.matchedBy).toBe("as_written");
    }
  });

  it("does not compare a term holding a Greek sigma, whose lowering depends on context", async () => {
    expect(termComparableAsWritten("ΟΔΟΣ")).toBe(false);
    expect(termComparableAsWritten("οδος")).toBe(false);
    expect(termComparableAsWritten("οδός".normalize("NFC"))).toBe(false);
    expect(termComparableAsWritten("cafe")).toBe(true);
    const { server } = await cafeWorld("accent_folded");
    const res = await get(
      server,
      `/v1/search?q=${encodeURIComponent("ΟΔΟΣ")}&match=readable&entity=BankAccount`,
      "key-viewer",
    );
    expect((res.json as RecordSearchAnswer).groups).toEqual([]);
  });
});
