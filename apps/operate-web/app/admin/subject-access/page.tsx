"use client";

import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { tr, uiIntlTag, type MessageKey } from "@/lib/i18n";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import {
  eraseSubject,
  extendSubjectAccessRequest,
  fulfilSubjectAccessRequest,
  closeScheduleRow,
  getRetentionPeriods,
  previewRetentionPeriod,
  listErasureSchedule,
  retryScheduleRow,
  listSubjectAccessRequests,
  setRetentionPeriod,
  setReviewInterval,
  planSubjectErasure,
  rejectSubjectAccessRequest,
  submitSubjectAccessRequest,
  verifySubjectAccessRequest,
  type ErasureDone,
  type ErasurePlan,
  type ErasureSchedule,
  type ErasureScheduleEntry,
  type ErasureScheduleStatus,
  type RetentionPeriods,
  type RetentionPeriodsDryRun,
  type SubjectAccessRequestList,
  type SubjectAccessRequestView,
  type SubjectAccessRight,
} from "@/lib/subject-access-requests";

// Settings → Subject access (ADR-0595). A workspace's data-protection person records a data subject's
// access, portability or erasure request, a second person verifies the requester's identity, and the
// request is fulfilled with the export, rejected with a reason, or extended once. An erasure (ADR-0615)
// is planned and executed by the verifier: the plan names every record and what happens to it, and
// the erase runs exactly that plan. The deadline, its standing, the plan and every refusal are the
// server's answers; this page shows them. Since ADR-0629 it also lists what erasures scheduled (the
// records kept under an obligation, and when each is deleted or reviewed) and lets the company
// lengthen a retention period.

const STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  submitted: "subjectAccess.status.submitted",
  verified: "subjectAccess.status.verified",
  in_progress: "subjectAccess.status.in_progress",
  partial_complete: "subjectAccess.status.partial_complete",
  complete: "subjectAccess.status.complete",
  rejected: "subjectAccess.status.rejected",
  deferred: "subjectAccess.status.deferred",
};

const STANDING_KEYS: Readonly<Record<string, MessageKey>> = {
  breached: "subjectAccess.standing.breached",
  approaching: "subjectAccess.standing.approaching",
  within_deadline: "subjectAccess.standing.within_deadline",
  answered_late: "subjectAccess.standing.answered_late",
  answered_in_time: "subjectAccess.standing.answered_in_time",
  answer_time_unstated: "subjectAccess.standing.unstated",
  deadline_unstated: "subjectAccess.standing.unstated",
};

const UNANSWERED = new Set([
  "submitted",
  "verified",
  "in_progress",
  "partial_complete",
  "deferred",
]);

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function when(iso: string | null): string {
  return iso === null ? "—" : new Date(iso).toLocaleString(uiIntlTag());
}

function standingTone(standing: string): string {
  if (standing === "breached" || standing === "answered_late") return "text-red-700";
  if (standing === "approaching") return "text-amber-700";
  return "text-ink-muted";
}

function downloadJson(value: unknown, id: string): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${id}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

type Identifier = { readonly entity: string; readonly field: string };

const OUTCOME_KEYS: Readonly<Record<string, MessageKey>> = {
  deleted: "subjectAccess.erasure.outcome.deleted",
  anonymised: "subjectAccess.erasure.outcome.anonymised",
  retained: "subjectAccess.erasure.outcome.retained",
};

function rightLabel(right: SubjectAccessRequestView["right"]): string {
  if (right === "portability") return tr("subjectAccess.rightPortability");
  if (right === "erasure") return tr("subjectAccess.rightErasure");
  return tr("subjectAccess.rightAccess");
}

/** A deployment that does not run erasures answers this; the two erasure panels then show nothing. */
function erasureNotServed(e: unknown): boolean {
  return e instanceof ApiError && e.code === "subject_erasure_not_served";
}

const SCHEDULE_STATUS_KEYS: Readonly<Record<ErasureScheduleStatus, MessageKey>> = {
  scheduled: "subjectAccess.schedule.status.scheduled",
  deleted: "subjectAccess.schedule.status.deleted",
  gone: "subjectAccess.schedule.status.gone",
  failed: "subjectAccess.schedule.status.failed",
  closed: "subjectAccess.schedule.status.closed",
};

/**
 * Which rows a person may close (ADR-0638): a failed deletion, which the company will handle
 * another way, and a review that is waiting or failed, which ends once the review is done. A waiting
 * deletion is not closable here; the server refuses it too.
 */
function closable(row: ErasureScheduleEntry): boolean {
  if (row.action === "review") return row.status === "scheduled" || row.status === "failed";
  return row.status === "failed";
}

