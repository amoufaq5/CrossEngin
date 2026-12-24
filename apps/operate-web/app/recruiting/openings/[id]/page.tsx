"use client";

// One job opening (ADR-0564): its details and screening rules, and the pipeline board of its
// applications, one column per stage. Moving a card is the application's own lifecycle transition,
// fired as the signed-in person; a move the server refuses is said through the refusal catalog and
// the card stays where it is.

import Link from "next/link";
import { use, useCallback, useEffect, useState, type FormEvent } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { getRecord, listRecords, runTransition, updateRecord } from "@/lib/api";
import { backArrow, codeLabel, localizeDigits, tr } from "@/lib/i18n";
import {
  APPLICATION_SLUG,
  APPLICATION_STAGES,
  CANDIDATE_SLUG,
  candidateName,
  careersPageUrl,
  fetchCareersLink,
  FIT_LABEL_KEY,
  isApplicationStage,
  listAllRecords,
  movesFrom,
  OPENING_SLUG,
  parseQuestionsJson,
  STAGE_LABEL_KEY,
  text,
  transitionBetween,
  type ApplicationStage,
  type BoundedRecords,
  type FitResult,
} from "@/lib/recruiting";
import { requestFailureSentence } from "@/lib/request-failure";
import { entityBySlug, enumLabel, useSchema } from "@/lib/schema";

/** The opening's lifecycle transitions, by the status they start from. */
const STATUS_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  draft: ["publish", "close"],
  open: ["pause", "close"],
  paused: ["resume", "close"],
  closed: ["reopen"],
};

const TRANSITION_KEY = {
  publish: "recruiting.actPublish",
  pause: "recruiting.actPause",
  resume: "recruiting.actResume",
  close: "recruiting.actClose",
  reopen: "recruiting.actReopen",
} as const;

interface Form {
  title: string;
  location: string;
  description: string;
  closesOn: string;
  autoScreening: boolean;
  minYears: string;
  skills: string;
  locations: string;
  workAuth: boolean;
  questions: string;
}

function formOf(o: Record<string, unknown>): Form {
  const q = o["screening_questions"];
  return {
    title: text(o, "title"),
    location: text(o, "location"),
    description: text(o, "description"),
    closesOn: text(o, "closes_on"),
    autoScreening: o["auto_screening"] !== false,
    minYears:
      o["min_years_experience"] === undefined || o["min_years_experience"] === null
        ? ""
        : String(o["min_years_experience"]),
    skills: text(o, "required_skills"),
    locations: text(o, "accepted_locations"),
    workAuth: o["requires_work_authorization"] === true,
    questions: Array.isArray(q) && q.length > 0 ? JSON.stringify(q, null, 2) : "",
  };
}

