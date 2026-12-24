import type { Operation } from "@crossengin/auth";
import type { Manifest } from "@crossengin/kernel/manifest";
import type { PathSegment, RouteDefinition } from "@crossengin/api-gateway";
import type { Entity } from "@crossengin/types/meta-schema";

import { listConfigForEntity, type ListConfig } from "./list-query.js";
import { operationId, resourceSlug, resourceSlugAlias, routeId } from "./slugs.js";

export type RouteAction = "list" | "read" | "create" | "update" | "delete" | "transition";

export interface TransitionSpec {
  readonly name: string;
  readonly stateField: string;
  readonly toState: string;
  readonly fromStates: readonly string[];
  /**
   * The lifecycle's `initialState`, which is what a stored record with **no** state is in. Required,
   * because the one reader that needs it — the transition handler's from-state check — skipped the
   * check entirely on a non-string state, so a record created with the field unset (which the create
   * guard admits, and which a manifest whose state field is optional with no default produces) could
   * fire any transition from anywhere.
   */
  readonly initialState: string;
}

export interface RouteSpec {
  readonly entity: string;
  readonly action: RouteAction;
  readonly operationId: string;
  readonly method: RouteDefinition["method"];
  readonly pathSegments: readonly PathSegment[];
  readonly authOperation: Operation;
  readonly transition?: TransitionSpec;
  readonly listConfig?: ListConfig;
}

function lit(value: string): PathSegment {
  return { kind: "literal", value };
}

const ID_PARAM: PathSegment = { kind: "parameter", name: "id", pattern: null };

function transitionsForEntity(manifest: Manifest, entityName: string): readonly TransitionSpec[] {
  const out: TransitionSpec[] = [];
  for (const workflow of Object.values(manifest.workflows ?? {})) {
    if (workflow.kind !== "entityLifecycle" || workflow.entity !== entityName) continue;
    for (const t of workflow.transitions) {
      out.push({
        name: t.name,
        stateField: workflow.stateField,
        toState: t.to,
        fromStates: Array.isArray(t.from) ? [...t.from] : [t.from],
        initialState: workflow.initialState,
      });
    }
  }
  return out;
}

export function entityRouteSpecs(
  entity: Entity,
  transitions: readonly TransitionSpec[],
  listConfig?: ListConfig,
): readonly RouteSpec[] {
  const slug = resourceSlug(entity.name);
  const collection = [lit("v1"), lit(slug)];
  const item = [...collection, ID_PARAM];
  const specs: RouteSpec[] = [
    {
      entity: entity.name,
      action: "list",
      operationId: operationId(entity.name, "list"),
      method: "GET",
      pathSegments: collection,
      authOperation: "list",
      ...(listConfig !== undefined ? { listConfig } : {}),
    },
    {
      entity: entity.name,
      action: "create",
      operationId: operationId(entity.name, "create"),
      method: "POST",
      pathSegments: collection,
      authOperation: "create",
    },
    {
      entity: entity.name,
      action: "read",
      operationId: operationId(entity.name, "read"),
      method: "GET",
      pathSegments: item,
      authOperation: "read",
    },
    {
      entity: entity.name,
      action: "update",
      operationId: operationId(entity.name, "update"),
      method: "PATCH",
      pathSegments: item,
      authOperation: "update",
    },
    {
      entity: entity.name,
      action: "delete",
      operationId: operationId(entity.name, "delete"),
      method: "DELETE",
      pathSegments: item,
      authOperation: "delete",
    },
  ];
  for (const t of transitions) {
    specs.push({
      entity: entity.name,
      action: "transition",
      operationId: operationId(entity.name, t.name),
      method: "POST",
      pathSegments: [...item, lit(t.name)],
      authOperation: { kind: "transition", name: t.name },
      transition: t,
    });
  }
  return specs;
}

