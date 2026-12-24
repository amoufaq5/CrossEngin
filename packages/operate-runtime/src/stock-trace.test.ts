import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  MOVEMENT_DIRECTION,
  MOVEMENT_TYPE_POSTING,
  STOCK_MOVEMENT_TYPES,
  stockInsufficientDetail,
} from "./inventory.js";
import { routeFromSpec } from "./operations.js";
import { InMemorySettingsStore, type TenantSettings } from "./settings.js";
import {
  MOVEMENT_TYPE_FIELDS,
  stockTraceShape,
  TYPE_SPECIFIC_MOVEMENT_FIELDS,
} from "./stock-trace.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const manifest = buildErpCorePack();

function principal(role: string): ResolvedPrincipal {
  return {
    principalId: "00000000-0000-4000-8000-0000000000aa",
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: [role],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-06-03T12:00:00.000Z",
  };
}

type Opts = {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
};

function harness(settings: TenantSettings = {}) {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  void settingsStore.put(TENANT, settings);
  let now = Date.parse("2026-06-15T12:00:00.000Z");
  const clock = { now: () => new Date(now) };
  const server = compileOperateServer(manifest, {
    store,
    clock,
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
  });
  const call = async (opId: string, opts: Opts = {}): Promise<HandlerOutput> => {
    const spec = server.routeSpecs.find((s) => s.operationId === opId);
    if (spec === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId);
    if (handler === undefined || handler === null) throw new Error(`no handler for ${opId}`);
    return handler({
      request: buildIncomingRequest({
        id: "req_trace00000001",
        receivedAt: new Date(now).toISOString(),
        method: spec.method,
        path: "/v1/x",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
        ...(opts.query !== undefined ? { query: opts.query } : {}),
      }),
      route: routeFromSpec(spec),
      principal: principal("erp_admin"),
      params: opts.params ?? {},
      parsedBody: opts.body ?? null,
    });
  };
  const ok = async (opId: string, opts?: Opts): Promise<EntityRecord> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status >= 300) {
      throw new Error(
        `${opId} → ${out.kind === "json" ? `${out.status} ${JSON.stringify(out.body)}` : out.kind}`,
      );
    }
    return out.body as EntityRecord;
  };
  const refused = async (
    opId: string,
    opts?: Opts,
  ): Promise<{ status: number; error: string; body: Record<string, unknown> }> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status < 400)
      throw new Error(`${opId} was not refused: ${JSON.stringify(out)}`);
    const body = out.body as Record<string, unknown>;
    return { status: out.status, error: String(body["error"]), body };
  };
  const balances = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const line of await store.list(TENANT, "JournalLine")) {
      const acct = String(line["ledger_account_id"]);
      out[acct] =
        (out[acct] ?? 0) +
        Math.round(Number(line["debit"] ?? 0) * 100) -
        Math.round(Number(line["credit"] ?? 0) * 100);
    }
    for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
    return out;
  };
  const onHand = async (itemId: string, warehouseId: string): Promise<string | null> => {
    const levels = (await store.list(TENANT, "StockLevel")).filter(
      (l) => l["item_id"] === itemId && l["warehouse_id"] === warehouseId,
    );
    return levels[0] === undefined ? null : String(levels[0]["quantity_on_hand"]);
  };
  const tick = (ms: number) => {
    now += ms;
  };
  return { store, call, ok, refused, balances, onHand, tick };
}

type H = ReturnType<typeof harness>;
const AT = "2026-06-15T12:00:00.000Z";

async function item(h: H, sku: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await h.ok("item.create", {
    body: { sku, name: sku, standard_cost: "2.5000", ...extra },
  });
  return String(r["id"]);
}

async function warehouse(h: H, code: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await h.ok("warehouse.create", { body: { code, name: code, ...extra } });
  return String(r["id"]);
}

