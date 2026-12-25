// The bank statements page's contract with `/v1/bank-statements` (ADR-0504). Every call reads and
// writes as the signed-in person on the server, so what they may import and match is the server's
// answer; this module holds no copy of the rule.

import { unitsText } from "@/lib/money";
import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export const BANK_STATEMENT_FORMATS = ["camt053", "mt940", "csv"] as const;
export type BankStatementFormat = (typeof BANK_STATEMENT_FORMATS)[number];

export const BANK_FORMAT_LABEL: Readonly<Record<BankStatementFormat, string>> = {
  camt053: tr("bankStatements.camt053Iso20022Xml"),
  mt940: tr("bankStatements.mt940SwiftText"),
  csv: tr("bankStatements.csvDateAmountDescription"),
};

export interface BankAccount {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  /** The asset account this bank's cash is posted to (ADR-0506); absent, the default cash account. */
  readonly ledger_account_id?: string | null;
}

/** A payment recording (part of) a line. */
export interface LinePayment {
  readonly id: string;
  readonly paymentNumber: string | null;
  readonly state: string | null;
  readonly amount: string | null;
  readonly fee: string | null;
  /** The cash this line records of the payment; less than its amount when the payment spans lines (ADR-0508). */
  readonly recorded?: string;
  /** Set when the line records a share of the payment rather than being the payment's own line. */
  readonly shareId?: string | null;
}

export type LineMatchStatus = "matched" | "partial" | "unmatched";

export interface BankLine {
  readonly id: string;
  readonly booking_date: string;
  readonly amount: string;
  readonly currency: string;
  readonly description?: string | null;
  readonly reference?: string | null;
  readonly counterparty?: string | null;
  readonly matchStatus: LineMatchStatus;
  /** Cash the line's payments already record, and what is left, both unsigned. */
  readonly allocated: string;
  readonly remaining: string;
  readonly matchedPayments: readonly LinePayment[];
}

/** One line of a dry run: what the file says, before anything is written. */
export interface PreviewLine {
  readonly bookingDate: string;
  readonly amount: string;
  readonly description?: string | null;
}

export interface ImportResult {
  readonly dryRun?: boolean;
  readonly lines: number | readonly PreviewLine[];
  readonly imported?: number;
  readonly alreadyImported?: number;
  readonly refused?: readonly { readonly externalId: string; readonly error: string }[];
  readonly skippedNotBooked: number;
  readonly duplicatesInFile: number;
  /** The statements the file states balances for, and what was recorded of them (ADR-0594). */
  readonly statements?: {
    readonly stated: number;
    readonly recorded: number;
    readonly alreadyRecorded: number;
    readonly notAddingUp: readonly string[];
  };
  /** On a dry run, the balances the file states. */
  readonly balances?: readonly {
    readonly statementReference: string;
    readonly closingDate: string;
    readonly closingBalance: string;
  }[];
}

/** One reason the statement and the ledger differ, as the server worked it out (ADR-0594). */
export interface LedgerCause {
  readonly total: string;
  readonly count: number;
  readonly items: readonly (Record<string, unknown> & { readonly amount: string })[];
}

export const LEDGER_CAUSE_KEYS = [
  "linesNotInLedger",
  "ledgerWithoutLine",
  "postedAfterStatementDate",
  "postedBeforeStatementLine",
  "otherCurrencyLines",
  "statementGaps",
] as const;
export type LedgerCauseKey = (typeof LEDGER_CAUSE_KEYS)[number];

/** Where a posting with no statement line came from, summed per source (ADR-0599). */
export interface LedgerWithoutLineGroup {
  /** `other_bank_account`, `payment_without_line`, `manual_journal`, or the entry's own source. */
  readonly group: string;
  readonly bankAccountId: string | null;
  readonly bankAccountName: string | null;
  readonly total: string;
  readonly count: number;
}

