// A supplier's e-invoice read into a proposed draft bill (ADR-0577). The server reads and checks the
// file and answers a proposal; nothing is created until the person submits it, and then the server
// reads the same file again, records the bill and its lines under the person's own name, and keeps
// the original beside it.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

/** `RECEIVED_EINVOICE_READ_PATH_SEGMENTS` in operate-runtime and the server's submit route; a test compares them as text. */
export const RECEIVED_EINVOICE_READ_PATH = "/api/v1/einvoicing/received/read";
export const RECEIVED_EINVOICE_SUBMIT_PATH = "/api/v1/einvoicing/received/bills";

/** `RECEIVED_EINVOICE_MAX_BYTES` in einvoicing, checked before the upload so a large file fails at once. */
export const MAX_RECEIVED_EINVOICE_BYTES = 2 * 1024 * 1024;

/** What the file chooser offers. The server identifies the format from the content, never from this. */
export const RECEIVED_EINVOICE_ACCEPT = ".xml,.json,application/xml,text/xml,application/json";

export type CheckOutcome = "passed" | "failed" | "absent" | "not_applicable" | "not_checked";

export interface ReceivedCheck {
  readonly check: "totals" | "line_amounts" | "invoice_hash" | "signature" | "qr_code" | "signer";
  readonly outcome: CheckOutcome;
  readonly blocking: boolean;
  readonly detail: string | null;
}

export type LineMatch =
  | {
      readonly status: "matched";
      readonly id: string;
      readonly by: string;
      readonly label: string | null;
    }
  | { readonly status: "ambiguous"; readonly by: string; readonly ids: readonly string[] }
  | { readonly status: "none" }
  | { readonly status: "not_searched"; readonly reason: string };

export type VendorMatch =
  | {
      readonly status: "matched";
      readonly by: "tax_id" | "name";
      readonly vendorId: string;
      readonly name: string | null;
    }
  | {
      readonly status: "ambiguous";
      readonly by: "tax_id" | "name";
      readonly vendorIds: readonly string[];
    }
  | { readonly status: "new"; readonly name: string | null; readonly taxId: string | null }
  | { readonly status: "not_searched"; readonly reason: string };

export interface ReceivedDocumentSummary {
  readonly format: "zatca" | "pint_ae" | "eta";
  readonly documentType: "invoice" | "credit_note" | "debit_note";
  readonly number: string;
  readonly issueDate: string;
  readonly dueDate: string | null;
  readonly currency: string;
  readonly supplier: { readonly taxId: string | null; readonly name: string | null };
  readonly references: readonly string[];
  readonly totals: {
    readonly taxInclusive: string | null;
    readonly payable: string | null;
    readonly withholding: string | null;
  };
}

export interface ReceivedProposal {
  readonly format: string;
  readonly created: false;
  readonly document: ReceivedDocumentSummary;
  readonly checks: readonly ReceivedCheck[];
  readonly vendor: VendorMatch & { readonly searched?: number; readonly complete?: boolean };
  readonly bill: {
    readonly fields: Readonly<Record<string, string>>;
    readonly stillRequired: readonly string[];
  };
  readonly lines:
    | readonly {
        readonly fields: Readonly<Record<string, string>>;
        readonly stillRequired: readonly string[];
        readonly item: LineMatch;
        readonly taxCode: LineMatch;
      }[]
    | null;
  readonly linesWithheld: string | null;
  readonly adjusts: readonly { readonly reference: string; readonly billId: string | null }[];
  readonly finerThanCurrency: readonly string[];
  readonly withheld: readonly {
    readonly entity: string;
    readonly field: string;
    readonly line?: number;
    readonly reason: string;
  }[];
  readonly issues: readonly {
    readonly entity: string;
    readonly field: string;
    readonly line?: number;
    readonly read: string;
  }[];
}

export interface ReceivedSubmission {
  readonly vendorId: string;
  readonly dueDate: string | null;
  readonly lines: readonly { readonly itemId: string | null; readonly taxCodeId: string | null }[];
}

export interface ReceivedRecord {
  readonly receivedId: string;
  readonly documentFormat: ReceivedDocumentSummary["format"];
  readonly documentType: ReceivedDocumentSummary["documentType"];
  readonly supplierTaxId: string;
  readonly supplierName: string | null;
  readonly documentNumber: string;
  readonly issueDate: string;
  readonly currency: string;
  readonly contentSha256: string;
  readonly checks: readonly ReceivedCheck[];
  readonly receivedAt: string;
}

/** Why a chosen file is not sent, or null. */
export function receivedFileRefusal(file: { readonly size: number }): string | null {
  if (file.size > MAX_RECEIVED_EINVOICE_BYTES) {
    return tr("receivedEinvoice.fileTooLarge", {
      v0: (MAX_RECEIVED_EINVOICE_BYTES / (1024 * 1024)).toString(),
    });
  }
  return null;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (handleUnauthorized(res)) throw new ApiError(401, "");
  if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => res.statusText));
  return (await res.json()) as T;
}

export function readReceivedEinvoice(text: string): Promise<ReceivedProposal> {
  return post<ReceivedProposal>(RECEIVED_EINVOICE_READ_PATH, { document: { text } });
}

