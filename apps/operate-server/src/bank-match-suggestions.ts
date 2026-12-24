import { renderMoney } from "@crossengin/operate-runtime";

/**
 * Suggested ways to record one bank statement line against several documents, part of one, or one
 * net of a bank's fee (ADR-0505).
 *
 * A suggestion is never applied here: it is a set of allocations and a fee a person reads and either
 * records or ignores, through the match route, as themselves. So the bounds below decide what is
 * *offered*, not what is allowed — a person can record any split the guards admit by choosing the
 * documents and amounts by hand.
 *
 * Three shapes, each from facts the line and the open documents already hold:
 *
 * - **split**: several documents whose outstanding amounts add up to exactly what is left of the
 *   line — one transfer paying three invoices. Searched among documents of one customer or supplier,
 *   because a coincidental sum across parties is not evidence of anything; documents the line's own
 *   text names are taken whoever they belong to.
 * - **fee_netted**: one or more documents that add up to the line plus (money in) or less (money out)
 *   a fee of at most {@link BANK_FEE_SUGGESTION_MAX_BASIS_POINTS} of the line: the bank kept part of
 *   what the customer sent, or charged its fee on top of what the supplier received.
 * - **part_payment**: documents the line's text names and that between them are owed more than the
 *   line, applied in due-date order with the last one paid in part.
 */

export type BankDocumentType = "invoice" | "bill";

export interface OpenDocument {
  readonly documentType: BankDocumentType;
  readonly documentId: string;
  readonly number: string | null;
  /** What is owed and not already claimed by a draft, pending or completed payment, in 1/100. */
  readonly outstandingCents: bigint;
  readonly dueDate: string | null;
  /** The customer (`account_id`) or supplier (`vendor_id`), when the document names one. */
  readonly partyId: string | null;
}

export const BANK_MATCH_SUGGESTION_KINDS = ["split", "fee_netted", "part_payment"] as const;
export type BankMatchSuggestionKind = (typeof BANK_MATCH_SUGGESTION_KINDS)[number];

export interface SuggestedAllocation {
  readonly documentType: BankDocumentType;
  readonly documentId: string;
  readonly number: string | null;
  readonly outstanding: string;
  readonly amount: string;
}

export interface BankMatchSuggestion {
  readonly kind: BankMatchSuggestionKind;
  readonly allocations: readonly SuggestedAllocation[];
  /** The bank's fee this suggestion assumes, "0.00" when none. */
  readonly fee: string;
  /** What of the line this suggestion leaves unexplained, "0.00" when it explains all of it. */
  readonly leftOver: string;
  /** Whether every document in it is named by the line's reference or description. */
  readonly namedByLine: boolean;
  readonly reason: string;
}

/** The largest fee a suggestion assumes, as basis points of what is left of the line (3%). */
export const BANK_FEE_SUGGESTION_MAX_BASIS_POINTS = 300n;
/** Most documents one suggested split spans. */
export const BANK_SPLIT_MAX_DOCUMENTS = 5;
/** Most open documents of one party the combination search looks at (earliest due first). */
export const BANK_SPLIT_PARTY_DOCUMENT_LIMIT = 30;
/** Combinations tried across all parties before the search stops. */
export const BANK_SPLIT_SEARCH_BUDGET = 50_000;
/** Most suggestions one line is answered with. */
export const BANK_SUGGESTION_LIMIT = 8;

export function renderCents(c: bigint): string {
  // Ledger units (thousandths, ADR-0528): two places for a whole cent, three for a fils.
  return renderMoney(c);
}

export interface SuggestBankMatchesInput {
  /** Money in (settles invoices) or money out (settles bills). */
  readonly inbound: boolean;
  /** What of the line no payment records yet, in 1/100; positive. */
  readonly remainingCents: bigint;
  /** The line's reference and description, which customers use to name what they are paying. */
  readonly narrative: string;
  readonly documents: readonly OpenDocument[];
}

export interface SuggestBankMatchesResult {
  readonly suggestions: readonly BankMatchSuggestion[];
  /** Whether the combination search stopped at its budget, so a split it did not reach may exist. */
  readonly searchExhausted: boolean;
}

function dueKey(d: OpenDocument): string {
  return d.dueDate ?? "9999-12-31";
}

/** Earliest due first, then by number, so one set is always listed the same way. */
function byDue(a: OpenDocument, b: OpenDocument): number {
  return (
    dueKey(a).localeCompare(dueKey(b)) ||
    String(a.number ?? a.documentId).localeCompare(String(b.number ?? b.documentId))
  );
}

export function documentNamedBy(narrative: string, d: OpenDocument): boolean {
  return (
    d.number !== null &&
    d.number.length >= 3 &&
    narrative.toUpperCase().includes(d.number.toUpperCase())
  );
}