/** What erasures scheduled: each kept record, when it is deleted or reviewed, and how that went. */
function ErasureSchedulePanel() {
  const [open, setOpen] = useState(true);
  const [schedule, setSchedule] = useState<ErasureSchedule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  const [reason, setReason] = useState("");

  useEffect(() => {
    listErasureSchedule(open ? ["scheduled", "failed"] : [])
      .then((s) => {
        setSchedule(s);
        setError(null);
      })
      .catch((e: unknown) => {
        if (erasureNotServed(e)) setHidden(true);
        else setError(sentence(e));
      });
  }, [open, reload]);

  const act = (run: () => Promise<unknown>, done: string): void => {
    setBusy(true);
    setError(null);
    setMessage(null);
    run()
      .then(() => {
        setMessage(done);
        setClosing(null);
        setReason("");
        setReload((n) => n + 1);
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  if (hidden) return null;
  return (
    <div className="space-y-2 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("subjectAccess.schedule.title")}</div>
      <p className="text-xs text-ink-muted">{tr("subjectAccess.schedule.help")}</p>
      <label className="text-sm">
        <span className="me-2 font-medium text-ink">{tr("subjectAccess.schedule.show")}</span>
        <select
          className="rounded-lg border border-line px-3 py-1.5 text-sm"
          value={open ? "open" : "all"}
          onChange={(ev) => setOpen(ev.target.value === "open")}
        >
          <option value="open">{tr("subjectAccess.schedule.filterOpen")}</option>
          <option value="all">{tr("subjectAccess.schedule.filterAll")}</option>
        </select>
      </label>
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      {message !== null && <p className="text-sm text-green-800">{message}</p>}
      {schedule !== null && schedule.unreadable > 0 && (
        <p className="text-sm text-red-700">
          {tr("subjectAccess.schedule.unreadable", { count: String(schedule.unreadable) })}
        </p>
      )}
      {schedule !== null && schedule.data.length === 0 && (
        <p className="text-sm text-ink-muted">{tr("subjectAccess.schedule.none")}</p>
      )}
      {schedule !== null && schedule.data.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-start text-xs">
            <thead>
              <tr className="text-ink-muted">
                <th className="p-1 text-start">{tr("subjectAccess.schedule.record")}</th>
                <th className="p-1 text-start">{tr("subjectAccess.schedule.action")}</th>
                <th className="p-1 text-start">{tr("subjectAccess.schedule.due")}</th>
                <th className="p-1 text-start">{tr("subjectAccess.schedule.status")}</th>
              </tr>
            </thead>
            <tbody>
              {schedule.data.map((row) => (
                <tr key={row.id} className="border-t border-line align-top">
                  <td className="p-1">
                    <span className="block" dir="ltr">
                      {row.entity} <code className="font-mono">{row.recordId}</code>
                    </span>
                    <span className="block text-ink-muted">
                      {tr("subjectAccess.schedule.request", { id: row.requestId })}
                    </span>
                    <span className="block text-ink-muted">
                      {tr("subjectAccess.schedule.obligation", { obligation: row.obligation })}
                    </span>
                  </td>
                  <td className="p-1">
                    {tr(
                      row.action === "review"
                        ? "subjectAccess.schedule.action.review"
                        : "subjectAccess.schedule.action.delete",
                    )}
                  </td>
                  <td className="p-1">{when(row.retainUntil)}</td>
                  <td className="space-y-1 p-1">
                    <span
                      className={row.status === "failed" ? "block text-red-700" : "block text-ink"}
                    >
                      {tr(SCHEDULE_STATUS_KEYS[row.status])}
                    </span>
                    {row.attempts > 0 && (
                      <span className="block text-ink-muted">
                        {tr("subjectAccess.schedule.attempts", { count: String(row.attempts) })}
                      </span>
                    )}
                    {row.remindersSent > 0 && (
                      <span className="block text-ink-muted">
                        {tr("subjectAccess.schedule.reminders", {
                          count: String(row.remindersSent),
                        })}
                      </span>
                    )}
                    {row.lastError !== null && (
                      <span className="block text-ink-muted" dir="ltr">
                        {tr("subjectAccess.schedule.lastError", { error: row.lastError })}
                      </span>
                    )}
                    {row.completedAt !== null && (
                      <span className="block text-ink-muted">
                        {tr("subjectAccess.schedule.completed", { at: when(row.completedAt) })}
                      </span>
                    )}
                    {row.status === "closed" && (
                      <span className="block text-ink-muted">
                        {tr("subjectAccess.schedule.closed", {
                          at: when(row.closedAt ?? null),
                          reason: row.closeReason ?? "—",
                        })}
                      </span>
                    )}
                    {row.status === "failed" || closable(row) ? (
                      <div className="flex flex-wrap gap-2">
                        {row.status === "failed" && (
                          <button
                            type="button"
                            disabled={busy}
                            className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
                            onClick={() =>
                              act(
                                () => retryScheduleRow(row.id),
                                tr("subjectAccess.schedule.retried"),
                              )
                            }
                          >
                            {tr("subjectAccess.schedule.retry")}
                          </button>
                        )}
                        {closable(row) && closing !== row.id && (
                          <button
                            type="button"
                            disabled={busy}
                            className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
                            onClick={() => {
                              setClosing(row.id);
                              setReason("");
                            }}
                          >
                            {tr("subjectAccess.schedule.close")}
                          </button>
                        )}
                      </div>
                    ) : null}
                    {closing === row.id && (
                      <div className="space-y-1 rounded-lg border border-line p-2">
                        <p className="text-ink-muted">{tr("subjectAccess.schedule.closeHelp")}</p>
                        <label className="block">
                          <span className="me-1 text-ink-muted">
                            {tr("subjectAccess.schedule.closeReason")}
                          </span>
                          <input
                            type="text"
                            maxLength={500}
                            className="w-full rounded-lg border border-line px-2 py-1 text-xs"
                            value={reason}
                            onChange={(ev) => setReason(ev.target.value)}
                          />
                        </label>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={busy || reason.trim() === ""}
                            className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
                            onClick={() =>
                              act(
                                () => closeScheduleRow(row.id, reason.trim()),
                                tr("subjectAccess.schedule.closedNotice"),
                              )
                            }
                          >
                            {tr("subjectAccess.schedule.closeConfirm")}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
                            onClick={() => setClosing(null)}
                          >
                            {tr("subjectAccess.schedule.cancel")}
                          </button>
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {schedule !== null && schedule.data.length >= schedule.limit && (
        <p className="text-xs text-ink-muted">
          {tr("subjectAccess.schedule.truncated", { limit: String(schedule.limit) })}
        </p>
      )}
    </div>
  );
}

/**
 * Each obligation's period, and the company's own longer one where it set one (ADR-0629); for an
 * obligation kept with no fixed end, how often it is reviewed (ADR-0638).
 */
function RetentionPeriodsPanel() {
  const [periods, setPeriods] = useState<RetentionPeriods | null>(null);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [redate, setRedate] = useState<Readonly<Record<string, boolean>>>({});
  // ADR-0648: what a re-date would move, asked before the person confirms; cleared by any edit.
  const [preview, setPreview] = useState<{
    readonly obligation: string;
    readonly years: number;
    readonly answer: RetentionPeriodsDryRun;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    getRetentionPeriods()
      .then(setPeriods)
      .catch((e: unknown) => {
        if (erasureNotServed(e)) setHidden(true);
        else setError(sentence(e));
      });
  }, []);

  const run = (
    obligation: string,
    send: () => Promise<RetentionPeriods>,
    notice: (p: RetentionPeriods) => readonly string[],
  ): void => {
    setBusy(true);
    setError(null);
    setMessages([]);
    send()
      .then((p) => {
        setPeriods(p);
        setDrafts((d) => ({ ...d, [obligation]: "" }));
        setRedate((r) => ({ ...r, [obligation]: false }));
        setPreview(null);
        setMessages(notice(p));
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const applyYears = (obligation: string, years: number | null): void => {
    const asked = years !== null && redate[obligation] === true;
    run(
      obligation,
      () => setRetentionPeriod(obligation, years, asked),
      (p) => {
        const out = [tr("subjectAccess.periods.savedNotice", { obligation })];
        if (p.redate !== undefined && p.redate !== null) {
          out.push(tr("subjectAccess.periods.redated", { count: String(p.redate.redated) }));
          if (p.redate.skippedClaimed > 0)
            out.push(
              tr("subjectAccess.periods.redateSkipped", {
                count: String(p.redate.skippedClaimed),
              }),
            );
        }
        return out;
      },
    );
  };

  // With a re-date asked, saving first asks the server what would move and shows it; the change is
  // made only when the person confirms that answer.
  const askPreview = (obligation: string, years: number): void => {
    setBusy(true);
    setError(null);
    setMessages([]);
    previewRetentionPeriod(obligation, years)
      .then((answer) => setPreview({ obligation, years, answer }))
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const applyMonths = (obligation: string, months: number | null): void => {
    run(
      obligation,
      () => setReviewInterval(obligation, months),
      () => [tr("subjectAccess.periods.reviewSavedNotice", { obligation })],
    );
  };

  if (hidden) return null;
  return (
    <div className="space-y-2 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("subjectAccess.periods.title")}</div>
      {periods !== null && (
        <p className="text-xs text-ink-muted">
          {tr("subjectAccess.periods.help", { margin: String(periods.marginYears) })}{" "}
          {tr("subjectAccess.periods.max", { max: String(periods.maxYears) })}
        </p>
      )}
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      {messages.map((m) => (
        <p key={m} className="text-sm text-green-800">
          {m}
        </p>
      ))}
      {periods !== null && (
        <div className="overflow-x-auto">
          <table className="w-full text-start text-xs">
            <thead>
              <tr className="text-ink-muted">
                <th className="p-1 text-start">{tr("subjectAccess.periods.obligation")}</th>
                <th className="p-1 text-start">{tr("subjectAccess.periods.statutory")}</th>
                <th className="p-1 text-start">{tr("subjectAccess.periods.company")}</th>
              </tr>
            </thead>
            <tbody>
              {periods.data.map((p) => (
                <tr key={p.obligation} className="border-t border-line align-top">
                  <td className="p-1" dir="ltr">
                    <code className="font-mono">{p.obligation}</code>
                  </td>
                  <td className="p-1">
                    {p.statutoryYears !== null
                      ? tr("subjectAccess.periods.years", { years: String(p.statutoryYears) })
                      : tr("subjectAccess.periods.noPeriod", {
                          years: String(p.reviewEveryYears ?? 1),
                        })}
                  </td>
                  <td className="p-1">
                    {p.statutoryYears === null ? (
                      <div className="space-y-1">
                        <span className="block">
                          {p.companyReviewEveryMonths !== undefined &&
                          p.companyReviewEveryMonths !== null
                            ? tr("subjectAccess.periods.reviewEvery", {
                                months: String(p.companyReviewEveryMonths),
                              })
                            : tr("subjectAccess.periods.reviewDefault")}
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="text-xs">
                            <span className="me-1 text-ink-muted">
                              {tr("subjectAccess.periods.reviewInput")}
                            </span>
                            <input
                              type="number"
                              dir="ltr"
                              min={periods.reviewIntervalMinMonths ?? 1}
                              max={periods.reviewIntervalMaxMonths ?? 36}
                              step={1}
                              className="w-20 rounded-lg border border-line px-2 py-1 text-xs"
                              value={drafts[p.obligation] ?? ""}
                              onChange={(ev) =>
                                setDrafts((d) => ({ ...d, [p.obligation]: ev.target.value }))
                              }
                            />
                          </label>
                          <button
                            type="button"
                            disabled={busy || (drafts[p.obligation] ?? "").trim() === ""}
                            className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
                            onClick={() => applyMonths(p.obligation, Number(drafts[p.obligation]))}
                          >
                            {tr("subjectAccess.periods.save")}
                          </button>
                          {p.companyReviewEveryMonths !== undefined &&
                            p.companyReviewEveryMonths !== null && (
                              <button
                                type="button"
                                disabled={busy}
                                className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
                                onClick={() => applyMonths(p.obligation, null)}
                              >
                                {tr("subjectAccess.periods.reviewDefault")}
                              </button>
                            )}
                        </div>
                        <span className="block text-ink-muted">
                          {tr("subjectAccess.periods.reviewRange", {
                            min: String(periods.reviewIntervalMinMonths ?? 1),
                            max: String(periods.reviewIntervalMaxMonths ?? 36),
                          })}
                        </span>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <span className="block">
                          {p.companyYears !== null
                            ? tr("subjectAccess.periods.years", { years: String(p.companyYears) })
                            : tr("subjectAccess.periods.noCompany")}
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="text-xs">
                            <span className="me-1 text-ink-muted">
                              {tr("subjectAccess.periods.input")}
                            </span>
                            <input
                              type="number"
                              dir="ltr"
                              min={p.statutoryYears}
                              max={periods.maxYears}
                              step={1}
                              className="w-20 rounded-lg border border-line px-2 py-1 text-xs"
                              value={drafts[p.obligation] ?? ""}
                              onChange={(ev) => {
                                setDrafts((d) => ({ ...d, [p.obligation]: ev.target.value }));
                                setPreview(null);
                              }}
                            />
                          </label>
                          <button
                            type="button"
                            disabled={busy || (drafts[p.obligation] ?? "").trim() === ""}
                            className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
                            onClick={() =>
                              redate[p.obligation] === true
                                ? askPreview(p.obligation, Number(drafts[p.obligation]))
                                : applyYears(p.obligation, Number(drafts[p.obligation]))
                            }
                          >
                            {redate[p.obligation] === true
                              ? tr("subjectAccess.periods.preview")
                              : tr("subjectAccess.periods.save")}
                          </button>
                          {p.companyYears !== null && (
                            <button
                              type="button"
                              disabled={busy}
                              className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
                              onClick={() => applyYears(p.obligation, null)}
                            >
                              {tr("subjectAccess.periods.reset")}
                            </button>
                          )}
                        </div>
                        <label className="flex items-start gap-1 text-xs">
                          <input
                            type="checkbox"
                            checked={redate[p.obligation] === true}
                            onChange={(ev) => {
                              setRedate((r) => ({ ...r, [p.obligation]: ev.target.checked }));
                              setPreview(null);
                            }}
                          />
                          <span>{tr("subjectAccess.periods.redate")}</span>
                        </label>
                        {preview !== null && preview.obligation === p.obligation && (
                          <RedatePreviewView
                            obligation={p.obligation}
                            years={preview.years}
                            answer={preview.answer}
                            busy={busy}
                            onConfirm={() => applyYears(p.obligation, preview.years)}
                            onCancel={() => setPreview(null)}
                          />
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * The server's count of what a re-date would move (ADR-0648), shown before the change is made: how
 * many rows, by how many years, how many are counted as statutory for want of a recorded period, and
 * how many a sweep holds now. Confirming sends the same change for real.
 */
function RedatePreviewView({
  obligation,
  years,
  answer,
  busy,
  onConfirm,
  onCancel,
}: {
  obligation: string;
  years: number;
  answer: RetentionPeriodsDryRun;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const p = answer.preview;
  return (
    <div className="space-y-1 rounded-lg border border-line bg-surface-muted p-2 text-xs">
      <p className="font-semibold text-ink">
        {tr("subjectAccess.periods.previewHeading", { obligation, years: String(years) })}
      </p>
      {p === null || p.wouldMove === 0 ? (
        <p>{tr("subjectAccess.periods.previewNone")}</p>
      ) : (
        <>
          <p>{tr("subjectAccess.periods.previewMove", { count: String(p.wouldMove) })}</p>
          <ul className="list-disc ps-5">
            {p.byShift.map((s) => (
              <li key={s.years}>
                {tr("subjectAccess.periods.previewShift", {
                  rows: String(s.rows),
                  years: String(s.years),
                })}
              </li>
            ))}
          </ul>
          {p.withoutRecordedPeriod > 0 && (
            <p className="text-ink-muted">
              {tr("subjectAccess.periods.previewUnrecorded", {
                count: String(p.withoutRecordedPeriod),
              })}
            </p>
          )}
        </>
      )}
      {p !== null && p.skippedClaimed > 0 && (
        <p className="text-ink-muted">
          {tr("subjectAccess.periods.previewSkipped", { count: String(p.skippedClaimed) })}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
          onClick={onConfirm}
        >
          {tr("subjectAccess.periods.confirm")}
        </button>
        <button
          type="button"
          disabled={busy}
          className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
          onClick={onCancel}
        >
          {tr("subjectAccess.periods.cancel")}
        </button>
      </div>
    </div>
  );
}

/** The plan as a table: every record the erasure acts on, and the records it leaves alone. */
function PlanView({ plan }: { plan: ErasurePlan }) {
  return (
    <div className="space-y-2">
      <p className="text-sm text-ink">
        {tr("subjectAccess.erasure.counts", {
          deleted: String(plan.counts.deleted),
          anonymised: String(plan.counts.anonymised),
          retained: String(plan.counts.retained),
          referencing: String(plan.counts.referencing),
        })}
      </p>
      {(plan.counts.reviewsScheduled ?? 0) > 0 && (
        <p className="text-sm text-ink">
          {tr("subjectAccess.erasure.reviewsScheduled", {
            count: String(plan.counts.reviewsScheduled ?? 0),
          })}
        </p>
      )}
      {(plan.counts.linksRemoved > 0 || plan.counts.deletionsScheduled > 0) && (
        <p className="text-sm text-ink">
          {tr("subjectAccess.erasure.followUps", {
            links: String(plan.counts.linksRemoved),
            scheduled: String(plan.counts.deletionsScheduled),
          })}
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-start text-xs">
          <thead>
            <tr className="text-ink-muted">
              <th className="p-1 text-start">{tr("subjectAccess.erasure.record")}</th>
              <th className="p-1 text-start">{tr("subjectAccess.erasure.outcome")}</th>
              <th className="p-1 text-start">{tr("subjectAccess.erasure.detail")}</th>
            </tr>
          </thead>
          <tbody>
            {plan.entries.map((e) => (
              <tr key={`${e.entity}:${e.recordId}`} className="border-t border-line align-top">
                <td className="p-1" dir="ltr">
                  {e.entity} <code className="font-mono">{e.recordId}</code>
                </td>
                <td className="p-1">
                  {tr(OUTCOME_KEYS[e.outcome] ?? "subjectAccess.erasure.outcome.retained")}
                </td>
                <td className="p-1">
                  {e.fields !== undefined && (
                    <span className="block">
                      {tr("subjectAccess.erasure.fields", { fields: e.fields.join(", ") })}
                    </span>
                  )}
                  {e.obligation !== undefined && (
                    <span className="block">
                      {tr("subjectAccess.erasure.obligation", { obligation: e.obligation })}
                    </span>
                  )}
                  {e.retentionPeriodYears !== undefined && (
                    <span className="block">
                      {tr("subjectAccess.erasure.scheduled", {
                        years: String(e.retentionPeriodYears + 1),
                      })}
                    </span>
                  )}
                  {e.retentionPeriodSource === "company" &&
                    e.retentionPeriodYears !== undefined && (
                      <span className="block">
                        {tr("subjectAccess.erasure.companyPeriod", {
                          years: String(e.retentionPeriodYears),
                        })}
                      </span>
                    )}
                  {e.reviewEveryYears !== undefined && (
                    <span className="block">
                      {tr("subjectAccess.erasure.review", { years: String(e.reviewEveryYears) })}
                    </span>
                  )}
                  <span className="block text-ink-muted">{e.reason}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {plan.referencing.length > 0 && (
        <div className="text-xs text-ink-muted">
          <p>{tr("subjectAccess.erasure.referencingHelp")}</p>
          <ul className="list-disc ps-5" dir="ltr">
            {plan.referencing.map((x) => (
              <li key={`${x.entity}:${x.recordId}:${x.via}`}>
                {x.entity} <code className="font-mono">{x.recordId}</code> ({x.via})
                {x.afterErasure === "reference_cleared"
                  ? ` — ${tr("subjectAccess.erasure.referenceCleared")}`
                  : x.afterErasure === "reference_cleared_by_erasure"
                    ? ` — ${tr("subjectAccess.erasure.referenceClearedByErasure")}`
                    : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.linked.length > 0 && (
        <div className="text-xs text-ink-muted">
          <p>{tr("subjectAccess.erasure.linkedHelp")}</p>
          <ul className="list-disc ps-5" dir="ltr">
            {plan.linked.map((l) => (
              <li key={`${l.association}:${l.ownId}:${l.linkedId}`}>
                {l.ownEntity} <code className="font-mono">{l.ownId}</code> · {l.linkedEntity}{" "}
                <code className="font-mono">{l.linkedId}</code>
                {l.afterErasure === "link_removed"
                  ? ` — ${tr("subjectAccess.erasure.linkRemoved")}`
                  : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="break-all font-mono text-[11px] text-ink-muted" dir="ltr">
        {tr("subjectAccess.erasure.planDigest")} {plan.planSha256}
      </p>
    </div>
  );
}

function ErasurePanel({
  r,
  identifiers,
  onChanged,
}: {
  r: SubjectAccessRequestView;
  identifiers: readonly Identifier[];
  onChanged: (message: string) => void;
}) {
  const [value, setValue] = useState("");
  const [also, setAlso] = useState<readonly string[]>([]);
  const [plan, setPlan] = useState<ErasurePlan | null>(null);
  const [done, setDone] = useState<ErasureDone["erasure"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const others = identifiers.filter(
    (i) =>
      r.subject === null || `${i.entity}.${i.field}` !== `${r.subject.entity}.${r.subject.field}`,
  );
  const alsoIdentifiers = (): Identifier[] =>
    also.map((k) => {
      const [entity = "", field = ""] = k.split(".");
      return { entity, field };
    });
  const reset = (): void => setPlan(null);

  return (
    <div className="space-y-2 border-t border-line pt-3">
      <div className="text-sm font-semibold text-ink">{tr("subjectAccess.erasure.title")}</div>
      <p className="text-xs text-ink-muted">{tr("subjectAccess.erasure.help")}</p>
      {done === null && (
        <>
          <label className="block text-sm">
            <span className="block font-medium text-ink">{tr("subjectAccess.fulfilValue")}</span>
            <input
              dir="ltr"
              className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
              value={value}
              maxLength={1024}
              onChange={(ev) => {
                setValue(ev.target.value);
                reset();
              }}
            />
          </label>
          {others.length > 0 && (
            <fieldset className="text-sm">
              <legend className="font-medium text-ink">
                {tr("subjectAccess.erasure.alsoIdentifiedBy")}
              </legend>
              <p className="text-xs text-ink-muted">{tr("subjectAccess.erasure.alsoHelp")}</p>
              {others.map((i) => {
                const key = `${i.entity}.${i.field}`;
                return (
                  <label key={key} className="me-4 inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={also.includes(key)}
                      onChange={(ev) => {
                        setAlso((cur) =>
                          ev.target.checked ? [...cur, key] : cur.filter((k) => k !== key),
                        );
                        reset();
                      }}
                    />
                    <span dir="ltr">{key}</span>
                  </label>
                );
              })}
            </fieldset>
          )}
          {error !== null && <p className="text-sm text-red-700">{error}</p>}
          <button
            type="button"
            disabled={busy || value.trim() === ""}
            className="rounded-lg border border-line px-4 py-1.5 text-sm font-semibold text-ink disabled:opacity-50"
            onClick={() => {
              setBusy(true);
              setError(null);
              planSubjectErasure(r.id, value, alsoIdentifiers())
                .then((v) => setPlan(v.plan))
                .catch((e: unknown) => setError(sentence(e)))
                .finally(() => setBusy(false));
            }}
          >
            {tr("subjectAccess.erasure.plan")}
          </button>
          {plan !== null && (
            <>
              <PlanView plan={plan} />
              <p className="text-xs text-red-700">{tr("subjectAccess.erasure.warning")}</p>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-red-700 px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                onClick={() => {
                  setBusy(true);
                  setError(null);
                  eraseSubject(r.id, value, alsoIdentifiers(), plan.planSha256)
                    .then((v) => {
                      setDone(v.erasure);
                      setValue("");
                      onChanged(tr("subjectAccess.erasure.doneNotice", { id: r.id }));
                    })
                    .catch((e: unknown) => {
                      setPlan(null);
                      setError(sentence(e));
                    })
                    .finally(() => setBusy(false));
                }}
              >
                {tr("subjectAccess.erasure.erase")}
              </button>
            </>
          )}
        </>
      )}
      {done !== null && (
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
          <dt className="text-ink-muted">{tr("subjectAccess.erasure.proof")}</dt>
          <dd dir="ltr" className="break-all font-mono text-xs">
            {done.tombstoneId}
          </dd>
          <dt className="text-ink-muted">{tr("subjectAccess.erasure.manifestDigest")}</dt>
          <dd dir="ltr" className="break-all font-mono text-xs">
            {done.manifestSha256}
          </dd>
          <dt className="text-ink-muted">{tr("subjectAccess.erasure.chainSequence")}</dt>
          <dd dir="ltr">{String(done.chainSequenceNumber)}</dd>
        </dl>
      )}
    </div>
  );
}

function RequestCard({
  r,
  identifiers,
  onChanged,
}: {
  r: SubjectAccessRequestView;
  identifiers: readonly Identifier[];
  onChanged: (message: string) => void;
}) {
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [months, setMonths] = useState(2);
  const [extensionReason, setExtensionReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exported, setExported] = useState<unknown>(null);

  const act = <T,>(p: Promise<T>, done: (v: T) => string): void => {
    setBusy(true);
    setError(null);
    p.then((v) => onChanged(done(v)))
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const open = UNANSWERED.has(r.status);
  const erasure = r.right === "erasure";
  const fulfillable = !erasure && (r.status === "verified" || r.status === "partial_complete");

  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <code dir="ltr" className="font-mono text-xs text-ink">
          {r.id}
        </code>
        <span className="text-sm font-semibold text-ink">
          {tr(STATUS_KEYS[r.status] ?? "subjectAccess.status.unknown")}
        </span>
      </div>
      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
        <dt className="text-ink-muted">{tr("subjectAccess.right")}</dt>
        <dd>{rightLabel(r.right)}</dd>
        <dt className="text-ink-muted">{tr("subjectAccess.identifiedBy")}</dt>
        <dd dir="ltr">{r.subject === null ? "—" : `${r.subject.entity}.${r.subject.field}`}</dd>
        <dt className="text-ink-muted">{tr("subjectAccess.received")}</dt>
        <dd>{when(r.submittedAt)}</dd>
        <dt className="text-ink-muted">{tr("subjectAccess.deadline")}</dt>
        <dd>
          {when(r.deadline.at)}{" "}
          <span className={standingTone(r.deadline.standing)}>
            ({tr(STANDING_KEYS[r.deadline.standing] ?? "subjectAccess.standing.unstated")})
          </span>
          {r.deadline.timeZone !== null && (
            <span className="block text-xs text-ink-muted">
              {tr("subjectAccess.deadlineZone", { zone: r.deadline.timeZone })}
            </span>
          )}
        </dd>
        <dt className="text-ink-muted">{tr("subjectAccess.contact")}</dt>
        <dd>
          {r.contactAddressOnFile
            ? tr("subjectAccess.contactOnFile")
            : tr("subjectAccess.contactNone")}
        </dd>
        {r.deadline.extendedAt !== null && (
          <>
            <dt className="text-ink-muted">{tr("subjectAccess.extended")}</dt>
            <dd>
              {tr("subjectAccess.extendedOn", {
                at: when(r.deadline.extendedAt),
                reason: r.deadline.extensionReason ?? "",
              })}
              <span className="block text-xs text-ink-muted">
                {r.deadline.extensionNoticeQueuedAt !== null
                  ? tr("subjectAccess.extensionNoticeQueued", {
                      at: when(r.deadline.extensionNoticeQueuedAt),
                    })
                  : tr("subjectAccess.extensionNoticeNotQueued")}
              </span>
            </dd>
          </>
        )}
        {r.verifiedAt !== null && (
          <>
            <dt className="text-ink-muted">{tr("subjectAccess.verified")}</dt>
            <dd>{when(r.verifiedAt)}</dd>
          </>
        )}
        {r.exportSha256 !== null && (
          <>
            <dt className="text-ink-muted">
              {tr(erasure ? "subjectAccess.erasure.manifestDigest" : "subjectAccess.exportDigest")}
            </dt>
            <dd dir="ltr" className="break-all font-mono text-xs">
              {r.exportSha256}
            </dd>
          </>
        )}
        {r.rejectedReason !== null && (
          <>
            <dt className="text-ink-muted">{tr("subjectAccess.rejectedReason")}</dt>
            <dd>{r.rejectedReason}</dd>
          </>
        )}
      </dl>
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      {exported !== null && (
        <button
          type="button"
          className="text-sm font-medium text-brand underline"
          onClick={() => downloadJson(exported, r.id)}
        >
          {tr("subjectAccess.downloadExport")}
        </button>
      )}

      {r.status === "submitted" && (
        <div className="space-y-1">
          <p className="text-xs text-ink-muted">{tr("subjectAccess.verifyHelp")}</p>
          <button
            type="button"
            disabled={busy}
            className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
            onClick={() =>
              act(verifySubjectAccessRequest(r.id), () =>
                tr("subjectAccess.verifiedNotice", { id: r.id }),
              )
            }
          >
            {tr("subjectAccess.verify")}
          </button>
        </div>
      )}

      {fulfillable && (
        <div className="space-y-2">
          <label className="block text-sm">
            <span className="block font-medium text-ink">{tr("subjectAccess.fulfilValue")}</span>
            <input
              dir="ltr"
              className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
              value={value}
              maxLength={1024}
              onChange={(ev) => setValue(ev.target.value)}
            />
          </label>
          <p className="text-xs text-ink-muted">{tr("subjectAccess.fulfilHelp")}</p>
          <button
            type="button"
            disabled={busy || value.trim() === ""}
            className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
            onClick={() =>
              act(fulfilSubjectAccessRequest(r.id, value), (v) => {
                setExported(v.export);
                setValue("");
                return tr("subjectAccess.fulfilledNotice", { id: r.id });
              })
            }
          >
            {tr("subjectAccess.fulfil")}
          </button>
        </div>
      )}

      {erasure && r.status === "verified" && (
        <ErasurePanel r={r} identifiers={identifiers} onChanged={onChanged} />
      )}

      {open && (
        <div className="grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
          <div className="space-y-2">
            <label className="block text-sm">
              <span className="block font-medium text-ink">{tr("subjectAccess.rejectReason")}</span>
              <textarea
                className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                value={reason}
                maxLength={500}
                rows={2}
                onChange={(ev) => setReason(ev.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={busy || reason.trim() === ""}
              className="rounded-lg border border-line px-4 py-1.5 text-sm font-semibold text-ink disabled:opacity-50"
              onClick={() =>
                act(rejectSubjectAccessRequest(r.id, reason.trim()), (v) =>
                  v.answeredLate
                    ? tr("subjectAccess.rejectedLateNotice", { id: r.id })
                    : tr("subjectAccess.rejectedNotice", { id: r.id }),
                )
              }
            >
              {tr("subjectAccess.reject")}
            </button>
          </div>
          {r.deadline.extendable ? (
            <div className="space-y-2">
              <label className="block text-sm">
                <span className="block font-medium text-ink">{tr("subjectAccess.extendBy")}</span>
                <select
                  className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={months}
                  onChange={(ev) => setMonths(ev.target.value === "1" ? 1 : 2)}
                >
                  <option value={1}>{tr("subjectAccess.oneMonth")}</option>
                  <option value={2}>{tr("subjectAccess.twoMonths")}</option>
                </select>
              </label>
              <label className="block text-sm">
                <span className="block font-medium text-ink">
                  {tr("subjectAccess.extensionReason")}
                </span>
                <input
                  className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={extensionReason}
                  maxLength={500}
                  onChange={(ev) => setExtensionReason(ev.target.value)}
                />
              </label>
              <p className="text-xs text-ink-muted">{tr("subjectAccess.extendHelp")}</p>
              <button
                type="button"
                disabled={busy || extensionReason.trim() === ""}
                className="rounded-lg border border-line px-4 py-1.5 text-sm font-semibold text-ink disabled:opacity-50"
                onClick={() =>
                  act(extendSubjectAccessRequest(r.id, months, extensionReason.trim()), (v) =>
                    v.subjectNotice?.queued === true
                      ? tr("subjectAccess.extendedNoticeSent", {
                          id: r.id,
                          at: when(v.request.deadline.at),
                        })
                      : tr("subjectAccess.extendedNoticeNotSent", {
                          id: r.id,
                          at: when(v.request.deadline.at),
                        }),
                  )
                }
              >
                {tr("subjectAccess.extend")}
              </button>
            </div>
          ) : (
            <p className="text-xs text-ink-muted">{tr("subjectAccess.notExtendable")}</p>
          )}
        </div>
      )}
    </div>
  );
}

export default function SubjectAccessPage() {
  const [list, setList] = useState<SubjectAccessRequestList | null>(null);
  const [filter, setFilter] = useState("unanswered");
  const [notServed, setNotServed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [right, setRight] = useState<SubjectAccessRight>("access");
  const [identifier, setIdentifier] = useState("");
  const [value, setValue] = useState("");
  const [notes, setNotes] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback((): void => {
    listSubjectAccessRequests(filter)
      .then((l) => {
        setList(l);
        setIdentifier((current) =>
          current !== ""
            ? current
            : l.identifiers[0] !== undefined
              ? `${l.identifiers[0].entity}.${l.identifiers[0].field}`
              : "",
        );
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setNotServed(true);
        else setError(sentence(e));
      });
  }, [filter]);

  useEffect(() => {
    load();
  }, [load]);

  const changed = (m: string): void => {
    setMessage(m);
    load();
  };

  const submit = (): void => {
    const [entity, field] = identifier.split(".");
    if (entity === undefined || field === undefined) return;
    setBusy(true);
    setError(null);
    submitSubjectAccessRequest({
      right,
      entity,
      field,
      value,
      ...(notes.trim() !== "" ? { notes: notes.trim() } : {}),
      ...(contactEmail.trim() !== "" ? { contactEmail: contactEmail.trim() } : {}),
    })
      .then((v) => {
        setValue("");
        setNotes("");
        setContactEmail("");
        changed(
          tr("subjectAccess.submittedNotice", {
            id: v.request.id,
            at: when(v.request.deadline.at),
          }),
        );
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div>
      <Topbar title={tr("subjectAccess.title")} subtitle={tr("subjectAccess.subtitle")} />
      <div className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
        {notServed && <p className="text-sm text-ink-muted">{tr("subjectAccess.notServed")}</p>}
        {error !== null && <p className="text-sm text-red-700">{error}</p>}
        {message !== null && <p className="text-sm text-green-800">{message}</p>}
        {list === null && !notServed && error === null && (
          <p className="text-sm text-ink-muted">{tr("subjectAccess.loading")}</p>
        )}
        {list !== null && (
          <>
            <div className="space-y-3 rounded-xl border border-line bg-white p-4">
              <div className="text-sm font-semibold text-ink">
                {tr("subjectAccess.submitTitle")}
              </div>
              <p className="text-sm text-ink-muted">{tr("subjectAccess.submitHelp")}</p>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block text-sm">
                  <span className="block font-medium text-ink">{tr("subjectAccess.right")}</span>
                  <select
                    className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                    value={right}
                    onChange={(ev) =>
                      setRight(
                        ev.target.value === "portability"
                          ? "portability"
                          : ev.target.value === "erasure"
                            ? "erasure"
                            : "access",
                      )
                    }
                  >
                    <option value="access">{tr("subjectAccess.rightAccess")}</option>
                    <option value="portability">{tr("subjectAccess.rightPortability")}</option>
                    <option value="erasure">{tr("subjectAccess.rightErasure")}</option>
                  </select>
                </label>
                <label className="block text-sm">
                  <span className="block font-medium text-ink">
                    {tr("subjectAccess.identifiedBy")}
                  </span>
                  <select
                    dir="ltr"
                    className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                    value={identifier}
                    onChange={(ev) => setIdentifier(ev.target.value)}
                  >
                    {list.identifiers.map((i) => (
                      <option key={`${i.entity}.${i.field}`} value={`${i.entity}.${i.field}`}>
                        {`${i.entity}.${i.field}`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm">
                  <span className="block font-medium text-ink">{tr("subjectAccess.value")}</span>
                  <input
                    dir="ltr"
                    className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                    value={value}
                    maxLength={1024}
                    onChange={(ev) => setValue(ev.target.value)}
                  />
                </label>
              </div>
              <label className="block text-sm">
                <span className="block font-medium text-ink">{tr("subjectAccess.notes")}</span>
                <input
                  className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={notes}
                  maxLength={2000}
                  onChange={(ev) => setNotes(ev.target.value)}
                />
              </label>
              <label className="block text-sm">
                <span className="block font-medium text-ink">
                  {tr("subjectAccess.contactEmail")}
                </span>
                <input
                  type="email"
                  dir="ltr"
                  className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={contactEmail}
                  maxLength={200}
                  onChange={(ev) => setContactEmail(ev.target.value)}
                />
                <span className="mt-1 block text-xs text-ink-muted">
                  {tr("subjectAccess.contactEmailHelp")}
                </span>
              </label>
              {list.identifiers.length === 0 && (
                <p className="text-sm text-ink-muted">{tr("subjectAccess.noIdentifiers")}</p>
              )}
              <button
                type="button"
                disabled={busy || identifier === "" || value.trim() === ""}
                className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                onClick={submit}
              >
                {tr("subjectAccess.submit")}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="text-sm">
                <span className="me-2 font-medium text-ink">{tr("subjectAccess.show")}</span>
                <select
                  className="rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={filter}
                  onChange={(ev) => setFilter(ev.target.value)}
                >
                  <option value="unanswered">{tr("subjectAccess.filterUnanswered")}</option>
                  <option value="">{tr("subjectAccess.filterAll")}</option>
                </select>
              </label>
              <span className="text-xs text-ink-muted">
                {tr("subjectAccess.warningDays", { days: String(list.warningDays) })}
              </span>
            </div>
            {list.unreadable > 0 && (
              <p className="text-sm text-red-700">
                {tr("subjectAccess.unreadable", { count: String(list.unreadable) })}
              </p>
            )}
            {list.data.length === 0 && (
              <p className="text-sm text-ink-muted">{tr("subjectAccess.none")}</p>
            )}
            {list.data.map((r) => (
              <RequestCard key={r.id} r={r} identifiers={list.identifiers} onChanged={changed} />
            ))}
            <ErasureSchedulePanel />
            <RetentionPeriodsPanel />
          </>
        )}
      </div>
    </div>
  );
}
