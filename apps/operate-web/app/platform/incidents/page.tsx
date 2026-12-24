"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";

import { Badge } from "@/components/Badge";
import { Topbar } from "@/components/Topbar";
import { formatCell } from "@/lib/format";
import {
  declareIncident,
  INCIDENT_CATEGORIES,
  INCIDENT_STATUSES,
  incidentFailureSentence,
  listIncidents,
  SEVERITIES,
  type Severity,
  type StoredIncident,
  type UnreadableRow,
} from "@/lib/incidents";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { codeLabel, tr, trn } from "@/lib/i18n";

const PAGE_LIMIT = 50;

/** Derived from the vocabularies, which `incidents.test.ts` compares against the server's. */
const STATUS_FILTERS = ["all", ...INCIDENT_STATUSES] as const;
const SEVERITY_FILTERS = ["all", ...SEVERITIES] as const;

export default function PlatformIncidentsPage(): ReactElement {
  const [rows, setRows] = useState<ReadonlyArray<StoredIncident>>([]);
  const [unreadable, setUnreadable] = useState<ReadonlyArray<UnreadableRow>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("all");
  const [severity, setSeverity] = useState<string>("all");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [newSeverity, setNewSeverity] = useState<Severity>("sev3");
  const [category, setCategory] = useState<string>(INCIDENT_CATEGORIES[0]);
  const [detail, setDetail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Which query the rows on screen answer: a "Load more" in flight when the filter changes must not
  // append the previous query's rows to the new one (the users page's reason, ADR-0365).
  const generation = useRef(0);

  const load = useCallback(() => {
    const mine = ++generation.current;
    setBusy(true);
    setError(null);
    setNextCursor(null);
    listIncidents({ status, severity, limit: PAGE_LIMIT })
      .then((page) => {
        if (generation.current !== mine) return;
        setRows(page.data);
        setUnreadable(page.unreadable);
        setNextCursor(page.nextCursor);
      })
      .catch((e: unknown) => {
        if (generation.current !== mine) return;
        const failure = classifyRequestFailure(e);
        setError(
          failure.kind === "not_served"
            ? tr("common.deploymentDoesNotServeIncident")
            : tr("platformIncidents.couldNotLoadIncidents", { v0: requestFailureSentence(e) }),
        );
      })
      .finally(() => {
        if (generation.current === mine) setBusy(false);
      });
  }, [status, severity]);

  useEffect(() => load(), [load]);

  async function loadMore(): Promise<void> {
    if (nextCursor === null) return;
    const mine = generation.current;
    try {
      const page = await listIncidents({ status, severity, limit: PAGE_LIMIT, cursor: nextCursor });
      if (generation.current !== mine) return;
      setRows((r) => [...r, ...page.data]);
      setUnreadable((u) => [...u, ...page.unreadable]);
      setNextCursor(page.nextCursor);
    } catch (e: unknown) {
      if (generation.current === mine)
        setError(tr("platformIncidents.couldNotLoadMore", { v0: requestFailureSentence(e) }));
    }
  }

  async function submit(): Promise<void> {
    setSubmitting(true);
    setFormError(null);
    try {
      const created = await declareIncident({ title, severity: newSeverity, category, detail });
      window.location.assign(`/platform/incidents/${encodeURIComponent(created.incident.id)}`);
    } catch (e: unknown) {
      setFormError(incidentFailureSentence(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <Topbar
        title={tr("common.incidents")}
        subtitle={tr("platformIncidents.declaredIncidentsAcrossEveryTenant")}
      />
      <div className="px-8 py-6">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <select
            className="field w-auto"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label={tr("common.status")}
          >
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s === "all" ? tr("platformIncidents.allStatuses") : codeLabel(s)}
              </option>
            ))}
          </select>
          <select
            className="field w-auto"
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
            aria-label={tr("common.severity")}
          >
            {SEVERITY_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s === "all" ? tr("platformIncidents.allSeverities") : s}
              </option>
            ))}
          </select>
          <button
            onClick={() => setFormOpen((o) => !o)}
            className="ms-auto rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700"
          >
            {tr("platformIncidents.declareIncident")}
          </button>
        </div>

        {formOpen && (
          <div className="mb-5 rounded-xl border border-line bg-white p-6">
            <h2 className="text-sm font-bold tracking-tight text-ink">
              {tr("platformIncidents.declareIncident2")}
            </h2>
            <p className="mt-1 text-sm text-ink-muted">
              {tr("platformIncidents.youRecordedItsDeclarerEscalator")}
            </p>
            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="label" htmlFor="incident-title">
                  {tr("common.title")}
                </label>
                <input
                  id="incident-title"
                  className="field"
                  maxLength={200}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              <div>
                <label className="label" htmlFor="incident-severity">
                  {tr("common.severity")}
                </label>
                <select
                  id="incident-severity"
                  className="field"
                  value={newSeverity}
                  onChange={(e) => setNewSeverity(e.target.value as Severity)}
                >
                  {SEVERITIES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="incident-category">
                  {tr("platformIncidents.category")}
                </label>
                <select
                  id="incident-category"
                  className="field"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  {INCIDENT_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {codeLabel(c)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <label className="label" htmlFor="incident-detail">
                  {tr("platformIncidents.whatHappening")}
                </label>
                <textarea
                  id="incident-detail"
                  className="field"
                  rows={3}
                  maxLength={5000}
                  value={detail}
                  onChange={(e) => setDetail(e.target.value)}
                />
              </div>
            </div>
            {formError && <p className="mt-3 text-sm text-brand-700">{formError}</p>}
            <div className="mt-4">
              <button
                onClick={() => void submit()}
                disabled={submitting || title.trim() === "" || detail.trim() === ""}
                className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {submitting ? tr("platformIncidents.declaring") : tr("platformIncidents.declare")}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {unreadable.length > 0 && (
          // Never dropped from the page: a row the contract refuses is an incident somebody edited into a state
          // it forbids, which is exactly one an operator needs to know about.
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {trn("platformIncidents.incidentRecordSCouldNot", {
              length: unreadable.length,
              v0: unreadable.map((u) => u.identity ?? tr("platformIncidents.noId")).join(", "),
            })}
          </div>
        )}

        <div className="overflow-hidden rounded-xl border border-line bg-white">
          <table className="w-full text-sm">
            <thead className="bg-surface-soft text-start text-xs uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2">{tr("common.incident")}</th>
                <th className="px-4 py-2">{tr("common.severity")}</th>
                <th className="px-4 py-2">{tr("common.status")}</th>
                <th className="px-4 py-2">{tr("platformIncidents.declared")}</th>
                <th className="px-4 py-2">{tr("platformIncidents.communicated")}</th>
              </tr>
            </thead>
            <tbody>
              {busy && rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-ink-muted">
                    {tr("common.loading")}
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-ink-muted">
                    {tr("platformIncidents.noIncidentsMatch")}
                  </td>
                </tr>
              ) : (
                rows.map(({ incident }) => (
                  <tr key={incident.id} className="border-t border-line">
                    <td className="px-4 py-2">
                      <Link
                        href={`/platform/incidents/${encodeURIComponent(incident.id)}`}
                        className="font-medium text-ink hover:underline"
                      >
                        {incident.id}
                      </Link>
                      <div className="text-xs text-ink-muted">{incident.title}</div>
                    </td>
                    <td className="px-4 py-2 font-mono text-xs">{incident.severity}</td>
                    <td className="px-4 py-2">
                      <Badge value={incident.status} />
                    </td>
                    <td className="px-4 py-2 text-ink-muted">
                      {formatCell(incident.declaredAt, "date")}
                    </td>
                    <td className="px-4 py-2 text-ink-muted">
                      {incident.externalCommunication === null ? "—" : tr("common.attested")}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {nextCursor !== null && (
          <div className="mt-4">
            <button
              onClick={() => void loadMore()}
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft"
            >
              {tr("common.loadMore")}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
