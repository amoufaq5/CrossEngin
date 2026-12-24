"use client";

// A manifest kanban board (ADR-0565): the entity's records in columns by lifecycle state, a card moved
// by running the transition between the two columns, as the person. Only the transitions the board
// names and the person's roles allow are offered; the server still decides, and a refusal is said
// with the refusal catalog.

import Link from "next/link";
import { use, useCallback, useEffect, useMemo, useState } from "react";

import { ReferenceLabel } from "@/components/ReferenceLabel";
import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { listRecords, runTransition } from "@/lib/api";
import { decideMove, groupIntoColumns, moveTargets } from "@/lib/crm";
import { formatCell } from "@/lib/format";
import { backArrow, tr, trn } from "@/lib/i18n";
import { invalidateReferenceCache } from "@/lib/reference-cache";
import {
  entityBySlug,
  enumLabel,
  useSchema,
  viewerRoles,
  type UiBoardSchema,
  type UiEntitySchema,
} from "@/lib/schema";

/** Most records a board loads, in pages of the list's own size. */
const BOARD_RECORD_LIMIT = 600;
const PAGE = 200;

type Rec = Readonly<Record<string, unknown>>;

export default function BoardPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const { schema, loading } = useSchema();
  const entity = entityBySlug(schema, slug);
  if (loading) {
    return (
      <>
        <Topbar title={tr("common.loading")} />
        <div className="px-4 py-6 text-sm text-ink-muted md:px-8">{tr("common.loading")}</div>
      </>
    );
  }
  if (entity === undefined) {
    return (
      <>
        <Topbar title={tr("common.unknownEntity")} />
        <div className="px-4 py-6 text-sm text-ink-muted md:px-8">
          {trn("common.noEntityE", { slug })}
        </div>
      </>
    );
  }
  const boards = entity.boards ?? [];
  const wanted =
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("view");
  const board = boards.find((b) => b.key === wanted) ?? boards[0];
  if (board === undefined) {
    return (
      <>
        <Topbar title={entity.label} />
        <div className="px-4 py-6 text-sm text-ink-muted md:px-8">
          <p>{tr("crm.noBoard")}</p>
          <Link href={`/e/${entity.slug}`} className="text-brand-600 hover:text-brand-700">
            {backArrow()} {entity.label}
          </Link>
        </div>
      </>
    );
  }
  return <Board entity={entity} board={board} boards={boards} />;
}

