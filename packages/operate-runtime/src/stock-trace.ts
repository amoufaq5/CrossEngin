import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import {
  isStockMovementType,
  QTY_SCALE,
  renderUnits,
  toUnits,
  type StockMovementType,
} from "./inventory.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import type { WriteGuard, WriteGuardBlock, WriteGuardInput } from "./write-guards.js";

/**
 * What a stock movement says about what moved and who moved it, and where a person's own stock is
 * kept (ADR-0522).
 *
 * Five rules, each refused by name before the movement is written:
 *
 * - **A tracked item's movement names what moved.** A lot-tracked item names its lot; a
 *   serial-tracked item names one distinct serial per unit (so its quantity is whole); an
 *   expiry-tracked item names the expiry. An item that tracks none of these may not be given one —
 *   a lot recorded against an item whose `tracking` says it has none is a history nothing else
 *   keeps. One lot of one item has one expiry, whoever records it.
 * - **A transfer-in names its transfer-out, coherently.** Same item, quantity, lot, expiry and
 *   serials; another warehouse; the warehouse the out named as its destination, if it named one;
 *   received once. The transfer-out's row is locked first, so two receipts of one transfer are
 *   decided in turn.
 * - **A field belongs to the movement types it describes.** A destination only on a transfer-out,
 *   a transfer-out only on a transfer-in, a recipient only on a sample disbursement (where it is
 *   required), a witness only on a destruction (where it and the responsible employee are required
 *   and are two different, active employees).
 * - **A custody location is a person's.** A `field_custody` warehouse names its custodian, only
 *   such a warehouse may, and one employee holds at most one active custody location — decided
 *   under a lock on the employee's row.
 *
 * Movements the document postings write (a goods receipt, a shipment, a receipt's cancellation)
 * write through the store and never reach a guard; their documents carry no lot or serial, so their
 * movements carry none either, and this module says nothing about them.
 */

export const STOCK_TRACE_REQUIREMENTS = Object.freeze({
  tracking: {
    Item: ["tracking", "expiry_tracked"],
    StockMovement: ["item_id", "quantity", "lot_number", "expiry_date", "serial_numbers"],
  },
  pairing: {
    StockMovement: [
      "movement_type",
      "warehouse_id",
      "transfer_out_movement_id",
      "destination_warehouse_id",
    ],
  },
  samples: {
    StockMovement: [
      "movement_type",
      "recipient_reference",
      "responsible_employee_id",
      "witness_employee_id",
    ],
    Employee: ["status"],
  },
  custody: {
    Warehouse: ["warehouse_type", "custodian_employee_id", "status"],
    Employee: ["status"],
  },
} satisfies Record<string, Record<string, readonly string[]>>);

export type StockTraceGroup = keyof typeof STOCK_TRACE_REQUIREMENTS;

/** Which of the rules this manifest can carry: each needs every field it reads. */
export function stockTraceShape(manifest: Manifest): Readonly<Record<StockTraceGroup, boolean>> {
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? []) {
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  }
  const has = (group: StockTraceGroup): boolean =>
    Object.entries(STOCK_TRACE_REQUIREMENTS[group] as Record<string, readonly string[]>).every(
      ([entity, fields]) => {
        const present = fieldsOf.get(entity);
        return present !== undefined && fields.every((f) => present.has(f));
      },
    );
  return {
    tracking: has("tracking"),
    pairing: has("pairing"),
    samples: has("samples"),
    custody: has("custody"),
  };
}

/** The type-specific fields, and per movement type which it requires and which it permits. */
export const TYPE_SPECIFIC_MOVEMENT_FIELDS = [
  "destination_warehouse_id",
  "transfer_out_movement_id",
  "recipient_reference",
  "responsible_employee_id",
  "witness_employee_id",
] as const;
type TypeSpecificField = (typeof TYPE_SPECIFIC_MOVEMENT_FIELDS)[number];

/**
 * A total map over the movement types, so a new type is a compile error until it says which of these
 * fields describe it. A field outside `permits` is refused rather than ignored: a witness recorded on
 * an issue would read as a witnessed act that the ledger never treated as one.
 */
