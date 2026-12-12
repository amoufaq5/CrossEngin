"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";

import { Badge } from "@/components/Badge";
import { Topbar } from "@/components/Topbar";
import { formatCell, titleCase } from "@/lib/format";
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
            ? "This deployment does not serve the incident routes (--incident-role)."
            : `Could not load incidents: ${requestFailureSentence(e)}`,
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
      if (generation.current === mine) setError(`Could not load more: ${requestFailureSentence(e)}`);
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
      <Topbar title="Incidents" subtitle="Declared incidents across every tenant" />
      <div className="px-8 py-6">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <select className="field w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s === "all" ? "All statuses" : titleCase(s)}
              </option>
            ))}
          </select>
          <select className="field w-auto" value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Severity">
            {SEVERITY_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s === "all" ? "All severities" : s}
              </option>
            ))}
          </select>
          <button
            onClick={() => setFormOpen((o) => !o)}
            className="ml-auto rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700"
          >
            Declare incident
          </button>
        </div>

        {formOpen && (
          <div className="mb-5 rounded-xl border border-line bg-white p-6">
            <h2 className="text-sm font-bold tracking-tight text-ink">Declare an incident</h2>
            <p className="mt-1 text-sm text-ink-muted">
              You are recorded as its declarer. An escalator declares its own incidents; this is for one a person
              noticed.
            </p>
            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="label" htmlFor="incident-title">Title</label>
                <input id="incident-title" className="field" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div>
                <label className="label" htmlFor="incident-severity">Severity</label>
                <select id="incident-severity" className="field" value={newSeverity} onChange={(e) => setNewSeverity(e.target.value as Severity)}>
                  {SEVERITIES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="incident-category">Category</label>
                <select id="incident-category" className="field" value={category} onChange={(e) => setCategory(e.target.value)}>
                  {INCIDENT_CATEGORIES.map((c) => (
                    <option key={c} value={c}>{titleCase(c)}</option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <label className="label" htmlFor="incident-detail">What is happening</label>
                <textarea id="incident-detail" className="field" rows={3} maxLength={5000} value={detail} onChange={(e) => setDetail(e.target.value)} />
              </div>
            </div>
            {formError && <p className="mt-3 text-sm text-brand-700">{formError}</p>}
            <div className="mt-4">
              <button
                onClick={() => void submit()}
                disabled={submitting || title.trim() === "" || detail.trim() === ""}
                className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {submitting ? "Declaring…" : "Declare"}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">{error}</div>
        )}
        {unreadable.length > 0 && (
          // Never dropped from the page: a row the contract refuses is an incident somebody edited into a state
          // it forbids, which is exactly one an operator needs to know about.
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {unreadable.length} incident record(s) could not be read:{" "}
            {unreadable.map((u) => u.identity ?? "(no id)").join(", ")}. Each is a row edited into a state the
            incident contract forbids.
          </div>
        )}

        <div className="overflow-hidden rounded-xl border border-line bg-white">
          <table className="w-full text-sm">
            <thead className="bg-surface-soft text-left text-xs uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2">Incident</th>
                <th className="px-4 py-2">Severity</th>
                <th className="px-4 py-2">Status</th>
                <th className="px-4 py-2">Declared</th>
                <th className="px-4 py-2">Communicated</th>
              </tr>
            </thead>
            <tbody>
              {busy && rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-ink-muted">Loading…</td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-ink-muted">No incidents match.</td>
                </tr>
              ) : (
                rows.map(({ incident }) => (
                  <tr key={incident.id} className="border-t border-line">
                    <td className="px-4 py-2">
                      <Link href={`/platform/incidents/${encodeURIComponent(incident.id)}`} className="font-medium text-ink hover:underline">
                        {incident.id}
                      </Link>
                      <div className="text-xs text-ink-muted">{incident.title}</div>
                    </td>
                    <td className="px-4 py-2 font-mono text-xs">{incident.severity}</td>
                    <td className="px-4 py-2"><Badge value={incident.status} /></td>
                    <td className="px-4 py-2 text-ink-muted">{formatCell(incident.declaredAt, "date")}</td>
                    <td className="px-4 py-2 text-ink-muted">{incident.externalCommunication === null ? "—" : "Attested"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {nextCursor !== null && (
          <div className="mt-4">
            <button onClick={() => void loadMore()} className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft">
              Load more
            </button>
          </div>
        )}
      </div>
    </>
  );
}
