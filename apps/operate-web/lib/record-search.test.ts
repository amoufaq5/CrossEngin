import { describe, expect, it } from "vitest";

import {
  RECORD_SEARCH_MAX_LENGTH,
  entitiesLeftOut,
  recordHref,
  recordSearchUrl,
  searchTermUsable,
  type RecordSearchAnswer,
} from "@/lib/record-search";

describe("record search (ADR-0642)", () => {
  it("refuses a term the server would refuse, counted in code points", () => {
    expect(searchTermUsable("a")).toBe(false);
    expect(searchTermUsable("  a  ")).toBe(false);
    expect(searchTermUsable("ab")).toBe(true);
    expect(searchTermUsable("عم")).toBe(true);
    expect(searchTermUsable("x".repeat(RECORD_SEARCH_MAX_LENGTH))).toBe(true);
    expect(searchTermUsable("x".repeat(RECORD_SEARCH_MAX_LENGTH + 1))).toBe(false);
  });

  it("builds the search URL and the follow-up naming the entities left out", () => {
    expect(recordSearchUrl(" acme ")).toBe("/api/v1/search?q=acme");
    expect(recordSearchUrl("a&b", ["Account", "Vendor"])).toBe(
      "/api/v1/search?q=a%26b&entity=Account%2CVendor",
    );
    const answer: RecordSearchAnswer = {
      query: "acme",
      limitPerEntity: 5,
      groups: [],
      searched: 1,
      skipped: [],
      notSearched: [
        { entity: "Vendor", reason: "entity_cap" },
        { entity: "Bill", reason: "time_budget" },
      ],
      truncated: false,
    };
    expect(entitiesLeftOut(answer)).toEqual(["Vendor", "Bill"]);
  });

  it("links a hit to its record page, escaping both parts", () => {
    expect(recordHref("accounts", "rec_1")).toBe("/e/accounts/rec_1");
    expect(recordHref("accounts", "a/b")).toBe("/e/accounts/a%2Fb");
  });
});