export function manifestRouteSpecs(manifest: Manifest): readonly RouteSpec[] {
  const specs: RouteSpec[] = [];
  for (const entity of manifest.entities ?? []) {
    specs.push(
      ...entityRouteSpecs(
        entity,
        transitionsForEntity(manifest, entity.name),
        listConfigForEntity(manifest, entity.name),
      ),
    );
  }
  return specs;
}

export function routeFromSpec(spec: RouteSpec): RouteDefinition {
  return {
    id: routeId(spec.operationId),
    operationId: spec.operationId,
    method: spec.method,
    pathSegments: [...spec.pathSegments],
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

/**
 * When the pre-ADR-0546 collection spellings became deprecated aliases. Fixed rather than "now",
 * because a route's declaration must not change with the clock: two compiles of one manifest are
 * the same registry.
 */
export const SLUG_ALIAS_DEPRECATED_SINCE = "2026-12-18T00:00:00.000Z";

/**
 * A route serving an operation at a deprecated spelling of its path (ADR-0546). Declared by the
 * route itself, not by a list beside it: an alias is deprecated and names **its own** operation as
 * its successor, because it is the same operation — one handler, one authorization decision, one
 * redaction spec, one audit row — reached at the canonical path's old spelling. No other route in
 * the workspace names itself as its successor, so the predicate cannot match anything else.
 */
export function isPathAliasRoute(route: RouteDefinition): boolean {
  return route.isDeprecated && route.successorOperationId === route.operationId;
}

/**
 * The canonical collection slug → its legacy alias, for every entity in `entityNames` whose legacy
 * spelling differs and is not some **other** entity's canonical slug. The second clause is what keeps
 * an alias from shadowing a real collection: the alias would be registered after the canonical
 * routes and so would never match, but its OpenAPI path would collide with the real one.
 */
export function slugAliasMap(entityNames: Iterable<string>): ReadonlyMap<string, string> {
  const names = [...entityNames];
  const canonical = new Set(names.map(resourceSlug));
  const out = new Map<string, string>();
  for (const name of names) {
    const alias = resourceSlugAlias(name);
    if (alias !== null && !canonical.has(alias)) out.set(resourceSlug(name), alias);
  }
  return out;
}

/**
 * The deprecated alias routes for `routes` (ADR-0546): every combination of the slug positions named
 * in `slugPositions` spelled the old way, except the all-canonical one. An entity route has its
 * collection at index 1 (`v1/<slug>/…`); an association route has its owner at 1 and its related
 * collection at 3 (`v1/<owner>/{id}/<related>/…`). By position and never by value, because a
 * transition name sits at index 3 of an entity route and must not be rewritten if it happens to
 * spell a slug.
 */
export function slugAliasRoutes(
  routes: readonly RouteDefinition[],
  aliasBySlug: ReadonlyMap<string, string>,
  slugPositions: readonly number[],
): readonly RouteDefinition[] {
  const out: RouteDefinition[] = [];
  for (const route of routes) {
    const options = slugPositions.map((i) => {
      const seg = route.pathSegments[i];
      const alias = seg?.kind === "literal" ? aliasBySlug.get(seg.value) : undefined;
      return alias === undefined ? null : { i, alias };
    });
    const live = options.filter((o): o is { i: number; alias: string } => o !== null);
    for (let mask = 1; mask < 1 << live.length; mask += 1) {
      const segments = [...route.pathSegments];
      const spelled: string[] = [];
      live.forEach((o, bit) => {
        if ((mask & (1 << bit)) === 0) return;
        segments[o.i] = { kind: "literal", value: o.alias };
        spelled.push(o.alias);
      });
      out.push({
        ...route,
        id: routeId(`${route.operationId}.via.${spelled.join(".")}`),
        pathSegments: segments,
        isDeprecated: true,
        deprecatedSince: SLUG_ALIAS_DEPRECATED_SINCE,
        sunsetAt: null,
        successorOperationId: route.operationId,
      });
    }
  }
  return out;
}