export function suggestBankMatches(input: SuggestBankMatchesInput): SuggestBankMatchesResult {
  const R = input.remainingCents;
  if (R <= 0n) return { suggestions: [], searchExhausted: false };
  const maxFee = (R * BANK_FEE_SUGGESTION_MAX_BASIS_POINTS) / 10_000n;
  const docs = input.documents.filter((d) => d.outstandingCents > 0n);
  const named = (d: OpenDocument) => documentNamedBy(input.narrative, d);

  /** The fee a set adding up to `total` implies, or null when it is not a plausible fee. */
  const feeOf = (total: bigint): bigint | null => {
    const f = input.inbound ? total - R : R - total;
    return f > 0n && f <= maxFee ? f : null;
  };

  const found: BankMatchSuggestion[] = [];
  const seen = new Set<string>();
  const add = (
    kind: BankMatchSuggestionKind,
    set: readonly { d: OpenDocument; amount: bigint }[],
    fee: bigint,
    leftOver: bigint,
    reason: string,
  ) => {
    const key = `${set
      .map((s) => `${s.d.documentId}=${s.amount.toString()}`)
      .sort()
      .join(",")}|${fee.toString()}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      kind,
      allocations: set.map(({ d, amount }) => ({
        documentType: d.documentType,
        documentId: d.documentId,
        number: d.number,
        outstanding: renderCents(d.outstandingCents),
        amount: renderCents(amount),
      })),
      fee: renderCents(fee),
      leftOver: renderCents(leftOver),
      namedByLine: set.every(({ d }) => named(d)),
      reason,
    });
  };
  const whole = (ds: readonly OpenDocument[]) => ds.map((d) => ({ d, amount: d.outstandingCents }));
  const feeWord = input.inbound ? "the bank kept" : "the bank charged on top";

  // 1. The documents the line itself names, whoever they belong to.
  const namedDocs = docs.filter(named).sort(byDue);
  if (namedDocs.length > 0) {
    const sum = namedDocs.reduce((s, d) => s + d.outstandingCents, 0n);
    const fee = feeOf(sum);
    if (sum === R) {
      // One named document owing exactly the line is an exact candidate, answered elsewhere.
      if (namedDocs.length > 1) {
        add(
          "split",
          whole(namedDocs),
          0n,
          0n,
          "the line names these documents and they add up to it exactly",
        );
      }
    } else if (fee !== null) {
      add(
        "fee_netted",
        whole(namedDocs),
        fee,
        0n,
        `the line names ${namedDocs.length === 1 ? "this document" : "these documents"}; ${renderCents(fee)} is what ${feeWord}`,
      );
    } else if (sum > R) {
      const set: { d: OpenDocument; amount: bigint }[] = [];
      let left = R;
      for (const d of namedDocs) {
        if (left <= 0n) break;
        const amount = d.outstandingCents < left ? d.outstandingCents : left;
        set.push({ d, amount });
        left -= amount;
      }
      add(
        "part_payment",
        set,
        0n,
        0n,
        `the line names ${namedDocs.length === 1 ? "this document" : "these documents"} and pays part of what is owed, earliest due first`,
      );
    } else {
      add(
        "split",
        whole(namedDocs),
        0n,
        R - sum,
        `the line names ${namedDocs.length === 1 ? "this document" : "these documents"}; ${renderCents(R - sum)} of the line is left for others`,
      );
    }
  }

  // 2. One document owed the line give or take a plausible fee.
  for (const d of docs) {
    const fee = feeOf(d.outstandingCents);
    if (fee !== null) {
      add(
        "fee_netted",
        whole([d]),
        fee,
        0n,
        `one document, with ${renderCents(fee)} that ${feeWord}`,
      );
    }
  }

  // 3. Combinations of one party's documents that add up to the line, exactly or net of a fee.
  const lo = input.inbound ? R : R - maxFee;
  const hi = input.inbound ? R + maxFee : R;
  const byParty = new Map<string, OpenDocument[]>();
  for (const d of docs) {
    if (d.partyId === null) continue;
    const list = byParty.get(d.partyId) ?? [];
    list.push(d);
    byParty.set(d.partyId, list);
  }
  let budget = BANK_SPLIT_SEARCH_BUDGET;
  let exhausted = false;
  for (const partyDocs of [...byParty.values()]) {
    if (exhausted) break;
    const pool = partyDocs
      .sort(byDue)
      .slice(0, BANK_SPLIT_PARTY_DOCUMENT_LIMIT)
      .sort((a, b) =>
        a.outstandingCents > b.outstandingCents
          ? -1
          : a.outstandingCents < b.outstandingCents
            ? 1
            : 0,
      );
    const chosen: OpenDocument[] = [];
    const walk = (start: number, sum: bigint): void => {
      if (exhausted) return;
      if (chosen.length >= 2 && sum >= lo && sum <= hi) {
        const set = [...chosen].sort(byDue);
        if (sum === R)
          add(
            "split",
            whole(set),
            0n,
            0n,
            "these documents of one party add up to the line exactly",
          );
        else {
          const fee = feeOf(sum);
          if (fee !== null) {
            add(
              "fee_netted",
              whole(set),
              fee,
              0n,
              `these documents of one party, with ${renderCents(fee)} that ${feeWord}`,
            );
          }
        }
      }
      if (chosen.length >= BANK_SPLIT_MAX_DOCUMENTS) return;
      for (let i = start; i < pool.length; i += 1) {
        budget -= 1;
        if (budget <= 0) {
          exhausted = true;
          return;
        }
        const d = pool[i]!;
        const next = sum + d.outstandingCents;
        if (next > hi) continue; // sorted largest first: a later, smaller one may still fit
        chosen.push(d);
        walk(i + 1, next);
        chosen.pop();
      }
    };
    walk(0, 0n);
  }

  const kindRank: Record<BankMatchSuggestionKind, number> = {
    split: 0,
    fee_netted: 1,
    part_payment: 2,
  };
  const ranked = found
    .map((s) => ({
      s,
      fee: BigInt(s.fee.replace(".", "")),
      left: BigInt(s.leftOver.replace(".", "")),
    }))
    .sort(
      (a, b) =>
        Number(b.s.namedByLine) - Number(a.s.namedByLine) ||
        (a.left === b.left ? 0 : a.left < b.left ? -1 : 1) ||
        kindRank[a.s.kind] - kindRank[b.s.kind] ||
        a.s.allocations.length - b.s.allocations.length ||
        (a.fee === b.fee ? 0 : a.fee < b.fee ? -1 : 1),
    )
    .map((x) => x.s);
  return { suggestions: ranked.slice(0, BANK_SUGGESTION_LIMIT), searchExhausted: exhausted };
}
