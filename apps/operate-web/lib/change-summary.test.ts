import { describe, expect, it } from "vitest";

import { narrativePath, narrativeRefusalSentence } from "./change-summary";
import { ApiError } from "./request-failure";

describe("narrativePath", () => {
  it("asks over the review queue for a reviewer and over the tenant's proposals otherwise", () => {
    expect(narrativePath("reviewer", "a/b")).toBe(
      "/api/v1/platform/design-reviews/a%2Fb/narrative",
    );
    expect(narrativePath("tenant", "p1")).toBe("/api/v1/ai/manifests/p1/narrative");
  });
});

describe("narrativeRefusalSentence", () => {
  it("names a known refusal in words", () => {
    const err = new ApiError(
      422,
      JSON.stringify({ error: "request_cost_ceiling", detail: "estimated $0.2 over $0.1" }),
    );
    expect(narrativeRefusalSentence(err)).toBe(
      "No AI paragraph: it would cost more than the limit for one summary.",
    );
  });

  it("falls back to the server's own detail for a residency problem it has no words for", () => {
    const body = JSON.stringify({
      type: "x",
      title: "Residency",
      status: 403,
      detail: "this tenant's data may not leave the EU.",
    });
    expect(narrativeRefusalSentence(new ApiError(403, body))).toBe(
      "No AI paragraph: this tenant's data may not leave the EU.",
    );
  });

  it("says a transport failure rather than inventing a refusal", () => {
    expect(narrativeRefusalSentence(new TypeError("fetch failed"))).toBe(
      "No AI paragraph: fetch failed.",
    );
  });
});
