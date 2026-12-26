"use client";

// A declared pivot, funnel or cohort report (ADR-0627), laid out from what the server answered. The
// figures are the server's: this component arranges them and never computes one, and a part the
// server did not compute says so rather than being left blank.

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
  type AnalyticsNotComputed,
  type DeclaredRunResult,
  type PivotAnswer,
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
  readonly result: DeclaredRunResult;
  readonly pivot: PivotAnswer;
}) {
  const groupOf = (key: string) => result.groups.find((g) => g.key === key);
  const rowGroup = groupOf(pivot.rowKey);
  const colGroup = groupOf(pivot.columnKey);
  const measures = pivot.measureKeys
    .map((k) => result.aggregates.find((a) => a.key === k))
    .filter((a): a is NonNullable<typeof a> => a !== undefined);
  const keyCell = (
    group: typeof rowGroup,
    key: string | number | boolean | null,
    label: string | number | boolean | null,
  ) => {
    if (group === undefined) return <>{String(key)}</>;
    if (group.via !== null && label !== null) return <>{String(label)}</>;
    return <ValueCell schema={schema} entity={entity} field={group.field} value={key} />;
  };
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold text-ink">{tr("reportBuilder.pivotTitle")}</h2>
      <div className="overflow-x-auto rounded-lg border border-line bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-surface-soft text-ink-muted">
            <tr>
              <th className="px-3 py-2 text-start font-medium">
                {rowGroup === undefined ? pivot.rowKey : fieldLabel(entity, rowGroup.field)}
              </th>
              {pivot.columns.map((c) => (
                <th key={String(c.key)} className="px-3 py-2 text-end font-medium">
                  {keyCell(colGroup, c.key, c.label)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pivot.rows.map((r) => (
              <tr key={String(r.key)} className="border-t border-line">
                <th className="px-3 py-2 text-start font-medium text-ink">
                  {keyCell(rowGroup, r.key, r.label)}
                </th>
                {r.cells.map((cell, i) => (
                  <td key={i} className="px-3 py-2 text-end align-top">
                    {cell === null ? (
                      <span className="text-ink-faint">{tr("reportBuilder.pivotEmptyCell")}</span>
                    ) : (
                      <span className="flex flex-col items-end gap-1">
                        {measures.map((m) => (
                          <span key={m.key} title={aggregateLabel(entity, m.fn, m.field)}>
                            <AggregateCell value={cell[m.key]} measure={m.measure} />
                          </span>
                        ))}
                      </span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
}: {
  readonly schema: UiSchema | null;
  readonly result: DeclaredRunResult;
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
              {funnel.window !== null && (
                <p className="text-sm text-ink-muted">
                  {tr("reportBuilder.funnelWindow", {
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
            </>
          )}
        </section>
      )}
    </div>
  );
}
