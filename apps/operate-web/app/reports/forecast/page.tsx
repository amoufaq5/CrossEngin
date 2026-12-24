"use client";

// The weighted sales forecast (ADR-0565): open opportunities' amounts times their probability, by
// month of expected close and by owner, per currency — never converted, because a forecast at
// today's rate would claim a precision it does not have.

import { useEffect, useState, type ReactNode } from "react";

import { ReferenceLabel } from "@/components/ReferenceLabel";
import { ReferencePicker } from "@/components/ReferencePicker";
import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import {
  fetchForecast,
  forecastIsEmpty,
  type ForecastFigures,
  type ForecastResponse,
} from "@/lib/crm";
import { formatCell, formatCount } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { canAccess, entityByName, enumLabel, useSchema } from "@/lib/schema";

export default function ForecastPage() {
  const { schema } = useSchema();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [owner, setOwner] = useState("");
  const [data, setData] = useState<ForecastResponse | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const employee = entityByName(schema, "Employee");
  const canPickOwner = employee !== undefined && canAccess(schema, employee, "list");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailure(null);
    fetchForecast({ from, to, owner })
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((e: unknown) => {
        if (alive) {
          setFailure(e);
          setData(null);
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [from, to, owner]);

  const stageField = entityByName(schema, "Opportunity")?.fields.find((f) => f.name === "stage");
  const defaults =
    data !== null
      ? Object.entries(data.stageDefaults)
          .map(([s, p]) => tr("crm.stageDefault", { stage: enumLabel(stageField, s), pct: p }))
          .join(tr("crm.listSeparator"))
      : "";

  return (
    <>
      <Topbar title={tr("crm.salesForecast")} subtitle={tr("crm.forecastSubtitle")} />
      <div className="px-4 py-6 md:px-8">
        <div className="mb-4 flex flex-wrap items-end gap-3 text-sm">
          <label className="text-xs text-ink-muted">
            {tr("crm.fromMonth")}
            <input
              type="month"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="mt-1 block rounded border border-line px-2 py-1 text-sm"
            />
          </label>
          <label className="text-xs text-ink-muted">
            {tr("crm.toMonth")}
            <input
              type="month"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="mt-1 block rounded border border-line px-2 py-1 text-sm"
            />
          </label>
          {canPickOwner && (
            <div className="w-64 text-xs text-ink-muted">
              {tr("crm.owner")}
              <ReferencePicker
                target="Employee"
                value={owner}
                onChange={setOwner}
                schema={schema}
              />
            </div>
          )}
        </div>
        <p className="mb-4 text-xs text-ink-faint">{tr("crm.forecastNote")}</p>
        {failure !== null ? (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            <RefusalNotice error={failure} operation="GET /v1/crm/forecast" />
          </div>
        ) : loading && data === null ? (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        ) : data === null || forecastIsEmpty(data) ? (
          <p className="text-sm text-ink-muted">{tr("crm.noForecast")}</p>
        ) : (
          <div className="space-y-6">
            <Table
              title={tr("crm.byCurrency")}
              first={null}
              rows={data.currencies.map((r) => ({
                key: r.currency,
                label: r.currency,
                currency: r.currency,
                figures: r,
              }))}
            />
            <Table
              title={tr("crm.byMonth")}
              first={tr("crm.month")}
              rows={data.byMonth.map((r) => ({
                key: `${r.currency}|${r.month}`,
                label: r.month === "unscheduled" ? tr("crm.unscheduled") : r.month,
                currency: r.currency,
                figures: r,
              }))}
            />
            <Table
              title={tr("crm.byOwner")}
              first={tr("crm.owner")}
              rows={data.byOwner.map((r) => ({
                key: `${r.currency}|${r.ownerId ?? ""}`,
                label:
                  r.ownerId === null ? (
                    tr("crm.unassigned")
                  ) : employee !== undefined ? (
                    <ReferenceLabel schema={schema} target="Employee" id={r.ownerId} />
                  ) : (
                    r.ownerId
                  ),
                currency: r.currency,
                figures: r,
              }))}
            />
            {data.stageDefaultedCount > 0 && (
              <p className="text-xs text-ink-muted">
                {tr("crm.stageDefaulted", { count: data.stageDefaultedCount, defaults })}
              </p>
            )}
            {data.unreadableCount > 0 && (
              <p className="text-xs text-amber-700">
                {tr("crm.unreadableOpportunities", { count: data.unreadableCount })}
              </p>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function Table({
  title,
  first,
  rows,
}: {
  readonly title: string;
  /** The leading column's heading, or null when the rows are the currencies themselves. */
  readonly first: string | null;
  readonly rows: readonly {
    readonly key: string;
    readonly label: ReactNode;
    readonly currency: string;
    readonly figures: ForecastFigures;
  }[];
}) {
  return (
    <section className="rounded-xl border border-line bg-white p-4 md:p-6">
      <h2 className="mb-3 text-sm font-semibold text-ink">{title}</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
              {first !== null && <th className="py-2 pe-4 text-start font-medium">{first}</th>}
              <th className="py-2 pe-4 text-start font-medium">{tr("crm.currency")}</th>
              <th className="py-2 pe-4 text-end font-medium">{tr("crm.openCount")}</th>
              <th className="py-2 pe-4 text-end font-medium">{tr("crm.pipeline")}</th>
              <th className="py-2 pe-4 text-end font-medium">{tr("crm.weighted")}</th>
              <th className="py-2 pe-4 text-end font-medium">{tr("crm.won")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-line/60 last:border-0">
                {first !== null && <td className="py-2 pe-4">{r.label}</td>}
                <td className="py-2 pe-4 text-ink-muted">{r.currency}</td>
                <td className="py-2 pe-4 text-end tabular-nums">
                  {formatCount(r.figures.openCount)}
                </td>
                <td className="py-2 pe-4 text-end tabular-nums">
                  {formatCell(r.figures.pipeline, "money", r.currency)}
                </td>
                <td className="py-2 pe-4 text-end font-semibold tabular-nums">
                  {formatCell(r.figures.weighted, "money", r.currency)}
                </td>
                <td className="py-2 pe-4 text-end tabular-nums">
                  {formatCell(r.figures.won, "money", r.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
