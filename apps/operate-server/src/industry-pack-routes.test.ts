import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import {
  HandlerRegistry,
  InMemoryRouteRegistry,
  type HandlerInput,
  type HandlerOutput,
} from "@crossengin/api-gateway-runtime";
import type { RouteSpec } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { INDUSTRY_PACK_LAPSED_ERROR, applyLapsedPackGate } from "./industry-pack-gate.js";
import { buildIndustryPackRoutes } from "./industry-pack-routes.js";
import type { IndustryPackChangeResult, IndustryPackService } from "./industry-pack-service.js";
import { buildIndustryPackCatalog, type IndustryPackAssignment } from "./industry-packs.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
} from "./manifest-source.js";

const TENANT = "44444444-4444-4444-8444-444444444444";
const OPERATOR = "55555555-5555-4555-8555-555555555555";

function principal(
  role: string,
  kind: ResolvedPrincipal["principalKind"] = "user",
): ResolvedPrincipal {
  return {
    principalId: OPERATOR,
    principalKind: kind,
    tenantId: TENANT,
    grantedScopes: [role],
  } as unknown as ResolvedPrincipal;
}

async function routes(opts: { current?: IndustryPackAssignment | null } = {}) {
  const catalog = await buildIndustryPackCatalog({
    deploymentManifest: await loadBuiltinPack("erp-core"),
    aliases: BUILTIN_PACK_NAMES,
    slugOf: builtinPackSlug,
    ancestryOf: builtinPackAncestry,
    load: loadBuiltinPack,
  });
  const calls: { op: string; tenantId: string; args: unknown[] }[] = [];
  const service: IndustryPackService = {
    catalog,
    current: async () => opts.current ?? null,
    assign: async (tenantId, pack, actor): Promise<IndustryPackChangeResult> => {
      calls.push({ op: "assign", tenantId, args: [pack, actor] });
      return pack === "erp-retail"
        ? {
            kind: "changed",
            outcome: "assigned",
            assignment: {
              tenantId,
              pack,
              status: "active",
              source: actor.source,
              changedBy: actor.personId,
              reason: actor.reason,
              assignedAt: "2026-12-16T00:00:00.000Z",
              updatedAt: "2026-12-16T00:00:00.000Z",
              revision: 1,
            },
            relocated: null,
            held: {},
          }
        : pack === "erp-pharma"
          ? {
              kind: "refused",
              error: "tenant_schema_owner_unset",
              detail: "set TENANT_SCHEMA_OWNER=crossengin_tenant_schemas; nothing was changed",
              cause: "Error sqlstate=42501 (permission denied for database crossengin)",
            }
          : {
              kind: "refused",
              error: "industry_pack_replaces_held_records",
              detail: "held",
              held: { SalesOrder: 2 },
            };
    },
    remove: async (tenantId, actor) => {
      calls.push({ op: "remove", tenantId, args: [actor] });
      return { kind: "unchanged", outcome: "not_assigned", assignment: null };
    },
  };
  const built = buildIndustryPackRoutes({
    service,
    principalRoles: (p) => ({ primaryRole: (p?.grantedScopes[0] ?? "anonymous") as never }),
    operatorRoles: new Set(["platform_admin"]),
    tenantAdminRoles: new Set(["erp_admin"]),
  });
  const byOp = new Map(built.map((r) => [r.route.operationId, r] as const));
  const call = async (op: string, input: Partial<HandlerInput>): Promise<HandlerOutput> => {
    const r = byOp.get(op);
    if (r === undefined) throw new Error(`no route ${op}`);
    return r.handler({
      request: { id: "req_test0547" },
      params: {},
      parsedBody: null,
      principal: null,
      ...input,
    } as HandlerInput);
  };
  return { built, call, calls };
}

