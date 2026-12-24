import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { RoleName } from "@crossengin/auth";
import { describe, expect, it } from "vitest";

import {
  buildAdminSettingsReadHandler,
  buildAdminSettingsUpdateHandler,
  adminSettingsUpdateRefusals,
  parseIfMatch,
  type AdminContext,
} from "./admin-handlers.js";
import { InMemorySettingsStore, settingsRevision } from "./settings.js";
import { InMemoryEntityStore } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

function principal(): ResolvedPrincipal {
  return {
    principalId: "00000000-0000-4000-8000-0000000000ab",
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: ["erp_admin"],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-06-03T12:00:00.000Z",
  };
}

// A save that says nothing about the revision it replaces is refused (ADR-0553), so the helper's
// default is the explicit unconditional `*`; a test about the precondition passes its own headers.
async function put(
  ctx: AdminContext,
  body: Record<string, unknown>,
  headers: Record<string, string> = { "if-match": "*" },
) {
  const out = await buildAdminSettingsUpdateHandler(ctx)({
    request: { headers } as never,
    route: {} as never,
    principal: principal(),
    params: {},
    parsedBody: body,
  });
  if (out.kind !== "json") throw new Error("expected json");
  return {
    status: out.status,
    body: out.body as Record<string, unknown>,
    etag: out.headers?.["etag"] ?? null,
  };
}

async function get(ctx: AdminContext) {
  const out = await buildAdminSettingsReadHandler(ctx)({
    request: { headers: {} } as never,
    route: {} as never,
    principal: principal(),
    params: {},
    parsedBody: null,
  });
  if (out.kind !== "json") throw new Error("expected json");
  return {
    status: out.status,
    body: out.body as Record<string, unknown>,
    etag: out.headers?.["etag"] ?? null,
  };
}

function context(withJurisdictions: boolean) {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  const ctx: AdminContext = {
    settingsStore,
    principalRoles: () => ({ primaryRole: "erp_admin" }),
    adminRoles: new Set<RoleName>(["erp_admin" as RoleName]),
    ...(withJurisdictions ? { taxJurisdictions: { store, entity: "TaxJurisdiction" } } : {}),
  };
  return { store, settingsStore, ctx };
}

describe("PUT /v1/admin/settings checks finance.defaultTaxJurisdiction (ADR-0480, ADR-0432 Q5)", () => {
  it("refuses a code no active jurisdiction carries, and saves nothing", async () => {
    const { ctx, settingsStore } = context(true);
    const r = await put(ctx, { finance: { defaultTaxJurisdiction: "XX" } });
    expect([r.status, r.body["error"]]).toEqual([422, "tax_jurisdiction_unresolved"]);
    expect(String(r.body["detail"])).toContain("'XX'");
    expect((await settingsStore.get(TENANT)).finance?.defaultTaxJurisdiction).toBeUndefined();
  });

  it("saves a code one active jurisdiction carries", async () => {
    const { ctx, store, settingsStore } = context(true);
    await store.create(TENANT, "TaxJurisdiction", { code: "UK", name: "UK", country: "GB" });
    const r = await put(ctx, { finance: { defaultTaxJurisdiction: "UK" } });
    expect(r.status).toBe(200);
    expect((await settingsStore.get(TENANT)).finance?.defaultTaxJurisdiction).toBe("UK");
  });

  it("refuses an inactive jurisdiction and an ambiguous code, as the posting would", async () => {
    const inactive = context(true);
    await inactive.store.create(TENANT, "TaxJurisdiction", {
      code: "UK",
      name: "UK",
      country: "GB",
      is_active: false,
    });
    expect((await put(inactive.ctx, { finance: { defaultTaxJurisdiction: "UK" } })).status).toBe(
      422,
    );
    const twice = context(true);
    await twice.store.create(TENANT, "TaxJurisdiction", { code: "UK", name: "A", country: "GB" });
    await twice.store.create(TENANT, "TaxJurisdiction", { code: "UK", name: "B", country: "GB" });
    expect((await put(twice.ctx, { finance: { defaultTaxJurisdiction: "UK" } })).status).toBe(422);
  });

  it("saves an unset or blank value, and checks nothing when the manifest declares no jurisdiction", async () => {
    const { ctx } = context(true);
    expect((await put(ctx, { finance: {} })).status).toBe(200);
    expect((await put(ctx, { finance: { defaultTaxJurisdiction: "  " } })).status).toBe(200);
    const none = context(false);
    expect((await put(none.ctx, { finance: { defaultTaxJurisdiction: "XX" } })).status).toBe(200);
  });
});

