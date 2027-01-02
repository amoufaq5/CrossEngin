"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

import {
  RECORD_SEARCH_MAX_LENGTH,
  RECORD_SEARCH_MIN_LENGTH,
  RecordSearchNotServed,
  followUpOf,
  recordHref,
  retryAfterOf,
  searchRecords,
  searchTermUsable,
  type RecordSearchAnswer,
  type RecordSearchGroup,
  type RecordSearchMatchMode,
  type RecordSearchOptions,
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
    case "no_readable_match":
      return tr("recordSearch.skipNoReadableMatch", { entity });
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

/** The elements Tab may reach inside the phone sheet, in document order. */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return [
    ...root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ];
}

function SearchIcon(): ReactElement {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" className="h-5 w-5">
      <circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The record search (ADR-0642, ADR-0651). The server searches each kind of record with the person's
 * own list, so what comes back is what their lists would show, and a hit carries only fields they
 * may read; the server ranks the hits best first. Every kind of record the search was refused for,
 * or did not reach, is named under the results rather than left out.
 *
 * From the `md` breakpoint up it is a box in the shell bar with a dropdown; below it, a search button
 * that opens a full-screen sheet, portalled to the body (a modal dialog: focus moves into it, Tab stays inside, Escape or the
 * close button returns focus to the button). Both share one search state.
 */
export function RecordSearchBox(): ReactElement | null {
  const { schema } = useSchema();
  const [term, setTerm] = useState("");
  const [match, setMatch] = useState<RecordSearchMatchMode>("all");
  const [state, setState] = useState<State>({ kind: "idle" });
  const [served, setServed] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const sheetInput = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const inFlight = useRef<AbortController | null>(null);
  const titleId = useId();

  const closeSheet = useCallback((): void => {
    setSheetOpen(false);
    opener.current?.focus();
  }, []);

  // Ctrl+K / Cmd+K anywhere, and "/" when the person is not typing in a field, focus the box — or,
  // where the box is hidden (a phone), open the sheet.
  useEffect(() => {
    const focusSearch = (select: boolean): void => {
      const inline = input.current;
      if (inline !== null && inline.offsetParent !== null) {
        inline.focus();
        if (select) inline.select();
      } else {
        setSheetOpen(true);
      }
    };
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
        focusSearch(true);
      } else if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        focusSearch(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The sheet takes focus when it opens and keeps the page behind it from scrolling.
  useEffect(() => {
    if (!sheetOpen) return;
    sheetInput.current?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [sheetOpen]);

  async function run(options: RecordSearchOptions = {}): Promise<void> {
    const q = term.trim();
    if (!searchTermUsable(q)) return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setState({ kind: "searching" });
    try {
      const answer = await searchRecords(
        q,
        { ...options, match: options.match ?? match },
        controller.signal,
      );
      if (inFlight.current === controller) setState({ kind: "answered", answer });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof RecordSearchNotServed) {
        setServed(false);
        setSheetOpen(false);
        setState({ kind: "idle" });
        return;
      }
      const seconds =
        err instanceof ApiError && err.code === "search_rate_limited"
          ? retryAfterOf(err.fields)
          : null;
      if (seconds !== null) {
        setState({ kind: "failed", sentence: tr("recordSearch.rateLimited", { seconds }) });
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
    if (e.key === "Escape" && !sheetOpen) {
      setState({ kind: "idle" });
      input.current?.blur();
    }
  }

  function onSheetKey(e: ReactKeyboardEvent<HTMLDivElement>): void {
    if (e.key === "Escape") {
      e.stopPropagation();
      closeSheet();
      return;
    }
    if (e.key !== "Tab" || sheet.current === null) return;
    const items = focusableIn(sheet.current);
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function changeMatch(next: RecordSearchMatchMode): void {
    setMatch(next);
    // A search on screen is asked again under the new mode, so the results always match the box.
    if (state.kind === "answered" && searchTermUsable(term)) void run({ match: next });
  }

  if (!served) return null;
  const tooShort = term.trim() !== "" && [...term.trim()].length < RECORD_SEARCH_MIN_LENGTH;

  const form = (inPhoneSheet: boolean): ReactElement => (
    <form role="search" onSubmit={submit} className="flex items-center gap-1.5">
      <input
        ref={inPhoneSheet ? sheetInput : input}
        type="search"
        dir="auto"
        value={term}
        onChange={(e) => setTerm(e.target.value)}
        onKeyDown={onInputKey}
        maxLength={RECORD_SEARCH_MAX_LENGTH}
        placeholder={tr("recordSearch.placeholder")}
        aria-label={tr("recordSearch.ariaLabel")}
        title={tr("recordSearch.shortcutHint")}
        enterKeyHint="search"
        className={
          inPhoneSheet
            ? "min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2.5 text-base text-ink placeholder:text-ink-faint focus:outline-none focus:ring-2 focus:ring-brand/30"
            : "w-56 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:ring-2 focus:ring-brand/30"
        }
      />
      <button
        type="submit"
        disabled={state.kind === "searching" || !searchTermUsable(term)}
        className={
          inPhoneSheet
            ? "rounded-lg border border-line px-3 py-2.5 text-sm font-semibold text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
            : "rounded-lg border border-line px-2.5 py-1.5 text-xs font-semibold text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
        }
      >
        {state.kind === "searching" ? tr("recordSearch.searching") : tr("recordSearch.search")}
      </button>
    </form>
  );

  const matchToggle = (
    <label className="mt-2 flex items-start gap-2 text-ink-muted">
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4"
        checked={match === "readable"}
        onChange={(e) => changeMatch(e.target.checked ? "readable" : "all")}
      />
      <span>
        <span className="font-semibold text-ink">{tr("recordSearch.matchReadable")}</span>
        <span className="block text-ink-faint">{tr("recordSearch.matchReadableHint")}</span>
      </span>
    </label>
  );

  const body = (onNavigate: () => void): ReactElement | null =>
    state.kind === "failed" ? (
      <p className="text-ink" role="alert">
        {state.sentence}
      </p>
    ) : state.kind === "answered" ? (
      <Results
        schema={schema}
        answer={state.answer}
        onNavigate={onNavigate}
        onFollowUp={(options) => void run(options)}
      />
    ) : null;

  return (
    <>
      {/* From md up: the box in the shell bar, results in a dropdown. */}
      <div className="relative hidden md:block">
        {form(false)}
        {tooShort ? (
          <p className="absolute start-0 top-9 text-[11px] text-ink-faint">
            {tr("recordSearch.tooShort", { min: RECORD_SEARCH_MIN_LENGTH })}
          </p>
        ) : null}
        {!sheetOpen && (state.kind === "answered" || state.kind === "failed") ? (
          <div className="absolute end-0 top-10 z-30 max-h-[70vh] w-[30rem] overflow-y-auto rounded-xl border border-line bg-surface p-4 text-xs text-ink shadow-tile">
            {body(() => setState({ kind: "idle" }))}
            {matchToggle}
            <button
              onClick={() => setState({ kind: "idle" })}
              className="mt-3 font-semibold text-ink-faint hover:text-ink"
            >
              {tr("common.dismiss")}
            </button>
          </div>
        ) : null}
      </div>

      {/* Below md: a button that opens the sheet. */}
      <button
        ref={opener}
        type="button"
        onClick={() => setSheetOpen(true)}
        aria-label={tr("recordSearch.openSearch")}
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        title={tr("recordSearch.openSearch")}
        className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-line text-ink-muted hover:text-ink md:hidden"
      >
        <SearchIcon />
      </button>
      {/* Portalled to the body: the shell bar's backdrop-filter makes it the containing block of a
          fixed descendant, so a sheet rendered inside it would be clipped to the bar's height. */}
      {sheetOpen
        ? createPortal(
            <div
              ref={sheet}
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              onKeyDown={onSheetKey}
              className="fixed inset-0 z-50 flex flex-col bg-surface text-sm text-ink md:hidden"
            >
              <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                <h2 id={titleId} className="flex-1 font-semibold text-ink">
                  {tr("recordSearch.dialogTitle")}
                </h2>
                <button
                  type="button"
                  onClick={closeSheet}
                  aria-label={tr("recordSearch.close")}
                  className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-xl text-ink-muted hover:text-ink"
                >
                  <span aria-hidden="true">×</span>
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-3 pb-6 pt-3">
                {form(true)}
                {tooShort ? (
                  <p className="mt-1 text-xs text-ink-faint">
                    {tr("recordSearch.tooShort", { min: RECORD_SEARCH_MIN_LENGTH })}
                  </p>
                ) : null}
                {matchToggle}
                <div className="mt-3" aria-live="polite">
                  {body(() => {
                    setSheetOpen(false);
                    setState({ kind: "idle" });
                  })}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function Results({
  schema,
  answer,
  onNavigate,
  onFollowUp,
}: {
  readonly schema: UiSchema | null;
  readonly answer: RecordSearchAnswer;
  readonly onNavigate: () => void;
  readonly onFollowUp: (options: RecordSearchOptions) => void;
}): ReactElement {
  const count = answer.groups.reduce((n, g) => n + g.records.length, 0);
  const notSearchable = answer.skipped
    .filter((s) => s.reason === "no_searchable_fields")
    .map((s) => entityLabel(schema, s.entity));
  const notes = answer.skipped.filter((s) => s.reason !== "no_searchable_fields");
  const cap = answer.notSearched.filter((n) => n.reason === "entity_cap");
  const time = answer.notSearched.filter((n) => n.reason === "time_budget");
  const followUp = followUpOf(answer);
  return (
    <>
      <p className="font-semibold text-ink">
        {count === 0
          ? tr("recordSearch.noHits", { term: answer.query })
          : tr("recordSearch.found", { count })}
      </p>
      {count > 1 ? <p className="text-ink-faint">{tr("recordSearch.bestFirst")}</p> : null}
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
          {followUp !== null ? (
            <button
              onClick={() => onFollowUp(followUp)}
              className="mt-1 min-h-10 font-semibold underline"
            >
              {followUp.cursor !== undefined
                ? tr("recordSearch.searchNext", { count: cap.length })
                : tr("recordSearch.searchThese")}
            </button>
          ) : null}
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
              className="block rounded-md px-2 py-1.5 hover:bg-surface-soft"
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
      {group.rankingComplete === false ? (
        <p className="ms-2 text-ink-faint">{tr("recordSearch.rankingPartial")}</p>
      ) : null}
      {group.matchedAsWritten !== undefined && group.matchedAsWritten.length > 0 ? (
        <p className="ms-2 text-ink-faint">
          {tr(
            group.matchedBy === "accent_folded"
              ? "recordSearch.matchedFolded"
              : "recordSearch.matchedAsWritten",
            {
              fields: group.matchedAsWritten
                .map((f) => fieldLabel(schema, group.entity, f))
                .join(", "),
            },
          )}
        </p>
      ) : null}
      {group.unmatchedFields !== undefined && group.unmatchedFields.length > 0 ? (
        <p className="ms-2 text-ink-faint">
          {tr("recordSearch.unmatched", {
            fields: group.unmatchedFields
              .map((u) => fieldLabel(schema, group.entity, u.field))
              .join(", "),
          })}
        </p>
      ) : null}
    </section>
  );
}
