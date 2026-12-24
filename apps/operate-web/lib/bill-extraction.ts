// Reading a supplier bill or receipt into a proposed Bill (ADR-0498). The server reads the document
// with the deployment's model and answers a proposal; nothing is created. The person reviews the
// proposal in the ordinary create form and submits it themselves, so the bill lands in its initial
// state under their own name with every check a typed bill gets.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

/** `BILL_EXTRACTION_PATH_SEGMENTS` in operate-runtime; a test compares the two as text. */
export const BILL_EXTRACTION_PATH = "/api/v1/ai/document-extraction/bill";

/** `ATTACHMENT_MEDIA_TYPES` in ai-providers; a test compares the two as text. */
export const DOCUMENT_MEDIA_TYPES = ["image/png", "image/jpeg", "application/pdf"] as const;
export type DocumentMediaType = (typeof DOCUMENT_MEDIA_TYPES)[number];

/** `MAX_ATTACHMENT_BYTES` in ai-providers, checked before the upload so a large scan fails at once. */
export const MAX_DOCUMENT_BYTES = 3 * 1024 * 1024;

export function isDocumentMediaType(value: string): value is DocumentMediaType {
  return (DOCUMENT_MEDIA_TYPES as readonly string[]).includes(value);
}

export interface ProposedRecord {
  readonly fields: Readonly<Record<string, string>>;
  readonly stillRequired: readonly string[];
}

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

export interface BillCheckResult {
  readonly check: "line_amount" | "lines_sum_to_subtotal" | "subtotal_plus_tax_is_total";
  readonly line?: number;
  readonly agrees: boolean;
  readonly computed: string;
  readonly stated: string;
}

export interface BillExtraction {
  readonly format: string;
  readonly created: false;
  readonly provider: string;
  readonly bill: ProposedRecord;
  readonly lines: readonly ProposedRecord[] | null;
  readonly linesWithheld: string | null;
  readonly vendor: VendorMatch & { readonly searched?: number; readonly complete?: boolean };
  readonly documentReference: string | null;
  readonly checks: readonly BillCheckResult[];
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

/** Why a chosen file is not sent, or null. Checked in the browser so a wrong file costs no round trip. */
export function documentFileRefusal(file: {
  readonly type: string;
  readonly size: number;
}): string | null {
  if (!isDocumentMediaType(file.type)) {
    return tr("billExtraction.choosePngJpegPdfFile", {
      v0: file.type === "" ? tr("billExtraction.unknownType") : file.type,
    });
  }
  if (file.size > MAX_DOCUMENT_BYTES) {
    return tr("billExtraction.fileLargerThanMbScan", {
      v0: (MAX_DOCUMENT_BYTES / (1024 * 1024)).toString(),
    });
  }
  return null;
}

/** The base64 of an `ArrayBuffer`, chunked so a 3 MB scan does not overflow `apply`'s argument limit. */
export function base64OfBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function readBillDocument(document: {
  readonly mediaType: DocumentMediaType;
  readonly dataBase64: string;
}): Promise<BillExtraction> {
  const res = await fetch(BILL_EXTRACTION_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ document }),
  });
  if (handleUnauthorized(res)) throw new ApiError(401, "");
  if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => res.statusText));
  return (await res.json()) as BillExtraction;
}

/**
 * The create form's starting values: the proposed fields only. A value the server withheld or could
 * not read is absent, so the form shows it empty rather than guessed.
 */
export function billPrefill(extraction: BillExtraction): Record<string, string> {
  return { ...extraction.bill.fields };
}

/**
 * A link that opens the line entity's create form prefilled with one proposed line. The bill it
 * belongs to is picked by the person once the bill exists; the proposal never names one.
 */
export function lineCreateHref(lineSlug: string, line: ProposedRecord): string {
  const p = new URLSearchParams({ new: "1" });
  for (const [k, v] of Object.entries(line.fields)) p.set(k, v);
  return `/e/${encodeURIComponent(lineSlug)}?${p.toString()}`;
}

/** One sentence per disagreement, in the document's own figures. */
export function checkSentences(checks: readonly BillCheckResult[]): string[] {
  return checks
    .filter((c) => !c.agrees)
    .map((c) => {
      switch (c.check) {
        case "line_amount":
          return tr("billExtraction.lineQuantityUnitPriceDocument", {
            v0: String((c.line ?? 0) + 1),
            computed: c.computed,
            stated: c.stated,
          });
        case "lines_sum_to_subtotal":
          return tr("billExtraction.linesAddUpDocumentS", {
            computed: c.computed,
            stated: c.stated,
          });
        case "subtotal_plus_tax_is_total":
          return tr("billExtraction.subtotalPlusTaxDocumentS", {
            computed: c.computed,
            stated: c.stated,
          });
      }
    });
}

/** What the vendor search found, as a sentence. */
export function vendorSentence(vendor: BillExtraction["vendor"]): string {
  const scope =
    vendor.complete === false && vendor.searched !== undefined
      ? ` among the first ${vendor.searched.toString()} vendors`
      : "";
  switch (vendor.status) {
    case "matched":
      return tr("billExtraction.matchedVendor", {
        v0: vendor.name ?? vendor.vendorId,
        v1: vendor.by === "tax_id" ? tr("billExtraction.taxId") : tr("billExtraction.nameWord"),
      });
    case "ambiguous":
      return tr("billExtraction.vendorsMatchPickOne", {
        v0: vendor.vendorIds.length.toString(),
        v1: vendor.by === "tax_id" ? tr("billExtraction.taxId") : tr("billExtraction.nameWord"),
        scope,
      });
    case "new":
      return tr("billExtraction.newVendorNotFoundAdd", {
        v0: vendor.name ?? tr("billExtraction.noNamePrinted"),
        v1: vendor.taxId !== null ? tr("billExtraction.taxId2", { taxId: vendor.taxId }) : "",
        scope,
      });
    case "not_searched":
      return tr("billExtraction.vendorNotSearched", { reason: vendor.reason });
  }
}
