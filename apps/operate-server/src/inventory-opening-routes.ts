import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  currencyMinorUnits,
  isRevaluationEntryOf,
  isStockedItem,
  openingStockQuantity,
  openingStockValue,
  QTY_SCALE,
  renderMoney,
  renderUnits,
  revaluationEntrySuffix,
  STANDARD_COST_SCALE,
  toUnits,
  type ExtraGatewayRoute,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import { refusalOf, writtenRecordId, type OperationDispatcher } from "./operation-dispatch.js";

/**
 * Opening stock (ADR-0594): the value of the stock that was on hand before inventory posting began,
 * posted once per item and warehouse — Dr inventory, Cr opening balance equity, at standard cost.
 *
 * Two routes an administrator calls, and why not a job: an opening balance is a one-time decision
 * about the ledger that a person answers for, so it is written **as that person**, through the
 * gateway's own `inventoryOpeningBalance.create`, with their grant (the administrator's alone), the
 * write guards, the effect that posts the entry and the audit row naming them. A job would run as
 * `--job-actor-role`, a bounded escalation (ADR-0430) nobody asked for here, and would post without a
 * person having looked at the figures. The plan route shows them first; the post route writes them.
 *
 * The plan is a preview computed from what the caller can read. The figures written are the effect's,
 * computed again under a lock on the stock level, so a movement between the plan and the post moves
 * the opening quantity of neither: each movement changes the level and the movement ledger together.
 */

export const INVENTORY_OPENING_OPERATIONS = {
  plan: "inventoryOpening.plan",
  post: "inventoryOpening.post",
} as const;

/** Most stock levels the plan reads; past it, it refuses rather than plan from part of them. */
export const INVENTORY_OPENING_LEVEL_CEILING = 5_000;
/** Most movements of one item the plan reads. */
export const INVENTORY_OPENING_PLAN_MOVEMENT_CEILING = 50_000;

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}
function refuse(status: number, error: string, detail: string): HandlerOutput {
  return json(status, { error, detail });
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: readonly string[],
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) => ({ kind: "literal", value: s }));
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

