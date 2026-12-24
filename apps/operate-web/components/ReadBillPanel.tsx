"use client";

import { useState } from "react";

import {
  DOCUMENT_MEDIA_TYPES,
  base64OfBytes,
  billPrefill,
  checkSentences,
  documentFileRefusal,
  isDocumentMediaType,
  lineCreateHref,
  readBillDocument,
  vendorSentence,
  type BillExtraction,
} from "@/lib/bill-extraction";
import { requestFailureSentence } from "@/lib/request-failure";
import { slugForEntityName, type useSchema } from "@/lib/schema";
import { tr, trn } from "@/lib/i18n";

/**
 * "Read a bill": upload a supplier bill or receipt, see what was read, and get the create form
 * prefilled with it. Nothing is created here — the person submits the form themselves.
 */
export function ReadBillPanel({
  schema,
  onProposal,
}: {
  schema: ReturnType<typeof useSchema>["schema"];
  onProposal: (prefill: Record<string, string>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BillExtraction | null>(null);
  const lineSlug = slugForEntityName(schema, "BillLine");

  async function read(file: File) {
    setError(null);
    setResult(null);
    const refusal = documentFileRefusal(file);
    if (refusal !== null || !isDocumentMediaType(file.type)) {
      setError(refusal ?? tr("readBillPanel.choosePngJpegPdf"));
      return;
    }
    setBusy(true);
    try {
      const dataBase64 = base64OfBytes(new Uint8Array(await file.arrayBuffer()));
      const extraction = await readBillDocument({ mediaType: file.type, dataBase64 });
      setResult(extraction);
      onProposal(billPrefill(extraction));
    } catch (e) {
      setError(tr("readBillPanel.couldNotReadDocument", { v0: requestFailureSentence(e) }));
    } finally {
      setBusy(false);
    }
  }

  const disagreements = result === null ? [] : checkSentences(result.checks);
  return (
    <div className="mb-5 rounded-xl border border-line bg-white p-5">
      <h3 className="mb-1 text-sm font-semibold text-ink">{tr("common.readBill")}</h3>
      <p className="mb-3 text-xs text-ink-muted">
        {tr("readBillPanel.uploadSupplierBillReceiptAi")}
      </p>
      <input
        type="file"
        accept={DOCUMENT_MEDIA_TYPES.join(",")}
        disabled={busy}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file !== undefined) void read(file);
        }}
        className="text-sm"
      />
      {busy && <p className="mt-3 text-sm text-ink-muted">{tr("common.reading")}</p>}
      {error && <p className="mt-3 text-sm text-brand-600">{error}</p>}
      {result !== null && (
        <div className="mt-4 space-y-2 text-sm">
          <p className="text-ink">{vendorSentence(result.vendor)}</p>
          {result.documentReference !== null && (
            <p className="text-ink-muted">
              {trn("readBillPanel.supplierSDocumentNumber", {
                documentReference: result.documentReference,
              })}
            </p>
          )}
          {disagreements.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-800">
              <p className="font-semibold">{tr("readBillPanel.documentSFiguresDisagreeCheck")}</p>
              <ul className="list-disc ps-5">
                {disagreements.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </div>
          )}
          {result.issues.length > 0 && (
            <p className="text-amber-800">
              {trn("readBillPanel.notFilledBecauseValueRead", {
                v0: result.issues
                  .map(
                    (i) =>
                      `${i.field}${i.line !== undefined ? tr("readBillPanel.line2", { v0: String(i.line + 1) }) : ""} “${i.read}”`,
                  )
                  .join(", "),
              })}
            </p>
          )}
          {result.withheld.length > 0 && (
            <p className="text-ink-muted">
              {trn("readBillPanel.notFilledBecauseYouMay", {
                v0: [...new Set(result.withheld.map((w) => `${w.entity}.${w.field}`))].join(", "),
              })}
            </p>
          )}
          {result.bill.stillRequired.length > 0 && (
            <p className="text-ink-muted">
              {trn("readBillPanel.stillFill", { v0: result.bill.stillRequired.join(", ") })}
            </p>
          )}
          {result.lines !== null && result.lines.length > 0 && lineSlug !== undefined && (
            <div>
              <p className="font-medium text-ink">
                {trn("readBillPanel.linesReadAddEachOnce", { v0: result.lines.length.toString() })}
              </p>
              <ul className="list-disc ps-5">
                {result.lines.map((line, i) => (
                  <li key={`line-${i.toString()}`}>
                    <a className="text-brand-700 underline" href={lineCreateHref(lineSlug, line)}>
                      {line.fields["description"] ??
                        tr("readBillPanel.line", { v0: String(i + 1) })}
                    </a>{" "}
                    {line.fields["amount"] !== undefined && (
                      <span className="text-ink-muted">{line.fields["amount"]}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.linesWithheld !== null && (
            <p className="text-ink-muted">{result.linesWithheld}</p>
          )}
          <p className="text-xs text-ink-faint">
            {trn("readBillPanel.read", { provider: result.provider })}
          </p>
        </div>
      )}
    </div>
  );
}