describe("a settings save is conditional on the revision it read (ADR-0546)", () => {
  it("serves the document under an ETag that is its revision", async () => {
    const { ctx, settingsStore } = context(false);
    await settingsStore.put(TENANT, { finance: { arAccountCode: "1100" } });
    const r = await get(ctx);
    expect(r.etag).toBe(`"${settingsRevision({ finance: { arAccountCode: "1100" } })}"`);
  });

  it("refuses a save read before the starter chart filled the account codes, and keeps the codes", async () => {
    const { ctx, settingsStore } = context(false);
    await settingsStore.put(TENANT, { company: { name: "Acme" } });
    const loaded = await get(ctx);
    // The starter chart fills codes between the page's load and its save.
    await settingsStore.fillUnsetFinanceAccountCodes(TENANT, {
      arAccountCode: "1100",
      revenueAccountCode: "4000",
    });
    const r = await put(ctx, { company: { name: "Acme Ltd" } }, { "if-match": loaded.etag! });
    expect([r.status, r.body["error"]]).toEqual([412, "settings_changed"]);
    expect(r.body["currentRevision"]).toBe(settingsRevision(await settingsStore.get(TENANT)));
    const after = await settingsStore.get(TENANT);
    expect(after.finance?.arAccountCode).toBe("1100");
    expect(after.company?.name).toBe("Acme");
  });

  it("writes a save based on the current revision, and answers the new revision", async () => {
    const { ctx, settingsStore } = context(false);
    const loaded = await get(ctx);
    const r = await put(ctx, { company: { name: "Acme" } }, { "if-match": loaded.etag! });
    expect(r.status).toBe(200);
    expect(r.etag).toBe(`"${settingsRevision({ company: { name: "Acme" } })}"`);
    // The second of two saves from one page, conditional on what the first wrote.
    const again = await put(ctx, { company: { name: "Acme 2" } }, { "if-match": r.etag! });
    expect(again.status).toBe(200);
    expect((await settingsStore.get(TENANT)).company?.name).toBe("Acme 2");
  });

  it("lets only one of two administrators who loaded the same revision win", async () => {
    const { ctx, settingsStore } = context(false);
    const loaded = await get(ctx);
    const a = await put(ctx, { finance: { arAccountCode: "1100" } }, { "if-match": loaded.etag! });
    const b = await put(ctx, { company: { name: "B" } }, { "if-match": loaded.etag! });
    expect([a.status, b.status]).toEqual([200, 412]);
    expect((await settingsStore.get(TENANT)).finance?.arAccountCode).toBe("1100");
  });

  it("replaces unconditionally only when the caller says so with If-Match: *", async () => {
    const { ctx, settingsStore } = context(false);
    await settingsStore.put(TENANT, { finance: { arAccountCode: "1100" } });
    const r = await put(ctx, { company: { name: "B" } }, { "If-Match": "*" });
    expect(r.status).toBe(200);
    expect(r.etag).toBe(`"${settingsRevision({ company: { name: "B" } })}"`);
    expect((await settingsStore.get(TENANT)).finance).toBeUndefined();
  });

  it("refuses a malformed If-Match before writing", async () => {
    const { ctx, settingsStore } = context(false);
    const r = await put(ctx, { company: { name: "A" } }, { "if-match": "abc" });
    expect([r.status, r.body["error"]]).toEqual([400, "invalid_if_match"]);
    expect(await settingsStore.get(TENANT)).toEqual({});
  });

  it("never matches a weak tag, since If-Match compares strongly", async () => {
    const { ctx } = context(false);
    const loaded = await get(ctx);
    const r = await put(ctx, { company: { name: "A" } }, { "if-match": `W/${loaded.etag!}` });
    expect(r.status).toBe(412);
  });

  it("parses the header's forms", () => {
    expect(parseIfMatch(null)).toBeNull();
    expect(parseIfMatch(" * ")).toBe("any");
    expect(parseIfMatch('"ab12", "cd34"')).toEqual(["ab12", "cd34"]);
    expect(parseIfMatch('W/"ab12"')).toEqual([]);
    expect(parseIfMatch("ab12")).toBe("malformed");
  });
});