let employeeSeq = 0;
async function employee(h: H, status = "active"): Promise<string> {
  employeeSeq += 1;
  const n = employeeSeq.toString();
  const r = await h.ok("employee.create", {
    body: {
      employee_number: `E${n}`,
      given_name: "Rep",
      family_name: n,
      work_email: `rep${n}@example.test`,
      hire_date: "2026-01-01",
      status,
    },
  });
  return String(r["id"]);
}

function move(
  itemId: string,
  warehouseId: string,
  type: string,
  quantity: string,
  extra: Record<string, unknown> = {},
) {
  return {
    body: {
      item_id: itemId,
      warehouse_id: warehouseId,
      movement_type: type,
      quantity,
      occurred_at: AT,
      ...extra,
    },
  };
}

describe("the movement types", () => {
  it("are erp-core's StockMovement.movement_type, exactly", () => {
    const entity = manifest.entities?.find((e) => e.name === "StockMovement");
    const field = entity?.fields.find((f) => f.name === "movement_type");
    const values = field?.type.kind === "enum" ? field.type.values : [];
    expect([...values].sort()).toEqual([...STOCK_MOVEMENT_TYPES].sort());
  });

  it("each declare a direction, a posting and their own fields", () => {
    expect(Object.keys(MOVEMENT_TYPE_POSTING).sort()).toEqual([...STOCK_MOVEMENT_TYPES].sort());
    expect(Object.keys(MOVEMENT_TYPE_FIELDS).sort()).toEqual([...STOCK_MOVEMENT_TYPES].sort());
    expect(Object.keys(MOVEMENT_DIRECTION).sort()).toEqual([...STOCK_MOVEMENT_TYPES].sort());
    expect(MOVEMENT_DIRECTION["sample_disbursement"]).toBe(-1);
    expect(MOVEMENT_DIRECTION["destruction"]).toBe(-1);
    expect(MOVEMENT_TYPE_POSTING.sample_disbursement.posting).toBe("promotional_expense");
    expect(MOVEMENT_TYPE_POSTING.destruction.posting).toBe("write_off");
    for (const t of STOCK_MOVEMENT_TYPES) {
      for (const f of MOVEMENT_TYPE_FIELDS[t].requires)
        expect(MOVEMENT_TYPE_FIELDS[t].permits).toContain(f);
    }
    // Every type-specific field describes at least one type, so none is refused everywhere.
    for (const f of TYPE_SPECIFIC_MOVEMENT_FIELDS) {
      expect(STOCK_MOVEMENT_TYPES.some((t) => MOVEMENT_TYPE_FIELDS[t].permits.includes(f))).toBe(
        true,
      );
    }
  });

  it("finds every rule's fields on erp-core", () => {
    expect(stockTraceShape(manifest)).toEqual({
      tracking: true,
      pairing: true,
      samples: true,
      custody: true,
    });
  });
});