export const MOVEMENT_TYPE_FIELDS: Readonly<
  Record<
    StockMovementType,
    {
      readonly requires: readonly TypeSpecificField[];
      readonly permits: readonly TypeSpecificField[];
    }
  >
> = Object.freeze({
  receipt: { requires: [], permits: [] },
  issue: { requires: [], permits: [] },
  transfer_in: { requires: [], permits: ["transfer_out_movement_id"] },
  transfer_out: { requires: [], permits: ["destination_warehouse_id"] },
  adjustment: { requires: [], permits: [] },
  return: { requires: [], permits: [] },
  sample_disbursement: {
    requires: ["recipient_reference"],
    permits: ["recipient_reference", "responsible_employee_id"],
  },
  destruction: {
    requires: ["responsible_employee_id", "witness_employee_id"],
    permits: ["responsible_employee_id", "witness_employee_id"],
  },
});

/** The fields each group of rules owns, so a manifest without a group is not refused over its fields. */
const FIELD_GROUP: Readonly<Record<TypeSpecificField, StockTraceGroup>> = Object.freeze({
  destination_warehouse_id: "pairing",
  transfer_out_movement_id: "pairing",
  recipient_reference: "samples",
  responsible_employee_id: "samples",
  witness_employee_id: "samples",
});

/** The most serials one movement may list; a larger quantity is recorded as several movements. */
export const MAX_SERIALS_PER_MOVEMENT = 10_000;

const ACTIVE_EMPLOYEE = "active";

// ---- small readers ------------------------------------------------------------------------------

function present(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

/** A date as `YYYY-MM-DD`, whichever store read it back. */
function day(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v !== "string" || v.length < 10) return null;
  return v.slice(0, 10);
}

function serialsOf(v: unknown): string[] {
  return Array.isArray(v) ? v.map((s) => (typeof s === "string" ? s.trim() : String(s))) : [];
}

function block(
  status: number,
  error: string,
  detail: string,
  facts?: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return facts === undefined ? { status, error, detail } : { status, error, detail, facts };
}

/** Pages through a filtered list until `found` answers for a row, or the rows run out. */
async function anyRow(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
  found: (r: EntityRecord) => boolean,
): Promise<EntityRecord | null> {
  let cursor: string | null = null;
  for (let pages = 0; pages < 1000; pages++) {
    const page = await store.listPage(tenantId, entity, { limit: 200, cursor, sort: [], filters });
    for (const r of page.records) if (found(r)) return r;
    if (page.nextCursor === null || page.nextCursor === cursor) return null;
    cursor = page.nextCursor;
  }
  return null;
}

// ---- the movement guard -------------------------------------------------------------------------

/**
 * Vets a directly written `StockMovement` (create only; the ledger guard already refuses an edit).
 * Wired with the manifest's shape, so a tenant's own manifest lacking a group's fields is checked by
 * the groups it has.
 */
export function stockMovementTraceGuard(
  shape: Readonly<Record<StockTraceGroup, boolean>>,
): WriteGuard {
  return async (input: WriteGuardInput) => {
    if (input.entity !== "StockMovement" || input.operation !== "create") return null;
    const m = input.after;
    const type = m["movement_type"];
    if (!isStockMovementType(type)) return null;

    const applicability = fieldApplicability(type, m, shape);
    if (applicability !== null) return applicability;

    if (shape.tracking) {
      const tracking = await trackingRefusal(input, m);
      if (tracking !== null) return tracking;
    }
    if (shape.samples) {
      const people = await peopleRefusal(input, m, type);
      if (people !== null) return people;
    }
    if (shape.pairing) {
      const pairing = await pairingRefusal(input, m, type);
      if (pairing !== null) return pairing;
    }
    return null;
  };
}

function fieldApplicability(
  type: StockMovementType,
  m: EntityRecord,
  shape: Readonly<Record<StockTraceGroup, boolean>>,
): WriteGuardBlock | null {
  const rule = MOVEMENT_TYPE_FIELDS[type];
  for (const field of TYPE_SPECIFIC_MOVEMENT_FIELDS) {
    if (!shape[FIELD_GROUP[field]]) continue;
    if (present(m[field]) && !rule.permits.includes(field)) {
      return block(
        422,
        "stock_movement_field_not_applicable",
        `'${field}' does not describe a '${type}' movement; leave it empty`,
        { field, movementType: type },
      );
    }
  }
  for (const field of rule.requires) {
    if (!shape[FIELD_GROUP[field]]) continue;
    if (!present(m[field])) {
      return block(422, "stock_movement_field_required", `a '${type}' movement names '${field}'`, {
        field,
        movementType: type,
      });
    }
  }
  return null;
}

