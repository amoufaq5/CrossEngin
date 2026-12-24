"use client";

// A saved report's schedule and what its runs left (ADR-0582). The owner edits the schedule and sees
// every run; everybody sees the results that were sent to them. The server decides who may be a
// recipient, what each person's result shows, and whether a stored result may still be opened, and
// this panel shows its refusals as they were answered.

import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { localizeDigits, tr, uiIntlTag } from "@/lib/i18n";
import {
  FREQUENCIES,
  browserTimeZone,
  deleteSchedule,
  deliveryCsvHref,
  getSchedule,
  openDelivery,
  parseCsv,
  runHistory,
  runScheduleNow,
  saveSchedule,
  scheduleCandidates,
  type DeliveryView,
  type Frequency,
  type OpenedDelivery,
  type ReportRunView,
  type ReportSchedule,
  type ScheduleCandidate,
} from "@/lib/report-schedules";

const inputClass = "rounded border border-line bg-white px-2 py-1 text-sm";
const SUNDAY = Date.UTC(2026, 0, 4);

function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(uiIntlTag(), { dateStyle: "medium", timeStyle: "short" });
}

function weekdayName(day: number): string {
  return new Date(SUNDAY + day * 86_400_000).toLocaleDateString(uiIntlTag(), {
    weekday: "long",
    timeZone: "UTC",
  });
}

function frequencyLabel(f: Frequency): string {
  switch (f) {
    case "daily":
      return tr("reportSchedule.frequency.daily");
    case "weekly":
      return tr("reportSchedule.frequency.weekly");
    case "monthly":
      return tr("reportSchedule.frequency.monthly");
  }
}

function runStatusLabel(s: ReportRunView["status"]): string {
  switch (s) {
    case "running":
      return tr("reportSchedule.status.running");
    case "delivered":
      return tr("reportSchedule.status.delivered");
    case "refused":
      return tr("reportSchedule.status.refused");
    case "failed":
      return tr("reportSchedule.status.failed");
  }
}

function deliveryStatusLabel(s: DeliveryView["status"]): string {
  switch (s) {
    case "delivered":
      return tr("reportSchedule.delivery.delivered");
    case "too_large":
      return tr("reportSchedule.delivery.too_large");
    case "skipped":
      return tr("reportSchedule.delivery.skipped");
  }
}

function candidateName(c: ScheduleCandidate): string {
  return c.displayName !== null && c.displayName.trim() !== ""
    ? `${c.displayName} <${c.email}>`
    : c.email;
}

interface Draft {
  readonly frequency: Frequency;
  readonly weekday: number;
  readonly dayOfMonth: number;
  readonly localTime: string;
  readonly timeZone: string;
  readonly recipients: readonly string[];
  readonly enabled: boolean;
}

function draftOf(s: ReportSchedule | null): Draft {
  if (s === null) {
    return {
      frequency: "daily",
      weekday: 1,
      dayOfMonth: 1,
      localTime: "08:00",
      timeZone: browserTimeZone(),
      recipients: [],
      enabled: true,
    };
  }
  return {
    frequency: s.rule.frequency,
    weekday: s.rule.weekday ?? 1,
    dayOfMonth: s.rule.dayOfMonth ?? 1,
    localTime: s.rule.localTime,
    timeZone: s.rule.timeZone,
    recipients: s.recipients,
    enabled: s.enabled,
  };
}

