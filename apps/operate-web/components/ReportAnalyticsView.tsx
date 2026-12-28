"use client";

// A declared pivot, funnel or cohort report (ADR-0627), laid out from what the server answered. The
// figures are the server's: this component arranges them and never computes one, and a part the
// server did not compute says so rather than being left blank.

import { Fragment } from "react";

import {
  AggregateCell,
  aggregateLabel,
  fieldLabel,
  ValueCell,
} from "@/components/ReportResultView";
import { formatCell, formatCount } from "@/lib/format";
import { tr } from "@/lib/i18n";
import {
  isAnalyticsNotComputedReason,
  type AggregateValue,
  type AnalysedResult,
  type AnalyticsNotComputed,
  type AnalyticsPath,
  type PivotAnswer,
  type Scalar,
} from "@/lib/report-builder";
import { entityByName, type UiEntitySchema, type UiSchema } from "@/lib/schema";

function NotComputed({ answer }: { readonly answer: AnalyticsNotComputed }) {
  return (
    <div className="rounded-lg border border-line bg-surface-soft px-4 py-3 text-sm text-ink-muted">
      <p>{tr("reportBuilder.analyticsNotComputed")}</p>
      {isAnalyticsNotComputedReason(answer.reason) && (
        <p className="mt-1">{tr(`reportBuilder.analyticsNotComputedReason.${answer.reason}`)}</p>
      )}
    </div>
  );
}

/** Says when an analysis was read record by record, which is many reads rather than one snapshot. */
function PathNote({ path }: { readonly path: AnalyticsPath | undefined }) {
  if (path !== "memory") return null;
  return <p className="text-xs text-ink-faint">{tr("reportBuilder.analyticsReadByRecord")}</p>;
}

function percent(value: number | null) {
  if (value === null) return <span className="text-ink-faint">{tr("reportBuilder.none")}</span>;
  return <>{tr("reportBuilder.percent", { value: formatCount(value) })}</>;
}