async function trackingRefusal(
  input: WriteGuardInput,
  m: EntityRecord,
): Promise<WriteGuardBlock | null> {
  const itemId = text(m, "item_id");
  if (itemId === null) return null;
  // An item that does not exist is the reference check's to refuse, with its own code.
  const item = await input.store.get(input.tenantId, "Item", itemId);
  if (item === null) return null;
  const tracking = text(item, "tracking") ?? "none";
  const expiryTracked = item["expiry_tracked"] === true;
  const sku = text(item, "sku");
  const lot = text(m, "lot_number");
  const expiry = day(m["expiry_date"]);
  const serials = serialsOf(m["serial_numbers"]);

  if (lot !== null && tracking === "none") {
    return block(
      422,
      "stock_tracking_not_declared",
      "this item tracks no lots or serials, so a movement of it names no lot; set the item's tracking first if it is lot-tracked",
      { field: "lot_number", tracking, sku },
    );
  }
  if (serials.length > 0 && tracking !== "serial") {
    return block(
      422,
      "stock_tracking_not_declared",
      "this item is not serial-tracked, so a movement of it lists no serial numbers",
      { field: "serial_numbers", tracking, sku },
    );
  }
  if (expiry !== null && !expiryTracked) {
    return block(
      422,
      "stock_tracking_not_declared",
      "this item does not track expiry, so a movement of it names no expiry date; set the item's expiry_tracked first",
      { field: "expiry_date", tracking, sku },
    );
  }
  if (tracking === "lot" && lot === null) {
    return block(
      422,
      "stock_lot_required",
      "this item is lot-tracked, so a movement of it names its lot_number",
      {
        sku,
      },
    );
  }
  if (expiryTracked && expiry === null) {
    return block(
      422,
      "stock_expiry_required",
      "this item tracks expiry, so a movement of it names its expiry_date",
      {
        sku,
      },
    );
  }
  if (tracking === "serial") {
    const qty = toUnits(m["quantity"], QTY_SCALE);
    const units = qty === null ? null : qty < 0n ? -qty : qty;
    if (serials.length === 0) {
      return block(
        422,
        "stock_serials_required",
        "this item is serial-tracked, so a movement of it lists one serial number per unit in serial_numbers",
        { sku },
      );
    }
    if (serials.length > MAX_SERIALS_PER_MOVEMENT) {
      return block(
        422,
        "stock_serials_too_many",
        `one movement lists at most ${MAX_SERIALS_PER_MOVEMENT.toString()} serial numbers; record the rest as further movements`,
        { listed: serials.length, limit: MAX_SERIALS_PER_MOVEMENT },
      );
    }
    if (units === null || units % 1000n !== 0n || units / 1000n !== BigInt(serials.length)) {
      return block(
        422,
        "stock_serials_count_mismatch",
        "a serial-tracked movement lists exactly one serial number per unit, so its quantity is a whole number equal to how many it lists",
        { listed: serials.length, quantity: units === null ? null : renderUnits(units, QTY_SCALE) },
      );
    }
    const seen = new Set<string>();
    const duplicated = new Set<string>();
    for (const sn of serials) {
      if (sn.length === 0) {
        return block(
          422,
          "stock_serials_count_mismatch",
          "a serial number in serial_numbers is empty",
          {
            listed: serials.length,
            quantity: renderUnits(units, QTY_SCALE),
          },
        );
      }
      if (seen.has(sn)) duplicated.add(sn);
      seen.add(sn);
    }
    if (duplicated.size > 0) {
      return block(
        422,
        "stock_serials_duplicated",
        "a movement lists a serial number more than once",
        {
          duplicated: [...duplicated].sort(),
        },
      );
    }
  }
  // One lot of one item has one expiry. Asked as "a movement of this lot naming another expiry",
  // which both Postgres stores answer exactly in one page (`<>` excludes a row with no expiry); the
  // check in `found` is what makes the in-memory store, whose `ne` matches an absent value, agree.
  if (lot !== null && expiry !== null) {
    const other = await anyRow(
      input.store,
      input.tenantId,
      "StockMovement",
      [
        { field: "item_id", op: "eq", value: itemId },
        { field: "lot_number", op: "eq", value: lot },
        { field: "expiry_date", op: "ne", value: expiry },
      ],
      (r) =>
        text(r, "lot_number") === lot &&
        day(r["expiry_date"]) !== null &&
        day(r["expiry_date"]) !== expiry,
    );
    if (other !== null) {
      const recorded = day(other["expiry_date"]);
      return block(
        409,
        "stock_lot_expiry_conflict",
        `lot ${lot} of this item is already recorded with expiry ${recorded ?? "another date"}; one lot has one expiry`,
        { lotNumber: lot, recordedExpiry: recorded, sku },
      );
    }
  }
  return null;
}