export function ReportSchedulePanel({ reportId }: { readonly reportId: string }): ReactElement {
  const [isOwner, setIsOwner] = useState(false);
  const [runs, setRuns] = useState<readonly ReportRunView[]>([]);
  const [deliveries, setDeliveries] = useState<readonly DeliveryView[]>([]);
  const [schedule, setSchedule] = useState<ReportSchedule | null>(null);
  const [draft, setDraft] = useState<Draft>(() => draftOf(null));
  const [candidates, setCandidates] = useState<{
    readonly data: readonly ScheduleCandidate[];
    readonly truncated: boolean;
  } | null>(null);
  const [opened, setOpened] = useState<OpenedDelivery | null>(null);
  const [failure, setFailure] = useState<{
    readonly error: unknown;
    readonly operation: string;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async (): Promise<void> => {
    const history = await runHistory(reportId);
    setRuns(history.runs);
    setDeliveries(history.deliveries);
    setIsOwner(history.isOwner);
    if (history.isOwner) {
      const [current, people] = await Promise.all([
        getSchedule(reportId),
        scheduleCandidates(reportId),
      ]);
      setSchedule(current);
      setDraft(draftOf(current));
      setCandidates(people);
    }
  }, [reportId]);

  useEffect(() => {
    let live = true;
    reload().catch((error: unknown) => {
      if (live) setFailure({ error, operation: `GET /v1/report-builder/reports/${reportId}/runs` });
    });
    const wanted = new URLSearchParams(window.location.search).get("delivery");
    if (wanted !== null && wanted !== "") {
      openDelivery(wanted)
        .then((d) => {
          if (live) setOpened(d);
        })
        .catch((error: unknown) => {
          if (live) setFailure({ error, operation: `GET /v1/report-builder/deliveries/${wanted}` });
        });
    }
    return () => {
      live = false;
    };
  }, [reload, reportId]);

  const act = async (operation: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      await fn();
    } catch (error) {
      setFailure({ error, operation });
    } finally {
      setBusy(false);
    }
  };

  const save = (): Promise<void> =>
    act(`PUT /v1/report-builder/reports/${reportId}/schedule`, async () => {
      const next = await saveSchedule(reportId, {
        rule: {
          frequency: draft.frequency,
          weekday: draft.frequency === "weekly" ? draft.weekday : null,
          dayOfMonth: draft.frequency === "monthly" ? draft.dayOfMonth : null,
          localTime: draft.localTime,
          timeZone: draft.timeZone,
        },
        recipients: draft.recipients,
        enabled: draft.enabled,
        ...(schedule !== null ? { expectedVersion: schedule.version } : {}),
      });
      setSchedule(next);
      setDraft(draftOf(next));
      setNotice(tr("reportSchedule.saved"));
    });

  const remove = (): Promise<void> =>
    act(`DELETE /v1/report-builder/reports/${reportId}/schedule`, async () => {
      await deleteSchedule(reportId);
      setSchedule(null);
      setDraft(draftOf(null));
      setNotice(tr("reportSchedule.removed"));
    });

  const runNow = (): Promise<void> =>
    act(`POST /v1/report-builder/reports/${reportId}/schedule/run`, async () => {
      const outcome = await runScheduleNow(reportId);
      setNotice(
        outcome.status === "delivered"
          ? tr("reportSchedule.ranDelivered", {
              delivered: outcome.delivered,
              skipped: outcome.skipped,
            })
          : tr("reportSchedule.ranRefused", { code: outcome.code ?? outcome.status }),
      );
      await reload();
    });

  const show = (id: string): Promise<void> =>
    act(`GET /v1/report-builder/deliveries/${id}`, async () => {
      setOpened(await openDelivery(id));
    });

  const toggleRecipient = (userId: string, on: boolean): void => {
    setDraft((d) => ({
      ...d,
      recipients: on ? [...d.recipients, userId] : d.recipients.filter((r) => r !== userId),
    }));
  };

  const keepUntil = useMemo(() => {
    const last = deliveries
      .map((d) => d.expiresAt)
      .sort()
      .at(-1);
    return last === undefined ? null : when(last);
  }, [deliveries]);

  return (
    <section className="rounded-xl border border-line bg-white p-4">
      <h2 className="mb-1 text-sm font-semibold text-ink">{tr("reportSchedule.title")}</h2>

      {isOwner && (
        <div className="space-y-3">
          <p className="text-xs text-ink-muted">{tr("reportSchedule.intro")}</p>
          {schedule === null && (
            <p className="text-sm text-ink-muted">{tr("reportSchedule.none")}</p>
          )}
          {schedule !== null && !schedule.schedulerRunning && (
            <p className="text-xs text-amber-700">{tr("reportSchedule.schedulerOff")}</p>
          )}
          {schedule !== null && (
            <p className="text-xs text-ink-muted">
              {schedule.nextRunAt !== null
                ? tr("reportSchedule.nextRun", { when: when(schedule.nextRunAt) })
                : tr("reportSchedule.paused")}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col text-xs text-ink-muted">
              {tr("reportSchedule.frequency")}
              <select
                className={inputClass}
                value={draft.frequency}
                onChange={(e) => setDraft({ ...draft, frequency: e.target.value as Frequency })}
              >
                {FREQUENCIES.map((f) => (
                  <option key={f} value={f}>
                    {frequencyLabel(f)}
                  </option>
                ))}
              </select>
            </label>
            {draft.frequency === "weekly" && (
              <label className="flex flex-col text-xs text-ink-muted">
                {tr("reportSchedule.weekday")}
                <select
                  className={inputClass}
                  value={draft.weekday}
                  onChange={(e) => setDraft({ ...draft, weekday: Number(e.target.value) })}
                >
                  {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                    <option key={d} value={d}>
                      {weekdayName(d)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {draft.frequency === "monthly" && (
              <label
                className="flex flex-col text-xs text-ink-muted"
                title={tr("reportSchedule.dayOfMonthHint")}
              >
                {tr("reportSchedule.dayOfMonth")}
                <input
                  type="number"
                  min={1}
                  max={28}
                  className={inputClass}
                  value={draft.dayOfMonth}
                  onChange={(e) => setDraft({ ...draft, dayOfMonth: Number(e.target.value) })}
                />
              </label>
            )}
            <label className="flex flex-col text-xs text-ink-muted">
              {tr("reportSchedule.time")}
              <input
                type="time"
                className={inputClass}
                value={draft.localTime}
                onChange={(e) => setDraft({ ...draft, localTime: e.target.value })}
              />
            </label>
            <label className="flex flex-col text-xs text-ink-muted">
              {tr("reportSchedule.timeZone")}
              <input
                className={inputClass}
                value={draft.timeZone}
                onChange={(e) => setDraft({ ...draft, timeZone: e.target.value })}
              />
            </label>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              {tr("reportSchedule.enabled")}
            </label>
          </div>
          <fieldset>
            <legend className="text-xs font-semibold text-ink">
              {tr("reportSchedule.recipients")}
            </legend>
            <p className="text-xs text-ink-muted">{tr("reportSchedule.recipientsHint")}</p>
            {candidates !== null && candidates.data.length === 0 && (
              <p className="text-sm text-ink-muted">{tr("reportSchedule.noCandidates")}</p>
            )}
            <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto">
              {(candidates?.data ?? []).map((c) => (
                <li key={c.userId}>
                  <label className="flex items-center gap-2 text-sm text-ink">
                    <input
                      type="checkbox"
                      checked={draft.recipients.includes(c.userId)}
                      onChange={(e) => toggleRecipient(c.userId, e.target.checked)}
                    />
                    <bdi>{candidateName(c)}</bdi>
                  </label>
                </li>
              ))}
            </ul>
            {candidates?.truncated === true && (
              <p className="text-xs text-ink-muted">{tr("reportSchedule.candidatesTruncated")}</p>
            )}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy}
              className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
            >
              {tr("reportSchedule.save")}
            </button>
            {schedule !== null && (
              <>
                <button
                  type="button"
                  onClick={() => void runNow()}
                  disabled={busy}
                  className="rounded-lg border border-line bg-white px-4 py-2 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-50"
                >
                  {tr("reportSchedule.runNow")}
                </button>
                <button
                  type="button"
                  onClick={() => void remove()}
                  disabled={busy}
                  className="rounded-lg px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                >
                  {tr("reportSchedule.remove")}
                </button>
              </>
            )}
          </div>

          <h3 className="pt-2 text-xs font-semibold text-ink">{tr("reportSchedule.history")}</h3>
          {runs.length === 0 ? (
            <p className="text-sm text-ink-muted">{tr("reportSchedule.historyEmpty")}</p>
          ) : (
            <table className="w-full text-start text-sm">
              <thead>
                <tr className="text-xs text-ink-muted">
                  <th className="text-start font-medium">{tr("reportSchedule.col.started")}</th>
                  <th className="text-start font-medium">{tr("reportSchedule.col.trigger")}</th>
                  <th className="text-start font-medium">{tr("reportSchedule.col.status")}</th>
                  <th className="text-start font-medium">{tr("reportSchedule.col.recipients")}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className="border-t border-line">
                    <td>{when(r.startedAt)}</td>
                    <td>
                      {r.trigger === "schedule"
                        ? tr("reportSchedule.trigger.schedule")
                        : tr("reportSchedule.trigger.manual")}
                    </td>
                    <td>
                      {runStatusLabel(r.status)}
                      {r.code !== null && (
                        <span className="ms-1 font-mono text-xs text-ink-muted">{r.code}</span>
                      )}
                    </td>
                    <td>{localizeDigits(`${r.recipientsDelivered} / ${r.recipientsSkipped}`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <h3 className="pt-3 text-xs font-semibold text-ink">{tr("reportSchedule.yours")}</h3>
      {deliveries.length === 0 ? (
        <p className="text-sm text-ink-muted">{tr("reportSchedule.yoursEmpty")}</p>
      ) : (
        <>
          {keepUntil !== null && (
            <p className="text-xs text-ink-muted">
              {tr("reportSchedule.yoursHint", { when: keepUntil })}
            </p>
          )}
          <ul className="mt-1 space-y-1">
            {deliveries.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span>{when(d.createdAt)}</span>
                <span className="text-ink-muted">{deliveryStatusLabel(d.status)}</span>
                {d.status === "delivered" && (
                  <button
                    type="button"
                    onClick={() => void show(d.id)}
                    disabled={busy}
                    className="text-brand hover:underline disabled:opacity-50"
                  >
                    {tr("reportSchedule.open")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {notice !== null && <p className="mt-2 text-sm text-emerald-700">{notice}</p>}
      {failure !== null && (
        <div className="mt-2 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice error={failure.error} operation={failure.operation} />
        </div>
      )}
      {opened !== null && <DeliveryTable opened={opened} onClose={() => setOpened(null)} />}
    </section>
  );
}

function DeliveryTable({
  opened,
  onClose,
}: {
  readonly opened: OpenedDelivery;
  readonly onClose: () => void;
}): ReactElement {
  const d = opened.delivery;
  const rows = opened.csv === null ? [] : parseCsv(opened.csv);
  const [header, ...body] = rows;
  return (
    <div className="mt-3 rounded-lg border border-line p-3">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h3 className="text-sm font-semibold text-ink">
          {tr("reportSchedule.deliveryTitle", { when: when(d.createdAt) })}
        </h3>
        {d.status === "delivered" && (
          <a href={deliveryCsvHref(d.id)} className="text-sm text-brand hover:underline">
            {tr("reportSchedule.download")}
          </a>
        )}
        <button type="button" onClick={onClose} className="text-sm text-ink-muted hover:underline">
          {tr("reportSchedule.close")}
        </button>
      </div>
      {d.status === "too_large" && (
        <p className="text-sm text-ink-muted">{tr("reportSchedule.deliveryTooLarge")}</p>
      )}
      {d.status === "skipped" && (
        <p className="text-sm text-ink-muted">{tr("reportSchedule.deliverySkipped")}</p>
      )}
      {d.columnsWithheld.length > 0 && (
        <p className="text-xs text-amber-700">
          {tr("reportSchedule.deliveryWithheld", { columns: d.columnsWithheld.join(", ") })}
        </p>
      )}
      {d.truncated && (
        <p className="text-xs text-amber-700">{tr("reportSchedule.deliveryTruncated")}</p>
      )}
      {d.rowsTotal !== null && (
        <p className="text-xs text-ink-muted">
          {tr("reportSchedule.deliveryRows", { count: d.rowsTotal })}
        </p>
      )}
      {header !== undefined && (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr>
                {header.map((h, i) => (
                  <th
                    key={i}
                    className="border-b border-line px-2 py-1 text-start font-medium text-ink-muted"
                  >
                    <bdi>{h}</bdi>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((row, r) => (
                <tr key={r} className="border-b border-line">
                  {row.map((cell, c) => (
                    <td key={c} className="px-2 py-1">
                      <bdi>{cell}</bdi>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