/** A bank account's ledger balance against the closing balance of its latest statement. */
export interface LedgerReconciliation {
  readonly status: "agrees" | "differs" | "no_ledger_account" | "no_statement_balance";
  readonly currency: string;
  readonly comparedIn: "functional" | "transaction";
  readonly ledgerAccount?: {
    readonly id: string;
    readonly code: string | null;
    readonly name: string | null;
  };
  readonly statement: {
    readonly reference: string | null;
    readonly closingDate: string;
    readonly closingBalance: string;
    readonly linesAddUp: boolean | null;
  } | null;
  readonly asOf?: string;
  readonly statementBalance?: string;
  readonly ledgerBalance?: string;
  readonly difference?: string;
  readonly explained?: string;
  readonly unexplained?: string;
  readonly causes?: Readonly<Record<Exclude<LedgerCauseKey, "ledgerWithoutLine">, LedgerCause>> & {
    readonly ledgerWithoutLine: LedgerCause & {
      readonly bySource?: readonly LedgerWithoutLineGroup[];
    };
  };
}

/**
 * Compares the account's ledger balance with a statement: the one named by `statementId`, or the
 * latest on or before `asOf` (today if neither is given). The server refuses both at once.
 */
export function ledgerReconciliation(
  bankAccountId: string,
  pick: { readonly asOf?: string; readonly statementId?: string } = {},
): Promise<LedgerReconciliation> {
  const q = new URLSearchParams({ bankAccountId });
  if (pick.statementId !== undefined && pick.statementId !== "")
    q.set("statementId", pick.statementId);
  else if (pick.asOf !== undefined && pick.asOf !== "") q.set("asOf", pick.asOf);
  return call("GET", `/api/v1/bank-statements/ledger-reconciliation?${q.toString()}`);
}

/** How a recorded statement chains to the one before it (ADR-0599). */
export type StatementContinuity =
  | "first"
  | "continuous"
  | "balance_break"
  | "date_gap"
  | "opening_unstated";

/** One recorded statement of a bank account, newest first. */
export interface RecordedStatement {
  readonly id: string;
  readonly reference: string | null;
  readonly fileFormat: string | null;
  readonly openingDate: string | null;
  /** How the bank dated the opening balance, when the import recorded it (ADR-0624). */
  readonly openingBasis?: "opening_day" | "previous_closing" | null;
  readonly openingBalance: string | null;
  readonly closingDate: string;
  readonly closingBalance: string;
  readonly linesAddUp: boolean | null;
  readonly continuity: StatementContinuity;
  readonly previousStatementId: string | null;
  readonly breakAmount: string | null;
  readonly uncoveredDays: number;
  readonly uncoveredFrom: string | null;
  readonly uncoveredTo: string | null;
}

/**
 * One page of the account's recorded statements, newest first, for picking which one to compare
 * against (ADR-0624: the list is paged; `page.nextCursor` asks for the older ones).
 */
export function recordedStatements(
  bankAccountId: string,
  cursor?: string,
): Promise<{
  readonly served: boolean;
  readonly data: readonly RecordedStatement[];
  readonly page?: { readonly limit: number; readonly nextCursor: string | null };
}> {
  const q = new URLSearchParams({ bankAccountId });
  if (cursor !== undefined && cursor !== "") q.set("cursor", cursor);
  return call("GET", `/api/v1/bank-statements/statements?${q.toString()}`);
}

export interface MatchCandidate {
  readonly documentType: "invoice" | "bill";
  readonly documentId: string;
  readonly number: string | null;
  readonly outstanding: string;
  readonly dueDate: string | null;
  readonly state: string | null;
  readonly referenceMatches: boolean;
}

export type SuggestionKind = "split" | "fee_netted" | "part_payment";

export interface SuggestedAllocation {
  readonly documentType: "invoice" | "bill";
  readonly documentId: string;
  readonly number: string | null;
  readonly outstanding: string;
  readonly amount: string;
}

/** A way to record the line the server worked out; nothing is written until a person records it. */
export interface MatchSuggestion {
  readonly kind: SuggestionKind;
  readonly allocations: readonly SuggestedAllocation[];
  readonly fee: string;
  readonly leftOver: string;
  readonly namedByLine: boolean;
  readonly reason: string;
}

