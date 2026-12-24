"use client";

import Link from "next/link";
import { useState } from "react";

import { ReferencePicker } from "@/components/ReferencePicker";
import { RefusalNotice } from "@/components/RefusalNotice";
import {
  RECEIVED_EINVOICE_ACCEPT,
  checkLabel,
  checksToShow,
  documentTypeLabel,
  formatLabel,
  initialChoice,
  lineMatchSentence,
  outcomeLabel,
  readReceivedEinvoice,
  receivedFileRefusal,
  submitReceivedEinvoice,
  submittable,
  vendorSentence,
  type ReceivedProposal,
  type ReceivedSubmission,
} from "@/lib/received-einvoice";
import { slugForEntityName, type useSchema } from "@/lib/schema";
import { localizeDigits, tr, trn } from "@/lib/i18n";

/**
 * "Receive an e-invoice" (ADR-0577): upload a supplier's e-invoice file, see what it says and what was
 * checked, choose the vendor and each line's item and tax code, and record it as a draft bill. The
 * figures, dates and descriptions come from the document and cannot be changed here; the server reads
 * the file again when it is submitted and keeps the original beside the bill.
 */
export function ReceiveEinvoicePanel({
  schema,
  onRecorded,
}: {
  schema: ReturnType<typeof useSchema>["schema"];
  onRecorded: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [proposal, setProposal] = useState<ReceivedProposal | null>(null);
  const [choice, setChoice] = useState<ReceivedSubmission | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ readonly err: unknown; readonly operation: string } | null>(
    null,
  );
  const [message, setMessage] = useState<string | null>(null);
  const [recorded, setRecorded] = useState<string | null>(null);
  const billSlug = slugForEntityName(schema, "Bill");

  async function read(file: File) {
    setError(null);
    setMessage(null);
    setProposal(null);
    setChoice(null);
    setRecorded(null);
    const refusal = receivedFileRefusal(file);
    if (refusal !== null) {
      setMessage(refusal);
      return;
    }
    setBusy(true);
    try {
      const content = await file.text();
      const p = await readReceivedEinvoice(content);
      setText(content);
      setProposal(p);
      setChoice(initialChoice(p));
    } catch (e) {
      setError({ err: e, operation: "POST /v1/einvoicing/received/read" });
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (text === null || choice === null) return;
    setBusy(true);
    setError(null);
    try {
      const out = await submitReceivedEinvoice(text, choice);
      setRecorded(out.billId);
      setProposal(null);
      setChoice(null);
      onRecorded();
    } catch (e) {
      setError({ err: e, operation: "POST /v1/einvoicing/received/bills" });
    } finally {
      setBusy(false);
    }
  }

  const setLine = (i: number, patch: Partial<ReceivedSubmission["lines"][number]>) =>
    setChoice((c) =>
      c === null ? c : { ...c, lines: c.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) },
    );

  return (
    <div className="mb-5 rounded-xl border border-line bg-white p-5">
      <h3 className="mb-1 text-sm font-semibold text-ink">{tr("receivedEinvoice.title")}</h3>
      <p className="mb-3 text-xs text-ink-muted">{tr("receivedEinvoice.intro")}</p>
      <input
        type="file"
        accept={RECEIVED_EINVOICE_ACCEPT}
        disabled={busy}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file !== undefined) void read(file);
        }}
        className="text-sm"
      />
      {busy && <p className="mt-3 text-sm text-ink-muted">{tr("common.reading")}</p>}
      {message !== null && <p className="mt-3 text-sm text-brand-600">{message}</p>}
      {error !== null && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          <RefusalNotice error={error.err} operation={error.operation} />
        </div>
      )}
      {recorded !== null && (
        <p className="mt-3 text-sm text-ink">
          {tr("receivedEinvoice.recorded")}{" "}
          {billSlug !== undefined && (
            <Link
              className="text-brand-700 underline"
              href={`/e/${encodeURIComponent(billSlug)}/${encodeURIComponent(recorded)}`}
            >
              {tr("receivedEinvoice.openBill")}
            </Link>
          )}
        </p>
      )}
      {proposal !== null && choice !== null && (
        <div className="mt-4 space-y-3 text-sm">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-ink">
            <dt className="text-ink-muted">{tr("receivedEinvoice.format")}</dt>
            <dd>{formatLabel(proposal.document.format)}</dd>
            <dt className="text-ink-muted">{tr("receivedEinvoice.documentType")}</dt>
            <dd>{documentTypeLabel(proposal.document.documentType)}</dd>
            <dt className="text-ink-muted">{tr("receivedEinvoice.number")}</dt>
            <dd dir="auto">{proposal.document.number}</dd>
            <dt className="text-ink-muted">{tr("receivedEinvoice.supplier")}</dt>
            <dd dir="auto">
              {proposal.document.supplier.name ?? "—"} ·{" "}
              {localizeDigits(proposal.document.supplier.taxId ?? "—")}
            </dd>
            <dt className="text-ink-muted">{tr("receivedEinvoice.issueDate")}</dt>
            <dd>{localizeDigits(proposal.document.issueDate)}</dd>
            <dt className="text-ink-muted">{tr("receivedEinvoice.total")}</dt>
            <dd>
              {localizeDigits(proposal.document.totals.taxInclusive ?? "—")}{" "}
              {proposal.document.currency}
            </dd>
            {proposal.document.totals.withholding !== null &&
              proposal.document.totals.withholding !== "0" && (
                <>
                  <dt className="text-ink-muted">{tr("receivedEinvoice.withholding")}</dt>
                  <dd>{localizeDigits(proposal.document.totals.withholding)}</dd>
                </>
              )}
          </dl>

          <div>
            <p className="font-medium text-ink">{tr("receivedEinvoice.checks")}</p>
            <ul className="space-y-1">
              {checksToShow(proposal.checks).map((c) => (
                <li
                  key={c.check}
                  className={
                    c.outcome === "failed"
                      ? c.blocking
                        ? "text-red-700"
                        : "text-amber-800"
                      : "text-ink"
                  }
                >
                  <span className="font-medium">{checkLabel(c.check)}:</span>{" "}
                  {outcomeLabel(c.outcome)}
                  {c.detail !== null && (
                    <span className="block text-xs text-ink-muted" dir="ltr">
                      {c.detail}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>

          {proposal.adjusts.length > 0 && (
            <p className="text-ink-muted">
              {trn("receivedEinvoice.adjusts", {
                v0: proposal.adjusts.map((a) => a.reference).join(", "),
              })}
            </p>
          )}
          {proposal.finerThanCurrency.length > 0 && (
            <p className="text-amber-800">
              {trn("receivedEinvoice.finerThanCurrency", {
                v0: proposal.finerThanCurrency.join(", "),
              })}
            </p>
          )}

          <div className="space-y-1">
            <p className="text-ink">{vendorSentence(proposal.vendor)}</p>
            <ReferencePicker
              target="Vendor"
              value={choice.vendorId}
              onChange={(v) => setChoice({ ...choice, vendorId: v })}
              schema={schema}
              required
            />
          </div>

          {proposal.document.dueDate === null && (
            <label className="block">
              <span className="text-ink-muted">{tr("receivedEinvoice.dueDate")}</span>
              <input
                type="date"
                required
                value={choice.dueDate ?? ""}
                onChange={(e) =>
                  setChoice({ ...choice, dueDate: e.target.value === "" ? null : e.target.value })
                }
                className="mt-1 block rounded-lg border border-line px-3 py-2 text-sm"
              />
            </label>
          )}

          {proposal.lines !== null && (
            <div className="space-y-2">
              <p className="font-medium text-ink">
                {trn("receivedEinvoice.lines", {
                  v0: localizeDigits(proposal.lines.length.toString()),
                })}
              </p>
              {proposal.lines.map((line, i) => (
                <div key={`line-${i.toString()}`} className="rounded-lg border border-line p-3">
                  <p className="text-ink" dir="auto">
                    {line.fields["description"] ??
                      tr("receivedEinvoice.line", { v0: localizeDigits(String(i + 1)) })}
                    <span className="ms-2 text-ink-muted">
                      {localizeDigits(line.fields["quantity"] ?? "—")} ×{" "}
                      {localizeDigits(line.fields["unit_price"] ?? "—")} ={" "}
                      {localizeDigits(line.fields["amount"] ?? "—")}
                    </span>
                  </p>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <div>
                      <p className="text-xs text-ink-muted">
                        {tr("receivedEinvoice.item")}: {lineMatchSentence(line.item)}
                      </p>
                      <ReferencePicker
                        target="Item"
                        value={choice.lines[i]?.itemId ?? ""}
                        onChange={(v) => setLine(i, { itemId: v === "" ? null : v })}
                        schema={schema}
                      />
                    </div>
                    <div>
                      <p className="text-xs text-ink-muted">
                        {tr("receivedEinvoice.taxCode")}: {lineMatchSentence(line.taxCode)}
                      </p>
                      <ReferencePicker
                        target="TaxCode"
                        value={choice.lines[i]?.taxCodeId ?? ""}
                        onChange={(v) => setLine(i, { taxCodeId: v === "" ? null : v })}
                        schema={schema}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {proposal.linesWithheld !== null && (
            <p className="text-ink-muted">{proposal.linesWithheld}</p>
          )}
          {proposal.withheld.length > 0 && (
            <p className="text-ink-muted">
              {trn("receivedEinvoice.withheld", {
                v0: [...new Set(proposal.withheld.map((w) => `${w.entity}.${w.field}`))].join(", "),
              })}
            </p>
          )}

          <p className="text-xs text-ink-faint">{tr("receivedEinvoice.fixedNote")}</p>
          <button
            type="button"
            disabled={busy || !submittable(proposal, choice)}
            onClick={() => void submit()}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
          >
            {tr("receivedEinvoice.submit")}
          </button>
        </div>
      )}
    </div>
  );
}
