import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import {
  AggregateDeclined,
  entityAggregatorFor,
  isEntityAggregator,
  type EntityAggregateQuery,
} from "./entity-aggregate.js";

const MANIFEST = {
  entities: [
    {
      name: "Invoice",
      fields: [
        { name: "total", type: { kind: "decimal", precision: 16, scale: 3 } },
        { name: "issued_at", type: { kind: "datetime" } },
      ],
    },
  ],
} as unknown as Manifest;

const QUERY: EntityAggregateQuery = {
  filters: [],
  groups: [],
  measures: [],
  currencyField: null,
  groupCeiling: 10,
};

describe("entityAggregatorFor", () => {
  it("offers nothing for a store that does not aggregate", () => {
    expect(entityAggregatorFor({ listPage: () => null }, MANIFEST)).toBeNull();
    expect(isEntityAggregator(null)).toBe(false);
  });

  it("attaches the manifest's comparison types, as the list does, so a filter compares on the declared type", async () => {
    const seen: EntityAggregateQuery[] = [];
    const store = {
      aggregateRecords: async (_t: string, _e: string, q: EntityAggregateQuery) => {
        seen.push(q);
        return { groups: [], groupCount: 0 };
      },
    };
    const aggregator = entityAggregatorFor(store, MANIFEST)!;
    await aggregator.aggregateRecords("t", "Invoice", QUERY);
    expect(seen[0]!.valueTypes?.get("total")).toBe("numeric");
    expect(seen[0]!.valueTypes?.get("issued_at")).toBe("timestamptz");
    // A query that carries its own types keeps them.
    const own = new Map([["total", "text" as const]]);
    await aggregator.aggregateRecords("t", "Invoice", { ...QUERY, valueTypes: own });
    expect(seen[1]!.valueTypes).toBe(own);
  });

  it("names the reason and the field when a store declines", () => {
    const err = new AggregateDeclined("encrypted_at_rest", "mrn");
    expect(err.message).toBe("aggregate declined: encrypted_at_rest (mrn)");
  });
});