export default function OpeningPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { schema } = useSchema();
  const appEntity = entityBySlug(schema, APPLICATION_SLUG);
  const openingEntity = entityBySlug(schema, OPENING_SLUG);
  const [opening, setOpening] = useState<Record<string, unknown> | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [apps, setApps] = useState<BoundedRecords | null>(null);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [careersPath, setCareersPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const o = await getRecord(OPENING_SLUG, id);
      setOpening(o);
      setForm(formOf(o));
      const a = await listAllRecords(APPLICATION_SLUG, `opening_id=${encodeURIComponent(id)}`);
      setApps(a);
      const pooled = await listRecords(CANDIDATE_SLUG, "?limit=200").catch(() => ({
        data: [],
        nextCursor: null,
      }));
      const map = new Map<string, string>();
      for (const c of pooled.data) map.set(text(c, "id"), candidateName(c));
      const missing = [...new Set(a.records.map((r) => text(r, "candidate_id")))].filter(
        (c) => c !== "" && !map.has(c),
      );
      for (const cid of missing.slice(0, 100)) {
        try {
          map.set(cid, candidateName(await getRecord(CANDIDATE_SLUG, cid)));
        } catch {
          map.set(cid, "");
        }
      }
      setNames(map);
    } catch (e: unknown) {
      setError(requestFailureSentence(e));
    }
  }, [id]);

  useEffect(() => {
    void load();
    void fetchCareersLink()
      .then((l) => setCareersPath(l !== null && l.served ? l.path : null))
      .catch(() => setCareersPath(null));
  }, [load]);

  async function save(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (form === null) return;
    setSaved(false);
    setFormError(null);
    setRefusal(null);
    const questions = parseQuestionsJson(form.questions);
    if (!questions.ok) {
      setFormError(questions.message);
      return;
    }
    const minYears = form.minYears.trim() === "" ? null : Number(form.minYears);
    try {
      await updateRecord(OPENING_SLUG, id, {
        title: form.title.trim(),
        location: form.location.trim() === "" ? null : form.location.trim(),
        description: form.description.trim() === "" ? null : form.description,
        closes_on: form.closesOn === "" ? null : form.closesOn,
        auto_screening: form.autoScreening,
        min_years_experience: minYears !== null && Number.isFinite(minYears) ? minYears : null,
        required_skills: form.skills.trim() === "" ? null : form.skills,
        accepted_locations: form.locations.trim() === "" ? null : form.locations,
        requires_work_authorization: form.workAuth,
        screening_questions: questions.questions,
      });
      setSaved(true);
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation: `PATCH /v1/${OPENING_SLUG}/${id}` });
    }
  }

  async function act(transition: string): Promise<void> {
    setBusy(transition);
    setRefusal(null);
    try {
      await runTransition(OPENING_SLUG, id, transition);
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/${OPENING_SLUG}/${id}/${transition}` });
    } finally {
      setBusy(null);
    }
  }

  async function move(appId: string, from: ApplicationStage, to: ApplicationStage): Promise<void> {
    const transition = transitionBetween(from, to);
    if (transition === null) return;
    setBusy(appId);
    setRefusal(null);
    try {
      await runTransition(APPLICATION_SLUG, appId, transition);
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/${APPLICATION_SLUG}/${appId}/${transition}` });
    } finally {
      setBusy(null);
    }
  }

  const status = text(opening, "status");
  const applyUrl =
    careersPath !== null && status === "open"
      ? careersPageUrl(window.location.origin, `${careersPath}/${id}`)
      : null;
  const statusLabel = (() => {
    const declared = openingEntity?.fields.find((f) => f.name === "status");
    return status === ""
      ? ""
      : declared === undefined
        ? codeLabel(status)
        : enumLabel(declared, status);
  })();
  const stageLabel = (stage: ApplicationStage): string => {
    const declared = appEntity?.fields.find((f) => f.name === "stage");
    return declared === undefined ? tr(STAGE_LABEL_KEY[stage]) : enumLabel(declared, stage);
  };

  async function copy(): Promise<void> {
    if (applyUrl === null) return;
    try {
      await navigator.clipboard.writeText(applyUrl);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <>
      <Topbar title={text(opening, "title") || tr("recruiting.opening")} subtitle={statusLabel} />
      <div className="space-y-6 px-4 py-6 md:px-8">
        <Link href="/recruiting" className="text-sm text-brand-700 underline">
          {backArrow()} {tr("recruiting.allOpenings")}
        </Link>
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {refusal && <RefusalNotice error={refusal.err} operation={refusal.operation} />}

        <div className="flex flex-wrap items-center gap-2">
          {(STATUS_ACTIONS[status] ?? []).map((t) => (
            <button
              key={t}
              type="button"
              disabled={busy !== null}
              onClick={() => void act(t)}
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium disabled:opacity-50"
            >
              {tr(TRANSITION_KEY[t as keyof typeof TRANSITION_KEY])}
            </button>
          ))}
          {applyUrl !== null && (
            <button
              type="button"
              onClick={() => void copy()}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white"
            >
              {copied ? tr("recruiting.copied") : tr("recruiting.copyApplyLink")}
            </button>
          )}
        </div>

        <section>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-ink-faint">
            {tr("recruiting.pipeline")}
          </h2>
          {apps && !apps.complete && (
            <p className="mb-2 text-xs text-ink-faint">
              {tr("recruiting.stoppedReading", { count: 2000 })}
            </p>
          )}
          {apps === null && <p className="text-sm text-ink-faint">{tr("common.loading")}</p>}
          {apps !== null && (
            <div className="flex gap-3 overflow-x-auto pb-2">
              {APPLICATION_STAGES.map((stage) => {
                const cards = (apps?.records ?? []).filter((a) => text(a, "stage") === stage);
                return (
                  <div
                    key={stage}
                    className="w-64 shrink-0 rounded-xl border border-line bg-surface-soft p-2"
                  >
                    <div className="mb-2 flex items-center justify-between px-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">
                      <span>{stageLabel(stage)}</span>
                      <span>{localizeDigits(String(cards.length))}</span>
                    </div>
                    <ul className="space-y-2">
                      {cards.map((a) => {
                        const appId = text(a, "id");
                        const fit = text(a, "fit_result");
                        const from = text(a, "stage");
                        return (
                          <li
                            key={appId}
                            className="rounded-lg border border-line bg-white p-2 text-sm"
                          >
                            <Link
                              className="font-medium text-brand-700 underline"
                              href={`/recruiting/applications/${encodeURIComponent(appId)}`}
                            >
                              {names.get(text(a, "candidate_id")) || tr("recruiting.applicant")}
                            </Link>
                            {fit !== "" && (
                              <div className="text-xs text-ink-muted">
                                {fit in FIT_LABEL_KEY
                                  ? tr(FIT_LABEL_KEY[fit as FitResult])
                                  : codeLabel(fit)}
                                {text(a, "fit_score") !== "" &&
                                  ` · ${localizeDigits(text(a, "fit_score"))}`}
                              </div>
                            )}
                            {isApplicationStage(from) && movesFrom(from).length > 0 && (
                              <select
                                value=""
                                disabled={busy !== null}
                                onChange={(e) => {
                                  const to = e.target.value;
                                  if (isApplicationStage(to)) void move(appId, from, to);
                                }}
                                aria-label={tr("recruiting.moveTo")}
                                className="mt-2 w-full rounded border border-line px-1 py-1 text-xs"
                              >
                                <option value="">{tr("recruiting.moveTo")}</option>
                                {movesFrom(from).map((to) => (
                                  <option key={to} value={to}>
                                    {stageLabel(to)}
                                  </option>
                                ))}
                              </select>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {form !== null && (
          <form
            onSubmit={(e) => void save(e)}
            className="max-w-3xl space-y-3 rounded-xl border border-line bg-white p-4"
          >
            <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-faint">
              {tr("recruiting.detailsAndRules")}
            </h2>
            <label className="flex flex-col text-sm">
              <span className="mb-1 font-medium">{tr("recruiting.openingTitle")}</span>
              <input
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
            </label>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="flex flex-col text-sm">
                <span className="mb-1 font-medium">{tr("recruiting.location")}</span>
                <input
                  value={form.location}
                  onChange={(e) => setForm({ ...form, location: e.target.value })}
                  className="rounded-lg border border-line px-3 py-2"
                />
              </label>
              <label className="flex flex-col text-sm">
                <span className="mb-1 font-medium">{tr("recruiting.closesOn")}</span>
                <input
                  type="date"
                  value={form.closesOn}
                  onChange={(e) => setForm({ ...form, closesOn: e.target.value })}
                  className="rounded-lg border border-line px-3 py-2"
                />
              </label>
            </div>
            <label className="flex flex-col text-sm">
              <span className="mb-1 font-medium">{tr("recruiting.description")}</span>
              <textarea
                rows={5}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.autoScreening}
                onChange={(e) => setForm({ ...form, autoScreening: e.target.checked })}
              />
              <span>{tr("recruiting.autoScreening")}</span>
            </label>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="flex flex-col text-sm">
                <span className="mb-1 font-medium">{tr("recruiting.minYears")}</span>
                <input
                  type="number"
                  min={0}
                  max={60}
                  value={form.minYears}
                  onChange={(e) => setForm({ ...form, minYears: e.target.value })}
                  className="rounded-lg border border-line px-3 py-2"
                />
              </label>
              <label className="flex items-center gap-2 pt-6 text-sm">
                <input
                  type="checkbox"
                  checked={form.workAuth}
                  onChange={(e) => setForm({ ...form, workAuth: e.target.checked })}
                />
                <span>{tr("recruiting.requiresWorkAuth")}</span>
              </label>
            </div>
            <label className="flex flex-col text-sm">
              <span className="mb-1 font-medium">{tr("recruiting.requiredSkills")}</span>
              <input
                value={form.skills}
                onChange={(e) => setForm({ ...form, skills: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
              <span className="mt-1 text-xs text-ink-faint">{tr("recruiting.listHint")}</span>
            </label>
            <label className="flex flex-col text-sm">
              <span className="mb-1 font-medium">{tr("recruiting.acceptedLocations")}</span>
              <input
                value={form.locations}
                onChange={(e) => setForm({ ...form, locations: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
              <span className="mt-1 text-xs text-ink-faint">{tr("recruiting.listHint")}</span>
            </label>
            <label className="flex flex-col text-sm">
              <span className="mb-1 font-medium">{tr("recruiting.screeningQuestions")}</span>
              <textarea
                rows={8}
                dir="ltr"
                value={form.questions}
                onChange={(e) => setForm({ ...form, questions: e.target.value })}
                className="rounded-lg border border-line px-3 py-2 font-mono text-xs"
              />
              <span className="mt-1 text-xs text-ink-faint">{tr("recruiting.questionsHint")}</span>
            </label>
            {formError && <p className="text-sm text-brand-700">{formError}</p>}
            <button
              type="submit"
              className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white"
            >
              {tr("common.save")}
            </button>
            {saved && <p className="text-sm text-emerald-700">{tr("recruiting.saved")}</p>}
          </form>
        )}
      </div>
    </>
  );
}
