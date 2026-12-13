// The bank statements page's contract with `/v1/bank-statements` (ADR-0504). Every call reads and
// writes as the signed-in person on the server, so what they may import and match is the server's
// answer; this module holds no copy of the rule.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const BANK_STATEMENT_FORMATS = ["camt053", "mt940", "csv"] as const;
export type BankStatementFormat = (typeof BANK_STATEMENT_FORMATS)[number];

export const BANK_FORMAT_LABEL: Readonly<Record<BankStatementFormat, string>> = {
  camt053: "CAMT.053 (ISO 20022 XML)",
  mt940: "MT940 (SWIFT text)",
  csv: "CSV (date, amount, description…)",
};

export interface BankAccount {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
}

export interface BankLine {
  readonly id: string;
  readonly booking_date: string;
  readonly amount: string;
  readonly currency: string;
  readonly description?: string | null;
  readonly reference?: string | null;
  readonly counterparty?: string | null;
  readonly matchedPayment: {
    readonly id: string;
    readonly paymentNumber: string | null;
    readonly state: string | null;
  } | null;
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

export interface MatchResult {
  readonly paymentId: string;
  readonly state: string;
  readonly stoppedAt?: string;
  readonly refusal?: { readonly code: string; readonly detail: string | null };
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
  readonly totals: { readonly lines: number; readonly matched: number };
}> {
  const q = new URLSearchParams({ bankAccountId, status });
  return call("GET", `/api/v1/bank-statements/reconciliation?${q.toString()}`);
}

export async function matchCandidates(lineId: string): Promise<readonly MatchCandidate[]> {
  return (
    await call<{ candidates: MatchCandidate[] }>(
      "GET",
      `/api/v1/bank-statements/lines/${encodeURIComponent(lineId)}/candidates`,
    )
  ).candidates;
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