export const SUGGESTION_KIND_LABEL: Readonly<Record<SuggestionKind, string>> = {
  split: tr("bankStatements.split"),
  fee_netted: tr("bankStatements.netBankFee"),
  part_payment: tr("bankStatements.partPayment"),
};

export interface LineMatchOptions {
  /** The depth the server searched at (ADR-0515). Absent from an older server, which searched at the standard one. */
  readonly searchDepth?: SearchDepth;
  readonly remaining: string;
  readonly allocated: string;
  readonly matchStatus: LineMatchStatus;
  readonly candidates: readonly MatchCandidate[];
  readonly suggestions: readonly MatchSuggestion[];
  readonly searchExhausted: boolean;
  /** Every open document the line could be split across, earliest due first. */
  readonly openDocuments: readonly MatchCandidate[];
  readonly openDocumentsTruncated?: boolean;
  /** Payments already recorded by hand that could be this line (ADR-0507). Absent from an older server. */
  readonly existingPayments?: readonly ExistingPayment[];
  readonly existingPaymentsTruncated?: boolean;
  /** A recorded payment over this line and others that add up to its cash (ADR-0509). Absent from an older server. */
  readonly spreadSuggestions?: readonly SpreadSuggestion[];
  readonly spreadSearchExhausted?: boolean;
  readonly spreadLinesTruncated?: boolean;
  /** Days either side of the line's date searched for spreads: the workspace's setting (ADR-0519). Absent from an older server. */
  readonly spreadWindowDays?: number;
  /** Payments whose spread search looked at only the nearest lines (ADR-0513). Absent from an older server. */
  readonly spreadPoolCuts?: readonly SpreadPoolCut[];
  /** Several recorded payments that together come to what is left of this line (ADR-0510). Absent from an older server. */
  readonly combineSuggestions?: readonly CombineSuggestion[];
  readonly combineSearchExhausted?: boolean;
  /** Set when the combine search looked at only the nearest payments (ADR-0514). Absent from an older server. */
  readonly combinePoolCut?: CombinePoolCut | null;
}

/** The combine search stopped at the server's payment pool (ADR-0514). */
export interface CombinePoolCut {
  readonly paymentsSearched: number;
  readonly paymentsLeftOut: number;
}

/** A payment whose spread search stopped at the server's line pool (ADR-0513). */
export interface SpreadPoolCut {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly linesSearched: number;
  readonly linesLeftOut: number;
}

export interface CombineSuggestionPayment {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly paidAt: string | null;
  readonly unrecorded: string;
  readonly namedByLine: boolean;
}

export interface CombineSuggestion {
  readonly payments: readonly CombineSuggestionPayment[];
  readonly total: string;
  readonly namedCount: number;
  readonly sameParty: boolean;
  readonly reason: string;
}

export interface CombineResultPayment {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly amount: string;
  readonly recordedAs: "reference" | "share";
  /** Always true: since ADR-0511 a combine records every payment or answers a refusal. */
  readonly recorded: boolean;
}

export interface CombineResult {
  readonly payments: readonly CombineResultPayment[];
  readonly recorded: string;
  readonly remaining: string;
  readonly matchStatus: LineMatchStatus;
}

export interface SpreadSuggestionLine {
  readonly lineId: string;
  readonly reference: string | null;
  readonly bookingDate: string | null;
  readonly bankAccountId: string | null;
  readonly remaining: string;
  readonly amount: string;
  readonly thisLine: boolean;
}

export interface SpreadSuggestion {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly unrecorded: string;
  readonly lines: readonly SpreadSuggestionLine[];
  readonly namedByLine: boolean;
  readonly sameBankAccount: boolean;
  readonly reason: string;
}

export interface SpreadResultLine {
  readonly lineId: string;
  readonly shareId: string | null;
  readonly amount: string;
  readonly remaining: string;
  readonly matchStatus: LineMatchStatus;
}

/** Since ADR-0512 a spread records every line or answers a refusal, so every line here was recorded. */
export interface SpreadResult {
  readonly lines: readonly SpreadResultLine[];
  readonly recorded: string;
  readonly unrecorded: string;
}

