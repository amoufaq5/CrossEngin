"use client";

import Link from "next/link";
import { useState, type FormEvent, type ReactElement } from "react";

import {
  RECORD_QUERY_REFUSAL_SENTENCES,
  RecordQueryRefused,
  askRecordQuestion,
  consoleListHref,
  type RecordQueryAnswer,
  type RecordQueryUnapplied,
} from "@/lib/record-query";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { tr } from "@/lib/i18n";

type State =
  | { readonly kind: "idle" }
  | { readonly kind: "asking" }
  | { readonly kind: "answered"; readonly answer: RecordQueryAnswer }
  | {
      readonly kind: "refused";
      readonly sentence: string;
      readonly unapplied: readonly RecordQueryUnapplied[];
    };

/**
 * "Ask about your records" (ADR-0496). The answer is a reading of the list it will open and a link
 * to that list — never records. What the person then sees is their own list request's answer, so
 * the reading is a description of a query and not a claim about what it will return.
 */
export function RecordQuestionBox(): ReactElement {
  const [question, setQuestion] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const q = question.trim();
    if (q === "" || state.kind === "asking") return;
    setState({ kind: "asking" });
    try {
      setState({ kind: "answered", answer: await askRecordQuestion(q) });
    } catch (err) {
      const code = err instanceof RecordQueryRefused ? err.code : null;
      const known = code !== null ? RECORD_QUERY_REFUSAL_SENTENCES[code] : undefined;
      const failure = classifyRequestFailure(err);
      const sentence =
        known ??
        (failure.kind === "refused" && err instanceof RecordQueryRefused && err.status === 422
          ? tr("recordQuestionBox.questionCouldNotTurnedInto", { detail: failure.detail })
          : tr("recordQuestionBox.couldNotAsk", { v0: requestFailureSentence(err) }));
      setState({
        kind: "refused",
        sentence,
        unapplied: err instanceof RecordQueryRefused ? err.unapplied : [],
      });
    }
  }

  return (
    <div className="relative hidden md:block">
      <form onSubmit={(e) => void submit(e)} className="flex items-center gap-1.5">
        <input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          maxLength={500}
          placeholder={tr("recordQuestionBox.askAboutYourRecords")}
          aria-label={tr("recordQuestionBox.askAboutYourRecords2")}
          className="w-72 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:ring-2 focus:ring-brand/30"
        />
        <button
          type="submit"
          disabled={state.kind === "asking" || question.trim() === ""}
          className="rounded-lg bg-brand px-2.5 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          {state.kind === "asking" ? tr("common.reading") : tr("recordQuestionBox.ask")}
        </button>
      </form>
      {state.kind === "answered" || state.kind === "refused" ? (
        <div className="absolute end-0 top-10 z-30 w-[28rem] rounded-xl border border-line bg-surface p-4 text-xs text-ink shadow-tile">
          {state.kind === "answered" ? (
            <>
              <p className="font-semibold text-ink">{tr("recordQuestionBox.willOpen")}</p>
              <p className="mt-1 text-ink-muted">{state.answer.reading}</p>
              <Unapplied items={state.answer.unapplied} />
              <p className="mt-2 text-ink-faint">
                {tr("recordQuestionBox.listFetchedYourOwnAccess")}
              </p>
              <div className="mt-3 flex items-center gap-3">
                <Link
                  href={consoleListHref(state.answer)}
                  onClick={() => setState({ kind: "idle" })}
                  className="rounded-lg bg-brand px-3 py-1.5 font-semibold text-white"
                >
                  {tr("recordQuestionBox.openList")}
                </Link>
                <button
                  onClick={() => setState({ kind: "idle" })}
                  className="font-semibold text-ink-faint hover:text-ink"
                >
                  {tr("common.dismiss")}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="text-ink">{state.sentence}</p>
              <Unapplied items={state.unapplied} />
              <button
                onClick={() => setState({ kind: "idle" })}
                className="mt-3 font-semibold text-ink-faint hover:text-ink"
              >
                {tr("common.dismiss")}
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Unapplied({
  items,
}: {
  readonly items: readonly RecordQueryUnapplied[];
}): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <div className="mt-2 rounded-lg bg-amber-50 p-2 text-amber-900">
      <p className="font-semibold">{tr("recordQuestionBox.notAppliedListMayInclude")}</p>
      <ul className="mt-1 list-disc ps-4">
        {items.map((u, i) => (
          <li key={i}>
            <span className="font-medium">“{u.phrase}”</span>: {u.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}