async function activeEmployee(
  input: WriteGuardInput,
  field: string,
  id: string,
): Promise<WriteGuardBlock | null> {
  const employee = await input.store.get(input.tenantId, "Employee", id);
  // A missing employee is the reference check's to refuse.
  if (employee === null) return null;
  const status = text(employee, "status");
  if (status !== ACTIVE_EMPLOYEE) {
    return block(
      422,
      "stock_movement_person_not_active",
      `the employee '${field}' names is not active`,
      {
        field,
        employeeStatus: status,
      },
    );
  }
  return null;
}

async function peopleRefusal(
  input: WriteGuardInput,
  m: EntityRecord,
  type: StockMovementType,
): Promise<WriteGuardBlock | null> {
  if (type !== "sample_disbursement" && type !== "destruction") return null;
  const responsible = text(m, "responsible_employee_id");
  const witness = text(m, "witness_employee_id");
  if (
    type === "destruction" &&
    responsible !== null &&
    witness !== null &&
    responsible === witness
  ) {
    return block(
      422,
      "stock_destruction_witness_is_responsible",
      "a destruction is witnessed by an employee other than the one responsible for it",
      { field: "witness_employee_id" },
    );
  }
  for (const [field, id] of [
    ["responsible_employee_id", responsible],
    ["witness_employee_id", witness],
  ] as const) {
    if (id === null) continue;
    const refused = await activeEmployee(input, field, id);
    if (refused !== null) return refused;
  }
  return null;
}

/** The facts two halves of one transfer must share, and the name a mismatch is reported under. */
function pairMismatch(out: EntityRecord, inbound: EntityRecord): string | null {
  if (text(out, "item_id") !== text(inbound, "item_id")) return "item";
  if (toUnits(out["quantity"], QTY_SCALE) !== toUnits(inbound["quantity"], QTY_SCALE))
    return "quantity";
  if (text(out, "lot_number") !== text(inbound, "lot_number")) return "lot";
  if (day(out["expiry_date"]) !== day(inbound["expiry_date"])) return "expiry";
  const a = serialsOf(out["serial_numbers"]).sort();
  const b = serialsOf(inbound["serial_numbers"]).sort();
  if (a.length !== b.length || a.some((s, i) => s !== b[i])) return "serials";
  if (text(out, "warehouse_id") === text(inbound, "warehouse_id")) return "warehouse";
  const destination = text(out, "destination_warehouse_id");
  if (destination !== null && destination !== text(inbound, "warehouse_id")) return "destination";
  return null;
}

