import { ZATCA_FIRST_PREVIOUS_INVOICE_HASH } from "./zatca-invoice.js";

/**
 * ZATCA's per-EGS-unit hash chain (XIS KSA-13/KSA-16, DTG §3.6): each document carries the previous
 * document's hash (PIH) and a counter (ICV) that increases by one per document the unit produces —
 * **including a document ZATCA rejected**, whose UUID and ICV are never reused (DTG FAQ: "the PIH must
 * be maintained even for rejected documents"). So the chain advances when a document is *stamped*, not
 * when it is accepted, and a retry of a submission reuses the stamped document rather than restamping.
 *
 * This is the pure half: a head, and the next link from it. Serialising concurrent advances is the
 * store's job — one row per unit, locked `FOR UPDATE` for the stamp-and-advance (ADR-0530).
 */

export interface ChainHead {
  /** The counter value of the last document stamped, or 0 before the first. */
  readonly lastIcv: number;
  /** The hash of the last document stamped, or ZATCA's first-document constant. */
  readonly lastHash: string;
}

export const GENESIS_CHAIN_HEAD: ChainHead = {
  lastIcv: 0,
  lastHash: ZATCA_FIRST_PREVIOUS_INVOICE_HASH,
};

export interface ChainLink {
  readonly icv: number;
  readonly previousInvoiceHash: string;
}

export function nextLink(head: ChainHead): ChainLink {
  if (!Number.isSafeInteger(head.lastIcv) || head.lastIcv < 0)
    throw new Error("chain head counter is not a non-negative integer");
  return { icv: head.lastIcv + 1, previousInvoiceHash: head.lastHash };
}

export function advance(head: ChainHead, link: ChainLink, invoiceHash: string): ChainHead {
  if (link.icv !== head.lastIcv + 1 || link.previousInvoiceHash !== head.lastHash) {
    throw new Error("the link was not taken from this head: the chain moved under it");
  }
  return { lastIcv: link.icv, lastHash: invoiceHash };
}

/** Checks a sequence of stamped documents forms one unbroken chain from `from`. */
export function verifyChain(
  from: ChainHead,
  documents: readonly {
    readonly icv: number;
    readonly previousInvoiceHash: string;
    readonly invoiceHash: string;
  }[],
): { readonly ok: boolean; readonly brokenAt: number | null } {
  let head = from;
  for (const [i, d] of documents.entries()) {
    if (d.icv !== head.lastIcv + 1 || d.previousInvoiceHash !== head.lastHash)
      return { ok: false, brokenAt: i };
    head = { lastIcv: d.icv, lastHash: d.invoiceHash };
  }
  return { ok: true, brokenAt: null };
}
