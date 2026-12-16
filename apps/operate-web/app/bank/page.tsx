"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  BANK_FORMAT_LABEL,
  BANK_STATEMENT_FORMATS,
  guessFormat,
  importStatement,
  listBankAccounts,
  fromCents,
  linkPayment,
  spreadPayment,
  combinePayments,
  listBankLines,
  matchLine,
  matchOptions,
  widerSearchCouldHelp,
  recordSplit,
  splitArithmetic,
  toCents,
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
    const detail = err.detail !== "" ? err.detail : (explained?.what ?? "a payment was refused");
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
      <div className="text-sm font-medium text-ink">Split by hand</div>
      {docs.length === 0 ? (
        <div className="mt-1 text-sm text-ink-muted">
          No open {inbound ? "invoice" : "bill"} in {line.currency} has anything left to pay.
        </div>
      ) : (
        <>
          {rows.map((r, i) => (
            <div key={i} className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <select
                aria-label={`Document ${(i + 1).toString()}`}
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
                <option value="">Choose {inbound ? "an invoice" : "a bill"}…</option>
                {docs.map((d) => (
                  <option key={d.documentId} value={d.documentId}>
                    {d.number ?? d.documentId} · owes {d.outstanding}
                    {d.dueDate !== null ? ` · due ${d.dueDate}` : ""}
                    {d.referenceMatches ? " · named in the line" : ""}
                  </option>
                ))}
              </select>
              <input
                aria-label={`Amount ${(i + 1).toString()}`}
                inputMode="decimal"
                className="w-28 rounded-lg border border-line px-2 py-1 text-right font-mono"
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
                  Remove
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
              Add a document
            </button>
            <label className="ml-auto flex items-center gap-2 text-ink-muted">
              {inbound ? "Fee the bank kept" : "Fee the bank charged"}
              <input
                aria-label="Bank fee"
                inputMode="decimal"
                className="w-24 rounded-lg border border-line px-2 py-1 text-right font-mono"
                value={fee}
                placeholder="0.00"
                onChange={(e) => setFee(e.target.value)}
              />
            </label>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
            <span className={figures.left < 0 ? "text-red-600" : "text-ink-muted"}>
              Records {fromCents(figures.net)} of the {options.remaining} left on the line
              {figures.left === 0
                ? " — all of it."
                : figures.left > 0
                  ? `; ${fromCents(figures.left)} would still be left.`
                  : `, ${fromCents(-figures.left)} too much.`}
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
              className="ml-auto rounded-lg bg-brand px-3 py-1 font-medium text-white disabled:opacity-50"
            >
              Record split
            </button>
          </div>
          {options.openDocumentsTruncated === true && (
            <div className="mt-1 text-xs text-ink-faint">
              Only the 100 earliest-due documents are listed.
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
    const why = s.refusal?.detail ?? s.refusal?.code ?? "refused";
    return `A payment was created, but its ${s.stoppedAt ?? "next"} step was refused (${why}); finish it from the payment.`;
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
        <td className="whitespace-nowrap py-2 pr-3">{line.booking_date}</td>
        <td
          className={`whitespace-nowrap py-2 pr-3 text-right font-mono ${inbound ? "text-emerald-700" : "text-ink"}`}
        >
          {line.amount} {line.currency}
        </td>
        <td className="py-2 pr-3">
          <div>{line.description ?? "—"}</div>
          {line.reference && <div className="text-xs text-ink-faint">Ref {line.reference}</div>}
        </td>
        <td className="py-2">
          {line.matchedPayments.map((p) => (
            <div key={p.id}>
              <Link href={`/e/payments/${p.id}`} className="text-sm text-brand-700 hover:underline">
                {p.paymentNumber ?? "Payment"} ({p.state ?? "?"})
              </Link>
              <span className="ml-1 text-xs text-ink-faint">
                {p.amount}
                {p.fee !== null && p.fee !== "" && Number(p.fee) !== 0 ? `, fee ${p.fee}` : ""}
                {p.shareId !== undefined && p.shareId !== null && p.recorded !== undefined
                  ? ` · ${p.recorded} of it on this line`
                  : ""}
              </span>
            </div>
          ))}
          {line.matchStatus !== "matched" && (
            <div className="flex items-center gap-2">
              {line.matchStatus === "partial" && (
                <span className="text-xs text-amber-700">{line.remaining} left</span>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => find()}
                className="rounded-lg border border-line px-3 py-1 text-sm text-ink disabled:opacity-50"
              >
                {line.matchStatus === "partial" ? "Match the rest" : "Find match"}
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
                        One payment over several lines
                        {options.spreadWindowDays !== undefined && (
                          <span className="normal-case tracking-normal">
                            {" "}
                            (lines within {options.spreadWindowDays}{" "}
                            {options.spreadWindowDays === 1 ? "day" : "days"} of this one)
                          </span>
                        )}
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
                              {s.paymentNumber ?? "Payment"}
                            </Link>
                            <span className="ml-2 text-ink-muted">
                              {s.unrecorded} {line.currency} not yet on a line
                            </span>
                            {s.namedByLine && (
                              <span className="ml-2 rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                                named in a bank line
                              </span>
                            )}
                            <ul className="mt-0.5 text-xs text-ink-muted">
                              {s.lines.map((l) => (
                                <li key={l.lineId}>
                                  {l.thisLine ? "this line" : `line of ${l.bookingDate ?? "?"}`}
                                  {l.reference !== null && !l.thisLine
                                    ? ` (ref ${l.reference})`
                                    : ""}
                                  : {l.amount}
                                  {!s.sameBankAccount &&
                                  l.bankAccountId !==
                                    (s.lines.find((x) => x.thisLine)?.bankAccountId ?? null)
                                    ? " · another bank account"
                                    : ""}
                                </li>
                              ))}
                            </ul>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => spread(s)}
                            className="ml-auto rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                          >
                            Spread over {s.lines.length} lines
                          </button>
                        </div>
                      ))}
                      {options.spreadSearchExhausted === true && (
                        <div className="mt-1 text-xs text-ink-faint">
                          Not every combination of lines was searched; a spread not shown can be
                          recorded by linking the payment to each line in turn.
                        </div>
                      )}
                    </div>
                  )}
                  {(options.spreadPoolCuts ?? []).length > 0 && (
                    <div className="mb-2 text-xs text-ink-faint">
                      {(options.spreadPoolCuts ?? []).map((cut) => (
                        <div key={cut.paymentId}>
                          For {cut.paymentNumber ?? "a payment"}, only the {cut.linesSearched}{" "}
                          nearest lines (this account&apos;s first) were searched for a spread;{" "}
                          {cut.linesLeftOut} other {cut.linesLeftOut === 1 ? "line was" : "lines were"}{" "}
                          not looked at. A spread using one of them can be recorded by linking the
                          payment to each line in turn.
                        </div>
                      ))}
                    </div>
                  )}
                  {options.spreadLinesTruncated === true && (
                    <div className="mb-2 text-xs text-ink-faint">
                      There are more open lines{" "}
                      {options.spreadWindowDays !== undefined
                        ? `within ${String(options.spreadWindowDays)} days of this date`
                        : "around this date"}{" "}
                      than are read for spreads, so some
                      were not considered; a spread not shown can be recorded by linking the payment
                      to each line in turn.
                    </div>
                  )}
                  {(options.combineSuggestions ?? []).length > 0 && (
                    <div className={combineFirst ? "order-first mb-2" : "mb-2"}>
                      <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                        Several payments making up this line
                      </div>
                      {(options.combineSuggestions ?? []).map((s) => (
                        <div
                          key={s.payments.map((p) => p.paymentId).join(",")}
                          className="mt-1 flex items-start gap-3"
                        >
                          <div>
                            <span className="text-ink-muted">
                              {s.payments.length} payments, {s.total} {line.currency} together
                            </span>
                            {!s.sameParty && (
                              <span className="ml-2 text-xs text-amber-700">
                                more than one customer or supplier
                              </span>
                            )}
                            <ul className="mt-0.5 text-xs text-ink-muted">
                              {s.payments.map((p) => (
                                <li key={p.paymentId}>
                                  <Link
                                    href={`/e/payments/${p.paymentId}`}
                                    className="text-brand-700 hover:underline"
                                  >
                                    {p.paymentNumber ?? "Payment"}
                                  </Link>
                                  : {p.unrecorded}
                                  {p.paidAt !== null ? ` · paid ${p.paidAt.slice(0, 10)}` : ""}
                                  {p.namedByLine ? " · named in the bank line" : ""}
                                </li>
                              ))}
                            </ul>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => combine(s)}
                            className="ml-auto rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                          >
                            Record all {s.payments.length}
                          </button>
                        </div>
                      ))}
                      {options.combineSearchExhausted === true && (
                        <div className="mt-1 text-xs text-ink-faint">
                          Not every combination of payments was searched; a set not shown can be
                          recorded by linking each payment in turn.
                        </div>
                      )}
                    </div>
                  )}
                  {widerSearchCouldHelp(options) && (
                    <div className="mb-2 flex items-center gap-3 text-xs text-ink-faint">
                      <span>A wider search looks at more lines and payments, and reads more recent payments.</span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => find("wide")}
                        className="rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                      >
                        Search wider
                      </button>
                    </div>
                  )}
                  {options.searchDepth === "wide" && (
                    <div className="mb-2 text-xs text-ink-faint">Searched wider for this line.</div>
                  )}
                  {options.combinePoolCut != null && (
                    <div className="mb-2 text-xs text-ink-faint">
                      Only the {options.combinePoolCut.paymentsSearched} payments dated nearest this
                      line were searched for a set making it up;{" "}
                      {options.combinePoolCut.paymentsLeftOut} other{" "}
                      {options.combinePoolCut.paymentsLeftOut === 1 ? "payment was" : "payments were"}{" "}
                      not looked at. A set using one of them can be recorded by linking each payment
                      in turn.
                    </div>
                  )}
                </div>
                {(options.existingPayments ?? []).length > 0 && (
                  <div className="mb-2">
                    <div className="text-xs font-medium uppercase tracking-wide text-ink-faint">
                      Already recorded by hand
                    </div>
                    {(options.existingPayments ?? []).map((p) => (
                      <div key={p.id} className="mt-1 flex items-center gap-3">
                        <Link
                          href={`/e/payments/${p.id}`}
                          className="font-medium text-brand-700 hover:underline"
                        >
                          {p.paymentNumber ?? "Payment"}
                        </Link>
                        <span className="text-ink-muted">
                          {p.net} {line.currency} · {p.state}
                          {p.paidAt !== null ? ` · paid ${p.paidAt.slice(0, 10)}` : ""}
                          {p.unrecorded !== undefined && p.unrecorded !== p.net
                            ? ` · ${p.unrecorded} not yet on a line`
                            : ""}
                          {p.wouldRecord !== undefined ? ` · links ${p.wouldRecord} here` : ""}
                          {p.fillsLine
                            ? ""
                            : ` · leaves ${fromCents((toCents(options.remaining) ?? 0) - (toCents(p.wouldRecord ?? p.net) ?? 0))} of the line`}
                          {p.spreads === true &&
                          p.unrecorded !== undefined &&
                          p.wouldRecord !== undefined &&
                          p.unrecorded !== p.wouldRecord
                            ? ` · ${fromCents((toCents(p.unrecorded) ?? 0) - (toCents(p.wouldRecord) ?? 0))} of the payment left for another line`
                            : ""}
                        </span>
                        {p.referenceMatches && (
                          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                            named in the bank line
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => link(p.id)}
                          className="ml-auto rounded-lg border border-line px-3 py-1 text-ink disabled:opacity-50"
                        >
                          Link
                        </button>
                      </div>
                    ))}
                    {options.existingPaymentsTruncated === true && (
                      <div className="mt-1 text-xs text-ink-faint">
                        Only the most recent payments were searched; an older one can be linked by
                        setting its bank statement line on the payment.
                      </div>
                    )}
                    <div className="mt-1 text-xs text-ink-faint">
                      A payment the bank booked as several lines is linked to each in turn. Linking
                      a completed payment moves its cash to this bank account&apos;s ledger account
                      when it has one, and its lines cannot be changed after.
                    </div>
                  </div>
                )}
                {options.candidates.length === 0 &&
                  options.suggestions.length === 0 &&
                  (options.existingPayments ?? []).length === 0 &&
                  (options.spreadSuggestions ?? []).length === 0 &&
                  (options.combineSuggestions ?? []).length === 0 && (
                    <div className="text-ink-muted">
                      No open {inbound ? "invoice" : "bill"} owes exactly the {options.remaining}{" "}
                      {line.currency} left on this line, and no split or fee explains it. Split it
                      by hand below.
                    </div>
                  )}
                {options.candidates.map((c) => (
                  <div key={c.documentId} className="mt-1 flex items-center gap-3">
                    <span className="font-medium">{c.number ?? c.documentId}</span>
                    <span className="text-ink-muted">
                      owes {c.outstanding} · {c.state}
                      {c.dueDate !== null ? ` · due ${c.dueDate}` : ""}
                    </span>
                    {c.referenceMatches && (
                      <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                        named in the bank line
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => match(c)}
                      className="ml-auto rounded-lg bg-brand px-3 py-1 font-medium text-white disabled:opacity-50"
                    >
                      Record payment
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
                          named in the bank line
                        </span>
                      )}
                      <span className="text-ink-muted">{sg.reason}</span>
                      <span className="ml-auto flex gap-2">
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
                          Edit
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
                          Record
                        </button>
                      </span>
                    </div>
                    <ul className="mt-1 text-ink-muted">
                      {sg.allocations.map((a) => (
                        <li key={a.documentId}>
                          {a.number ?? a.documentId}: {a.amount}
                          {a.amount !== a.outstanding ? ` of ${a.outstanding} owed` : ""}
                        </li>
                      ))}
                      {sg.fee !== "0.00" && <li>Bank fee {sg.fee}, posted to bank charges</li>}
                      {sg.leftOver !== "0.00" && <li>{sg.leftOver} of the line left for later</li>}
                    </ul>
                  </div>
                ))}
                {options.searchExhausted && (
                  <div className="mt-1 text-xs text-ink-faint">
                    The search for splits stopped at its limit; a split it did not reach can still
                    be recorded by hand.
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
        title="Bank statements"
        subtitle="Import statements and match them to invoices and bills"
      />
      <div className="space-y-5 p-6">
        {accounts !== null && accounts.length === 0 && (
          <div className="rounded-xl border border-line bg-white p-5 text-sm text-ink-muted">
            There is no bank account yet.{" "}
            <Link href="/e/bank-accounts?new=1" className="text-brand-700 hover:underline">
              Add one
            </Link>{" "}
            with the currency it is held in, then import its statements here.
          </div>
        )}
        {accounts !== null && accounts.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-sm text-ink-muted" htmlFor="account">
                Account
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
                      ? "Cash matched here posts to this account's own ledger account."
                      : "Cash matched here posts to the default cash account."}{" "}
                    <Link
                      href={`/e/bank-accounts/${current.id}`}
                      className="text-brand-700 hover:underline"
                    >
                      {current.ledger_account_id ? "Change" : "Give it its own ledger account"}
                    </Link>
                  </span>
                );
              })()}
            </div>

            <div className="rounded-xl border border-line bg-white p-5">
              <div className="text-sm font-semibold text-ink">Import a statement</div>
              <p className="mt-1 text-sm text-ink-muted">
                Export a statement from your bank as CAMT.053, MT940 or CSV. A CSV needs a header
                row with a date column (YYYY-MM-DD) and an amount (money out negative), or credit
                and debit columns. Importing the same statement again adds nothing.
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
                  Preview
                </button>
                <button
                  type="button"
                  disabled={busy || preview === null}
                  onClick={() => run(false)}
                  className="rounded-lg bg-brand px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                >
                  Import {previewLines.length > 0 ? `${previewLines.length.toString()} lines` : ""}
                </button>
              </div>
              {preview !== null && (
                <div className="mt-3 text-sm">
                  <div className="text-ink-muted">
                    {previewLines.length} line(s) read
                    {preview.skippedNotBooked > 0
                      ? `, ${preview.skippedNotBooked.toString()} not yet booked and left out`
                      : ""}
                    {preview.duplicatesInFile > 0
                      ? `, ${preview.duplicatesInFile.toString()} repeated in the file`
                      : ""}
                    .
                  </div>
                  <table className="mt-2 w-full text-sm">
                    <tbody>
                      {previewLines.slice(0, 10).map((l, i) => (
                        <tr key={i} className="border-t border-line">
                          <td className="py-1 pr-3">{l.bookingDate}</td>
                          <td className="py-1 pr-3 text-right font-mono">{l.amount}</td>
                          <td className="py-1">{l.description ?? ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {previewLines.length > 10 && (
                    <div className="mt-1 text-xs text-ink-faint">
                      …and {previewLines.length - 10} more
                    </div>
                  )}
                </div>
              )}
              {result !== null && (
                <div className="mt-3 text-sm text-emerald-700">
                  Imported {result.imported ?? 0} new line(s); {result.alreadyImported ?? 0} were
                  already here.
                  {(result.refused?.length ?? 0) > 0 && (
                    <span className="text-red-600">
                      {" "}
                      {result.refused?.length} refused ({result.refused?.[0]?.error}).
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-line bg-white p-5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="mr-auto text-sm font-semibold text-ink">
                  Lines
                  {totals !== null
                    ? ` · ${totals.matched.toString()} of ${totals.lines.toString()} matched` +
                      (totals.partial > 0 ? `, ${totals.partial.toString()} in part` : "")
                    : ""}
                </div>
                {(["unmatched", "matched", "all"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setStatus(s)}
                    className={`rounded-lg px-3 py-1.5 text-sm ${status === s ? "bg-brand-50 font-semibold text-brand-700" : "text-ink-muted hover:bg-surface-soft"}`}
                  >
                    {s === "unmatched" ? "To match" : s === "matched" ? "Matched" : "All"}
                  </button>
                ))}
              </div>
              {lines !== null && lines.length === 0 && (
                <div className="mt-4 text-center text-sm text-ink-muted">
                  {status === "unmatched" ? "Every line is matched." : "No lines."}
                </div>
              )}
              {lines !== null && lines.length > 0 && (
                <table className="mt-3 w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-ink-faint">
                      <th className="pb-1 pr-3 font-medium">Booked</th>
                      <th className="pb-1 pr-3 text-right font-medium">Amount</th>
                      <th className="pb-1 pr-3 font-medium">Description</th>
                      <th className="pb-1 font-medium">Payment</th>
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
