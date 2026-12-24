import { AggregateDeclined, type EntityAggregateQuery } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { buildAggregateSql, readAggregateRows, type AggregateFieldSqlAdapter } from "./aggregate-sql.js";
import { documentAggregateFields, documentListAdapter } from "./entity-ops.js";
import { columnUnavailable, sqlColumn, type ListSqlAdapter } from "./list-sql.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

function query(over: Partial<EntityAggregateQuery> = {}): EntityAggregateQuery {
  return {
    filters: [],
    groups: [{ field: "account_id", kind: "text", bucket: null }],
    measures: [{ field: "total", kind: "number", scale: 3 }],
    currencyField: "currency",
    groupCeiling: 100,
    valueTypes: new Map([["total", "numeric"]]),
    ...over,
  };
}

function doc(q: EntityAggregateQuery) {
  return buildAggregateSql(
    q,
    documentListAdapter(q.valueTypes),
    documentAggregateFields(),
    "meta.operate_entity_records",
    ["tenant_id = $1", "entity = $2"],
    [TENANT, "Invoice"],
  );
}

describe("buildAggregateSql over the document store", () => {
  it("confines the statement to the tenant and the entity, groups by key and currency, and folds parts per group", () => {
    const built = doc(query());
    expect(built.params.slice(0, 2)).toEqual([TENANT, "Invoice"]);
    expect(built.sql).toContain("WHERE tenant_id = $1 AND entity = $2");
    expect(built.sql).toContain("(document ->> 'account_id') AS g0");
    expect(built.sql).toContain("(document ->> 'currency') AS cur");
    expect(built.sql).toContain("GROUP BY g0, cur)");
    // Inlined, the planner re-evaluates each column expression in every aggregate reading it.
    expect(built.sql).toContain("WITH src AS MATERIALIZED (SELECT");
    expect(built.sql).toContain("count(*) OVER () AS group_count");
    expect(built.sql).toContain("GROUP BY g0 ORDER BY g0");
    // The group ceiling is bound, never interpolated.
    expect(built.params[built.params.length - 1]).toBe(100);
    expect(built.sql).toMatch(/LIMIT \$3$/);
  });

  it("rounds every value to the field's scale before summing, and counts the unreadable ones", () => {
    const built = doc(query());
    expect(built.sql).toContain(", 3) AS m0v");
    expect(built.sql).toContain("sum(m0v)::text AS m0_sum");
    expect(built.sql).toContain("((document ->> 'total') IS NOT NULL AND (document ->> 'total') <> '') AS m0p");
    expect(built.sql).toContain("count(*) FILTER (WHERE m0p AND m0v IS NULL) AS m0_u");
  });

  it("puts the list's own filter predicate in the WHERE, with its bound value", () => {
    const built = doc(query({ filters: [{ field: "total", op: "gt", value: "10" }] }));
    expect(built.sql).toContain("> $3::numeric");
    expect(built.params[2]).toBe("10");
    expect(built.params[3]).toBe(100);
  });

  it("buckets a date as text and an instant in UTC, and counts present values that are no date", () => {
    const built = doc(
      query({
        groups: [
          { field: "issued_on", kind: "date", bucket: "month" },
          { field: "created_at", kind: "datetime", bucket: "year" },
        ],
        measures: [],
        currencyField: null,
      }),
    );
    expect(built.sql).toContain("substr((document ->> 'issued_on'), 1, 7)");
    expect(built.sql).toContain("AT TIME ZONE 'UTC', 'YYYY')");
    expect(built.sql).toContain("AS b0");
    expect(built.sql).toContain("NULL::text AS cur");
  });

  it("asks for no groups at all when the report is totals alone, and still bounds the read", () => {
    const built = doc(query({ groups: [] }));
    expect(built.sql).not.toContain("GROUP BY g");
    expect(built.sql).toContain("GROUP BY cur)");
  });

  it("renders the earliest and latest instant in the wire's ISO spelling", () => {
    const built = doc(query({ measures: [{ field: "created_at", kind: "datetime", scale: 0 }], currencyField: null }));
    expect(built.sql).toContain(`'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`);
  });

  it("declines a field name that cannot be written into SQL rather than dropping it", () => {
    expect(() => doc(query({ groups: [{ field: "bad name", kind: "text", bucket: null }] }))).toThrow(AggregateDeclined);
  });
});

describe("buildAggregateSql over a store with a ciphertext column", () => {
  const list: ListSqlAdapter = {
    columnExpr: (f) => (f === "mrn" ? columnUnavailable("encrypted_at_rest") : sqlColumn(`"${f}"`)),
    castSuffix: () => "",
    valueType: () => "text",
    idExpr: `"id"`,
    foldText: (s) => s,
  };
  const fields: AggregateFieldSqlAdapter = {
    present: (f) => (f === "mrn" ? columnUnavailable("encrypted_at_rest") : sqlColumn(`("${f}" IS NOT NULL)`)),
    text: (f) => (f === "mrn" ? columnUnavailable("encrypted_at_rest") : sqlColumn(`"${f}"::text`)),
    dateText: (f) => sqlColumn(`to_char("${f}", 'YYYY-MM-DD')`),
    instant: (f) => sqlColumn(`"${f}"`),
    numeric: (f) => sqlColumn(`"${f}"::numeric`),
  };
  const build = (q: EntityAggregateQuery) => buildAggregateSql(q, list, fields, `public."patient"`, [`"tenant_id" = $1`], [TENANT]);

  it("declines a group over the encrypted column, naming the field and the reason", () => {
    let caught: unknown = null;
    try {
      build(query({ groups: [{ field: "mrn", kind: "text", bucket: null }], measures: [], currencyField: null }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateDeclined);
    expect((caught as AggregateDeclined).reason).toBe("encrypted_at_rest");
    expect((caught as AggregateDeclined).field).toBe("mrn");
  });

  it("declines a filter on the encrypted column rather than totalling every row", () => {
    let caught: unknown = null;
    try {
      build(query({ filters: [{ field: "mrn", op: "eq", value: "MRN-1" }], currencyField: null }));
    } catch (err) {
      caught = err;
    }
    expect((caught as AggregateDeclined).reason).toBe("filter_not_expressible");
  });
});

describe("readAggregateRows", () => {
  const q = query({ measures: [{ field: "total", kind: "number", scale: 3 }] });

  it("reads each group's parts, keeping every figure as numeric text", () => {
    const result = readAggregateRows(q, [
      {
        g0: "acc_1",
        group_count: "2",
        parts: [
          { c: "EUR", n: 1, m: [["50.000", "50.000", "50.000", 1, 0]], b: [0] },
          { c: "USD", n: 2, m: [["300.750", "100.250", "200.500", 2, 0]], b: [0] },
        ],
      },
    ]);
    expect(result.groupCount).toBe(2);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.keys).toEqual(["acc_1"]);
    expect(result.groups[0]!.parts[1]!.measures[0]).toEqual({ sum: "300.750", min: "100.250", max: "200.500", n: 2, unreadable: 0 });
  });

  it("reads an empty set of totals as no group, not as a group of nothing", () => {
    const result = readAggregateRows({ ...q, groups: [] }, [{ group_count: "1", parts: null }]);
    expect(result.groups).toEqual([]);
    expect(result.groupCount).toBe(0);
  });
});
