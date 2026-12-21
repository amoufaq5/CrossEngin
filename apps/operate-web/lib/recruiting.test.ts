import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  APPLICATION_STAGES,
  APPLICATION_TRANSITIONS,
  SCREENING_CHECKS,
  careersPageUrl,
  movesFrom,
  parseQuestionsJson,
  readFitReasons,
  transitionBetween,
} from "./recruiting";

const PACK = fileURLToPath(new URL("../../../packages/pack-erp-core/src/recruiting.ts", import.meta.url));
const RUNTIME = fileURLToPath(new URL("../../../packages/operate-runtime/src/recruiting.ts", import.meta.url));

/** The pack's `job_application_lifecycle` transitions, read from its source as text. */
function packTransitions(): Record<string, { from: string[]; to: string }> {
  const source = readFileSync(PACK, "utf8");
  const start = source.indexOf("JOB_APPLICATION_LIFECYCLE_WORKFLOW");
  const body = source.slice(start, source.indexOf("CANDIDATE_LIFECYCLE_WORKFLOW", start));
  const out: Record<string, { from: string[]; to: string }> = {};
  for (const m of body.matchAll(/name: "([a-z_]+)",\s*from: (\[[^\]]*\]|"[a-z_]+"),\s*to: "([a-z_]+)"/g)) {
    const from = [...(m[2] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1] ?? "");
    out[m[1] ?? ""] = { from, to: m[3] ?? "" };
  }
  return out;
}

describe("the recruiting client", () => {
  it("holds the pack's application transitions exactly", () => {
    const pack = packTransitions();
    expect(Object.keys(pack).sort()).toEqual(Object.keys(APPLICATION_TRANSITIONS).sort());
    for (const [name, t] of Object.entries(APPLICATION_TRANSITIONS)) {
      expect([...t.from].sort(), name).toEqual([...(pack[name]?.from ?? [])].sort());
      expect(t.to, name).toBe(pack[name]?.to);
    }
  });

  it("holds the server's screening check vocabulary", () => {
    const source = readFileSync(RUNTIME, "utf8");
    const m = /export const SCREENING_CHECKS = \[([^\]]*)\]/.exec(source);
    const words = [...(m?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1] ?? "");
    expect([...words].sort()).toEqual([...SCREENING_CHECKS].sort());
  });

  it("finds the transition between two stages, or none", () => {
    expect(transitionBetween("talent_pool", "shortlisted")).toBe("shortlist");
    expect(transitionBetween("shortlisted", "interview")).toBe("schedule_interview");
    expect(transitionBetween("hired", "rejected")).toBeNull();
    expect(transitionBetween("new", "offer")).toBeNull();
  });

  it("never offers the hire as a move, nor any move out of hired", () => {
    for (const stage of APPLICATION_STAGES) expect(movesFrom(stage)).not.toContain("hired");
    expect(movesFrom("hired")).toEqual([]);
    expect(movesFrom("offer")).toEqual(["talent_pool", "rejected"]);
  });

  it("reads the stored reasons and skips one it cannot read", () => {
    const reasons = readFitReasons([
      { check: "skills", outcome: "fail", key: null, missing: ["sql", 3], detail: "missing" },
      { check: "astrology", outcome: "pass" },
      { check: "experience", outcome: "maybe" },
      "nonsense",
    ]);
    expect(reasons).toEqual([{ check: "skills", outcome: "fail", key: null, missing: ["sql"], detail: "missing" }]);
    expect(readFitReasons(null)).toEqual([]);
  });

  it("checks typed screening questions before sending them", () => {
    expect(parseQuestionsJson("")).toEqual({ ok: true, questions: [] });
    expect(parseQuestionsJson("{").ok).toBe(false);
    expect(parseQuestionsJson('{"key":"a"}').ok).toBe(false);
    expect(parseQuestionsJson('[{"key":"Bad Key","question":"q","kind":"text"}]').ok).toBe(false);
    expect(parseQuestionsJson('[{"key":"a","question":"q","kind":"essay"}]').ok).toBe(false);
    expect(parseQuestionsJson('[{"key":"a","question":"q","kind":"text"},{"key":"a","question":"r","kind":"text"}]').ok).toBe(false);
    const good = parseQuestionsJson('[{"key":"licence","question":"Licensed?","kind":"yes_no","knockout":{"equals":true}}]');
    expect(good.ok).toBe(true);
  });

  it("builds the apply link only when the page is published", () => {
    expect(careersPageUrl("https://app.example.com/", "/careers/acme")).toBe("https://app.example.com/careers/acme");
    expect(careersPageUrl("https://app.example.com", null)).toBeNull();
  });
});
