import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { PermissionMap, RoleDefinition, RoleName } from "@crossengin/auth";
import { describe, expect, it } from "vitest";

import { buildPharmaScanHandler } from "./pharma-scan-handler.js";
import { InMemoryEntityStore } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

function principal(role: string): ResolvedPrincipal {
  return {
    principalId: "00000000-0000-4000-8000-0000000000aa",
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: [role],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-06-03T12:00:00.000Z",
  };
}

const permissions: PermissionMap = { PharmaProduct: { read: { roles: ["warehouse_manager"] } } };
const roles = new Map<RoleName, RoleDefinition>([
  ["warehouse_manager", { name: "warehouse_manager", label: { en: "Warehouse" }, inherits: [] }],
  ["cashier", { name: "cashier", label: { en: "Cashier" }, inherits: [] }],
]);

async function scan(
  store: InMemoryEntityStore,
  body: Record<string, unknown> | null,
  role = "warehouse_manager",
): Promise<HandlerOutput> {
  const handler = buildPharmaScanHandler({
    store,
    permissions,
    roles,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
  });
  const request = buildIncomingRequest({
    id: "req_scan00000001",
    receivedAt: "2026-06-21T12:00:00.000Z",
    method: "POST",
    path: "/v1/pharma/scan",
    headers: {},
    host: "api.example.com",
    scheme: "https",
    bodyBytes: null,
    clientIp: "203.0.113.1",
    edgeTrust: "untrusted",
  });
  return handler({
    request,
    route: {} as never,
    principal: principal(role),
    params: {},
    parsedBody: body,
  });
}

function body(out: HandlerOutput): Record<string, unknown> {
  if (out.kind !== "json") throw new Error("expected json");
  return out.body as Record<string, unknown>;
}

const GTIN = "06291100012343";

describe("pharma.scan", () => {
  it("reads a scan into the product, the registered batch and a receipt, writing nothing", async () => {
    const store = new InMemoryEntityStore();
    const product = await store.create(TENANT, "PharmaProduct", {
      gtin: GTIN,
      item_id: "item-1",
      tracking_level: "serial",
    });
    await store.create(TENANT, "PharmaLot", {
      pharma_product_id: product["id"],
      lot_number: "B1",
      expires_on: "2027-06-30",
      qa_status: "released",
    });
    const out = await scan(store, { code: `(01)${GTIN}(17)270630(10)B1(21)SN9` });
    expect(out.kind === "json" && out.status).toBe(200);
    expect(body(out)).toMatchObject({
      product: { itemId: "item-1" },
      lot: { lotNumber: "B1", expiresOn: "2027-06-30", qaStatus: "released" },
      warnings: [],
      receipt: {
        item_id: "item-1",
        movement_type: "receipt",
        lot_number: "B1",
        expiry_date: "2027-06-30",
        serial_numbers: ["SN9"],
      },
    });
  });

  it("says what the scan disagrees with rather than resolving it", async () => {
    const store = new InMemoryEntityStore();
    const product = await store.create(TENANT, "PharmaProduct", { gtin: GTIN, item_id: "item-1" });
    await store.create(TENANT, "PharmaLot", {
      pharma_product_id: product["id"],
      lot_number: "B1",
      expires_on: "2027-05-31",
      qa_status: "quarantine",
    });
    const out = await scan(store, { code: `(01)${GTIN}(17)270600(10)B1` });
    expect(body(out)["warnings"]).toEqual([
      "expiry_day_unspecified",
      "expiry_differs_from_registered_lot",
    ]);
    const unknown = await scan(new InMemoryEntityStore(), { code: `(01)${GTIN}(10)B1` });
    expect(body(unknown)).toMatchObject({
      product: null,
      receipt: null,
      warnings: ["product_unknown"],
    });
  });

  it("refuses a malformed scan by its GS1 code, a missing body, and a reader without the grant", async () => {
    const store = new InMemoryEntityStore();
    const bad = await scan(store, { code: "(01)06291100012344" });
    expect(bad.kind === "json" && bad.status).toBe(422);
    expect(body(bad)["error"]).toBe("gs1_gtin_check_digit");
    expect((await scan(store, {})).kind === "json" && (await scan(store, {})).status).toBe(400);
    const denied = await scan(store, { code: `(01)${GTIN}` }, "cashier");
    expect(denied.kind === "json" && denied.status).toBe(403);
  });
});
