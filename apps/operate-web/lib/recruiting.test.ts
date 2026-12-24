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
  WITHDRAWAL_LINK_UNAVAILABLE,
  interviewPlaceBody,
  withdrawalLinkFromAddress,
  withdrawalLinkParams,
} from "./recruiting";

const PACK = fileURLToPath(
  new URL("../../../packages/pack-erp-core/src/recruiting.ts", import.meta.url),
);
const ROUTES = fileURLToPath(
  new URL("../../operate-server/src/recruiting-routes.ts", import.meta.url),
);
const CONSENT = fileURLToPath(
  new URL("../../operate-server/src/careers-consent.ts", import.meta.url),
);
const RUNTIME = fileURLToPath(
  new URL("../../../packages/operate-runtime/src/recruiting.ts", import.meta.url),
);

/** The pack's `job_application_lifecycle` transitions, read from its source as text. */
function packTransitions(): Record<string, { from: string[]; to: string }> {
  const source = readFileSync(PACK, "utf8");
  const start = source.indexOf("JOB_APPLICATION_LIFECYCLE_WORKFLOW");
  const body = source.slice(start, source.indexOf("CANDIDATE_LIFECYCLE_WORKFLOW", start));
  const out: Record<string, { from: string[]; to: string }> = {};
  for (const m of body.matchAll(
    /name: "([a-z_]+)",\s*from: (\[[^\]]*\]|"[a-z_]+"),\s*to: "([a-z_]+)"/g,
  )) {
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
    expect(reasons).toEqual([
      { check: "skills", outcome: "fail", key: null, missing: ["sql"], detail: "missing" },
    ]);
    expect(readFitReasons(null)).toEqual([]);
  });

  it("checks typed screening questions before sending them", () => {
    expect(parseQuestionsJson("")).toEqual({ ok: true, questions: [] });
    expect(parseQuestionsJson("{").ok).toBe(false);
    expect(parseQuestionsJson('{"key":"a"}').ok).toBe(false);
    expect(parseQuestionsJson('[{"key":"Bad Key","question":"q","kind":"text"}]').ok).toBe(false);
    expect(parseQuestionsJson('[{"key":"a","question":"q","kind":"essay"}]').ok).toBe(false);
    expect(
      parseQuestionsJson(
        '[{"key":"a","question":"q","kind":"text"},{"key":"a","question":"r","kind":"text"}]',
      ).ok,
    ).toBe(false);
    const good = parseQuestionsJson(
      '[{"key":"licence","question":"Licensed?","kind":"yes_no","knockout":{"equals":true}}]',
    );
    expect(good.ok).toBe(true);
  });

  it("builds the apply link only when the page is published", () => {
    expect(careersPageUrl("https://app.example.com/", "/careers/acme")).toBe(
      "https://app.example.com/careers/acme",
    );
    expect(careersPageUrl("https://app.example.com", null)).toBeNull();
  });
});

describe("taking back consent (ADR-0570)", () => {
  it("names exactly the reasons the server can give for no withdrawal link", () => {
    const source = readFileSync(ROUTES, "utf8");
    const start = source.indexOf("WITHDRAWAL_LINK_UNAVAILABLE = [");
    const body = source.slice(start, source.indexOf("] as const", start));
    const server = [...body.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(server.length).toBeGreaterThan(0);
    expect([...WITHDRAWAL_LINK_UNAVAILABLE]).toEqual(server);
  });

  it("reads a link's candidate and token only in the shape the server signs", () => {
    const source = readFileSync(CONSENT, "utf8");
    // The token grammar the server verifies, so the page and the server cannot disagree about it.
    expect(source).toContain("/^([1-9][0-9]{0,5})\\.([A-Za-z0-9_-]{43})$/");
    const token = `2.${"A".repeat(43)}`;
    expect(withdrawalLinkParams(new URLSearchParams(`c=rec_1&t=${token}`))).toEqual({
      candidateId: "rec_1",
      token,
    });
    expect(withdrawalLinkParams(new URLSearchParams(`c=rec_1`))).toBeNull();
    expect(withdrawalLinkParams(new URLSearchParams(`c=rec 1&t=${token}`))).toBeNull();
    expect(withdrawalLinkParams(new URLSearchParams(`c=rec_1&t=2.short`))).toBeNull();
    // A new link carries both in the fragment (ADR-0573); one sent before carries them in the query.
    expect(withdrawalLinkFromAddress("", `#c=rec_1&t=${token}`)).toEqual({
      candidateId: "rec_1",
      token,
    });
    expect(withdrawalLinkFromAddress(`?c=rec_1&t=${token}`, "")).toEqual({
      candidateId: "rec_1",
      token,
    });
    expect(withdrawalLinkFromAddress(`?c=rec_2&t=${token}`, `#c=rec_1&t=${token}`)).toEqual({
      candidateId: "rec_1",
      token,
    });
    expect(withdrawalLinkFromAddress(`?c=rec_2&t=${token}`, "#c=rec_1")).toEqual({
      candidateId: "rec_2",
      token,
    });
    expect(withdrawalLinkFromAddress("", "")).toBeNull();
  });
});

describe("interviewPlaceBody (ADR-0573)", () => {
  it("sends the address in person, the link by video, and nothing by phone or when blank", () => {
    expect(interviewPlaceBody("in_person", " Tower 2 ")).toEqual({ location: "Tower 2" });
    expect(interviewPlaceBody("video", "https://meet.example.com/a")).toEqual({
      meeting_link: "https://meet.example.com/a",
    });
    expect(interviewPlaceBody("phone_call", "x")).toEqual({});
    expect(interviewPlaceBody("video", "  ")).toEqual({});
  });
});