describe("lot, expiry and serial numbers", () => {
  it("records a lot-tracked transfer pair with its expiry, and moves both levels", async () => {
    const h = harness();
    const it = await item(h, "LOT-1", { tracking: "lot", expiry_tracked: true });
    const depot = await warehouse(h, "DEPOT");
    const bag = await warehouse(h, "BAG");
    await h.ok(
      "stockMovement.create",
      move(it, depot, "receipt", "10", { lot_number: "L1", expiry_date: "2027-06-30" }),
    );
    const out = await h.ok(
      "stockMovement.create",
      move(it, depot, "transfer_out", "4", {
        lot_number: "L1",
        expiry_date: "2027-06-30",
        destination_warehouse_id: bag,
      }),
    );
    const inbound = await h.ok(
      "stockMovement.create",
      move(it, bag, "transfer_in", "4", {
        lot_number: "L1",
        expiry_date: "2027-06-30",
        transfer_out_movement_id: out["id"],
      }),
    );
    expect(inbound["lot_number"]).toBe("L1");
    expect(inbound["expiry_date"]).toBe("2027-06-30");
    expect(inbound["transfer_out_movement_id"]).toBe(out["id"]);
    expect(await h.onHand(it, depot)).toBe("6.000");
    expect(await h.onHand(it, bag)).toBe("4.000");
  });

  it("refuses a lot-tracked movement with no lot, and an expiry-tracked one with no expiry", async () => {
    const h = harness();
    const lotOnly = await item(h, "LOT-2", { tracking: "lot" });
    const expiring = await item(h, "LOT-3", { tracking: "lot", expiry_tracked: true });
    const wh = await warehouse(h, "W");
    const a = await h.refused("stockMovement.create", move(lotOnly, wh, "receipt", "1"));
    expect([a.status, a.error, a.body["sku"]]).toEqual([422, "stock_lot_required", "LOT-2"]);
    await h.ok("stockMovement.create", move(lotOnly, wh, "receipt", "1", { lot_number: "A" }));
    const b = await h.refused(
      "stockMovement.create",
      move(expiring, wh, "receipt", "1", { lot_number: "B" }),
    );
    expect(b.error).toBe("stock_expiry_required");
  });

  it("refuses a lot, an expiry or serials on an item that tracks none of them", async () => {
    const h = harness();
    const plain = await item(h, "PLAIN");
    const lotted = await item(h, "LOTTED", { tracking: "lot" });
    const wh = await warehouse(h, "W");
    const lot = await h.refused(
      "stockMovement.create",
      move(plain, wh, "receipt", "1", { lot_number: "X" }),
    );
    expect([lot.error, lot.body["field"], lot.body["tracking"]]).toEqual([
      "stock_tracking_not_declared",
      "lot_number",
      "none",
    ]);
    const serials = await h.refused(
      "stockMovement.create",
      move(lotted, wh, "receipt", "1", { lot_number: "X", serial_numbers: ["S1"] }),
    );
    expect([serials.error, serials.body["field"]]).toEqual([
      "stock_tracking_not_declared",
      "serial_numbers",
    ]);
    const expiry = await h.refused(
      "stockMovement.create",
      move(lotted, wh, "receipt", "1", { lot_number: "X", expiry_date: "2027-01-01" }),
    );
    expect([expiry.error, expiry.body["field"]]).toEqual([
      "stock_tracking_not_declared",
      "expiry_date",
    ]);
    // The untracked item's movement without any of them is as it was.
    await h.ok("stockMovement.create", move(plain, wh, "receipt", "1"));
  });

  it("holds a serial-tracked movement to one distinct serial per whole unit", async () => {
    const h = harness();
    const ser = await item(h, "SER-1", { tracking: "serial" });
    const wh = await warehouse(h, "W");
    await h.ok(
      "stockMovement.create",
      move(ser, wh, "receipt", "3", { serial_numbers: ["S1", "S2", "S3"] }),
    );
    const issued = await h.ok(
      "stockMovement.create",
      move(ser, wh, "issue", "2", { serial_numbers: ["S1", "S2"] }),
    );
    expect(issued["serial_numbers"]).toEqual(["S1", "S2"]);
    expect(await h.onHand(ser, wh)).toBe("1.000");
    expect((await h.refused("stockMovement.create", move(ser, wh, "issue", "1"))).error).toBe(
      "stock_serials_required",
    );
    const count = await h.refused(
      "stockMovement.create",
      move(ser, wh, "issue", "2", { serial_numbers: ["S3"] }),
    );
    expect([count.error, count.body["listed"], count.body["quantity"]]).toEqual([
      "stock_serials_count_mismatch",
      1,
      "2.000",
    ]);
    const fractional = await h.refused(
      "stockMovement.create",
      move(ser, wh, "issue", "1.5", { serial_numbers: ["S3"] }),
    );
    expect(fractional.error).toBe("stock_serials_count_mismatch");
    const dup = await h.refused(
      "stockMovement.create",
      move(ser, wh, "receipt", "2", { serial_numbers: ["S9", "S9"] }),
    );
    expect([dup.error, dup.body["duplicated"]]).toEqual(["stock_serials_duplicated", ["S9"]]);
    // A negative adjustment counts its units by magnitude.
    await h.ok(
      "stockMovement.create",
      move(ser, wh, "adjustment", "-1", { serial_numbers: ["S3"] }),
    );
    expect(await h.onHand(ser, wh)).toBe("0.000");
  });

  it("keeps one expiry per lot of one item, and lets another item's lot of that name differ", async () => {
    const h = harness();
    const a = await item(h, "EXP-A", { tracking: "lot", expiry_tracked: true });
    const b = await item(h, "EXP-B", { tracking: "lot", expiry_tracked: true });
    const wh = await warehouse(h, "W");
    await h.ok(
      "stockMovement.create",
      move(a, wh, "receipt", "1", { lot_number: "L", expiry_date: "2027-01-31" }),
    );
    const r = await h.refused(
      "stockMovement.create",
      move(a, wh, "receipt", "1", { lot_number: "L", expiry_date: "2027-02-28" }),
    );
    expect([r.status, r.error, r.body["recordedExpiry"], r.body["lotNumber"]]).toEqual([
      409,
      "stock_lot_expiry_conflict",
      "2027-01-31",
      "L",
    ]);
    await h.ok(
      "stockMovement.create",
      move(a, wh, "receipt", "1", { lot_number: "L", expiry_date: "2027-01-31" }),
    );
    await h.ok(
      "stockMovement.create",
      move(b, wh, "receipt", "1", { lot_number: "L", expiry_date: "2027-02-28" }),
    );
  });
});

