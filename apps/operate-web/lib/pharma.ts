// The pharma distribution pages' reading of `pack-erp-pharma`'s records (ADR-0533): the expiry
// dashboard, the QA queue and the recall page. Every read and every transition goes through the
// ordinary entity routes as the signed-in person, so what they may see and do is the server's
// answer — a release by the person who received the batch is refused by the server
// (`pharma_four_eyes_required`), not hidden here.

import { listRecords } from "@/lib/api";
import { tr, type MessageKey } from "@/lib/i18n";

export const PHARMA_LOT_SLUG = "pharma-lots";
export const RECALL_SLUG = "recalls";
export const RECALL_IMPACT_SLUG = "recall-impacts";

/** The most records a page reads; past it the page says it stopped (ADR-0367's `declares` arm). */
export const PHARMA_PAGE_READ_CEILING = 2000;

export interface BoundedList {
  readonly records: ReadonlyArray<Record<string, unknown>>;
  /** False when the ceiling stopped the read before the last page. */
  readonly complete: boolean;
}

/** Reads every page of `slug?query` up to the ceiling, following the server's cursor. */
export async function listAll(slug: string, query: string): Promise<BoundedList> {
  const records: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  for (;;) {
    const sep = query === "" ? "?" : "&";
    const suffix = cursor === null ? query : `${query}${sep}cursor=${encodeURIComponent(cursor)}`;
    const page = await listRecords(slug, suffix === "" ? "?limit=200" : `${suffix}&limit=200`);
    records.push(...page.data);
    cursor = page.nextCursor;
    if (cursor === null) return { records, complete: true };
    if (records.length >= PHARMA_PAGE_READ_CEILING) return { records, complete: false };
  }
}

/**
 * Whole months from `on` to `expiresOn`, negative once expired. The same arithmetic as
 * `monthsToExpiry` in `@crossengin/operate-runtime`'s `pharma-distribution.ts`, which this app does not
 * depend on; `pharma.test.ts` pins both to the same cases.
 */
export function monthsToExpiry(expiresOn: string, on: string): number {
  const [ey, em, ed] = expiresOn.split("-").map(Number) as [number, number, number];
  const [oy, om, od] = on.split("-").map(Number) as [number, number, number];
  let months = (ey - oy) * 12 + (em - om);
  if (ed < od) months -= 1;
  return months;
}

export const EXPIRY_BUCKETS = ["expired", "0-3", "3-6", "6-12", "12-24", "24+"] as const;
export type ExpiryBucket = (typeof EXPIRY_BUCKETS)[number];

const EXPIRY_BUCKET_KEY = {
  expired: "pharma.bucketExpired",
  "0-3": "pharma.bucketUnder3",
  "3-6": "pharma.bucket3to6",
  "6-12": "pharma.bucket6to12",
  "12-24": "pharma.bucket12to24",
  "24+": "pharma.bucket24Plus",
} as const satisfies Readonly<Record<ExpiryBucket, MessageKey>>;

/** An expiry bucket's label, in the page's language (read at render, not at module load). */
export function expiryBucketLabel(bucket: ExpiryBucket): string {
  return tr(EXPIRY_BUCKET_KEY[bucket]);
}

export function expiryBucket(expiresOn: string, today: string): ExpiryBucket {
  if (expiresOn < today) return "expired";
  const m = monthsToExpiry(expiresOn, today);
  if (m < 3) return "0-3";
  if (m < 6) return "3-6";
  if (m < 12) return "6-12";
  if (m < 24) return "12-24";
  return "24+";
}

/** The QA states whose stock is still on the shelf, and so belongs on the expiry dashboard. */
export const ON_SHELF_QA_STATUSES: ReadonlySet<string> = new Set(["quarantine", "released"]);

export interface ExpiryRow {
  readonly bucket: ExpiryBucket;
  readonly lots: number;
  readonly quarantine: number;
  readonly released: number;
}

/**
 * Lots on the shelf counted by months to expiry, every bucket present (zero included) so an empty
 * bucket reads as "none" rather than as missing. A lot with no readable expiry is counted apart.
 */
export function expiryDashboard(
  lots: ReadonlyArray<Record<string, unknown>>,
  today: string,
): { readonly rows: readonly ExpiryRow[]; readonly unreadable: number } {
  const counts = new Map<ExpiryBucket, { lots: number; quarantine: number; released: number }>(
    EXPIRY_BUCKETS.map((b) => [b, { lots: 0, quarantine: 0, released: 0 }]),
  );
  let unreadable = 0;
  for (const lot of lots) {
    const status = typeof lot["qa_status"] === "string" ? lot["qa_status"] : "";
    if (!ON_SHELF_QA_STATUSES.has(status)) continue;
    const exp = lot["expires_on"];
    if (typeof exp !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
      unreadable += 1;
      continue;
    }
    const c = counts.get(expiryBucket(exp, today));
    if (c === undefined) continue;
    c.lots += 1;
    if (status === "quarantine") c.quarantine += 1;
    else c.released += 1;
  }
  return { rows: EXPIRY_BUCKETS.map((bucket) => ({ bucket, ...(counts.get(bucket) ?? { lots: 0, quarantine: 0, released: 0 }) })), unreadable };
}

export interface RecallSummary {
  readonly customers: number;
  readonly open: number;
  readonly quantity: string;
}

/** Customers, open quantities and total quantity of one recall's impact rows. */
export function summariseRecallImpacts(impacts: ReadonlyArray<Record<string, unknown>>): RecallSummary {
  const customers = new Set<string>();
  let open = 0;
  let cents = 0n;
  for (const i of impacts) {
    if (typeof i["account_id"] === "string") customers.add(i["account_id"]);
    if (i["status"] === "open") open += 1;
    const q = typeof i["quantity"] === "string" || typeof i["quantity"] === "number" ? String(i["quantity"]) : "0";
    const m = /^(-?)(\d+)(?:\.(\d{1,4}))?$/.exec(q);
    if (m !== null) {
      const v = BigInt(m[2] ?? "0") * 10000n + BigInt((m[3] ?? "").padEnd(4, "0") || "0");
      cents += m[1] === "-" ? -v : v;
    }
  }
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = abs / 10000n;
  const frac = (abs % 10000n).toString().padStart(4, "0").replace(/0+$/, "");
  return { customers: customers.size, open, quantity: `${neg ? "-" : ""}${whole.toString()}${frac === "" ? "" : `.${frac}`}` };
}
