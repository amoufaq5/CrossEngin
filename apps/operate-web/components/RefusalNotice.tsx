"use client";

// A refusal, said to the person who met it (ADR-0495): the catalog's plain sentence and remedy
// first, the code and the server's own message folded away for whoever has to look further. A
// refusal the catalog cannot explain shows the message it always showed, and offers to ask the
// deployment's AI — labelled as such, because a model's reading is a guess and the catalog's is not.

import { useState } from "react";

import { explainRefusal, explainRequestBody, refusalFacts } from "@/lib/refusal-explain";
import { ApiError, requestFailureSentence } from "@/lib/request-failure";

/**
 * A page's caught refusal beside the message it set as its error. A page renders the notice only
 * while `message` is still its error, so a sentence the page wrote itself later is shown as written
 * rather than replaced by an older refusal's explanation.
 */
export interface RefusalFailure {
  readonly err: unknown;
  /** `METHOD /v1/...` of the refused request. */
  readonly operation: string;
  readonly message: string;
}

type AiState =
  | { readonly kind: "idle" }
  | { readonly kind: "asking" }
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "failed"; readonly text: string };

export function RefusalNotice({
  error,
  fallback,
  operation,
}: {
  readonly error: unknown;
  /** What the page would have said without the catalog. Defaults to the shared failure sentence. */
  readonly fallback?: string;
  /** `METHOD /v1/...` of the request that was refused, so the model knows what was attempted. */
  readonly operation?: string;
}) {
  // The answer belongs to the refusal it was asked about. A page reuses this notice in one place for
  // successive refusals, so an answer kept for an earlier one would be shown under a later one.
  const [asked, setAsked] = useState<{ readonly about: unknown; readonly state: AiState }>({
    about: null,
    state: { kind: "idle" },
  });
  const ai: AiState = asked.about === error ? asked.state : { kind: "idle" };
  const setAi = (state: AiState): void => setAsked({ about: error, state });
  const explained = explainRefusal(error);
  const facts = refusalFacts(error);

  if (explained !== null) {
    return (
      <div className="space-y-1">
        <p className="font-medium">{explained.what}</p>
        <p>
          <span className="font-semibold">What you can do: </span>
          {explained.fix}
        </p>
        <details className="text-xs opacity-80">
          <summary className="cursor-pointer">Technical detail</summary>
          <p className="mt-1 font-mono">
            {explained.code}
            {explained.status !== null ? ` · ${explained.status.toString()}` : ""}
          </p>
          {explained.detail !== "" && <p className="mt-1">{explained.detail}</p>}
        </details>
      </div>
    );
  }

  const ask = explainRequestBody(error, operation);
  async function askAi(): Promise<void> {
    if (ask === null) return;
    setAi({ kind: "asking" });
    try {
      const res = await fetch("/api/v1/ai/explain-refusal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(ask),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new ApiError(res.status, text);
        // The explainer's own refusals are catalogued too, so its failure is told the same way.
        setAi({
          kind: "failed",
          text:
            res.status === 404
              ? "AI explanations are not available on this deployment."
              : requestFailureSentence(err),
        });
        return;
      }
      const body = JSON.parse(text) as { explanation?: unknown };
      setAi(
        typeof body.explanation === "string"
          ? { kind: "answered", text: body.explanation }
          : { kind: "failed", text: "The AI service answered with nothing that could be shown." },
      );
    } catch (e) {
      setAi({ kind: "failed", text: requestFailureSentence(e) });
    }
  }

  return (
    <div className="space-y-2">
      <p>{fallback ?? requestFailureSentence(error)}</p>
      {facts?.code !== null && facts?.code !== undefined && <p className="font-mono text-xs opacity-80">{facts.code}</p>}
      {ask !== null && ai.kind === "idle" && (
        <button
          type="button"
          onClick={() => void askAi()}
          className="rounded-md border border-current px-2 py-0.5 text-xs font-medium hover:opacity-80"
        >
          Explain this (AI)
        </button>
      )}
      {ai.kind === "asking" && <p className="text-xs">Asking the AI…</p>}
      {ai.kind === "answered" && (
        <div className="rounded-md border border-current/30 bg-white/60 p-2 text-ink">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Written by AI — it may be wrong</p>
          <p className="mt-1 whitespace-pre-line">{ai.text}</p>
        </div>
      )}
      {ai.kind === "failed" && <p className="text-xs">{ai.text}</p>}
    </div>
  );
}
