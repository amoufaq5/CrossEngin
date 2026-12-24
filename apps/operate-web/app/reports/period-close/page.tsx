"use client";

import { useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { formatCell, functionalCurrency } from "@/lib/format";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import {
  closePeriod,
  fetchPeriods,
  fetchRevaluationEntry,
  OPEN_PERIOD_STATES,
  type FiscalPeriodRow,
  type RevaluationEntry,
} from "@/lib/period-close";
import { tr, trn } from "@/lib/i18n";

export default function PeriodClosePage() {
  const [periods, setPeriods] = useState<readonly FiscalPeriodRow[] | null>(null);
  const [periodsComplete, setPeriodsComplete] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  const [selected, setSelected] = useState<FiscalPeriodRow | null>(null);
  const [entry, setEntry] = useState<RevaluationEntry | null>(null);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [entryLoading, setEntryLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  function load() {
    setLoading(true);
    setError(null);
    setForbidden(false);
    fetchPeriods()
      .then((read) => {
        setPeriods(read.periods);
        setPeriodsComplete(read.complete);
        setLoading(false);
      })
      .catch((e: unknown) => {
        // The role panel only for a role refusal: a tenant-status-gate 403 ("Workspace unavailable")
        // used to read as one, because this matched `message.startsWith("403")` (ADR-0478).
        if (classifyRequestFailure(e).kind === "role_refused") setForbidden(true);
        else
          setError(
            tr("reportsPeriodClose.couldNotLoadFiscalPeriods", { v0: requestFailureSentence(e) }),
          );
        setLoading(false);
      });
  }

  useEffect(load, []);

  function view(period: FiscalPeriodRow) {
    setSelected(period);
    setEntry(null);
    setEntryError(null);
    setEntryLoading(true);
    fetchRevaluationEntry(period.id)
      .then((e) => {
        setEntry(e);
        setEntryLoading(false);
      })
      .catch((e: unknown) => {
        // A null entry renders "no FX revaluation was posted for this period", which is a claim
        // about the period's exposure and not about the read — so a failed read must not take that
        // arm. It used to: the error was swallowed here and the panel asserted the negative.
        setEntryError(e instanceof Error ? e.message : String(e));
        setEntryLoading(false);
      });
  }

  async function close(period: FiscalPeriodRow) {
    if (
      !confirm(tr("reportsPeriodClose.closePostsUnrealizedFxRevaluation", { name: period.name }))
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await closePeriod(period.id);
      load();
      view({ ...period, status: "closed" });
    } catch (e: unknown) {
      setError(
        tr("reportsPeriodClose.couldNotClose", {
          name: period.name,
          v0: requestFailureSentence(e),
        }),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Topbar
        title={tr("common.periodClose")}
        subtitle={tr("reportsPeriodClose.closeFiscalPeriodReviewIts")}
      />
      <div className="px-8 py-6">
        {loading && (
          <p className="text-sm text-ink-muted">{tr("reportsPeriodClose.loadingPeriods")}</p>
        )}

        {forbidden && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("reportsPeriodClose.youDonTHaveAccess")}
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}

        {periods && !forbidden && !periodsComplete && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {trn("reportsPeriodClose.tenantHasMoreFiscalPeriods", { length: periods.length })}
          </div>
        )}
        {periods && !forbidden && (
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <PeriodList
              periods={periods}
              selectedId={selected?.id ?? null}
              busy={busy}
              onView={view}
              onClose={close}
            />
            <EntryPanel period={selected} entry={entry} error={entryError} loading={entryLoading} />
          </div>
        )}
      </div>
    </>
  );
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "closed" || status === "locked"
      ? "bg-emerald-50 text-emerald-700"
      : status === "closing"
        ? "bg-amber-50 text-amber-700"
        : "bg-surface-soft text-ink-muted";
  return <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${tone}`}>{status}</span>;
}

function PeriodList({
  periods,
  selectedId,
  busy,
  onView,
  onClose,
}: {
  periods: readonly FiscalPeriodRow[];
  selectedId: string | null;
  busy: boolean;
  onView: (p: FiscalPeriodRow) => void;
  onClose: (p: FiscalPeriodRow) => void;
}) {
  if (periods.length === 0) {
    return (
      <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
        {tr("reportsPeriodClose.noFiscalPeriodsDefined")}
      </div>
    );
  }
  return (
    <section>
      <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-ink">
        {tr("reportsPeriodClose.fiscalPeriods")}
      </h2>
      <div className="overflow-hidden rounded-xl border border-line bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line bg-surface-soft text-start text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
              <th className="px-4 py-2.5">{tr("reportsPeriodClose.period")}</th>
              <th className="px-4 py-2.5">{tr("reportsPeriodClose.range")}</th>
              <th className="px-4 py-2.5">{tr("common.status")}</th>
              <th className="px-4 py-2.5 text-end">{tr("reportsPeriodClose.action")}</th>
            </tr>
          </thead>
          <tbody>
            {periods.map((p, i) => {
              const open = OPEN_PERIOD_STATES.includes(p.status);
              const active = p.id === selectedId;
              return (
                <tr
                  key={p.id}
                  className={`${i > 0 ? "border-t border-line" : ""} ${active ? "bg-brand-50/40" : ""}`}
                >
                  <td className="px-4 py-2.5">
                    <button
                      className="font-medium text-ink hover:text-brand-700"
                      onClick={() => onView(p)}
                    >
                      {p.name}
                    </button>
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">
                    {p.startDate ? formatCell(p.startDate, "date") : "—"} –{" "}
                    {p.endDate ? formatCell(p.endDate, "date") : "—"}
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusBadge status={p.status} />
                  </td>
                  <td className="px-4 py-2.5 text-end">
                    {open ? (
                      <button
                        disabled={busy}
                        onClick={() => onClose(p)}
                        className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
                      >
                        {tr("reportsPeriodClose.closePeriod")}
                      </button>
                    ) : (
                      <button
                        onClick={() => onView(p)}
                        className="text-xs text-ink-muted hover:text-ink"
                      >
                        {tr("reportsPeriodClose.viewEntry")}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function EntryPanel({
  period,
  entry,
  error,
  loading,
}: {
  period: FiscalPeriodRow | null;
  entry: RevaluationEntry | null;
  error: string | null;
  loading: boolean;
}) {
  if (period === null) {
    return (
      <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
        {tr("reportsPeriodClose.selectPeriodViewItsFx")}
      </div>
    );
  }
  return (
    <section>
      <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-ink">
        {trn("reportsPeriodClose.fxRevaluation", { name: period.name })}
      </h2>
      {loading && <p className="text-sm text-ink-muted">{tr("reportsPeriodClose.loadingEntry")}</p>}
      {!loading && error !== null && (
        <div className="rounded-xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          {trn("reportsPeriodClose.periodSFxRevaluationEntry", { error })}
        </div>
      )}
      {!loading && error === null && entry === null && (
        <div className="rounded-xl border border-line bg-surface-soft px-4 py-8 text-center text-sm text-ink-muted">
          {tr("reportsPeriodClose.noFxRevaluationWasPosted")}
        </div>
      )}
      {!loading && entry !== null && (
        <div className="overflow-hidden rounded-xl border border-line bg-white">
          <div className="border-b border-line px-4 py-3">
            <div className="font-semibold text-ink">{entry.entryNumber}</div>
            <div className="text-xs text-ink-muted">
              {entry.entryDate ? formatCell(entry.entryDate, "date") : ""}
              {entry.memo ? ` · ${entry.memo}` : ""}
            </div>
          </div>
          {entry.linesTruncated && (
            <div className="border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800">
              {trn("reportsPeriodClose.entryHasMoreLinesThan", { length: entry.lines.length })}
            </div>
          )}
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line bg-surface-soft text-start text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                <th className="px-4 py-2.5">{tr("common.account")}</th>
                <th className="px-4 py-2.5 text-end">{tr("reportsPeriodClose.debit")}</th>
                <th className="px-4 py-2.5 text-end">{tr("reportsPeriodClose.credit")}</th>
              </tr>
            </thead>
            <tbody>
              {entry.lines.map((l, i) => (
                <tr key={l.id} className={i > 0 ? "border-t border-line" : ""}>
                  <td className="px-4 py-2.5">
                    <div className="text-ink">{l.accountName ?? l.ledgerAccountId ?? "—"}</div>
                    {l.description && <div className="text-xs text-ink-faint">{l.description}</div>}
                    {l.currency && (
                      <div className="text-xs text-ink-faint">
                        {trn("reportsPeriodClose.revalues", { currency: l.currency })}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-end text-ink">
                    {l.debit !== "0.00" ? formatCell(l.debit, "money", functionalCurrency()) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-end text-ink">
                    {l.credit !== "0.00"
                      ? formatCell(l.credit, "money", functionalCurrency())
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-soft font-semibold text-ink">
                <td className="px-4 py-2.5 text-end">
                  {trn("reportsPeriodClose.totals", {
                    v0:
                      entry.balanced === null ? (
                        <span className="font-normal text-amber-700">
                          {tr("reportsPeriodClose.balanceNotDetermined")}
                        </span>
                      ) : entry.balanced ? (
                        <span className="text-emerald-600">
                          {tr("reportsPeriodClose.balanced")}
                        </span>
                      ) : (
                        <span className="text-brand-700">
                          {tr("reportsPeriodClose.unbalanced")}
                        </span>
                      ),
                  })}
                </td>
                <td className="px-4 py-2.5 text-end">
                  {formatCell(entry.totalDebit, "money", functionalCurrency())}
                </td>
                <td className="px-4 py-2.5 text-end">
                  {formatCell(entry.totalCredit, "money", functionalCurrency())}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
