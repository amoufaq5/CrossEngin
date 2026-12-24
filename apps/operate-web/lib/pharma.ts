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
export const RECALL_LOT_SLUG = "recall-lots";
/** The materialised per-batch balance (ADR-0542), one row per (batch, warehouse). */
export const PHARMA_LOT_BALANCE_SLUG = "pharma-lot-balances";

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
  /** Units on hand in the bucket from the stored balances, or null when none were read (ADR-0542). */
  readonly units: string | null;
}

/** A quantity as ten-thousandths, or null when the value is not a plain decimal. */
function tenThousandths(value: unknown): bigint | null {
  const q = typeof value === "string" || typeof value === "number" ? String(value) : "";
  const m = /^(-?)(\d+)(?:\.(\d{1,4}))?$/.exec(q);
  if (m === null) return null;
  const v = BigInt(m[2] ?? "0") * 10000n + BigInt((m[3] ?? "").padEnd(4, "0") || "0");
  return m[1] === "-" ? -v : v;
}

function renderTenThousandths(v: bigint): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const frac = (abs % 10000n).toString().padStart(4, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${(abs / 10000n).toString()}${frac === "" ? "" : `.${frac}`}`;
}

/**
 * Units on hand per batch, summed over its warehouses, from the stored per-batch balances
 * (ADR-0542) — the page reads them rather than re-deriving a balance from movements.
 */
export function onHandByLot(
  balances: ReadonlyArray<Record<string, unknown>>,
): ReadonlyMap<string, bigint> {
  const out = new Map<string, bigint>();
  for (const b of balances) {
    const lot = b["pharma_lot_id"];
    const q = tenThousandths(b["quantity_on_hand"]);
    if (typeof lot !== "string" || q === null) continue;
    out.set(lot, (out.get(lot) ?? 0n) + q);
  }
  return out;
}

/** Each recall's batch ids, from its `RecallLot` links. */
export function lotsByRecall(
  links: ReadonlyArray<Record<string, unknown>>,
): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const l of links) {
    const recall = l["recall_id"];
    const lot = l["pharma_lot_id"];
    if (typeof recall !== "string" || typeof lot !== "string") continue;
    const list = out.get(recall) ?? [];
    list.push(lot);
    out.set(recall, list);
  }
  return out;
}

/** Units of the given batches still held in this company's warehouses, as a decimal string. */
export function unitsHeld(lotIds: Iterable<string>, onHand: ReadonlyMap<string, bigint>): string {
  let total = 0n;
  for (const id of new Set(lotIds)) total += onHand.get(id) ?? 0n;
  return renderTenThousandths(total);
}

/**
 * Lots on the shelf counted by months to expiry, every bucket present (zero included) so an empty
 * bucket reads as "none" rather than as missing. A lot with no readable expiry is counted apart.
 */
export function expiryDashboard(
  lots: ReadonlyArray<Record<string, unknown>>,
  today: string,
  onHand: ReadonlyMap<string, bigint> | null = null,
): { readonly rows: readonly ExpiryRow[]; readonly unreadable: number } {
  const counts = new Map<
    ExpiryBucket,
    { lots: number; quarantine: number; released: number; units: bigint }
  >(EXPIRY_BUCKETS.map((b) => [b, { lots: 0, quarantine: 0, released: 0, units: 0n }]));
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
    if (onHand !== null && typeof lot["id"] === "string") c.units += onHand.get(lot["id"]) ?? 0n;
  }
  const rows = EXPIRY_BUCKETS.map((bucket) => {
    const c = counts.get(bucket) ?? { lots: 0, quarantine: 0, released: 0, units: 0n };
    return {
      bucket,
      lots: c.lots,
      quarantine: c.quarantine,
      released: c.released,
      units: onHand === null ? null : renderTenThousandths(c.units),
    };
  });
  return { rows, unreadable };
}

export interface RecallSummary {
  readonly customers: number;
  readonly open: number;
  readonly quantity: string;
}

/** Customers, open quantities and total quantity of one recall's impact rows. */
export function summariseRecallImpacts(
  impacts: ReadonlyArray<Record<string, unknown>>,
): RecallSummary {
  const customers = new Set<string>();
  let open = 0;
  let cents = 0n;
  for (const i of impacts) {
    if (typeof i["account_id"] === "string") customers.add(i["account_id"]);
    if (i["status"] === "open") open += 1;
    cents += tenThousandths(i["quantity"] ?? "0") ?? 0n;
  }
  return { customers: customers.size, open, quantity: renderTenThousandths(cents) };
}
