"use client";

// One application (ADR-0564): who applied, what they declared, how the screening read it and why,
// and the acts a recruiter takes on it — moving it, overriding the screening with a reason,
// scheduling interviews and, at the offer, hiring. The screening's own verdict stays on the record
// beside any override; a hire creates the employee in the same transaction as the move.

import Link from "next/link";
import { use, useCallback, useEffect, useState, type FormEvent } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { createRecord, getRecord, listRecords, runTransition } from "@/lib/api";
import {
  backArrow,
  codeLabel,
  forwardArrow,
  localizeDigits,
  tr,
  type MessageKey,
} from "@/lib/i18n";
import {
  APPLICATION_SLUG,
  CANDIDATE_SLUG,
  candidateName,
  CHECK_LABEL_KEY,
  FIT_LABEL_KEY,
  fetchWithdrawalLink,
  hireApplication,
  INTERVIEW_SLUG,
  interviewPlaceBody,
  isApplicationStage,
  movesFrom,
  OPENING_SLUG,
  overrideScreening,
  readFitReasons,
  STAGE_LABEL_KEY,
  text,
  transitionBetween,
  type ApplicationStage,
  type FitResult,
  withdrawalLinkUnavailableSentence,
} from "@/lib/recruiting";
import { requestFailureSentence } from "@/lib/request-failure";
import { entityBySlug, enumLabel, useSchema } from "@/lib/schema";

const OUTCOME_KEY: Readonly<Record<"pass" | "fail" | "unknown", MessageKey>> = {
  pass: "recruiting.outcomePass",
  fail: "recruiting.outcomeFail",
  unknown: "recruiting.outcomeUnknown",
};

const OUTCOME_CLASS: Readonly<Record<"pass" | "fail" | "unknown", string>> = {
  pass: "bg-emerald-50 text-emerald-800",
  fail: "bg-brand-50 text-brand-700",
  unknown: "bg-amber-50 text-amber-900",
};

function answerText(v: unknown): string {
  if (v === true) return tr("recruiting.yes");
  if (v === false) return tr("recruiting.no");
  return typeof v === "number" ? localizeDigits(String(v)) : typeof v === "string" ? v : "";
}

