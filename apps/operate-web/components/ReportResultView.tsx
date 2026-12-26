"use client";

// One run of a report (ADR-0578), rendered from what the server answered: the rows, the totals, and
// — as plainly as the figures — what was withheld from this viewer, how far the read looked and
// whether the rows were cut.

import { ReferenceLabel } from "@/components/ReferenceLabel";
import { formatCell, formatCount, functionalCurrency } from "@/lib/format";
import { tr } from "@/lib/i18n";
import type { AggregateValue, ReportResult, Scalar } from "@/lib/report-builder";
import { entityByName, enumLabel, type UiEntitySchema, type UiSchema } from "@/lib/schema";

function fieldOf(entity: UiEntitySchema | undefined, name: string) {
  return entity?.fields.find((f) => f.name === name);
}

export function fieldLabel(entity: UiEntitySchema | undefined, name: string): string {
  if (name === "id") return tr("reportBuilder.idField");
  return fieldOf(entity, name)?.label ?? name;
}

/** A value of one field, shown the way the record page shows it. */
export function ValueCell({
  schema,
  entity,
  field,
  value,
  currency,
}: {
  readonly schema: UiSchema | null;
  readonly entity: UiEntitySchema | undefined;
  readonly field: string;
  readonly value: Scalar;
  readonly currency?: string | null;
}) {
  if (value === null) return <span className="text-ink-faint">{tr("reportBuilder.none")}</span>;
  const f = fieldOf(entity, field);
  if (f?.input === "reference" && f.referenceTarget !== undefined && typeof value === "string") {
    return <ReferenceLabel schema={schema} target={f.referenceTarget} id={value} />;
  }
  if (f?.input === "select" && typeof value === "string") return <>{enumLabel(f, value)}</>;
  if (f?.input === "boolean" || typeof value === "boolean")
    return <>{value === true ? tr("reportBuilder.yes") : tr("reportBuilder.no")}</>;
  if (f?.input === "date") return <>{formatCell(value, "date")}</>;
  if (f?.decimal?.money !== undefined) {
    return (
      <>
        {formatCell(
          value,
          "money",
          f.decimal.money === "functional" ? functionalCurrency() : (currency ?? null),
        )}
      </>
    );
  }
  return <>{String(value)}</>;
}

export function AggregateCell({
  value,
  measure,
}: {
  readonly value: AggregateValue | undefined;
  readonly measure: string;
}) {
  if (value === undefined) return null;
  if ("count" in value) return <>{formatCount(value.count)}</>;
  if ("value" in value) {
    if (value.value === null)
      return <span className="text-ink-faint">{tr("reportBuilder.none")}</span>;
    return (
      <>
        {measure === "temporal"
          ? formatCell(value.value.slice(0, 10), "date")
          : formatCell(value.value, "money")}
      </>
    );
  }
  if (value.byCurrency.length === 0)
    return <span className="text-ink-faint">{tr("reportBuilder.none")}</span>;
  return (
    <span className="flex flex-col items-end">
      {value.byCurrency.map((x) => (
        <span key={x.currency ?? ""}>
          {formatCell(x.value, "money", x.currency ?? functionalCurrency())}
        </span>
      ))}
    </span>
  );
}

export function aggregateLabel(
  entity: UiEntitySchema | undefined,
  fn: string,
  field: string | null,
): string {
  if (fn === "count") return tr("reportBuilder.fnCount");
  const f = fieldLabel(entity, field ?? "");
  if (fn === "sum") return tr("reportBuilder.fnSum", { field: f });
  if (fn === "avg") return tr("reportBuilder.fnAvg", { field: f });
  if (fn === "min") return tr("reportBuilder.fnMin", { field: f });
  return tr("reportBuilder.fnMax", { field: f });
}

