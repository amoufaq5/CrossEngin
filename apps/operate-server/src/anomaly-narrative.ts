import {
  UNUSUAL_ENTRIES_NARRATIVE_UNRECORDABLE,
  UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS,
  type UnusualEntriesNarrator,
  type UnusualEntriesReport,
  type UnusualEntryFact,
  type UnusualEntryRecordRef,
} from "@crossengin/operate-runtime";
import { SENSITIVE_DATA_CLASSIFICATIONS } from "@crossengin/types/meta-schema";

import { aiAssistRefusalOutput, type AiActionRecorder, type AiAssist } from "./ai-assist.js";

/*
 * The plain-English summary of the unusual-entries findings (ADR-0499), written by the model through
 * the one guarded call (ADR-0492). The findings themselves are deterministic and decided in
 * `@crossengin/operate-runtime`; the model is handed them and asked only to say them in prose.
 */

/** The findings one narrative is written from. The rest are counted, so the model is not told the list is whole. */
export const NARRATIVE_MAX_FINDINGS = 50;
export const NARRATIVE_MAX_OUTPUT_TOKENS = 600;
export const NARRATIVE_MAX_RESPONSE_CHARS = 4000;

const SYSTEM_PROMPT = [
  "You help a finance reviewer read a list of unusual entries found by fixed rules in their accounting records.",
  "Write a short plain-English summary (at most 200 words) grouped by kind of finding, saying which records to look at first and why.",
  "Use only the records, numbers and reasons given. Do not invent records, amounts, people or causes.",
  "These are leads for review, not conclusions: never say that fraud or an error occurred.",
  "Refer to a record by the number or id given. Where a value is shown as withheld, do not guess it.",
].join(" ");

/** Whether a value of this classification may go into a prompt on this deployment (ADR-0492's rule). */
function mayCarry(
  classification: UnusualEntryFact["classification"],
  assist: Pick<AiAssist, "mayReceiveClassifiedValues">,
): boolean {
  if (classification === null) return true;
  if (!SENSITIVE_DATA_CLASSIFICATIONS.has(classification)) return true;
  return assist.mayReceiveClassifiedValues;
}

function recordLabel(
  ref: UnusualEntryRecordRef,
  assist: Pick<AiAssist, "mayReceiveClassifiedValues">,
): string {
  const number =
    ref.number !== null && mayCarry(ref.numberClassification, assist) ? ref.number : null;
  return number !== null ? `${ref.entity} ${number}` : `${ref.entity} id ${ref.id}`;
}

function factLine(
  f: UnusualEntryFact,
  assist: Pick<AiAssist, "mayReceiveClassifiedValues">,
): string {
  const value = mayCarry(f.classification, assist)
    ? f.value
    : `[withheld: ${f.classification ?? "classified"}]`;
  return `${f.entity} ${f.id} ${f.field}=${value}`;
}

/**
 * The prompt, built from the structured findings and never from their display `summary`, which
 * carries values without saying which field they came from. A classified field's value is replaced
 * by its classification unless the model runs on this deployment's own hardware.
 */
export function anomalyNarrativePrompt(
  report: UnusualEntriesReport,
  assist: Pick<AiAssist, "mayReceiveClassifiedValues">,
): { readonly system: string; readonly user: string } {
  const shown = report.findings.slice(0, NARRATIVE_MAX_FINDINGS);
  const lines: string[] = [];
  lines.push(
    `Findings: ${report.findings.length.toString()}${shown.length < report.findings.length ? ` (the first ${shown.length.toString()} are listed)` : ""}.`,
  );
  if (!report.complete) {
    lines.push(
      `The scan stopped at its row ceiling on: ${report.bounded.join(", ")}, so other entries may exist.`,
    );
  }
  const skipped = report.detectors.filter((d) => d.status !== "ran").map((d) => d.detector);
  if (skipped.length > 0) lines.push(`Rules not run for this reader: ${skipped.join(", ")}.`);
  lines.push("");
  for (const f of shown) {
    lines.push(`- Rule ${f.detector}: ${UNUSUAL_ENTRY_DETECTOR_DESCRIPTIONS[f.detector]}`);
    lines.push(`  Records: ${f.records.map((r) => recordLabel(r, assist)).join("; ")}`);
    if (f.facts.length > 0)
      lines.push(`  Facts: ${f.facts.map((x) => factLine(x, assist)).join("; ")}`);
  }
  return { system: SYSTEM_PROMPT, user: lines.join("\n") };
}

export interface AnomalyNarratorOptions {
  readonly assist: AiAssist;
  /** Records each call before its answer is served; a throw refuses the answer. */
  readonly record: AiActionRecorder;
}

export function buildAnomalyNarrator(opts: AnomalyNarratorOptions): UnusualEntriesNarrator {
  return async ({ tenantId, principalUserId, report }) => {
    const prompt = anomalyNarrativePrompt(report, opts.assist);
    const result = await opts.assist.complete({
      feature: "anomaly_narrative",
      tenantId,
      system: prompt.system,
      user: prompt.user,
      maxOutputTokens: NARRATIVE_MAX_OUTPUT_TOKENS,
      maxResponseChars: NARRATIVE_MAX_RESPONSE_CHARS,
      jsonMode: false,
    });
    // A blank answer is refused below as a provider failure, so it is recorded as one: a row reading
    // `answered` beside a 502 would say a narrative was produced when none was served.
    const blank = result.ok && result.text.trim() === "";
    try {
      await opts.record({
        feature: "anomaly_narrative",
        tenantId,
        principalId: principalUserId,
        outcome: result.ok ? (blank ? "provider_error" : "answered") : result.refusal,
        providerLabel: opts.assist.providerLabel,
        model: opts.assist.model,
        usage: result.usage,
        entity: "UnusualEntries",
      });
    } catch {
      return {
        ok: false,
        output: {
          kind: "json",
          status: 503,
          body: {
            error: UNUSUAL_ENTRIES_NARRATIVE_UNRECORDABLE,
            detail: "the model call could not be recorded, so its narrative was not served",
          },
        },
      };
    }
    if (!result.ok) return { ok: false, output: aiAssistRefusalOutput(result) };
    if (blank) {
      return {
        ok: false,
        output: {
          kind: "json",
          status: 502,
          body: { error: "provider_error", detail: "the AI provider answered with no text" },
        },
      };
    }
    return {
      ok: true,
      text: result.text.trim(),
      providerLabel: result.providerLabel,
      model: result.model,
    };
  };
}
