import {
  rbacCheck,
  type PermissionMap,
  type RoleDefinition,
  type RoleName,
} from "@crossengin/auth";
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
  /**
   * Whether the manifest has logistic units (ADR-0549): a scanned SSCC (AI 00) is then answered with
   * the case or pallet on record and what it holds, so a scanner at the dock loads it by id.
   */
  readonly aggregation?: boolean;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

async function first(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: { field: string; value: string }[],
): Promise<EntityRecord | null> {
  const page = await store.listPage(tenantId, entity, {
    limit: 1,
    cursor: null,
    sort: [],
    filters: filters.map((f) => ({ field: f.field, op: "eq" as const, value: f.value })),
  });
  return page.records[0] ?? null;
}

/** How many rows name one value, paged to the end (a pallet's count is a fact, not a prefix). */
async function count(
  store: EntityStore,
  tenantId: string,
  entity: string,
  field: string,
  value: string,
): Promise<number> {
  let n = 0;
  let cursor: string | null = null;
  for (let pages = 0; pages < 200; pages++) {
    const page = await store.listPage(tenantId, entity, {
      limit: 200,
      cursor,
      sort: [],
      filters: [{ field, op: "eq", value }],
    });
    n += page.records.length;
    if (page.nextCursor === null || page.nextCursor === cursor) return n;
    cursor = page.nextCursor;
  }
  return n;
}

export function buildPharmaScanHandler(ctx: PharmaScanHandlerContext): Handler {
  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const decision = rbacCheck({
      principal: authPrincipal(principal, ctx.principalRoles),
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity: PHARMA_ENTITY.product,
      operation: "read",
    });
    if (!decision.allowed)
      return json(403, {
        error: "forbidden",
        detail: "reading a scan needs the right to read pharmaceutical products",
      });
    const code = (parsedBody as { code?: unknown } | null)?.code;
    if (typeof code !== "string")
      return json(400, {
        error: "invalid_request",
        detail: 'the body is {"code": "<scanned GS1 string>"}',
      });
    const parsed = parseGs1(code);
    if (!parsed.ok) return json(422, { error: parsed.refusal, detail: parsed.detail });
    const e = parsed.element;
    const product =
      e.gtin === null
        ? null
        : await first(ctx.store, tenantId, PHARMA_ENTITY.product, [
            { field: "gtin", value: normaliseGtin(e.gtin) },
          ]);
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
    const unit =
      ctx.aggregation === true && e.sscc !== null
        ? await first(ctx.store, tenantId, "LogisticUnit", [{ field: "sscc", value: e.sscc }])
        : null;
    const contents =
      unit === null
        ? null
        : {
            packs: await count(
              ctx.store,
              tenantId,
              "PackSerial",
              "logistic_unit_id",
              String(unit["id"]),
            ),
            cases: await count(
              ctx.store,
              tenantId,
              "LogisticUnit",
              "parent_unit_id",
              String(unit["id"]),
            ),
          };
    const rawExpiry = lot?.["expires_on"];
    const lotExpiry =
      typeof rawExpiry === "string" && rawExpiry.length >= 10 ? rawExpiry.slice(0, 10) : null;
    return json(200, {
      parsed: e,
      product:
        product === null
          ? null
          : {
              id: product["id"],
              itemId: product["item_id"],
              trackingLevel: product["tracking_level"],
            },
      lot:
        lot === null
          ? null
          : {
              id: lot["id"],
              lotNumber: lot["lot_number"],
              expiresOn: lotExpiry,
              qaStatus: lot["qa_status"],
            },
      ...(ctx.serials === true
        ? {
            pack:
              pack === null
                ? null
                : {
                    id: pack["id"],
                    status: pack["status"],
                    pharmaLotId: pack["pharma_lot_id"],
                    warehouseId: pack["warehouse_id"] ?? null,
                  },
          }
        : {}),
      // A case or pallet label: the unit on record and how many packs and cases it directly holds.
      ...(ctx.aggregation === true
        ? {
            unit:
              unit === null || contents === null
                ? null
                : {
                    id: unit["id"],
                    sscc: unit["sscc"],
                    level: unit["level"],
                    status: unit["status"],
                    warehouseId: unit["warehouse_id"] ?? null,
                    shipmentId: unit["shipment_id"] ?? null,
                    parentUnitId: unit["parent_unit_id"] ?? null,
                    // ADR-0555: received from a supplier on a receipt, or packed here; and whether it is closed.
                    origin: unit["origin"] ?? "packed_here",
                    goodsReceiptId: unit["goods_receipt_id"] ?? null,
                    closed: unit["closed"] === true,
                    packs: contents.packs,
                    cases: contents.cases,
                  },
          }
        : {}),
      // What the scan disagrees with, said rather than silently resolved: the printed expiry is the
      // pack's, the registered one is what every movement is held to.
      warnings: [
        ...(e.expiryDayDefaulted ? ["expiry_day_unspecified"] : []),
        ...(ctx.aggregation === true && e.sscc !== null && unit === null ? ["unit_unknown"] : []),
        ...(e.gtin !== null && product === null ? ["product_unknown"] : []),
        ...(product !== null && e.batch !== null && lot === null ? ["lot_unregistered"] : []),
        ...(lotExpiry !== null && e.expiry !== null && lotExpiry !== e.expiry
          ? ["expiry_differs_from_registered_lot"]
          : []),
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
