import type { CompletionChunk, CompletionRequest } from "@crossengin/ai-providers";
import type { UnusualEntriesReport, UnusualFinding } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { buildAiAssist, type AiActionEvent, type AiAssist } from "./ai-assist.js";
import type { AiProviderEndpoint, DesignCompletionProvider } from "./ai-design.js";
import {
  anomalyNarrativePrompt,
  buildAnomalyNarrator,
  NARRATIVE_MAX_FINDINGS,
} from "./anomaly-narrative.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const PERSON = "22222222-2222-4222-8222-222222222222";

const finding = (n: number, totalClass: "commercial_sensitive" | null = null): UnusualFinding => ({
  detector: "duplicate_bills",
  summary: `Bills BILL-${n.toString()}a and BILL-${n.toString()}b for 1200.00 USD`,
  records: [
    {
      entity: "Bill",
      id: `b${n.toString()}a`,
      number: `BILL-${n.toString()}a`,
      numberClassification: null,
    },
    {
      entity: "Bill",
      id: `b${n.toString()}b`,
      number: `BILL-${n.toString()}b`,
      numberClassification: null,
    },
  ],
  facts: [
    {
      entity: "Bill",
      id: `b${n.toString()}a`,
      field: "total",
      value: "1200.00",
      classification: totalClass,
    },
    {
      entity: "Bill",
      id: `b${n.toString()}a`,
      field: "currency",
      value: "USD",
      classification: null,
    },
  ],
});

function report(findings: readonly UnusualFinding[]): UnusualEntriesReport {
  return {
    generatedAt: "2026-12-13T10:00:00.000Z",
    ceiling: 20000,
    complete: true,
    bounded: [],
    timezone: { zone: "UTC", source: "default_utc" },
    thresholds: {
      duplicateBillWindowDays: 14,
      businessHours: { start: 7, end: 19 },
      weekendDays: ["Sunday", "Saturday"],
      largeRoundAmountMin: "10000.00",
      roundAmountStep: "1000.00",
    },
    detectors: [],
    findings,
    notChecked: [],
  };
}

function assist(
  endpoint: AiProviderEndpoint,
  chunks: readonly CompletionChunk[],
  seen: CompletionRequest[] = [],
): AiAssist {
  const provider: DesignCompletionProvider = {
    pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 2 },
    async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      seen.push(req);
      for (const c of chunks) yield c;
    },
  };
  return buildAiAssist({
    provider,
    providerLabel: "fake",
    model: "fake-model",
    endpoint,
    tenantPseudonymFor: null,
  });
}

const text = (t: string): CompletionChunk => ({ kind: "text", text: t }) as CompletionChunk;
const usage = (cost: number): CompletionChunk =>
  ({ kind: "usage_final", usage: { inputTokens: 10, outputTokens: 20, cost } }) as CompletionChunk;

describe("anomalyNarrativePrompt", () => {
  it("names records by number and carries an unclassified value", () => {
    const p = anomalyNarrativePrompt(report([finding(1)]), { mayReceiveClassifiedValues: false });
    expect(p.user).toContain("Bill BILL-1a");
    expect(p.user).toContain("total=1200.00");
    expect(p.system).toContain("leads for review");
  });

  it("withholds a classified value from a model that is not self-hosted, and sends it to one that is", () => {
    const r = report([finding(1, "commercial_sensitive")]);
    const vendor = anomalyNarrativePrompt(r, { mayReceiveClassifiedValues: false });
    expect(vendor.user).not.toContain("1200.00");
    expect(vendor.user).toContain("total=[withheld: commercial_sensitive]");
    expect(anomalyNarrativePrompt(r, { mayReceiveClassifiedValues: true }).user).toContain(
      "total=1200.00",
    );
  });

  it("names a record by id when its number is classified and may not be sent", () => {
    const f: UnusualFinding = {
      ...finding(1),
      records: [{ entity: "Bill", id: "b1a", number: "SECRET-NO", numberClassification: "pii" }],
    };
    const p = anomalyNarrativePrompt(report([f]), { mayReceiveClassifiedValues: false });
    expect(p.user).toContain("Bill id b1a");
    expect(p.user).not.toContain("SECRET-NO");
  });

  it("never sends the display summary, and lists at most the cap while saying how many there are", () => {
    const many = Array.from({ length: NARRATIVE_MAX_FINDINGS + 5 }, (_, i) => finding(i));
    const p = anomalyNarrativePrompt(report(many), { mayReceiveClassifiedValues: false });
    expect(p.user).toContain(
      `Findings: ${(NARRATIVE_MAX_FINDINGS + 5).toString()} (the first ${NARRATIVE_MAX_FINDINGS.toString()} are listed)`,
    );
    expect(p.user).not.toContain(" and BILL-");
    expect(p.user.match(/- Rule /g)).toHaveLength(NARRATIVE_MAX_FINDINGS);
  });
});

describe("buildAnomalyNarrator", () => {
  it("answers the model's text and records the call, with no prompt or answer in the record", async () => {
    const seen: CompletionRequest[] = [];
    const events: AiActionEvent[] = [];
    const narrator = buildAnomalyNarrator({
      assist: assist("vendor", [text("  Two bills look duplicated.  "), usage(0.001)], seen),
      record: async (e) => void events.push(e),
    });
    const out = await narrator({
      tenantId: TENANT,
      principalUserId: PERSON,
      report: report([finding(1)]),
    });
    expect(out).toEqual({
      ok: true,
      text: "Two bills look duplicated.",
      providerLabel: "fake",
      model: "fake-model",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.maxTokens).toBe(600);
    expect(events).toEqual([
      expect.objectContaining({
        feature: "anomaly_narrative",
        tenantId: TENANT,
        principalId: PERSON,
        outcome: "answered",
        model: "fake-model",
        entity: "UnusualEntries",
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("duplicated");
    expect(JSON.stringify(events)).not.toContain("BILL-1a");
  });

  it("refuses the answer when the call cannot be recorded", async () => {
    const narrator = buildAnomalyNarrator({
      assist: assist("vendor", [text("ok"), usage(0.001)]),
      record: async () => {
        throw new Error("emitter down");
      },
    });
    const out = await narrator({
      tenantId: TENANT,
      principalUserId: PERSON,
      report: report([finding(1)]),
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.output).toMatchObject({
      status: 503,
      body: { error: "unusual_entries_narrative_unrecordable" },
    });
  });

  it("records and answers a refused call with the guarded call's own status", async () => {
    const events: AiActionEvent[] = [];
    const narrator = buildAnomalyNarrator({
      assist: assist("vendor", [text("x".repeat(5000)), usage(0.001)]),
      record: async (e) => void events.push(e),
    });
    const out = await narrator({
      tenantId: TENANT,
      principalUserId: PERSON,
      report: report([finding(1)]),
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.output).toMatchObject({ status: 502, body: { error: "response_too_long" } });
    expect(events.map((e) => e.outcome)).toEqual(["response_too_long"]);
  });

  it("refuses an empty answer rather than serving a blank narrative, and records it as a provider failure", async () => {
    const events: AiActionEvent[] = [];
    const narrator = buildAnomalyNarrator({
      assist: assist("vendor", [text("   "), usage(0)]),
      record: async (e) => void events.push(e),
    });
    const out = await narrator({
      tenantId: TENANT,
      principalUserId: PERSON,
      report: report([finding(1)]),
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.output).toMatchObject({ status: 502, body: { error: "provider_error" } });
    expect(events.map((e) => e.outcome)).toEqual(["provider_error"]);
  });
});
