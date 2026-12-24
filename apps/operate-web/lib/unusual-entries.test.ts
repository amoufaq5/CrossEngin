import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ApiError } from "./request-failure";
import {
  DETECTOR_TITLE,
  detectorStatusSentence,
  narrativeRefusalMeaning,
  UNUSUAL_ENTRY_DETECTORS,
  UNUSUAL_ENTRY_SKIP_REASONS,
} from "./unusual-entries";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

function declaredMembers(relativePath: string, name: string): readonly string[] {
  const source = readFileSync(`${REPO}${relativePath}`, "utf8");
  const match = new RegExp(`export const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`).exec(
    source,
  );
  if (match === null) throw new Error(`${name} not found in ${relativePath}`);
  return [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

describe("the vocabularies this page holds match the server's own", () => {
  it.each([
    ["UNUSUAL_ENTRY_DETECTORS", UNUSUAL_ENTRY_DETECTORS],
    ["UNUSUAL_ENTRY_SKIP_REASONS", UNUSUAL_ENTRY_SKIP_REASONS],
  ] as const)("%s", (name, local) => {
    expect([...local]).toEqual(
      declaredMembers("packages/operate-runtime/src/unusual-entries.ts", name),
    );
  });

  it("gives every rule a title", () => {
    for (const d of UNUSUAL_ENTRY_DETECTORS) expect(DETECTOR_TITLE[d].length).toBeGreaterThan(0);
  });
});

describe("detectorStatusSentence", () => {
  const base = { detector: "duplicate_bills" as const, description: "x" };

  it("says what ran and what it found, and that a stopped read did not check everything", () => {
    expect(
      detectorStatusSentence({ ...base, status: "ran", examined: 4, findings: 1, complete: true }),
    ).toBe("Checked 4 record(s); 1 flagged.");
    expect(
      detectorStatusSentence({
        ...base,
        status: "ran",
        examined: 4,
        findings: 0,
        complete: false,
        withheld: 2,
      }),
    ).toContain("Stopped at the row ceiling");
  });

  it("names the entity a skipped rule could not list, and never reads a skip as 'nothing flagged'", () => {
    const s = detectorStatusSentence({
      ...base,
      status: "skipped",
      reason: "entity_list_not_granted",
      entity: "Bill",
    });
    expect(s).toContain("cannot list Bill");
    expect(s).not.toContain("nothing flagged");
  });
});

describe("narrativeRefusalMeaning", () => {
  it("reads the route's own codes and leaves anything else to the shared reading", () => {
    expect(
      narrativeRefusalMeaning(
        new ApiError(503, JSON.stringify({ error: "unusual_entries_ai_unavailable", detail: "x" })),
      ),
    ).toContain("No AI provider");
    expect(
      narrativeRefusalMeaning(new ApiError(500, JSON.stringify({ error: "other", detail: "x" }))),
    ).toBeNull();
    expect(narrativeRefusalMeaning(new Error("x"))).toBeNull();
  });
});