export function ReportResultView({
  schema,
  result,
}: {
  readonly schema: UiSchema | null;
  readonly result: ReportResult;
}) {
  const entity = entityByName(schema, result.entity);
  const shownAggregates = result.aggregates.filter((a) => a.withheld === null);
  const columnLabel = (c: ReportResult["columns"][number]): string =>
    c.via === null
      ? fieldLabel(entity, c.field)
      : tr("reportBuilder.through", {
          from: fieldLabel(entity, c.field),
          to: fieldLabel(entityByName(schema, c.target ?? ""), c.via),
        });
  const groupLabel = (g: ReportResult["groups"][number]): string => {
    const base = fieldLabel(entity, g.field);
    return g.bucket === null
      ? base
      : tr("reportBuilder.byBucket", {
          field: base,
          bucket: tr(`reportBuilder.bucket.${g.bucket}`),
        });
  };

  return (
    <div className="space-y-3">
      {result.withheld.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <p className="font-semibold">{tr("reportBuilder.withheldTitle")}</p>
          <ul className="mt-1 list-disc ps-5">
            {result.withheld.map((w) => (
              <li key={`${w.key}|${w.reason}`}>
                {tr(`reportBuilder.withheld.${w.reason}`, {
                  field: fieldLabel(entityByName(schema, w.entity), w.field),
                  entity: entityByName(schema, w.entity)?.label ?? w.entity,
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!result.scan.complete && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800">
          {tr("reportBuilder.scanIncomplete", {
            count: result.scan.recordsRead,
            ceiling: result.scan.ceiling,
          })}
        </p>
      )}
      {result.aggregation?.path === "database" && !result.aggregation.groupsComplete && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800">
          {tr("reportBuilder.groupsIncomplete", {
            count: result.aggregation.groupCount,
            ceiling: result.aggregation.groupCeiling,
          })}
        </p>
      )}
      {result.truncated && (
        <p className="text-sm text-ink-muted">
          {tr("reportBuilder.truncated", { shown: result.rowsShown, total: result.rowsTotal })}
        </p>
      )}
      {result.hops.unread > 0 && (
        <p className="text-sm text-ink-muted">
          {tr("reportBuilder.hopsUnread", { count: result.hops.unread })}
        </p>
      )}
      {result.unreadableValues > 0 && (
        <p className="text-sm text-amber-700">
          {tr("reportBuilder.unreadable", { count: result.unreadableValues })}
        </p>
      )}

      <div className="overflow-x-auto rounded-xl border border-line bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-faint">
              {result.mode === "detail" &&
                result.columns
                  .filter((c) => c.withheld === null)
                  .map((c) => (
                    <th key={c.key} className="px-3 py-2 text-start font-medium">
                      {columnLabel(c)}
                    </th>
                  ))}
              {result.mode === "grouped" &&
                result.groups.map((g) => (
                  <th key={g.key} className="px-3 py-2 text-start font-medium">
                    {groupLabel(g)}
                  </th>
                ))}
              {result.mode !== "detail" &&
                shownAggregates.map((a) => (
                  <th key={a.key} className="px-3 py-2 text-end font-medium">
                    {aggregateLabel(entity, a.fn, a.field)}
                  </th>
                ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.length === 0 && result.mode !== "totals" && (
              <tr>
                <td className="px-3 py-3 text-ink-muted" colSpan={99}>
                  {tr("reportBuilder.noRows")}
                </td>
              </tr>
            )}
            {result.mode === "detail" &&
              result.rows.map((row, i) =>
                "cells" in row ? (
                  <tr key={row.id ?? i} className="border-b border-line/60 last:border-0">
                    {result.columns
                      .filter((c) => c.withheld === null)
                      .map((c) => (
                        <td key={c.key} className="px-3 py-2">
                          {c.via === null ? (
                            <ValueCell
                              schema={schema}
                              entity={entity}
                              field={c.field}
                              value={row.cells[c.key] ?? null}
                              currency={
                                typeof row.cells["currency"] === "string"
                                  ? row.cells["currency"]
                                  : null
                              }
                            />
                          ) : (
                            <ValueCell
                              schema={schema}
                              entity={entityByName(schema, c.target ?? "")}
                              field={c.via}
                              value={row.cells[c.key] ?? null}
                            />
                          )}
                        </td>
                      ))}
                  </tr>
                ) : null,
              )}
            {result.mode === "grouped" &&
              result.rows.map((row, i) =>
                "keys" in row ? (
                  <tr key={i} className="border-b border-line/60 last:border-0">
                    {result.groups.map((g) => (
                      <td key={g.key} className="px-3 py-2">
                        {g.via !== null &&
                        g.labelWithheld === null &&
                        row.labels[g.key] !== undefined &&
                        row.labels[g.key] !== null ? (
                          String(row.labels[g.key])
                        ) : g.bucket !== null ? (
                          row.keys[g.key] === null ? (
                            <span className="text-ink-faint">{tr("reportBuilder.none")}</span>
                          ) : (
                            String(row.keys[g.key])
                          )
                        ) : (
                          <ValueCell
                            schema={schema}
                            entity={entity}
                            field={g.field}
                            value={row.keys[g.key] ?? null}
                          />
                        )}
                      </td>
                    ))}
                    {shownAggregates.map((a) => (
                      <td key={a.key} className="px-3 py-2 text-end tabular-nums">
                        <AggregateCell value={row.values[a.key]} measure={a.measure} />
                      </td>
                    ))}
                  </tr>
                ) : null,
              )}
          </tbody>
          {shownAggregates.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-soft font-semibold">
                {result.mode === "detail" ? (
                  <td className="px-3 py-2" colSpan={99}>
                    <span className="me-4">{tr("reportBuilder.totals")}</span>
                    {shownAggregates.map((a) => (
                      <span key={a.key} className="me-6 inline-flex gap-2">
                        <span className="text-ink-muted">
                          {aggregateLabel(entity, a.fn, a.field)}
                        </span>
                        <AggregateCell value={result.totals[a.key]} measure={a.measure} />
                      </span>
                    ))}
                  </td>
                ) : (
                  <>
                    {result.groups.map((g, i) => (
                      <td key={g.key} className="px-3 py-2">
                        {i === 0 ? tr("reportBuilder.totals") : null}
                      </td>
                    ))}
                    {shownAggregates.map((a) => (
                      <td key={a.key} className="px-3 py-2 text-end tabular-nums">
                        <AggregateCell value={result.totals[a.key]} measure={a.measure} />
                      </td>
                    ))}
                  </>
                )}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="text-xs text-ink-faint">
        {tr(
          result.aggregation?.path === "database"
            ? "reportBuilder.readInDatabase"
            : "reportBuilder.readNote",
          { count: result.scan.recordsRead },
        )}
      </p>
    </div>
  );
}