function PivotView({
  schema,
  entity,
  result,
  pivot,
}: {
  readonly schema: UiSchema | null;
  readonly entity: UiEntitySchema | undefined;
  readonly result: AnalysedResult;
  readonly pivot: PivotAnswer;
}) {
  const groupOf = (key: string) => result.groups.find((g) => g.key === key);
  const rowGroups = pivot.rowKeys.map(groupOf);
  const colGroups = pivot.columnKeys.map(groupOf);
  const measures = pivot.measureKeys
    .map((k) => result.aggregates.find((a) => a.key === k))
    .filter((a): a is NonNullable<typeof a> => a !== undefined);
  const keyCell = (group: ReturnType<typeof groupOf>, key: Scalar, label: Scalar) => {
    if (group === undefined) return <>{String(key)}</>;
    if (group.via !== null && label !== null) return <>{String(label)}</>;
    return <ValueCell schema={schema} entity={entity} field={group.field} value={key} />;
  };
  // A subtotal sits after the last row of its first row field's value (ADR-0646); rows arrive ordered
  // field by field, so that row is the one whose next row names a different value.
  const sameFirst = (a: readonly Scalar[] | undefined, b: readonly Scalar[] | undefined) =>
    a !== undefined &&
    b !== undefined &&
    JSON.stringify(a[0] ?? null) === JSON.stringify(b[0] ?? null);
  const subtotalAfter = (ri: number) => {
    const subtotals = pivot.subtotals ?? null;
    const row = pivot.rows[ri];
    if (subtotals === null || row === undefined || sameFirst(row.keys, pivot.rows[ri + 1]?.keys))
      return null;
    return subtotals.find((st) => sameFirst(st.keys, row.keys)) ?? null;
  };
  const figures = (cell: Readonly<Record<string, AggregateValue>> | null, strong = false) =>
    cell === null ? (
      <span className="text-ink-faint">{tr("reportBuilder.pivotEmptyCell")}</span>
    ) : (
      <span className={`flex flex-col items-end gap-1 ${strong ? "font-semibold" : ""}`}>
        {measures.map((m) => (
          <span key={m.key} title={aggregateLabel(entity, m.fn, m.field)}>
            <AggregateCell value={cell[m.key]} measure={m.measure} />
          </span>
        ))}
      </span>
    );
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold text-ink">{tr("reportBuilder.pivotTitle")}</h2>
      <PathNote path={pivot.path} />
      <div className="overflow-x-auto rounded-lg border border-line bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-surface-soft text-ink-muted">
            <tr>
              {pivot.rowKeys.map((k, i) => (
                <th key={k} className="px-3 py-2 text-start font-medium">
                  {rowGroups[i] === undefined ? k : fieldLabel(entity, rowGroups[i].field)}
                </th>
              ))}
              {pivot.columns.map((c, ci) => (
                <th key={ci} className="px-3 py-2 text-end font-medium">
                  <span className="flex flex-col items-end">
                    {c.keys.map((key, i) => (
                      <span key={i}>{keyCell(colGroups[i], key, c.labels[i] ?? null)}</span>
                    ))}
                  </span>
                </th>
              ))}
              <th className="px-3 py-2 text-end font-semibold text-ink">
                {tr("reportBuilder.pivotRowTotal")}
              </th>
            </tr>
          </thead>
          <tbody>
            {pivot.rows.map((r, ri) => {
              const subtotal = subtotalAfter(ri);
              return (
                <Fragment key={ri}>
                  <tr className="border-t border-line">
                    {r.keys.map((key, i) => (
                      <th key={i} className="px-3 py-2 text-start font-medium text-ink">
                        {keyCell(rowGroups[i], key, r.labels[i] ?? null)}
                      </th>
                    ))}
                    {r.cells.map((cell, i) => (
                      <td key={i} className="px-3 py-2 text-end align-top">
                        {figures(cell)}
                      </td>
                    ))}
                    <td className="bg-surface-soft px-3 py-2 text-end align-top">
                      {figures(r.total, true)}
                    </td>
                  </tr>
                  {subtotal !== null && (
                    <tr className="border-t border-line bg-surface-soft">
                      <th className="px-3 py-2 text-start font-semibold text-ink">
                        {keyCell(
                          rowGroups[0],
                          subtotal.keys[0] ?? null,
                          subtotal.labels[0] ?? null,
                        )}
                      </th>
                      <th
                        colSpan={Math.max(1, pivot.rowKeys.length - 1)}
                        className="px-3 py-2 text-start font-semibold text-ink-muted"
                      >
                        {tr("reportBuilder.pivotSubtotal")}
                      </th>
                      {subtotal.cells.map((cell, i) => (
                        <td key={i} className="px-3 py-2 text-end align-top">
                          {figures(cell, true)}
                        </td>
                      ))}
                      <td className="px-3 py-2 text-end align-top">
                        {figures(subtotal.total, true)}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot className="border-t-2 border-line bg-surface-soft">
            <tr>
              <th
                colSpan={pivot.rowKeys.length}
                className="px-3 py-2 text-start font-semibold text-ink"
              >
                {tr("reportBuilder.pivotColumnTotal")}
              </th>
              {pivot.columns.map((c, i) => (
                <td key={i} className="px-3 py-2 text-end align-top">
                  {figures(c.total, true)}
                </td>
              ))}
              <td
                className="px-3 py-2 text-end align-top"
                title={tr("reportBuilder.pivotGrandTotal")}
              >
                {figures(pivot.grandTotal, true)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="text-xs text-ink-faint">{tr("reportBuilder.pivotMarginsNote")}</p>
      {!pivot.marginsComplete && (
        <p className="text-sm text-ink-muted">{tr("reportBuilder.pivotMarginsIncomplete")}</p>
      )}
      {pivot.subtotalsComplete === false && (
        <p className="text-sm text-ink-muted">{tr("reportBuilder.pivotSubtotalsIncomplete")}</p>
      )}
      {pivot.truncated && (
        <p className="text-sm text-ink-muted">
          {tr("reportBuilder.pivotTruncated", {
            shown: formatCount(pivot.cellsShown),
            total: formatCount(pivot.cellsTotal),
          })}
        </p>
      )}
      {pivot.columnsCut > 0 && (
        <p className="text-sm text-ink-muted">
          {tr("reportBuilder.pivotColumnsCut", { count: formatCount(pivot.columnsCut) })}
        </p>
      )}
    </section>
  );
}

export function ReportAnalyticsView({
  schema,
  result,
  onCohortsBefore,
}: {
  readonly schema: UiSchema | null;
  readonly result: AnalysedResult;
  /** Asks for the cohorts before a period, or the latest with null; absent where a run takes no range. */
  readonly onCohortsBefore?: (before: string | null) => void;
}) {
  const entity = entityByName(schema, result.entity);
  const { pivot, funnel, cohort } = result;
  return (
    <div className="space-y-4">
      {pivot !== undefined && (
        <PivotView schema={schema} entity={entity} result={result} pivot={pivot} />
      )}
      {funnel !== undefined && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-ink">{tr("reportBuilder.funnelTitle")}</h2>
          {!funnel.computed ? (
            <NotComputed answer={funnel} />
          ) : (
            <>
              <PathNote path={funnel.path} />
              {funnel.window !== null && (
                <p className="text-sm text-ink-muted">
                  {funnel.window.field === "created_at"
                    ? tr("reportBuilder.funnelWindow", {
                        from: formatCell(funnel.window.from.slice(0, 10), "date"),
                      })
                    : tr("reportBuilder.funnelWindowByField", {
                        field: fieldLabel(entity, funnel.window.field),
                        from: formatCell(funnel.window.from.slice(0, 10), "date"),
                      })}
                </p>
              )}
              <div className="overflow-x-auto rounded-lg border border-line bg-white">
                <table className="min-w-full text-sm">
                  <thead className="bg-surface-soft text-ink-muted">
                    <tr>
                      <th className="px-3 py-2 text-start font-medium">
                        {tr("reportBuilder.funnelStep")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.funnelCount")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.funnelFromPrevious")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.funnelFromFirst")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {funnel.steps.map((s, i) => (
                      <tr key={`${i.toString()}|${s.name}`} className="border-t border-line">
                        <td className="px-3 py-2 text-ink">{s.name}</td>
                        <td className="px-3 py-2 text-end">{formatCount(s.count)}</td>
                        <td className="px-3 py-2 text-end">{percent(s.fromPrevious)}</td>
                        <td className="px-3 py-2 text-end">{percent(s.fromFirst)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      )}
      {cohort !== undefined && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-ink">{tr("reportBuilder.cohortTitle")}</h2>
          {!cohort.computed ? (
            <NotComputed answer={cohort} />
          ) : (
            <>
              <PathNote path={cohort.path} />
              {cohort.range?.before !== undefined && cohort.range.before !== null && (
                <p className="text-sm text-ink-muted">
                  {tr("reportBuilder.cohortRangeBefore", { before: cohort.range.before })}
                </p>
              )}
              <p className="text-sm text-ink-muted">
                {tr("reportBuilder.cohortHint", {
                  activity: fieldLabel(entity, cohort.activityField),
                  cohort: fieldLabel(entity, cohort.cohortField),
                })}
              </p>
              <div className="overflow-x-auto rounded-lg border border-line bg-white">
                <table className="min-w-full text-sm">
                  <thead className="bg-surface-soft text-ink-muted">
                    <tr>
                      <th className="px-3 py-2 text-start font-medium">
                        {tr("reportBuilder.cohortColumn")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.cohortSize")}
                      </th>
                      {Array.from({ length: cohort.retentionBuckets }, (_, k) => (
                        <th key={k} className="px-3 py-2 text-end font-medium">
                          {tr("reportBuilder.cohortOffset", { offset: formatCount(k) })}
                        </th>
                      ))}
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.cohortBefore")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.cohortBeyond")}
                      </th>
                      <th className="px-3 py-2 text-end font-medium">
                        {tr("reportBuilder.cohortWithout")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {cohort.rows.map((r) => (
                      <tr key={r.cohort} className="border-t border-line">
                        <th className="px-3 py-2 text-start font-medium text-ink">{r.cohort}</th>
                        <td className="px-3 py-2 text-end">{formatCount(r.size)}</td>
                        {r.cells.map((c) => (
                          <td key={c.offset} className="px-3 py-2 text-end">
                            <span className="block">{formatCount(c.count)}</span>
                            <span className="block text-xs text-ink-muted">
                              {percent(c.percent)}
                            </span>
                          </td>
                        ))}
                        <td className="px-3 py-2 text-end">{formatCount(r.beforeCohort)}</td>
                        <td className="px-3 py-2 text-end">{formatCount(r.beyondWindow)}</td>
                        <td className="px-3 py-2 text-end">{formatCount(r.withoutEvent)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {cohort.truncated && (
                <p className="text-sm text-ink-muted">
                  {tr("reportBuilder.cohortTruncated", {
                    shown: formatCount(cohort.cohortsShown),
                    total: formatCount(cohort.cohortsTotal),
                  })}
                </p>
              )}
              {onCohortsBefore !== undefined && (
                <div className="flex flex-wrap gap-3">
                  {cohort.earlier === true && cohort.rows[0] !== undefined && (
                    <button
                      type="button"
                      onClick={() => onCohortsBefore(cohort.rows[0].cohort)}
                      className="text-sm font-semibold text-brand-700 hover:underline"
                    >
                      {tr("reportBuilder.cohortEarlier")}
                    </button>
                  )}
                  {cohort.range?.before !== undefined && cohort.range.before !== null && (
                    <button
                      type="button"
                      onClick={() => onCohortsBefore(null)}
                      className="text-sm font-semibold text-brand-700 hover:underline"
                    >
                      {tr("reportBuilder.cohortLatest")}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