export interface ExistingPayment {
  readonly id: string;
  readonly paymentNumber: string | null;
  readonly state: string | null;
  readonly amount: string | null;
  readonly fee: string | null;
  readonly invoiceId: string | null;
  readonly billId: string | null;
  readonly paidAt: string | null;
  readonly reference: string | null;
  /** The cash it moved: amount less the fee on money in, plus it on money out. */
  readonly net: string;
  /** Cash no bank line records of it yet (ADR-0508). Absent from an older server. */
  readonly unrecorded?: string;
  /** What linking it to this line records by default: the smaller of that and what is left of the line. */
  readonly wouldRecord?: string;
  /** Whether linking it here leaves part of the payment, or part of the line, for another line. */
  readonly spreads?: boolean;
  readonly fillsLine: boolean;
  readonly referenceMatches: boolean;
}

export interface LinkResult {
  readonly recorded?: string;
  readonly allocated: string;
  readonly remaining: string;
  readonly matchStatus: LineMatchStatus;
}

export interface MatchResult {
  readonly paymentId: string;
  readonly state: string;
  readonly stoppedAt?: string;
  readonly refusal?: { readonly code: string; readonly detail: string | null };
}

/**
 * One payment of a split. Since ADR-0512 every payment was created (a split creates all of them or
 * answers a refusal); `stoppedAt` says a later step was refused and the payment waits there.
 */
export interface SplitPaymentResult {
  readonly documentId: string;
  readonly paymentId: string;
  readonly state?: string;
  readonly stoppedAt?: string;
  readonly refusal?: { readonly code: string; readonly detail: string | null } | null;
}

export interface SplitResult {
  readonly payments: readonly SplitPaymentResult[];
  readonly fee: string;
  readonly allocated: string;
  readonly remaining: string;
  readonly matchStatus: LineMatchStatus;
}

