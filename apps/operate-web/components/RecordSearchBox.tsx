"use client";

import Link from "next/link";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import {
  RECORD_SEARCH_MAX_LENGTH,
  RECORD_SEARCH_MIN_LENGTH,
  RecordSearchNotServed,
  entitiesLeftOut,
  recordHref,
  searchRecords,
  searchTermUsable,
  type RecordSearchAnswer,
  type RecordSearchGroup,
  type RecordSearchSkip,
} from "@/lib/record-search";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, requestFailureSentence } from "@/lib/request-failure";
import { entityByName, useSchema, type UiSchema } from "@/lib/schema";
import { tr, trn } from "@/lib/i18n";

type State =
  | { readonly kind: "idle" }
  | { readonly kind: "searching" }
  | { readonly kind: "answered"; readonly answer: RecordSearchAnswer }
  | { readonly kind: "failed"; readonly sentence: string };

/** Most records the server returns in one answer; quoted when it cut a group short. */
const SEARCH_TOTAL_CAP = 50;

function entityLabel(schema: UiSchema | null, name: string): string {
  return entityByName(schema, name)?.label ?? name;
}

function fieldLabel(schema: UiSchema | null, entity: string, field: string): string {
  return entityByName(schema, entity)?.fields.find((f) => f.name === field)?.label ?? field;
}

function skipSentence(schema: UiSchema | null, s: RecordSearchSkip): string {
  const entity = entityLabel(schema, s.entity);
  switch (s.reason) {
    case "not_listable":
      return tr("recordSearch.skipNotListable", { entity });
    case "not_served":
      return tr("recordSearch.skipNotServed", { entity });
    case "failed":
      return tr("recordSearch.skipFailed", { entity });
    case "refused": {
      const explained =
        s.code === undefined
          ? null
          : explainRefusal(
              new ApiError(400, JSON.stringify({ error: s.code, detail: s.detail ?? "" })),
            );
      return tr("recordSearch.skipRefused", {
        entity,
        reason: explained?.what ?? s.detail ?? s.code ?? "",
      });
    }
    case "no_searchable_fields":
      return "";
  }
}

/**
 * The search box in the shell bar (ADR-0642). The server searches each kind of record with the
 * person's own list, so what comes back is what their lists would show, and a hit carries only
 * fields they may read. Every kind of record the search was refused for, or did not reach, is named
 * under the results rather than left out.
 */
