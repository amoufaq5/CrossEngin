import { AggregateDeclined, type EntityAggregateQuery } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  buildAggregateSql,
  readAggregateRows,
  type AggregateFieldSqlAdapter,
} from "./aggregate-sql.js";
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
    // With no order asked for, groups come back by key: numerals by value, the rest by byte order.
    expect(built.sql).toContain("GROUP BY g0 ORDER BY (CASE WHEN g0 ~ '^-?[0-9]'");
    expect(built.sql).toContain(`g0 COLLATE "C" ASC LIMIT`);
    // The group ceiling is bound, never interpolated.
    expect(built.params[built.params.length - 1]).toBe(100);
    expect(built.sql).toMatch(/LIMIT \$3$/);
  });

  it("pages by keyset: the rows before the cursor are filtered out before grouping, the cursor bound (ADR-0662)", () => {
    const paged = doc(query({ groupAfter: ["acc-7"] }));
    // The filter sits on the rows the groups are built from, so a later page groups fewer rows.
    expect(paged.sql).toContain("FROM src WHERE ((");
    expect(paged.sql).toContain(") GROUP BY g0, cur)");
    // The cursor is bound after the ceiling, once per key, never written into the statement.
    expect(paged.params.slice(-2)).toEqual([100, "acc-7"]);
    expect(paged.sql).not.toContain("acc-7");
    expect(paged.sql).toContain("$4::text");
    // Each key is compared by its numeral reading and then its bytes, nulls last ascending.
    expect(paged.sql).toContain(
      `(($4::text COLLATE "C") IS NOT NULL AND ((g0 COLLATE "C") > ($4::text COLLATE "C") OR (g0 COLLATE "C") IS NULL))`,
    );
    expect(paged.sql).toMatch(/LIMIT \$3$/);
    expect(paged.sql).not.toContain("OFFSET");
    // No cursor is the statement it always was.
    expect(doc(query()).sql).not.toContain("FROM src WHERE");
  });

  it("binds one cursor value per key, a null key included, and follows a key term's direction", () => {
    const two = doc(
      query({
        groups: [
          { field: "account_id", kind: "text", bucket: null },
          { field: "issue_date", kind: "date", bucket: "month" },
        ],
        order: [{ by: "key", group: 1, direction: "desc" }],
        groupAfter: [null, "2026-03"],
      }),
    );
    // The order term's key comes first in the comparison, as it does in the ORDER BY.
    expect(two.params.slice(-3)).toEqual([100, "2026-03", null]);
    // Descending puts nulls first: a row comes after a non-null cursor only when it is smaller.
    expect(two.sql).toContain(
      `((g1 COLLATE "C") IS NOT NULL AND (($4::text COLLATE "C") IS NULL OR (g1 COLLATE "C") < ($4::text COLLATE "C")))`,
    );
  });

  it("refuses a cursor that cannot describe a place in the query's order", () => {
    expect(() => doc(query({ groups: [], groupAfter: [] }))).toThrow(/no groups/);
    expect(() => doc(query({ groupAfter: ["a", "b"] }))).toThrow(/one key/);
    expect(() => doc(query({ groupAfter: [5 as unknown as string] }))).toThrow(/one key/);
    expect(() => doc(query({ groupAfter: ["a"], order: [{ by: "count", direction: "desc" }] }))).toThrow(
      /cannot be paged by key/,
    );
  });

  it("rounds every value to the field's scale before summing, and counts the unreadable ones", () => {
    const built = doc(query());
    expect(built.sql).toContain(", 3) AS m0v");
    expect(built.sql).toContain("sum(m0v)::text AS m0_sum");
    expect(built.sql).toContain(
      "((document ->> 'total') IS NOT NULL AND (document ->> 'total') <> '') AS m0p",
    );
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
    // A stored date is read through the calendar guard, so a word in the field is no date (ADR-0598).
    expect(built.sql).toContain(
      "THEN substr((CASE WHEN btrim((document ->> 'issued_on')) ~ '^[0-9]{4}-(0[1-9]|1[0-2])",
    );
    expect(built.sql).toContain(", 1, 7) END AS g0");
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
    const built = doc(
      query({
        measures: [{ field: "created_at", kind: "datetime", scale: 0 }],
        currencyField: null,
      }),
    );
    expect(built.sql).toContain(`'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`);
  });

  it("declines a field name that cannot be written into SQL rather than dropping it", () => {
    expect(() =>
      doc(query({ groups: [{ field: "bad name", kind: "text", bucket: null }] })),
    ).toThrow(AggregateDeclined);
  });
});

