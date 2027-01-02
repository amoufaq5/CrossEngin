"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useRef, useState } from "react";

import { ActivityTimeline } from "@/components/ActivityTimeline";
import { Badge } from "@/components/Badge";
import { ConvertLeadPanel } from "@/components/ConvertLeadPanel";
import { EinvoicePanel } from "@/components/EinvoicePanel";
import {
  EndOfServicePaymentFilePanel,
  OpeningConversionPanel,
  SETTLEMENT_PAYMENT_FILE_STATES,
} from "@/components/PayrollRecordPanels";
import { ReceivedEinvoiceRecord } from "@/components/ReceivedEinvoiceRecord";
import { FieldInput } from "@/components/FieldInput";
import { FileValue } from "@/components/FileField";
import { ReferenceLabel } from "@/components/ReferenceLabel";
import { Topbar } from "@/components/Topbar";
import {
  countAssociation,
  deleteRecord,
  getRecord,
  linkAssociation,
  listAssociations,
  listRecords,
  runTransition,
  unlinkAssociation,
  updateRecord,
} from "@/lib/api";
import { RecordDiscussion } from "@/components/RecordDiscussion";
import { ReferencePicker } from "@/components/ReferencePicker";
import { RefusalNotice, type RefusalFailure } from "@/components/RefusalNotice";
import { ApiError } from "@/lib/request-failure";
import { formatCell } from "@/lib/format";
import { activityLinkFor } from "@/lib/crm";
import { furtherChargeHref } from "@/lib/further-charge";
import { invalidateReferenceCache } from "@/lib/reference-cache";
import {
  canAccess,
  entityByName,
  entityBySlug,
  fieldErrorMap,
  parseValidationErrors,
  postsAsNumber,
  reverseReferences,
  slugForEntityName,
  useSchema,
  type ReverseReference,
  type UiAssociationSchema,
  type UiEntitySchema,
  type UiFieldSchema,
  enumLabel,
  stateLabel,
} from "@/lib/schema";
import { backArrow, forwardArrow, tr, trn } from "@/lib/i18n";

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

export default function RecordPage({ params }: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = use(params);
  const { schema, loading } = useSchema();
  const entity = entityBySlug(schema, slug);

  if (loading) {
    return (
      <>
        <Topbar title={tr("common.loading")} />
        <div className="px-8 py-6 text-sm text-ink-muted">{tr("common.loading")}</div>
      </>
    );
  }
  if (entity === undefined) {
    return (
      <>
        <Topbar title={tr("common.unknownEntity")} />
        <div className="px-8 py-6 text-sm text-ink-muted">{trn("common.noEntityE", { slug })}</div>
      </>
    );
  }
  return <RecordDetail entity={entity} id={id} />;
}