export function submitReceivedEinvoice(
  text: string,
  choice: ReceivedSubmission,
): Promise<{ readonly billId: string; readonly receivedId: string }> {
  return post(RECEIVED_EINVOICE_SUBMIT_PATH, {
    document: { text },
    vendorId: choice.vendorId,
    ...(choice.dueDate !== null ? { dueDate: choice.dueDate } : {}),
    lines: choice.lines,
  });
}

/** What was recorded for a bill, or null when the bill was not recorded from an e-invoice or the route is not served. */
export async function receivedForBill(billId: string): Promise<ReceivedRecord | null> {
  const res = await fetch(`${RECEIVED_EINVOICE_SUBMIT_PATH}/${encodeURIComponent(billId)}`, {
    headers: { accept: "application/json" },
  });
  if (handleUnauthorized(res)) throw new ApiError(401, "");
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => res.statusText));
  return ((await res.json()) as { readonly received: ReceivedRecord }).received;
}

export function receivedOriginalHref(receivedId: string): string {
  return `/api/v1/einvoicing/received/${encodeURIComponent(receivedId)}/original`;
}

/** The vendor the proposal names when it found exactly one, else empty (the person picks one). */
export function proposedVendorId(p: ReceivedProposal): string {
  return p.vendor.status === "matched" ? p.vendor.vendorId : "";
}

/** The submission's starting choices: the proposal's matches, and no due date unless one is needed. */
export function initialChoice(p: ReceivedProposal): ReceivedSubmission {
  return {
    vendorId: proposedVendorId(p),
    dueDate: null,
    lines: (p.lines ?? []).map((l) => ({
      itemId: l.item.status === "matched" ? l.item.id : null,
      taxCodeId: l.taxCode.status === "matched" ? l.taxCode.id : null,
    })),
  };
}

/**
 * Whether the proposal can be submitted as it stands: no failed blocking check, a bill it can hold,
 * and no amount finer than the currency's minor unit (which the bill refuses rather than rounds).
 */
export function submittable(p: ReceivedProposal, choice: ReceivedSubmission): boolean {
  if (p.checks.some((c) => c.outcome === "failed" && c.blocking)) return false;
  if (p.lines === null) return false;
  if (p.finerThanCurrency.length > 0) return false;
  if (choice.vendorId === "") return false;
  return p.document.dueDate !== null || choice.dueDate !== null;
}

export function formatLabel(format: ReceivedDocumentSummary["format"]): string {
  switch (format) {
    case "zatca":
      return tr("receivedEinvoice.formatZatca");
    case "pint_ae":
      return tr("receivedEinvoice.formatPintAe");
    case "eta":
      return tr("receivedEinvoice.formatEta");
  }
}

export function documentTypeLabel(type: ReceivedDocumentSummary["documentType"]): string {
  switch (type) {
    case "invoice":
      return tr("receivedEinvoice.typeInvoice");
    case "credit_note":
      return tr("receivedEinvoice.typeCreditNote");
    case "debit_note":
      return tr("receivedEinvoice.typeDebitNote");
  }
}

export function checkLabel(check: ReceivedCheck["check"]): string {
  switch (check) {
    case "totals":
      return tr("receivedEinvoice.checkTotals");
    case "line_amounts":
      return tr("receivedEinvoice.checkLineAmounts");
    case "invoice_hash":
      return tr("receivedEinvoice.checkInvoiceHash");
    case "signature":
      return tr("receivedEinvoice.checkSignature");
    case "qr_code":
      return tr("receivedEinvoice.checkQrCode");
    case "signer":
      return tr("receivedEinvoice.checkSigner");
  }
}

export function outcomeLabel(outcome: CheckOutcome): string {
  switch (outcome) {
    case "passed":
      return tr("receivedEinvoice.outcomePassed");
    case "failed":
      return tr("receivedEinvoice.outcomeFailed");
    case "absent":
      return tr("receivedEinvoice.outcomeAbsent");
    case "not_applicable":
      return tr("receivedEinvoice.outcomeNotApplicable");
    case "not_checked":
      return tr("receivedEinvoice.outcomeNotChecked");
  }
}

/** The checks a person should read: every one that did not pass, in the order the server reported them. */
export function checksToShow(checks: readonly ReceivedCheck[]): readonly ReceivedCheck[] {
  return checks.filter((c) => c.outcome !== "not_applicable");
}

export function lineMatchSentence(m: LineMatch): string {
  switch (m.status) {
    case "matched":
      return tr("receivedEinvoice.lineMatched", { v0: m.label ?? m.id });
    case "ambiguous":
      return tr("receivedEinvoice.lineAmbiguous", { v0: m.ids.length.toString() });
    case "none":
      return tr("receivedEinvoice.lineNone");
    case "not_searched":
      return tr("receivedEinvoice.lineNotSearched");
  }
}

export function vendorSentence(v: ReceivedProposal["vendor"]): string {
  switch (v.status) {
    case "matched":
      return tr("receivedEinvoice.vendorMatched", { v0: v.name ?? v.vendorId });
    case "ambiguous":
      return tr("receivedEinvoice.vendorAmbiguous", { v0: v.vendorIds.length.toString() });
    case "new":
      return tr("receivedEinvoice.vendorNew", { v0: v.name ?? "—", v1: v.taxId ?? "—" });
    case "not_searched":
      return tr("receivedEinvoice.vendorNotSearched", { reason: v.reason });
  }
}
