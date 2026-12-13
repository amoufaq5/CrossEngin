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
  listBankLines,
  matchCandidates,
  matchLine,
  type BankAccount,
  type BankLine,
  type BankStatementFormat,
  type ImportResult,
  type MatchCandidate,
  type PreviewLine,
} from "@/lib/bank-statements";
import { explainRefusal } from "@/lib/refusal-explain";
import { classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

// Bank statements (ADR-0504): import a statement file into a bank account, see which lines a
// payment records, and record a line against the open invoice or bill that owes exactly its amount.
// Every call runs as you on the server, so the grants, checks and audit rows are yours.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function LineRow({ line, onMatched }: { line: BankLine; onMatched: () => void }) {
  const [candidates, setCandidates] = useState<readonly MatchCandidate[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const inbound = !line.amount.startsWith("-");

  const find = () => {
    setBusy(true);
    setError(null);
    matchCandidates(line.id)
      .then(setCandidates)
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };
  const match = (c: MatchCandidate) => {
    setBusy(true);
    setError(null);
    matchLine(line.id, c)
      .then((r) => {
        if (r.stoppedAt !== undefined) {
          setNote(
            `Payment created, but the ${r.stoppedAt} step was refused (${r.refusal?.detail ?? r.refusal?.code ?? "refused"}); finish it from the payment.`,
          );
        }
        onMatched();
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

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
        <td className="whitespace-nowrap py-2">
          {line.matchedPayment !== null ? (
            <Link
              href={`/e/payments/${line.matchedPayment.id}`}
              className="text-sm text-brand-700 hover:underline"
            >
              {line.matchedPayment.paymentNumber ?? "Payment"} ({line.matchedPayment.state ?? "?"})
            </Link>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={find}
              className="rounded-lg border border-line px-3 py-1 text-sm text-ink disabled:opacity-50"
            >
              Find match
            </button>
          )}
        </td>
      </tr>
      {(candidates !== null || error !== null || note !== null) && (
        <tr>
          <td colSpan={4} className="pb-3">
            {candidates !== null && candidates.length === 0 && (
              <div className="text-sm text-ink-muted">
                No open {inbound ? "invoice" : "bill"} owes exactly {line.amount.replace("-", "")}{" "}
                {line.currency}. Record a part payment by hand from the payment screen.
              </div>
            )}
            {candidates?.map((c) => (
              <div key={c.documentId} className="mt-1 flex items-center gap-3 text-sm">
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
                  className="ml-auto rounded-lg bg-brand px-3 py-1 text-sm font-medium text-white disabled:opacity-50"
                >
                  Record payment
                </button>
              </div>
            ))}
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
  const [totals, setTotals] = useState<{ lines: number; matched: number } | null>(null);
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
                    ? ` · ${totals.matched.toString()} of ${totals.lines.toString()} matched`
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