describe("pairing a transfer", () => {
  async function setup(h: H) {
    const it = await item(h, "PAIR", { tracking: "serial" });
    const depot = await warehouse(h, "DEPOT");
    const bag = await warehouse(h, "BAG");
    const other = await warehouse(h, "OTHER");
    await h.ok(
      "stockMovement.create",
      move(it, depot, "receipt", "2", { serial_numbers: ["A", "B"] }),
    );
    const out = await h.ok(
      "stockMovement.create",
      move(it, depot, "transfer_out", "2", {
        serial_numbers: ["A", "B"],
        destination_warehouse_id: bag,
      }),
    );
    return { it, depot, bag, other, outId: String(out["id"]) };
  }

  it("refuses a transfer-in that differs from its transfer-out, naming what differs", async () => {
    const h = harness();
    const s = await setup(h);
    const mismatch = async (wh: string, extra: Record<string, unknown>) =>
      (
        await h.refused(
          "stockMovement.create",
          move(s.it, wh, "transfer_in", "2", { transfer_out_movement_id: s.outId, ...extra }),
        )
      ).body["mismatch"];
    expect(await mismatch(s.bag, { serial_numbers: ["A", "C"] })).toBe("serials");
    expect(await mismatch(s.depot, { serial_numbers: ["B", "A"] })).toBe("warehouse");
    expect(await mismatch(s.other, { serial_numbers: ["B", "A"] })).toBe("destination");
    const qty = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "transfer_in", "1", {
        transfer_out_movement_id: s.outId,
        serial_numbers: ["A"],
      }),
    );
    expect([qty.error, qty.body["mismatch"], qty.body["transferOutMovementId"]]).toEqual([
      "stock_transfer_pair_mismatch",
      "quantity",
      s.outId,
    ]);
    // Serial order does not matter; the same set does.
    await h.ok(
      "stockMovement.create",
      move(s.it, s.bag, "transfer_in", "2", {
        transfer_out_movement_id: s.outId,
        serial_numbers: ["B", "A"],
      }),
    );
  });

  it("receives a transfer-out once", async () => {
    const h = harness();
    const s = await setup(h);
    const first = await h.ok(
      "stockMovement.create",
      move(s.it, s.bag, "transfer_in", "2", {
        transfer_out_movement_id: s.outId,
        serial_numbers: ["A", "B"],
      }),
    );
    const again = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "transfer_in", "2", {
        transfer_out_movement_id: s.outId,
        serial_numbers: ["A", "B"],
      }),
    );
    expect([again.status, again.error, again.body["transferInMovementId"]]).toEqual([
      409,
      "stock_transfer_already_received",
      first["id"],
    ]);
  });

  it("refuses a transfer-in naming a movement that is not a transfer-out, and a destination that is its own warehouse", async () => {
    const h = harness();
    const s = await setup(h);
    const receipt = (await h.store.list(TENANT, "StockMovement")).find(
      (m) => m["movement_type"] === "receipt",
    )!;
    const r = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "transfer_in", "2", {
        transfer_out_movement_id: receipt["id"],
        serial_numbers: ["A", "B"],
      }),
    );
    expect([r.error, r.body["mismatch"]]).toEqual(["stock_transfer_pair_mismatch", "type"]);
    const self = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "transfer_out", "0", {
        destination_warehouse_id: s.bag,
        serial_numbers: [],
      }),
    );
    // A zero quantity is refused first by the ledger guard; a positive one reaches the destination check.
    expect(self.error).toBe("stock_movement_quantity_invalid");
    const plain = await item(h, "PLAIN");
    const own = await h.refused(
      "stockMovement.create",
      move(plain, s.bag, "transfer_out", "1", { destination_warehouse_id: s.bag }),
    );
    expect([own.error, own.body["mismatch"]]).toEqual([
      "stock_transfer_pair_mismatch",
      "destination",
    ]);
  });

  it("refuses a pairing field on a movement type it does not describe", async () => {
    const h = harness();
    const s = await setup(h);
    const r = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "receipt", "1", {
        transfer_out_movement_id: s.outId,
        serial_numbers: ["Z"],
      }),
    );
    expect([r.error, r.body["field"], r.body["movementType"]]).toEqual([
      "stock_movement_field_not_applicable",
      "transfer_out_movement_id",
      "receipt",
    ]);
  });
});

