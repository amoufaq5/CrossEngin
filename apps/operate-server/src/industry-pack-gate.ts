import type { HandlerOutput, HandlerRegistry } from "@crossengin/api-gateway-runtime";
import type { RouteAction, RouteSpec } from "@crossengin/operate-runtime";

/**
 * Read-only retention for a lapsed industry pack (ADR-0523).
 *
 * When a company's pack is removed while it still holds records of the entities the pack contributed,
 * the company keeps being served the pack so those records stay readable, and this gate refuses every
 * write to them. The records are neither destroyed nor hidden: destroying is the loss the removal must
 * not cause, and hiding a *redefined* entity would leave the deployment's own definition serving rows
 * written under the pack's, which is a wrong answer rather than a hidden one.
 */
export const INDUSTRY_PACK_LAPSED_ERROR = "industry_pack_lapsed";

/** Which route actions write. A total map, so a seventh action has to say. */
export const ROUTE_ACTION_WRITES: Readonly<Record<RouteAction, boolean>> = {
  list: false,
  read: false,
  create: true,
  update: true,
  delete: true,
  transition: true,
};

export interface LapsedPackGateOptions {
  /** The entities whose writes are refused. */
  readonly entities: ReadonlySet<string>;
  /** The lapsed pack's alias, named in the refusal. */
  readonly pack: string;
}

function lapsedRefusal(entity: string, pack: string): HandlerOutput {
  return {
    kind: "json",
    status: 409,
    body: {
      error: INDUSTRY_PACK_LAPSED_ERROR,
      detail:
        `${entity} belongs to the '${pack}' industry pack, which this company no longer has; its records are kept ` +
        "and can be read but not changed until the pack is assigned again",
      entity,
      pack,
    },
  };
}

/**
 * Wraps every write handler on `opts.entities`. Answers the operation ids it wrapped. Applied to the
 * registry after every registration, the way the tenant-status gate is, so it is total over the
 * manifest's routes rather than over the ones somebody remembered.
 */
export function applyLapsedPackGate(
  registry: HandlerRegistry,
  routeSpecs: readonly RouteSpec[],
  opts: LapsedPackGateOptions,
): ReadonlySet<string> {
  const wrapped = new Set<string>();
  if (opts.entities.size === 0) return wrapped;
  for (const spec of routeSpecs) {
    if (!opts.entities.has(spec.entity) || !ROUTE_ACTION_WRITES[spec.action]) continue;
    const handler = registry.resolve(spec.operationId);
    if (handler === null) continue;
    const entity = spec.entity;
    registry.register(spec.operationId, () => Promise.resolve(lapsedRefusal(entity, opts.pack)));
    wrapped.add(spec.operationId);
  }
  return wrapped;
}
