import {
  rbacCheck,
  type PermissionMap,
  type RoleDefinition,
  type RoleName,
} from "@crossengin/auth";
import { principalUserId, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";

import { authPrincipal } from "./handlers.js";
import { PHARMA_ENTITY } from "./pharma-distribution.js";
import {
  PHARMA_LOT_BALANCE_ENTITY,
  rebuildPharmaLotBalances,
  reconcilePharmaLotBalances,
} from "./pharma-lot-balance.js";
import type { EntityStore } from "./store.js";

/**
 * The stored batch balance checked against the derived one, and repaired from it (ADR-0542).
 *
 * `GET /v1/pharma/lot-balances/reconciliation` reads every stored balance of the caller's company
 * and the balance derived from its movements and companion rows, and names each that disagrees and
 * each (batch, warehouse) with stock and no row yet. Authorised as a read of `PharmaLotBalance`.
 *
 * `POST /v1/pharma/lot-balances/rebuild` `{lotId}` rewrites one batch's rows from the derived balance
 * under the batch's lock, in one transaction, and answers what it changed. Authorised as an update of
 * `PharmaLot`: correcting what a batch holds is the act of the people who may correct the batch.
 */
export const PHARMA_LOT_BALANCE_RECONCILE_OPERATION_ID = "pharma.lot_balances.reconcile";
export const PHARMA_LOT_BALANCE_RECONCILE_PATH_SEGMENTS = [
  "v1",
  "pharma",
  "lot-balances",
  "reconciliation",
] as const;
export const PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID = "pharma.lot_balances.rebuild";
export const PHARMA_LOT_BALANCE_REBUILD_PATH_SEGMENTS = [
  "v1",
  "pharma",
  "lot-balances",
  "rebuild",
] as const;

export interface PharmaLotBalanceHandlerContext {
  readonly store: EntityStore;
  readonly permissions: PermissionMap;
  readonly roles: ReadonlyMap<RoleName, RoleDefinition>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  readonly clock?: { now(): Date };
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function allowed(
  ctx: PharmaLotBalanceHandlerContext,
  principal: ResolvedPrincipal | null,
  entity: string,
  operation: "read" | "update",
): boolean {
  return rbacCheck({
    principal: authPrincipal(principal, ctx.principalRoles),
    permissions: ctx.permissions,
    roles: ctx.roles,
    entity,
    operation,
  }).allowed;
}

export function buildPharmaLotBalanceReconcileHandler(
  ctx: PharmaLotBalanceHandlerContext,
): Handler {
  return async ({ principal }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    if (!allowed(ctx, principal, PHARMA_LOT_BALANCE_ENTITY, "read")) {
      return json(403, {
        error: "forbidden",
        detail: "reconciling batch balances needs the right to read them",
      });
    }
    return json(200, await reconcilePharmaLotBalances(ctx.store, tenantId));
  };
}

export function buildPharmaLotBalanceRebuildHandler(ctx: PharmaLotBalanceHandlerContext): Handler {
  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    if (!allowed(ctx, principal, PHARMA_ENTITY.lot, "update")) {
      return json(403, {
        error: "forbidden",
        detail: "rebuilding a batch's balances needs the right to update the batch",
      });
    }
    const lotId = parsedBody?.["lotId"];
    if (typeof lotId !== "string" || lotId.length === 0) {
      return json(400, {
        error: "invalid_request",
        detail: 'the body is {"lotId": "<PharmaLot id>"}',
      });
    }
    const result = await rebuildPharmaLotBalances(ctx.store, tenantId, lotId, {
      updatedBy: principalUserId(principal),
      ...(ctx.clock !== undefined ? { clock: ctx.clock } : {}),
    });
    if (!result.found)
      return json(404, { error: "not_found", detail: "no batch with that id in this company" });
    return json(200, { lotId, rewritten: result.rewritten });
  };
}
