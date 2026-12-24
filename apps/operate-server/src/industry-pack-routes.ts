import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute, OpenApiRouteRefusal } from "@crossengin/operate-runtime";
import { z } from "zod";

import type { IndustryPackChangeResult, IndustryPackService } from "./industry-pack-service.js";
import {
  INDUSTRY_PACK_REFUSALS,
  INDUSTRY_PACK_STATUS_SERVES_PACK,
  contributedEntities,
  type IndustryPackAssignment,
  type IndustryPackCatalog,
} from "./industry-packs.js";

/**
 * The industry-pack routes (ADR-0523): the catalog and a company's assignment for a platform
 * operator, and a company's own pack for its administrators.
 *
 * The operator routes are under the platform-admin grant, the one that creates and suspends tenants,
 * because assigning a pack changes what a company is served and sold. The company's own route is a
 * read under the tenant-settings grant (`--admin-role`), on the company's own credential: a company is
 * told what it has and does not choose it here — billing or an operator does.
 */

export interface IndustryPackRoutesContext {
  readonly service: IndustryPackService;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Platform operators: the `--platform-admin-role` set. Fail-closed: empty ⇒ nobody. */
  readonly operatorRoles: ReadonlySet<string>;
  /** Who may read their own company's pack: the `--admin-role` set. */
  readonly tenantAdminRoles: ReadonlySet<string>;
}

// Unanchored: `InMemoryRouteRegistry` splices a segment's pattern into the middle of the path regex
// (`^/v1/…/(<pattern>)/industry-pack/?$`), so an anchored one matches no path at all — measured live,
// every tenant route answered 404 "no route" while the handler tests passed.
const UUID_PATTERN = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const UUID_RE = new RegExp(`^${UUID_PATTERN}$`);

const AssignBody = z
  .object({ pack: z.string().min(1).max(63), reason: z.string().trim().min(1).max(500) })
  .strict();
const RemoveBody = z.object({ reason: z.string().trim().min(1).max(500) }).strict();

/** The refusals these routes declare in the API description; only 403 and 503 are declarable. */
export const INDUSTRY_PACK_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "503",
    code: "industry_pack_storage_unavailable",
    sentence:
      "The company's records could not be prepared for the change, so nothing was changed; the server log names the cause.",
  },
  {
    status: "503",
    code: "tenant_schema_owner_unset",
    sentence:
      "This deployment has no role that may create a company's own schema (TENANT_SCHEMA_OWNER), so nothing was changed.",
  },
  {
    status: "503",
    code: "industry_pack_storage_not_permitted",
    sentence:
      "The database refused a privilege the change needs, so nothing was changed; the server log names it under the request id.",
  },
];

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function rolesOf(
  ctx: IndustryPackRoutesContext,
  principal: ResolvedPrincipal | null,
): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

function guard(
  ctx: IndustryPackRoutesContext,
  principal: ResolvedPrincipal | null,
  roles: ReadonlySet<string>,
  what: string,
): HandlerOutput | null {
  if (principal === null) return json(401, { error: "authentication_required" });
  if (!rolesOf(ctx, principal).some((r) => roles.has(r))) {
    return json(403, {
      error: "forbidden",
      detail: `${what} needs a role this deployment grants it to`,
    });
  }
  return null;
}

function catalogView(catalog: IndustryPackCatalog): Record<string, unknown> {
  return {
    deployment: catalog.deploymentSlug,
    packs: [...catalog.packs.values()].map((p) => ({
      pack: p.alias,
      slug: p.slug,
      addedEntities: p.addedEntities,
      overriddenEntities: p.overriddenEntities,
      addedRoles: p.addedRoles,
    })),
    unassignable: catalog.unassignable.map((p) => ({
      pack: p.alias,
      slug: p.slug,
      reason: p.reason,
    })),
  };
}

/** The assignment plus what it means for what the company is served. */
export function assignmentView(
  catalog: IndustryPackCatalog,
  assignment: IndustryPackAssignment | null,
): Record<string, unknown> {
  if (assignment === null) {
    return {
      assignment: null,
      served: { pack: null, slug: catalog.deploymentSlug, readOnlyEntities: [] },
    };
  }
  const pack = catalog.packs.get(assignment.pack);
  const serves = INDUSTRY_PACK_STATUS_SERVES_PACK[assignment.status];
  return {
    assignment,
    served: {
      pack: serves ? assignment.pack : null,
      slug: serves && pack !== undefined ? pack.slug : catalog.deploymentSlug,
      readOnlyEntities:
        assignment.status === "lapsed" && pack !== undefined
          ? [...contributedEntities(pack)].sort()
          : [],
      ...(serves && pack === undefined ? { unservable: true } : {}),
    },
  };
}