function str(r: Rec | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A read the route made as the caller that was refused, passed back as it was answered. */
class Answered extends Error {
  constructor(readonly output: HandlerOutput) {
    super("answered");
  }
}

/** Where one item's stock in one warehouse stands. */
export const OPENING_PLAN_STATUSES = [
  "posted",
  "ready",
  "nothing_to_value",
  "no_standard_cost",
  "not_stocked",
  "revalued",
] as const;
export type OpeningPlanStatus = (typeof OPENING_PLAN_STATUSES)[number];

export interface OpeningPlanRow {
  readonly itemId: string;
  readonly sku: string | null;
  readonly warehouseId: string;
  readonly warehouseCode: string | null;
  readonly quantityOnHand: string;
  readonly movementsNet: string;
  readonly openingQuantity: string;
  readonly standardCost: string | null;
  readonly openingValue: string | null;
  readonly currency: string;
  readonly status: OpeningPlanStatus;
  readonly openingBalanceId: string | null;
}

export function buildInventoryOpeningRoutes(
  wiring: { readonly now?: () => Date },
  dispatcherOf: () => OperationDispatcher | null,
): readonly ExtraGatewayRoute[] {
  const now = wiring.now ?? (() => new Date());

  interface Caller {
    readonly principal: ResolvedPrincipal;
    readonly dispatcher: OperationDispatcher;
    readonly requestId: string;
  }

  const callerOf = (
    principal: ResolvedPrincipal | null,
    requestId: string,
  ): Caller | HandlerOutput => {
    if (principal === null || principal.tenantId === null)
      return refuse(401, "tenant_required", "request principal has no tenant");
    const dispatcher = dispatcherOf();
    if (dispatcher === null)
      return refuse(503, "inventory_opening_unavailable", "this gateway is not ready to answer");
    return { principal, dispatcher, requestId };
  };

  const call = async (
    c: Caller,
    operationId: string,
    params: Record<string, string>,
    body: Rec | null,
    query?: Record<string, string>,
  ): Promise<HandlerOutput> => {
    const r = await c.dispatcher.dispatch({
      operationId,
      principal: c.principal,
      params,
      body,
      ...(query !== undefined ? { query } : {}),
      requestId: c.requestId,
      at: now(),
    });
    if (r.kind === "not_served") {
      throw new Answered(
        refuse(
          503,
          "inventory_opening_unavailable",
          `this deployment does not serve ${operationId}`,
        ),
      );
    }
    return r.output;
  };

  const listAll = async (
    c: Caller,
    entity: string,
    query: Record<string, string>,
    ceiling: number,
    computing: string,
  ) => {
    const rows: Rec[] = [];
    let cursor: string | null = null;
    for (;;) {
      const out = await call(c, `${entity}.list`, {}, null, {
        ...query,
        limit: "500",
        ...(cursor !== null ? { cursor } : {}),
      });
      if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
      const body = out.body as { data?: Rec[]; page?: { nextCursor?: string | null } };
      rows.push(...(body.data ?? []));
      if (rows.length > ceiling) {
        throw new Answered(
          refuse(
            422,
            "read_ceiling_exceeded",
            `more than ${ceiling.toString()} rows for ${computing}; this plan is not given from part of them`,
          ),
        );
      }
      cursor = body.page?.nextCursor ?? null;
      if (cursor === null) return rows;
    }
  };

  const read = async (c: Caller, entity: string, id: string): Promise<Rec | null> => {
    const out = await call(c, `${entity}.read`, { id }, null);
    if (out.kind === "json" && out.status === 404) return null;
    if (out.kind !== "json" || out.status >= 400) throw new Answered(out);
    return out.body as Rec;
  };

  const guarded =
    (fn: Handler): Handler =>
    async (input) => {
      try {
        return await fn(input);
      } catch (err) {
        if (err instanceof Answered) return err.output;
        throw err;
      }
    };

  /** Every stock level the caller can read, with what its opening value would be. */
  const planFor = async (c: Caller): Promise<OpeningPlanRow[]> => {
    const levels = await listAll(
      c,
      "stockLevel",
      {},
      INVENTORY_OPENING_LEVEL_CEILING,
      "the stock levels",
    );
    const existing = await listAll(
      c,
      "inventoryOpeningBalance",
      {},
      INVENTORY_OPENING_LEVEL_CEILING,
      "the opening stock values",
    );
    const posted = new Map(
      existing.map(
        (r) =>
          [
            `${str(r, "item_id") ?? ""}\u0000${str(r, "warehouse_id") ?? ""}`,
            str(r, "id"),
          ] as const,
      ),
    );
    const items = new Map<string, Rec | null>();
    const warehouses = new Map<string, Rec | null>();
    const movementsOf = new Map<string, Rec[]>();
    const revalued = new Map<string, boolean>();
    const rows: OpeningPlanRow[] = [];
    for (const level of levels) {
      const itemId = str(level, "item_id");
      const warehouseId = str(level, "warehouse_id");
      if (itemId === null || warehouseId === null) continue;
      if (!items.has(itemId)) items.set(itemId, await read(c, "item", itemId));
      if (!warehouses.has(warehouseId))
        warehouses.set(warehouseId, await read(c, "warehouse", warehouseId));
      if (!movementsOf.has(itemId)) {
        movementsOf.set(
          itemId,
          await listAll(
            c,
            "stockMovement",
            { item_id: itemId },
            INVENTORY_OPENING_PLAN_MOVEMENT_CEILING,
            "one item's movements",
          ),
        );
      }
      if (!revalued.has(itemId)) {
        const marked = await listAll(
          c,
          "journalEntry",
          { "entry_number[contains]": revaluationEntrySuffix(itemId) },
          1_000,
          "one item's revaluation entries",
        );
        revalued.set(
          itemId,
          marked.some((e) => isRevaluationEntryOf(str(e, "entry_number") ?? "", itemId)),
        );
      }
      const item = items.get(itemId) ?? null;
      const currency = (str(item, "currency") ?? "USD").toUpperCase();
      const onHand = toUnits(level["quantity_on_hand"], QTY_SCALE) ?? 0n;
      const movements = (movementsOf.get(itemId) ?? []).filter(
        (m) => str(m, "warehouse_id") === warehouseId,
      );
      const quantity = openingStockQuantity(onHand, movements);
      const std = toUnits(item?.["standard_cost"], STANDARD_COST_SCALE);
      const value =
        std !== null && std > 0n && quantity > 0n
          ? openingStockValue(std, quantity, currency)
          : null;
      const existingId = posted.get(`${itemId}\u0000${warehouseId}`) ?? null;
      const status: OpeningPlanStatus =
        existingId !== null
          ? "posted"
          : item !== null && !isStockedItem(item)
            ? "not_stocked"
            : quantity <= 0n
              ? "nothing_to_value"
              : std === null || std === 0n
                ? "no_standard_cost"
                : revalued.get(itemId) === true
                  ? "revalued"
                  : value === null || value === 0n
                    ? "nothing_to_value"
                    : "ready";
      rows.push({
        itemId,
        sku: str(item, "sku"),
        warehouseId,
        warehouseCode: str(warehouses.get(warehouseId), "code"),
        quantityOnHand: renderUnits(onHand, QTY_SCALE),
        movementsNet: renderUnits(onHand - quantity, QTY_SCALE),
        openingQuantity: renderUnits(quantity, QTY_SCALE),
        standardCost: std === null ? null : renderUnits(std, STANDARD_COST_SCALE),
        // A revalued pair is posted at the cost its poster names (ADR-0599), so the value at today's
        // standard is not what would be posted and is not offered as if it were.
        openingValue:
          value === null || status === "revalued"
            ? null
            : renderMoney(value, currencyMinorUnits(currency)),
        currency,
        status,
        openingBalanceId: existingId,
      });
    }
    return rows;
  };

  const totals = (rows: readonly OpeningPlanRow[]) => {
    const byCurrency = new Map<string, bigint>();
    for (const r of rows) {
      if (r.status !== "ready" || r.openingValue === null) continue;
      byCurrency.set(
        r.currency,
        (byCurrency.get(r.currency) ?? 0n) + (toUnits(r.openingValue, 3) ?? 0n),
      );
    }
    return [...byCurrency.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, units]) => ({
        currency,
        openingValue: renderMoney(units, currencyMinorUnits(currency)),
      }));
  };

  const plan: Handler = guarded(async ({ principal, request }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const rows = await planFor(c);
    return json(200, {
      data: rows,
      counts: Object.fromEntries(
        OPENING_PLAN_STATUSES.map((s) => [s, rows.filter((r) => r.status === s).length]),
      ),
      readyTotals: totals(rows),
    });
  });

  const PostBody = z
    .object({
      pairs: z
        .array(
          z
            .object({
              itemId: z.string().min(1).max(64),
              warehouseId: z.string().min(1).max(64),
              // The standard cost the item carried before its first revaluation (ADR-0599), for a
              // pair the plan reports `revalued`; refused by the effect on an item never revalued.
              preRevaluationStandardCost: z
                .string()
                .regex(
                  /^\d{1,10}(\.\d{1,4})?$/,
                  "preRevaluationStandardCost is a cost with at most four decimal places",
                )
                .optional(),
            })
            .strict(),
        )
        .min(1)
        .max(INVENTORY_OPENING_LEVEL_CEILING)
        .optional(),
    })
    .strict();

  /**
   * Posts every pair the plan finds ready (or only the pairs named), each its own write: one pair
   * refused leaves the others posted, and posting again posts only what is still unposted, since a
   * posted pair is `posted` in the plan and refused by name if named.
   */
  const post: Handler = guarded(async ({ principal, request, parsedBody }) => {
    const c = callerOf(principal, request.id);
    if ("kind" in c) return c;
    const body = PostBody.safeParse(parsedBody ?? {});
    if (!body.success)
      return refuse(400, "invalid_request", body.error.issues[0]?.message ?? "invalid body");
    const rows = await planFor(c);
    const named = body.data.pairs;
    const targets: {
      readonly itemId: string;
      readonly warehouseId: string;
      readonly cost?: string;
    }[] =
      named === undefined
        ? rows.filter((r) => r.status === "ready")
        : named.map((p) => ({
            itemId: p.itemId,
            warehouseId: p.warehouseId,
            ...(p.preRevaluationStandardCost !== undefined
              ? { cost: p.preRevaluationStandardCost }
              : {}),
          }));
    const postedRows: Rec[] = [];
    const refused: { itemId: string; warehouseId: string; error: string; detail: string | null }[] =
      [];
    for (const t of targets) {
      const out = await call(
        c,
        "inventoryOpeningBalance.create",
        {},
        {
          item_id: t.itemId,
          warehouse_id: t.warehouseId,
          ...(t.cost !== undefined ? { pre_revaluation_standard_cost: t.cost } : {}),
        },
      );
      const r = refusalOf(out);
      if (r !== null) {
        // The caller may not post at all: the same answer for every pair, so it is answered once.
        if (
          postedRows.length === 0 &&
          refused.length === 0 &&
          out.kind === "json" &&
          out.status === 403
        )
          return out;
        refused.push({
          itemId: t.itemId,
          warehouseId: t.warehouseId,
          error: r.code,
          detail: r.detail,
        });
        continue;
      }
      const id = writtenRecordId(out);
      const written = id === null ? null : await read(c, "inventoryOpeningBalance", id);
      postedRows.push({
        id,
        itemId: t.itemId,
        warehouseId: t.warehouseId,
        openingQuantity: written?.["opening_quantity"] ?? null,
        standardCost: written?.["standard_cost"] ?? null,
        openingValue: written?.["opening_value"] ?? null,
        currency: written?.["currency"] ?? null,
        journalEntryId: written?.["journal_entry_id"] ?? null,
      });
    }
    return json(refused.length === 0 ? 200 : 207, { posted: postedRows, refused });
  });

  const O = INVENTORY_OPENING_OPERATIONS;
  return [
    { route: route(O.plan, "GET", ["v1", "inventory", "opening-balances", "plan"]), handler: plan },
    {
      route: route(O.post, "POST", ["v1", "inventory", "opening-balances", "post"]),
      handler: post,
    },
  ];
}
