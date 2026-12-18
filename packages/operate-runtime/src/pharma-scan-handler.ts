import { rbacCheck, type PermissionMap, type RoleDefinition, type RoleName } from "@crossengin/auth";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";

import { normaliseGtin, parseGs1 } from "./gs1.js";
import { authPrincipal } from "./handlers.js";
import { PHARMA_ENTITY } from "./pharma-distribution.js";
import type { EntityRecord, EntityStore } from "./store.js";

/**
 * `POST /v1/pharma/scan` (ADR-0533): a scanned GS1 DataMatrix, read into what a receipt needs.
 *
 * The body is `{code}` — the scanner's output, raw (FNC1 as the group separator, `\x1d`) or the
 * human-readable `(01)…(17)…(10)…(21)…` form. The answer names the product the GTIN belongs to, the
 * batch the batch number names when it is registered, and a `receipt` object holding exactly the
 * fields a `StockMovement` of that pack takes, ready to post. It writes nothing: a scan is a reading,
 * and the movement is the person's own write, through every guard.
 *
 * Authorised like a read of `PharmaProduct`, because what it discloses is the product and batch
 * records a reader of those entities may already list.
 */
export const PHARMA_SCAN_OPERATION_ID = "pharma.scan";
export const PHARMA_SCAN_PATH_SEGMENTS = ["v1", "pharma", "scan"] as const;

export interface PharmaScanHandlerContext {
  readonly store: EntityStore;
  readonly permissions: PermissionMap;
  readonly roles: ReadonlyMap<RoleName, RoleDefinition>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /**
   * Whether the manifest has pack serialisation (ADR-0543): the answer then names the scanned pack
   * when it is on record, so a scanner can pick or return it by id.
   */
  readonly serials?: boolean;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

async function first(store: EntityStore, tenantId: string, entity: string, filters: { field: string; value: string }[]): Promise<EntityRecord | null> {
  const page = await store.listPage(tenantId, entity, {
    limit: 1,
    cursor: null,
    sort: [],
    filters: filters.map((f) => ({ field: f.field, op: "eq" as const, value: f.value })),
  });
  return page.records[0] ?? null;
}

export function buildPharmaScanHandler(ctx: PharmaScanHandlerContext): Handler {
  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null) return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const decision = rbacCheck({
      principal: authPrincipal(principal, ctx.principalRoles),
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity: PHARMA_ENTITY.product,
      operation: "read",
    });
    if (!decision.allowed) return json(403, { error: "forbidden", detail: "reading a scan needs the right to read pharmaceutical products" });
    const code = (parsedBody as { code?: unknown } | null)?.code;
    if (typeof code !== "string") return json(400, { error: "invalid_request", detail: "the body is {\"code\": \"<scanned GS1 string>\"}" });
    const parsed = parseGs1(code);
    if (!parsed.ok) return json(422, { error: parsed.refusal, detail: parsed.detail });
    const e = parsed.element;
    const product = e.gtin === null ? null : await first(ctx.store, tenantId, PHARMA_ENTITY.product, [{ field: "gtin", value: normaliseGtin(e.gtin) }]);
    const lot =
      product === null || e.batch === null
        ? null
        : await first(ctx.store, tenantId, PHARMA_ENTITY.lot, [
            { field: "pharma_product_id", value: String(product["id"]) },
            { field: "lot_number", value: e.batch },
          ]);
    const pack =
      ctx.serials === true && product !== null && e.serial !== null
        ? await first(ctx.store, tenantId, "PackSerial", [
            { field: "pharma_product_id", value: String(product["id"]) },
            { field: "serial_number", value: e.serial },
          ])
        : null;
    const rawExpiry = lot?.["expires_on"];
    const lotExpiry = typeof rawExpiry === "string" && rawExpiry.length >= 10 ? rawExpiry.slice(0, 10) : null;
    return json(200, {
      parsed: e,
      product: product === null ? null : { id: product["id"], itemId: product["item_id"], trackingLevel: product["tracking_level"] },
      lot: lot === null ? null : { id: lot["id"], lotNumber: lot["lot_number"], expiresOn: lotExpiry, qaStatus: lot["qa_status"] },
      ...(ctx.serials === true
        ? { pack: pack === null ? null : { id: pack["id"], status: pack["status"], pharmaLotId: pack["pharma_lot_id"], warehouseId: pack["warehouse_id"] ?? null } }
        : {}),
      // What the scan disagrees with, said rather than silently resolved: the printed expiry is the
      // pack's, the registered one is what every movement is held to.
      warnings: [
        ...(e.expiryDayDefaulted ? ["expiry_day_unspecified"] : []),
        ...(e.gtin !== null && product === null ? ["product_unknown"] : []),
        ...(product !== null && e.batch !== null && lot === null ? ["lot_unregistered"] : []),
        ...(lotExpiry !== null && e.expiry !== null && lotExpiry !== e.expiry ? ["expiry_differs_from_registered_lot"] : []),
      ],
      receipt:
        product === null
          ? null
          : {
              item_id: product["item_id"],
              movement_type: "receipt",
              lot_number: e.batch,
              expiry_date: lotExpiry ?? e.expiry,
              ...(e.serial !== null ? { serial_numbers: [e.serial] } : {}),
            },
    });
  };
}