function resultOutput(
  catalog: IndustryPackCatalog,
  result: IndustryPackChangeResult,
  requestId: string,
): HandlerOutput {
  if (result.kind === "refused") {
    // A refusal carrying a cause names it in the log under the id the caller holds in `x-request-id`
    // (ADR-0474's shape, ADR-0547) and never in the body: the cause names tables and roles.
    if (result.cause !== undefined) {
      console.error(`[industry-pack] ${requestId} ${result.error}: ${result.cause}`);
    }
    return json(INDUSTRY_PACK_REFUSALS[result.error], {
      error: result.error,
      detail: result.detail,
      ...(result.held !== undefined ? { held: result.held } : {}),
    });
  }
  if (result.kind === "unchanged") {
    return json(200, { outcome: result.outcome, ...assignmentView(catalog, result.assignment) });
  }
  return json(200, {
    outcome: result.outcome,
    ...assignmentView(catalog, result.assignment),
    held: result.held,
    relocated: result.relocated,
  });
}

function tenantIdParam(params: Readonly<Record<string, string>>): string | null {
  const id = params["id"] ?? "";
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}

function invalid(error: z.ZodError): HandlerOutput {
  return json(400, {
    error: "invalid_request",
    detail: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
  });
}

export function buildIndustryPackRoutes(
  ctx: IndustryPackRoutesContext,
): readonly ExtraGatewayRoute[] {
  const catalog = ctx.service.catalog;

  const list: Handler = ({ principal }) => {
    const denial = guard(ctx, principal, ctx.operatorRoles, "reading the industry-pack catalog");
    return Promise.resolve(denial ?? json(200, catalogView(catalog)));
  };

  const get: Handler = async ({ principal, params }) => {
    const denial = guard(ctx, principal, ctx.operatorRoles, "reading a company's industry pack");
    if (denial !== null) return denial;
    const tenantId = tenantIdParam(params);
    if (tenantId === null)
      return json(400, { error: "invalid_request", detail: "id must be a uuid" });
    return json(200, assignmentView(catalog, await ctx.service.current(tenantId)));
  };

  const assign: Handler = async ({ request, principal, params, parsedBody }) => {
    const denial = guard(ctx, principal, ctx.operatorRoles, "assigning an industry pack");
    if (denial !== null) return denial;
    const person = principalUserId(principal);
    if (person === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail: "an operator change must name the person making it",
      });
    }
    const tenantId = tenantIdParam(params);
    if (tenantId === null)
      return json(400, { error: "invalid_request", detail: "id must be a uuid" });
    const body = AssignBody.safeParse(parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    const result = await ctx.service.assign(tenantId, body.data.pack, {
      source: "operator",
      personId: person,
      reason: body.data.reason,
    });
    return resultOutput(catalog, result, request.id);
  };

  const remove: Handler = async ({ request, principal, params, parsedBody }) => {
    const denial = guard(ctx, principal, ctx.operatorRoles, "removing an industry pack");
    if (denial !== null) return denial;
    const person = principalUserId(principal);
    if (person === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail: "an operator change must name the person making it",
      });
    }
    const tenantId = tenantIdParam(params);
    if (tenantId === null)
      return json(400, { error: "invalid_request", detail: "id must be a uuid" });
    const body = RemoveBody.safeParse(parsedBody ?? {});
    if (!body.success) return invalid(body.error);
    return resultOutput(
      catalog,
      await ctx.service.remove(tenantId, {
        source: "operator",
        personId: person,
        reason: body.data.reason,
      }),
      request.id,
    );
  };

  const own: Handler = async ({ principal }) => {
    const denial = guard(
      ctx,
      principal,
      ctx.tenantAdminRoles,
      "reading this company's industry pack",
    );
    if (denial !== null) return denial;
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const view = assignmentView(catalog, await ctx.service.current(tenantId));
    const assignment = view["assignment"] as IndustryPackAssignment | null;
    // The company's own view omits who changed it: the operator's person id is the platform's record.
    return json(200, {
      ...view,
      assignment:
        assignment === null
          ? null
          : {
              pack: assignment.pack,
              status: assignment.status,
              source: assignment.source,
              updatedAt: assignment.updatedAt,
            },
    });
  };

  const tenantSegments = [
    "v1",
    "platform",
    "tenants",
    { param: "id", pattern: UUID_PATTERN },
    "industry-pack",
  ] as const;
  return [
    {
      route: route("platform.industry_packs.list", "GET", ["v1", "platform", "industry-packs"]),
      handler: list,
    },
    { route: route("platform.tenants.industry_pack.get", "GET", tenantSegments), handler: get },
    {
      route: route("platform.tenants.industry_pack.assign", "PUT", tenantSegments),
      handler: assign,
      refusals: INDUSTRY_PACK_ROUTE_REFUSALS,
    },
    {
      route: route("platform.tenants.industry_pack.remove", "POST", [...tenantSegments, "remove"]),
      handler: remove,
      refusals: INDUSTRY_PACK_ROUTE_REFUSALS,
    },
    {
      route: route("admin.industry_pack.get", "GET", ["v1", "admin", "industry-pack"]),
      handler: own,
    },
  ];
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { readonly param: string; readonly pattern?: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: s.pattern ?? null },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}