describe("buildAggregateSql: a time of day and the order groups are cut in (ADR-0598)", () => {
  it("groups a time of day by its canonical text, its hour or its hour and minute, guarding the cast", () => {
    const built = doc(
      query({
        groups: [
          { field: "opens_at", kind: "time", bucket: "hour" },
          { field: "closes_at", kind: "time", bucket: null },
        ],
        measures: [],
        currencyField: null,
      }),
    );
    expect(built.sql).toContain(
      "substr((CASE WHEN btrim((document ->> 'opens_at')) ~ '^([01]?[0-9]|2[0-3]):[0-5][0-9]",
    );
    expect(built.sql).toContain("::time::text END), 1, 2) AS g0");
    expect(built.sql).toContain(
      "(regexp_replace(btrim((document ->> 'closes_at')), '(\\.[0-9]{6})[0-9]+$', '\\1'))::time::text END) AS g1",
    );
    // A bucketed time counts the present values that are no time; an unbucketed one does not.
    expect(built.sql).toContain("count(*) FILTER (WHERE g0p AND g0 IS NULL) AS b0");
    expect(built.sql).toContain("0 AS b1");
    expect(() =>
      doc(
        query({
          groups: [{ field: "opens_at", kind: "time", bucket: "month" }],
          measures: [],
          currencyField: null,
        }),
      ),
    ).toThrow();
    expect(() =>
      doc(
        query({
          groups: [{ field: "issued_on", kind: "date", bucket: "hour" }],
          measures: [],
          currencyField: null,
        }),
      ),
    ).toThrow();
  });

  it("orders groups by the report's sort before the ceiling cuts them, with the keys as the tie-break", () => {
    const built = doc(
      query({
        measures: [{ field: "total", kind: "number", scale: 3 }],
        order: [
          {
            by: "measure",
            measure: 0,
            fn: "sum",
            across: "first_currency",
            emptySum: "null",
            scale: 5,
            direction: "desc",
          },
          { by: "count", direction: "asc" },
        ],
      }),
    );
    const orderBy = built.sql.slice(
      built.sql.indexOf(" ORDER BY ", built.sql.indexOf("FROM parts")),
    );
    expect(orderBy).toContain(
      `min(cur COLLATE "C") FILTER (WHERE cur IS NOT NULL AND cur <> '' AND m0_n > 0) DESC`,
    );
    expect(orderBy).toContain(
      `(array_agg(m0_sum::numeric ORDER BY cur COLLATE "C") FILTER (WHERE cur IS NOT NULL AND cur <> '' AND m0_n > 0))[1] DESC`,
    );
    expect(orderBy).toContain("sum(n) ASC");
    expect(orderBy.indexOf("sum(n) ASC")).toBeLessThan(orderBy.indexOf(`g0 COLLATE "C" ASC`));
  });

  it("folds every part for a plain number, reading an empty sum as zero, and orders an average at its rendered scale", () => {
    const sum = doc(
      query({
        order: [
          {
            by: "measure",
            measure: 0,
            fn: "sum",
            across: "all_parts",
            emptySum: "zero",
            scale: 3,
            direction: "asc",
          },
        ],
      }),
    );
    expect(sum.sql).toContain("coalesce(sum(m0_sum::numeric) FILTER (WHERE m0_n > 0), 0) ASC");
    const avg = doc(
      query({
        order: [
          {
            by: "measure",
            measure: 0,
            fn: "avg",
            across: "all_parts",
            emptySum: "null",
            scale: 5,
            direction: "desc",
          },
        ],
      }),
    );
    expect(avg.sql).toContain(
      "round(sum(m0_sum::numeric) FILTER (WHERE m0_n > 0) / nullif(sum(m0_n), 0), 5) DESC",
    );
  });

  it("counts a present date that is no calendar date, as the record path counts it", () => {
    const built = doc(
      query({ measures: [{ field: "issued_on", kind: "date", scale: 0 }], currencyField: null }),
    );
    expect(built.sql).toContain("count(*) FILTER (WHERE m0p AND m0v IS NULL) AS m0_u");
    expect(built.sql).toContain("EXTRACT(MONTH FROM make_date(");
  });

  it("orders the earliest or latest date as byte-ordered text, and refuses a term naming nothing", () => {
    const built = doc(
      query({
        measures: [{ field: "issued_on", kind: "date", scale: 0 }],
        currencyField: null,
        order: [
          {
            by: "measure",
            measure: 0,
            fn: "max",
            across: "all_parts",
            emptySum: "null",
            scale: 0,
            direction: "asc",
          },
        ],
      }),
    );
    expect(built.sql).toContain(`max(m0_max COLLATE "C") ASC`);
    expect(() => doc(query({ order: [{ by: "key", group: 3, direction: "asc" }] }))).toThrow(
      /group 3/,
    );
    expect(() =>
      doc(
        query({
          order: [
            {
              by: "measure",
              measure: 4,
              fn: "sum",
              across: "all_parts",
              emptySum: "zero",
              scale: 0,
              direction: "asc",
            },
          ],
        }),
      ),
    ).toThrow(/measure 4/);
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
    present: (f) =>
      f === "mrn" ? columnUnavailable("encrypted_at_rest") : sqlColumn(`("${f}" IS NOT NULL)`),
    text: (f) => (f === "mrn" ? columnUnavailable("encrypted_at_rest") : sqlColumn(`"${f}"::text`)),
    dateText: (f) => sqlColumn(`to_char("${f}", 'YYYY-MM-DD')`),
    instant: (f) => sqlColumn(`"${f}"`),
    numeric: (f) => sqlColumn(`"${f}"::numeric`),
    timeText: (f) => sqlColumn(`"${f}"::text`),
  };
  const build = (q: EntityAggregateQuery) =>
    buildAggregateSql(q, list, fields, `public."patient"`, [`"tenant_id" = $1`], [TENANT]);

  it("declines a group over the encrypted column, naming the field and the reason", () => {
    let caught: unknown = null;
    try {
      build(
        query({
          groups: [{ field: "mrn", kind: "text", bucket: null }],
          measures: [],
          currencyField: null,
        }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateDeclined);
    expect((caught as AggregateDeclined).reason).toBe("encrypted_at_rest");
    expect((caught as AggregateDeclined).field).toBe("mrn");
  });

  it("declines when a list page would be ordered by the encrypted column (ADR-0598)", () => {
    let caught: unknown = null;
    try {
      build(query({ groups: [], measures: [], currencyField: null, orderableFields: ["mrn"] }));
    } catch (err) {
      caught = err;
    }
    expect((caught as AggregateDeclined).reason).toBe("encrypted_at_rest");
    expect((caught as AggregateDeclined).field).toBe("mrn");
    // A column that can be ordered by, and the id tie-break, are asked nothing further.
    expect(() =>
      build(
        query({
          groups: [],
          measures: [],
          currencyField: null,
          orderableFields: ["family_name", "id"],
        }),
      ),
    ).not.toThrow();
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
    expect(result.groups[0]!.parts[1]!.measures[0]).toEqual({
      sum: "300.750",
      min: "100.250",
      max: "200.500",
      n: 2,
      unreadable: 0,
    });
  });

  it("reads an empty set of totals as no group, not as a group of nothing", () => {
    const result = readAggregateRows({ ...q, groups: [] }, [{ group_count: "1", parts: null }]);
    expect(result.groups).toEqual([]);
    expect(result.groupCount).toBe(0);
  });
});
