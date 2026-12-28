import { readFileSync } from "node:fs";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { PermissionMap, RoleDefinition, RoleName } from "@crossengin/auth";
import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import type { FieldType } from "@crossengin/types/meta-schema";
import { describe, expect, it } from "vitest";

import { buildAssociationListHandler, manifestAssociationRoutes } from "./association.js";
import {
  DEFAULT_PAGE_SIZE,
  ID_FILTER_OPS,
  MAX_PAGE_SIZE,
  RESERVED_LIST_PARAMS,
  listConfigForEntity,
  parseListQuery,
  type ListConfig,
} from "./list-query.js";
import {
  LIST_PARAMETER_COMPLEMENT_NOTE,
  associationListParameters,
  filterValueTypes,
  listQueryParameters,
  type ParameterDoc,
} from "./openapi-list-params.js";
import {
  FILTER_OPS,
  matchesFilter,
  type ConditionalRemove,
  type ConditionalUpdate,
  type EntityRecord,
  type EntityStore,
  type ListPage,
} from "./store.js";

/**
 * The real pack, unresolved, because `erp-core` declares no `meta.extends` — so `resolveManifest`
 * over it is a no-op for every field this module reads, and the sibling `openapi-schema.test.ts`
 * takes the same shortcut. Measured identical either way: resolved and unresolved core both give
 * `Invoice` 6 sortable / 7 filterable / 2 searchable fields at `defaultLimit: 100`.
 */
const CORE: Manifest = buildErpCorePack();
const ENTITY_NAMES: readonly string[] = (CORE.entities ?? []).map((e) => e.name);

/** Every core entity's config, derived once — the fence below walks all of them. */
const CONFIGS: ReadonlyArray<readonly [string, ListConfig]> = ENTITY_NAMES.map((name) => [
  name,
  listConfigForEntity(CORE, name),
]);

/**
 * A config with every optional surface populated, so the fixed-parameter census below sees all six
 * rather than the four an entity with no list view emits.
 */
const RICH: ListConfig = {
  defaultLimit: 25,
  maxLimit: 250,
  defaultSort: [{ field: "name", direction: "asc" }],
  sortableFields: ["name", "total"],
  filterableFields: ["name", "total"],
  searchableFields: ["name"],
  fields: ["id", "name", "total", "secret"],
};