describe("incremental polling", () => {
  it("serves a location's movements oldest first, filtered by when they were recorded and paged by cursor", async () => {
    const h = harness();
    const it = await item(h, "POLL");
    const wh = await warehouse(h, "W");
    const other = await warehouse(h, "O");
    const recorded: string[] = [];
    for (let i = 0; i < 5; i++) {
      h.tick(1000);
      const m = await h.ok("stockMovement.create", move(it, i === 2 ? other : wh, "receipt", "1"));
      recorded.push(String(m["created_at"]));
    }
    const page = async (query: Record<string, string>) => {
      const out = await h.call("stockMovement.list", { query });
      if (out.kind !== "json" || out.status !== 200) throw new Error(JSON.stringify(out));
      const body = out.body as { data: EntityRecord[]; page: { nextCursor: string | null } };
      return body;
    };
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const body = await page({
        warehouse_id: wh,
        limit: "2",
        ...(cursor !== null ? { cursor } : {}),
      });
      ids.push(...body.data.map((m) => String(m["created_at"])));
      cursor = body.page.nextCursor;
    } while (cursor !== null);
    expect(ids).toEqual([recorded[0], recorded[1], recorded[3], recorded[4]]);
    // A later poll asks only for what was recorded since the last one it saw.
    const since = await page({ warehouse_id: wh, "created_at[gt]": recorded[1]! });
    expect(since.data.map((m) => String(m["created_at"]))).toEqual([recorded[3], recorded[4]]);
    const byType = await page({ movement_type: "receipt", lot_number: "none" });
    expect(byType.data).toEqual([]);
  });
});

