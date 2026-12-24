"use client";

// Build, preview, save and share a report (ADR-0578), or open one somebody shared. The form offers
// what the console can tell a field is good for; the server checks the definition again under the
// viewer's own grants and refuses anything else by name, which is shown here as it was answered.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";

import { aggregateLabel, fieldLabel, ReportResultView } from "@/components/ReportResultView";
import { RefusalNotice } from "@/components/RefusalNotice";
import { ReportSchedulePanel } from "@/components/ReportSchedulePanel";
import { Topbar } from "@/components/Topbar";
import { backArrow, currentLocale, tr } from "@/lib/i18n";
import {
  DATE_BUCKETS,
  FILTER_OPS,
  TIME_BUCKETS,
  ROW_LIMIT_MAX,
  SHARINGS,
  aggregateFnsFor,
  aggregateKey,
  columnKey,
  deleteReport,
  editReport,
  emptyDefinition,
  exportHref,
  getSavedReport,
  groupKey,
  isDateField,
  isGroupableField,
  isTimeField,
  previewReport,
  runSavedReport,
  saveReport,
  sortKeys,
  tidyDefinition,
  viaFields,
  type AggregateFn,
  type DateBucket,
  type FilterOp,
  type ReportDefinition,
  type ReportResult,
  type SavedReport,
  type Sharing,
} from "@/lib/report-builder";
import { canAccess, entityByName, roleLabel, useSchema, type UiEntitySchema } from "@/lib/schema";

const inputClass = "rounded border border-line bg-white px-2 py-1 text-sm";

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-white p-4">
      <h2 className="mb-3 text-sm font-semibold text-ink">{title}</h2>
      {children}
    </section>
  );
}

