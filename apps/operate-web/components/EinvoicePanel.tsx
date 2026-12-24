"use client";

import { useCallback, useEffect, useState } from "react";

import { RefusalNotice } from "@/components/RefusalNotice";
import {
  cancelEinvoice,
  einvoiceForInvoice,
  einvoiceKindLabel,
  einvoiceStatusLabel,
  einvoiceXmlHref,
  etaShareHref,
  issueEinvoice,
  statusSentence,
  type EinvoiceDocumentSummary,
  type EinvoiceInvoiceView,
} from "@/lib/einvoicing";
import { localizeDigits, tr } from "@/lib/i18n";
import { ApiError } from "@/lib/request-failure";

/**
 * An invoice's e-invoice (ADR-0530, ADR-0531, ADR-0545): where it stands with the tax authority, the
 * authority's messages, the QR code a Saudi invoice must print, and the one action — issue — which signs and
 * clears, reports or submits the document and then sends the invoice. An Egyptian document can also be
 * cancelled at ETA, which voids the invoice. Shown only on a deployment serving
 * e-invoicing (the route answers 404 otherwise) and only once the workspace holds an active unit.
 */
export function EinvoicePanel({
  invoiceId,
  invoiceState,
  onChanged,
}: {
  invoiceId: string;
  invoiceState: string;
  onChanged: () => void;
}) {
  const [view, setView] = useState<EinvoiceInvoiceView | null>(null);
  const [served, setServed] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [failedOperation, setFailedOperation] = useState<"issue" | "cancel">("issue");
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  const [voidRefusal, setVoidRefusal] = useState<string | null>(null);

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
  const canIssue =
    live === null ||
    (live.status === "pending" && live.kind === "zatca_standard") ||
    (live.kind === "eta" && (live.status === "pending" || live.status === "submitted")) ||
    (invoiceState === "draft" && live.sendable);
  const canCancel =
    live !== null &&
    live.kind === "eta" &&
    (live.status === "valid" || live.status === "submitted") &&
    live.authorityUuid != null;
  const authority =
    view.unit.jurisdiction === "SA"
      ? tr("einvoicePanel.authoritySa")
      : view.unit.jurisdiction === "EG"
        ? tr("einvoicePanel.authorityEg")
        : tr("einvoicePanel.authorityAe");
  const notYet =
    view.unit.jurisdiction === "SA"
      ? tr("einvoicePanel.notYetSa")
      : view.unit.jurisdiction === "EG"
        ? tr("einvoicePanel.notYetEg")
        : tr("einvoicePanel.notYetAe");
  const environment = view.unit.environment;

  async function issue() {
    setBusy(true);
    setFailure(null);
    setFailedOperation("issue");
    setVoidRefusal(null);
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

  async function cancel() {
    setBusy(true);
    setFailure(null);
    setFailedOperation("cancel");
    try {
      const out = await cancelEinvoice(invoiceId, reason.trim());
      setVoidRefusal(out.voided ? null : (out.voidRefusal ?? "void_refused"));
      setCancelling(false);
      setReason("");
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
        <h2 className="text-sm font-semibold text-ink">{tr("einvoicePanel.title")}</h2>
        <span className="text-xs text-ink-muted">
          {tr("einvoicePanel.unitLine", {
            authority,
            unit: view.unit.unitId,
            environment: view.unit.environment,
          })}
        </span>
        {canIssue && (
          <button
            onClick={() => void issue()}
            disabled={busy}
            className="ms-auto rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-60"
          >
            {live === null
              ? invoiceState === "draft"
                ? tr("einvoicePanel.issueAndSend")
                : tr("einvoicePanel.issue")
              : tr("einvoicePanel.retry")}
          </button>
        )}
        {canCancel && !cancelling && (
          <button
            onClick={() => setCancelling(true)}
            disabled={busy}
            className={`${canIssue ? "" : "ms-auto "}rounded-lg border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface-soft disabled:opacity-60`}
          >
            {tr("einvoicePanel.cancelAtEta")}
          </button>
        )}
      </div>
      {cancelling && (
        <div className="mb-3 flex flex-col gap-2 rounded-lg border border-line px-4 py-3 text-sm">
          <label className="text-xs font-medium text-ink-muted" htmlFor={`eta-cancel-${invoiceId}`}>
            {tr("einvoicePanel.cancelReason")}
          </label>
          <input
            id={`eta-cancel-${invoiceId}`}
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder={tr("einvoicePanel.cancelReasonPlaceholder")}
            className="rounded-lg border border-line px-3 py-1.5"
          />
          <div className="flex gap-2">
            <button
              onClick={() => void cancel()}
              disabled={busy || reason.trim().length === 0}
              className="rounded-lg bg-red-700 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-60"
            >
              {tr("einvoicePanel.cancelConfirm")}
            </button>
            <button
              onClick={() => setCancelling(false)}
              disabled={busy}
              className="rounded-lg border border-line px-3 py-1.5 text-sm"
            >
              {tr("einvoicePanel.cancelKeep")}
            </button>
          </div>
        </div>
      )}
      {voidRefusal !== null && (
        <p className="mb-3 text-sm text-amber-700">
          {tr("einvoicePanel.cancelledNotVoided", { refusal: voidRefusal })}
        </p>
      )}
      {failure !== null && failure instanceof ApiError && (
        <div className="mb-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
          <RefusalNotice
            error={failure}
            operation={`POST /v1/einvoicing/invoices/${invoiceId}/${failedOperation}`}
          />
        </div>
      )}
      {live === null ? (
        <p className="text-sm text-ink-muted">{notYet}</p>
      ) : (
        <DocumentDetail doc={live} environment={environment} />
      )}
      {rejected.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-xs font-medium text-ink-muted">
            {tr("einvoicePanel.earlierRejected", { count: rejected.length })}
          </summary>
          {rejected.map((d) => (
            <div key={d.documentId} className="mt-3 border-t border-line pt-3">
              <DocumentDetail doc={d} environment={environment} />
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

function DocumentDetail({
  doc,
  environment,
}: {
  doc: EinvoiceDocumentSummary;
  environment: string;
}) {
  const tone =
    doc.status === "rejected" || doc.status === "cancelled"
      ? "text-red-700"
      : doc.status === "pending" || doc.status === "submitted"
        ? "text-amber-700"
        : "text-emerald-700";
  const share = doc.kind === "eta" ? etaShareHref(doc, environment) : null;
  return (
    <div className="flex flex-col gap-4 md:flex-row">
      <div className="flex-1 text-sm">
        <p className={`font-medium ${tone}`}>
          {einvoiceKindLabel(doc.kind)} — {einvoiceStatusLabel(doc.status)}
        </p>
        <p className="mt-1 text-ink-muted">{statusSentence(doc)}</p>
        <dl className="mt-3 grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-ink-faint">{tr("einvoicePanel.uuid")}</dt>
          <dd className="font-mono">{doc.uuid}</dd>
          {doc.icv !== null && (
            <>
              <dt className="text-ink-faint">{tr("einvoicePanel.counter")}</dt>
              <dd className="font-mono">{doc.icv}</dd>
            </>
          )}
          {doc.invoiceHash !== null && (
            <>
              <dt className="text-ink-faint">{tr("einvoicePanel.invoiceHash")}</dt>
              <dd className="break-all font-mono">{doc.invoiceHash}</dd>
            </>
          )}
          {doc.reportDeadlineAt !== null && doc.status === "pending" && (
            <>
              <dt className="text-ink-faint">{tr("einvoicePanel.reportBy")}</dt>
              <dd>{localizeDigits(new Date(doc.reportDeadlineAt).toLocaleString())}</dd>
            </>
          )}
          {doc.authorityUuid != null && (
            <>
              <dt className="text-ink-faint">{tr("einvoicePanel.etaUuid")}</dt>
              <dd className="font-mono">{doc.authorityUuid}</dd>
            </>
          )}
          {doc.authorityLongId != null && (
            <>
              <dt className="text-ink-faint">{tr("einvoicePanel.etaLongId")}</dt>
              <dd className="break-all font-mono">{doc.authorityLongId}</dd>
            </>
          )}
          <dt className="text-ink-faint">{tr("einvoicePanel.attempts")}</dt>
          <dd>{localizeDigits(String(doc.attempts))}</dd>
        </dl>
        {doc.messages.length > 0 && (
          <ul className="mt-3 space-y-1 text-xs">
            {doc.messages.map((m, i) => (
              <li
                key={i}
                className={
                  m.level === "error"
                    ? "text-red-700"
                    : m.level === "warning"
                      ? "text-amber-700"
                      : "text-ink-muted"
                }
              >
                <span className="font-mono">{m.code}</span> {m.message}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex gap-3 text-xs">
          <a
            className="text-brand-700 underline"
            href={einvoiceXmlHref(doc.documentId, "submitted")}
          >
            {doc.kind === "eta"
              ? tr("einvoicePanel.downloadSubmittedJson")
              : tr("einvoicePanel.downloadSubmitted")}
          </a>
          {share !== null && doc.status === "valid" && (
            <a
              className="text-brand-700 underline"
              href={share}
              target="_blank"
              rel="noopener noreferrer"
            >
              {tr("einvoicePanel.openOnPortal")}
            </a>
          )}
          {doc.hasAuthorityXml && (
            <a
              className="text-brand-700 underline"
              href={einvoiceXmlHref(doc.documentId, "authority")}
            >
              {tr("einvoicePanel.downloadCleared")}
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
      aria-label={tr("einvoicePanel.qrLabel")}
      viewBox={`0 0 ${total} ${total}`}
      width={176}
      height={176}
      shapeRendering="crispEdges"
      className="shrink-0 rounded border border-line bg-white"
    >
      <rect width={total} height={total} fill="#fff" />
      {rows.flatMap((row, y) =>
        [...row].map((m, x) =>
          m === "1" ? (
            <rect
              key={`${x.toString()}-${y.toString()}`}
              x={x + quiet}
              y={y + quiet}
              width={1}
              height={1}
              fill="#000"
            />
          ) : null,
        ),
      )}
    </svg>
  );
}