export function RecordSearchBox(): ReactElement | null {
  const { schema } = useSchema();
  const [term, setTerm] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const [served, setServed] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const inFlight = useRef<AbortController | null>(null);

  // Ctrl+K / Cmd+K anywhere, and "/" when the person is not typing in a field, focus the box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT");
      if ((e.key === "k" || e.key === "K") && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      } else if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  async function run(entities: readonly string[] = []): Promise<void> {
    const q = term.trim();
    if (!searchTermUsable(q)) return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setState({ kind: "searching" });
    try {
      const answer = await searchRecords(q, entities, controller.signal);
      if (inFlight.current === controller) setState({ kind: "answered", answer });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof RecordSearchNotServed) {
        setServed(false);
        setState({ kind: "idle" });
        return;
      }
      const explained = explainRefusal(err);
      setState({
        kind: "failed",
        sentence: tr("recordSearch.failed", {
          reason: explained?.what ?? requestFailureSentence(err),
        }),
      });
    }
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (state.kind === "searching") return;
    void run();
  }

  function onInputKey(e: ReactKeyboardEvent<HTMLInputElement>): void {
    if (e.key === "Escape") {
      setState({ kind: "idle" });
      input.current?.blur();
    }
  }

  if (!served) return null;
  const tooShort = term.trim() !== "" && [...term.trim()].length < RECORD_SEARCH_MIN_LENGTH;

  return (
    <div className="relative hidden md:block">
      <form role="search" onSubmit={submit} className="flex items-center gap-1.5">
        <input
          ref={input}
          type="search"
          dir="auto"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          onKeyDown={onInputKey}
          maxLength={RECORD_SEARCH_MAX_LENGTH}
          placeholder={tr("recordSearch.placeholder")}
          aria-label={tr("recordSearch.ariaLabel")}
          title={tr("recordSearch.shortcutHint")}
          className="w-56 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:ring-2 focus:ring-brand/30"
        />
        <button
          type="submit"
          disabled={state.kind === "searching" || !searchTermUsable(term)}
          className="rounded-lg border border-line px-2.5 py-1.5 text-xs font-semibold text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          {state.kind === "searching" ? tr("recordSearch.searching") : tr("recordSearch.search")}
        </button>
      </form>
      {tooShort ? (
        <p className="absolute start-0 top-9 text-[11px] text-ink-faint">
          {tr("recordSearch.tooShort", { min: RECORD_SEARCH_MIN_LENGTH })}
        </p>
      ) : null}
      {state.kind === "answered" || state.kind === "failed" ? (
        <div className="absolute end-0 top-10 z-30 max-h-[70vh] w-[30rem] overflow-y-auto rounded-xl border border-line bg-surface p-4 text-xs text-ink shadow-tile">
          {state.kind === "failed" ? (
            <p className="text-ink">{state.sentence}</p>
          ) : (
            <Results
              schema={schema}
              answer={state.answer}
              onNavigate={() => setState({ kind: "idle" })}
              onSearchLeftOut={() => void run(entitiesLeftOut(state.answer))}
            />
          )}
          <button
            onClick={() => setState({ kind: "idle" })}
            className="mt-3 font-semibold text-ink-faint hover:text-ink"
          >
            {tr("common.dismiss")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Results({
  schema,
  answer,
  onNavigate,
  onSearchLeftOut,
}: {
  readonly schema: UiSchema | null;
  readonly answer: RecordSearchAnswer;
  readonly onNavigate: () => void;
  readonly onSearchLeftOut: () => void;
}): ReactElement {
  const count = answer.groups.reduce((n, g) => n + g.records.length, 0);
  const notSearchable = answer.skipped
    .filter((s) => s.reason === "no_searchable_fields")
    .map((s) => entityLabel(schema, s.entity));
  const notes = answer.skipped.filter((s) => s.reason !== "no_searchable_fields");
  const cap = answer.notSearched.filter((n) => n.reason === "entity_cap");
  const time = answer.notSearched.filter((n) => n.reason === "time_budget");
  return (
    <>
      <p className="font-semibold text-ink">
        {count === 0
          ? tr("recordSearch.noHits", { term: answer.query })
          : tr("recordSearch.found", { count })}
      </p>
      {answer.groups.map((g) => (
        <Group
          key={g.entity}
          schema={schema}
          group={g}
          query={answer.query}
          onNavigate={onNavigate}
        />
      ))}
      {answer.truncated ? (
        <p className="mt-2 text-ink-faint">
          {tr("recordSearch.cutByTotal", { max: SEARCH_TOTAL_CAP })}
        </p>
      ) : null}
      <p className="mt-3 text-ink-faint">{tr("recordSearch.withYourAccess")}</p>
      {notes.length > 0 ? (
        <ul className="mt-2 list-disc space-y-0.5 ps-4 text-amber-900">
          {notes.map((s) => (
            <li key={`${s.entity}:${s.reason}`}>{skipSentence(schema, s)}</li>
          ))}
        </ul>
      ) : null}
      {cap.length > 0 || time.length > 0 ? (
        <div className="mt-2 rounded-lg bg-amber-50 p-2 text-amber-900">
          <p className="font-semibold">{tr("recordSearch.leftOutHeading")}</p>
          {cap.length > 0 ? (
            <p>
              {tr("recordSearch.leftOutCap", {
                entities: cap.map((n) => entityLabel(schema, n.entity)).join(", "),
              })}
            </p>
          ) : null}
          {time.length > 0 ? (
            <p>
              {tr("recordSearch.leftOutTime", {
                entities: time.map((n) => entityLabel(schema, n.entity)).join(", "),
              })}
            </p>
          ) : null}
          <button onClick={onSearchLeftOut} className="mt-1 font-semibold underline">
            {tr("recordSearch.searchThese")}
          </button>
        </div>
      ) : null}
      {notSearchable.length > 0 ? (
        <p className="mt-2 text-ink-faint">
          {tr("recordSearch.notSearchable", { entities: notSearchable.join(", ") })}
        </p>
      ) : null}
    </>
  );
}

function Group({
  schema,
  group,
  query,
  onNavigate,
}: {
  readonly schema: UiSchema | null;
  readonly group: RecordSearchGroup;
  readonly query: string;
  readonly onNavigate: () => void;
}): ReactElement {
  const slug = entityByName(schema, group.entity)?.slug ?? group.slug;
  const listHref = `/e/${encodeURIComponent(slug)}?${new URLSearchParams({ q: query }).toString()}`;
  return (
    <section className="mt-3">
      <h3 className="text-[11px] font-bold uppercase tracking-wide text-ink-muted">
        {entityLabel(schema, group.entity)}
      </h3>
      <ul className="mt-1 space-y-1">
        {group.records.map((r) => (
          <li key={r.id}>
            <Link
              href={recordHref(slug, r.id)}
              onClick={onNavigate}
              className="block rounded-md px-2 py-1 hover:bg-surface-soft"
            >
              <bdi className="font-medium text-ink">{r.label}</bdi>
              {r.match !== null && r.match.field !== r.labelField ? (
                <span className="block text-ink-faint">
                  {trn("recordSearch.matchedIn", {
                    field: fieldLabel(schema, group.entity, r.match.field),
                    text: <bdi>{r.match.text}</bdi>,
                  })}
                </span>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
      {group.hasMore ? (
        <Link href={listHref} onClick={onNavigate} className="ms-2 font-semibold text-brand-700">
          {tr("recordSearch.moreInList")}
        </Link>
      ) : null}
      {group.searchNarrowedBy !== undefined && group.searchNarrowedBy.length > 0 ? (
        <p className="ms-2 text-ink-faint">
          {tr("recordSearch.narrowed", {
            fields: group.searchNarrowedBy
              .map((f) => fieldLabel(schema, group.entity, f))
              .join(", "),
          })}
        </p>
      ) : null}
    </section>
  );
}