export default function ReportBuilderPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): ReactElement {
  const { id } = use(params);
  const isNew = id === "new";
  const router = useRouter();
  const { schema } = useSchema();
  const [saved, setSaved] = useState<SavedReport | null>(null);
  const [definition, setDefinition] = useState<ReportDefinition | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [sharing, setSharing] = useState<Sharing>("private");
  const [sharedRoles, setSharedRoles] = useState<readonly string[]>([]);
  const [result, setResult] = useState<ReportResult | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const listable = useMemo(
    () => (schema?.entities ?? []).filter((e) => canAccess(schema, e, "list")),
    [schema],
  );

  useEffect(() => {
    if (isNew) return;
    let alive = true;
    // The definition and sharing are read first, so a report that no longer runs for this viewer
    // still opens for its owner to fix; the run is a separate request whose refusal is shown below.
    getSavedReport(id)
      .then((r) => {
        if (!alive) return;
        setSaved(r);
        setDefinition(r.definition);
        setName(r.name);
        setDescription(r.description ?? "");
        setSharing(r.sharing);
        setSharedRoles(r.sharedRoles);
        return runSavedReport(id).then((run) => {
          if (alive) setResult(run);
        });
      })
      .catch((e: unknown) => {
        if (alive) setFailure(e);
      });
    return () => {
      alive = false;
    };
  }, [id, isNew]);

  useEffect(() => {
    if (isNew && definition === null && listable.length > 0)
      setDefinition(emptyDefinition(listable[0].name));
  }, [isNew, definition, listable]);

  const editing = isNew || saved?.canEdit === true;
  const entity: UiEntitySchema | undefined =
    definition === null ? undefined : entityByName(schema, definition.entity);

  const change = (next: ReportDefinition): void => {
    setDefinition(tidyDefinition(next));
    setNotice(null);
  };

  const preview = async (): Promise<void> => {
    if (definition === null) return;
    setBusy(true);
    setFailure(null);
    try {
      setResult(await previewReport(definition));
    } catch (e) {
      setFailure(e);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const persist = async (asCopy: boolean): Promise<void> => {
    if (definition === null) return;
    setBusy(true);
    setFailure(null);
    try {
      const input = {
        name: asCopy ? tr("reportBuilder.copyName", { name }) : name,
        description: description.trim() === "" ? null : description,
        sharing: asCopy ? ("private" as const) : sharing,
        sharedRoles: asCopy || sharing !== "roles" ? [] : sharedRoles,
        definition,
      };
      if (saved !== null && !asCopy) {
        const next = await editReport(saved.id, saved.version, input);
        setSaved(next);
        setNotice(tr("reportBuilder.saved"));
      } else {
        const next = await saveReport(input);
        router.replace(`/reports/builder/${next.id}`);
      }
    } catch (e) {
      setFailure(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (saved === null || !window.confirm(tr("reportBuilder.confirmDelete", { name: saved.name })))
      return;
    setBusy(true);
    try {
      await deleteReport(saved.id);
      router.replace("/reports/builder");
    } catch (e) {
      setFailure(e);
      setBusy(false);
    }
  };

  const title = isNew ? tr("reportBuilder.newReport") : (saved?.name ?? tr("reportBuilder.title"));

  return (
    <>
      <Topbar title={title} subtitle={entity?.label ?? tr("reportBuilder.subtitle")} />
      <div className="space-y-4 px-4 py-6 md:px-8">
        <Link href="/reports/builder" className="text-sm text-brand-700 hover:underline">
          {tr("reportBuilder.back", { arrow: backArrow() })}
        </Link>
        {saved !== null && !saved.canEdit && (
          <p className="text-sm text-ink-muted">{tr("reportBuilder.sharedNote")}</p>
        )}

        {editing && definition !== null && (
          <Builder
            schema={schema}
            listable={listable}
            definition={definition}
            entity={entity}
            onChange={change}
          />
        )}

        {editing && definition !== null && (
          <Section title={tr("reportBuilder.saveSection")}>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-xs text-ink-muted">
                {tr("reportBuilder.name")}
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={200}
                  className={`mt-1 block w-full ${inputClass}`}
                />
              </label>
              <label className="text-xs text-ink-muted">
                {tr("reportBuilder.description")}
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  maxLength={2000}
                  className={`mt-1 block w-full ${inputClass}`}
                />
              </label>
              <label className="text-xs text-ink-muted">
                {tr("reportBuilder.sharing")}
                <select
                  value={sharing}
                  onChange={(e) => setSharing(e.target.value as Sharing)}
                  className={`mt-1 block w-full ${inputClass}`}
                >
                  {SHARINGS.map((s) => (
                    <option key={s} value={s}>
                      {tr(`reportBuilder.sharing.${s}`)}
                    </option>
                  ))}
                </select>
              </label>
              {sharing === "roles" && (
                <fieldset className="text-xs text-ink-muted">
                  <legend>{tr("reportBuilder.sharedRoles")}</legend>
                  <div className="mt-1 flex flex-wrap gap-3">
                    {(schema?.roles ?? []).map((r) => (
                      <label
                        key={r.name}
                        className="inline-flex items-center gap-1 text-sm text-ink"
                      >
                        <input
                          type="checkbox"
                          checked={sharedRoles.includes(r.name)}
                          onChange={(e) =>
                            setSharedRoles(
                              e.target.checked
                                ? [...sharedRoles, r.name]
                                : sharedRoles.filter((x) => x !== r.name),
                            )
                          }
                        />
                        {roleLabel(schema, r.name)}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </div>
            <p className="mt-2 text-xs text-ink-faint">{tr("reportBuilder.sharingNote")}</p>
          </Section>
        )}

        <div className="flex flex-wrap items-center gap-3">
          {editing && (
            <button
              type="button"
              onClick={() => void preview()}
              disabled={busy || definition === null}
              className="rounded-lg border border-line bg-white px-4 py-2 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-50"
            >
              {busy ? tr("reportBuilder.running") : tr("reportBuilder.preview")}
            </button>
          )}
          {editing && (
            <button
              type="button"
              onClick={() => void persist(false)}
              disabled={busy || name.trim() === ""}
              className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
            >
              {tr("reportBuilder.save")}
            </button>
          )}
          {saved !== null && !saved.canEdit && definition !== null && (
            <button
              type="button"
              onClick={() => void persist(true)}
              disabled={busy}
              className="rounded-lg border border-line bg-white px-4 py-2 text-sm font-semibold text-ink hover:bg-surface-soft disabled:opacity-50"
            >
              {tr("reportBuilder.saveCopy")}
            </button>
          )}
          {saved !== null && (
            <a
              href={exportHref(saved.id, currentLocale())}
              className="rounded-lg border border-line bg-white px-4 py-2 text-sm font-semibold text-ink hover:bg-surface-soft"
            >
              {tr("reportBuilder.exportCsv")}
            </a>
          )}
          {saved?.canEdit === true && (
            <button
              type="button"
              onClick={() => void remove()}
              disabled={busy}
              className="rounded-lg px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              {tr("reportBuilder.delete")}
            </button>
          )}
          {notice !== null && <span className="text-sm text-emerald-700">{notice}</span>}
        </div>

        {failure !== null && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            <RefusalNotice
              error={failure}
              operation={
                isNew ? "POST /v1/report-builder/preview" : `GET /v1/report-builder/reports/${id}`
              }
            />
          </div>
        )}
        {result !== null && <ReportResultView schema={schema} result={result} />}
        {saved !== null && <ReportSchedulePanel reportId={saved.id} />}
        {!isNew && saved === null && failure === null && (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        )}
      </div>
    </>
  );
}

function Builder({
  schema,
  listable,
  definition: d,
  entity,
  onChange,
}: {
  readonly schema: ReturnType<typeof useSchema>["schema"];
  readonly listable: readonly UiEntitySchema[];
  readonly definition: ReportDefinition;
  readonly entity: UiEntitySchema | undefined;
  readonly onChange: (d: ReportDefinition) => void;
}) {
  const fields = entity?.fields ?? [];
  const grouped = d.groupBy.length > 0;
  const filterable = fields.filter((f) => entity?.filterableFields.includes(f.name));
  const targetOf = (name: string): UiEntitySchema | undefined => {
    const t = fields.find((f) => f.name === name)?.referenceTarget;
    return t === undefined ? undefined : entityByName(schema, t);
  };
  const measurable = fields.filter((f) => aggregateFnsFor(f).length > 0);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section title={tr("reportBuilder.recordType")}>
        <select
          value={d.entity}
          onChange={(e) => onChange(emptyDefinition(e.target.value))}
          className={`w-full ${inputClass}`}
        >
          {listable.map((e) => (
            <option key={e.name} value={e.name}>
              {e.label}
            </option>
          ))}
        </select>
        <label className="mt-3 block text-xs text-ink-muted">
          {tr("reportBuilder.rowLimit")}
          <input
            type="number"
            min={1}
            max={ROW_LIMIT_MAX}
            value={d.limit}
            onChange={(e) =>
              onChange({
                ...d,
                limit: Math.max(1, Math.min(ROW_LIMIT_MAX, Number(e.target.value) || 1)),
              })
            }
            className={`mt-1 block w-32 ${inputClass}`}
          />
        </label>
      </Section>

      <Section title={tr("reportBuilder.groups")}>
        <p className="mb-2 text-xs text-ink-faint">{tr("reportBuilder.groupsHint")}</p>
        {d.groupBy.map((g, i) => {
          const f = fields.find((x) => x.name === g.field);
          const target = targetOf(g.field);
          return (
            <div key={i} className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-sm text-ink">{fieldLabel(entity, g.field)}</span>
              {target !== undefined && (
                <select
                  value={g.via ?? ""}
                  onChange={(e) =>
                    onChange({
                      ...d,
                      groupBy: d.groupBy.map((x, j) =>
                        j === i
                          ? {
                              field: x.field,
                              ...(e.target.value === "" ? {} : { via: e.target.value }),
                              ...(x.bucket !== undefined ? { bucket: x.bucket } : {}),
                            }
                          : x,
                      ),
                    })
                  }
                  className={inputClass}
                  aria-label={tr("reportBuilder.showAs")}
                >
                  <option value="">{tr("reportBuilder.showReference")}</option>
                  {viaFields(target).map((t) => (
                    <option key={t.name} value={t.name}>
                      {tr("reportBuilder.showField", { field: t.label })}
                    </option>
                  ))}
                </select>
              )}
              {f !== undefined && isDateField(f) && (
                <select
                  value={g.bucket ?? (f.input === "datetime" ? "month" : "")}
                  onChange={(e) =>
                    onChange({
                      ...d,
                      groupBy: d.groupBy.map((x, j) =>
                        j === i
                          ? {
                              field: x.field,
                              ...(e.target.value === ""
                                ? {}
                                : { bucket: e.target.value as DateBucket }),
                            }
                          : x,
                      ),
                    })
                  }
                  className={inputClass}
                  aria-label={tr("reportBuilder.bucketLabel")}
                >
                  {f.input === "date" && (
                    <option value="">{tr("reportBuilder.bucket.none")}</option>
                  )}
                  {DATE_BUCKETS.map((b) => (
                    <option key={b} value={b}>
                      {tr(`reportBuilder.bucket.${b}`)}
                    </option>
                  ))}
                </select>
              )}
              {f !== undefined && isTimeField(f) && (
                <select
                  value={g.bucket ?? ""}
                  onChange={(e) =>
                    onChange({
                      ...d,
                      groupBy: d.groupBy.map((x, j) =>
                        j === i
                          ? {
                              field: x.field,
                              ...(e.target.value === ""
                                ? {}
                                : { bucket: e.target.value as DateBucket }),
                            }
                          : x,
                      ),
                    })
                  }
                  className={inputClass}
                  aria-label={tr("reportBuilder.timeBucketLabel")}
                >
                  <option value="">{tr("reportBuilder.bucket.exactTime")}</option>
                  {TIME_BUCKETS.map((b) => (
                    <option key={b} value={b}>
                      {tr(`reportBuilder.bucket.${b}`)}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={() => onChange({ ...d, groupBy: d.groupBy.filter((_, j) => j !== i) })}
                className="text-xs text-red-700 hover:underline"
              >
                {tr("reportBuilder.remove")}
              </button>
            </div>
          );
        })}
        {d.groupBy.length < 2 && (
          <select
            value=""
            onChange={(e) => {
              const f = fields.find((x) => x.name === e.target.value);
              if (f === undefined) return;
              onChange({
                ...d,
                groupBy: [
                  ...d.groupBy,
                  { field: f.name, ...(f.input === "datetime" ? { bucket: "month" } : {}) },
                ],
                aggregates: d.aggregates.length === 0 ? [{ fn: "count" }] : d.aggregates,
              });
            }}
            className={inputClass}
          >
            <option value="">{tr("reportBuilder.addGroup")}</option>
            {fields
              .filter((f) => isGroupableField(f) && !d.groupBy.some((g) => g.field === f.name))
              .map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
          </select>
        )}
      </Section>

      {!grouped && (
        <Section title={tr("reportBuilder.columns")}>
          <div className="max-h-72 space-y-1 overflow-y-auto">
            {fields
              .filter((f) => f.input !== "textarea")
              .map((f) => {
                const target = targetOf(f.name);
                const chosen = d.columns.filter((c) => c.field === f.name);
                return (
                  <div key={f.name} className="flex flex-wrap items-center gap-2 text-sm">
                    <label className="inline-flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={chosen.some((c) => c.via === undefined)}
                        onChange={(e) =>
                          onChange({
                            ...d,
                            columns: e.target.checked
                              ? [...d.columns, { field: f.name }]
                              : d.columns.filter(
                                  (c) => !(c.field === f.name && c.via === undefined),
                                ),
                          })
                        }
                      />
                      {f.label}
                    </label>
                    {target !== undefined && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (e.target.value === "") return;
                          if (
                            d.columns.some(
                              (c) =>
                                columnKey(c.field, c.via) === columnKey(f.name, e.target.value),
                            )
                          )
                            return;
                          onChange({
                            ...d,
                            columns: [...d.columns, { field: f.name, via: e.target.value }],
                          });
                        }}
                        className="rounded border border-line px-1 py-0.5 text-xs"
                        aria-label={tr("reportBuilder.addThrough", { field: f.label })}
                      >
                        <option value="">
                          {tr("reportBuilder.addThrough", { field: f.label })}
                        </option>
                        {viaFields(target).map((t) => (
                          <option key={t.name} value={t.name}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    )}
                    {chosen
                      .filter((c) => c.via !== undefined)
                      .map((c) => (
                        <button
                          key={c.via}
                          type="button"
                          onClick={() =>
                            onChange({
                              ...d,
                              columns: d.columns.filter(
                                (x) => !(x.field === c.field && x.via === c.via),
                              ),
                            })
                          }
                          className="rounded bg-brand-50 px-2 py-0.5 text-xs text-brand-700"
                          title={tr("reportBuilder.remove")}
                        >
                          {tr("reportBuilder.through", {
                            from: f.label,
                            to: fieldLabel(target, c.via ?? ""),
                          })}
                        </button>
                      ))}
                  </div>
                );
              })}
          </div>
        </Section>
      )}

      <Section title={tr("reportBuilder.totalsSection")}>
        {d.aggregates.map((a, i) => (
          <div key={aggregateKey(a.fn, a.field)} className="mb-2 flex items-center gap-2 text-sm">
            <span>{aggregateLabel(entity, a.fn, a.field ?? null)}</span>
            <button
              type="button"
              onClick={() => onChange({ ...d, aggregates: d.aggregates.filter((_, j) => j !== i) })}
              className="text-xs text-red-700 hover:underline"
            >
              {tr("reportBuilder.remove")}
            </button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          {!d.aggregates.some((a) => a.fn === "count") && (
            <button
              type="button"
              onClick={() => onChange({ ...d, aggregates: [...d.aggregates, { fn: "count" }] })}
              className="rounded border border-line px-2 py-1 text-xs"
            >
              {tr("reportBuilder.addCount")}
            </button>
          )}
          <select
            value=""
            onChange={(e) => {
              const [fn, field] = e.target.value.split("|");
              if (fn === undefined || field === undefined) return;
              if (
                d.aggregates.some(
                  (a) => aggregateKey(a.fn, a.field) === aggregateKey(fn as AggregateFn, field),
                )
              )
                return;
              onChange({ ...d, aggregates: [...d.aggregates, { fn: fn as AggregateFn, field }] });
            }}
            className={inputClass}
          >
            <option value="">{tr("reportBuilder.addTotal")}</option>
            {measurable.flatMap((f) =>
              aggregateFnsFor(f).map((fn) => (
                <option key={`${fn}|${f.name}`} value={`${fn}|${f.name}`}>
                  {aggregateLabel(entity, fn, f.name)}
                </option>
              )),
            )}
          </select>
        </div>
        <p className="mt-2 text-xs text-ink-faint">{tr("reportBuilder.moneyNote")}</p>
      </Section>

      <Section title={tr("reportBuilder.filters")}>
        {d.filters.map((flt, i) => (
          <div key={i} className="mb-2 flex flex-wrap items-center gap-2">
            <select
              value={flt.field}
              onChange={(e) =>
                onChange({
                  ...d,
                  filters: d.filters.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)),
                })
              }
              className={inputClass}
              aria-label={tr("reportBuilder.filterField")}
            >
              {filterable.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
            </select>
            <select
              value={flt.op}
              onChange={(e) =>
                onChange({
                  ...d,
                  filters: d.filters.map((x, j) =>
                    j === i ? { ...x, op: e.target.value as FilterOp } : x,
                  ),
                })
              }
              className={inputClass}
              aria-label={tr("reportBuilder.filterOp")}
            >
              {FILTER_OPS.map((op) => (
                <option key={op} value={op}>
                  {tr(`reportBuilder.op.${op}`)}
                </option>
              ))}
            </select>
            <input
              value={flt.value}
              onChange={(e) =>
                onChange({
                  ...d,
                  filters: d.filters.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)),
                })
              }
              className={inputClass}
              aria-label={tr("reportBuilder.filterValue")}
            />
            <button
              type="button"
              onClick={() => onChange({ ...d, filters: d.filters.filter((_, j) => j !== i) })}
              className="text-xs text-red-700 hover:underline"
            >
              {tr("reportBuilder.remove")}
            </button>
          </div>
        ))}
        {filterable.length > 0 ? (
          <button
            type="button"
            onClick={() =>
              onChange({
                ...d,
                filters: [...d.filters, { field: filterable[0].name, op: "eq", value: "" }],
              })
            }
            className="rounded border border-line px-2 py-1 text-xs"
          >
            {tr("reportBuilder.addFilter")}
          </button>
        ) : (
          <p className="text-xs text-ink-faint">{tr("reportBuilder.noFilters")}</p>
        )}
      </Section>

      <Section title={tr("reportBuilder.sortSection")}>
        {sortKeys(d).length === 0 ? (
          <p className="text-xs text-ink-faint">{tr("reportBuilder.noSort")}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={d.sort[0]?.key ?? ""}
              onChange={(e) =>
                onChange({
                  ...d,
                  sort:
                    e.target.value === ""
                      ? []
                      : [{ key: e.target.value, direction: d.sort[0]?.direction ?? "asc" }],
                })
              }
              className={inputClass}
              aria-label={tr("reportBuilder.sortBy")}
            >
              <option value="">{tr("reportBuilder.defaultOrder")}</option>
              {sortKeys(d).map((k) => {
                const g = d.groupBy.find((x) => groupKey(x.field, x.via, x.bucket) === k);
                const a = d.aggregates.find((x) => aggregateKey(x.fn, x.field) === k);
                return (
                  <option key={k} value={k}>
                    {a !== undefined
                      ? aggregateLabel(entity, a.fn, a.field ?? null)
                      : fieldLabel(entity, g?.field ?? k)}
                  </option>
                );
              })}
            </select>
            <select
              value={d.sort[0]?.direction ?? "asc"}
              disabled={d.sort.length === 0}
              onChange={(e) =>
                onChange({
                  ...d,
                  sort: d.sort.map((s, j) =>
                    j === 0 ? { ...s, direction: e.target.value as "asc" | "desc" } : s,
                  ),
                })
              }
              className={inputClass}
              aria-label={tr("reportBuilder.direction")}
            >
              <option value="asc">{tr("reportBuilder.ascending")}</option>
              <option value="desc">{tr("reportBuilder.descending")}</option>
            </select>
          </div>
        )}
      </Section>
    </div>
  );
}
