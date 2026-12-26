"use client";

import { useCallback, useEffect, useState } from "react";

import {
  LEDGER_CAUSE_KEYS,
  ledgerReconciliation,
  recordedStatements,
  type LedgerCause,
  type LedgerCauseKey,
  type LedgerReconciliation,
  type LedgerWithoutLineGroup,
  type RecordedStatement,
} from "@/lib/bank-statements";
import { tr } from "@/lib/i18n";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

// A bank account's ledger balance against its latest statement (ADR-0594), or a statement picked from
// the account's recorded ones (ADR-0599): read-only, read as you, and computed by the server, which
// also says what explains a difference and where the statement history has a hole. Nothing here works
// a figure out.

const CAUSE_LABEL: Readonly<Record<LedgerCauseKey, string>> = {
  linesNotInLedger: tr("bank.ledgerCauseLinesNotInLedger"),
  ledgerWithoutLine: tr("bank.ledgerCauseLedgerWithoutLine"),
  postedAfterStatementDate: tr("bank.ledgerCausePostedAfter"),
  postedBeforeStatementLine: tr("bank.ledgerCausePostedBefore"),
  otherCurrencyLines: tr("bank.ledgerCauseOtherCurrency"),
  statementGaps: tr("bank.ledgerCauseStatementGaps"),
};

const KIND_LABEL: Readonly<Record<string, string>> = {
  unmatched: tr("bank.ledgerKindUnmatched"),
  awaiting_completion: tr("bank.ledgerKindAwaitingCompletion"),
  payment_without_line: tr("bank.ledgerKindPaymentWithoutLine"),
  entry_without_line: tr("bank.ledgerKindEntryWithoutLine"),
  balance_break: tr("bank.ledgerKindBalanceBreak"),
  date_gap: tr("bank.ledgerKindDateGap"),
};

// Where postings with no statement line came from (ADR-0599); an entry source the console does not
// name is shown as the server spelled it.
const GROUP_LABEL: Readonly<Record<string, string>> = {
  payment_without_line: tr("bank.ledgerGroupPaymentWithoutLine"),
  payment_unattributed: tr("bank.ledgerGroupPaymentUnattributed"),
  manual_journal: tr("bank.ledgerGroupManualJournal"),
  invoice: tr("bank.ledgerGroupInvoice"),
  bill: tr("bank.ledgerGroupBill"),
  payroll: tr("bank.ledgerGroupPayroll"),
  fx_revaluation: tr("bank.ledgerGroupFxRevaluation"),
  depreciation: tr("bank.ledgerGroupDepreciation"),
  system: tr("bank.ledgerGroupSystem"),
};

function groupText(g: LedgerWithoutLineGroup): string {
  if (g.group === "other_bank_account") {
    return tr("bank.ledgerGroupOtherBankAccount", {
      name: g.bankAccountName ?? g.bankAccountId ?? "",
    });
  }
  return GROUP_LABEL[g.group] ?? tr("bank.ledgerGroupOther", { source: g.group });
}

function continuityMark(s: RecordedStatement): string {
  if (s.continuity === "balance_break") return ` ${tr("bank.ledgerContinuityBreak")}`;
  if (s.continuity === "date_gap") return ` ${tr("bank.ledgerContinuityGap")}`;
  return "";
}

const SHOWN_ITEMS = 10;

function itemText(item: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of [
    "bookingDate",
    "entryDate",
    "entryNumber",
    "paymentNumber",
    "reference",
    "description",
  ]) {
    const v = item[key];
    if (typeof v === "string" && v.length > 0 && !parts.includes(v)) parts.push(v);
  }
  const kind = typeof item["kind"] === "string" ? KIND_LABEL[item["kind"]] : undefined;
  if (kind !== undefined) parts.push(kind);
  const days = item["uncoveredDays"];
  if (typeof days === "number" && days > 0) {
    parts.push(
      tr("bank.ledgerGapDays", {
        count: days,
        from: String(item["uncoveredFrom"] ?? ""),
        to: String(item["uncoveredTo"] ?? ""),
      }),
    );
  }
  const inGap = item["postingsWithoutLineInGap"];
  if (typeof inGap === "number" && inGap > 0) {
    parts.push(
      tr("bank.ledgerGapPostings", {
        count: inGap,
        total: String(item["postingsWithoutLineInGapTotal"] ?? ""),
      }),
    );
  }
  return parts.join(" · ");
}

