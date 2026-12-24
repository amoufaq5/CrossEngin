"use client";

// Pharmacovigilance (ADR-0544): the open safety cases with their nearest reporting deadline, and the
// planned submissions that are still due, each with its ICH E2B(R3) export. Every read and every
// button goes through the ordinary entity routes as the signed-in person, so the four-eyes rule on
// approval and the late-reason rule on a submission are the server's answers, shown through the
// refusal catalog. The deadlines are the server's too: a planned submission carries the `due_on` the
// server stamped from day zero, the case's seriousness and its recipient.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { runTransition } from "@/lib/api";
import { formatCell } from "@/lib/format";
import { tr, type MessageKey } from "@/lib/i18n";
import { listAll, PHARMA_PAGE_READ_CEILING, type BoundedList } from "@/lib/pharma";
import {
  caseActions,
  caseKindLabel,
  deadlineCounts,
  deadlineStanding,
  icsrExportPath,
  LIVE_SUBMISSION_STATE,
  openCaseRows,
  SAFETY_CASE_SLUG,
  SAFETY_SUBMISSION_SLUG,
  standingLabel,
  type DeadlineStanding,
} from "@/lib/pharmacovigilance";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

type Tab = "cases" | "submissions";

const TABS: ReadonlyArray<{ key: Tab; labelKey: MessageKey }> = [
  { key: "cases", labelKey: "pharmacovigilance.tabCases" },
  { key: "submissions", labelKey: "pharmacovigilance.tabSubmissions" },
];

const ACTION_LABEL = {
  triage: "pharmacovigilance.actionTriage",
  approve: "pharmacovigilance.actionApprove",
  record_submission: "pharmacovigilance.actionRecordSubmission",
} as const satisfies Readonly<Record<string, MessageKey>>;

