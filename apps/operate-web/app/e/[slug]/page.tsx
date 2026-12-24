"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Badge } from "@/components/Badge";
import { RefusalNotice, type RefusalFailure } from "@/components/RefusalNotice";
import { ColumnChooser } from "@/components/ColumnChooser";
import { FieldInput } from "@/components/FieldInput";
import { ReadBillPanel } from "@/components/ReadBillPanel";
import { ReceiveEinvoicePanel } from "@/components/ReceiveEinvoicePanel";
import { ReferenceLabel } from "@/components/ReferenceLabel";
import { Topbar } from "@/components/Topbar";
import { createRecord, deleteRecord, listRecords, runTransition, type ListResult } from "@/lib/api";
import { toCsv } from "@/lib/csv";
import { formatCell, isMoneyField, moneyFieldCurrency } from "@/lib/format";
import { invalidateReferenceCache } from "@/lib/reference-cache";
import { describeListFilter, listFilterField } from "@/lib/record-query";
import {
  canAccess,
  entityBySlug,
  fieldErrorMap,
  parseValidationErrors,
  postsAsNumber,
  slugForEntityName,
  useSchema,
  viewerRoles,
  type UiEntitySchema,
  type UiFieldSchema,
  type UiTransitionSchema,
  enumLabel,
} from "@/lib/schema";
import { tr, trn } from "@/lib/i18n";

function cellKind(field: UiFieldSchema | undefined): string | undefined {
  if (field === undefined) return undefined;
  if (field.input === "select") return "badge";
  if (field.input === "date" || field.input === "datetime") return "date";
  if (isMoneyField(field)) return "money";
  if (field.input === "email") return "email";
  return undefined;
}

export default function EntityListPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const { schema, loading } = useSchema();
  const entity = entityBySlug(schema, slug);

  if (loading) return <Shell title={tr("common.loading")} />;
  if (entity === undefined)
    return <Shell title={tr("common.unknownEntity")} note={tr("common.noEntityE", { slug })} />;
  return <EntityList key={entity.slug} entity={entity} />;
}

function Shell({ title, note }: { title: string; note?: string }) {
  return (
    <>
      <Topbar title={title} />
      <div className="px-8 py-6 text-sm text-ink-muted">{note ?? tr("common.loading")}</div>
    </>
  );
}

/**
 * The largest set the CSV export reads in full. Reaching it is *reported* — the file is named for
 * its own truncation and the screen says so — rather than truncated in silence, which is the whole
 * difference from what this bound used to mean: the drain below exited on `acc.length` with a live
 * cursor in hand and handed the file over with no marker anywhere, so a caller believed they had
 * exported every row matching the current filter.
 */
const CSV_EXPORT_MAX = 10000;

/**
 * Rows per round trip while draining. 500 because `MAX_PAGE_SIZE` is 500 server-side and
 * `clampLimit` is `Math.min(n, maxLimit)` — measured against the built runtime, `?limit=500` is
 * honoured for every entity and `?limit=5000` comes back as 500 with nothing reported. The export
 * used to ride the table's own `?limit=50`, which is 200 sequential round trips to the ceiling
 * against 20, and peak memory is unchanged either way because `acc` holds every row regardless.
 */
const CSV_EXPORT_PAGE_SIZE = 500;

/** Rows per round trip for the table itself — the figure this list has always asked for. */
const LIST_PAGE_SIZE = 50;

/**
 * Names a truncated export for what it is.
 *
 * The marker is in the **filename** and deliberately not in the file. A CSV has no comment syntax,
 * so any row carrying the notice is a data row to every spreadsheet and every `read_csv`: it lands
 * under the first column's header, and a sum over a money column either swallows it or goes NaN.
 * And a filename travels with the file to wherever it is mailed or uploaded, which the on-screen
 * notice beside it does not — the notice is read once by whoever clicked, the file is what gets
 * acted on. So both, for different readers.
 */
function csvFilename(slug: string, rows: number, truncated: boolean): string {
  return truncated ? `${slug}-truncated-${rows.toString()}-rows.csv` : `${slug}.csv`;
}