describe("industry-pack routes", () => {
  it("mounts five routes, declaring the storage refusal on the two that write", async () => {
    const { built } = await routes();
    expect(built.map((r) => `${r.route.method} ${r.route.operationId}`)).toEqual([
      "GET platform.industry_packs.list",
      "GET platform.tenants.industry_pack.get",
      "PUT platform.tenants.industry_pack.assign",
      "POST platform.tenants.industry_pack.remove",
      "GET admin.industry_pack.get",
    ]);
    expect(built.filter((r) => r.refusals !== undefined).map((r) => r.route.operationId)).toEqual([
      "platform.tenants.industry_pack.assign",
      "platform.tenants.industry_pack.remove",
    ]);
  });

  it("resolves every route through the gateway's own registry, tenant id included", async () => {
    // The handler tests above call handlers directly, which is how an anchored segment pattern
    // (`^…$` spliced mid-regex) shipped matching no path; this asks the registry the gateway asks.
    const { built } = await routes();
    const registry = new InMemoryRouteRegistry();
    for (const r of built) registry.register(r.route);
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const look = (method: "GET" | "PUT" | "POST", path: string): string | null =>
      registry.lookup({ method, path, apiVersion: "v1" })?.route.operationId ?? null;
    expect(look("GET", "/v1/platform/industry-packs")).toBe("platform.industry_packs.list");
    expect(look("GET", `/v1/platform/tenants/${id}/industry-pack`)).toBe(
      "platform.tenants.industry_pack.get",
    );
    expect(look("PUT", `/v1/platform/tenants/${id}/industry-pack`)).toBe(
      "platform.tenants.industry_pack.assign",
    );
    expect(look("POST", `/v1/platform/tenants/${id}/industry-pack/remove`)).toBe(
      "platform.tenants.industry_pack.remove",
    );
    expect(look("GET", "/v1/platform/tenants/not-a-uuid/industry-pack")).toBeNull();
    expect(
      registry.lookup({
        method: "GET",
        path: `/v1/platform/tenants/${id}/industry-pack`,
        apiVersion: "v1",
      })?.params,
    ).toEqual({ id });
  });

  it("refuses an anonymous caller and one without the operator grant", async () => {
    const { call } = await routes();
    expect(await call("platform.industry_packs.list", {})).toMatchObject({ status: 401 });
    expect(
      await call("platform.industry_packs.list", { principal: principal("erp_admin") }),
    ).toMatchObject({ status: 403 });
    const ok = await call("platform.industry_packs.list", {
      principal: principal("platform_admin"),
    });
    expect(ok).toMatchObject({ status: 200 });
  });

  it("assigns as the operator, naming the person, and maps a refusal to its status with what is held", async () => {
    const { call, calls } = await routes();
    const ok = await call("platform.tenants.industry_pack.assign", {
      principal: principal("platform_admin"),
      params: { id: TENANT },
      parsedBody: { pack: "erp-retail", reason: "sold" },
    });
    expect(ok).toMatchObject({
      status: 200,
      body: { outcome: "assigned", served: { pack: "erp-retail", slug: "operate-erp/retail" } },
    });
    expect(calls[0]?.args[1]).toEqual({ source: "operator", personId: OPERATOR, reason: "sold" });
    const refused = await call("platform.tenants.industry_pack.assign", {
      principal: principal("platform_admin"),
      params: { id: TENANT },
      parsedBody: { pack: "erp-construction", reason: "sold" },
    });
    expect(refused).toMatchObject({
      status: 409,
      body: { error: "industry_pack_replaces_held_records", held: { SalesOrder: 2 } },
    });
  });

  // ADR-0547: a refusal carrying a cause (a withheld privilege) logs it under the request id the caller
  // holds and keeps it out of the body, which names the remedy only.
  it("logs a refusal's cause under the request id and answers the remedy without it", async () => {
    const { call } = await routes();
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      const refused = await call("platform.tenants.industry_pack.assign", {
        principal: principal("platform_admin"),
        params: { id: TENANT },
        parsedBody: { pack: "erp-pharma", reason: "sold" },
      });
      expect(refused).toMatchObject({ status: 503, body: { error: "tenant_schema_owner_unset" } });
      expect(JSON.stringify(refused)).not.toContain("permission denied");
      expect(logged).toEqual([
        "[industry-pack] req_test0547 tenant_schema_owner_unset: Error sqlstate=42501 (permission denied for database crossengin)",
      ]);
    } finally {
      console.error = original;
    }
  });

  it("declares both privilege refusals on the two routes that write", async () => {
    const { built } = await routes();
    for (const r of built.filter((x) => x.refusals !== undefined)) {
      expect(r.refusals?.map((x) => `${x.status} ${x.code}`)).toEqual([
        "503 industry_pack_storage_unavailable",
        "503 tenant_schema_owner_unset",
        "503 industry_pack_storage_not_permitted",
      ]);
    }
  });

  it("refuses a malformed body, a non-uuid id and a credential naming no person", async () => {
    const { call } = await routes();
    const p = principal("platform_admin");
    expect(
      await call("platform.tenants.industry_pack.assign", {
        principal: p,
        params: { id: TENANT },
        parsedBody: { pack: "erp-retail" },
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await call("platform.tenants.industry_pack.get", { principal: p, params: { id: "nope" } }),
    ).toMatchObject({ status: 400 });
    expect(
      await call("platform.tenants.industry_pack.remove", {
        principal: principal("platform_admin", "service_account"),
        params: { id: TENANT },
        parsedBody: { reason: "lapsed" },
      }),
    ).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
  });

  it("shows a company its own pack under the tenant-admin grant, without who changed it", async () => {
    const { call } = await routes({
      current: {
        tenantId: TENANT,
        pack: "erp-retail",
        status: "lapsed",
        source: "billing",
        changedBy: null,
        reason: "stripe",
        assignedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
        revision: 2,
      },
    });
    expect(
      await call("admin.industry_pack.get", { principal: principal("platform_admin") }),
    ).toMatchObject({ status: 403 });
    const own = await call("admin.industry_pack.get", { principal: principal("erp_admin") });
    expect(own).toMatchObject({
      status: 200,
      body: {
        assignment: { pack: "erp-retail", status: "lapsed", source: "billing" },
        served: {
          pack: "erp-retail",
          readOnlyEntities: ["OrderLine", "Product", "SalesOrder", "Store"],
        },
      },
    });
    expect(
      (own as { body: { assignment: Record<string, unknown> } }).body.assignment,
    ).not.toHaveProperty("changedBy");
  });
});

describe("applyLapsedPackGate", () => {
  const specs = [
    { operationId: "product.list", entity: "Product", action: "list" },
    { operationId: "product.create", entity: "Product", action: "create" },
    { operationId: "product.transition.archive", entity: "Product", action: "transition" },
    { operationId: "account.create", entity: "Account", action: "create" },
  ] as unknown as RouteSpec[];

  it("refuses writes to the lapsed pack's entities and leaves reads and other entities alone", async () => {
    const registry = new HandlerRegistry();
    for (const s of specs)
      registry.register(s.operationId, async () => ({
        kind: "json",
        status: 200,
        body: { op: s.operationId },
      }));
    const gated = applyLapsedPackGate(registry, specs, {
      entities: new Set(["Product"]),
      pack: "erp-retail",
    });
    expect([...gated].sort()).toEqual(["product.create", "product.transition.archive"]);
    const refused = await registry.resolve("product.create")?.({} as HandlerInput);
    expect(refused).toMatchObject({
      status: 409,
      body: { error: INDUSTRY_PACK_LAPSED_ERROR, entity: "Product", pack: "erp-retail" },
    });
    expect(await registry.resolve("product.list")?.({} as HandlerInput)).toMatchObject({
      status: 200,
    });
    expect(await registry.resolve("account.create")?.({} as HandlerInput)).toMatchObject({
      status: 200,
    });
  });

  it("wraps nothing when no entity is read-only", () => {
    const registry = new HandlerRegistry();
    expect(
      applyLapsedPackGate(registry, specs, { entities: new Set(), pack: "erp-retail" }).size,
    ).toBe(0);
  });
});
