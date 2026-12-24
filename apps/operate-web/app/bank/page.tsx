"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { BankLedgerReconciliation } from "@/components/BankLedgerReconciliation";
import { Topbar } from "@/components/Topbar";
import {
  BANK_FORMAT_LABEL,
  BANK_STATEMENT_FORMATS,
  guessFormat,
  importStatement,
  listBankAccounts,
  fromUnits,
  linkPayment,
  spreadPayment,
  combinePayments,
  listBankLines,
  matchLine,
  matchOptions,
  widerSearchCouldHelp,
  recordSplit,
  splitArithmetic,
  toUnits,
  SUGGESTION_KIND_LABEL,
  type BankAccount,
  type BankLine,
  type BankStatementFormat,
  type ImportResult,
  type LineMatchOptions,
  type MatchCandidate,
  type PreviewLine,
  type SplitAllocation,
  type SpreadSuggestion,
  type CombineSuggestion,
} from "@/lib/bank-statements";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { tr, trn } from "@/lib/i18n";

// Bank statements (ADR-0504, ADR-0505): import a statement file into a bank account, see which lines
// payments record, and record a line against the open invoice or bill that owes exactly its amount,
// against several at once, against part of one, or net of the bank's fee — from the server's
// suggestions or by hand. Every call runs as you on the server, so the grants, checks and audit rows
// are yours.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

/**
 * A refused split, spread or combine (ADR-0511, ADR-0512): each records the whole set or nothing, so
 * the sentence is the server's own detail — which names what was refused and says nothing was
 * recorded — and the usual remedy. The server points at the refused write with `paymentId`,
 * `lineId` or `documentId`.
 */
function allOrNothingSentence(err: unknown): string {
  if (
    err instanceof ApiError &&
    ["paymentId", "lineId", "documentId"].some((k) => typeof err.fields[k] === "string")
  ) {
    const explained = explainRefusal(err);
    const detail =
      err.detail !== "" ? err.detail : (explained?.what ?? tr("bank.paymentWasRefused"));
    const why = /[.!?]$/.test(detail) ? detail : `${detail}.`;
    return explained !== null ? `${why} ${explained.fix}` : why;
  }
  return sentence(err);
}

interface DraftRow {
  readonly documentId: string;
  readonly amount: string;
}