/** Moves keyboard focus to the first invalid input inside a container, scrolling it into view. */
function focusFirstInvalid(container: HTMLElement | null): void {
  if (container === null || typeof window === "undefined") return;
  requestAnimationFrame(() => {
    const el = container.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (el !== null) {
      el.focus();
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  });
}

function triggerDownload(filename: string, text: string): void {
  if (typeof window === "undefined") return;
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8;" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

type ListSortState = { field: string; order: "asc" | "desc" };

/**
 * The `?`-prefixed filter/sort/search query at a given page size, without column projection.
 *
 * One builder with the page size as a parameter, because the table and the CSV export want
 * different sizes over the identical filter — and a second `&limit=` appended to a built query
 * would be *silently ignored*: the server reads a repeated key as an array and takes the first
 * value, so the table's 50 would win over the export's 500 with nothing said.
 */
function listQueryString(
  limit: number,
  sort: ListSortState | null,
  filters: Record<string, string>,
  search: string | null,
): string {
  const p = new URLSearchParams();
  p.set("limit", limit.toString());
  if (sort !== null) {
    p.set("sort", sort.field);
    p.set("order", sort.order);
  }
  for (const [k, v] of Object.entries(filters)) if (v.trim() !== "") p.set(k, v.trim());
  if (search !== null) p.set("q", search);
  return `?${p.toString()}`;
}

interface ListUrlState {
  q: string;
  sort: ListSortState | null;
  filters: Record<string, string>;
}

/**
 * Reads the shareable list state (search / sort / filters) from the URL, validated against the
 * entity so a stale link can't push a non-sortable/non-filterable field. Filters ride under an
 * `fl_` prefix so they never collide with the create-form prefill params (raw field names).
 */
function readInitialListState(entity: UiEntitySchema): ListUrlState {
  if (typeof window === "undefined") return { q: "", sort: null, filters: {} };
  const p = new URLSearchParams(window.location.search);
  const sortField = p.get("sort");
  const sort: ListSortState | null =
    sortField !== null && entity.sortableFields.includes(sortField)
      ? { field: sortField, order: p.get("order") === "desc" ? "desc" : "asc" }
      : null;
  const filters: Record<string, string> = {};
  // `fl_<field>` is an equality filter and `fl_<field>[op]` one of the API's operators — what a
  // record question opens (ADR-0496). Forwarded only for a filterable field and a served operator.
  for (const [k, v] of p.entries()) {
    if (
      k.startsWith("fl_") &&
      v !== "" &&
      listFilterField(k.slice(3), entity.filterableFields) !== null
    ) {
      filters[k.slice(3)] = v;
    }
  }
  return { q: p.get("q") ?? "", sort, filters };
}

const COLUMNS_STORAGE_PREFIX = "operate-web:columns:";

/**
 * Restores the per-slug column choice from localStorage, dropping any stored name that no longer
 * exists on the entity (schema drift). Falls back to the entity's default `listColumns`.
 */
function loadStoredColumns(
  slug: string,
  validNames: readonly string[],
  fallback: readonly string[],
): string[] {
  if (typeof window === "undefined") return [...fallback];
  try {
    const raw = window.localStorage.getItem(COLUMNS_STORAGE_PREFIX + slug);
    if (raw === null) return [...fallback];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...fallback];
    const valid = parsed.filter(
      (c): c is string => typeof c === "string" && validNames.includes(c),
    );
    return valid.length > 0 ? valid : [...fallback];
  } catch {
    return [...fallback];
  }
}

function storeColumns(slug: string, columns: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COLUMNS_STORAGE_PREFIX + slug, JSON.stringify(columns));
  } catch {
    // localStorage may be full or disabled (private mode) — the choice just won't persist.
  }
}