export interface SplitAllocation {
  readonly documentType: "invoice" | "bill";
  readonly documentId: string;
  readonly amount: string;
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export async function listBankAccounts(): Promise<readonly BankAccount[]> {
  return (await call<{ data: BankAccount[] }>("GET", "/api/v1/bank-accounts?limit=200")).data;
}

export function importStatement(
  bankAccountId: string,
  format: BankStatementFormat,
  content: string,
  dryRun: boolean,
): Promise<ImportResult> {
  return call("POST", "/api/v1/bank-statements/import", { bankAccountId, format, content, dryRun });
}

export async function listBankLines(
  bankAccountId: string,
  status: "all" | "matched" | "unmatched",
): Promise<{
  readonly data: readonly BankLine[];
  readonly totals: { readonly lines: number; readonly matched: number; readonly partial: number };
}> {
  const q = new URLSearchParams({ bankAccountId, status });
  return call("GET", `/api/v1/bank-statements/reconciliation?${q.toString()}`);
}

/**
 * A line's match options. `wide` asks the server to search more payments and lines than it does by
 * default (ADR-0515); it is still bounded, and the answer says which depth it searched at.
 */
export function matchOptions(
  lineId: string,
  search: SearchDepth = "standard",
): Promise<LineMatchOptions> {
  const q = search === "wide" ? "?search=wide" : "";
  return call("GET", `/api/v1/bank-statements/lines/${encodeURIComponent(lineId)}/candidates${q}`);
}

export type SearchDepth = "standard" | "wide";

/**
 * Whether asking for a wider search could show something this answer did not: it was not already
 * wide, and one of the limits a wider search raises was reached (ADR-0515, ADR-0516).
 */
export function widerSearchCouldHelp(o: LineMatchOptions): boolean {
  if (o.searchDepth === "wide") return false;
  return (
    (o.spreadPoolCuts ?? []).length > 0 ||
    o.combinePoolCut != null ||
    o.spreadSearchExhausted === true ||
    o.combineSearchExhausted === true ||
    o.existingPaymentsTruncated === true ||
    o.spreadLinesTruncated === true
  );
}

/** Records that a payment already entered by hand is this line, as the signed-in person (ADR-0507). */
export function linkPayment(
  lineId: string,
  paymentId: string,
  amount?: string,
): Promise<LinkResult> {
  return call("POST", `/api/v1/bank-statements/lines/${encodeURIComponent(lineId)}/link`, {
    paymentId,
    ...(amount !== undefined && amount !== "" ? { amount } : {}),
  });
}

/**
 * Records one payment over several lines at once, as the signed-in person (ADR-0509). Every share
 * is written in one transaction (ADR-0512): a refusal records nothing and names the line refused.
 */
export function spreadPayment(
  paymentId: string,
  lines: readonly { readonly lineId: string; readonly amount: string }[],
): Promise<SpreadResult> {
  return call("POST", `/api/v1/bank-statements/payments/${encodeURIComponent(paymentId)}/spread`, {
    lines: lines.map((l) => ({ lineId: l.lineId, amount: l.amount })),
  });
}

/**
 * Records several payments on one line at once, as the signed-in person (ADR-0510), each with all of
 * its cash not yet on a line, in one transaction (ADR-0511): a refusal records nothing and names the
 * payment refused.
 */
export function combinePayments(
  lineId: string,
  paymentIds: readonly string[],
): Promise<CombineResult> {
  return call("POST", `/api/v1/bank-statements/lines/${encodeURIComponent(lineId)}/combine`, {
    paymentIds: [...paymentIds],
  });
}

/**
 * Records a split of the line as the signed-in person: one payment per allocation, the fee on one. The
 * payments are created in one transaction (ADR-0512): a refusal creates none and names the document.
 */
export function recordSplit(
  lineId: string,
  allocations: readonly SplitAllocation[],
  fee: string,
): Promise<SplitResult> {
  return call("POST", `/api/v1/bank-statements/lines/${encodeURIComponent(lineId)}/match`, {
    allocations,
    ...(fee !== "" && toUnits(fee) !== 0 ? { fee } : {}),
  });
}

/**
 * Ledger units (thousandths, ADR-0528) from an amount of up to three decimals — a fils of KWD, BHD or
 * OMR — or null when it is not one. Whether the places fit the line's currency is the server's
 * question; this only keeps a three-decimal line from reading as zero in the running sum.
 */
export function toUnits(value: string): number | null {
  const m = /^(\d{1,14})(?:\.(\d{1,3}))?$/.exec(value.trim());
  if (m === null) return null;
  return Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0"));
}

/** Ledger units as amount text: two places for a whole cent, three otherwise (the server's rule). */
export function fromUnits(units: number): string {
  return unitsText(BigInt(Math.trunc(units)));
}

/**
 * What a split in progress records: the cash it accounts for (the amounts less the fee on money in,
 * plus it on money out) and what of the line that leaves. The server decides; this is the running
 * figure a person sees while typing, computed the same way.
 */
export function splitArithmetic(
  inbound: boolean,
  remaining: string,
  amounts: readonly string[],
  fee: string,
): { readonly valid: boolean; readonly net: number; readonly left: number } {
  const r = toUnits(remaining) ?? 0;
  const parsed = amounts.map(toUnits);
  const f = fee.trim() === "" ? 0 : toUnits(fee);
  if (f === null || parsed.some((a) => a === null || a <= 0))
    return { valid: false, net: 0, left: r };
  const gross = (parsed as number[]).reduce((s, a) => s + a, 0);
  const net = inbound ? gross - f : gross + f;
  return { valid: parsed.length > 0 && net > 0, net, left: r - net };
}

export function matchLine(
  lineId: string,
  candidate: Pick<MatchCandidate, "documentType" | "documentId">,
): Promise<MatchResult> {
  return call("POST", `/api/v1/bank-statements/lines/${encodeURIComponent(lineId)}/match`, {
    documentType: candidate.documentType,
    documentId: candidate.documentId,
  });
}

/** Guess the format from a file's name and first bytes; the person can still change it. */
export function guessFormat(fileName: string, head: string): BankStatementFormat {
  if (/BkToCstmrStmt/.test(head) || /\.xml$/i.test(fileName)) return "camt053";
  if (/^\s*(\{1:|:20:)/m.test(head) || /\.(sta|mt940|940)$/i.test(fileName)) return "mt940";
  return "csv";
}
