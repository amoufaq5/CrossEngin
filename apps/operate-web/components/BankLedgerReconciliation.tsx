"use client";

import { useCallback, useEffect, useState } from "react";

import {
  LEDGER_CAUSE_KEYS,
  ledgerReconciliation,
  type LedgerCause,
  type LedgerCauseKey,
  type LedgerReconciliation,
} from "@/lib/bank-statements";
import { tr } from "@/lib/i18n";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

// A bank account's ledger balance against its latest statement (ADR-0594): read-only, read as you,
// and computed by the server, which also says what explains a difference. Nothing here works a
// figure out.

const CAUSE_LABEL: Readonly<Record<LedgerCauseKey, string>> = {
  linesNotInLedger: tr("bank.ledgerCauseLinesNotInLedger"),
  ledgerWithoutLine: tr("bank.ledgerCauseLedgerWithoutLine"),
  postedAfterStatementDate: tr("bank.ledgerCausePostedAfter"),
  postedBeforeStatementLine: tr("bank.ledgerCausePostedBefore"),
  otherCurrencyLines: tr("bank.ledgerCauseOtherCurrency"),
};

const KIND_LABEL: Readonly<Record<string, string>> = {
  unmatched: tr("bank.ledgerKindUnmatched"),
  awaiting_completion: tr("bank.ledgerKindAwaitingCompletion"),
  payment_without_line: tr("bank.ledgerKindPaymentWithoutLine"),
  entry_without_line: tr("bank.ledgerKindEntryWithoutLine"),
};

const SHOWN_ITEMS = 10;

function itemText(item: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["bookingDate", "entryDate", "entryNumber", "paymentNumber", "reference", "description"]) {
    const v = item[key];
    if (typeof v === "string" && v.length > 0 && !parts.includes(v)) parts.push(v);
  }
  const kind = typeof item["kind"] === "string" ? KIND_LABEL[item["kind"]] : undefined;
  if (kind !== undefined) parts.push(kind);
  return parts.join(" · ");
}

function CauseBlock({ label, cause }: { label: string; cause: LedgerCause }) {
  if (cause.count === 0) return null;
  return (
    <div className="mt-3">
      <div className="text-sm font-medium text-ink">
        {label} · {tr("bank.ledgerCauseSummary", { count: cause.count, total: cause.total })}
      </div>
      <ul className="mt-1 space-y-0.5 text-sm text-ink-muted">
        {cause.items.slice(0, SHOWN_ITEMS).map((i, n) => (
          <li key={n} className="flex gap-3">
            <span className="w-28 shrink-0 text-end font-mono">{i.amount}</span>
            <span>{itemText(i)}</span>
          </li>
        ))}
      </ul>
      {cause.count > SHOWN_ITEMS && (
        <div className="mt-1 text-xs text-ink-faint">{tr("bank.ledgerMoreItems", { v0: cause.count - SHOWN_ITEMS })}</div>
      )}
    </div>
  );
}

export function BankLedgerReconciliation({ bankAccountId, refreshKey }: { bankAccountId: string; refreshKey: number }) {
  const [asOf, setAsOf] = useState("");
  const [result, setResult] = useState<LedgerReconciliation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setBusy(true);
    ledgerReconciliation(bankAccountId, asOf)
      .then((r) => {
        setResult(r);
        setError(null);
      })
      .catch((e: unknown) => {
        setResult(null);
        setError(requestFailureSentence(classifyRequestFailure(e)));
      })
      .finally(() => setBusy(false));
  }, [bankAccountId, asOf, refreshKey]);
  useEffect(load, [load]);

  return (
    <div className="rounded-xl border border-line bg-white p-5">
      <div className="text-sm font-semibold text-ink">{tr("bank.ledgerTitle")}</div>
      <p className="mt-1 text-sm text-ink-muted">{tr("bank.ledgerIntro")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <label className="text-sm text-ink-muted" htmlFor="ledger-as-of">
          {tr("bank.ledgerAsOf")}
        </label>
        <input
          id="ledger-as-of"
          type="date"
          value={asOf}
          onChange={(e) => setAsOf(e.target.value)}
          className="rounded-lg border border-line px-3 py-1.5 text-sm"
        />
        <button
          type="button"
          disabled={busy}
          onClick={load}
          className="rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-ink disabled:opacity-50"
        >
          {tr("bank.ledgerCompare")}
        </button>
      </div>
      {error !== null && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {result !== null && result.status === "no_ledger_account" && (
        <div className="mt-3 text-sm text-ink-muted">{tr("bank.ledgerNoLedgerAccount")}</div>
      )}
      {result !== null && result.status === "no_statement_balance" && (
        <div className="mt-3 text-sm text-ink-muted">{tr("bank.ledgerNoStatement")}</div>
      )}
      {result !== null && (result.status === "agrees" || result.status === "differs") && result.statement !== null && (
        <div className="mt-3 text-sm">
          <div className="text-ink-muted">
            {tr("bank.ledgerStatement", { reference: result.statement.reference ?? "", date: result.statement.closingDate })}
          </div>
          <table className="mt-2 text-sm">
            <tbody>
              <tr>
                <td className="py-0.5 pe-6 text-ink-muted">{tr("bank.ledgerStatementBalance")}</td>
                <td className="py-0.5 text-end font-mono">{result.statementBalance} {result.currency}</td>
              </tr>
              <tr>
                <td className="py-0.5 pe-6 text-ink-muted">
                  {tr("bank.ledgerLedgerBalance")}
                  {result.ledgerAccount?.code ? ` (${result.ledgerAccount.code})` : ""}
                </td>
                <td className="py-0.5 text-end font-mono">{result.ledgerBalance} {result.currency}</td>
              </tr>
              <tr>
                <td className="py-0.5 pe-6 font-medium text-ink">{tr("bank.ledgerDifference")}</td>
                <td className="py-0.5 text-end font-mono font-medium">{result.difference} {result.currency}</td>
              </tr>
            </tbody>
          </table>
          <div className={`mt-2 ${result.status === "agrees" ? "text-emerald-700" : "text-amber-700"}`}>
            {result.status === "agrees"
              ? tr("bank.ledgerAgrees")
              : tr("bank.ledgerDiffers", { difference: result.difference ?? "", currency: result.currency })}
          </div>
          {result.comparedIn === "transaction" && (
            <div className="mt-1 text-xs text-ink-faint">{tr("bank.ledgerComparedInTransaction", { currency: result.currency })}</div>
          )}
          {result.statement.linesAddUp === false && (
            <div className="mt-1 text-xs text-amber-700">{tr("bank.ledgerLinesDoNotAddUp")}</div>
          )}
          {LEDGER_CAUSE_KEYS.map((k) => {
            const cause = result.causes?.[k];
            return cause === undefined ? null : <CauseBlock key={k} label={CAUSE_LABEL[k]} cause={cause} />;
          })}
          {result.status === "differs" && result.unexplained !== undefined && Number(result.unexplained) !== 0 && (
            <div className="mt-3 text-sm text-ink-muted">
              {tr("bank.ledgerUnexplained", { unexplained: result.unexplained, currency: result.currency })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
