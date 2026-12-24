"use client";

import { useEffect, useState } from "react";

import {
  checkLabel,
  checksToShow,
  documentTypeLabel,
  formatLabel,
  outcomeLabel,
  receivedForBill,
  receivedOriginalHref,
  type ReceivedRecord,
} from "@/lib/received-einvoice";
import { localizeDigits, tr } from "@/lib/i18n";

/**
 * A bill recorded from a supplier's e-invoice (ADR-0577): which document it was, what was checked when
 * it was recorded, and the original to download. Shown only for such a bill; any other bill, or a
 * deployment not serving e-invoicing, shows nothing.
 */
export function ReceivedEinvoiceRecord({ billId }: { billId: string }) {
  const [record, setRecord] = useState<ReceivedRecord | null>(null);

  useEffect(() => {
    let live = true;
    receivedForBill(billId)
      .then((r) => {
        if (live) setRecord(r);
      })
      .catch(() => {
        // A refusal here (the bill cannot be read, the route is not served) leaves the panel hidden:
        // the bill page itself already says whatever there is to say about reading the bill.
        if (live) setRecord(null);
      });
    return () => {
      live = false;
    };
  }, [billId]);

  if (record === null) return null;
  return (
    <div className="mt-5 rounded-xl border border-line bg-white p-5 text-sm">
      <h3 className="mb-2 text-sm font-semibold text-ink">{tr("receivedEinvoice.recordTitle")}</h3>
      <p className="text-ink" dir="auto">
        {formatLabel(record.documentFormat)} · {documentTypeLabel(record.documentType)} ·{" "}
        {record.documentNumber} · {record.supplierName ?? "—"} (
        {localizeDigits(record.supplierTaxId)}) · {localizeDigits(record.issueDate)}
      </p>
      <ul className="mt-2 space-y-1">
        {checksToShow(record.checks).map((c) => (
          <li key={c.check} className="text-ink-muted">
            {checkLabel(c.check)}: {outcomeLabel(c.outcome)}
          </li>
        ))}
      </ul>
      <a
        className="mt-3 inline-block text-brand-700 underline"
        href={receivedOriginalHref(record.receivedId)}
      >
        {tr("receivedEinvoice.downloadOriginal")}
      </a>
      <p className="mt-1 text-xs text-ink-faint">{tr("receivedEinvoice.retained")}</p>
    </div>
  );
}