/** The hand-made split: documents from the line's open ones, an amount each, and the bank's fee. */
function SplitEditor({
  line,
  options,
  initial,
  busy,
  onRecord,
}: {
  line: BankLine;
  options: LineMatchOptions;
  initial: { rows: readonly DraftRow[]; fee: string } | null;
  busy: boolean;
  onRecord: (allocations: readonly SplitAllocation[], fee: string) => void;
}) {
  const inbound = !line.amount.startsWith("-");
  const [rows, setRows] = useState<readonly DraftRow[]>(
    initial?.rows ?? [{ documentId: "", amount: "" }],
  );
  const [fee, setFee] = useState(initial?.fee ?? "");
  useEffect(() => {
    if (initial !== null) {
      setRows(initial.rows);
      setFee(initial.fee);
    }
  }, [initial]);
  const docs = options.openDocuments;
  const byId = new Map(docs.map((d) => [d.documentId, d] as const));
  const filled = rows.filter((r) => r.documentId !== "");
  const figures = splitArithmetic(
    inbound,
    options.remaining,
    filled.map((r) => r.amount),
    fee,
  );
  const set = (i: number, patch: Partial<DraftRow>) =>
    setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="mt-3 rounded-lg border border-line p-3">
      <div className="text-sm font-medium text-ink">{tr("bank.splitHand")}</div>
      {docs.length === 0 ? (
        <div className="mt-1 text-sm text-ink-muted">
          {trn("bank.noOpenHasAnythingLeft", {
            v0: inbound ? tr("common.docInvoice") : tr("common.docBill"),
            currency: line.currency,
          })}
        </div>
      ) : (
        <>
          {rows.map((r, i) => (
            <div key={i} className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <select
                aria-label={tr("bank.document", { v0: (i + 1).toString() })}
                className="min-w-[16rem] rounded-lg border border-line px-2 py-1"
                value={r.documentId}
                onChange={(e) => {
                  const d = byId.get(e.target.value);
                  set(i, {
                    documentId: e.target.value,
                    amount: r.amount === "" && d ? d.outstanding : r.amount,
                  });
                }}
              >
                <option value="">
                  {trn("bank.choose", { v0: inbound ? tr("bank.invoice") : tr("bank.bill") })}
                </option>
                {docs.map((d) => (
                  <option key={d.documentId} value={d.documentId}>
                    {trn("bank.owes", {
                      v0: d.number ?? d.documentId,
                      outstanding: d.outstanding,
                      v1: d.dueDate !== null ? tr("bank.due", { dueDate: d.dueDate }) : "",
                      v2: d.referenceMatches ? tr("bank.namedLine") : "",
                    })}
                  </option>
                ))}
              </select>
              <input
                aria-label={tr("bank.amount", { v0: (i + 1).toString() })}
                inputMode="decimal"
                className="w-28 rounded-lg border border-line px-2 py-1 text-end font-mono"
                value={r.amount}
                placeholder="0.00"
                onChange={(e) => set(i, { amount: e.target.value })}
              />
              {rows.length > 1 && (
                <button
                  type="button"
                  className="text-xs text-ink-muted hover:underline"
                  onClick={() => setRows(rows.filter((_, j) => j !== i))}
                >
                  {tr("common.remove")}
                </button>
              )}
            </div>
          ))}
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
            <button
              type="button"
              className="text-brand-700 hover:underline"
              onClick={() => setRows([...rows, { documentId: "", amount: "" }])}
            >
              {tr("bank.addDocument")}
            </button>
            <label className="ms-auto flex items-center gap-2 text-ink-muted">
              {inbound ? tr("bank.feeBankKept") : tr("bank.feeBankCharged")}
              <input
                aria-label={tr("bank.bankFee")}
                inputMode="decimal"
                className="w-24 rounded-lg border border-line px-2 py-1 text-end font-mono"
                value={fee}
                placeholder="0.00"
                onChange={(e) => setFee(e.target.value)}
              />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
            <span className={figures.left < 0 ? "text-red-600" : "text-ink-muted"}>
              {trn("bank.recordsLeftLine", {
                v0: fromUnits(figures.net),
                remaining: options.remaining,
                v1:
                  figures.left === 0
                    ? tr("bank.all2")
                    : figures.left > 0
                      ? tr("bank.wouldStillLeft", { v0: fromUnits(figures.left) })
                      : tr("bank.tooMuch", { v0: fromUnits(-figures.left) }),
              })}
            </span>
            <button
              type="button"
              disabled={busy || !figures.valid || figures.left < 0}
              onClick={() =>
                onRecord(
                  filled.map((r) => ({
                    documentType: inbound ? "invoice" : "bill",
                    documentId: r.documentId,
                    amount: r.amount.trim(),
                  })),
                  fee.trim(),
                )
              }
              className="ms-auto rounded-lg bg-brand px-3 py-1 font-medium text-white disabled:opacity-50"
            >
              {tr("bank.recordSplit")}
            </button>
          </div>
          {options.openDocumentsTruncated === true && (
            <div className="mt-1 text-xs text-ink-faint">
              {tr("bank.only100EarliestDueDocuments")}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LineRow({ line, onMatched }: { line: BankLine; onMatched: () => void }) {
  const [options, setOptions] = useState<LineMatchOptions | null>(null);
  const [draft, setDraft] = useState<{ rows: readonly DraftRow[]; fee: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const inbound = !line.amount.startsWith("-");

  const find = (search: "standard" | "wide" = "standard") => {
    setBusy(true);
    setError(null);
    matchOptions(line.id, search)
      .then(setOptions)
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };
  const stoppedNote = (
    stopped: readonly {
      stoppedAt?: string;
      refusal?: { code: string; detail: string | null } | null;
    }[],
  ) => {
    const s = stopped.find((p) => p.stoppedAt !== undefined || (p.refusal ?? null) !== null);
    if (s === undefined) return null;
    const why = s.refusal?.detail ?? s.refusal?.code ?? tr("bank.refusedWord");
    return tr("bank.paymentWasCreatedButIts", { v0: s.stoppedAt ?? tr("bank.nextStep"), why });
  };
  const match = (c: MatchCandidate) => {
    setBusy(true);
    setError(null);
    matchLine(line.id, c)
      .then((r) => {
        setNote(stoppedNote([r]));
        onMatched();
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };
  const link = (paymentId: string) => {
    setBusy(true);
    setError(null);
    linkPayment(line.id, paymentId)
      .then(() => {
        setNote(null);
        setOptions(null);
        onMatched();
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };
  const spread = (s: SpreadSuggestion) => {
    setBusy(true);
    setError(null);
    spreadPayment(s.paymentId, s.lines)
      .then(() => {
        setNote(null);
        setOptions(null);
        onMatched();
      })
      .catch((e: unknown) => setError(allOrNothingSentence(e)))
      .finally(() => setBusy(false));
  };
  const combine = (s: CombineSuggestion) => {
    setBusy(true);
    setError(null);
    combinePayments(
      line.id,
      s.payments.map((p) => p.paymentId),
    )
      .then(() => {
        setNote(null);
        setOptions(null);
        onMatched();
      })
      .catch((e: unknown) => setError(allOrNothingSentence(e)))
      .finally(() => setBusy(false));
  };
  const split = (allocations: readonly SplitAllocation[], fee: string) => {
    setBusy(true);
    setError(null);
    recordSplit(line.id, allocations, fee)
      .then((r) => {
        setNote(stoppedNote(r.payments));
        setOptions(null);
        onMatched();
      })
      .catch((e: unknown) => setError(allOrNothingSentence(e)))
      .finally(() => setBusy(false));
  };

  // A set of payments the line names outranks spreads it does not: the bank's own text is the
  // strongest evidence there is of what the line is (ADR-0510).
  const combineFirst =
    options !== null &&
    (options.combineSuggestions ?? []).some((s) => s.namedCount > 0) &&
    !(options.spreadSuggestions ?? []).some((s) => s.namedByLine);
  return (
    <>
      <tr className="border-t border-line align-top">
        <td className="whitespace-nowrap py-2 pe-3">{line.booking_date}</td>
        <td
          className={`whitespace-nowrap py-2 pe-3 text-end font-mono ${inbound ? "text-emerald-700" : "text-ink"}`}
        >
          {line.amount} {line.currency}
        </td>
        <td className="py-2 pe-3">
          <div>{line.description ?? "—"}</div>
          {line.reference && (
            <div className="text-xs text-ink-faint">
              {trn("bank.ref", { reference: line.reference })}
            </div>
          )}
        </td>
        <td className="py-2">
          {line.matchedPayments.map((p) => (
            <div key={p.id}>
              <Link href={`/e/payments/${p.id}`} className="text-sm text-brand-700 hover:underline">
                {p.paymentNumber ?? tr("bank.payment")} ({p.state ?? "?"})
              </Link>
              <span className="ms-1 text-xs text-ink-faint">
                {p.amount}
                {p.fee !== null && p.fee !== "" && Number(p.fee) !== 0
                  ? tr("bank.fee", { fee: p.fee })
                  : ""}
                {p.shareId !== undefined && p.shareId !== null && p.recorded !== undefined
                  ? tr("bank.line", { recorded: p.recorded })
                  : ""}
              </span>
            </div>
          ))}
          {line.matchStatus !== "matched" && (
            <div className="flex items-center gap-2">
              {line.matchStatus === "partial" && (
                <span className="text-xs text-amber-700">
                  {trn("bank.left", { remaining: line.remaining })}
                </span>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => find()}
                className="rounded-lg border border-line px-3 py-1 text-sm text-ink disabled:opacity-50"
              >
                {line.matchStatus === "partial" ? tr("bank.matchRest") : tr("bank.findMatch")}
              </button>
            </div>
          )}
        </td>
      </tr>
      {(options !== null || error !== null || note !== null) && (
        <tr>
          <td colSpan={4} className="pb-3">
            {options !== null && (
              <div className="text-sm">
                <div className="flex flex-col">
                  {(options.spreadSuggestions ?? []).length > 0 && (
                    <div className="mb-2">
                      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                        {trn("bank.onePaymentOverSeveralLines", {
                          v0: options.spreadWindowDays !== undefined && (
                            <span className="normal-case tracking-normal">
                              {trn("bank.linesWithinOne", { count: options.spreadWindowDays })}
                            </span>
                          ),
                        })}
                      </div>
                      {(options.spreadSuggestions ?? []).map((s) => (
                        <div
                          key={`${s.paymentId}:${s.lines.map((l) => l.lineId).join(",")}`}
                          className="mt-1 flex items-start gap-3"
                        >
                          <div>
                            <Link
                              href={`/e/payments/${s.paymentId}`}
                              className="font-medium text-brand-700 hover:underline"
                            >
                              {s.paymentNumber ?? tr("bank.payment")}
                            </Link>
                            <span className="ms-2 text-ink-muted">
                              {trn("bank.notYetLine", {
                                unrecorded: s.unrecorded,
                                currency: line.currency,
                              })}
                            </span>
                            {s.namedByLine && (
                              <span className="ms-2 rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                                {tr("bank.namedBankLine")}
                              </span>
                            )}
                            <ul className="mt-0.5 text-xs text-ink-muted">
                              {s.lines.map((l) => (
                                <li key={l.lineId}>
                                  {l.thisLine
                                    ? tr("bank.line2")
                                    : tr("bank.line3", { v0: l.bookingDate ?? "?" })}
                                  {l.reference !== null && !l.thisLine
                                    ? tr("bank.ref2", { reference: l.reference })
                                    : ""}
                                  : {l.amount}
                                  {!s.sameBankAccount &&
                                  l.bankAccountId !==
                                    (s.lines.find((x) => x.thisLine)?.bankAccountId ?? null)
                                    ? tr("bank.anotherBankAccount")
                                    : ""}
                                </li>
                              ))}
                            </ul>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => spread(s)}
                            className="ms-auto rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                          >
                            {trn("bank.spreadOverLines", { length: s.lines.length })}
                          </button>
                        </div>
                      ))}
                      {options.spreadSearchExhausted === true && (
                        <div className="mt-1 text-xs text-ink-faint">
                          {tr("bank.notEveryCombinationLinesWas")}
                        </div>
                      )}
                    </div>
                  )}
                  {(options.spreadPoolCuts ?? []).length > 0 && (
                    <div className="mb-2 text-xs text-ink-faint">
                      {(options.spreadPoolCuts ?? []).map((cut) => (
                        <div key={cut.paymentId}>
                          {trn("bank.onlyNearestLinesAccountS", {
                            v0: cut.paymentNumber ?? tr("bank.payment2"),
                            linesSearched: cut.linesSearched,
                            linesLeftOut: cut.linesLeftOut,
                            v1: cut.linesLeftOut === 1 ? tr("bank.lineWas") : tr("bank.linesWere"),
                          })}
                        </div>
                      ))}
                    </div>
                  )}
                  {options.spreadLinesTruncated === true && (
                    <div className="mb-2 text-xs text-ink-faint">
                      {trn("bank.thereMoreOpenLinesThan", {
                        v0:
                          options.spreadWindowDays !== undefined
                            ? tr("bank.withinDaysDate", { v0: String(options.spreadWindowDays) })
                            : tr("bank.aroundDate"),
                      })}
                    </div>
                  )}
                  {(options.combineSuggestions ?? []).length > 0 && (
                    <div className={combineFirst ? "order-first mb-2" : "mb-2"}>
                      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                        {tr("bank.severalPaymentsMakingUpLine")}
                      </div>
                      {(options.combineSuggestions ?? []).map((s) => (
                        <div
                          key={s.payments.map((p) => p.paymentId).join(",")}
                          className="mt-1 flex items-start gap-3"
                        >
                          <div>
                            <span className="text-ink-muted">
                              {trn("bank.paymentsTogether", {
                                length: s.payments.length,
                                total: s.total,
                                currency: line.currency,
                              })}
                            </span>
                            {!s.sameParty && (
                              <span className="ms-2 text-xs text-amber-700">
                                {tr("bank.moreThanOneCustomerSupplier")}
                              </span>
                            )}
                            <ul className="mt-0.5 text-xs text-ink-muted">
                              {s.payments.map((p) => (
                                <li key={p.paymentId}>
                                  <Link
                                    href={`/e/payments/${p.paymentId}`}
                                    className="text-brand-700 hover:underline"
                                  >
                                    {p.paymentNumber ?? tr("bank.payment")}
                                  </Link>
                                  : {p.unrecorded}
                                  {p.paidAt !== null
                                    ? tr("bank.paid", { v0: p.paidAt.slice(0, 10) })
                                    : ""}
                                  {p.namedByLine ? tr("bank.namedBankLine2") : ""}
                                </li>
                              ))}
                            </ul>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => combine(s)}
                            className="ms-auto rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                          >
                            {trn("bank.recordAll", { length: s.payments.length })}
                          </button>
                        </div>
                      ))}
                      {options.combineSearchExhausted === true && (
                        <div className="mt-1 text-xs text-ink-faint">
                          {tr("bank.notEveryCombinationPaymentsWas")}
                        </div>
                      )}
                    </div>
                  )}
                  {widerSearchCouldHelp(options) && (
                    <div className="mb-2 flex items-center gap-3 text-xs text-ink-faint">
                      <span>{tr("bank.widerSearchLooksMoreLines")}</span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => find("wide")}
                        className="rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                      >
                        {tr("bank.searchWider")}
                      </button>
                    </div>
                  )}
                  {options.searchDepth === "wide" && (
                    <div className="mb-2 text-xs text-ink-faint">
                      {tr("bank.searchedWiderLine")}
                    </div>
                  )}
                  {options.combinePoolCut != null && (
                    <div className="mb-2 text-xs text-ink-faint">
                      {trn("bank.onlyPaymentsDatedNearestLine", {
                        paymentsSearched: options.combinePoolCut.paymentsSearched,
                        paymentsLeftOut: options.combinePoolCut.paymentsLeftOut,
                        v0:
                          options.combinePoolCut.paymentsLeftOut === 1
                            ? tr("bank.paymentWas")
                            : tr("bank.paymentsWere"),
                      })}
                    </div>
                  )}
                </div>
                {(options.existingPayments ?? []).length > 0 && (
                  <div className="mb-2">
                    <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                      {tr("bank.alreadyRecordedHand")}
                    </div>
                    {(options.existingPayments ?? []).map((p) => (
                      <div key={p.id} className="mt-1 flex items-center gap-3">
                        <Link
                          href={`/e/payments/${p.id}`}
                          className="font-medium text-brand-700 hover:underline"
                        >
                          {p.paymentNumber ?? tr("bank.payment")}
                        </Link>
                        <span className="text-ink-muted">
                          {p.net} {line.currency} · {p.state}
                          {p.paidAt !== null ? tr("bank.paid", { v0: p.paidAt.slice(0, 10) }) : ""}
                          {p.unrecorded !== undefined && p.unrecorded !== p.net
                            ? tr("bank.notYetLine2", { unrecorded: p.unrecorded })
                            : ""}
                          {p.wouldRecord !== undefined
                            ? tr("bank.linksHere", { wouldRecord: p.wouldRecord })
                            : ""}
                          {p.fillsLine
                            ? ""
                            : tr("bank.leavesLine", {
                                v0: fromUnits(
                                  (toUnits(options.remaining) ?? 0) -
                                    (toUnits(p.wouldRecord ?? p.net) ?? 0),
                                ),
                              })}
                          {p.spreads === true &&
                          p.unrecorded !== undefined &&
                          p.wouldRecord !== undefined &&
                          p.unrecorded !== p.wouldRecord
                            ? tr("bank.paymentLeftAnotherLine", {
                                v0: fromUnits(
                                  (toUnits(p.unrecorded) ?? 0) - (toUnits(p.wouldRecord) ?? 0),
                                ),
                              })
                            : ""}
                        </span>
                        {p.referenceMatches && (
                          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                            {tr("bank.namedBankLine3")}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => link(p.id)}
                          className="ms-auto rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                        >
                          {tr("common.link")}
                        </button>
                      </div>
                    ))}
                    {options.existingPaymentsTruncated === true && (
                      <div className="mt-1 text-xs text-ink-faint">
                        {tr("bank.onlyMostRecentPaymentsWere")}
                      </div>
                    )}
                    <div className="mt-1 text-xs text-ink-faint">
                      {tr("bank.paymentBankBookedSeveralLines")}
                    </div>
                  </div>
                )}
                {options.candidates.length === 0 &&
                  options.suggestions.length === 0 &&
                  (options.existingPayments ?? []).length === 0 &&
                  (options.spreadSuggestions ?? []).length === 0 &&
                  (options.combineSuggestions ?? []).length === 0 && (
                    <div className="text-ink-muted">
                      {trn("bank.noOpenOwesExactlyLeft", {
                        v0: inbound ? tr("common.docInvoice") : tr("common.docBill"),
                        remaining: options.remaining,
                        currency: line.currency,
                      })}
                    </div>
                  )}
                {options.candidates.map((c) => (
                  <div key={c.documentId} className="mt-1 flex items-center gap-3">
                    <span className="font-medium">{c.number ?? c.documentId}</span>
                    <span className="text-ink-muted">
                      {trn("bank.owes2", {
                        outstanding: c.outstanding,
                        state: c.state,
                        v0: c.dueDate !== null ? tr("bank.due", { dueDate: c.dueDate }) : "",
                      })}
                    </span>
                    {c.referenceMatches && (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                        {tr("bank.namedBankLine3")}
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => match(c)}
                      className="ms-auto rounded-lg bg-brand px-3 py-1 font-medium text-white disabled:opacity-50"
                    >
                      {tr("bank.recordPayment")}
                    </button>
                  </div>
                ))}
                {options.suggestions.map((sg, i) => (
                  <div key={i} className="mt-2 rounded-lg border border-line p-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-surface-soft px-2 py-0.5 text-xs font-medium text-ink">
                        {SUGGESTION_KIND_LABEL[sg.kind]}
                      </span>
                      {sg.namedByLine && (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                          {tr("bank.namedBankLine3")}
                        </span>
                      )}
                      <span className="text-ink-muted">{sg.reason}</span>
                      <span className="ms-auto flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            setDraft({
                              rows: sg.allocations.map((a) => ({
                                documentId: a.documentId,
                                amount: a.amount,
                              })),
                              fee: sg.fee === "0.00" ? "" : sg.fee,
                            })
                          }
                          className="rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                        >
                          {tr("common.edit")}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            split(
                              sg.allocations.map((a) => ({
                                documentType: a.documentType,
                                documentId: a.documentId,
                                amount: a.amount,
                              })),
                              sg.fee,
                            )
                          }
                          className="rounded-lg bg-brand px-3 py-1 font-medium text-white disabled:opacity-50"
                        >
                          {tr("bank.record")}
                        </button>
                      </span>
                    </div>
                    <ul className="mt-1 text-ink-muted">
                      {sg.allocations.map((a) => (
                        <li key={a.documentId}>
                          {a.number ?? a.documentId}: {a.amount}
                          {a.amount !== a.outstanding
                            ? tr("bank.owed", { outstanding: a.outstanding })
                            : ""}
                        </li>
                      ))}
                      {sg.fee !== "0.00" && (
                        <li>{trn("bank.bankFeePostedBankCharges", { fee: sg.fee })}</li>
                      )}
                      {sg.leftOver !== "0.00" && (
                        <li>{trn("bank.lineLeftLater", { leftOver: sg.leftOver })}</li>
                      )}
                    </ul>
                  </div>
                ))}
                {options.searchExhausted && (
                  <div className="mt-1 text-xs text-ink-faint">
                    {tr("bank.searchSplitsStoppedItsLimit")}
                  </div>
                )}
                <SplitEditor
                  line={line}
                  options={options}
                  initial={draft}
                  busy={busy}
                  onRecord={split}
                />
              </div>
            )}
            {note !== null && <div className="mt-1 text-sm text-amber-700">{note}</div>}
            {error !== null && <div className="mt-1 text-sm text-red-600">{error}</div>}
          </td>
        </tr>
      )}
    </>
  );
}

export default function BankPage() {
  const [accounts, setAccounts] = useState<readonly BankAccount[] | null>(null);
  const [accountId, setAccountId] = useState<string>("");
  const [status, setStatus] = useState<"unmatched" | "matched" | "all">("unmatched");
  const [lines, setLines] = useState<readonly BankLine[] | null>(null);
  const [totals, setTotals] = useState<{ lines: number; matched: number; partial: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  const [format, setFormat] = useState<BankStatementFormat>("csv");
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  // Bumped after an import or a match, so the ledger comparison is asked again.
  const [ledgerRefresh, setLedgerRefresh] = useState(0);

  useEffect(() => {
    listBankAccounts()
      .then((a) => {
        setAccounts(a);
        if (a.length > 0) setAccountId((current) => (current === "" ? (a[0]?.id ?? "") : current));
      })
      .catch((e: unknown) => setError(sentence(e)));
  }, []);

  const load = useCallback(() => {
    if (accountId === "") return;
    listBankLines(accountId, status)
      .then((r) => {
        setLines(r.data);
        setTotals(r.totals);
        setError(null);
        setLedgerRefresh((n) => n + 1);
      })
      .catch((e: unknown) => setError(sentence(e)));
  }, [accountId, status]);
  useEffect(load, [load]);

  const pick = (f: File | undefined) => {
    setPreview(null);
    setResult(null);
    if (f === undefined) return setFile(null);
    void f.text().then((content) => {
      setFile({ name: f.name, content });
      setFormat(guessFormat(f.name, content.slice(0, 2000)));
    });
  };
  const run = (dryRun: boolean) => {
    if (file === null || accountId === "") return;
    setBusy(true);
    setError(null);
    importStatement(accountId, format, file.content, dryRun)
      .then((r) => {
        if (dryRun) setPreview(r);
        else {
          setResult(r);
          setPreview(null);
          load();
        }
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const previewLines =
    preview !== null && Array.isArray(preview.lines)
      ? (preview.lines as readonly PreviewLine[])
      : [];

  return (
    <div>
      <Topbar
        title={tr("common.bankStatements")}
        subtitle={tr("bank.importStatementsMatchThemInvoices")}
      />
      <div className="space-y-5 p-6">
        <Link href="/bank/feeds" className="text-sm text-brand-700 hover:underline">
          {tr("bankFeeds.openFeeds")}
        </Link>
        {accounts !== null && accounts.length === 0 && (
          <div className="rounded-xl border border-line bg-white p-5 text-sm text-ink-muted">
            {trn("bank.thereNoBankAccountYet", {
              link: (
                <Link href="/e/bank-accounts?new=1" className="text-brand-700 hover:underline">
                  {tr("bank.addOne")}
                </Link>
              ),
            })}
          </div>
        )}
        {accounts !== null && accounts.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-sm text-ink-muted" htmlFor="account">
                {tr("common.account")}
              </label>
              <select
                id="account"
                className="rounded-lg border border-line px-3 py-1.5 text-sm"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.currency})
                  </option>
                ))}
              </select>
              {(() => {
                const current = accounts.find((a) => a.id === accountId);
                if (current === undefined) return null;
                return (
                  <span className="text-sm text-ink-muted">
                    {current.ledger_account_id
                      ? tr("bank.cashMatchedHerePostsAccount")
                      : tr("bank.cashMatchedHerePostsDefault")}{" "}
                    <Link
                      href={`/e/bank-accounts/${current.id}`}
                      className="text-brand-700 hover:underline"
                    >
                      {current.ledger_account_id
                        ? tr("common.change")
                        : tr("bank.giveItsOwnLedgerAccount")}
                    </Link>
                  </span>
                );
              })()}
            </div>

            <div className="rounded-xl border border-line bg-white p-5">
              <div className="text-sm font-semibold text-ink">{tr("bank.importStatement")}</div>
              <p className="mt-1 text-sm text-ink-muted">
                {tr("bank.exportStatementFromYourBank")}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <input
                  type="file"
                  onChange={(e) => pick(e.target.files?.[0])}
                  className="text-sm"
                />
                <select
                  className="rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={format}
                  onChange={(e) => setFormat(e.target.value as BankStatementFormat)}
                >
                  {BANK_STATEMENT_FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {BANK_FORMAT_LABEL[f]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy || file === null}
                  onClick={() => run(true)}
                  className="rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-ink disabled:opacity-50"
                >
                  {tr("common.preview")}
                </button>
                <button
                  type="button"
                  disabled={busy || preview === null}
                  onClick={() => run(false)}
                  className="rounded-lg bg-brand px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                >
                  {trn("bank.import", {
                    v0:
                      previewLines.length > 0
                        ? tr("bank.nLines", { count: previewLines.length })
                        : "",
                  })}
                </button>
              </div>
              {preview !== null && (
                <div className="mt-3 text-sm">
                  <div className="text-ink-muted">
                    {trn("bank.lineSRead", {
                      length: previewLines.length,
                      v0:
                        preview.skippedNotBooked > 0
                          ? tr("bank.notYetBookedLeftOut", {
                              v0: preview.skippedNotBooked.toString(),
                            })
                          : "",
                      v1:
                        preview.duplicatesInFile > 0
                          ? tr("bank.repeatedFile", { v0: preview.duplicatesInFile.toString() })
                          : "",
                    })}
                  </div>
                  <table className="mt-2 w-full text-sm">
                    <tbody>
                      {previewLines.slice(0, 10).map((l, i) => (
                        <tr key={i} className="border-t border-line">
                          <td className="py-1 pe-3">{l.bookingDate}</td>
                          <td className="py-1 pe-3 text-end font-mono">{l.amount}</td>
                          <td className="py-1">{l.description ?? ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {previewLines.length > 10 && (
                    <div className="mt-1 text-xs text-ink-faint">
                      {trn("bank.more", { v0: previewLines.length - 10 })}
                    </div>
                  )}
                </div>
              )}
              {result !== null && (
                <div className="mt-3 text-sm text-emerald-700">
                  {trn("bank.importedNewLineSWere", {
                    v0: result.imported ?? 0,
                    v1: result.alreadyImported ?? 0,
                    v2: (result.refused?.length ?? 0) > 0 && (
                      <span className="text-red-600">
                        {trn("bank.refused", {
                          length: result.refused?.length,
                          error: result.refused?.[0]?.error,
                        })}
                      </span>
                    ),
                  })}
                  {result.statements !== undefined && result.statements.stated > 0 && (
                    <span>
                      {tr("bank.statementsRecorded", {
                        recorded: result.statements.recorded,
                        already: result.statements.alreadyRecorded,
                      })}
                    </span>
                  )}
                  {result.statements !== undefined && result.statements.notAddingUp.length > 0 && (
                    <span className="text-amber-700">
                      {tr("bank.statementsNotAddingUp", {
                        v0: result.statements.notAddingUp.join(", "),
                      })}
                    </span>
                  )}
                </div>
              )}
            </div>

            {accountId !== "" && (
              <BankLedgerReconciliation bankAccountId={accountId} refreshKey={ledgerRefresh} />
            )}

            <div className="rounded-xl border border-line bg-white p-5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="me-auto text-sm font-semibold text-ink">
                  {trn("bank.lines", {
                    v0:
                      totals !== null
                        ? tr("bank.matched2", {
                            v0: totals.matched.toString(),
                            v1: totals.lines.toString(),
                            v2:
                              totals.partial > 0
                                ? tr("bank.part", { v0: totals.partial.toString() })
                                : "",
                          })
                        : "",
                  })}
                </div>
                {(["unmatched", "matched", "all"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setStatus(s)}
                    className={`rounded-lg px-3 py-1.5 text-sm ${status === s ? "bg-brand-50 font-semibold text-brand-700" : "text-ink-muted hover:bg-surface-soft"}`}
                  >
                    {s === "unmatched"
                      ? tr("bank.match")
                      : s === "matched"
                        ? tr("bank.matched")
                        : tr("common.all")}
                  </button>
                ))}
              </div>
              {lines !== null && lines.length === 0 && (
                <div className="mt-4 text-center text-sm text-ink-muted">
                  {status === "unmatched" ? tr("bank.everyLineMatched") : tr("bank.noLines")}
                </div>
              )}
              {lines !== null && lines.length > 0 && (
                <table className="mt-3 w-full text-sm">
                  <thead>
                    <tr className="text-start text-xs text-ink-faint">
                      <th className="pb-1 pe-3 font-medium">{tr("bank.booked")}</th>
                      <th className="pb-1 pe-3 text-end font-medium">{tr("bank.amount2")}</th>
                      <th className="pb-1 pe-3 font-medium">{tr("bank.description")}</th>
                      <th className="pb-1 font-medium">{tr("bank.payment")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((l) => (
                      <LineRow key={l.id} line={l} onMatched={load} />
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}
        {error !== null && <div className="text-sm text-red-600">{error}</div>}
      </div>
    </div>
  );
}