const STANDING_CLASS: Readonly<Record<DeadlineStanding, string>> = {
  overdue: "text-brand-700 font-semibold",
  due_soon: "text-amber-800 font-semibold",
  pending: "text-ink-muted",
};

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function str(r: Record<string, unknown>, k: string): string {
  const v = r[k];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

export default function PharmacovigilancePage() {
  const [tab, setTab] = useState<Tab>("cases");
  const [cases, setCases] = useState<BoundedList | null>(null);
  const [submissions, setSubmissions] = useState<BoundedList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  useEffect(() => {
    // A deadline notice links here with `?case=<id>`; read after mount so nothing is prerendered on it.
    const id = new URLSearchParams(window.location.search).get("case");
    if (id !== null && id !== "") setHighlight(id);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    setForbidden(false);
    try {
      const [c, s] = await Promise.all([
        listAll(SAFETY_CASE_SLUG, ""),
        listAll(SAFETY_SUBMISSION_SLUG, ""),
      ]);
      setCases(c);
      setSubmissions(s);
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      if (failure.kind === "role_refused") setForbidden(true);
      else if (failure.kind === "not_served") setError(tr("pharmacovigilance.packNotHeld"));
      else setError(requestFailureSentence(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(slug: string, id: string, transition: string): Promise<void> {
    setActing(`${id}:${transition}`);
    setRefusal(null);
    try {
      await runTransition(slug, id, transition);
      await load();
    } catch (e: unknown) {
      setRefusal({ err: e, operation: `POST /v1/${slug}/${id}/${transition}` });
    } finally {
      setActing(null);
    }
  }

  const day = today();
  const incomplete = [cases, submissions].some((x) => x !== null && !x.complete);
  const rows =
    cases !== null && submissions !== null
      ? openCaseRows(cases.records, submissions.records, day)
      : [];
  const counts = deadlineCounts(rows);
  const caseNumber = new Map(rows.map((r) => [r.id, r.caseNumber]));

  return (
    <>
      <Topbar title={tr("pharmacovigilance.title")} subtitle={tr("pharmacovigilance.subtitle")} />
      <div className="px-8 py-6">
        <div className="mb-6 flex flex-wrap items-center gap-2">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
                tab === t.key
                  ? "bg-brand-50 text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft"
              }`}
            >
              {tr(t.labelKey)}
            </button>
          ))}
          <span className="flex-1" />
          <Link className="text-sm text-brand-700 underline" href={`/e/${SAFETY_CASE_SLUG}`}>
            {tr("pharmacovigilance.allCases")}
          </Link>
        </div>

        {forbidden && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("pharmacovigilance.noAccess")}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {incomplete && (
          <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {tr("pharmacovigilance.partial", { count: PHARMA_PAGE_READ_CEILING })}
          </div>
        )}
        {refusal && (
          <div className="mb-4">
            <RefusalNotice error={refusal.err} operation={refusal.operation} />
          </div>
        )}
        {highlight !== null && (
          <p className="mb-3 text-xs text-ink-faint">{tr("pharmacovigilance.highlighted")}</p>
        )}

        {cases !== null && submissions !== null && (
          <p className="mb-2 text-sm">
            {tr("pharmacovigilance.summary", {
              overdue: counts.overdue,
              dueSoon: counts.dueSoon,
              unplanned: counts.unplanned,
            })}
          </p>
        )}
        <p className="mb-4 text-sm text-ink-muted">{tr("pharmacovigilance.intro")}</p>

        {tab === "cases" &&
          cases !== null &&
          submissions !== null &&
          (rows.length === 0 ? (
            <p className="text-sm text-ink-muted">{tr("pharmacovigilance.noOpenCase")}</p>
          ) : (
            <div>
              <p className="mb-3 text-xs text-ink-faint">{tr("pharmacovigilance.fourEyes")}</p>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
                    <th className="py-2 text-start">{tr("pharmacovigilance.case")}</th>
                    <th className="py-2 text-start">{tr("pharmacovigilance.kind")}</th>
                    <th className="py-2 text-start">{tr("pharmacovigilance.dayZero")}</th>
                    <th className="py-2 text-start">{tr("pharmacovigilance.serious")}</th>
                    <th className="py-2 text-start">{tr("pharmacovigilance.state")}</th>
                    <th className="py-2 text-start">{tr("pharmacovigilance.nextDeadline")}</th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr
                      key={r.id}
                      className={`border-b border-line ${highlight === r.id ? "bg-brand-50" : ""}`}
                    >
                      <td className="py-2">
                        <Link
                          className="text-brand-700 underline"
                          href={`/e/${SAFETY_CASE_SLUG}/${encodeURIComponent(r.id)}`}
                        >
                          {r.caseNumber}
                        </Link>
                      </td>
                      <td className="py-2">{caseKindLabel(r.caseKind)}</td>
                      <td className="py-2">
                        {r.dayZero === null ? "" : formatCell(r.dayZero, "date")}
                      </td>
                      <td className="py-2">
                        {r.serious ? tr("pharmacovigilance.yes") : tr("pharmacovigilance.no")}
                      </td>
                      <td className="py-2 text-ink-muted">{r.state}</td>
                      <td className="py-2">
                        {r.nextDueOn === null || r.standing === null ? (
                          <span className="text-ink-muted">
                            {tr("pharmacovigilance.nothingPlanned")}
                          </span>
                        ) : (
                          <span className={STANDING_CLASS[r.standing]}>
                            {formatCell(r.nextDueOn, "date")} · {standingLabel(r.standing)}
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-end">
                        {caseActions(r.state).map((a) => (
                          <button
                            key={a}
                            type="button"
                            disabled={acting !== null}
                            onClick={() => void act(SAFETY_CASE_SLUG, r.id, a)}
                            className="rounded-lg border border-line px-3 py-1 text-sm hover:bg-surface-soft disabled:opacity-50"
                          >
                            {tr(ACTION_LABEL[a])}
                          </button>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

        {tab === "submissions" && submissions !== null && (
          <SubmissionsTab
            submissions={submissions.records}
            caseNumber={caseNumber}
            day={day}
            acting={acting}
            highlight={highlight}
            onSubmit={(id) => void act(SAFETY_SUBMISSION_SLUG, id, "submit")}
          />
        )}
      </div>
    </>
  );
}

function SubmissionsTab({
  submissions,
  caseNumber,
  day,
  acting,
  highlight,
  onSubmit,
}: {
  submissions: ReadonlyArray<Record<string, unknown>>;
  caseNumber: ReadonlyMap<string, string>;
  day: string;
  acting: string | null;
  highlight: string | null;
  onSubmit: (id: string) => void;
}) {
  const due = submissions
    .filter((s) => s["state"] === LIVE_SUBMISSION_STATE)
    .sort((a, b) => str(a, "due_on").localeCompare(str(b, "due_on")));
  if (due.length === 0)
    return <p className="text-sm text-ink-muted">{tr("pharmacovigilance.noDueSubmission")}</p>;
  return (
    <div>
      <p className="mb-3 text-xs text-ink-faint">{tr("pharmacovigilance.submitHint")}</p>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-faint">
            <th className="py-2 text-start">{tr("pharmacovigilance.case")}</th>
            <th className="py-2 text-start">{tr("pharmacovigilance.recipient")}</th>
            <th className="py-2 text-start">{tr("pharmacovigilance.dueOn")}</th>
            <th className="py-2 text-start">{tr("pharmacovigilance.basis")}</th>
            <th className="py-2" />
          </tr>
        </thead>
        <tbody>
          {due.map((s) => {
            const id = str(s, "id");
            const caseId = str(s, "case_id");
            const dueOn = str(s, "due_on").slice(0, 10);
            const standing = dueOn === "" ? null : deadlineStanding(dueOn, day);
            const recipient =
              str(s, "recipient_kind") === "authority"
                ? str(s, "authority").toUpperCase()
                : `${tr("pharmacovigilance.mah")}: ${str(s, "mah_name")}`;
            return (
              <tr
                key={id}
                className={`border-b border-line ${highlight === caseId ? "bg-brand-50" : ""}`}
              >
                <td className="py-2">
                  <Link
                    className="text-brand-700 underline"
                    href={`/e/${SAFETY_SUBMISSION_SLUG}/${encodeURIComponent(id)}`}
                  >
                    {caseNumber.get(caseId) ?? caseId}
                  </Link>
                </td>
                <td className="py-2">{recipient}</td>
                <td className="py-2">
                  {standing === null ? (
                    ""
                  ) : (
                    <span className={STANDING_CLASS[standing]}>
                      {formatCell(dueOn, "date")} · {standingLabel(standing)}
                    </span>
                  )}
                </td>
                <td className="py-2 text-xs text-ink-muted">{str(s, "deadline_basis")}</td>
                <td className="py-2 text-end">
                  <a className="me-3 text-sm text-brand-700 underline" href={icsrExportPath(id)}>
                    {tr("pharmacovigilance.export")}
                  </a>
                  <button
                    type="button"
                    disabled={acting !== null}
                    onClick={() => onSubmit(id)}
                    className="rounded-lg border border-line px-3 py-1 text-sm hover:bg-surface-soft disabled:opacity-50"
                  >
                    {tr("pharmacovigilance.markSubmitted")}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