function RecordDetail({ entity, id }: { entity: UiEntitySchema; id: string }) {
  const { schema } = useSchema();
  const router = useRouter();
  const [record, setRecord] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The caught error behind `error`, when it is a refusal the page should explain rather than print
  // (ADR-0495). Null when `error` is a sentence the page wrote itself.
  const [failure, setFailure] = useState<RefusalFailure | null>(null);
  const fail = (e: unknown, operation: string): void => {
    const message = e instanceof Error ? e.message : String(e);
    setError(message);
    setFailure({ err: e, operation, message });
  };
  const [busy, setBusy] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, string | boolean>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const fieldsRef = useRef<HTMLDListElement>(null);
  const errId = (name: string) => `edit-${entity.slug}-err-${name}`;

  const load = useCallback(() => {
    setBusy(true);
    getRecord(entity.slug, id)
      .then((r) => {
        setRecord(r);
        setError(null);
        setFailure(null);
      })
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        setError(message);
        setFailure({ err: e, operation: `GET /v1/${entity.slug}/${id}`, message });
      })
      .finally(() => setBusy(false));
  }, [entity.slug, id]);

  useEffect(() => load(), [load]);

  function startEdit() {
    if (record === null) return;
    const d: Record<string, string | boolean> = {};
    for (const f of entity.fields) {
      const v = record[f.name];
      d[f.name] =
        f.input === "boolean" ? v === true : v === null || v === undefined ? "" : String(v);
    }
    setDraft(d);
    setEditing(true);
  }

  async function save() {
    if (record === null) return;
    setBusy(true);
    setError(null);
    setFailure(null);
    setFieldErrors({});
    try {
      const patch: Record<string, unknown> = {};
      for (const f of entity.fields) {
        if (f.readOnly === true) continue;
        const next = draft[f.name];
        const prev = record[f.name];
        const prevStr = prev === null || prev === undefined ? "" : String(prev);
        if (f.input === "boolean") {
          if ((next === true) !== (prev === true)) patch[f.name] = next === true;
        } else if (String(next ?? "") !== prevStr) {
          patch[f.name] = next === "" ? null : postsAsNumber(f) ? Number(next) : next;
        }
      }
      if (Object.keys(patch).length > 0) {
        // Optimistic concurrency: send the version we loaded; the server 409s if it moved.
        const expected = record["updated_at"];
        if (typeof expected === "string") patch["expectedUpdatedAt"] = expected;
        const updated = await updateRecord(entity.slug, id, patch);
        setRecord(updated);
        invalidateReferenceCache(entity.slug);
      }
      setEditing(false);
      setNotice(tr("common.saved"));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const fields = parseValidationErrors(msg);
      if (fields !== null) {
        // Stay in edit mode so the user can fix the flagged fields (highlighted inline).
        setError(tr("common.pleaseFixHighlightedFields"));
        setFieldErrors(fieldErrorMap(fields));
        focusFirstInvalid(fieldsRef.current);
      } else if (e instanceof ApiError && (e.code === "conflict" || e.code === "state_changed")) {
        // Someone else changed this record since we loaded it — reload the latest so the
        // user re-applies their edits against current data rather than clobbering it. Keyed on the
        // code and not on the status: a 409 is also a duplicate unique value or an unresolved
        // reference, and telling that person someone else edited the record would be false.
        setError(tr("entityRecord.recordWasChangedSomeoneElse"));
        setEditing(false);
        load();
      } else {
        fail(e, `PATCH /v1/${entity.slug}/${id}`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm(tr("entityRecord.delete", { singular: entity.singular }))) return;
    setBusy(true);
    try {
      await deleteRecord(entity.slug, id);
      invalidateReferenceCache(entity.slug);
      router.push(`/e/${entity.slug}`);
    } catch (e) {
      fail(e, `DELETE /v1/${entity.slug}/${id}`);
      setBusy(false);
    }
  }

  async function transition(name: string) {
    setBusy(true);
    setError(null);
    setFailure(null);
    try {
      const updated = await runTransition(entity.slug, id, name);
      setRecord(updated);
      invalidateReferenceCache(entity.slug);
      setNotice(tr("entityRecord.transitionApplied", { name }));
    } catch (e) {
      fail(e, `POST /v1/${entity.slug}/${id}/${name}`);
    } finally {
      setBusy(false);
    }
  }

  const currentState = entity.stateField && record ? String(record[entity.stateField] ?? "") : "";
  // A qualified lead is converted by the conversion panel, which creates and links the records the
  // bare `convert` transition would not (ADR-0565); the transition is not offered beside it.
  const converts = entity.name === "Lead" && currentState === "qualified" && record !== null;
  const available = entity.transitions.filter(
    (t) => t.from.includes(currentState) && !(converts && t.name === "convert"),
  );
  const activityField = activityLinkFor(schema, entity.name)?.field;
  const titleField = record?.["name"] ?? record?.[entity.listColumns[0] ?? "id"] ?? id;

  // One-click WHT certificate from an issued invoice: prefill the certificate's create
  // form (invoice / customer / currency) from this invoice. Amount is entered from the
  // physical certificate. Shown only when the manifest models WhtCertificate.
  const whtSlug =
    entity.name === "Invoice" ? slugForEntityName(schema, "WhtCertificate") : undefined;
  const whtAmount = record !== null ? String(record["withholding_total"] ?? "") : "";
  const whtHref =
    whtSlug !== undefined && record !== null
      ? `/e/${whtSlug}?new=1&invoice_id=${encodeURIComponent(id)}` +
        `&account_id=${encodeURIComponent(String(record["account_id"] ?? ""))}` +
        `&currency=${encodeURIComponent(String(record["currency"] ?? ""))}` +
        (whtAmount !== "" && whtAmount !== "0" ? `&amount=${encodeURIComponent(whtAmount)}` : "")
      : undefined;

  // "Add a further charge" (ADR-0563): a new invoice naming this one as the invoice it follows, with
  // its customer and currency, offered only where the server would accept that pre-fill.
  const furtherHref = furtherChargeHref(entity, record, id, canAccess(schema, entity, "create"));

  return (
    <>
      <Topbar title={`${entity.singular}`} subtitle={String(titleField)} />
      <div className="px-8 py-6">
        <div className="mb-4 flex items-center gap-3">
          <Link href={`/e/${entity.slug}`} className="text-sm text-ink-muted hover:text-ink">
            {backArrow()} {entity.label}
          </Link>
          {entity.stateField && currentState && (
            <Badge value={currentState} label={stateLabel(entity, currentState)} />
          )}
          <div className="ms-auto flex gap-2">
            {!editing && furtherHref !== null && (
              <Link
                href={furtherHref}
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
              >
                {tr("entityRecord.addFurtherCharge")}
              </Link>
            )}
            {!editing && whtHref !== undefined && (
              <Link
                href={whtHref}
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
              >
                {tr("entityRecord.raiseWhtCertificate")}
              </Link>
            )}
            {!editing && (
              <button
                onClick={startEdit}
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
              >
                {tr("common.edit")}
              </button>
            )}
            {editing && (
              <>
                <button
                  onClick={() => setEditing(false)}
                  className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-surface-soft"
                >
                  {tr("common.cancel")}
                </button>
                <button
                  onClick={() => void save()}
                  disabled={busy}
                  className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60"
                >
                  {tr("common.save")}
                </button>
              </>
            )}
            <button
              onClick={() => void remove()}
              className="rounded-lg border border-brand-200 px-3 py-1.5 text-sm font-medium text-brand-600 hover:bg-brand-50"
            >
              {tr("entityRecord.delete2")}
            </button>
          </div>
        </div>

        {notice && (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
            {notice}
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

        {available.length > 0 && !editing && (
          <div className="mb-5 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-white p-4">
            <span className="text-xs font-semibold uppercase tracking-wide text-ink-faint">
              {tr("common.actions")}
            </span>
            {available.map((t) => (
              <button
                key={t.name}
                onClick={() => void transition(t.name)}
                disabled={busy}
                className="rounded-lg bg-brand-50 px-3 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-60"
              >
                {t.label} {forwardArrow()} {stateLabel(entity, t.to)}
              </button>
            ))}
          </div>
        )}

        {converts && !editing && (
          <ConvertLeadPanel
            leadId={id}
            initiallyOpen={
              typeof window !== "undefined" &&
              new URLSearchParams(window.location.search).get("convert") === "1"
            }
            onConverted={load}
          />
        )}

        {busy && record === null ? (
          <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
        ) : record === null ? (
          <p className="text-sm text-ink-muted">{tr("common.notFound")}</p>
        ) : (
          <div className="rounded-xl border border-line bg-white p-6">
            <dl ref={fieldsRef} className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
              {entity.fields.map((f) => (
                <div key={f.name}>
                  <dt className="mb-1 flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
                    {f.label}
                    {f.classification && (
                      <span className="rounded bg-amber-50 px-1 text-[10px] font-semibold text-amber-700">
                        {f.classification}
                      </span>
                    )}
                  </dt>
                  <dd>
                    {editing && f.readOnly !== true ? (
                      <>
                        <FieldInput
                          field={f}
                          value={draft[f.name] ?? ""}
                          schema={schema}
                          entityName={entity.name}
                          invalid={fieldErrors[f.name] !== undefined}
                          describedById={errId(f.name)}
                          onChange={(v) => {
                            setDraft((p) => ({ ...p, [f.name]: v }));
                            setFieldErrors((prev) => {
                              if (prev[f.name] === undefined) return prev;
                              const next = { ...prev };
                              delete next[f.name];
                              return next;
                            });
                          }}
                        />
                        {fieldErrors[f.name] && (
                          <span id={errId(f.name)} className="mt-1 block text-xs text-red-600">
                            {fieldErrors[f.name]}
                          </span>
                        )}
                      </>
                    ) : (
                      <ReadValue field={f} value={record[f.name]} schema={schema} />
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {record !== null && !editing && entity.name === "Invoice" && (
          <EinvoicePanel invoiceId={id} invoiceState={currentState} onChanged={load} />
        )}

        {record !== null && !editing && entity.name === "Bill" && (
          <ReceivedEinvoiceRecord billId={id} />
        )}

        {record !== null &&
          !editing &&
          entity.name === "GratuitySettlement" &&
          SETTLEMENT_PAYMENT_FILE_STATES.includes(currentState) && (
            <EndOfServicePaymentFilePanel
              settlementId={id}
              calculationFacts={record["calculation_facts"]}
              countryLabel={(code) =>
                enumLabel(
                  entityByName(schema, "PayrollProfile")?.fields.find(
                    (f) => f.name === "jurisdiction",
                  ),
                  code,
                )
              }
            />
          )}

        {record !== null &&
          !editing &&
          entity.name === "PayrollProfile" &&
          record["jurisdiction"] === "GB" && (
            <OpeningConversionPanel
              profileId={id}
              opening={record["opening_year_to_date"]}
              onChanged={load}
            />
          )}

        {record !== null && !editing && activityField !== undefined && (
          <ActivityTimeline entityName={entity.name} recordId={id} record={record} />
        )}

        {record !== null &&
          !editing &&
          reverseReferences(schema, entity.name)
            .filter((rel) => !(rel.entity.name === "Activity" && rel.field.name === activityField))
            .map((rel) => (
              <RelatedRecords
                key={`${rel.entity.name}.${rel.field.name}`}
                rel={rel}
                parentId={id}
              />
            ))}

        {record !== null &&
          !editing &&
          (entity.associations ?? []).map((assoc) => (
            <AssociatedRecords
              key={assoc.relatedEntity}
              owner={entity}
              assoc={assoc}
              parentId={id}
              schema={schema}
            />
          ))}

        {record !== null && !editing && <RecordDiscussion entity={entity.name} recordId={id} />}
      </div>
    </>
  );
}

/** A small pill showing a relation's row count next to a panel heading. */
function CountBadge({ label }: { label: string }) {
  return (
    <span className="rounded-full bg-surface-soft px-2 py-0.5 text-xs font-medium tabular-nums text-ink-muted">
      {label}
    </span>
  );
}

/**
 * A related-records panel: the child rows whose reference `<field>` points at this record. Fetches
 * `?<field>=<id>` (server-side filtered — reference fields are always filterable), shows a compact
 * table over the child's list columns, and deep-links each row + a "View all" pre-filtered list.
 */
function RelatedRecords({ rel, parentId }: { rel: ReverseReference; parentId: string }) {
  const { entity: child, field } = rel;
  const [rows, setRows] = useState<ReadonlyArray<Record<string, unknown>>>([]);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const PAGE = 6;
  const columns = child.listColumns.filter((c) => c !== field.name).slice(0, 4);
  const columnLabel = (name: string): string =>
    child.fields.find((f) => f.name === name)?.label ?? name;

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    setError(null);
    const query = `?${encodeURIComponent(field.name)}=${encodeURIComponent(parentId)}&limit=${PAGE}`;
    listRecords(child.slug, query)
      .then((res) => {
        if (!cancelled) {
          setRows(res.data);
          // A next cursor means more rows exist than the page shows → render "N+".
          setHasMore(res.nextCursor !== null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [child.slug, field.name, parentId]);

  if (!busy && error === null && rows.length === 0) return null;

  const countLabel = rows.length === 0 ? "" : hasMore ? `${rows.length}+` : String(rows.length);

  return (
    <section className="mt-6 rounded-xl border border-line bg-white p-6">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <span>
            {child.label}{" "}
            <span className="font-normal text-ink-faint">
              {trn("entityRecord.via", { label: field.label })}
            </span>
          </span>
          {countLabel !== "" && <CountBadge label={countLabel} />}
        </h2>
        <Link
          href={`/e/${child.slug}?fl_${encodeURIComponent(field.name)}=${encodeURIComponent(parentId)}`}
          className="text-xs text-brand-600 hover:text-brand-700"
        >
          {tr("entityRecord.viewAll")}
        </Link>
      </div>
      {busy ? (
        <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
      ) : error !== null ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
                {columns.map((c) => (
                  <th key={c} className="py-2 pe-4 font-medium">
                    {columnLabel(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const rowId = String(row["id"] ?? "");
                return (
                  <tr
                    key={rowId}
                    className="border-b border-line/60 last:border-0 hover:bg-surface"
                  >
                    {columns.map((c, idx) => (
                      <td key={c} className="py-2 pe-4">
                        {idx === 0 ? (
                          <Link
                            href={`/e/${child.slug}/${encodeURIComponent(rowId)}`}
                            className="text-brand-600 hover:text-brand-700"
                          >
                            {formatCell(row[c]) || rowId}
                          </Link>
                        ) : (
                          <span className="text-ink">{formatCell(row[c])}</span>
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/**
 * A many-to-many associations panel: the records linked to this one across a `many_to_many` relation.
 * Fetches `GET /v1/<owner>/<id>/<related>` (the manifest-derived association route) and renders a
 * compact table over the related entity's list columns, each deep-linked. Empty / unsupported (501)
 * associations render nothing.
 */
function AssociatedRecords({
  owner,
  assoc,
  parentId,
  schema,
}: {
  owner: UiEntitySchema;
  assoc: UiAssociationSchema;
  parentId: string;
  schema: ReturnType<typeof useSchema>["schema"];
}) {
  const related = entityByName(schema, assoc.relatedEntity);
  const [rows, setRows] = useState<ReadonlyArray<Record<string, unknown>>>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState("");
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  // Managing a record's associations is part of updating it → gate on owner-update access.
  const canWrite = canAccess(schema, owner, "update");

  const PAGE = 8;
  const columns = (related?.listColumns ?? ["id"]).slice(0, 4);
  const columnLabel = (name: string): string =>
    related?.fields.find((f) => f.name === name)?.label ?? name;

  const reload = useCallback(async () => {
    try {
      // Load the first page of records; the count route gives the true total (server pages the list).
      const [page, count] = await Promise.all([
        listAssociations(owner.slug, parentId, assoc.relatedSlug, { limit: PAGE }),
        countAssociation(owner.slug, parentId, assoc.relatedSlug),
      ]);
      setRows(page.data);
      setCursor(page.nextCursor);
      setTotal(count);
      setFailed(false);
    } catch {
      // A store without association support (501) or any error → hide the panel entirely.
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [owner.slug, parentId, assoc.relatedSlug]);

  async function loadMore(): Promise<void> {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await listAssociations(owner.slug, parentId, assoc.relatedSlug, {
        limit: PAGE,
        cursor,
      });
      setRows((rs) => [...rs, ...page.data]);
      setCursor(page.nextCursor);
    } catch (e) {
      setWriteError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    void (async () => {
      if (!cancelled) await reload();
    })();
    return () => {
      cancelled = true;
    };
  }, [reload]);

  async function link(): Promise<void> {
    if (picked === "" || writing) return;
    setWriting(true);
    setWriteError(null);
    try {
      await linkAssociation(owner.slug, parentId, assoc.relatedSlug, picked);
      setPicked("");
      await reload();
    } catch (e) {
      setWriteError(e instanceof Error ? e.message : String(e));
    } finally {
      setWriting(false);
    }
  }

  async function unlink(relatedId: string): Promise<void> {
    if (writing) return;
    setWriting(true);
    setWriteError(null);
    // Optimistic: drop the row + decrement the total immediately, restore both if the server rejects.
    const prevRows = rows;
    const prevTotal = total;
    setRows((rs) => rs.filter((r) => String(r["id"] ?? "") !== relatedId));
    setTotal((t) => Math.max(0, t - 1));
    try {
      await unlinkAssociation(owner.slug, parentId, assoc.relatedSlug, relatedId);
      await reload();
    } catch (e) {
      setRows(prevRows);
      setTotal(prevTotal);
      setWriteError(e instanceof Error ? e.message : String(e));
    } finally {
      setWriting(false);
    }
  }

  if (failed) return null;
  if (!busy && total === 0 && !canWrite) return null;

  return (
    <section className="mt-6 rounded-xl border border-line bg-white p-6">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-ink">
        <span>
          {assoc.relatedLabel}{" "}
          <span className="font-normal text-ink-faint">{tr("entityRecord.linked")}</span>
        </span>
        {!busy && total > 0 && <CountBadge label={String(total)} />}
      </h2>
      {busy ? (
        <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-start text-xs uppercase tracking-wide text-ink-faint">
                {columns.map((c) => (
                  <th key={c} className="py-2 pe-4 font-medium">
                    {columnLabel(c)}
                  </th>
                ))}
                {canWrite && <th className="py-2" />}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={columns.length + (canWrite ? 1 : 0)} className="py-2 text-ink-faint">
                    {tr("entityRecord.noLinksYet")}
                  </td>
                </tr>
              )}
              {rows.map((row) => {
                const rowId = String(row["id"] ?? "");
                return (
                  <tr
                    key={rowId}
                    className="border-b border-line/60 last:border-0 hover:bg-surface"
                  >
                    {columns.map((c, idx) => (
                      <td key={c} className="py-2 pe-4">
                        {idx === 0 && related !== undefined ? (
                          <Link
                            href={`/e/${related.slug}/${encodeURIComponent(rowId)}`}
                            className="text-brand-600 hover:text-brand-700"
                          >
                            {formatCell(row[c]) || rowId}
                          </Link>
                        ) : (
                          <span className="text-ink">{formatCell(row[c])}</span>
                        )}
                      </td>
                    ))}
                    {canWrite && (
                      <td className="py-2 text-end">
                        <button
                          onClick={() => void unlink(rowId)}
                          disabled={writing}
                          className="text-xs text-ink-muted hover:text-red-600 disabled:opacity-50"
                        >
                          {tr("common.remove")}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!busy && cursor !== null && (
        <div className="mt-3 flex items-center gap-2">
          <button
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="rounded-lg border border-line px-3 py-1.5 text-xs text-ink-muted hover:bg-surface-soft disabled:opacity-50"
          >
            {loadingMore ? tr("common.loading") : tr("common.loadMore")}
          </button>
          <span className="text-xs text-ink-faint">
            {trn("entityRecord.showing", { length: rows.length, total })}
          </span>
        </div>
      )}
      {canWrite && !busy && (
        <div className="mt-4 flex items-end gap-2">
          <div className="w-72">
            <ReferencePicker
              target={assoc.relatedEntity}
              value={picked}
              onChange={setPicked}
              schema={schema}
            />
          </div>
          <button
            onClick={() => void link()}
            disabled={picked === "" || writing}
            className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm text-white hover:bg-brand-700 disabled:opacity-50"
          >
            {tr("common.link")}
          </button>
        </div>
      )}
      {writeError !== null && <p className="mt-2 text-xs text-red-600">{writeError}</p>}
    </section>
  );
}

function ReadValue({
  field,
  value,
  schema,
}: {
  field: UiFieldSchema;
  value: unknown;
  schema: ReturnType<typeof useSchema>["schema"];
}) {
  if (value === null || value === undefined || value === "")
    return <span className="text-ink-faint">—</span>;
  if (field.input === "select")
    return <Badge value={String(value)} label={enumLabel(field, String(value))} />;
  if (field.input === "boolean")
    return (
      <span className="text-ink">
        {value === true ? tr("entityRecord.yes") : tr("entityRecord.no")}
      </span>
    );
  if (field.input === "file") return <FileValue value={value} />;
  if (field.input === "reference" && field.referenceTarget) {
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
  const kind = field.input === "date" || field.input === "datetime" ? "date" : undefined;
  return <span className="text-ink">{formatCell(value, kind)}</span>;
}
