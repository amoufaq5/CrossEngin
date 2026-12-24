"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { boundedReadNotice } from "@/lib/bounded-read";
import { fetchWhtReconciliation } from "@/lib/api";
import { formatCell } from "@/lib/format";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { slugForEntityName, useSchema } from "@/lib/schema";
import type { WhtCurrencySubtotal, WhtReconciliation, WhtStatus } from "@/lib/wht";
import { tr, trn } from "@/lib/i18n";

const STATUS_TONE: Record<WhtStatus, string> = {
  certified: "bg-emerald-50 text-emerald-700",
  partial: "bg-amber-50 text-amber-700",
  uncertified: "bg-brand-50 text-brand-700",
};

export default function WhtReportPage() {
  const { schema } = useSchema();
  const invoiceSlug = slugForEntityName(schema, "Invoice");
  const [data, setData] = useState<WhtReconciliation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  // Empty string = unbounded on that end; a YYYY-MM-DD value filters by issue date.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setForbidden(false);
    fetchWhtReconciliation(from || undefined, to || undefined)
      .then((res) => {
        if (!alive) return;
        setData(res);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        // The role panel only for a role refusal: a tenant-status-gate 403 is not one (ADR-0478).
        if (classifyRequestFailure(e).kind === "role_refused") setForbidden(true);
        else setError(requestFailureSentence(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [from, to]);

  return (
    <>
      <Topbar
        title={tr("reportsWht.withholdingTax")}
        subtitle={tr("reportsWht.withheldVsCertifiedUncertifiedExposure")}
      />
      <div className="px-8 py-6">
        <div className="mb-6 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
            {trn("reportsWht.from", {
              input: (
                <input
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  className="rounded-lg border border-line bg-white px-3 py-1.5 text-sm font-normal normal-case text-ink"
                />
              ),
            })}
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
            {trn("reportsWht.to", {
              input: (
                <input
                  type="date"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  className="rounded-lg border border-line bg-white px-3 py-1.5 text-sm font-normal normal-case text-ink"
                />
              ),
            })}
          </label>
          {(from || to) && (
            <button
              type="button"
              onClick={() => {
                setFrom("");
                setTo("");
              }}
              className="rounded-lg border border-line bg-surface-soft px-3 py-1.5 text-sm text-ink-muted hover:text-ink"
            >
              {tr("reportsWht.allTime")}
            </button>
          )}
        </div>

        {loading && (
          <p className="text-sm text-ink-muted">{tr("reportsWht.loadingReconciliation")}</p>
        )}

        {forbidden && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("common.youDonTHaveAccess")}
          </div>
        )}

        {data && boundedReadNotice(data, tr("reportsWht.withholdingHistory")) !== null && (
          <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <span className="font-semibold">{tr("common.partialFigures")}</span>
            {boundedReadNotice(data, tr("reportsWht.withholdingHistory"))}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {trn("reportsWht.couldNotLoadReport", { error })}
          </div>
        )}

        {data && !forbidden && !error && (
          <div className="space-y-6">
            {data.byCurrency.length > 1 ? (
              // The top-line totals add amounts in different currencies together, so with more than
              // one currency they are not shown — the table below totals each currency on its own.
              <p className="text-xs text-ink-muted">
                {trn("reportsWht.withholdingRecordedCurrenciesTotalsPer", {
                  length: data.byCurrency.length,
                })}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Stat
                  label={tr("reportsWht.withheld")}
                  value={data.totals.withheld}
                  currency={data.byCurrency[0]?.currency || null}
                />
                <Stat
                  label={tr("reportsWht.certified")}
                  value={data.totals.certified}
                  currency={data.byCurrency[0]?.currency || null}
                />
                <Stat
                  label={tr("reportsWht.uncertified")}
                  value={data.totals.uncertified}
                  currency={data.byCurrency[0]?.currency || null}
                  accent
                />
              </div>
            )}

            {data.byCurrency.length > 1 && (
              <div>
                <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-faint">
                  {tr("reportsWht.currency")}
                </h2>
                <div className="overflow-hidden rounded-xl border border-line bg-white">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-line bg-surface-soft text-start text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                        <th className="px-4 py-2.5">{tr("reportsWht.currency2")}</th>
                        <th className="px-4 py-2.5 text-end">{tr("reportsWht.withheld")}</th>
                        <th className="px-4 py-2.5 text-end">{tr("reportsWht.certified")}</th>
                        <th className="px-4 py-2.5 text-end">{tr("reportsWht.uncertified")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byCurrency.map((c, i) => (
                        <CurrencyRow key={c.currency || "—"} row={c} first={i === 0} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {data.rows.length === 0 ? (
              <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
                {tr("reportsWht.noWithholdingRecorded")}
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border border-line bg-white">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-line bg-surface-soft text-start text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                      <th className="px-4 py-2.5">{tr("reportsWht.invoice")}</th>
                      <th className="px-4 py-2.5 text-end">{tr("reportsWht.withheld")}</th>
                      <th className="px-4 py-2.5 text-end">{tr("reportsWht.certified")}</th>
                      <th className="px-4 py-2.5 text-end">{tr("reportsWht.gap")}</th>
                      <th className="px-4 py-2.5">{tr("common.status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((row, i) => (
                      <tr key={row.invoiceId} className={i > 0 ? "border-t border-line" : ""}>
                        <td className="px-4 py-2.5 font-medium text-ink">
                          {invoiceSlug ? (
                            <Link
                              href={`/e/${invoiceSlug}/${encodeURIComponent(row.invoiceId)}`}
                              className="text-brand-600 hover:text-brand-700"
                            >
                              {row.number}
                            </Link>
                          ) : (
                            row.number
                          )}
                          {row.currency && (
                            <span className="ms-2 text-xs text-ink-faint">{row.currency}</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-end text-ink">
                          {formatCell(row.withheld, "money", row.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-end text-ink-muted">
                          {formatCell(row.certified, "money", row.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-end font-medium text-ink">
                          {formatCell(row.gap, "money", row.currency)}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${STATUS_TONE[row.status]}`}
                          >
                            {row.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function CurrencyRow({ row, first }: { row: WhtCurrencySubtotal; first: boolean }) {
  return (
    <tr className={first ? "" : "border-t border-line"}>
      <td className="px-4 py-2.5 font-medium text-ink">{row.currency || "—"}</td>
      <td className="px-4 py-2.5 text-end text-ink">
        {formatCell(row.withheld, "money", row.currency)}
      </td>
      <td className="px-4 py-2.5 text-end text-ink-muted">
        {formatCell(row.certified, "money", row.currency)}
      </td>
      <td className="px-4 py-2.5 text-end font-medium text-brand">
        {formatCell(row.uncertified, "money", row.currency)}
      </td>
    </tr>
  );
}

function Stat({
  label,
  value,
  currency,
  accent,
}: {
  label: string;
  value: number;
  currency: string | null;
  accent?: boolean;
}) {
  return (
    <div className={`card p-3 ${accent ? "ring-1 ring-brand/20" : ""}`}>
      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">{label}</div>
      <div className={`mt-1 text-base font-bold ${accent ? "text-brand" : "text-ink"}`}>
        {formatCell(value, "money", currency)}
      </div>
    </div>
  );
}
