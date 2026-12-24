// A design's change said in plain language (ADR-0494), and the AI paragraph written from it.
//
// The facts are computed by operate-server from the diff it already shows a reviewer, and arrive
// on every proposal read as `changeSummary`; this module only reads them. The paragraph is the one
// model-written part, fetched on a person's request and labelled as such wherever it is shown.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export type SummaryFactWeight = "leads" | "follows";

export interface SummaryFact {
  readonly kind: string;
  readonly weight: SummaryFactWeight;
  readonly sentence: string;
  readonly clause: string;
  readonly source: ReadonlyArray<string>;
  readonly removes: boolean;
  readonly sections: ReadonlyArray<string>;
}

export interface NotCoveredItem {
  readonly section: string;
  readonly sentence: string;
  readonly mayWithhold: boolean;
  readonly source: ReadonlyArray<string>;
}

export interface ChangeSummary {
  readonly version: 1;
  readonly headline: string;
  readonly basis: string;
  readonly impact: "none" | "additive" | "breaking";
  readonly impactSentence: string;
  readonly impactNote: string | null;
  readonly comparable: boolean;
  readonly leads: ReadonlyArray<SummaryFact>;
  readonly changes: ReadonlyArray<SummaryFact>;
  readonly risks: ReadonlyArray<SummaryFact>;
  readonly notCovered: ReadonlyArray<NotCoveredItem>;
  readonly removesNothing: boolean;
}

export interface DesignNarrative {
  readonly text: string;
  readonly aiWritten: true;
  readonly writtenFrom: "summary_facts";
  readonly providerLabel: string;
  readonly model: string;
}

/**
 * Where each audience asks for its paragraph. The reviewer asks over the review queue and the
 * tenant over its own proposals; both answer the same shape.
 */
export function narrativePath(audience: "reviewer" | "tenant", proposalId: string): string {
  const id = encodeURIComponent(proposalId);
  return audience === "reviewer"
    ? `/api/v1/platform/design-reviews/${id}/narrative`
    : `/api/v1/ai/manifests/${id}/narrative`;
}

/**
 * Why no paragraph was written, said plainly, keyed by the server's code. Not total over the
 * server's vocabulary (this app cannot import it), so an unknown code falls back to the server's own
 * detail, which every one of these refusals carries.
 */
const REFUSAL_WORDS: Readonly<Record<string, string>> = {
  ai_unavailable: tr("changeSummary.deploymentHasNoAiProvider"),
  ai_audit_unavailable: tr("changeSummary.deploymentCannotRecordAiCalls"),
  ai_action_unrecorded: tr("changeSummary.callCouldNotRecordedSo"),
  principal_names_no_person: tr("changeSummary.aiParagraphsWrittenOnlySigned"),
  provider_unpriced: tr("changeSummary.aiProviderPublishesNoPrice"),
  request_cost_ceiling: tr("changeSummary.wouldCostMoreThanLimit"),
  monthly_budget_exhausted: tr("changeSummary.workspaceSMonthlyAiBudget"),
  provider_error: tr("changeSummary.aiProviderDidNotAnswer"),
  response_too_long: tr("changeSummary.aiSAnswerWasToo"),
  response_cost_ceiling: tr("changeSummary.aiSAnswerRanPast"),
  narrative_empty: tr("changeSummary.aiAnsweredNoText"),
};

/** The sentence shown in place of the paragraph when it was refused. Never a fact about the design. */
export function narrativeRefusalSentence(err: unknown): string {
  if (err instanceof ApiError) {
    const words = err.code !== null ? REFUSAL_WORDS[err.code] : undefined;
    if (words !== undefined) return tr("changeSummary.noAiParagraph", { words });
    // A residency refusal is an RFC 9457 problem whose `detail` already names the rule.
    return tr("changeSummary.noAiParagraph2", { v0: err.detail.trim().replace(/[.!?\s]+$/, "") });
  }
  return tr("changeSummary.noAiParagraph2", {
    v0: err instanceof Error ? err.message : String(err),
  });
}

export async function requestNarrative(
  audience: "reviewer" | "tenant",
  proposalId: string,
): Promise<{ readonly narrative: DesignNarrative; readonly changeSummary: ChangeSummary }> {
  const res = await fetch(narrativePath(audience, proposalId), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text());
  }
  return (await res.json()) as { narrative: DesignNarrative; changeSummary: ChangeSummary };
}

/** The tenant's own proposal read, for the one field this module needs from it. */
export async function loadProposalChangeSummary(proposalId: string): Promise<ChangeSummary | null> {
  const res = await fetch(`/api/v1/ai/manifests/${encodeURIComponent(proposalId)}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text());
  }
  const json = (await res.json()) as { changeSummary?: ChangeSummary };
  return json.changeSummary ?? null;
}