describe("disbursement and destruction", () => {
  async function setup(h: H) {
    const it = await item(h, "SAMPLE");
    const bag = await warehouse(h, "BAG");
    await h.ok("stockMovement.create", move(it, bag, "receipt", "10"));
    return { it, bag };
  }

  it("takes a disbursed sample out of custody and expenses it", async () => {
    const h = harness();
    const s = await setup(h);
    const rep = await employee(h);
    const m = await h.ok(
      "stockMovement.create",
      move(s.it, s.bag, "sample_disbursement", "2", {
        recipient_reference: "crm:hcp:42",
        responsible_employee_id: rep,
      }),
    );
    expect(m["recipient_reference"]).toBe("crm:hcp:42");
    expect(await h.onHand(s.it, s.bag)).toBe("8.000");
    // 2 × 2.50 at standard. No account codes set: the fallbacks a reference-enforcing store refuses.
    const b = await h.balances();
    expect(b["sample_disbursement_expense"]).toBe(500);
  });

  it("requires a recipient on a disbursement, and refuses a witness there", async () => {
    const h = harness();
    const s = await setup(h);
    const rep = await employee(h);
    const r = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "sample_disbursement", "1"),
    );
    expect([r.error, r.body["field"]]).toEqual([
      "stock_movement_field_required",
      "recipient_reference",
    ]);
    const w = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "sample_disbursement", "1", {
        recipient_reference: "x",
        witness_employee_id: rep,
      }),
    );
    expect([w.error, w.body["field"]]).toEqual([
      "stock_movement_field_not_applicable",
      "witness_employee_id",
    ]);
    const i = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "issue", "1", { recipient_reference: "x" }),
    );
    expect(i.error).toBe("stock_movement_field_not_applicable");
  });

  it("records a destruction only with a witness who is a different, active employee", async () => {
    const h = harness();
    const s = await setup(h);
    const rep = await employee(h);
    const witness = await employee(h);
    const gone = await employee(h, "terminated");
    const none = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "destruction", "1", { responsible_employee_id: rep }),
    );
    expect([none.error, none.body["field"]]).toEqual([
      "stock_movement_field_required",
      "witness_employee_id",
    ]);
    const self = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "destruction", "1", {
        responsible_employee_id: rep,
        witness_employee_id: rep,
      }),
    );
    expect(self.error).toBe("stock_destruction_witness_is_responsible");
    const inactive = await h.refused(
      "stockMovement.create",
      move(s.it, s.bag, "destruction", "1", {
        responsible_employee_id: rep,
        witness_employee_id: gone,
      }),
    );
    expect([inactive.error, inactive.body["field"], inactive.body["employeeStatus"]]).toEqual([
      "stock_movement_person_not_active",
      "witness_employee_id",
      "terminated",
    ]);
    await h.ok(
      "stockMovement.create",
      move(s.it, s.bag, "destruction", "3", {
        responsible_employee_id: rep,
        witness_employee_id: witness,
      }),
    );
    expect(await h.onHand(s.it, s.bag)).toBe("7.000");
    expect((await h.balances())["inventory_write_off"]).toBe(750);
  });

  it("posts each to its own account, else to where the same value went before the setting existed", async () => {
    const accounts = async (h: H) => {
      const ids: Record<string, string> = {};
      for (const [code, type] of [
        ["1200", "asset"],
        ["5100", "expense"],
        ["5200", "expense"],
        ["6000", "expense"],
        ["6240", "expense"],
      ] as const) {
        ids[code] = String(
          (
            await h.ok("ledgerAccount.create", {
              body: { account_code: code, name: code, account_type: type },
            })
          )["id"],
        );
      }
      return ids;
    };
    const fallback = harness({
      finance: {
        inventoryAccountCode: "1200",
        expenseAccountCode: "6000",
        inventoryVarianceAccountCode: "5100",
      },
    });
    const fa = await accounts(fallback);
    const fs = await setup(fallback);
    const rep = await employee(fallback);
    const wit = await employee(fallback);
    await fallback.ok(
      "stockMovement.create",
      move(fs.it, fs.bag, "sample_disbursement", "1", { recipient_reference: "r" }),
    );
    await fallback.ok(
      "stockMovement.create",
      move(fs.it, fs.bag, "destruction", "1", {
        responsible_employee_id: rep,
        witness_employee_id: wit,
      }),
    );
    const fb = await fallback.balances();
    expect(fb[fa["6000"]!]).toBe(250);
    // The receipt posted +25.00 to inventory against variance; the destruction wrote 2.50 off to it.
    expect(fb[fa["5100"]!]).toBe(-2500 + 250);

    const own = harness({
      finance: {
        inventoryAccountCode: "1200",
        expenseAccountCode: "6000",
        inventoryVarianceAccountCode: "5100",
        sampleDisbursementAccountCode: "6240",
        inventoryWriteOffAccountCode: "5200",
      },
    });
    const oa = await accounts(own);
    const os = await setup(own);
    const orep = await employee(own);
    const owit = await employee(own);
    await own.ok(
      "stockMovement.create",
      move(os.it, os.bag, "sample_disbursement", "1", { recipient_reference: "r" }),
    );
    await own.ok(
      "stockMovement.create",
      move(os.it, os.bag, "destruction", "1", {
        responsible_employee_id: orep,
        witness_employee_id: owit,
      }),
    );
    const ob = await own.balances();
    expect(ob[oa["6240"]!]).toBe(250);
    expect(ob[oa["5200"]!]).toBe(250);
    expect(ob[oa["1200"]!]).toBe(2500 - 500);
    expect(ob[oa["6000"]!]).toBeUndefined();
  });
});

