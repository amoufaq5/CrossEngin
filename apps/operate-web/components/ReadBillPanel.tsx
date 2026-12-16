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
      setError(refusal ?? "Choose a PNG, JPEG or PDF.");
      return;
    }
    setBusy(true);
    try {
      const dataBase64 = base64OfBytes(new Uint8Array(await file.arrayBuffer()));
      const extraction = await readBillDocument({ mediaType: file.type, dataBase64 });
      setResult(extraction);
      onProposal(billPrefill(extraction));
    } catch (e) {
      setError(`Could not read the document: ${requestFailureSentence(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const disagreements = result === null ? [] : checkSentences(result.checks);
  return (
    <div className="mb-5 rounded-xl border border-line bg-white p-5">
      <h3 className="mb-1 text-sm font-semibold text-ink">Read a bill</h3>
      <p className="mb-3 text-xs text-ink-muted">
        Upload a supplier bill or receipt. The AI reads it into the form below; check every field and submit
        it yourself. Nothing is created until you do.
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
      {busy && <p className="mt-3 text-sm text-ink-muted">Reading…</p>}
      {error && <p className="mt-3 text-sm text-brand-600">{error}</p>}
      {result !== null && (
        <div className="mt-4 space-y-2 text-sm">
          <p className="text-ink">{vendorSentence(result.vendor)}</p>
          {result.documentReference !== null && (
            <p className="text-ink-muted">Supplier&apos;s document number: {result.documentReference}</p>
          )}
          {disagreements.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-800">
              <p className="font-semibold">The document&apos;s figures disagree — check them before submitting:</p>
              <ul className="list-disc pl-5">
                {disagreements.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </div>
          )}
          {result.issues.length > 0 && (
            <p className="text-amber-800">
              Not filled, because the value read is not one the field holds:{" "}
              {result.issues.map((i) => `${i.field}${i.line !== undefined ? ` (line ${String(i.line + 1)})` : ""} “${i.read}”`).join(", ")}
            </p>
          )}
          {result.withheld.length > 0 && (
            <p className="text-ink-muted">
              Not filled, because you may not set them: {[...new Set(result.withheld.map((w) => `${w.entity}.${w.field}`))].join(", ")}
            </p>
          )}
          {result.bill.stillRequired.length > 0 && (
            <p className="text-ink-muted">Still to fill in: {result.bill.stillRequired.join(", ")}</p>
          )}
          {result.lines !== null && result.lines.length > 0 && lineSlug !== undefined && (
            <div>
              <p className="font-medium text-ink">Lines read ({result.lines.length.toString()}) — add each once the bill exists:</p>
              <ul className="list-disc pl-5">
                {result.lines.map((line, i) => (
                  <li key={`line-${i.toString()}`}>
                    <a className="text-brand-700 underline" href={lineCreateHref(lineSlug, line)}>
                      {line.fields["description"] ?? `Line ${String(i + 1)}`}
                    </a>{" "}
                    {line.fields["amount"] !== undefined && <span className="text-ink-muted">{line.fields["amount"]}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.linesWithheld !== null && <p className="text-ink-muted">{result.linesWithheld}</p>}
          <p className="text-xs text-ink-faint">Read by {result.provider}.</p>
        </div>
      )}
    </div>
  );
}