/** Splits an emitted parameter name into the field and operator it addresses. */
function addressed(name: string): { readonly field: string; readonly op: string } {
  const m = /^([^[]+)(?:\[([a-z_]+)\])?$/.exec(name);
  return { field: m![1]!, op: m![2] ?? "eq" };
}

const filterParams = (
  params: readonly ParameterDoc[],
  config: ListConfig,
): readonly ParameterDoc[] =>
  params.filter((p) => config.filterableFields.includes(addressed(p.name).field));

// The record's own `id` filter (ADR-0599) is a filter on every entity, not a fixed parameter.
const fixedParams = (
  params: readonly ParameterDoc[],
  config: ListConfig,
): readonly ParameterDoc[] =>
  params.filter((p) => {
    const field = addressed(p.name).field;
    return !config.filterableFields.includes(field) && field !== "id";
  });

/** A representative value for a fixed parameter — `?q=` must be non-blank to be read at all. */
const probeValue = (name: string): string => (name === "q" ? "term" : "x");

// ---------------------------------------------------------------------------------------------
// 1. The fence: the emitted set IS the set `parseListQuery` serves, in both directions.
// ---------------------------------------------------------------------------------------------

describe("listQueryParameters — every emitted parameter is one the parser serves", () => {
  it("emits no parameter `parseListQuery` reports unserved, across every core entity", () => {
    const offenders: string[] = [];
    let examined = 0;
    for (const [entity, config] of CONFIGS) {
      for (const p of listQueryParameters(config)) {
        examined += 1;
        const { unserved } = parseListQuery({ [p.name]: probeValue(p.name) }, config);
        if (unserved.length > 0) {
          offenders.push(`${entity}.${p.name}: ${unserved[0]!.reason}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // A floor first, because an empty emission would satisfy the assertion above vacuously.
    expect(examined).toBeGreaterThan(1500);
    // Then the measured figure: 53 core entities, 1,874 parameters (245 fixed + 1,629 filter, at
    // 1 + FILTER_OPS.length per filterable field over the 47 entities that declare one). It is the
    // same 1,874 the assembled document carries on its list operations, counted independently — so
    // a pack edit fails here and the figure gets re-derived rather than carried forward stale. It
    // was 1,774 until `BillLine.purchase_order_line_id` (indexed, so filterable) added nine, and
    // 1,783 until `FiscalPeriod` gained a lifecycle, whose state field is filterable, adding nine more,
    // and 1,792 until ADR-0504's BankAccount and BankStatementLine and Payment's line reference, and
    // 1,895 until ADR-0522 gave StockMovement a list view and the movement and Warehouse new references,
    // and 2,005 until ADR-0529's `ExchangeRate.basis` made that entity searchable, adding its `q`,
    // and 2,006 until ADR-0539's `Invoice.debit_note_of` (indexed, so filterable) added nine,
    // and 2,015 until ADR-0556's `Invoice.preceding_invoice_id` (indexed too) added nine more.
    // 2024 over 54 entities until ADR-0565's Activity and Lead conversion links and ADR-0564's
    // recruiting four; 2,403 over 59 until ADR-0594's BankStatementBalance and InventoryOpeningBalance;
    // 2,447 until ADR-0599 described `id`, `id[eq]` and `id[in]` on every one, 2,630 over 61 until
    // ADR-0606's seven payroll entities, 3,089 until ADR-0617's three settlement entry references,
    // 3,116 until ADR-0624 gave BankStatementBalance a list view (its columns filterable), 3,181
    // until ADR-0626's `GratuitySettlement.payment_reversal_entry_id` added nine, 3,190 over 68 until
    // ADR-0645's GratuityRepayment.
    expect(examined).toBe(3262);
    expect(CONFIGS.length).toBe(69);
  });

  it("round-trips every filter parameter to exactly one filter on that field and operator", () => {
    const offenders: string[] = [];
    let examined = 0;
    for (const [entity, config] of CONFIGS) {
      for (const p of filterParams(listQueryParameters(config), config)) {
        examined += 1;
        const { field, op } = addressed(p.name);
        const { filters } = parseListQuery({ [p.name]: "x" }, config).query;
        if (filters.length !== 1) {
          offenders.push(`${entity}.${p.name}: ${String(filters.length)} filters`);
          continue;
        }
        const got = filters[0]!;
        if (got.field !== field || (got.op ?? "eq") !== op) {
          offenders.push(`${entity}.${p.name}: got ${got.field}[${String(got.op)}]`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // Measured: 48 of core's 54 entities declare a filterable field, giving 1,647 filter
    // parameters at nine apiece (1,557 before ADR-0504, 1,647 before ADR-0522's StockMovement view,
    // 1,755 before ADR-0539's `Invoice.debit_note_of`, 1,764 before ADR-0556's
    // `Invoice.preceding_invoice_id`, 1,773 before ADR-0565's Activity and ADR-0564's recruiting,
    // 2,124 before ADR-0594's two entities, 2,160 before ADR-0606's payroll, 2,556 before ADR-0617's
    // three settlement entry references, 2,583 before ADR-0624's BankStatementBalance list view, 2,646
    // before ADR-0626's payment reversal entry reference, 2,655 before ADR-0645's GratuityRepayment).
    expect(examined).toBe(2718);
  });

  it("emits only field names `FILTER_KEY_RE` can parse, so no listed filter is inert", () => {
    // The pattern is module-private in `list-query.ts`, and this is its consequence rather than a
    // copy of it: a field whose name starts with a capital or a digit parses as no filter key at
    // all, so the parameter would be listed and the server would ignore it — which the round-trip
    // above also catches, and this says plainly which property is load-bearing.
    const unparseable: string[] = [];
    for (const [entity, config] of CONFIGS) {
      for (const field of config.filterableFields) {
        if (!/^[a-z][a-z0-9_]*$/.test(field)) unparseable.push(`${entity}.${field}`);
      }
    }
    expect(unparseable).toEqual([]);
  });

  it("emits no parameter whose name a reserved parameter would swallow", () => {
    // `parseListQuery` `continue`s on a reserved key before it ever reaches `parseFilterKey`, so a
    // field literally called `limit` or `q` would be listed as a filter and be unreachable as one.
    const reserved = new Set<string>(RESERVED_LIST_PARAMS);
    const collisions: string[] = [];
    for (const [entity, config] of CONFIGS) {
      for (const field of config.filterableFields) {
        if (reserved.has(field)) collisions.push(`${entity}.${field}`);
      }
    }
    expect(collisions).toEqual([]);
  });

  it("the `in` form yields a list, from a comma-split value and from a repeated parameter", () => {
    const config = listConfigForEntity(CORE, "Invoice");
    const names = listQueryParameters(config).map((p) => p.name);
    expect(names).toContain("state[in]");
    expect(parseListQuery({ "state[in]": "draft,sent" }, config).query.filters).toEqual([
      { field: "state", op: "in", value: ["draft", "sent"] },
    ]);
    expect(parseListQuery({ "state[in]": ["draft", "sent"] }, config).query.filters).toEqual([
      { field: "state", op: "in", value: ["draft", "sent"] },
    ]);
  });
});

describe("listQueryParameters — the complement is omitted and refused, not omitted and ignored", () => {
  const config = listConfigForEntity(CORE, "Invoice");
  const names = new Set(listQueryParameters(config).map((p) => p.name));

  it("omits a declared field this entity declines to filter, and the parser refuses it", () => {
    // `id` is filtered on every entity since ADR-0599 (with `eq` and `in` only), so it is not
    // among the declined.
    const declined = config.fields.filter(
      (f) => !config.filterableFields.includes(f) && f !== "id",
    );
    expect(declined.length).toBeGreaterThan(5);
    expect(names.has("id")).toBe(true);
    expect(names.has("id[in]")).toBe(true);
    expect(names.has("id[gt]")).toBe(false);
    for (const field of declined) {
      expect(names.has(field)).toBe(false);
      for (const op of FILTER_OPS) expect(names.has(`${field}[${op}]`)).toBe(false);
      expect(parseListQuery({ [field]: "x" }, config).unserved).toEqual([
        { surface: "filter", reason: "not_filterable", field },
      ]);
    }
  });

  it("omits an operator outside FILTER_OPS, and the parser refuses it on a filterable field", () => {
    expect(names.has("state[regex]")).toBe(false);
    expect(parseListQuery({ "state[regex]": "x" }, config).unserved).toEqual([
      { surface: "filter", reason: "operator_not_served", field: "state" },
    ]);
  });

  it("omits a name that is no field of the entity, and the parser ignores it", () => {
    expect(names.has("utm_source")).toBe(false);
    const parsed = parseListQuery({ utm_source: "ad" }, config);
    expect(parsed.unserved).toEqual([]);
    expect(parsed.query.filters).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// 2. The fixed-parameter map is total over `RESERVED_LIST_PARAMS`.
// ---------------------------------------------------------------------------------------------

describe("the fixed parameters are exactly RESERVED_LIST_PARAMS", () => {
  const emitted = fixedParams(listQueryParameters(RICH), RICH).map((p) => p.name);

  it("emits every reserved parameter and nothing besides, compared as sets both ways", () => {
    expect([...emitted].sort()).toEqual([...RESERVED_LIST_PARAMS].sort());
    for (const name of RESERVED_LIST_PARAMS) expect(emitted).toContain(name);
    for (const name of emitted) expect(RESERVED_LIST_PARAMS as readonly string[]).toContain(name);
    expect(emitted.length).toBe(RESERVED_LIST_PARAMS.length);
  });

  it("does not emit them in the constant's order, so only a set comparison is sound", () => {
    // Measured: emission is limit, cursor, sort, order, q, fields while the constant declares
    // fields before q. Pinned so nobody "tidies" the assertion above into an array equality that
    // would then fail for a reason having nothing to do with coverage.
    expect(emitted).not.toEqual([...RESERVED_LIST_PARAMS]);
    expect(new Set(emitted)).toEqual(new Set(RESERVED_LIST_PARAMS));
  });

  it("marks every parameter it emits optional and in the query", () => {
    for (const p of listQueryParameters(RICH)) {
      expect(p.in).toBe("query");
      expect(p.required).toBe(false);
      expect(p.description.length).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// 3. sort/order and q are omitted where the config declares no such field.
// ---------------------------------------------------------------------------------------------

describe("sort/order and q are omitted where the config has no field for them", () => {
  const noSortable = CONFIGS.filter(([, c]) => c.sortableFields.length === 0);
  const noSearchable = CONFIGS.filter(([, c]) => c.searchableFields.length === 0);

  it("reproduces the doc comment's measurement on the packs available here", () => {
    // The doc comment's figure is 243 of 375 with no sortable field and 23 with no searchable one,
    // across the seven resolved packs. Re-derived independently over all seven: **exactly 243 of
    // 375 and 23**, so the claim reproduced then (each new core entity reaches all seven packs, so ADR-0508's entity,
    // with no view and no text field, adds one to each figure per pack — 250 of 382 and 30, by
    // construction rather than re-measured). Only core and retail are dependencies of this
    // package, so what is asserted here is core's share — 35 of 54 and 3 of 54 today (36 of 54 and 4 of 54
    // before ADR-0522's StockMovement view and ADR-0529's ExchangeRate.basis; 35 of 53 and 3 of 53 before
    // ADR-0508's share entity, which has no view and no text field; 34 of 51 before
    // ADR-0504's two entities, one with a view) — plus the floor that both states have a real member,
    // which is the property the omission below rests on.
    expect(CONFIGS.length).toBe(69);
    // 36 until ADR-0522 gave StockMovement a list view. No searchable field: 4 until ADR-0529's
    // `ExchangeRate.basis`, its first text field. 37 since ADR-0594's two entities, neither with a view;
    // 36 since ADR-0624 gave BankStatementBalance one.
    expect(noSortable.length).toBe(36);
    // 3 until ADR-0564: JobApplication and Interview carry text only in classified fields.
    expect(noSearchable.length).toBe(5);
    expect(noSortable.length).toBeGreaterThan(0);
    expect(noSearchable.length).toBeGreaterThan(0);
  });

  it("omits sort and order for a real pack entity with no sortable field", () => {
    // `Contact` at the time of writing; taken from the measured set rather than named, so a pack
    // edit moves the fixture instead of breaking the test for the wrong reason. The first entity
    // with a filterable field too, so the omission is shown against a config that emits something.
    const found = noSortable.find(([, c]) => c.filterableFields.length > 0);
    expect(found, "no core entity has filterable fields and no sortable field").toBeDefined();
    const [, config] = found!;
    expect(config.sortableFields).toEqual([]);
    const names = listQueryParameters(config).map((p) => p.name);
    expect(names).not.toContain("sort");
    expect(names).not.toContain("order");
    expect(names).toContain("limit");
    expect(names).toContain("cursor");
    expect(names.length).toBeGreaterThan(2);
  });

  it("omits q for a real pack entity with no searchable field", () => {
    const [, config] = noSearchable[0]!;
    expect(config.searchableFields).toEqual([]);
    expect(listQueryParameters(config).map((p) => p.name)).not.toContain("q");
  });

  it("never emits a sort that admits nothing, and admits exactly the keys the list honours (ADR-0620)", () => {
    for (const [entity, config] of CONFIGS) {
      const sort = listQueryParameters(config).find((p) => p.name === "sort");
      if (config.sortableFields.length === 0) {
        expect(sort, entity).toBeUndefined();
        continue;
      }
      const pattern = new RegExp((sort!.schema as { pattern: string }).pattern);
      for (const f of config.sortableFields) expect(pattern.test(f), entity).toBe(true);
      const three = [...config.sortableFields, ...config.sortableFields].slice(0, 3).join(",");
      expect(pattern.test(three), entity).toBe(true);
      expect(pattern.test(`${three},${config.sortableFields[0]!}`), entity).toBe(false);
      expect(pattern.test("not_a_field_anywhere"), entity).toBe(false);
      const order = listQueryParameters(config).find((p) => p.name === "order");
      const op = new RegExp((order!.schema as { pattern: string }).pattern);
      expect(op.test("desc"), entity).toBe(true);
      expect(op.test("asc,desc,asc"), entity).toBe(true);
      expect(op.test("up"), entity).toBe(false);
    }
  });

  it("emits sort and order together, never one without the other", () => {
    for (const [entity, config] of CONFIGS) {
      const names = listQueryParameters(config).map((p) => p.name);
      expect(names.includes("sort"), entity).toBe(names.includes("order"));
    }
  });

  it("is right that `fields` is accepted on the single-record read as well as the list", () => {
    // The prose claims a second surface, which the parameter list itself cannot show because the
    // read operation carries no parameters from this module. `handlers.ts` calls
    // `parseFields(request.query)` in exactly two arms — `list` and `read` — so the claim is joined
    // to the code that honours it rather than left as a sentence.
    const fields = listQueryParameters(RICH).find((p) => p.name === "fields")!;
    expect(fields.description).toContain("single-record read");
    const source = readFileSync(new URL("./handlers.ts", import.meta.url), "utf8");
    expect(source.split("parseFields(request.query)").length - 1).toBe(2);
  });

  it("names the searchable fields in q's description, so the OR group is legible", () => {
    const config = listConfigForEntity(CORE, "Invoice");
    const q = listQueryParameters(config).find((p) => p.name === "q")!;
    for (const field of config.searchableFields) expect(q.description).toContain(field);
    expect(config.searchableFields.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// 4. One bare form plus one parameter per FILTER_OPS member, derived.
// ---------------------------------------------------------------------------------------------

describe("a filterable field gets the bare form plus one parameter per served operator", () => {
  it("emits 1 + FILTER_OPS.length parameters per filterable field, on every core entity", () => {
    const perField = 1 + FILTER_OPS.length;
    for (const [entity, config] of CONFIGS) {
      const params = listQueryParameters(config);
      expect(filterParams(params, config).length, entity).toBe(
        config.filterableFields.length * perField,
      );
      // Plus the record's own id (ADR-0599): the bare form and one per `ID_FILTER_OPS` member.
      const idParams = params.filter((p) => addressed(p.name).field === "id").map((p) => p.name);
      expect(idParams, entity).toEqual(["id", ...ID_FILTER_OPS.map((op) => `id[${op}]`)]);
      expect(params.length, entity).toBe(
        fixedParams(params, config).length +
          config.filterableFields.length * perField +
          idParams.length,
      );
    }
  });

  it("emits exactly the operators FILTER_OPS declares, as a set, for one field", () => {
    const config = listConfigForEntity(CORE, "Invoice");
    const field = config.filterableFields[0]!;
    const ops = listQueryParameters(config)
      .filter((p) => addressed(p.name).field === field && p.name !== field)
      .map((p) => addressed(p.name).op);
    expect([...ops].sort()).toEqual([...FILTER_OPS].sort());
    // Derived, never a literal 8: a ninth operator moves this with the code.
    expect(ops.length).toBe(FILTER_OPS.length);
  });

  it("describes the bare form as the eq it parses to, rather than leaving it out", () => {
    const config = listConfigForEntity(CORE, "Invoice");
    const field = config.filterableFields[0]!;
    const bare = listQueryParameters(config).find((p) => p.name === field)!;
    expect(bare.description).toContain("equal to");
    expect(parseListQuery({ [field]: "x" }, config).query.filters).toEqual([
      { field, op: "eq", value: "x" },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// 5. A filter parameter's schema is a string, and the reason behind it.
// ---------------------------------------------------------------------------------------------

describe("a filter parameter's schema is a string and never the field's declared type", () => {
  const fieldTypes = (entity: string): ReadonlyMap<string, FieldType> => {
    const ent = (CORE.entities ?? []).find((e) => e.name === entity)!;
    return new Map(resolvedFields(ent, CORE.traits ?? []).map((f) => [f.name, f.type]));
  };

  it("gives every filter parameter exactly {type: string}, across every core entity", () => {
    let examined = 0;
    for (const [entity, config] of CONFIGS) {
      for (const p of filterParams(listQueryParameters(config), config)) {
        examined += 1;
        expect(p.schema, `${entity}.${p.name}`).toEqual({ type: "string" });
      }
    }
    expect(examined).toBe(2718);
  });

  it("gives a numeric field's filter a string schema, with the type in the description only", () => {
    const config = listConfigForEntity(CORE, "Invoice");
    const types = filterValueTypes(config, fieldTypes("Invoice"));
    // `Invoice.total` is a `decimal`, so its comparison type is `numeric` — the one place a
    // `type: "number"` would look right.
    expect(types["total"]).toBe("numeric");
    const params = listQueryParameters(config, types);
    const gt = params.find((p) => p.name === "total[gt]")!;
    expect(gt.schema).toEqual({ type: "string" });
    expect(gt.description).toContain("numeric");
    for (const p of filterParams(params, config)) {
      const schema = p.schema as { type?: string; format?: string };
      expect(schema.type, p.name).toBe("string");
      expect(schema.format, p.name).toBeUndefined();
    }
  });

  it("holds the reason: an uncomparable value is answered, never refused or raised", () => {
    // The doc comment's reason is about the SQL, and it is correct there — `filterPredicate` in
    // `operate-runtime-pg`'s `list-sql.ts` returns the constant `TRUE` for `ne` and `FALSE`
    // otherwise. What this package can see is the in-memory store, and it agrees on the half the
    // schema decision rests on: every operator answers a boolean, so `?total[gt]=n/a` is a 200 with
    // no rows rather than a 400 the schema could have prevented.
    const record: EntityRecord = { id: "x", total: 10 };
    for (const op of FILTER_OPS) {
      expect(typeof matchesFilter(record, { field: "total", op, value: "n/a" })).toBe("boolean");
    }
    expect(matchesFilter(record, { field: "total", op: "gt", value: "n/a" })).toBe(false);
    expect(matchesFilter(record, { field: "total", op: "eq", value: "n/a" })).toBe(false);
    expect(matchesFilter(record, { field: "total", op: "ne", value: "n/a" })).toBe(true);
    // And the divergence the doc comment does not mention, pinned rather than asserted away: the
    // in-memory store answers `lt`/`lte` TRUE for the same uncomparable value, where the SQL
    // answers FALSE — `compareValues` falls through to `localeCompare`, and "10" sorts before
    // "n/a". So `?total[lt]=n/a` returns every row on `--store memory` and none on either Postgres
    // store. It changes nothing about the schema (a string is right either way) and is a real
    // store-parity divergence; see the findings in this increment's report.
    expect(matchesFilter(record, { field: "total", op: "lt", value: "n/a" })).toBe(true);
    expect(matchesFilter(record, { field: "total", op: "lte", value: "n/a" })).toBe(true);
  });

  it("omits the type note entirely when no value types are supplied", () => {
    // The live call site passes none, so this is the branch every emitted document takes today.
    const config = listConfigForEntity(CORE, "Invoice");
    const gt = listQueryParameters(config).find((p) => p.name === "total[gt]")!;
    expect(gt.description).not.toContain("Compared as");
    expect(gt.schema).toEqual({ type: "string" });
  });

  it("filterValueTypes names only filterable fields, and only those with a known type", () => {
    const config = listConfigForEntity(CORE, "Invoice");
    const types = filterValueTypes(config, fieldTypes("Invoice"));
    for (const field of Object.keys(types)) expect(config.filterableFields).toContain(field);
    expect(filterValueTypes(config, new Map())).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------
// 6. `limit` is not interchangeable between the two parsers.
// ---------------------------------------------------------------------------------------------

/** A minimal association reader: one link, one record, enough to reach `parseAssocLimit`. */
class LinkStore implements EntityStore {
  async list(): Promise<readonly EntityRecord[]> {
    return [];
  }
  async listPage(): Promise<ListPage> {
    return { records: [], nextCursor: null };
  }
  async get(): Promise<EntityRecord | null> {
    return { id: "p1" };
  }
  async create(_t: string, _e: string, r: EntityRecord): Promise<EntityRecord> {
    return r;
  }
  async update(_t: string, _e: string, _id: string, p: EntityRecord): Promise<EntityRecord | null> {
    return p;
  }
  async updateIf(_t: string, _e: string, _id: string, p: EntityRecord): Promise<ConditionalUpdate> {
    return { kind: "updated", record: p };
  }
  async remove(): Promise<boolean> {
    return true;
  }
  async removeIf(): Promise<ConditionalRemove> {
    return { kind: "removed" };
  }
  async getLocked(): Promise<EntityRecord | null> {
    return { id: "p1" };
  }
  async listLinks(): Promise<ReadonlyArray<{ leftId: string; rightId: string }>> {
    return [{ leftId: "tag-1", rightId: "p1" }];
  }
}

const TENANT = "00000000-0000-4000-8000-000000000001";
const assocSpec = manifestAssociationRoutes({
  relations: [{ kind: "many_to_many", left: "Tag", right: "Product" }],
} as unknown as Manifest).find((r) => r.operationId === "tag.product.list")!;

const assocHandler = buildAssociationListHandler(assocSpec, {
  store: new LinkStore(),
  permissions: { Product: { list: { roles: ["viewer"] } } } as unknown as PermissionMap,
  roles: new Map<RoleName, RoleDefinition>([
    ["viewer" as RoleName, { name: "viewer" } as RoleDefinition],
  ]),
  principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anon" }),
});

/** The limit the association route really resolves, read off its own response. */
async function assocLimit(raw: string | undefined): Promise<number> {
  const out: HandlerOutput = await assocHandler({
    request: { query: raw === undefined ? {} : { limit: raw } } as never,
    route: {} as never,
    principal: {
      principalId: "00000000-0000-4000-8000-0000000000aa",
      tenantId: TENANT,
      principalKind: "user",
      authScheme: "api_key_header",
      grantedScopes: ["viewer"],
      abacAttributes: {},
      mfaProofAgeSeconds: null,
      resolvedAt: "2026-06-03T12:00:00.000Z",
    } as ResolvedPrincipal,
    params: { id: "tag-1" },
    parsedBody: null,
  });
  // Narrowed rather than cast, so the probe cannot silently read a 401, 403 or 501 as a limit —
  // `HandlerOutput` is a union and only its `json` arm carries a body (ADR-0362's rule: a type
  // annotation must not stand in for the check).
  expect(out.kind).toBe("json");
  expect(out.status).toBe(200);
  if (out.kind !== "json") throw new Error("association list did not answer with a body");
  const body = out.body as { readonly page: { readonly limit: number } };
  return body.page.limit;
}

describe("the two limit parameters are not interchangeable", () => {
  /** The same bounds the association parser hardcodes, so only the PARSER can differ. */
  const flat: ListConfig = { ...RICH, defaultLimit: DEFAULT_PAGE_SIZE, maxLimit: MAX_PAGE_SIZE };
  const entityLimit = (raw: string | undefined): number =>
    parseListQuery(raw === undefined ? {} : { limit: raw }, flat).query.limit;

  it("differs in description even when the bounds are identical", () => {
    const entity = listQueryParameters(flat).find((p) => p.name === "limit")!;
    const assoc = associationListParameters({
      defaultLimit: DEFAULT_PAGE_SIZE,
      maxLimit: MAX_PAGE_SIZE,
    })[0]!;
    expect(assoc.schema).toEqual(entity.schema);
    expect(assoc.description).not.toBe(entity.description);
    expect(assoc).not.toEqual(entity);
  });

  it("takes its bounds from the config rather than a shared constant", () => {
    const narrow = listQueryParameters({ ...RICH, maxLimit: 250 }).find((p) => p.name === "limit")!;
    expect(narrow.schema).toEqual({ type: "integer", minimum: 1, maximum: 250 });
    expect(narrow.description).toContain("25");
    expect(narrow.description).toContain("250");
    const assoc = associationListParameters({ defaultLimit: 7, maxLimit: 9 })[0]!;
    expect(assoc.schema).toEqual({ type: "integer", minimum: 1, maximum: 9 });
    expect(assoc.description).toContain("7");
    expect(assoc.description).toContain("9");
  });

  it("documents a clamp and not a refusal, which is what both parsers do", async () => {
    const entity = listQueryParameters(flat).find((p) => p.name === "limit")!;
    // The whole phrase, not the word: "are rejected rather than clamped" also contains "clamped"
    // and says the opposite, which a single-word `toContain` admits.
    expect(entity.description).toContain("clamped rather than refused");
    expect(entityLimit(String(MAX_PAGE_SIZE + 100))).toBe(MAX_PAGE_SIZE);
    expect(await assocLimit(String(MAX_PAGE_SIZE + 100))).toBe(MAX_PAGE_SIZE);
  });

  it("disagrees with the association parser on malformed input, so one $ref would be false", async () => {
    // The doc comment claims 6 of 14 probed inputs disagree. The probe set is not stated, so the
    // ratio is not reproducible from the claim — but both named examples are, exactly, and over the
    // 18 probes below the two parsers disagree on **8** with the bounds held equal. The claim
    // therefore understates the divergence rather than overstating it.
    expect(entityLimit("1e2")).toBe(1);
    expect(await assocLimit("1e2")).toBe(100);
    expect(entityLimit("0x10")).toBe(DEFAULT_PAGE_SIZE);
    expect(await assocLimit("0x10")).toBe(16);

    const probes: ReadonlyArray<string | undefined> = [
      "1e2",
      "0x10",
      "10",
      "10.9",
      " 7 ",
      "7abc",
      "abc",
      "",
      "0",
      "-3",
      "1e-2",
      "600",
      "Infinity",
      "0b101",
      "1_000",
      "+5",
      "0o17",
      undefined,
    ];
    let differ = 0;
    for (const probe of probes) {
      if (entityLimit(probe) !== (await assocLimit(probe))) differ += 1;
    }
    expect(probes.length).toBe(18);
    expect(differ).toBe(8);
  });

  it("gives the association list exactly limit and cursor, and no filter surface", () => {
    const params = associationListParameters({ defaultLimit: 50, maxLimit: 500 });
    expect(params.map((p) => p.name)).toEqual(["limit", "cursor"]);
    for (const p of params) {
      expect(p.in).toBe("query");
      expect(p.required).toBe(false);
    }
    // Its cursor is an offset into the owner's links, so it carries no field value — which is why
    // `handlers.ts`'s withheld-addressing guard has nothing to guard on this route.
    expect(params[1]!.description).toContain("offset");
  });
});

// ---------------------------------------------------------------------------------------------
// 7. The complement note, checked clause by clause against the code it describes.
// ---------------------------------------------------------------------------------------------

describe("LIST_PARAMETER_COMPLEMENT_NOTE — each clause against the parser and the handler", () => {
  const config = listConfigForEntity(CORE, "Invoice");
  /** `handlers.ts` holds `UNSERVED_LIST_OUTPUTS` module-private, so the reason→code pairing is
   * read as text — `compile.test.ts`'s idiom, and the only way to join a prose error code to the
   * map that emits it without exporting the map. */
  const handlersSource = readFileSync(new URL("./handlers.ts", import.meta.url), "utf8");
  const codeFor = (reason: string): string | undefined =>
    new RegExp(`${reason}:\\s*\\{\\s*error:\\s*"([a-z_]+)"`).exec(handlersSource)?.[1];

  it("names the error code `handlers.ts` really emits for a non-filterable field", () => {
    expect(codeFor("not_filterable")).toBe("filter_not_served");
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("filter_not_served");
    // `id` is filtered on every entity since ADR-0599, so a declared field the view does not
    // expose stands in: Invoice declares `notes` and no view column for it.
    expect(config.fields).toContain("notes");
    expect(config.filterableFields).not.toContain("notes");
    expect(parseListQuery({ notes: "x" }, config).unserved[0]!.reason).toBe("not_filterable");
  });

  it("names the operators an `id` filter serves, and refuses the rest by name (ADR-0599)", () => {
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("`id` with any operator but `eq` and `in`");
    expect(parseListQuery({ "id[in]": "a,b" }, config).unserved).toEqual([]);
    expect(parseListQuery({ "id[gt]": "a" }, config).unserved[0]).toMatchObject({
      reason: "operator_not_served",
      field: "id",
    });
  });

  it("names the error code `handlers.ts` really emits for an unserved operator", () => {
    expect(codeFor("operator_not_served")).toBe("filter_operator_not_served");
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("filter_operator_not_served");
    expect(parseListQuery({ "state[regex]": "x" }, config).unserved[0]!.reason).toBe(
      "operator_not_served",
    );
  });

  it("is right that an unknown name is ignored rather than refused", () => {
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("ignored");
    expect(parseListQuery({ utm_source: "ad" }, config).unserved).toEqual([]);
  });

  it("is right that an unsortable ?sort is not refused", () => {
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("NOT refused");
    const parsed = parseListQuery({ sort: "nope" }, config);
    expect(parsed.unserved).toEqual([]);
    expect(parsed.query.sort).toEqual(config.defaultSort);
    expect(config.defaultSort.length).toBeGreaterThan(0);
  });

  it("does not promise a declared default order, because for most entities there is none", () => {
    // These two assertions were written the other way round and PINNED THE DEFECT: the note used to
    // say an unsortable `?sort` "falls back to the declared default order", and for the 34 core
    // entities with no list view `defaultSort` is `[]` — no declared order to fall back to, so the
    // store's own order is served. 243 of 375 across the seven packs, which is the majority the
    // sentence described wrongly. Inverted once the note was corrected (ADR-0372's class: a test
    // asserting the defect as the intended behaviour).
    const [, noView] = CONFIGS.find(([, c]) => c.sortableFields.length === 0)!;
    expect(noView.defaultSort).toEqual([]);
    expect(parseListQuery({ sort: "nope" }, noView).query.sort).toEqual([]);
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).not.toContain("declared default order");
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("no ordering is guaranteed");
  });

  it("names the fourth live outcome: an unlisted ?q on a non-searchable entity is a 400", () => {
    // `q` is omitted from the parameter list for exactly the 3 core (23 of 375 overall) entities
    // with no searchable field — and there `?q=term` is refused `search_not_served`, not ignored.
    // By the note's own first rule ("a name this entity does not declare as a field is ignored"),
    // `q` is NOT a field, so a reader on one of those entities was told the omission meant it was
    // ignored. That is the one clause that misleads exactly the reader who consults the note, which
    // is why the note names it explicitly rather than relying on the field rule.
    const [, noSearch] = CONFIGS.find(([, c]) => c.searchableFields.length === 0)!;
    expect(listQueryParameters(noSearch).map((p) => p.name)).not.toContain("q");
    expect(parseListQuery({ q: "term" }, noSearch).unserved).toEqual([
      { surface: "search", reason: "not_searchable", field: null },
    ]);
    expect(codeFor("not_searchable")).toBe("search_not_served");
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("search_not_served");
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain("`q` not being a field");
  });

  it("counts the served operators correctly, and the count is a word that can go stale", () => {
    // "an operator outside the eight listed" — a ninth `FILTER_OPS` member makes the sentence false
    // with nothing else failing, so the number word is fenced against the constant here.
    const WORDS: Readonly<Record<number, string>> = {
      7: "seven",
      8: "eight",
      9: "nine",
      10: "ten",
    };
    const word = WORDS[FILTER_OPS.length];
    expect(word, `no word for ${String(FILTER_OPS.length)} operators`).toBeDefined();
    expect(LIST_PARAMETER_COMPLEMENT_NOTE).toContain(`the ${word!} listed`);
  });
});

// ---------------------------------------------------------------------------------------------
// A filterable field whose name is one of the fixed parameters.
// ---------------------------------------------------------------------------------------------

describe("a filterable field named like a fixed parameter", () => {
  /** A config whose filterable fields collide with the fixed parameter names. */
  const shadowing = (fields: readonly string[]): ListConfig => ({
    defaultLimit: 25,
    maxLimit: 250,
    defaultSort: [],
    sortableFields: ["name"],
    filterableFields: [...fields],
    searchableFields: ["name"],
    fields: ["id", "name", ...fields],
  });

  const duplicates = (params: readonly ParameterDoc[]): readonly string[] => {
    const seen = new Set<string>();
    const dups = new Set<string>();
    for (const p of params) {
      const key = `${p.name}|${p.in}`;
      if (seen.has(key)) dups.add(p.name);
      seen.add(key);
    }
    return [...dups].sort();
  };

  it("emits no duplicate (name, in) pair, which OAS 3.1 forbids", () => {
    // Two parameters sharing `(name, in)` is a Parameter Object MUST-violation: a strict generator
    // fails outright and a lenient one silently produces a wrong client. Measured before the fix,
    // a config with `filterableFields: ["q", "limit"]` emitted 24 parameters with `limit` and `q`
    // each declared twice.
    for (const name of RESERVED_LIST_PARAMS) {
      expect(duplicates(listQueryParameters(shadowing([name]))), name).toEqual([]);
    }
    expect(duplicates(listQueryParameters(shadowing([...RESERVED_LIST_PARAMS])))).toEqual([]);
  });

  it("omits the bare form, because the parser reads that name as the fixed parameter", () => {
    // And this is why omitting it is honest rather than merely valid: `parseListQuery` tests
    // `RESERVED_PARAMS.has(key)` on the RAW key, so for a field named `limit` the request
    // `?limit=5` is read as the page size and the filter is dropped with no `unserved` entry —
    // a described surface the server discards, which is ADR-0359's class.
    const params = listQueryParameters(shadowing(["limit"]));
    expect(params.filter((p) => p.name === "limit")).toHaveLength(1);
    expect(params.find((p) => p.name === "limit")?.description).toContain("Page size");
    // The live parser, so the claim is measured rather than reasoned.
    const parsed = parseListQuery({ limit: "5" }, shadowing(["limit"]));
    expect(parsed.query.filters).toEqual([]);
    expect(parsed.query.limit).toBe(5);
    expect(parsed.unserved).toEqual([]);
  });

  it("keeps every bracketed operator, which IS served, and says the bare form is not the filter", () => {
    const params = listQueryParameters(shadowing(["limit"]));
    for (const op of FILTER_OPS) {
      const p = params.find((x) => x.name === `limit[${op}]`);
      expect(p, op).toBeDefined();
      expect(p?.description, op).toContain("not** this filter");
    }
    // Served, measured: the bracketed form reaches `filters` where the bare one does not.
    const parsed = parseListQuery({ "limit[eq]": "5" }, shadowing(["limit"]));
    expect(parsed.query.filters).toEqual([{ field: "limit", op: "eq", value: "5" }]);
  });

  it("leaves an ordinary field's bare form alone — the negative control", () => {
    const params = listQueryParameters(shadowing(["tax_id"]));
    const bare = params.find((p) => p.name === "tax_id");
    expect(bare).toBeDefined();
    expect(bare?.description).toContain("equal to this value");
    expect(bare?.description).not.toContain("not** this filter");
    expect(duplicates(params)).toEqual([]);
  });

  it("has zero members across the pack, which is when a fence is cheapest", () => {
    // Reachable from a manifest — `FIELD_NAME_REGEX` admits all six names and
    // `RESERVED_ENTITY_FIELD_NAMES` is only `id`/`tenant_id` — and declared by nothing today.
    const hits: string[] = [];
    for (const [name, config] of CONFIGS) {
      for (const field of config.filterableFields) {
        if ((RESERVED_LIST_PARAMS as readonly string[]).includes(field))
          hits.push(`${name}.${field}`);
      }
    }
    expect(hits).toEqual([]);
    expect(CONFIGS.length).toBeGreaterThan(40);
  });
});