export default function ApplicationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { schema } = useSchema();
  const appEntity = entityBySlug(schema, APPLICATION_SLUG);
  const [app, setApp] = useState<Record<string, unknown> | null>(null);
  const [candidate, setCandidate] = useState<Record<string, unknown> | null>(null);
  const [opening, setOpening] = useState<Record<string, unknown> | null>(null);
  const [interviews, setInterviews] = useState<ReadonlyArray<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<"fit" | "not_fit">("fit");
  const [reason, setReason] = useState("");
  const [hire, setHire] = useState({ employeeNumber: "", workEmail: "", hireDate: "" });
  const [hired, setHired] = useState<string | null>(null);
  const [interviewAt, setInterviewAt] = useState("");
  const [interviewMode, setInterviewMode] = useState("video");
  // Where it happens (ADR-0573): an address in person, a link by video, nothing by phone.
  const [interviewPlace, setInterviewPlace] = useState("");
  const [withdrawalConfirmed, setWithdrawalConfirmed] = useState(false);
  const [linkNote, setLinkNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const a = await getRecord(APPLICATION_SLUG, id);
      setApp(a);
      const [c, o, iv] = await Promise.all([
        getRecord(CANDIDATE_SLUG, text(a, "candidate_id")).catch(() => null),
        getRecord(OPENING_SLUG, text(a, "opening_id")).catch(() => null),
        listRecords(INTERVIEW_SLUG, `?application_id=${encodeURIComponent(id)}&limit=50`).catch(
          () => ({ data: [], nextCursor: null }),
        ),
      ]);
      setCandidate(c);
      setOpening(o);
      setInterviews(iv.data);
    } catch (e: unknown) {
      setError(requestFailureSentence(e));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(operation: string, fn: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setRefusal(null);
    try {
      await fn();
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation });
    } finally {
      setBusy(false);
    }
  }

  const stage = text(app, "stage");
  const stageLabel = (s: ApplicationStage): string => {
    const declared = appEntity?.fields.find((f) => f.name === "stage");
    return declared === undefined ? tr(STAGE_LABEL_KEY[s]) : enumLabel(declared, s);
  };
  const fit = text(app, "fit_result");
  const reasons = readFitReasons(app?.["fit_reasons"]);
  const answers =
    app?.["answers"] !== null && typeof app?.["answers"] === "object"
      ? (app["answers"] as Record<string, unknown>)
      : {};

  async function onOverride(e: FormEvent): Promise<void> {
    e.preventDefault();
    await run(`POST /v1/recruiting/applications/${id}/override`, () =>
      overrideScreening(id, decision, reason.trim()),
    );
    setReason("");
  }

  async function onHire(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setRefusal(null);
    try {
      const res = await hireApplication(id, hire);
      setHired(text(res, "employeeId"));
      await load();
    } catch (err: unknown) {
      setRefusal({ err, operation: `POST /v1/recruiting/applications/${id}/hire` });
    } finally {
      setBusy(false);
    }
  }

  const candidateId = text(app, "candidate_id");
  const poolStatus = text(candidate, "pool_status");

  // A withdrawal asked for by phone, letter or in person is the candidate's own `anonymise`, made by
  // the recruiter recording it: the same effect the expiry job and the applicant's link run.
  async function onRecordWithdrawal(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (candidateId === "" || !withdrawalConfirmed) return;
    await run(`POST /v1/${CANDIDATE_SLUG}/${candidateId}/anonymise`, () =>
      runTransition(CANDIDATE_SLUG, candidateId, "anonymise"),
    );
    setWithdrawalConfirmed(false);
  }

  async function onCopyWithdrawalLink(): Promise<void> {
    setLinkNote(null);
    setRefusal(null);
    try {
      const link = await fetchWithdrawalLink(candidateId);
      if (link === null) return;
      if (link.kind === "unavailable") {
        setLinkNote(withdrawalLinkUnavailableSentence(link.reason));
        return;
      }
      await navigator.clipboard.writeText(`${window.location.origin}${link.path}`);
      setLinkNote(tr("recruiting.withdrawalLinkCopied"));
    } catch (err: unknown) {
      setRefusal({
        err,
        operation: `GET /v1/recruiting/candidates/${candidateId}/withdrawal-link`,
      });
    }
  }

  async function onSchedule(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (interviewAt === "") return;
    await run(`POST /v1/${INTERVIEW_SLUG}`, () =>
      createRecord(INTERVIEW_SLUG, {
        application_id: id,
        interview_at: new Date(interviewAt).toISOString(),
        interview_mode: interviewMode,
        interview_status: "scheduled",
        ...interviewPlaceBody(interviewMode, interviewPlace),
      }),
    );
    setInterviewAt("");
    setInterviewPlace("");
  }

  return (
    <>
      <Topbar
        title={candidateName(candidate) || tr("recruiting.applicant")}
        subtitle={[text(opening, "title"), isApplicationStage(stage) ? stageLabel(stage) : ""]
          .filter((s) => s !== "")
          .join(" · ")}
      />
      <div className="space-y-6 px-4 py-6 md:px-8">
        {opening && (
          <Link
            href={`/recruiting/openings/${encodeURIComponent(text(opening, "id"))}`}
            className="text-sm text-brand-700 underline"
          >
            {backArrow()} {text(opening, "title")}
          </Link>
        )}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {refusal && <RefusalNotice error={refusal.err} operation={refusal.operation} />}

        {isApplicationStage(stage) && movesFrom(stage).length > 0 && (
          <div className="flex flex-wrap gap-2">
            {movesFrom(stage).map((to) => {
              const t = transitionBetween(stage, to);
              return (
                <button
                  key={to}
                  type="button"
                  disabled={busy || t === null}
                  onClick={() =>
                    void run(`POST /v1/${APPLICATION_SLUG}/${id}/${t ?? ""}`, () =>
                      runTransition(APPLICATION_SLUG, id, t ?? ""),
                    )
                  }
                  className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium disabled:opacity-50"
                >
                  {tr("recruiting.moveToStage", { stage: stageLabel(to) })}
                </button>
              );
            })}
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          <section className="space-y-2 rounded-xl border border-line bg-white p-4 text-sm">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-faint">
              {tr("recruiting.candidate")}
            </h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-ink-muted">{tr("recruiting.email")}</dt>
              <dd dir="ltr" className="text-start">
                {text(candidate, "email")}
              </dd>
              <dt className="text-ink-muted">{tr("recruiting.phone")}</dt>
              <dd dir="ltr" className="text-start">
                {text(candidate, "phone")}
              </dd>
              <dt className="text-ink-muted">{tr("recruiting.location")}</dt>
              <dd>{text(app, "location") || text(candidate, "location")}</dd>
              <dt className="text-ink-muted">{tr("recruiting.experience")}</dt>
              <dd>
                {text(app, "years_experience") !== ""
                  ? localizeDigits(text(app, "years_experience"))
                  : ""}
              </dd>
              <dt className="text-ink-muted">{tr("recruiting.skills")}</dt>
              <dd>{text(app, "skills") || text(candidate, "skills")}</dd>
              <dt className="text-ink-muted">{tr("recruiting.source")}</dt>
              <dd>{codeLabel(text(app, "source"))}</dd>
              <dt className="text-ink-muted">{tr("recruiting.talentPool")}</dt>
              <dd>
                {candidate?.["pool_consent"] === true
                  ? tr("recruiting.consentGiven", {
                      date: localizeDigits(text(candidate, "pool_consent_expires_on")),
                    })
                  : tr("recruiting.consentNotGiven")}
              </dd>
            </dl>
            {text(app, "cv_file") !== "" && (
              <p className="text-xs text-ink-faint">{tr("recruiting.cvFileAttached")}</p>
            )}
            {(text(app, "cv_text") || text(candidate, "cv_text")) !== "" && (
              <details>
                <summary className="cursor-pointer font-medium">{tr("recruiting.cvText")}</summary>
                <p className="mt-2 whitespace-pre-wrap text-ink-muted">
                  {text(app, "cv_text") || text(candidate, "cv_text")}
                </p>
              </details>
            )}
            {text(app, "cover_letter") !== "" && (
              <details>
                <summary className="cursor-pointer font-medium">
                  {tr("recruiting.coverLetter")}
                </summary>
                <p className="mt-2 whitespace-pre-wrap text-ink-muted">
                  {text(app, "cover_letter")}
                </p>
              </details>
            )}
            {Object.keys(answers).length > 0 && (
              <div>
                <h3 className="mt-2 font-medium">{tr("recruiting.answers")}</h3>
                <ul className="mt-1 space-y-1">
                  {Object.entries(answers).map(([k, v]) => (
                    <li key={k}>
                      <code className="text-xs">{k}</code> {answerText(v)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="space-y-3 rounded-xl border border-line bg-white p-4 text-sm">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-faint">
              {tr("recruiting.screening")}
            </h2>
            {fit === "" ? (
              <p className="text-ink-muted">{tr("recruiting.notScreened")}</p>
            ) : (
              <p>
                <span className="font-semibold">
                  {fit in FIT_LABEL_KEY ? tr(FIT_LABEL_KEY[fit as FitResult]) : codeLabel(fit)}
                </span>
                {text(app, "fit_score") !== "" &&
                  ` · ${tr("recruiting.score", { score: localizeDigits(text(app, "fit_score")) })}`}
              </p>
            )}
            {reasons.length > 0 && (
              <ul className="space-y-1">
                {reasons.map((r, i) => (
                  <li
                    key={`${r.check}-${i.toString()}`}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <span
                      className={`rounded px-1.5 py-0.5 text-xs font-semibold ${OUTCOME_CLASS[r.outcome]}`}
                    >
                      {tr(OUTCOME_KEY[r.outcome])}
                    </span>
                    <span>{tr(CHECK_LABEL_KEY[r.check])}</span>
                    {r.key !== null && <code className="text-xs">{r.key}</code>}
                    {r.missing.length > 0 && (
                      <span className="text-xs text-ink-muted">
                        {tr("recruiting.missing", { list: r.missing.join(", ") })}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {text(app, "override_decision") !== "" && (
              <p className="rounded bg-surface-soft px-2 py-1 text-xs">
                {tr("recruiting.overriddenAs", {
                  decision: tr(
                    FIT_LABEL_KEY[text(app, "override_decision") === "fit" ? "fit" : "not_fit"],
                  ),
                  reason: text(app, "override_reason"),
                })}
              </p>
            )}
            {stage !== "hired" && (
              <form
                onSubmit={(e) => void onOverride(e)}
                className="space-y-2 border-t border-line pt-3"
              >
                <h3 className="font-medium">{tr("recruiting.override")}</h3>
                <select
                  value={decision}
                  onChange={(e) => setDecision(e.target.value === "not_fit" ? "not_fit" : "fit")}
                  className="rounded-lg border border-line px-2 py-1.5"
                >
                  <option value="fit">{tr("recruiting.fitFit")}</option>
                  <option value="not_fit">{tr("recruiting.fitNotFit")}</option>
                </select>
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={2}
                  maxLength={2000}
                  placeholder={tr("recruiting.overrideReason")}
                  aria-label={tr("recruiting.overrideReason")}
                  className="w-full rounded-lg border border-line px-3 py-2"
                />
                <button
                  type="submit"
                  disabled={busy || reason.trim().length < 5}
                  className="rounded-lg border border-line px-3 py-1.5 font-medium disabled:opacity-50"
                >
                  {tr("recruiting.recordOverride")}
                </button>
              </form>
            )}
          </section>
        </div>

        {candidate !== null && (
          <section className="space-y-3 rounded-xl border border-line bg-white p-4 text-sm">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-faint">
              {tr("recruiting.consentWithdrawal")}
            </h2>
            {poolStatus === "anonymised" ? (
              <p className="text-ink-muted">{tr("recruiting.candidateAnonymised")}</p>
            ) : (
              <>
                {poolStatus === "hired" ? (
                  <p className="text-ink-muted">{tr("recruiting.withdrawalHiredNote")}</p>
                ) : (
                  <form onSubmit={(e) => void onRecordWithdrawal(e)} className="space-y-2">
                    <p className="text-ink-muted">{tr("recruiting.consentWithdrawalIntro")}</p>
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={withdrawalConfirmed}
                        onChange={(e) => setWithdrawalConfirmed(e.target.checked)}
                        className="mt-1"
                      />
                      <span>{tr("recruiting.confirmWithdrawal")}</span>
                    </label>
                    <button
                      type="submit"
                      disabled={busy || !withdrawalConfirmed}
                      className="rounded-lg border border-brand-300 px-3 py-1.5 font-medium text-brand-700 disabled:opacity-50"
                    >
                      {tr("recruiting.recordWithdrawal")}
                    </button>
                  </form>
                )}
                <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onCopyWithdrawalLink()}
                    className="rounded-lg border border-line px-3 py-1.5 font-medium disabled:opacity-50"
                  >
                    {tr("recruiting.copyWithdrawalLink")}
                  </button>
                  {linkNote !== null && <span className="text-xs text-ink-muted">{linkNote}</span>}
                </div>
              </>
            )}
          </section>
        )}

        <section className="space-y-3 rounded-xl border border-line bg-white p-4 text-sm">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-faint">
            {tr("recruiting.interviews")}
          </h2>
          {interviews.length === 0 && (
            <p className="text-ink-muted">{tr("recruiting.noInterviews")}</p>
          )}
          <ul className="space-y-1">
            {interviews.map((iv) => (
              <li key={text(iv, "id")}>
                {localizeDigits(new Date(text(iv, "interview_at")).toLocaleString())} ·{" "}
                {codeLabel(text(iv, "interview_mode"))} · {codeLabel(text(iv, "interview_status"))}
                {(text(iv, "location") || text(iv, "meeting_link")) && (
                  <>
                    {" "}
                    · <bdi>{text(iv, "location") || text(iv, "meeting_link")}</bdi>
                  </>
                )}
              </li>
            ))}
          </ul>
          <form onSubmit={(e) => void onSchedule(e)} className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col">
              <span className="mb-1 text-xs text-ink-muted">{tr("recruiting.when")}</span>
              <input
                type="datetime-local"
                value={interviewAt}
                onChange={(e) => setInterviewAt(e.target.value)}
                className="rounded-lg border border-line px-2 py-1.5"
              />
            </label>
            <select
              value={interviewMode}
              onChange={(e) => {
                setInterviewMode(e.target.value);
                setInterviewPlace("");
              }}
              aria-label={tr("recruiting.mode")}
              className="rounded-lg border border-line px-2 py-1.5"
            >
              <option value="in_person">{tr("recruiting.modeInPerson")}</option>
              <option value="video">{tr("recruiting.modeVideo")}</option>
              <option value="phone_call">{tr("recruiting.modePhone")}</option>
            </select>
            {interviewMode !== "phone_call" && (
              <label className="flex flex-col">
                <span className="mb-1 text-xs text-ink-muted">
                  {interviewMode === "video"
                    ? tr("recruiting.interviewMeetingLink")
                    : tr("recruiting.interviewLocation")}
                </span>
                <input
                  type={interviewMode === "video" ? "url" : "text"}
                  value={interviewPlace}
                  onChange={(e) => setInterviewPlace(e.target.value)}
                  placeholder={interviewMode === "video" ? "https://" : ""}
                  maxLength={interviewMode === "video" ? 2048 : 300}
                  className="rounded-lg border border-line px-2 py-1.5"
                />
              </label>
            )}
            <button
              type="submit"
              disabled={busy || interviewAt === ""}
              className="rounded-lg border border-line px-3 py-1.5 font-medium disabled:opacity-50"
            >
              {tr("recruiting.scheduleInterview")}
            </button>
          </form>
        </section>

        {stage === "offer" && (
          <form
            onSubmit={(e) => void onHire(e)}
            className="max-w-xl space-y-3 rounded-xl border border-line bg-white p-4 text-sm"
          >
            <h2 className="text-sm font-semibold uppercase tracking-wide text-ink-faint">
              {tr("recruiting.hire")}
            </h2>
            <p className="text-ink-muted">{tr("recruiting.hireIntro")}</p>
            <label className="flex flex-col">
              <span className="mb-1 font-medium">{tr("recruiting.employeeNumber")}</span>
              <input
                value={hire.employeeNumber}
                onChange={(e) => setHire({ ...hire, employeeNumber: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
            </label>
            <label className="flex flex-col">
              <span className="mb-1 font-medium">{tr("recruiting.workEmail")}</span>
              <input
                type="email"
                value={hire.workEmail}
                onChange={(e) => setHire({ ...hire, workEmail: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
            </label>
            <label className="flex flex-col">
              <span className="mb-1 font-medium">{tr("recruiting.hireDate")}</span>
              <input
                type="date"
                value={hire.hireDate}
                onChange={(e) => setHire({ ...hire, hireDate: e.target.value })}
                className="rounded-lg border border-line px-3 py-2"
              />
            </label>
            <button
              type="submit"
              disabled={
                busy || hire.employeeNumber === "" || hire.workEmail === "" || hire.hireDate === ""
              }
              className="rounded-lg bg-brand px-4 py-2 font-semibold text-white disabled:opacity-50"
            >
              {tr("recruiting.hireAndCreateEmployee")}
            </button>
          </form>
        )}
        {(hired !== null || text(app, "employee_id") !== "") && (
          <Link
            className="text-sm text-brand-700 underline"
            href={`/e/employees/${encodeURIComponent(hired ?? text(app, "employee_id"))}`}
          >
            {tr("recruiting.openEmployee")} {forwardArrow()}
          </Link>
        )}
      </div>
    </>
  );
}