describe("a readable stock_insufficient", () => {
  it("names the item, the warehouse, what is on hand, what was asked for and the lot", async () => {
    const h = harness();
    const it = await item(h, "SHORT-1", { tracking: "lot" });
    const wh = await warehouse(h, "BAG-7");
    await h.ok("stockMovement.create", move(it, wh, "receipt", "2", { lot_number: "L9" }));
    const r = await h.refused(
      "stockMovement.create",
      move(it, wh, "issue", "5", { lot_number: "L9" }),
    );
    expect(r.status).toBe(422);
    expect(r.error).toBe("stock_insufficient");
    expect(r.body["shortfall"]).toEqual({
      itemId: it,
      sku: "SHORT-1",
      warehouseId: wh,
      warehouseCode: "BAG-7",
      available: "2.000",
      requested: "5.000",
      lotNumber: "L9",
    });
    expect(String(r.body["detail"])).toContain(
      "item SHORT-1 (lot L9) has 2.000 on hand in warehouse BAG-7 and this write takes 5.000",
    );
    // The standard cost is read nowhere into it.
    expect(JSON.stringify(r.body)).not.toContain("2.5");
  });

  it("names the same facts when a level is set below zero by hand", async () => {
    const h = harness();
    const it = await item(h, "SHORT-2");
    const wh = await warehouse(h, "W2");
    const level = await h.ok("stockLevel.create", {
      body: { item_id: it, warehouse_id: wh, quantity_on_hand: "3" },
    });
    const r = await h.refused("stockLevel.update", {
      params: { id: String(level["id"]) },
      body: { quantity_on_hand: "-1" },
    });
    expect(r.body["shortfall"]).toMatchObject({
      sku: "SHORT-2",
      warehouseCode: "W2",
      available: "3.000",
      requested: "4.000",
      lotNumber: null,
    });
  });

  it("names the same facts when a shipment would take more than is on hand", async () => {
    const h = harness();
    const it = await item(h, "SHORT-3");
    const wh = await warehouse(h, "W3");
    await h.ok("stockMovement.create", move(it, wh, "receipt", "1"));
    const so = await h.ok("salesOrder.create", {
      body: { account_id: "00000000-0000-4000-8000-0000000000ac", order_date: "2026-06-15" },
    });
    await h.ok("salesOrderLine.create", {
      body: {
        sales_order_id: so["id"],
        item_id: it,
        description: "w",
        quantity: "3",
        unit_price: "20.0000",
      },
    });
    const sh = await h.ok("shipment.create", {
      body: { sales_order_id: so["id"], warehouse_id: wh },
    });
    for (const t of ["pick", "pack"])
      await h.ok(`shipment.${t}`, { params: { id: String(sh["id"]) } });
    const r = await h.refused("shipment.ship", { params: { id: String(sh["id"]) } });
    expect(r.error).toBe("stock_insufficient");
    expect(r.body["shortfall"]).toMatchObject({
      sku: "SHORT-3",
      warehouseCode: "W3",
      available: "1.000",
      requested: "3.000",
      lotNumber: null,
    });
  });

  it("renders a shortfall without a SKU or code by its ids", () => {
    expect(
      stockInsufficientDetail({
        itemId: "i1",
        sku: null,
        warehouseId: "w1",
        warehouseCode: null,
        available: "0.000",
        requested: "1.000",
        lotNumber: null,
      }),
    ).toMatch(/^item i1 has 0\.000 on hand in warehouse w1 and this write takes 1\.000;/);
  });
});

