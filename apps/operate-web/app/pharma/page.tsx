"use client";

// Pharma distribution (ADR-0545): the expiry dashboard, the QA queue and the recall page. All three
// read the ordinary entity routes as the signed-in person; the release and reject buttons are the
// batch's own lifecycle transitions, so the four-eyes rule (a release by the person who received the
// batch is refused) is the server's answer, shown through the refusal catalog.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import { Topbar } from "@/components/Topbar";
import { runTransition } from "@/lib/api";
import { formatCell } from "@/lib/format";
import {
  EXPIRY_BUCKET_LABEL,
  expiryDashboard,
  listAll,
  PHARMA_LOT_SLUG,
  RECALL_IMPACT_SLUG,
  RECALL_SLUG,
  summariseRecallImpacts,
  type BoundedList,
} from "@/lib/pharma";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

type Tab = "expiry" | "qa" | "recalls";

const TABS: ReadonlyArray<{ key: Tab; label: string }> = [
  { key: "expiry", label: "Expiry" },
  { key: "qa", label: "QA queue" },
  { key: "recalls", label: "Recalls" },
];

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function str(r: Record<string, unknown>, k: string): string {
  const v = r[k];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

export default function PharmaPage() {
  const [tab, setTab] = useState<Tab>("expiry");
  const [lots, setLots] = useState<BoundedList | null>(null);
  const [recalls, setRecalls] = useState<BoundedList | null>(null);
  const [impacts, setImpacts] = useState<BoundedList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setForbidden(false);
    try {
      const [l, r, i] = await Promise.all([
        listAll(PHARMA_LOT_SLUG, ""),
        listAll(RECALL_SLUG, ""),
        listAll(RECALL_IMPACT_SLUG, ""),
      ]);
      setLots(l);
      setRecalls(r);
      setImpacts(i);
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      if (failure.kind === "role_refused") setForbidden(true);
      else if (failure.kind === "not_served") setError("This workspace does not hold the pharma distribution pack.");
      else setError(requestFailureSentence(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(id: string, transition: "release" | "reject"): Promise<void> {
    setActing(`${id}:${transition}`);
    setRefusal(null);
    try {
      await runTransition(PHARMA_LOT_SLUG, id, transition);
      await load();
    } catch (e: unknown) {
      setRefusal({ err: e, operation: `POST /v1/${PHARMA_LOT_SLUG}/${id}/${transition}` });
    } finally {
      setActing(null);
    }
  }

  const day = today();
  const incomplete = [lots, recalls, impacts].some((x) => x !== null && !x.complete);

  return (
    <>
      <Topbar title="Pharma distribution" subtitle="Batch expiry, quality release and recalls" />
      <div className="px-8 py-6">
        <div className="mb-6 flex gap-2">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
                tab === t.key ? "bg-brand-50 text-brand-700" : "text-ink-muted hover:bg-surface-soft"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {forbidden && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            You don&apos;t have access to batch records. Ask an administrator for a pharma role.
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">{error}</div>
        )}
        {incomplete && (
          <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <span className="font-semibold">Partial figures. </span>
            This page stopped reading after its first 2,000 records of a kind; the figures below cover those.
          </div>
        )}
        {refusal && (
          <div className="mb-4">
            <RefusalNotice error={refusal.err} operation={refusal.operation} />
          </div>
        )}

        {tab === "expiry" && lots && (
          <ExpiryTab lots={lots.records} day={day} />
        )}
        {tab === "qa" && lots && (
          <QaTab lots={lots.records} acting={acting} onAct={(id, t) => void act(id, t)} />
        )}
        {tab === "recalls" && recalls && impacts && (
          <RecallsTab recalls={recalls.records} impacts={impacts.records} />
        )}
      </div>
    </>
  );
}

function ExpiryTab({ lots, day }: { lots: ReadonlyArray<Record<string, unknown>>; day: string }) {
  const { rows, unreadable } = expiryDashboard(lots, day);
  return (
    <div>
      <p className="mb-4 text-sm text-ink-muted">
        Batches still on the shelf (in quarantine or released), by months to expiry as of {formatCell(day, "date")}.
      </p>
      <table className="w-full max-w-2xl text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-faint">
            <th className="py-2">Months to expiry</th>
            <th className="py-2 text-right">Batches</th>
            <th className="py-2 text-right">Released</th>
            <th className="py-2 text-right">In quarantine</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.bucket} className={`border-b border-line ${r.bucket === "expired" && r.lots > 0 ? "text-brand-700" : ""}`}>
              <td className="py-2">{EXPIRY_BUCKET_LABEL[r.bucket]}</td>
              <td className="py-2 text-right">{r.lots}</td>
              <td className="py-2 text-right">{r.released}</td>
              <td className="py-2 text-right">{r.quarantine}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {unreadable > 0 && (
        <p className="mt-3 text-xs text-ink-faint">{unreadable} batch(es) carry no readable expiry date and are not counted.</p>
      )}
      <p className="mt-4 text-sm">
        <Link className="text-brand-700 underline" href={`/e/${PHARMA_LOT_SLUG}`}>
          All batches
        </Link>
      </p>
    </div>
  );
}

function QaTab({
  lots,
  acting,
  onAct,
}: {
  lots: ReadonlyArray<Record<string, unknown>>;
  acting: string | null;
  onAct: (id: string, transition: "release" | "reject") => void;
}) {
  const queue = lots.filter((l) => l["qa_status"] === "quarantine");
  if (queue.length === 0) {
    return <p className="text-sm text-ink-muted">No batch is waiting for a quality decision.</p>;
  }
  return (
    <div>
      <p className="mb-4 text-sm text-ink-muted">
        Batches in quarantine. A batch may not be released by the person who received it.
      </p>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-faint">
            <th className="py-2">Batch</th>
            <th className="py-2">Expires</th>
            <th className="py-2">Note</th>
            <th className="py-2" />
          </tr>
        </thead>
        <tbody>
          {queue.map((l) => {
            const id = str(l, "id");
            return (
              <tr key={id} className="border-b border-line">
                <td className="py-2">
                  <Link className="text-brand-700 underline" href={`/e/${PHARMA_LOT_SLUG}/${encodeURIComponent(id)}`}>
                    {str(l, "lot_number") || id}
                  </Link>
                </td>
                <td className="py-2">{formatCell(str(l, "expires_on"), "date")}</td>
                <td className="py-2 text-ink-muted">{str(l, "qa_note")}</td>
                <td className="py-2 text-right">
                  <button
                    type="button"
                    disabled={acting !== null}
                    onClick={() => onAct(id, "release")}
                    className="mr-2 rounded-lg border border-line px-3 py-1 text-sm hover:bg-surface-soft disabled:opacity-50"
                  >
                    Release
                  </button>
                  <button
                    type="button"
                    disabled={acting !== null}
                    onClick={() => onAct(id, "reject")}
                    className="rounded-lg border border-line px-3 py-1 text-sm text-brand-700 hover:bg-surface-soft disabled:opacity-50"
                  >
                    Reject
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RecallsTab({
  recalls,
  impacts,
}: {
  recalls: ReadonlyArray<Record<string, unknown>>;
  impacts: ReadonlyArray<Record<string, unknown>>;
}) {
  if (recalls.length === 0) return <p className="text-sm text-ink-muted">No recall has been raised.</p>;
  return (
    <div className="space-y-6">
      {recalls.map((r) => {
        const id = str(r, "id");
        const rows = impacts.filter((i) => i["recall_id"] === id);
        const s = summariseRecallImpacts(rows);
        return (
          <div key={id} className="rounded-xl border border-line p-4">
            <div className="mb-2 flex items-baseline gap-3">
              <Link className="font-semibold text-brand-700 underline" href={`/e/${RECALL_SLUG}/${encodeURIComponent(id)}`}>
                {str(r, "recall_number") || id}
              </Link>
              <span className="text-xs uppercase text-ink-faint">{str(r, "state")}</span>
              <span className="text-xs text-ink-faint">{str(r, "recall_class").replace("_", " ")}</span>
            </div>
            <p className="mb-3 text-sm text-ink-muted">{str(r, "reason")}</p>
            {rows.length === 0 ? (
              <p className="text-sm text-ink-muted">
                {str(r, "state") === "draft" ? "Affected customers are listed when the recall is initiated." : "No customer received a recalled batch."}
              </p>
            ) : (
              <>
                <p className="mb-2 text-sm">
                  {s.customers} customer(s), {s.open} still to return, {s.quantity} unit(s) shipped in total.
                </p>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-faint">
                      <th className="py-2">Customer</th>
                      <th className="py-2">Batch</th>
                      <th className="py-2">Shipment</th>
                      <th className="py-2 text-right">Quantity</th>
                      <th className="py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((i) => (
                      <tr key={str(i, "id")} className="border-b border-line">
                        <td className="py-2">{str(i, "account_id")}</td>
                        <td className="py-2">{str(i, "pharma_lot_id")}</td>
                        <td className="py-2">{str(i, "shipment_id")}</td>
                        <td className="py-2 text-right">{str(i, "quantity")}</td>
                        <td className="py-2">{str(i, "status")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