function Board({
  entity,
  board,
  boards,
}: {
  entity: UiEntitySchema;
  board: UiBoardSchema;
  boards: readonly UiBoardSchema[];
}) {
  const { schema } = useSchema();
  const roles = viewerRoles(schema);
  const [records, setRecords] = useState<readonly Rec[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [busy, setBusy] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [moveError, setMoveError] = useState<{ err: unknown; operation: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [dragging, setDragging] = useState<{ id: string; from: string } | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    setLoadError(null);
    try {
      const all: Rec[] = [];
      let cursor: string | null = null;
      let more = false;
      do {
        const query = `?limit=${PAGE.toString()}${cursor !== null ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        const page = await listRecords(entity.slug, query);
        all.push(...page.data);
        cursor = page.nextCursor;
        more = cursor !== null;
      } while (more && all.length < BOARD_RECORD_LIMIT);
      setRecords(all);
      setTruncated(more);
    } catch (e) {
      setLoadError(e);
    } finally {
      setBusy(false);
    }
  }, [entity.slug]);

  useEffect(() => {
    void load();
  }, [load]);

  const grouped = useMemo(() => groupIntoColumns(board, records), [board, records]);
  const fieldOf = (name: string) => entity.fields.find((f) => f.name === name);
  const leadSlug = entity.name === "Lead" ? entity.slug : null;

  async function move(id: string, from: string, to: string): Promise<void> {
    setMoveError(null);
    setNotice(null);
    const decision = decideMove(entity, board, from, to, roles);
    if (decision.kind === "same") return;
    if (decision.kind === "no_path") {
      setNotice(tr("crm.noPath", { from: columnLabel(board, from), to: columnLabel(board, to) }));
      return;
    }
    if (decision.kind === "not_permitted") {
      setNotice(tr("crm.notPermitted", { action: decision.transition.label }));
      return;
    }
    setMoving(id);
    try {
      const updated = await runTransition(entity.slug, id, decision.transition.name);
      setRecords((rs) => rs.map((r) => (String(r["id"]) === id ? { ...r, ...updated } : r)));
      invalidateReferenceCache(entity.slug);
      setNotice(tr("crm.moved", { action: decision.transition.label, to: columnLabel(board, to) }));
    } catch (e) {
      setMoveError({
        err: e,
        operation: `POST /v1/${entity.slug}/${id}/${decision.transition.name}`,
      });
    } finally {
      setMoving(null);
    }
  }

  return (
    <>
      <Topbar title={board.label} subtitle={entity.label} />
      <div className="px-4 py-6 md:px-8">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <Link href={`/e/${entity.slug}`} className="text-sm text-ink-muted hover:text-ink">
            {backArrow()} {tr("crm.listView", { label: entity.label })}
          </Link>
          {boards.length > 1 &&
            boards.map((b) => (
              <Link
                key={b.key}
                href={`/e/${entity.slug}/board?view=${encodeURIComponent(b.key)}`}
                className={`rounded-lg border px-3 py-1.5 text-sm ${b.key === board.key ? "border-brand bg-brand-50 text-brand-700" : "border-line text-ink-muted"}`}
              >
                {b.label}
              </Link>
            ))}
          <button
            onClick={() => void load()}
            className="ms-auto rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
          >
            {tr("common.refresh")}
          </button>
        </div>
        <p className="mb-3 text-xs text-ink-faint">{tr("crm.boardHint")}</p>
        {notice !== null && (
          <div className="mb-3 rounded-lg border border-line bg-surface-soft px-4 py-2 text-sm text-ink">
            {notice}
          </div>
        )}
        {moveError !== null && (
          <div className="mb-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            <RefusalNotice error={moveError.err} operation={moveError.operation} />
          </div>
        )}
        {loadError !== null ? (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            <RefusalNotice error={loadError} operation={`GET /v1/${entity.slug}`} />
          </div>
        ) : busy && records.length === 0 ? (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        ) : (
          <>
            {truncated && (
              <p className="mb-3 text-xs text-amber-700">
                {tr("crm.boardTruncated", { count: records.length })}
              </p>
            )}
            {grouped.outside > 0 && (
              <p className="mb-3 text-xs text-ink-faint">
                {tr("crm.boardOutside", { count: grouped.outside })}
              </p>
            )}
            <div className="flex gap-3 overflow-x-auto pb-4" role="list">
              {board.columns.map((column) => {
                const cards = grouped.columns.get(column.state) ?? [];
                const accepts =
                  dragging !== null &&
                  moveTargets(entity, board, dragging.from, roles).includes(column.state);
                return (
                  <section
                    key={column.state}
                    role="listitem"
                    aria-label={column.label}
                    onDragOver={(e) => {
                      if (accepts) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const d = dragging;
                      setDragging(null);
                      if (d !== null) void move(d.id, d.from, column.state);
                    }}
                    className={`flex w-64 shrink-0 flex-col rounded-xl border p-2 ${accepts ? "border-brand bg-brand-50" : "border-line bg-surface-soft"}`}
                  >
                    <h2 className="mb-2 flex items-center justify-between px-1 text-sm font-semibold text-ink">
                      <span>{column.label}</span>
                      <span className="rounded-full bg-white px-2 text-xs font-medium tabular-nums text-ink-muted">
                        {cards.length}
                      </span>
                    </h2>
                    <div className="flex flex-col gap-2">
                      {cards.map((card) => {
                        const id = String(card["id"] ?? "");
                        const from = column.state;
                        const targets = moveTargets(entity, board, from, roles);
                        const [first, ...rest] = board.cardFields;
                        return (
                          <article
                            key={id}
                            draggable={targets.length > 0 && moving === null}
                            onDragStart={(e) => {
                              e.dataTransfer.setData("text/plain", id);
                              setDragging({ id, from });
                            }}
                            onDragEnd={() => setDragging(null)}
                            className={`rounded-lg border border-line bg-white p-3 text-sm shadow-sm ${moving === id ? "opacity-50" : ""} ${targets.length > 0 ? "cursor-grab" : ""}`}
                          >
                            <Link
                              href={`/e/${entity.slug}/${encodeURIComponent(id)}`}
                              className="font-medium text-brand-600 hover:text-brand-700"
                            >
                              {first !== undefined &&
                              card[first] !== undefined &&
                              card[first] !== null &&
                              card[first] !== ""
                                ? formatCell(card[first])
                                : id}
                            </Link>
                            <dl className="mt-1 space-y-0.5 text-xs text-ink-muted">
                              {rest.map((name) => {
                                const field = fieldOf(name);
                                const value = card[name];
                                if (
                                  field === undefined ||
                                  value === undefined ||
                                  value === null ||
                                  value === ""
                                )
                                  return null;
                                return (
                                  <div key={name} className="flex gap-1">
                                    <dt className="text-ink-faint">
                                      {tr("crm.cardField", { label: field.label })}
                                    </dt>
                                    <dd className="text-ink">
                                      {field.input === "reference" && field.referenceTarget ? (
                                        <ReferenceLabel
                                          schema={schema}
                                          target={field.referenceTarget}
                                          id={String(value)}
                                        />
                                      ) : field.input === "select" ? (
                                        enumLabel(field, String(value))
                                      ) : (
                                        formatCell(value)
                                      )}
                                    </dd>
                                  </div>
                                );
                              })}
                            </dl>
                            {targets.length > 0 && (
                              <label className="mt-2 block text-xs text-ink-faint">
                                <span className="sr-only">{tr("crm.moveTo")}</span>
                                <select
                                  value=""
                                  disabled={moving !== null}
                                  onChange={(e) => {
                                    if (e.target.value !== "") void move(id, from, e.target.value);
                                  }}
                                  className="w-full rounded border border-line bg-white px-1 py-0.5 text-xs"
                                >
                                  <option value="">{tr("crm.moveTo")}</option>
                                  {targets.map((t) => (
                                    <option key={t} value={t}>
                                      {columnLabel(board, t)}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                            {leadSlug !== null && from === "qualified" && (
                              <Link
                                href={`/e/${leadSlug}/${encodeURIComponent(id)}?convert=1`}
                                className="mt-2 inline-block text-xs font-medium text-brand-600 hover:text-brand-700"
                              >
                                {tr("crm.convertLead")}
                              </Link>
                            )}
                          </article>
                        );
                      })}
                      {cards.length === 0 && (
                        <p className="px-1 text-xs text-ink-faint">{tr("crm.emptyColumn")}</p>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </>
        )}
        {entity.name === "Opportunity" && (
          <p className="mt-2 text-xs text-ink-faint">
            <Link href="/reports/forecast" className="text-brand-600 hover:text-brand-700">
              {tr("crm.forecastLink")}
            </Link>
          </p>
        )}
      </div>
    </>
  );
}

function columnLabel(board: UiBoardSchema, state: string): string {
  return board.columns.find((c) => c.state === state)?.label ?? state;
}