describe("a custody location", () => {
  it("names its custodian, only it may, and one employee holds one active location", async () => {
    const h = harness();
    const rep = await employee(h);
    const none = await h.refused("warehouse.create", {
      body: { code: "C0", name: "c", warehouse_type: "field_custody" },
    });
    expect([none.error, none.body["field"]]).toEqual([
      "warehouse_custodian_required",
      "custodian_employee_id",
    ]);
    const wrong = await h.refused("warehouse.create", {
      body: { code: "C1", name: "c", custodian_employee_id: rep },
    });
    expect([wrong.error, wrong.body["warehouseType"]]).toEqual([
      "warehouse_custodian_not_custody",
      "distribution",
    ]);
    const first = await h.ok("warehouse.create", {
      body: {
        code: "BAG-A",
        name: "Bag A",
        warehouse_type: "field_custody",
        custodian_employee_id: rep,
      },
    });
    expect(first["custodian_employee_id"]).toBe(rep);
    const second = await h.refused("warehouse.create", {
      body: {
        code: "BAG-B",
        name: "Bag B",
        warehouse_type: "field_custody",
        custodian_employee_id: rep,
      },
    });
    expect([second.status, second.error, second.body["existingWarehouseId"]]).toEqual([
      409,
      "custody_location_exists",
      first["id"],
    ]);
    // An inactive second location is not a second custody; activating it while the first is active is.
    const spare = await h.ok("warehouse.create", {
      body: {
        code: "BAG-C",
        name: "Bag C",
        warehouse_type: "field_custody",
        custodian_employee_id: rep,
        status: "inactive",
      },
    });
    const reactivate = await h.refused("warehouse.update", {
      params: { id: String(spare["id"]) },
      body: { status: "active" },
    });
    expect(reactivate.error).toBe("custody_location_exists");
    // Editing the active location's name re-checks nothing.
    await h.ok("warehouse.update", {
      params: { id: String(first["id"]) },
      body: { name: "Bag A renamed" },
    });
    await h.ok("warehouse.update", {
      params: { id: String(first["id"]) },
      body: { status: "closed" },
    });
    await h.ok("warehouse.update", {
      params: { id: String(spare["id"]) },
      body: { status: "active" },
    });
  });

  it("refuses a custodian who is not an active employee", async () => {
    const h = harness();
    const gone = await employee(h, "terminated");
    const r = await h.refused("warehouse.create", {
      body: {
        code: "BAG-X",
        name: "x",
        warehouse_type: "field_custody",
        custodian_employee_id: gone,
      },
    });
    expect([r.error, r.body["employeeStatus"]]).toEqual([
      "warehouse_custodian_not_active",
      "terminated",
    ]);
  });
});
