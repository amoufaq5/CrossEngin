"use client";

import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import {
  EINVOICE_KIND_LABEL,
  einvoiceForInvoice,
  einvoiceXmlHref,
  issueEinvoice,
  statusSentence,
  type EinvoiceDocumentSummary,
  type EinvoiceInvoiceView,
} from "@/lib/einvoicing";
import { ApiError } from "@/lib/request-failure";

/**
 * An invoice's e-invoice (ADR-0542, ADR-0543): where it stands with the tax authority, the authority's
 * messages, the QR code a Saudi invoice must print, and the one action — issue — which signs and
 * clears or reports the document and then sends the invoice. Shown only on a deployment serving
 * e-invoicing (the route answers 404 otherwise) and only once the workspace holds an active unit.
 */
export function EinvoicePanel({ invoiceId, invoiceState, onChanged }: { invoiceId: string; invoiceState: string; onChanged: () => void }) {
  const [view, setView] = useState<EinvoiceInvoiceView | null>(null);
  const [served, setServed] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setView(await einvoiceForInvoice(invoiceId));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && e.code === null) setServed(false);
      else setFailure(e);
    }
  }, [invoiceId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!served || view === null || view.unit === null) return null;
  const live = view.live;
  const rejected = view.documents.filter((d) => d.status === "rejected");
  const canIssue = live === null || (live.status === "pending" && live.kind === "zatca_standard") || (invoiceState === "draft" && live.sendable);

  async function issue() {
    setBusy(true);
    setFailure(null);
    try {
      await issueEinvoice(invoiceId);
      onChanged();
    } catch (e) {
      setFailure(e);
    } finally {
      setBusy(false);
      await load();
    }
  }

  return (
    <section className="mt-5 rounded-xl border border-line bg-white p-6">
      <div className="mb-3 flex items-center gap-3">
        <h2 className="text-sm font-semibold text-ink">E-invoice</h2>
        <span className="text-xs text-ink-muted">
          {view.unit.jurisdiction === "SA" ? "ZATCA (Saudi Arabia)" : "UAE (PINT AE)"} · unit {view.unit.unitId} · {view.unit.environment}
        </span>
        {canIssue && (
          <button
            onClick={() => void issue()}
            disabled={busy}
            className="ml-auto rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60"
          >
            {live === null ? (invoiceState === "draft" ? "Issue e-invoice and send" : "Issue e-invoice") : "Retry"}
          </button>
        )}
      </div>
      {failure !== null && failure instanceof ApiError && (
        <div className="mb-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice error={failure} operation={`POST /v1/einvoicing/invoices/${invoiceId}/issue`} />
        </div>
      )}
      {live === null ? (
        <p className="text-sm text-ink-muted">
          Not e-invoiced yet.{" "}
          {view.unit.jurisdiction === "SA"
            ? "A buyer with a VAT number gets a standard invoice, cleared by ZATCA before it is sent; one without gets a simplified invoice, reported within 24 hours."
            : "The invoice is sent to your accredited service provider for delivery over Peppol."}
        </p>
      ) : (
        <DocumentDetail doc={live} />
      )}
      {rejected.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-xs font-medium text-ink-muted">Earlier rejected issues ({rejected.length})</summary>
          {rejected.map((d) => (
            <div key={d.documentId} className="mt-3 border-t border-line pt-3">
              <DocumentDetail doc={d} />
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

function DocumentDetail({ doc }: { doc: EinvoiceDocumentSummary }) {
  const tone =
    doc.status === "rejected" ? "text-red-700" : doc.status === "pending" ? "text-amber-700" : "text-emerald-700";
  return (
    <div className="flex flex-col gap-4 md:flex-row">
      <div className="flex-1 text-sm">
        <p className={`font-medium ${tone}`}>
          {EINVOICE_KIND_LABEL[doc.kind]} — {doc.status}
        </p>
        <p className="mt-1 text-ink-muted">{statusSentence(doc)}</p>
        <dl className="mt-3 grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-ink-faint">UUID</dt>
          <dd className="font-mono">{doc.uuid}</dd>
          {doc.icv !== null && (
            <>
              <dt className="text-ink-faint">Counter (ICV)</dt>
              <dd className="font-mono">{doc.icv}</dd>
            </>
          )}
          {doc.invoiceHash !== null && (
            <>
              <dt className="text-ink-faint">Invoice hash</dt>
              <dd className="break-all font-mono">{doc.invoiceHash}</dd>
            </>
          )}
          {doc.reportDeadlineAt !== null && doc.status === "pending" && (
            <>
              <dt className="text-ink-faint">Report by</dt>
              <dd>{new Date(doc.reportDeadlineAt).toLocaleString()}</dd>
            </>
          )}
          <dt className="text-ink-faint">Attempts</dt>
          <dd>{doc.attempts}</dd>
        </dl>
        {doc.messages.length > 0 && (
          <ul className="mt-3 space-y-1 text-xs">
            {doc.messages.map((m, i) => (
              <li key={i} className={m.level === "error" ? "text-red-700" : m.level === "warning" ? "text-amber-700" : "text-ink-muted"}>
                <span className="font-mono">{m.code}</span> {m.message}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex gap-3 text-xs">
          <a className="text-brand-700 underline" href={einvoiceXmlHref(doc.documentId, "submitted")}>
            Download submitted XML
          </a>
          {doc.hasAuthorityXml && (
            <a className="text-brand-700 underline" href={einvoiceXmlHref(doc.documentId, "authority")}>
              Download cleared XML
            </a>
          )}
        </div>
      </div>
      {doc.qrModules !== null && <QrCode rows={doc.qrModules} />}
    </div>
  );
}

/** The ZATCA QR code, drawn from its modules as SVG rectangles (no image, no script). */
export function QrCode({ rows }: { rows: readonly string[] }) {
  const size = rows.length;
  const quiet = 4;
  const total = size + quiet * 2;
  return (
    <svg
      role="img"
      aria-label="ZATCA QR code"
      viewBox={`0 0 ${total} ${total}`}
      width={176}
      height={176}
      shapeRendering="crispEdges"
      className="shrink-0 rounded border border-line bg-white"
    >
      <rect width={total} height={total} fill="#fff" />
      {rows.flatMap((row, y) =>
        [...row].map((m, x) => (m === "1" ? <rect key={`${x.toString()}-${y.toString()}`} x={x + quiet} y={y + quiet} width={1} height={1} fill="#000" /> : null)),
      )}
    </svg>
  );
}
