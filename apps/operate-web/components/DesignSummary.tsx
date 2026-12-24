"use client";

import { useEffect, useState } from "react";

import {
  loadProposalChangeSummary,
  narrativeRefusalSentence,
  requestNarrative,
  type ChangeSummary,
  type DesignNarrative,
  type SummaryFact,
} from "@/lib/change-summary";
import { requestFailureSentence } from "@/lib/request-failure";
import { tr, trn } from "@/lib/i18n";

// A design's change in plain language (ADR-0494): the facts first, each from one line of the
// detailed diff below it, then what the summary does not describe, then — only when somebody asks —
// a paragraph the AI writes from those facts, labelled as AI-written and shown beneath them, never
// in their place.

function FactList({ facts, tone }: { facts: ReadonlyArray<SummaryFact>; tone: "lead" | "plain" }) {
  if (facts.length === 0) return null;
  return (
    <ul className={`space-y-1 text-sm ${tone === "lead" ? "text-brand-700" : "text-ink"}`}>
      {facts.map((f, i) => (
        <li key={`${f.kind}-${i}`} className="flex gap-2" title={f.source.join(", ")}>
          <span aria-hidden="true">{tone === "lead" ? "!" : "•"}</span>
          <span>{f.sentence}</span>
        </li>
      ))}
    </ul>
  );
}

export function DesignSummaryPanel({
  summary,
  audience,
  proposalId,
}: {
  summary: ChangeSummary;
  audience: "reviewer" | "tenant";
  proposalId: string;
}) {
  // The facts the paragraph was written from replace the loaded ones when it arrives, so the
  // paragraph is never shown beneath facts other than its own.
  const [shown, setShown] = useState<ChangeSummary>(summary);
  const [narrative, setNarrative] = useState<DesignNarrative | null>(null);
  const [asking, setAsking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  useEffect(() => {
    setShown(summary);
    setNarrative(null);
    setRefusal(null);
  }, [proposalId, summary]);

  async function ask() {
    setAsking(true);
    setRefusal(null);
    try {
      const out = await requestNarrative(audience, proposalId);
      setShown(out.changeSummary);
      setNarrative(out.narrative);
    } catch (e) {
      setNarrative(null);
      setRefusal(narrativeRefusalSentence(e));
    } finally {
      setAsking(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-white px-4 py-3">
      <p className="text-sm font-semibold text-ink">{shown.headline}</p>
      <p className="text-xs text-ink-muted">
        {shown.basis} {shown.impactSentence}
        {shown.impactNote !== null ? ` ${shown.impactNote}` : ""}
      </p>

      {shown.leads.length > 0 && (
        <div>
          <div className="label">{tr("designSummary.readFirst")}</div>
          <FactList facts={shown.leads} tone="lead" />
        </div>
      )}
      {shown.changes.length > 0 && (
        <div>
          <div className="label">{tr("designSummary.alsoChanges")}</div>
          <FactList facts={shown.changes} tone="plain" />
        </div>
      )}
      {shown.notCovered.length > 0 && (
        <div>
          <div className="label">{tr("designSummary.notDescribedHere")}</div>
          <ul className="space-y-1 text-sm text-ink-muted">
            {shown.notCovered.map((n, i) => (
              <li key={`${n.section}-${i}`} title={n.source.join(", ")}>
                {n.mayWithhold ? "! " : ""}
                {n.sentence}
              </li>
            ))}
          </ul>
        </div>
      )}
      {shown.risks.length > 0 && (
        <div>
          <div className="label">{tr("designSummary.aboutProposalWhole")}</div>
          <FactList facts={shown.risks} tone="plain" />
        </div>
      )}

      <div className="border-t border-line pt-3">
        {narrative !== null ? (
          <div className="rounded-lg bg-surface-soft px-3 py-2">
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
              {trn("designSummary.writtenAiFromFactsAbove", {
                providerLabel: narrative.providerLabel,
              })}
            </div>
            <p className="text-sm text-ink">{narrative.text}</p>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void ask()}
            disabled={asking}
            className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-soft disabled:opacity-60"
          >
            {asking ? tr("designSummary.writing") : tr("designSummary.writeAiSummaryTheseFacts")}
          </button>
        )}
        {refusal !== null && <p className="mt-2 text-sm text-ink-muted">{refusal}</p>}
      </div>
    </div>
  );
}

/**
 * The tenant's design view, which holds the proposal but not its change summary: loads the one
 * field and renders the panel. Renders nothing while loading or when the server sends none.
 */
export function ProposalDesignSummary({ proposalId }: { proposalId: string }) {
  const [summary, setSummary] = useState<ChangeSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSummary(null);
    setError(null);
    loadProposalChangeSummary(proposalId)
      .then((s) => {
        if (!cancelled) setSummary(s);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(requestFailureSentence(e));
      });
    return () => {
      cancelled = true;
    };
  }, [proposalId]);

  if (error === null && summary === null) return null;
  return (
    <div className="mt-6 border-t border-line pt-5">
      <div className="label">{tr("common.plainLanguage")}</div>
      {summary !== null ? (
        <DesignSummaryPanel summary={summary} audience="tenant" proposalId={proposalId} />
      ) : (
        <p className="text-sm text-ink-muted">
          {trn("designSummary.couldNotLoadSummary", { error })}
        </p>
      )}
    </div>
  );
}