describe("a settings save must say which document it replaces (ADR-0553)", () => {
  it("refuses a PUT with no If-Match with 428 and writes nothing", async () => {
    const { ctx, settingsStore } = context(false);
    await settingsStore.put(TENANT, { finance: { arAccountCode: "1100" } });
    const r = await put(ctx, { company: { name: "A" } }, {});
    expect([r.status, r.body["error"]]).toEqual([428, "if_match_required"]);
    expect(r.etag).toBeNull();
    // The detail names both remedies, so a script author can act on it alone.
    expect(String(r.body["detail"])).toContain("ETag");
    expect(String(r.body["detail"])).toContain('If-Match: "*"');
    expect(await settingsStore.get(TENANT)).toEqual({ finance: { arAccountCode: "1100" } });
  });

  it("refuses the missing header before it looks at the body", async () => {
    const { ctx } = context(false);
    const r = await put(ctx, { bogus: true }, {});
    expect([r.status, r.body["error"]]).toEqual([428, "if_match_required"]);
  });

  it("still answers 401 and 403 before the precondition", async () => {
    const { ctx } = context(false);
    const out = await buildAdminSettingsUpdateHandler({ ...ctx, adminRoles: new Set() })({
      request: { headers: {} } as never,
      route: {} as never,
      principal: principal(),
      params: {},
      parsedBody: {},
    });
    expect(out.kind === "json" ? out.status : null).toBe(403);
  });
});

describe("the settings write refuses a time zone the runtime cannot resolve (ADR-0600)", () => {
  it("answers 422 for an unknown zone and accepts a resolvable one", async () => {
    const { ctx } = context(true);
    const bad = await put(ctx, { defaults: { timezone: "Mars/Olympus" } });
    expect(bad.status).toBe(422);
    expect(bad.body["error"]).toBe("timezone_unresolvable");
    const good = await put(ctx, { defaults: { timezone: "Asia/Dubai" } });
    expect(good.status).toBe(200);
  });
});

describe("the settings write declares what it answers (ADR-0553)", () => {
  it("declares the 428, both 400s and the 412, and the 422 only where jurisdictions are checked", () => {
    const codes = (r: readonly { status: string; code: string }[]) =>
      r.map((x) => `${x.status} ${x.code}`).sort();
    expect(codes(adminSettingsUpdateRefusals({ jurisdictionsChecked: false }))).toEqual([
      "400 invalid_if_match",
      "400 invalid_settings",
      "412 settings_changed",
      "422 timezone_unresolvable",
      "428 if_match_required",
    ]);
    expect(codes(adminSettingsUpdateRefusals({ jurisdictionsChecked: true }))).toContain(
      "422 tax_jurisdiction_unresolved",
    );
  });

  it("names, for every refusal it declares, a code the handler really answers", async () => {
    const { ctx } = context(true);
    const seen = new Map<string, number>();
    const note = (r: { status: number; body: Record<string, unknown> }) =>
      seen.set(String(r.body["error"]), r.status);
    note(await put(ctx, {}, {}));
    note(await put(ctx, {}, { "if-match": "abc" }));
    note(await put(ctx, { bogus: true }));
    note(await put(ctx, {}, { "if-match": '"00"' }));
    note(await put(ctx, { finance: { defaultTaxJurisdiction: "XX" } }));
    note(await put(ctx, { defaults: { timezone: "Mars/Olympus" } }));
    for (const r of adminSettingsUpdateRefusals({ jurisdictionsChecked: true })) {
      expect([r.code, seen.get(r.code)]).toEqual([r.code, Number(r.status)]);
    }
  });
});
