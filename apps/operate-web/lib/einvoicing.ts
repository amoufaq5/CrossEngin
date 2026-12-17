// The invoice page's contract with `/v1/einvoicing` (ADR-0530, ADR-0531). The server reads the
// invoice and sends it as the signed-in person; this module holds no copy of the rules, only the
// sentences that say what each status means to the person reading it.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export const EINVOICE_STATUSES = ["pending", "cleared", "reported", "accepted", "rejected"] as const;
export type EinvoiceStatus = (typeof EINVOICE_STATUSES)[number];

export interface EinvoiceMessage {
  readonly level: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
}

export interface EinvoiceDocumentSummary {
  readonly documentId: string;
  readonly kind: "zatca_standard" | "zatca_simplified" | "pint_ae";
  readonly type: "invoice" | "credit_note";
  readonly status: EinvoiceStatus;
  readonly sendable: boolean;
  readonly uuid: string;
  readonly icv: number | null;
  readonly invoiceHash: string | null;
  readonly qr: string | null;
  /** The QR as rows of '1' (dark) and '0' (light), drawn here without an image. */
  readonly qrModules: readonly string[] | null;
  readonly messages: readonly EinvoiceMessage[];
  readonly attempts: number;
  readonly lastFailure: string | null;
  readonly reportDeadlineAt: string | null;
  readonly decidedAt: string | null;
  readonly createdAt: string;
  readonly hasAuthorityXml: boolean;
}

export interface EinvoiceInvoiceView {
  readonly invoiceId: string;
  readonly unit: { readonly unitId: string; readonly jurisdiction: "SA" | "AE"; readonly environment: string; readonly status: string } | null;
  readonly live: EinvoiceDocumentSummary | null;
  readonly documents: readonly EinvoiceDocumentSummary[];
}

/** What each kind is called, in the page's language. A function, so the language is read at render. */
export function einvoiceKindLabel(kind: EinvoiceDocumentSummary["kind"]): string {
  switch (kind) {
    case "zatca_standard":
      return tr("einvoicing.kindZatcaStandard");
    case "zatca_simplified":
      return tr("einvoicing.kindZatcaSimplified");
    case "pint_ae":
      return tr("einvoicing.kindPintAe");
  }
}

/** A document status in the page's language. */
export function einvoiceStatusLabel(status: EinvoiceStatus): string {
  return tr(`einvoicing.status_${status}`);
}

/** What each status means for the person, by kind: the one place the page explains the lifecycle. */
export function statusSentence(doc: Pick<EinvoiceDocumentSummary, "kind" | "status" | "lastFailure">): string {
  switch (doc.status) {
    case "cleared":
      return tr("einvoicing.clearedSentence");
    case "reported":
      return tr("einvoicing.reportedSentence");
    case "accepted":
      return tr("einvoicing.acceptedSentence");
    case "rejected":
      return tr("einvoicing.rejectedSentence");
    case "pending":
      if (doc.kind === "zatca_standard") {
        return doc.lastFailure !== null
          ? tr("einvoicing.notClearedYetWithFailure", { failure: doc.lastFailure })
          : tr("einvoicing.notClearedYet");
      }
      if (doc.kind === "pint_ae") {
        return doc.lastFailure !== null
          ? tr("einvoicing.waitingAspWithFailure", { failure: doc.lastFailure })
          : tr("einvoicing.waitingAsp");
      }
      return doc.lastFailure !== null
        ? tr("einvoicing.waitingZatcaWithFailure", { failure: doc.lastFailure })
        : tr("einvoicing.waitingZatca");
  }
}

async function call<T>(method: "GET" | "POST", path: string): Promise<T> {
  const res = await fetch(path, { method, headers: { accept: "application/json", ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function einvoiceForInvoice(invoiceId: string): Promise<EinvoiceInvoiceView> {
  return call("GET", `/api/v1/einvoicing/invoices/${encodeURIComponent(invoiceId)}`);
}

export function issueEinvoice(invoiceId: string): Promise<{ readonly sent: boolean; readonly document: EinvoiceDocumentSummary }> {
  return call("POST", `/api/v1/einvoicing/invoices/${encodeURIComponent(invoiceId)}/issue`);
}

export function einvoiceXmlHref(documentId: string, which: "submitted" | "authority"): string {
  return `/api/v1/einvoicing/documents/${encodeURIComponent(documentId)}/xml?which=${which}`;
}
