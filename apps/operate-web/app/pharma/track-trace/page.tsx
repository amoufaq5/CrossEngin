"use client";

// Drug track-and-trace reporting (ADR-0543): which authorities this workspace reports to, what is
// waiting, and what each authority said. Reads `/v1/pharma/track-trace` as the signed-in person; the
// one write is queueing a rejected or dead report again, which the server records before it lands.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { formatCell } from "@/lib/format";
import { localizeDigits, tr } from "@/lib/i18n";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import {
  authorityLabel,
  eventKindLabel,
  LOGISTIC_UNIT_SLUG,
  logisticUnitLevelLabel,
  logisticUnitOriginLabel,
  logisticUnits,
  logisticUnitStateLabel,
  orderLogisticUnits,
  needsAttention,
  requeueTrackTraceEvent,
  statusLabel,
  statusSentence,
  TRACK_TRACE_STATUSES,
  trackTraceEvents,
  trackTraceSummary,
  type TrackTraceAuthoritySummary,
  type TrackTraceEventView,
  type TrackTraceStatus,
} from "@/lib/track-trace";

type Filter = TrackTraceStatus | "attention" | null;

const n = (value: number): string => localizeDigits(String(value));

export default function TrackTracePage() {
  const [summary, setSummary] = useState<readonly TrackTraceAuthoritySummary[] | null>(null);
  const [events, setEvents] = useState<readonly TrackTraceEventView[] | null>(null);
  const [filter, setFilter] = useState<Filter>("attention");
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [queued, setQueued] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);
  const [units, setUnits] = useState<{
    rows: ReturnType<typeof orderLogisticUnits>;
    complete: boolean;
  } | null>(null);

  const load = useCallback(async (f: Filter) => {
    setError(null);
    setForbidden(false);
    try {
      const [s, e] = await Promise.all([
        trackTraceSummary(),
        trackTraceEvents(f === "attention" ? null : f),
      ]);
      setSummary(s.authorities);
      setEvents(f === "attention" ? needsAttention(e.data) : e.data);
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      if (failure.kind === "role_refused") setForbidden(true);
      else if (failure.kind === "not_served") setError(tr("trackTrace.notServed"));
      else setError(requestFailureSentence(e));
    }
  }, []);

  useEffect(() => {
    void load(filter);
  }, [load, filter]);

  // The cases and pallets (ADR-0549): a manifest without them answers 404, and the section is left out.
  useEffect(() => {
    logisticUnits()
      .then((l) => setUnits({ rows: orderLogisticUnits(l.records), complete: l.complete }))
      .catch(() => setUnits(null));
  }, []);

  async function sendAgain(eventId: string): Promise<void> {
    setActing(eventId);
    setRefusal(null);
    setQueued(null);
    try {
      await requeueTrackTraceEvent(eventId);
      setQueued(eventId);
      await load(filter);
    } catch (e: unknown) {
      setRefusal({ err: e, operation: `POST /v1/pharma/track-trace/events/${eventId}/requeue` });
    } finally {
      setActing(null);
    }
  }

  const filters: ReadonlyArray<{ key: Filter; label: string }> = [
    { key: "attention", label: tr("trackTrace.needsAttention") },
    ...TRACK_TRACE_STATUSES.map((s) => ({ key: s as Filter, label: statusLabel(s) })),
    { key: null, label: tr("trackTrace.filterAll") },
  ];

  return (
    <>
      <Topbar title={tr("trackTrace.title")} subtitle={tr("trackTrace.subtitle")} />
      <div className="px-8 py-6">
        <p className="mb-2 text-sm">
          <Link className="text-brand-700 underline" href="/pharma">
            {tr("trackTrace.back")}
          </Link>
        </p>
        <p className="mb-3 max-w-3xl text-sm text-ink-muted">{tr("trackTrace.intro")}</p>
        <div className="mb-6 max-w-3xl rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {tr("trackTrace.unverified")}
        </div>

        {forbidden && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("trackTrace.noAccess")}
          </div>
        )}
        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {refusal && (
          <div className="mb-4">
            <RefusalNotice error={refusal.err} operation={refusal.operation} />
          </div>
        )}
        {queued && (
          <div className="mb-4 rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm">
            {tr("trackTrace.queued")}
          </div>
        )}

        {summary && (
          <div className="mb-8 grid gap-4 md:grid-cols-3">
            {summary.map((a) => (
              <div key={a.authority} className="rounded-xl border border-line p-4">
                <div className="font-semibold">{authorityLabel(a.authority)}</div>
                <div className="mb-2 text-xs text-ink-faint">
                  {a.specification === "published"
                    ? tr("trackTrace.specPublished")
                    : tr("trackTrace.specUnpublished")}
                </div>
                <p className="mb-2 text-sm text-ink-muted">
                  {a.connection === null
                    ? tr("trackTrace.notConnected")
                    : a.connection.status === "disabled"
                      ? tr("trackTrace.disabled")
                      : tr("trackTrace.connected", {
                          environment: a.connection.environment,
                          gln: a.connection.senderGln,
                          host: a.connection.endpointHost,
                        })}
                </p>
                <p className="text-sm">
                  {tr("trackTrace.counts", {
                    pending: n(a.counts.pending),
                    accepted: n(a.counts.accepted),
                    rejected: n(a.counts.rejected),
                    dead: n(a.counts.dead),
                  })}
                </p>
              </div>
            ))}
          </div>
        )}

        <div className="mb-4 flex flex-wrap gap-2">
          {filters.map((f) => (
            <button
              key={f.key ?? "all"}
              type="button"
              onClick={() => setFilter(f.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
                filter === f.key
                  ? "bg-brand-50 text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {events && events.length === 0 && (
          <p className="text-sm text-ink-muted">{tr("trackTrace.none")}</p>
        )}
        {events && events.length > 0 && (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
                <th className="py-2 text-start">{tr("trackTrace.when")}</th>
                <th className="py-2 text-start">{tr("trackTrace.authority")}</th>
                <th className="py-2 text-start">{tr("trackTrace.what")}</th>
                <th className="py-2 text-start">{tr("trackTrace.document")}</th>
                <th className="py-2 text-end">{tr("trackTrace.packs")}</th>
                <th className="py-2 text-start">{tr("trackTrace.status")}</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.eventId} className="border-b border-line align-top">
                  <td className="py-2">{formatCell(e.occurredAt, "datetime")}</td>
                  <td className="py-2">{authorityLabel(e.authority)}</td>
                  <td className="py-2">{eventKindLabel(e.eventKind)}</td>
                  <td className="py-2 text-ink-muted">{e.sourceEntity}</td>
                  <td className="py-2 text-end">{n(e.packCount)}</td>
                  <td className="py-2">
                    <div className="font-medium">{statusLabel(e.status)}</div>
                    <div className="text-xs text-ink-muted">{statusSentence(e)}</div>
                    {e.nextAttemptAt !== null && (
                      <div className="text-xs text-ink-faint">
                        {tr("trackTrace.nextAttempt", {
                          when: formatCell(e.nextAttemptAt, "datetime"),
                        })}
                      </div>
                    )}
                    {e.authorityReference !== null && (
                      <div className="text-xs text-ink-faint">
                        {tr("trackTrace.reference")}: <bdi>{e.authorityReference}</bdi>
                      </div>
                    )}
                    {e.messages.length > 0 && (
                      <ul className="mt-1 text-xs text-ink-muted">
                        {e.messages.map((m, i) => (
                          <li key={i}>
                            <bdi>{m.code}</bdi>: <bdi>{m.message}</bdi>
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="py-2 text-end">
                    {e.requeueable && (
                      <button
                        type="button"
                        disabled={acting !== null}
                        onClick={() => void sendAgain(e.eventId)}
                        className="rounded-lg border border-line px-3 py-1 text-sm hover:bg-surface-soft disabled:opacity-50"
                      >
                        {tr("trackTrace.sendAgain")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {units && (
          <section className="mt-10">
            <h2 className="mb-2 text-lg font-semibold">{tr("trackTrace.unitsTitle")}</h2>
            <p className="mb-2 max-w-3xl text-sm text-ink-muted">{tr("trackTrace.unitsIntro")}</p>
            <p className="mb-4 max-w-3xl text-sm text-ink-muted">
              {tr("trackTrace.unitsAggregation")}
            </p>
            {units.rows.length === 0 && (
              <p className="text-sm text-ink-muted">{tr("trackTrace.unitsNone")}</p>
            )}
            {!units.complete && (
              <p className="mb-2 text-sm text-ink-muted">
                {tr("trackTrace.unitsIncomplete", { count: n(units.rows.length) })}
              </p>
            )}
            {units.rows.length > 0 && (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
                    <th className="py-2 text-start">{tr("trackTrace.unitSscc")}</th>
                    <th className="py-2 text-start">{tr("trackTrace.unitLevel")}</th>
                    <th className="py-2 text-start">{tr("trackTrace.unitOn")}</th>
                    <th className="py-2 text-start">{tr("trackTrace.unitOrigin")}</th>
                    <th className="py-2 text-start">{tr("trackTrace.unitState")}</th>
                  </tr>
                </thead>
                <tbody>
                  {units.rows.map((u) => (
                    <tr key={u.id} className="border-b border-line">
                      <td className="py-2">
                        <Link
                          className="text-brand-700 underline"
                          href={`/e/${LOGISTIC_UNIT_SLUG}/${encodeURIComponent(u.id)}`}
                        >
                          <bdi>{u.sscc}</bdi>
                        </Link>
                      </td>
                      <td className="py-2">{logisticUnitLevelLabel(u.level)}</td>
                      <td className="py-2 text-ink-muted">
                        {u.parentSscc === null ? "" : <bdi>{u.parentSscc}</bdi>}
                      </td>
                      <td className="py-2">{logisticUnitOriginLabel(u.origin)}</td>
                      <td className="py-2">{logisticUnitStateLabel(u.state)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="mt-2 text-sm">
              <Link className="text-brand-700 underline" href={`/e/${LOGISTIC_UNIT_SLUG}`}>
                {tr("trackTrace.unitsAll")}
              </Link>
            </p>
          </section>
        )}
      </div>
    </>
  );
}
