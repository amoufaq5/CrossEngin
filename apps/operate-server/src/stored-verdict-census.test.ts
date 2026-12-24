import type { ChainedLogEntry } from "@crossengin/forensics";
import { describe, expect, it } from "vitest";

import {
  MAX_NAMED_ABSENT_VERDICTS,
  STORED_VERDICT_CENSUS_GRADE,
  STORED_VERDICT_CENSUS_OUTCOMES,
  compareStoredVerdicts,
  formatStoredVerdictCensus,
  noStoredVerdictCensus,
  type StoredVerdictClaim,
} from "./stored-verdict-census.js";

const AT = "2026-11-01T00:00:00.000Z";
const digestAt = (seq: number): string => `${String(seq).padStart(2, "0")}${"a".repeat(62)}`;

function chainOf(sequences: readonly number[]): readonly ChainedLogEntry[] {
  return sequences.map((seq) => ({
    sequenceNumber: seq,
    kind: "security_event" as const,
    recordedAt: AT,
    actorReference: "actor",
    payloadSha256: digestAt(seq),
    payloadSizeBytes: 1,
    priorEntryHash: "0".repeat(64),
    entryHash: "c".repeat(64),
    signingKeyFingerprint: "d".repeat(64),
    signature: "sig",
  }));
}

const claimAt = (seq: number): StoredVerdictClaim => ({
  verdictId: `aiv_${String(seq).padStart(32, "0")}`,
  recordedDigest: digestAt(seq),
  reportDigest: digestAt(seq),
});

const read = (claims: readonly StoredVerdictClaim[]) => ({ kind: "read" as const, claims });

describe("compareStoredVerdicts", () => {
  it("is consistent when every row's content is carried, and when there is no row", () => {
    expect(
      compareStoredVerdicts({
        census: read([claimAt(1), claimAt(3)]),
        chain: chainOf([0, 1, 2, 3]),
      }),
    ).toEqual({ outcome: "consistent", rows: 2, absent: 0, unbound: 0, absentVerdictIds: [] });
    // A new scope: nothing stored, so nothing a window or an empty chain could fail to answer.
    expect(compareStoredVerdicts({ census: read([]), chain: null }).outcome).toBe("consistent");
    expect(compareStoredVerdicts({ census: read([]), chain: [] }).outcome).toBe("consistent");
  });

  it("names a row absent when the chain is empty (ADR-0481's case)", () => {
    const check = compareStoredVerdicts({ census: read([claimAt(3)]), chain: [] });
    expect(check).toMatchObject({ outcome: "absent_from_chain", rows: 1, absent: 1 });
    expect(check.absentVerdictIds).toEqual([claimAt(3).verdictId]);
  });

  it("names the rows whose entries a cut removed when the chain is not empty (open question 6)", () => {
    const check = compareStoredVerdicts({
      census: read([claimAt(1), claimAt(3), claimAt(5)]),
      chain: chainOf([0, 1, 2]),
    });
    expect(check).toMatchObject({ outcome: "absent_from_chain", rows: 3, absent: 2, unbound: 0 });
  });

  it("requires both digests to be carried, so one column pointed at a survivor does not pass", () => {
    const pointedRecorded = { ...claimAt(5), recordedDigest: digestAt(1) };
    const pointedReport = { ...claimAt(5), reportDigest: digestAt(1) };
    for (const claim of [pointedRecorded, pointedReport]) {
      expect(
        compareStoredVerdicts({ census: read([claim]), chain: chainOf([0, 1, 2]) }).outcome,
      ).toBe("absent_from_chain");
    }
  });

  it("calls a row it cannot bind unbound, and a row whose two digests disagree unbound", () => {
    const blind = { ...claimAt(1), reportDigest: null };
    const nothing = { verdictId: null, recordedDigest: null, reportDigest: null };
    const split = { ...claimAt(1), recordedDigest: digestAt(2) };
    expect(
      compareStoredVerdicts({ census: read([blind, nothing, split]), chain: chainOf([0, 1, 2]) }),
    ).toMatchObject({ outcome: "unbound_rows", rows: 3, absent: 0, unbound: 3 });
    // A legacy row with no recorded digest binds through its report alone.
    const legacy = { ...claimAt(1), recordedDigest: null };
    expect(compareStoredVerdicts({ census: read([legacy]), chain: chainOf([0, 1]) }).outcome).toBe(
      "consistent",
    );
  });

  it("answers nothing over a window or a withheld chain, and grades an unreadable census unproven", () => {
    expect(
      compareStoredVerdicts({ census: read([claimAt(5)]), chain: chainOf([4, 5]) }).outcome,
    ).toBe("unverifiable_here");
    expect(compareStoredVerdicts({ census: read([claimAt(5)]), chain: null }).outcome).toBe(
      "unverifiable_here",
    );
    expect(
      compareStoredVerdicts({ census: { kind: "unreadable", detail: "x" }, chain: [] }).outcome,
    ).toBe("census_unreadable");
    expect(compareStoredVerdicts({ census: null, chain: [] })).toEqual(noStoredVerdictCensus());
  });

  it("names at most MAX_NAMED_ABSENT_VERDICTS rows and counts every one", () => {
    const claims = Array.from({ length: MAX_NAMED_ABSENT_VERDICTS + 5 }, (_, i) => claimAt(i + 10));
    const check = compareStoredVerdicts({ census: read(claims), chain: chainOf([0]) });
    expect(check.absent).toBe(MAX_NAMED_ABSENT_VERDICTS + 5);
    expect(check.absentVerdictIds).toHaveLength(MAX_NAMED_ABSENT_VERDICTS);
  });
});

describe("STORED_VERDICT_CENSUS_GRADE", () => {
  it("disproves only for an absent row, and is unproven only where nothing was established", () => {
    expect(
      STORED_VERDICT_CENSUS_OUTCOMES.filter((o) => STORED_VERDICT_CENSUS_GRADE[o] === "disproves"),
    ).toEqual(["absent_from_chain"]);
    expect(
      STORED_VERDICT_CENSUS_OUTCOMES.filter((o) => STORED_VERDICT_CENSUS_GRADE[o] === "unproven"),
    ).toEqual(["census_unreadable", "unbound_rows"]);
  });
});

describe("formatStoredVerdictCensus", () => {
  it("is silent on the healthy and the unrecorded census, and prints no digest or id", () => {
    expect(formatStoredVerdictCensus(noStoredVerdictCensus())).toEqual([]);
    expect(
      formatStoredVerdictCensus(
        compareStoredVerdicts({ census: read([claimAt(1)]), chain: chainOf([0, 1]) }),
      ),
    ).toEqual([]);
    for (const outcome of STORED_VERDICT_CENSUS_OUTCOMES) {
      const lines = formatStoredVerdictCensus({
        outcome,
        rows: 2,
        absent: 1,
        unbound: 1,
        absentVerdictIds: [claimAt(3).verdictId ?? ""],
      });
      for (const line of lines) {
        expect(line, outcome).not.toMatch(/[0-9a-f]{32}/);
        expect(line, outcome).not.toContain("aiv_");
      }
    }
  });
});