function CauseBlock({
  label,
  cause,
  groups,
}: {
  label: string;
  cause: LedgerCause;
  groups?: readonly LedgerWithoutLineGroup[] | undefined;
}) {
  if (cause.count === 0) return null;
  return (
    <div className="mt-3">
      <div className="text-sm font-medium text-ink">
        {label} · {tr("bank.ledgerCauseSummary", { count: cause.count, total: cause.total })}
      </div>
      {groups !== undefined && groups.length > 1 && (
        <div className="mt-1">
          <div className="text-xs text-ink-faint">{tr("bank.ledgerBySource")}</div>
          <ul className="space-y-0.5 text-sm text-ink-muted">
            {groups.map((g) => (
              <li key={`${g.group}:${g.bankAccountId ?? ""}`} className="flex gap-3">
                <span className="w-28 shrink-0 text-end font-mono">{g.total}</span>
                <span>
                  {groupText(g)} ·{" "}
                  {tr("bank.ledgerCauseSummary", { count: g.count, total: g.total })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ul className="mt-1 space-y-0.5 text-sm text-ink-muted">
        {cause.items.slice(0, SHOWN_ITEMS).map((i, n) => (
          <li key={n} className="flex gap-3">
            <span className="w-28 shrink-0 text-end font-mono">{i.amount}</span>
            <span>{itemText(i)}</span>
          </li>
        ))}
      </ul>
      {cause.count > SHOWN_ITEMS && (
        <div className="mt-1 text-xs text-ink-faint">
          {tr("bank.ledgerMoreItems", { v0: cause.count - SHOWN_ITEMS })}
        </div>
      )}
    </div>
  );
}

export function BankLedgerReconciliation({
  bankAccountId,
  refreshKey,
}: {
  bankAccountId: string;
  refreshKey: number;
}) {
  const [asOf, setAsOf] = useState("");
  const [statementId, setStatementId] = useState("");
  const [statements, setStatements] = useState<readonly RecordedStatement[]>([]);
  // The cursor for the next, older page of statements (ADR-0631), or null once every page is shown.
  const [statementsCursor, setStatementsCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const [result, setResult] = useState<LedgerReconciliation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The account's recorded statements, for the picker (ADR-0599). A failure here leaves the picker
  // empty and the date input working, which is how the panel behaved before the list existed.
  useEffect(() => {
    setStatementId("");
    setOlderFailed(false);
    let current = true;
    recordedStatements(bankAccountId)
      .then((r) => {
        if (!current) return;
        setStatements(r.data);
        setStatementsCursor(r.page?.nextCursor ?? null);
      })
      .catch(() => {
        if (!current) return;
        setStatements([]);
        setStatementsCursor(null);
      });
    return () => {
      current = false;
    };
  }, [bankAccountId, refreshKey]);

  // The next page of older statements, added below those already listed (ADR-0631). A page may come
  // back short, or even empty, with a cursor still set; the button stays until the cursor is null.
  const loadOlder = useCallback(() => {
    if (statementsCursor === null) return;
    setLoadingOlder(true);
    setOlderFailed(false);
    recordedStatements(bankAccountId, statementsCursor)
      .then((r) => {
        setStatements((prev) => {
          const seen = new Set(prev.map((st) => st.id));
          return [...prev, ...r.data.filter((st) => !seen.has(st.id))];
        });
        setStatementsCursor(r.page?.nextCursor ?? null);
      })
      .catch(() => setOlderFailed(true))
      .finally(() => setLoadingOlder(false));
  }, [bankAccountId, statementsCursor]);

  const load = useCallback(() => {
    setBusy(true);
    ledgerReconciliation(bankAccountId, statementId !== "" ? { statementId } : { asOf })
      .then((r) => {
        setResult(r);
        setError(null);
      })
      .catch((e: unknown) => {
        setResult(null);
        setError(requestFailureSentence(classifyRequestFailure(e)));
      })
      .finally(() => setBusy(false));
  }, [bankAccountId, asOf, statementId, refreshKey]);
  useEffect(load, [load]);

  return (
    <div className="rounded-xl border border-line bg-white p-5">
      <div className="text-sm font-semibold text-ink">{tr("bank.ledgerTitle")}</div>
      <p className="mt-1 text-sm text-ink-muted">{tr("bank.ledgerIntro")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {statements.length > 0 && (
          <>
            <label className="text-sm text-ink-muted" htmlFor="ledger-statement">
              {tr("bank.ledgerStatementPick")}
            </label>
            <select
              id="ledger-statement"
              value={statementId}
              onChange={(e) => setStatementId(e.target.value)}
              className="rounded-lg border border-line px-3 py-1.5 text-sm"
            >
              <option value="">{tr("bank.ledgerStatementLatest")}</option>
              {statements.map((st) => (
                <option key={st.id} value={st.id}>
                  {tr("bank.ledgerStatementOption", {
                    reference: st.reference ?? st.id,
                    date: st.closingDate,
                    balance: st.closingBalance,
                  })}
                  {continuityMark(st)}
                </option>
              ))}
            </select>
            {statementsCursor !== null && (
              <button
                type="button"
                disabled={loadingOlder}
                onClick={loadOlder}
                className="rounded-lg border border-line px-3 py-1.5 text-sm text-ink disabled:opacity-50"
              >
                {loadingOlder
                  ? tr("bank.ledgerStatementsLoading")
                  : tr("bank.ledgerStatementsOlder")}
              </button>
            )}
            {olderFailed && (
              <span className="text-sm text-red-600">{tr("bank.ledgerStatementsOlderFailed")}</span>
            )}
          </>
        )}
        <label className="text-sm text-ink-muted" htmlFor="ledger-as-of">
          {tr("bank.ledgerAsOf")}
        </label>
        <input
          id="ledger-as-of"
          type="date"
          value={asOf}
          disabled={statementId !== ""}
          onChange={(e) => setAsOf(e.target.value)}
          className="rounded-lg border border-line px-3 py-1.5 text-sm disabled:opacity-50"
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
      {result !== null &&
        (result.status === "agrees" || result.status === "differs") &&
        result.statement !== null && (
          <div className="mt-3 text-sm">
            <div className="text-ink-muted">
              {tr("bank.ledgerStatement", {
                reference: result.statement.reference ?? "",
                date: result.statement.closingDate,
              })}
            </div>
            <table className="mt-2 text-sm">
              <tbody>
                <tr>
                  <td className="py-0.5 pe-6 text-ink-muted">
                    {tr("bank.ledgerStatementBalance")}
                  </td>
                  <td className="py-0.5 text-end font-mono">
                    {result.statementBalance} {result.currency}
                  </td>
                </tr>
                <tr>
                  <td className="py-0.5 pe-6 text-ink-muted">
                    {tr("bank.ledgerLedgerBalance")}
                    {result.ledgerAccount?.code ? ` (${result.ledgerAccount.code})` : ""}
                  </td>
                  <td className="py-0.5 text-end font-mono">
                    {result.ledgerBalance} {result.currency}
                  </td>
                </tr>
                <tr>
                  <td className="py-0.5 pe-6 font-medium text-ink">
                    {tr("bank.ledgerDifference")}
                  </td>
                  <td className="py-0.5 text-end font-mono font-medium">
                    {result.difference} {result.currency}
                  </td>
                </tr>
              </tbody>
            </table>
            <div
              className={`mt-2 ${result.status === "agrees" ? "text-emerald-700" : "text-amber-700"}`}
            >
              {result.status === "agrees"
                ? tr("bank.ledgerAgrees")
                : tr("bank.ledgerDiffers", {
                    difference: result.difference ?? "",
                    currency: result.currency,
                  })}
            </div>
            {result.comparedIn === "transaction" && (
              <div className="mt-1 text-xs text-ink-faint">
                {tr("bank.ledgerComparedInTransaction", { currency: result.currency })}
              </div>
            )}
            {result.statement.linesAddUp === false && (
              <div className="mt-1 text-xs text-amber-700">{tr("bank.ledgerLinesDoNotAddUp")}</div>
            )}
            {LEDGER_CAUSE_KEYS.map((k) => {
              const cause = result.causes?.[k];
              const groups =
                k === "ledgerWithoutLine" ? result.causes?.ledgerWithoutLine.bySource : undefined;
              return cause === undefined ? null : (
                <CauseBlock key={k} label={CAUSE_LABEL[k]} cause={cause} groups={groups} />
              );
            })}
            {result.status === "differs" &&
              result.unexplained !== undefined &&
              Number(result.unexplained) !== 0 && (
                <div className="mt-3 text-sm text-ink-muted">
                  {tr("bank.ledgerUnexplained", {
                    unexplained: result.unexplained,
                    currency: result.currency,
                  })}
                </div>
              )}
          </div>
        )}
    </div>
  );
}
