// The review page's contract with `/v1/meta/unusual-entries` (ADR-0499). Every request goes through
// this app's /api proxy, which turns the session cookie into the API's bearer token, so the scan runs
// as the signed-in person and sees only what their own grants show them.
//
// The vocabularies held here are compared against the server's source as text in
// `unusual-entries.test.ts`, because this app depends on no contract package.

import type { BoundedReadDeclaration } from "@/lib/bounded-read";
import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const UNUSUAL_ENTRY_DETECTORS = [
  "duplicate_bills",
  "off_hours_manual_journal",
  "round_amount_manual_journal",
  "overpaid_invoices",
  "overpaid_bills",
  "credit_notes_exceed_invoice",
] as const;
export type UnusualEntryDetector = (typeof UNUSUAL_ENTRY_DETECTORS)[number];

export const UNUSUAL_ENTRY_SKIP_REASONS = [
  "entity_list_not_granted",
  "field_not_readable",
  "timezone_unresolvable",
  "timezone_unreadable",
] as const;
export type UnusualEntrySkipReason = (typeof UNUSUAL_ENTRY_SKIP_REASONS)[number];

/** A short heading per rule. The full rule, with its threshold, comes from the server. */
export const DETECTOR_TITLE: Readonly<Record<UnusualEntryDetector, string>> = {
  duplicate_bills: "Likely duplicate bills",
  off_hours_manual_journal: "Manual journals posted out of hours",
  round_amount_manual_journal: "Manual journals with large round amounts",
  overpaid_invoices: "Invoices paid more than is due",
  overpaid_bills: "Bills paid more than is due",
  credit_notes_exceed_invoice: "Invoices credited more than their total",
};

/** Why a rule did not run for this reader, in the reader's terms and with the remedy that is theirs. */
export const SKIP_REASON_SENTENCE: Readonly<Record<UnusualEntrySkipReason, (entity: string | undefined, fields: readonly string[]) => string>> = {
  entity_list_not_granted: (entity) =>
    `Not run: your role cannot list ${entity ?? "the records it reads"}, so this rule was not run on your behalf.`,
  field_not_readable: (entity, fields) =>
    `Not run: your role cannot read ${fields.length > 0 ? fields.map((f) => `${entity ?? ""}.${f}`).join(", ") : "a field it needs"}.`,
  timezone_unresolvable: () =>
    "Not run: the workspace timezone in Settings is not one the server recognises, so posting hours cannot be read.",
  timezone_unreadable: () => "Not run: the workspace settings could not be read, so posting hours cannot be placed in a timezone.",
};

export interface UnusualEntryRecordRef {
  readonly entity: string;
  readonly id: string;
  readonly number: string | null;
}

export interface UnusualFinding {
  readonly detector: UnusualEntryDetector;
  readonly summary: string;
  readonly records: readonly UnusualEntryRecordRef[];
}

export interface UnusualEntryDetectorReport {
  readonly detector: UnusualEntryDetector;
  readonly description: string;
  readonly status: "ran" | "skipped" | "not_applicable" | "read_failed";
  readonly reason?: UnusualEntrySkipReason;
  readonly entity?: string;
  readonly fields?: readonly string[];
  readonly examined?: number;
  readonly withheld?: number;
  readonly unreadable?: number;
  readonly complete?: boolean;
  readonly findings?: number;
}

export interface UnusualEntriesReport extends BoundedReadDeclaration {
  readonly generatedAt: string;
  readonly ceiling: number;
  readonly timezone: { readonly zone: string; readonly source: "setting" | "default_utc" } | null;
  readonly detectors: readonly UnusualEntryDetectorReport[];
  readonly findings: readonly UnusualFinding[];
  readonly notChecked: readonly string[];
}

export interface UnusualEntriesNarrative {
  readonly text: string;
  readonly aiWritten: true;
  readonly provider: string;
  readonly model: string;
}

export interface UnusualEntriesWithNarrative extends UnusualEntriesReport {
  readonly narrative: UnusualEntriesNarrative | null;
  readonly narrativeSkipped?: "no_findings";
}

/** One sentence for a rule's outcome. A total switch over the status, so a fifth status is a compile error here. */
export function detectorStatusSentence(d: UnusualEntryDetectorReport): string {
  switch (d.status) {
    case "ran": {
      const found = d.findings ?? 0;
      const parts = [`Checked ${String(d.examined ?? 0)} record(s); ${found === 0 ? "nothing flagged" : `${String(found)} flagged`}.`];
      if ((d.withheld ?? 0) > 0) parts.push(`${String(d.withheld)} withheld from you by policy.`);
      if ((d.unreadable ?? 0) > 0) parts.push(`${String(d.unreadable)} could not be read.`);
      if (d.complete === false) parts.push("Stopped at the row ceiling, so later records were not checked.");
      return parts.join(" ");
    }
    case "skipped":
      return d.reason !== undefined
        ? SKIP_REASON_SENTENCE[d.reason](d.entity, d.fields ?? [])
        : "Not run for your role.";
    case "not_applicable":
      return `Not applicable: this workspace has no ${d.entity ?? "records"}${(d.fields ?? []).length > 0 ? ` field(s) ${(d.fields ?? []).join(", ")}` : ""}.`;
    case "read_failed":
      return `Not run: ${d.entity ?? "a record set"} could not be read. The cause is in the server log under this request.`;
  }
}

/** The narrative route's own refusals, in the reader's terms; null for anything else. */
export const NARRATIVE_REFUSAL_MEANING: Readonly<Record<string, string>> = {
  unusual_entries_ai_unavailable: "No AI provider is configured on this deployment, so no summary can be written.",
  unusual_entries_narrative_unrecordable:
    "The AI call could not be recorded in the audit log, so its summary was not shown. Try again later.",
  monthly_budget_exhausted: "This workspace's monthly AI budget is spent.",
  request_cost_ceiling: "There are too many findings to summarise within the AI cost limit for one request.",
  residency_refused: "This workspace's data-residency profile does not allow the configured AI provider.",
};

export function narrativeRefusalMeaning(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code === null) return null;
  return NARRATIVE_REFUSAL_MEANING[err.code] ?? null;
}

const BASE = "/api/v1/meta/unusual-entries";

async function refuse(res: Response): Promise<never> {
  handleUnauthorized(res);
  throw new ApiError(res.status, await res.text().catch(() => res.statusText));
}

export async function fetchUnusualEntries(): Promise<UnusualEntriesReport> {
  const res = await fetch(BASE, { headers: { accept: "application/json" } });
  if (!res.ok) await refuse(res);
  return (await res.json()) as UnusualEntriesReport;
}

export async function requestNarrative(): Promise<UnusualEntriesWithNarrative> {
  const res = await fetch(`${BASE}/narrative`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) await refuse(res);
  return (await res.json()) as UnusualEntriesWithNarrative;
}