async function pairingRefusal(
  input: WriteGuardInput,
  m: EntityRecord,
  type: StockMovementType,
): Promise<WriteGuardBlock | null> {
  if (type === "transfer_out") {
    const destination = text(m, "destination_warehouse_id");
    if (destination !== null && destination === text(m, "warehouse_id")) {
      return block(
        422,
        "stock_transfer_pair_mismatch",
        "a transfer-out's destination is a warehouse other than the one it leaves",
        { mismatch: "destination" },
      );
    }
    return null;
  }
  if (type !== "transfer_in") return null;
  const outId = text(m, "transfer_out_movement_id");
  if (outId === null) return null;
  // Locked, so two receipts of one transfer are decided one after the other: the second reads the
  // first once it has committed and is refused as already received.
  const out = await input.store.getLocked(input.tenantId, "StockMovement", outId, "exclusive");
  if (out === null) return null; // the reference check's to refuse
  if (out["movement_type"] !== "transfer_out") {
    return block(
      422,
      "stock_transfer_pair_mismatch",
      "a transfer-in names the transfer-out it receives, and the movement it names is not one",
      { mismatch: "type", transferOutMovementId: outId },
    );
  }
  const mismatch = pairMismatch(out, m);
  if (mismatch !== null) {
    return block(
      422,
      "stock_transfer_pair_mismatch",
      `a transfer-in receives exactly what its transfer-out sent, from another warehouse; they differ in ${mismatch}`,
      { mismatch, transferOutMovementId: outId },
    );
  }
  const received = await anyRow(
    input.store,
    input.tenantId,
    "StockMovement",
    [{ field: "transfer_out_movement_id", op: "eq", value: outId }],
    (r) => text(r, "transfer_out_movement_id") === outId,
  );
  if (received !== null) {
    return block(
      409,
      "stock_transfer_already_received",
      "this transfer-out has already been received by a transfer-in",
      {
        transferOutMovementId: outId,
        transferInMovementId: String(received["id"]),
      },
    );
  }
  return null;
}

// ---- the custody location -----------------------------------------------------------------------

export const CUSTODY_WAREHOUSE_TYPE = "field_custody";

/**
 * A `field_custody` warehouse names its custodian, only such a warehouse may, and one employee holds
 * at most one active custody location. The last is decided under an exclusive lock on the employee's
 * row, so two locations made for one person at once are decided one after the other.
 */
export function custodyLocationGuard(): WriteGuard {
  return async (input: WriteGuardInput) => {
    if (
      input.entity !== "Warehouse" ||
      (input.operation !== "create" && input.operation !== "update")
    )
      return null;
    const w = input.after;
    const type = text(w, "warehouse_type") ?? "distribution";
    const status = text(w, "status") ?? "active";
    const custodian = text(w, "custodian_employee_id");
    if (type === CUSTODY_WAREHOUSE_TYPE && custodian === null) {
      return block(
        422,
        "warehouse_custodian_required",
        "a field custody location is a person's stock, so it names its custodian_employee_id",
        { field: "custodian_employee_id" },
      );
    }
    if (type !== CUSTODY_WAREHOUSE_TYPE && custodian !== null) {
      return block(
        422,
        "warehouse_custodian_not_custody",
        "only a field_custody warehouse has a custodian; clear custodian_employee_id or make it a field custody location",
        { field: "custodian_employee_id", warehouseType: type },
      );
    }
    if (custodian === null || status !== "active") return null;
    const before = input.before;
    const unchanged =
      input.operation === "update" &&
      before !== null &&
      text(before, "custodian_employee_id") === custodian &&
      (text(before, "warehouse_type") ?? "distribution") === type &&
      (text(before, "status") ?? "active") === status;
    if (unchanged) return null;
    const employee = await input.store.getLocked(
      input.tenantId,
      "Employee",
      custodian,
      "exclusive",
    );
    if (employee === null) return null; // the reference check's to refuse
    if (text(employee, "status") !== ACTIVE_EMPLOYEE) {
      return block(
        422,
        "warehouse_custodian_not_active",
        "a custody location's custodian is an active employee",
        {
          field: "custodian_employee_id",
          employeeStatus: text(employee, "status"),
        },
      );
    }
    const other = await anyRow(
      input.store,
      input.tenantId,
      "Warehouse",
      [{ field: "custodian_employee_id", op: "eq", value: custodian }],
      (r) =>
        text(r, "custodian_employee_id") === custodian &&
        String(r["id"]) !== (input.id ?? "") &&
        text(r, "warehouse_type") === CUSTODY_WAREHOUSE_TYPE &&
        (text(r, "status") ?? "active") === "active",
    );
    if (other !== null) {
      return block(
        409,
        "custody_location_exists",
        "this employee already holds an active custody location; close or deactivate it first",
        { custodianEmployeeId: custodian, existingWarehouseId: String(other["id"]) },
      );
    }
    return null;
  };
}
