import { describe, expect, it } from "vitest";

import {
  RECORD_SEARCH_MAX_LENGTH,
  followUpOf,
  recordHref,
  retryAfterOf,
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

  it("builds the search URL with named entities, a cursor or the readable-only match", () => {
    expect(recordSearchUrl(" acme ")).toBe("/api/v1/search?q=acme");
    expect(recordSearchUrl("a&b", { entities: ["Account", "Vendor"] })).toBe(
      "/api/v1/search?q=a%26b&entity=Account%2CVendor",
    );
    expect(recordSearchUrl("acme", { cursor: "c1.x", entities: ["Account"] })).toBe(
      "/api/v1/search?q=acme&cursor=c1.x",
    );
    expect(recordSearchUrl("acme", { match: "readable" })).toBe(
      "/api/v1/search?q=acme&match=readable",
    );
    expect(recordSearchUrl("acme", { match: "all" })).toBe("/api/v1/search?q=acme");
  });

  it("follows up on the time budget first, then the entity cap by its cursor (ADR-0651)", () => {
    const base: RecordSearchAnswer = {
      query: "acme",
      limitPerEntity: 5,
      groups: [],
      searched: 1,
      skipped: [],
      notSearched: [],
      truncated: false,
      continuation: null,
    };
    expect(followUpOf(base)).toBeNull();
    expect(
      followUpOf({
        ...base,
        notSearched: [
          { entity: "Vendor", reason: "entity_cap" },
          { entity: "Bill", reason: "time_budget" },
        ],
        continuation: "c1.next",
      }),
    ).toEqual({ entities: ["Bill"] });
    expect(
      followUpOf({
        ...base,
        notSearched: [{ entity: "Vendor", reason: "entity_cap" }],
        continuation: "c1.next",
      }),
    ).toEqual({ cursor: "c1.next" });
    // A server older than ADR-0651 sends no cursor: the capped entities are named instead.
    const { continuation: _omit, ...older } = base;
    expect(
      followUpOf({ ...older, notSearched: [{ entity: "Vendor", reason: "entity_cap" }] }),
    ).toEqual({ entities: ["Vendor"] });
  });

  it("reads the wait a rate-limited search names", () => {
    expect(retryAfterOf({ retryAfterSeconds: 12 })).toBe(12);
    expect(retryAfterOf({ retryAfterSeconds: "12" })).toBeNull();
    expect(retryAfterOf({})).toBeNull();
  });

  it("links a hit to its record page, escaping both parts", () => {
    expect(recordHref("accounts", "rec_1")).toBe("/e/accounts/rec_1");
    expect(recordHref("accounts", "a/b")).toBe("/e/accounts/a%2Fb");
  });
});
