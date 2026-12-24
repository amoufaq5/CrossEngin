"use client";

// The activities logged against a record (ADR-0565): calls, meetings, emails, tasks and notes, newest
// due first, with a quick form to log one or add a task. Everything is the person's own entity writes
// — an activity create and, for something already done, its `complete` transition — so the grants
// and the audit rows are the ones the Activity pages have. Kept in its own component so the record
// page carries it beside other panels without either knowing about the other.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/Badge";
import { RefusalNotice } from "@/components/RefusalNotice";
import { createRecord, listRecords, runTransition } from "@/lib/api";
import { activityLinkFor, activityLinksFrom, localInputToIso } from "@/lib/crm";
import { formatCell } from "@/lib/format";
import { tr } from "@/lib/i18n";
import { canAccess, enumLabel, stateLabel, useSchema } from "@/lib/schema";

const PAGE = 50;
const KINDS = ["call", "meeting", "email", "task", "note"] as const;
type Kind = (typeof KINDS)[number];

type Rec = Readonly<Record<string, unknown>>;

export function ActivityTimeline({
  entityName,
  recordId,
  record,
}: {
  readonly entityName: string;
  readonly recordId: string;
  readonly record: Rec | null;
}) {
  const { schema } = useSchema();
  const link = activityLinkFor(schema, entityName);
  const [rows, setRows] = useState<readonly Rec[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<{ err: unknown; operation: string } | null>(null);
  const [kind, setKind] = useState<Kind>("call");
  const [subject, setSubject] = useState("");
  const [due, setDue] = useState("");
  const [notes, setNotes] = useState("");
  const [done, setDone] = useState(true);
  const [saving, setSaving] = useState(false);

  const activity = link?.activity;
  const field = link?.field;

  const load = useCallback(async () => {
    if (activity === undefined || field === undefined) return;
    setBusy(true);
    try {
      const page = await listRecords(
        activity.slug,
        `?${encodeURIComponent(field)}=${encodeURIComponent(recordId)}&sort=due_at&order=desc&limit=${PAGE.toString()}`,
      );
      setRows(page.data);
      setMore(page.nextCursor !== null);
      setFailure(null);
    } catch (e) {
      setFailure({ err: e, operation: `GET /v1/${activity.slug}` });
    } finally {
      setBusy(false);
    }
  }, [activity, field, recordId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (link === null || activity === undefined || field === undefined) return null;
  if (!canAccess(schema, activity, "list")) return null;
  const canCreate = canAccess(schema, activity, "create");
  const kindField = activity.fields.find((f) => f.name === "kind");
  const userId = schema?.viewer?.userId ?? null;

  async function log(): Promise<void> {
    if (activity === undefined || subject.trim() === "") return;
    setSaving(true);
    setFailure(null);
    const dueIso = localInputToIso(due);
    try {
      const created = await createRecord(activity.slug, {
        kind,
        subject: subject.trim(),
        ...(notes.trim() !== "" ? { notes: notes.trim() } : {}),
        ...(dueIso !== null
          ? { due_at: dueIso }
          : done
            ? { due_at: new Date().toISOString() }
            : {}),
        ...(typeof userId === "string" ? { owner_user_id: userId } : {}),
        ...activityLinksFrom(entityName, recordId, record),
      });
      if (done) {
        const id = String(created["id"] ?? "");
        await runTransition(activity.slug, id, "complete");
      }
      setSubject("");
      setNotes("");
      setDue("");
      await load();
    } catch (e) {
      setFailure({ err: e, operation: `POST /v1/${activity.slug}` });
    } finally {
      setSaving(false);
    }
  }

  async function complete(id: string): Promise<void> {
    if (activity === undefined) return;
    try {
      await runTransition(activity.slug, id, "complete");
      await load();
    } catch (e) {
      setFailure({ err: e, operation: `POST /v1/${activity.slug}/${id}/complete` });
    }
  }

  const canComplete = activity.transitions.some((t) => t.name === "complete");

  return (
    <section
      className="mt-6 rounded-xl border border-line bg-white p-4 md:p-6"
      aria-label={tr("crm.activities")}
    >
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-ink">{tr("crm.activities")}</h2>
        <Link
          href={`/e/${activity.slug}?fl_${encodeURIComponent(field)}=${encodeURIComponent(recordId)}`}
          className="text-xs text-brand-600 hover:text-brand-700"
        >
          {tr("entityRecord.viewAll")}
        </Link>
      </div>

      {canCreate && (
        <form
          className="mb-4 grid grid-cols-1 gap-2 rounded-lg border border-line bg-surface-soft p-3 md:grid-cols-6"
          onSubmit={(e) => {
            e.preventDefault();
            void log();
          }}
        >
          <label className="text-xs text-ink-muted md:col-span-1">
            {tr("crm.kind")}
            <select
              value={kind}
              onChange={(e) => {
                const k = e.target.value as Kind;
                setKind(k);
                setDone(k !== "task");
              }}
              className="mt-1 block w-full rounded border border-line bg-white px-2 py-1 text-sm"
            >
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {enumLabel(kindField, k)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-ink-muted md:col-span-3">
            {tr("crm.subject")}
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              maxLength={200}
              required
              className="mt-1 block w-full rounded border border-line bg-white px-2 py-1 text-sm"
            />
          </label>
          <label className="text-xs text-ink-muted md:col-span-2">
            {tr("crm.due")}
            <input
              type="datetime-local"
              value={due}
              onChange={(e) => setDue(e.target.value)}
              className="mt-1 block w-full rounded border border-line bg-white px-2 py-1 text-sm"
            />
          </label>
          <label className="text-xs text-ink-muted md:col-span-6">
            {tr("crm.notes")}
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className="mt-1 block w-full rounded border border-line bg-white px-2 py-1 text-sm"
            />
          </label>
          <label className="flex items-center gap-2 text-xs text-ink-muted md:col-span-4">
            <input type="checkbox" checked={done} onChange={(e) => setDone(e.target.checked)} />
            {tr("crm.alreadyDone")}
          </label>
          <button
            type="submit"
            disabled={saving || subject.trim() === ""}
            className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60 md:col-span-2"
          >
            {done ? tr("crm.logActivity") : tr("crm.addTask")}
          </button>
        </form>
      )}

      {failure !== null && (
        <div className="mb-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice error={failure.err} operation={failure.operation} />
        </div>
      )}

      {busy && rows.length === 0 ? (
        <p className="text-sm text-ink-muted">{tr("common.loading")}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-ink-faint">{tr("crm.noActivities")}</p>
      ) : (
        <ol className="space-y-2">
          {rows.map((row) => {
            const id = String(row["id"] ?? "");
            const state = String(row["state"] ?? "");
            const rowKind = String(row["kind"] ?? "");
            return (
              <li
                key={id}
                className="flex flex-wrap items-start gap-2 border-b border-line/60 pb-2 last:border-0"
              >
                <Badge value={rowKind} label={enumLabel(kindField, rowKind)} />
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/e/${activity.slug}/${encodeURIComponent(id)}`}
                    className="text-sm font-medium text-brand-600 hover:text-brand-700"
                  >
                    {formatCell(row["subject"]) || id}
                  </Link>
                  {typeof row["notes"] === "string" && row["notes"] !== "" && (
                    <p className="whitespace-pre-line text-xs text-ink-muted">{row["notes"]}</p>
                  )}
                  {typeof row["outcome"] === "string" && row["outcome"] !== "" && (
                    <p className="text-xs text-ink">
                      {tr("crm.outcome", { outcome: row["outcome"] })}
                    </p>
                  )}
                </div>
                <span className="text-xs tabular-nums text-ink-faint">
                  {formatCell(row["due_at"], "date")}
                </span>
                <Badge value={state} label={stateLabel(activity, state)} />
                {state === "open" && canComplete && (
                  <button
                    onClick={() => void complete(id)}
                    className="rounded border border-line px-2 py-0.5 text-xs text-ink-muted hover:bg-surface-soft"
                  >
                    {tr("crm.markDone")}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {more && (
        <p className="mt-2 text-xs text-ink-faint">{tr("crm.moreActivities", { count: PAGE })}</p>
      )}
    </section>
  );
}