function EntityList({ entity }: { entity: UiEntitySchema }) {
  const { schema } = useSchema();
  const initialState = useMemo(() => readInitialListState(entity), [entity]);
  const [data, setData] = useState<ReadonlyArray<Record<string, unknown>>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The caught refusal behind `error`, explained rather than printed while `error` is still its
  // message (ADR-0495); a sentence the page wrote itself leaves it unmatched and is shown as written.
  const [failure, setFailure] = useState<RefusalFailure | null>(null);
  const fail = useCallback((e: unknown, operation: string): void => {
    const message = e instanceof Error ? e.message : String(e);
    setError(message);
    setFailure({ err: e, operation, message });
  }, []);
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [q, setQ] = useState(initialState.q);
  const [debouncedQ, setDebouncedQ] = useState(initialState.q);
  // Server-side search when the entity has searchable (text) fields; else fall back to a
  // client-side filter over the loaded rows.
  const serverSearch = entity.searchableFields.length > 0;

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  const [sort, setSort] = useState<ListSortState | null>(initialState.sort);
  const [filters, setFilters] = useState<Record<string, string>>(initialState.filters);

  // Which columns the table renders. Seeded from the per-slug localStorage choice (or the entity's
  // default `listColumns`), then unioned with any field arriving pre-filtered via a deep link so its
  // filter input surfaces. Ordered by the entity's field order for stable headers.
  const [visibleColumns, setVisibleColumns] = useState<readonly string[]>(() => {
    const validNames = entity.fields.map((f) => f.name);
    const stored = loadStoredColumns(entity.slug, validNames, entity.listColumns);
    const wanted = new Set([
      ...stored,
      ...Object.keys(initialState.filters).map(
        (k) => listFilterField(k, entity.filterableFields) ?? k,
      ),
    ]);
    return entity.fields.filter((f) => wanted.has(f.name)).map((f) => f.name);
  });
  useEffect(() => {
    storeColumns(entity.slug, visibleColumns);
  }, [entity.slug, visibleColumns]);

  // Mirror the list state into the URL (replace, not push — no history spam) so the view is
  // shareable and survives a refresh. Preserves any unrelated params (e.g. ?new=1 + prefill).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    for (const k of ["q", "sort", "order"]) p.delete(k);
    for (const k of [...p.keys()]) if (k.startsWith("fl_")) p.delete(k);
    if (debouncedQ.trim() !== "") p.set("q", debouncedQ.trim());
    if (sort !== null) {
      p.set("sort", sort.field);
      p.set("order", sort.order);
    }
    for (const [k, v] of Object.entries(filters)) if (v.trim() !== "") p.set(`fl_${k}`, v.trim());
    const qs = p.toString();
    window.history.replaceState(
      null,
      "",
      qs === "" ? window.location.pathname : `${window.location.pathname}?${qs}`,
    );
  }, [debouncedQ, sort, filters]);
  const canCreate = canAccess(schema, entity, "create");
  const canDelete = canAccess(schema, entity, "delete");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);
  /** What the last export left behind, or null when it read the whole set. */
  const [exportTruncated, setExportTruncated] = useState<{ rows: number; filename: string } | null>(
    null,
  );
  const [bulkBusy, setBulkBusy] = useState(false);
  const [transitionBusy, setTransitionBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Lifecycle transitions the viewer's role may fire (distinct by name), for bulk application.
  const bulkTransitions = useMemo(() => {
    if (entity.stateField === null) return [] as UiTransitionSchema[];
    const roles = viewerRoles(schema);
    const seen = new Set<string>();
    const out: UiTransitionSchema[] = [];
    for (const t of entity.transitions) {
      if (roles.length > 0 && !t.roles.some((r) => roles.includes(r))) continue;
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
    return out;
  }, [entity, schema]);
  const [showNew, setShowNew] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("new") === "1",
  );
  // "Read a bill" (ADR-0498): the AI proposes, the create form below is where the person commits.
  // `key` remounts the form so a second document replaces the first proposal rather than merging.
  const readsBills = entity.name === "Bill" && canCreate;
  const [showReadBill, setShowReadBill] = useState(false);
  const [showReceiveEinvoice, setShowReceiveEinvoice] = useState(false);
  const [proposal, setProposal] = useState<{
    readonly values: Record<string, string>;
    readonly n: number;
  } | null>(null);
  // Seed the create form from query params matching field names (e.g. a "Raise WHT
  // certificate" link prefills invoice_id/account_id/currency). Generic across entities.
  const initialValues = useMemo(() => {
    if (typeof window === "undefined") return {};
    const params = new URLSearchParams(window.location.search);
    const out: Record<string, string> = {};
    for (const f of entity.fields) {
      const v = params.get(f.name);
      if (v !== null && v !== "") out[f.name] = v;
    }
    return out;
  }, [entity]);

  const fieldByName = useMemo(() => {
    const m = new Map<string, UiFieldSchema>();
    for (const f of entity.fields) m.set(f.name, f);
    return m;
  }, [entity]);

  const search = serverSearch && debouncedQ.trim() !== "" ? debouncedQ.trim() : null;
  const baseQuery = useMemo(
    () => listQueryString(LIST_PAGE_SIZE, sort, filters, search),
    [sort, filters, search],
  );
  // The same filter/sort/search without column projection, at the export's page size — the CSV
  // carries every field regardless of which columns the table shows.
  const exportQuery = useMemo(
    () => listQueryString(CSV_EXPORT_PAGE_SIZE, sort, filters, search),
    [sort, filters, search],
  );

  // Server-side projection to just the columns the table needs. `id` keeps rows navigable and the
  // state field keeps bulk-transition eligibility computable even when neither is a visible column.
  const projection = useMemo(() => {
    const cols = new Set<string>(["id", ...visibleColumns]);
    if (entity.stateField !== null) cols.add(entity.stateField);
    return [...cols].join(",");
  }, [visibleColumns, entity.stateField]);

  const query = useMemo(
    () => `${baseQuery}&fields=${encodeURIComponent(projection)}`,
    [baseQuery, projection],
  );

  // First page (and reload on query change): replaces the accumulated rows.
  const load = useCallback(() => {
    setBusy(true);
    // The export notice names a row count under one filter, so it is stale the moment the query or
    // the set moves — and this runs on both.
    setExportTruncated(null);
    listRecords(entity.slug, query)
      .then((r: ListResult) => {
        setData(r.data);
        setNextCursor(r.nextCursor);
        setError(null);
      })
      .catch((e: unknown) => fail(e, `GET /v1/${entity.slug}`))
      .finally(() => setBusy(false));
  }, [entity.slug, query, fail]);

  useEffect(() => load(), [load]);

  // Next page: keyset cursor from the last response, appended to the loaded rows.
  const loadMore = useCallback(() => {
    if (nextCursor === null) return;
    setLoadingMore(true);
    listRecords(entity.slug, `${query}&cursor=${encodeURIComponent(nextCursor)}`)
      .then((r: ListResult) => {
        setData((prev) => [...prev, ...r.data]);
        setNextCursor(r.nextCursor);
        setError(null);
      })
      .catch((e: unknown) => fail(e, `GET /v1/${entity.slug}`))
      .finally(() => setLoadingMore(false));
  }, [entity.slug, query, nextCursor, fail]);

  const rows = useMemo(() => {
    if (serverSearch) return data; // the server already applied ?q across searchable fields
    const needle = q.trim().toLowerCase();
    if (needle === "") return data;
    return data.filter((row) =>
      visibleColumns.some((c) =>
        String(row[c] ?? "")
          .toLowerCase()
          .includes(needle),
      ),
    );
  }, [data, q, visibleColumns, serverSearch]);

  function toggleSort(field: string) {
    if (!entity.sortableFields.includes(field)) return;
    setSort((prev) =>
      prev?.field === field
        ? { field, order: prev.order === "asc" ? "desc" : "asc" }
        : { field, order: "asc" },
    );
  }

  const loadedIds = useMemo(() => rows.map((r) => String(r["id"] ?? "")), [rows]);
  const allSelected = loadedIds.length > 0 && loadedIds.every((id) => selected.has(id));

  function toggleAll() {
    setSelected(loadedIds.every((id) => selected.has(id)) ? new Set() : new Set(loadedIds));
  }
  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Export CSV: the selected rows, or — when nothing is selected — every row matching the
  // current filter/sort/search (paged through, bounded). Rows are already redaction-safe (the
  // API dropped classified fields per-caller), so the CSV can't leak what the table can't show.
  async function exportCsv() {
    setExporting(true);
    setError(null);
    setExportTruncated(null);
    try {
      const columns = entity.fields.map((f) => ({ key: f.name, label: f.label }));
      let exportRows: ReadonlyArray<Record<string, unknown>>;
      // A selection can only hold ids the viewer has loaded, so that branch is the whole set it
      // claims to be and no bound applies to it.
      let truncated = false;
      if (selected.size > 0) {
        exportRows = data.filter((r) => selected.has(String(r["id"] ?? "")));
      } else {
        const acc: Record<string, unknown>[] = [];
        let cursor: string | null = null;
        do {
          const page: ListResult = await listRecords(
            entity.slug,
            cursor === null ? exportQuery : `${exportQuery}&cursor=${encodeURIComponent(cursor)}`,
          );
          acc.push(...page.data);
          cursor = page.nextCursor;
        } while (cursor !== null && acc.length < CSV_EXPORT_MAX);
        // Termination is `nextCursor === null` and nothing else — a short page is a legal answer —
        // so a live cursor here is the one reading that separates "that was all of them" from
        // "that was the first `CSV_EXPORT_MAX` of them". `acc` keeps the overshoot past the
        // ceiling: those rows match the filter, and dropping them would be a second truncation.
        truncated = cursor !== null;
        exportRows = acc;
      }
      const filename = csvFilename(entity.slug, exportRows.length, truncated);
      triggerDownload(filename, toCsv(exportRows, columns));
      if (truncated) setExportTruncated({ rows: exportRows.length, filename });
    } catch (e) {
      fail(e, `GET /v1/${entity.slug}`);
    } finally {
      setExporting(false);
    }
  }

  async function bulkDelete() {
    const ids = [...selected];
    if (ids.length === 0) return;
    if (
      !confirm(
        tr("entityList.deleteCannotUndone", {
          length: ids.length,
          v0: ids.length === 1 ? entity.singular : entity.label,
        }),
      )
    )
      return;
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    try {
      for (const id of ids) await deleteRecord(entity.slug, id);
      invalidateReferenceCache(entity.slug);
      setSelected(new Set());
      load();
    } catch (e) {
      fail(e, `DELETE /v1/${entity.slug}/{id}`);
    } finally {
      setBulkBusy(false);
    }
  }

  // Apply a lifecycle transition to every selected record that is in a valid `from` state for it;
  // records in a non-matching state are skipped (reported), so a mixed selection is still safe.
  async function bulkTransition(name: string) {
    const stateField = entity.stateField;
    if (stateField === null) return;
    const ids = [...selected];
    const byId = new Map(data.map((r) => [String(r["id"] ?? ""), r]));
    const eligible = ids.filter((id) => {
      const state = String(byId.get(id)?.[stateField] ?? "");
      return entity.transitions.some((t) => t.name === name && t.from.includes(state));
    });
    if (eligible.length === 0) {
      setError(tr("entityList.noSelectedRecordsStateWhere", { name }));
      return;
    }
    setTransitionBusy(name);
    setError(null);
    setNotice(null);
    try {
      for (const id of eligible) await runTransition(entity.slug, id, name);
      invalidateReferenceCache(entity.slug);
      setSelected(new Set());
      load();
      const skipped = ids.length - eligible.length;
      setNotice(
        tr("entityList.applied", {
          name,
          length: eligible.length,
          v0: skipped > 0 ? tr("entityList.skippedNotValidState", { skipped }) : "",
        }),
      );
    } catch (e) {
      fail(e, `POST /v1/${entity.slug}/{id}/${name}`);
    } finally {
      setTransitionBusy(null);
    }
  }

  return (
    <>
      <Topbar
        title={entity.label}
        subtitle={tr("entityList.fields", {
          module: entity.moduleLabel ?? entity.module,
          count: entity.fields.length,
        })}
      />
      <div className="px-8 py-6">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tr("common.search", { v0: entity.label.toLowerCase() })}
            className="w-64 rounded-lg border border-line px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <ColumnChooser
            fields={entity.fields}
            visible={visibleColumns}
            onChange={setVisibleColumns}
            onReset={() => setVisibleColumns([...entity.listColumns])}
          />
          <button
            onClick={load}
            className="rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:bg-surface-soft"
          >
            {tr("common.refresh")}
          </button>
          {(entity.boards ?? []).map((b) => (
            <Link
              key={b.key}
              href={`/e/${entity.slug}/board?view=${encodeURIComponent(b.key)}`}
              className="rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:bg-surface-soft"
            >
              {tr("crm.openBoard", { label: b.label })}
            </Link>
          ))}
          <button
            onClick={() => void exportCsv()}
            disabled={exporting}
            className="rounded-lg border border-line px-3 py-2 text-sm text-ink-muted hover:bg-surface-soft disabled:opacity-60"
          >
            {exporting
              ? tr("entityList.exporting")
              : selected.size > 0
                ? tr("entityList.export", { size: selected.size })
                : tr("entityList.exportCsv")}
          </button>
          {selected.size > 0 &&
            bulkTransitions.map((t) => (
              <button
                key={t.name}
                onClick={() => void bulkTransition(t.name)}
                disabled={transitionBusy !== null}
                title={tr("entityList.applyEligibleSelectedRecords", { label: t.label })}
                className="rounded-lg border border-line bg-brand-50 px-3 py-2 text-sm font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-60"
              >
                {transitionBusy === t.name ? tr("entityList.applying") : t.label}
              </button>
            ))}
          {canDelete && selected.size > 0 && (
            <button
              onClick={() => void bulkDelete()}
              disabled={bulkBusy}
              className="rounded-lg border border-brand-200 px-3 py-2 text-sm font-medium text-brand-600 hover:bg-brand-50 disabled:opacity-60"
            >
              {bulkBusy
                ? tr("entityList.deleting")
                : tr("entityList.delete", { size: selected.size })}
            </button>
          )}
          {readsBills && (
            <button
              onClick={() => setShowReadBill((s) => !s)}
              className="ms-auto rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink hover:bg-surface-soft"
            >
              {showReadBill ? tr("entityList.closeReader") : tr("common.readBill")}
            </button>
          )}
          {readsBills && (
            <button
              onClick={() => setShowReceiveEinvoice((s) => !s)}
              className="rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink hover:bg-surface-soft"
            >
              {showReceiveEinvoice ? tr("receivedEinvoice.close") : tr("receivedEinvoice.action")}
            </button>
          )}
          {canCreate && (
            <button
              onClick={() => setShowNew((s) => !s)}
              className={`${readsBills ? "" : "ms-auto "}rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600`}
            >
              {showNew ? tr("common.close") : tr("entityList.new", { singular: entity.singular })}
            </button>
          )}
        </div>

        {showReadBill && readsBills && (
          <ReadBillPanel
            schema={schema}
            onProposal={(values) => {
              setProposal((prev) => ({ values, n: (prev?.n ?? 0) + 1 }));
              setShowNew(true);
            }}
          />
        )}

        {showReceiveEinvoice && readsBills && (
          <ReceiveEinvoicePanel schema={schema} onRecorded={load} />
        )}

        {showNew && canCreate && (
          <CreateForm
            key={proposal?.n ?? 0}
            entity={entity}
            schema={schema}
            initialValues={proposal?.values ?? initialValues}
            onDone={() => {
              setShowNew(false);
              load();
            }}
          />
        )}

        {notice && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
            {notice}
          </div>
        )}
        {/* Amber rather than the emerald `notice` or the brand `error` above it: the export
            succeeded, so it is not a failure, and it is not the confirmation an emerald banner
            reads as either. */}
        {exportTruncated !== null && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {trn("entityList.holdsFirstRowsMoreMatch", {
              span: <span className="font-semibold">{exportTruncated.filename}</span>,
              rows: exportTruncated.rows,
              v0: entity.label.toLowerCase(),
              CSV_EXPORT_MAX,
            })}
          </div>
        )}
        {error && (
          <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {failure !== null && failure.message === error ? (
              <RefusalNotice error={failure.err} operation={failure.operation} />
            ) : (
              error
            )}
          </div>
        )}
        {/* An operator filter has no header input to show it, so it is listed here and removable —
            a narrowing the page applies and does not show would read as every record. */}
        {Object.keys(filters).some((k) => k.includes("[")) && (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-ink-muted">{tr("entityList.filtered")}</span>
            {Object.entries(filters)
              .filter(([k]) => k.includes("["))
              .map(([k, v]) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-2.5 py-1 text-ink"
                >
                  {describeListFilter(k, v, (f) => fieldByName.get(f)?.label ?? f)}
                  <button
                    onClick={() =>
                      setFilters((prev) => {
                        const next = { ...prev };
                        delete next[k];
                        return next;
                      })
                    }
                    aria-label={tr("entityList.removeFilter", { k })}
                    className="font-bold text-ink-faint hover:text-ink"
                  >
                    ×
                  </button>
                </span>
              ))}
          </div>
        )}

        <div className="overflow-hidden rounded-xl border border-line bg-white">
          <table className="w-full text-sm">
            <thead className="bg-surface-soft text-start text-xs uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="w-8 px-4 py-2.5">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleAll}
                    aria-label={tr("entityList.selectAllLoadedRows")}
                    className="cursor-pointer align-middle"
                  />
                </th>
                {visibleColumns.map((c) => {
                  const sortable = entity.sortableFields.includes(c);
                  const arrow = sort?.field === c ? (sort.order === "asc" ? " ↑" : " ↓") : "";
                  return (
                    <th
                      key={c}
                      onClick={() => toggleSort(c)}
                      className={`px-4 py-2.5 font-semibold ${sortable ? "cursor-pointer hover:text-ink" : ""}`}
                    >
                      {fieldByName.get(c)?.label ?? c}
                      {arrow}
                    </th>
                  );
                })}
                <th className="px-4 py-2.5" />
              </tr>
              {visibleColumns.some((c) => entity.filterableFields.includes(c)) && (
                <tr className="border-t border-line normal-case tracking-normal">
                  <th className="px-4 py-1.5" />
                  {visibleColumns.map((c) => (
                    <th key={c} className="px-2 py-1.5 font-normal">
                      {entity.filterableFields.includes(c) ? (
                        <FilterControl
                          variant="cell"
                          field={fieldByName.get(c)}
                          value={filters[c] ?? ""}
                          onChange={(v) => setFilters((prev) => ({ ...prev, [c]: v }))}
                        />
                      ) : null}
                    </th>
                  ))}
                  <th className="px-2 py-1.5" />
                </tr>
              )}
            </thead>
            <tbody className="divide-y divide-line">
              {busy && rows.length === 0 && (
                <tr>
                  <td
                    colSpan={visibleColumns.length + 2}
                    className="px-4 py-8 text-center text-ink-faint"
                  >
                    {tr("common.loading")}
                  </td>
                </tr>
              )}
              {!busy && rows.length === 0 && (
                <tr>
                  <td
                    colSpan={visibleColumns.length + 2}
                    className="px-4 py-8 text-center text-ink-faint"
                  >
                    {tr("entityList.noRecords")}
                  </td>
                </tr>
              )}
              {rows.map((row) => {
                const id = String(row["id"] ?? "");
                const isSelected = selected.has(id);
                return (
                  <tr
                    key={id}
                    className={`transition ${isSelected ? "bg-brand-50/60" : "hover:bg-surface-soft/60"}`}
                  >
                    <td className="px-4 py-2.5">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleOne(id)}
                        aria-label={tr("entityList.select", { id })}
                        className="cursor-pointer align-middle"
                      />
                    </td>
                    {visibleColumns.map((c) => (
                      <td key={c} className="px-4 py-2.5 text-ink">
                        <Cell
                          field={fieldByName.get(c)}
                          value={row[c]}
                          currency={moneyFieldCurrency(c, row["currency"], fieldByName.get(c))}
                          schema={schema}
                        />
                      </td>
                    ))}
                    <td className="px-4 py-2.5 text-end">
                      <Link
                        href={`/e/${entity.slug}/${encodeURIComponent(id)}`}
                        className="text-sm font-medium text-brand-600 hover:text-brand-700"
                      >
                        {tr("common.open")}
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex items-center gap-3">
          <p className="text-xs text-ink-faint">
            {trn("entityList.shown", {
              length: rows.length,
              v0:
                q.trim() !== "" && data.length !== rows.length
                  ? tr("entityList.loaded", { length: data.length })
                  : "",
              v1: nextCursor !== null ? tr("common.moreAvailable") : "",
            })}
          </p>
          {nextCursor !== null && (
            <button
              onClick={loadMore}
              disabled={loadingMore}
              className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-soft disabled:opacity-60"
            >
              {loadingMore ? tr("common.loading") : tr("common.loadMore")}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function Cell({
  field,
  value,
  currency,
  schema,
}: {
  field: UiFieldSchema | undefined;
  value: unknown;
  /** The currency the value is stated in (`moneyFieldCurrency`), never the tenant's by default. */
  currency: string | null;
  schema: ReturnType<typeof useSchema>["schema"];
}) {
  if (value === null || value === undefined || value === "")
    return <span className="text-ink-faint">—</span>;
  const kind = cellKind(field);
  if (kind === "badge")
    return <Badge value={String(value)} label={enumLabel(field, String(value))} />;
  if (field?.input === "reference" && field.referenceTarget) {
    const slug = slugForEntityName(schema, field.referenceTarget);
    if (slug) {
      return (
        <Link
          href={`/e/${slug}/${encodeURIComponent(String(value))}`}
          className="text-brand-600 hover:text-brand-700"
        >
          <ReferenceLabel schema={schema} target={field.referenceTarget} id={String(value)} />
        </Link>
      );
    }
  }
  return <span>{formatCell(value, kind, currency)}</span>;
}

function FilterControl({
  field,
  value,
  onChange,
  variant = "bar",
}: {
  field: UiFieldSchema | undefined;
  value: string;
  onChange: (v: string) => void;
  /** `bar` is a standalone control; `cell` fills a table header cell as a compact filter row. */
  variant?: "bar" | "cell";
}) {
  if (field === undefined) return null;
  const cell = variant === "cell";
  const base = `rounded-lg border border-line text-sm outline-none focus:border-brand ${
    cell ? "w-full px-2 py-1" : "px-3 py-2"
  }`;
  if (field.input === "select") {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} className={base}>
        <option value="">
          {cell ? tr("common.all") : tr("entityList.fieldAll", { label: field.label })}
        </option>
        {(field.enumValues ?? []).map((o) => (
          <option key={o} value={o}>
            {enumLabel(field, o)}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={cell ? tr("entityList.filter") : `${field.label}…`}
      className={cell ? base : `w-40 ${base}`}
    />
  );
}

function CreateForm({
  entity,
  schema,
  initialValues,
  onDone,
}: {
  entity: UiEntitySchema;
  schema: ReturnType<typeof useSchema>["schema"];
  initialValues?: Record<string, string>;
  onDone: () => void;
}) {
  const editable = entity.fields.filter((f) => f.readOnly !== true);
  const [values, setValues] = useState<Record<string, string | boolean>>(() => ({
    ...initialValues,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<RefusalFailure | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const fieldsRef = useRef<HTMLDivElement>(null);
  const errId = (name: string) => `create-${entity.slug}-err-${name}`;

  function clearFieldError(name: string) {
    setFieldErrors((prev) => {
      if (prev[name] === undefined) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }

  async function submit() {
    // Client-side pre-check: a required field with no server default must be filled. Skips
    // `defaulted` fields (the server fills them) + booleans (false is a valid value), avoiding a
    // round-trip for the obvious case; the server still validates as the backstop.
    const missing = editable.filter(
      (f) =>
        f.required &&
        f.defaulted !== true &&
        f.input !== "boolean" &&
        (values[f.name] === undefined || values[f.name] === ""),
    );
    if (missing.length > 0) {
      setError(tr("common.pleaseFixHighlightedFields"));
      setFieldErrors(
        Object.fromEntries(
          missing.map((f) => [f.name, tr("entityList.required", { label: f.label })]),
        ),
      );
      focusFirstInvalid(fieldsRef.current);
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const payload: Record<string, unknown> = {};
      for (const f of editable) {
        const v = values[f.name];
        if (v === undefined || v === "") continue;
        payload[f.name] = postsAsNumber(f) ? Number(v) : v;
      }
      await createRecord(entity.slug, payload);
      invalidateReferenceCache(entity.slug);
      onDone();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const fields = parseValidationErrors(msg);
      if (fields !== null) {
        setError(tr("common.pleaseFixHighlightedFields"));
        setFieldErrors(fieldErrorMap(fields));
        focusFirstInvalid(fieldsRef.current);
      } else {
        setError(msg);
        setFailure({ err: e, operation: `POST /v1/${entity.slug}`, message: msg });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-5 rounded-xl border border-line bg-white p-5">
      <h3 className="mb-4 text-sm font-semibold text-ink">
        {trn("entityList.new", { singular: entity.singular })}
      </h3>
      <div ref={fieldsRef} className="grid grid-cols-2 gap-4 lg:grid-cols-3">
        {editable.map((f) => {
          // A file field's control holds buttons of its own; wrapped in a <label>, a click on its
          // caption would open the file chooser through the hidden input. So it gets a plain wrapper.
          const Wrap = f.input === "file" ? "div" : "label";
          return (
            <Wrap key={f.name} className="block">
              <span className="mb-1 flex items-center gap-1 text-xs font-medium text-ink-muted">
                {f.label}
                {f.required && <span className="text-brand-600">*</span>}
                {f.classification && (
                  <span className="rounded bg-amber-50 px-1 text-[10px] font-semibold text-amber-700">
                    {f.classification}
                  </span>
                )}
              </span>
              <FieldInput
                field={f}
                value={values[f.name] ?? (f.input === "boolean" ? false : "")}
                schema={schema}
                entityName={entity.name}
                invalid={fieldErrors[f.name] !== undefined}
                describedById={errId(f.name)}
                onChange={(v) => {
                  setValues((p) => ({ ...p, [f.name]: v }));
                  clearFieldError(f.name);
                }}
              />
              {fieldErrors[f.name] && (
                <span id={errId(f.name)} className="mt-1 block text-xs text-red-600">
                  {fieldErrors[f.name]}
                </span>
              )}
            </Wrap>
          );
        })}
      </div>
      {error && (
        <div className="mt-3 text-sm text-brand-600">
          {failure !== null && failure.message === error ? (
            <RefusalNotice error={failure.err} operation={failure.operation} />
          ) : (
            error
          )}
        </div>
      )}
      <div className="mt-4 flex gap-3">
        <button
          onClick={() => void submit()}
          disabled={busy}
          className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60"
        >
          {busy ? tr("common.creating") : tr("common.create")}
        </button>
      </div>
    </div>
  );
}
