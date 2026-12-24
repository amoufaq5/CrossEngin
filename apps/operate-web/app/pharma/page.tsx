"use client";

// Pharma distribution (ADR-0533): the expiry dashboard, the QA queue and the recall page. All three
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
  expiryBucketLabel,
  expiryDashboard,
  listAll,
  lotsByRecall,
  onHandByLot,
  PHARMA_LOT_BALANCE_SLUG,
  PHARMA_LOT_SLUG,
  RECALL_IMPACT_SLUG,
  RECALL_LOT_SLUG,
  RECALL_SLUG,
  summariseRecallImpacts,
  unitsHeld,
  type BoundedList,
} from "@/lib/pharma";
import { codeLabel, localizeDigits, tr, type MessageKey } from "@/lib/i18n";
import { entityBySlug, enumLabel, useSchema, type UiEntitySchema } from "@/lib/schema";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

type Tab = "expiry" | "qa" | "recalls";

const TABS: ReadonlyArray<{ key: Tab; labelKey: MessageKey }> = [
  { key: "expiry", labelKey: "pharma.tabExpiry" },
  { key: "qa", labelKey: "pharma.tabQa" },
  { key: "recalls", labelKey: "pharma.tabRecalls" },
];

const n = (value: number): string => localizeDigits(String(value));

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function str(r: Record<string, unknown>, k: string): string {
  const v = r[k];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

/**
 * An enum value as the server labels it in the page's language (the pack's `i18n` bundle), or the
 * value's derived English before the schema has loaded — never the raw identifier.
 */
function valueText(
  entity: UiEntitySchema | undefined,
  r: Record<string, unknown>,
  field: string,
): string {
  const value = str(r, field);
  const declared = entity?.fields.find((f) => f.name === field);
  return declared === undefined ? codeLabel(value) : enumLabel(declared, value);
}

export default function PharmaPage() {
  const { schema } = useSchema();
  const [tab, setTab] = useState<Tab>("expiry");
  const [lots, setLots] = useState<BoundedList | null>(null);
  const [recalls, setRecalls] = useState<BoundedList | null>(null);
  const [impacts, setImpacts] = useState<BoundedList | null>(null);
  const [recallLinks, setRecallLinks] = useState<BoundedList | null>(null);
  // The stored per-batch balances (ADR-0542). Null when they could not be read — a role without
  // them, or a deployment predating them — which costs the units columns and not the page.
  const [balances, setBalances] = useState<BoundedList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ err: unknown; operation: string } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setForbidden(false);
    try {
      const [l, r, i, rl, b] = await Promise.all([
        listAll(PHARMA_LOT_SLUG, ""),
        listAll(RECALL_SLUG, ""),
        listAll(RECALL_IMPACT_SLUG, ""),
        listAll(RECALL_LOT_SLUG, ""),
        listAll(PHARMA_LOT_BALANCE_SLUG, "").catch(() => null),
      ]);
      setLots(l);
      setBalances(b);
      setRecalls(r);
      setImpacts(i);
      setRecallLinks(rl);
    } catch (e: unknown) {
      const failure = classifyRequestFailure(e);
      if (failure.kind === "role_refused") setForbidden(true);
      else if (failure.kind === "not_served") setError(tr("pharma.packNotHeld"));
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
  const onHand = balances === null ? null : onHandByLot(balances.records);
  const incomplete = [lots, recalls, impacts, recallLinks, balances].some(
    (x) => x !== null && !x.complete,
  );

  return (
    <>
      <Topbar title={tr("pharma.title")} subtitle={tr("pharma.subtitle")} />
      <div className="px-8 py-6">
        <div className="mb-6 flex gap-2">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
                tab === t.key
                  ? "bg-brand-50 text-brand-700"
                  : "text-ink-muted hover:bg-surface-soft"
              }`}
            >
              {tr(t.labelKey)}
            </button>
          ))}
        </div>

        {forbidden && (
          <div className="rounded-xl border border-line bg-surface-soft px-4 py-10 text-center text-sm text-ink-muted">
            {tr("pharma.noAccess")}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
            {error}
          </div>
        )}
        {incomplete && (
          <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <span className="font-semibold">{tr("pharma.partialFigures")}</span>
            {tr("pharma.stoppedReading", { count: 2000 })}
          </div>
        )}
        {refusal && (
          <div className="mb-4">
            <RefusalNotice error={refusal.err} operation={refusal.operation} />
          </div>
        )}

        {tab === "expiry" && lots && <ExpiryTab lots={lots.records} day={day} onHand={onHand} />}
        {tab === "qa" && lots && (
          <QaTab lots={lots.records} acting={acting} onAct={(id, t) => void act(id, t)} />
        )}
        {tab === "recalls" && recalls && impacts && (
          <RecallsTab
            recalls={recalls.records}
            impacts={impacts.records}
            recallEntity={entityBySlug(schema, RECALL_SLUG)}
            impactEntity={entityBySlug(schema, RECALL_IMPACT_SLUG)}
            recallLots={lotsByRecall(recallLinks?.records ?? [])}
            onHand={onHand}
          />
        )}
      </div>
    </>
  );
}

function ExpiryTab({
  lots,
  day,
  onHand,
}: {
  lots: ReadonlyArray<Record<string, unknown>>;
  day: string;
  onHand: ReadonlyMap<string, bigint> | null;
}) {
  const { rows, unreadable } = expiryDashboard(lots, day, onHand);
  return (
    <div>
      <p className="mb-4 text-sm text-ink-muted">
        {tr("pharma.expiryIntro", { day: formatCell(day, "date") })}
      </p>
      <table className="w-full max-w-2xl text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-faint">
            <th className="py-2">{tr("pharma.monthsToExpiry")}</th>
            <th className="py-2 text-right">{tr("pharma.batches")}</th>
            <th className="py-2 text-right">{tr("pharma.released")}</th>
            <th className="py-2 text-right">{tr("pharma.inQuarantine")}</th>
            {onHand !== null && <th className="py-2 text-right">{tr("pharma.unitsOnHand")}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.bucket}
              className={`border-b border-line ${r.bucket === "expired" && r.lots > 0 ? "text-brand-700" : ""}`}
            >
              <td className="py-2">{expiryBucketLabel(r.bucket)}</td>
              <td className="py-2 text-right">{n(r.lots)}</td>
              <td className="py-2 text-right">{n(r.released)}</td>
              <td className="py-2 text-right">{n(r.quarantine)}</td>
              {r.units !== null && <td className="py-2 text-right">{localizeDigits(r.units)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      {unreadable > 0 && (
        <p className="mt-3 text-xs text-ink-faint">
          {tr("pharma.unreadableExpiry", { count: unreadable })}
        </p>
      )}
      {onHand === null && (
        <p className="mt-3 text-xs text-ink-faint">{tr("pharma.balancesUnread")}</p>
      )}
      <p className="mt-4 text-sm">
        <Link className="text-brand-700 underline" href={`/e/${PHARMA_LOT_SLUG}`}>
          {tr("pharma.allBatches")}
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
    return <p className="text-sm text-ink-muted">{tr("pharma.qaEmpty")}</p>;
  }
  return (
    <div>
      <p className="mb-4 text-sm text-ink-muted">{tr("pharma.qaIntro")}</p>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-faint">
            <th className="py-2">{tr("pharma.batch")}</th>
            <th className="py-2">{tr("pharma.expires")}</th>
            <th className="py-2">{tr("pharma.note")}</th>
            <th className="py-2" />
          </tr>
        </thead>
        <tbody>
          {queue.map((l) => {
            const id = str(l, "id");
            return (
              <tr key={id} className="border-b border-line">
                <td className="py-2">
                  <Link
                    className="text-brand-700 underline"
                    href={`/e/${PHARMA_LOT_SLUG}/${encodeURIComponent(id)}`}
                  >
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
                    {tr("pharma.release")}
                  </button>
                  <button
                    type="button"
                    disabled={acting !== null}
                    onClick={() => onAct(id, "reject")}
                    className="rounded-lg border border-line px-3 py-1 text-sm text-brand-700 hover:bg-surface-soft disabled:opacity-50"
                  >
                    {tr("pharma.reject")}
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
  recallEntity,
  impactEntity,
  recallLots,
  onHand,
}: {
  recalls: ReadonlyArray<Record<string, unknown>>;
  impacts: ReadonlyArray<Record<string, unknown>>;
  recallEntity: UiEntitySchema | undefined;
  impactEntity: UiEntitySchema | undefined;
  recallLots: ReadonlyMap<string, readonly string[]>;
  onHand: ReadonlyMap<string, bigint> | null;
}) {
  if (recalls.length === 0)
    return <p className="text-sm text-ink-muted">{tr("pharma.noRecall")}</p>;
  return (
    <div className="space-y-6">
      {recalls.map((r) => {
        const id = str(r, "id");
        const rows = impacts.filter((i) => i["recall_id"] === id);
        const s = summariseRecallImpacts(rows);
        return (
          <div key={id} className="rounded-xl border border-line p-4">
            <div className="mb-2 flex items-baseline gap-3">
              <Link
                className="font-semibold text-brand-700 underline"
                href={`/e/${RECALL_SLUG}/${encodeURIComponent(id)}`}
              >
                {str(r, "recall_number") || id}
              </Link>
              <span className="text-xs text-ink-faint">{valueText(recallEntity, r, "state")}</span>
              <span className="text-xs text-ink-faint">
                {valueText(recallEntity, r, "recall_class")}
              </span>
            </div>
            <p className="mb-3 text-sm text-ink-muted">{str(r, "reason")}</p>
            {onHand !== null && recallLots.has(id) && (
              <p className="mb-2 text-sm">
                {tr("pharma.recallHeld", {
                  quantity: localizeDigits(unitsHeld(recallLots.get(id) ?? [], onHand)),
                })}
              </p>
            )}
            {rows.length === 0 ? (
              <p className="text-sm text-ink-muted">
                {str(r, "state") === "draft"
                  ? tr("pharma.recallDraftNoImpacts")
                  : tr("pharma.recallNoCustomer")}
              </p>
            ) : (
              <>
                <p className="mb-2 text-sm">
                  {tr("pharma.recallSummary", {
                    customers: s.customers,
                    open: s.open,
                    quantity: localizeDigits(s.quantity),
                  })}
                </p>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-faint">
                      <th className="py-2">{tr("pharma.customer")}</th>
                      <th className="py-2">{tr("pharma.batch")}</th>
                      <th className="py-2">{tr("pharma.shipment")}</th>
                      <th className="py-2 text-right">{tr("pharma.quantity")}</th>
                      <th className="py-2">{tr("pharma.status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((i) => (
                      <tr key={str(i, "id")} className="border-b border-line">
                        <td className="py-2">{str(i, "account_id")}</td>
                        <td className="py-2">{str(i, "pharma_lot_id")}</td>
                        <td className="py-2">{str(i, "shipment_id")}</td>
                        <td className="py-2 text-right">{str(i, "quantity")}</td>
                        <td className="py-2">{valueText(impactEntity, i, "status")}</td>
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
