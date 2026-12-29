import { parseCsv } from "@crossengin/migration";
import { isoMinorUnits } from "@crossengin/operate-runtime";

import type { PaymentGatewayEnvironment } from "./payment-gateway.js";

/**
 * Adyen as a company's payment gateway (ADR-0622), read by `erp-core-payment-gateway-sync` beside
 * Stripe.
 *
 * **Why the settlement details report, and not webhooks or a payments API.** Stripe's sync pulls: it
 * lists the company's charges since a watermark, using a key the company scoped to reading. Adyen has
 * no list-payments endpoint; what it publishes for a merchant to pull is the **settlement details
 * report**, one CSV per settlement batch, at
 * `/reports/download/MerchantAccount/{merchantAccount}/settlement_detail_report_batch_{n}.csv` on the
 * Customer Area host, downloaded with a report user's API key in `x-API-key`. Each row is one
 * money movement in the batch: `Settled` (a payment's capture reaching the merchant), `Refunded`, a
 * chargeback, fees and the payout. That is the Stripe sync's shape — pull, a cursor that only moves
 * forward, settled money only — so the job reads it the same way: the batch number is the cursor, a
 * `Settled` row naming an invoice becomes a Payment, and a `Refunded` row reverses it.
 *
 * Webhooks (Adyen's notifications) were the alternative and are pushed: they would need a public
 * endpoint per company, its own HMAC key, and a delivery queue, and they report authorisations and
 * captures rather than settlement. The report is what the company's books and its bank payout agree
 * with.
 *
 * Written from Adyen's public documentation of the report's columns and download URL. **Nothing here
 * has been run against Adyen**; it was verified against a local stand-in serving the documented
 * file. A column this binary needs and the file does not carry refuses the whole batch by name.
 */

/** Where `operate-server payment-gateway connect --provider adyen` reads the report user's API key. */
export const ADYEN_REPORT_API_KEY_VAR = "ADYEN_REPORT_API_KEY";
/** A stand-in for the Customer Area host, for tests; https, or http on a loopback host. */
export const ADYEN_REPORTS_BASE_URL_VAR = "ADYEN_REPORTS_BASE_URL";

const ADYEN_BASE: Readonly<Record<PaymentGatewayEnvironment, string>> = Object.freeze({
  test: "https://ca-test.adyen.com",
  live: "https://ca-live.adyen.com",
});

/** How many batches one run downloads before stopping; the next run carries on from the cursor. */
export const ADYEN_BATCHES_PER_RUN = 10;

const MERCHANT_ACCOUNT = /^[A-Za-z0-9_.-]{1,80}$/;
/**
 * An Adyen API key is long and opaque, and its last segment carries punctuation, so this checks only
 * that it is printable ASCII with no space (it travels in a header) and of a plausible length.
 */
const ADYEN_API_KEY = /^[\x21-\x7e]{32,512}$/;

/** What is sealed for an Adyen connection: the report user's API key and the merchant account. */
export interface AdyenCredentials {
  readonly apiKey: string;
  readonly merchantAccount: string;
}

export function checkAdyenCredentials(
  apiKey: string,
  merchantAccount: string,
):
  | { readonly ok: true; readonly hint: string }
  | { readonly ok: false; readonly reason: "not_an_api_key" | "merchant_account_invalid" } {
  if (!ADYEN_API_KEY.test(apiKey)) return { ok: false, reason: "not_an_api_key" };
  if (!MERCHANT_ACCOUNT.test(merchantAccount))
    return { ok: false, reason: "merchant_account_invalid" };
  const alnum = apiKey.replace(/[^A-Za-z0-9]/g, "");
  return { ok: true, hint: alnum.slice(-4) };
}

/** The credentials as one string, so the existing per-tenant seal covers both halves. */
export function encodeAdyenCredentials(c: AdyenCredentials): string {
  return JSON.stringify({ apiKey: c.apiKey, merchantAccount: c.merchantAccount });
}

export function decodeAdyenCredentials(opened: string): AdyenCredentials | null {
  try {
    const o = JSON.parse(opened) as Record<string, unknown>;
    if (typeof o["apiKey"] === "string" && typeof o["merchantAccount"] === "string")
      return { apiKey: o["apiKey"], merchantAccount: o["merchantAccount"] };
  } catch {
    /* fall through */
  }
  return null;
}

export class AdyenUnavailable extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "AdyenUnavailable";
  }
}

/** One row of a settlement batch this sync acts on, or counts. */
export type AdyenSettlementRow =
  | {
      readonly kind: "settled";
      readonly pspReference: string;
      readonly merchantReference: string;
      readonly currency: string;
      /** The gross amount at the currency's minor unit, as a decimal string. */
      readonly amount: string;
      /** Adyen's fees on the row when they are in the same currency; null otherwise. */
      readonly fee: string | null;
    }
  | {
      readonly kind: "refunded";
      readonly pspReference: string;
      /** The refund's own reference: one per refund, so a refund is applied once. */
      readonly modificationReference: string;
      readonly currency: string;
      readonly amount: string;
    }
  /**
   * A chargeback taking a payment's money (`Chargeback`, or `SecondChargeback` after a reversal):
   * ADR-0630. Applied to the payment its PSP reference was recorded as, by state, keyed by its own
   * modification reference, and its fees booked to bank charges.
   */
  | {
      readonly kind: "chargeback";
      readonly second: boolean;
      readonly pspReference: string;
      readonly modificationReference: string;
      readonly currency: string;
      readonly amount: string;
      /** Adyen's fees on the row in its currency (possibly zero); null when in another currency. */
      readonly fee: string | null;
      /** The `Dispute Reference` column (ADR-0639), shared by every stage of one dispute; null when absent. */
      readonly disputeReference: string | null;
    }
  /** A chargeback reversed in the merchant's favour (`ChargebackReversed`): the money came back. */
  | {
      readonly kind: "chargeback_reversed";
      readonly pspReference: string;
      readonly modificationReference: string;
      readonly currency: string;
      readonly amount: string;
      /** The `Dispute Reference` column (ADR-0639): which chargeback this reverses; null when absent. */
      readonly disputeReference: string | null;
    }
  /**
   * The batch's payout to the merchant's bank (`MerchantPayout`, ADR-0649): the rows of a batch that
   * carries one were paid out to the bank with it. Only its presence is read.
   */
  | { readonly kind: "payout" }
  /**
   * A balance carried between batches (`Balancetransfer`, ADR-0658): when a batch's net is below the
   * payout threshold, Adyen moves it to the next batch rather than paying it out. The report says
   * which in the {@link ADYEN_MODIFICATION_MERCHANT_REFERENCE_COLUMN} column — "Balancetransfer to
   * batch 124" in the batch that carried its balance forward, "Balancetransfer from batch 123" in the
   * batch that received it. Read only from that column; a row without it is `other`.
   */
  | {
      readonly kind: "balance_transfer";
      readonly direction: "to" | "from";
      readonly batch: number;
    }
  | { readonly kind: "other"; readonly type: string };

/** The settlement row type for a balance carried between batches (ADR-0658). */
export const ADYEN_BALANCE_TRANSFER_TYPE = "Balancetransfer";

/**
 * An optional settlement report column (ADR-0658): for a `Balancetransfer` row, Adyen writes which
 * batch the balance went to or came from here. Never required, because the default report may not
 * carry it; without it a balance transfer cannot be followed and is counted as unread.
 */
export const ADYEN_MODIFICATION_MERCHANT_REFERENCE_COLUMN = "Modification Merchant Reference";

const BALANCE_TRANSFER_TEXT = /^Balancetransfer (to|from) batch ([0-9]{1,10})$/i;

/** A `Balancetransfer` row's direction and batch, from the text Adyen writes, or null when unreadable. */
export function parseAdyenBalanceTransfer(
  text: string,
): { readonly direction: "to" | "from"; readonly batch: number } | null {
  const m = BALANCE_TRANSFER_TEXT.exec(text.trim());
  if (m === null) return null;
  const batch = Number(m[2]);
  if (!Number.isSafeInteger(batch) || batch < 1) return null;
  return { direction: m[1]!.toLowerCase() === "to" ? "to" : "from", batch };
}

/** The settlement row type that pays a batch out to the merchant's bank account (ADR-0649). */
export const ADYEN_PAYOUT_TYPE = "MerchantPayout";

/** The settlement row types that are chargebacks (ADR-0630), and what each one does to the money. */
export const ADYEN_CHARGEBACK_TYPES: Readonly<
  Record<string, "chargeback" | "second_chargeback" | "chargeback_reversed">
> = Object.freeze({
  Chargeback: "chargeback",
  SecondChargeback: "second_chargeback",
  ChargebackReversed: "chargeback_reversed",
});

export interface AdyenSettlementBatch {
  readonly batch: number;
  readonly rows: readonly AdyenSettlementRow[];
}

export type AdyenFetch = (
  url: string,
  init: { method: string; headers: Record<string, string> },
) => Promise<{ readonly ok: boolean; readonly status: number; text(): Promise<string> }>;

export interface AdyenReportReader {
  /** The batch's rows, or null when Adyen has not generated that batch yet (404). */
  batch(
    credentials: AdyenCredentials,
    environment: PaymentGatewayEnvironment,
    batch: number,
  ): Promise<AdyenSettlementBatch | null>;
}

export function buildAdyenReportReader(opts: {
  readonly fetch: AdyenFetch;
  /** A stand-in host for both environments; null for Adyen's own. */
  readonly baseUrl?: string | null;
}): AdyenReportReader {
  return {
    async batch(credentials, environment, batch) {
      const base = (opts.baseUrl ?? ADYEN_BASE[environment]).replace(/\/+$/, "");
      const url =
        `${base}/reports/download/MerchantAccount/${encodeURIComponent(credentials.merchantAccount)}` +
        `/settlement_detail_report_batch_${batch.toString()}.csv`;
      let res: Awaited<ReturnType<AdyenFetch>>;
      try {
        res = await opts.fetch(url, {
          method: "GET",
          headers: { "x-API-key": credentials.apiKey, accept: "text/csv" },
        });
      } catch {
        throw new AdyenUnavailable("Adyen could not be reached", true);
      }
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        throw new AdyenUnavailable(
          `Adyen refused the report user's key (${res.status.toString()}): it may be revoked, or lack the report download role`,
          false,
        );
      }
      if (res.status === 429 || res.status >= 500)
        throw new AdyenUnavailable(`Adyen answered ${res.status.toString()}`, true);
      if (!res.ok) throw new AdyenUnavailable(`Adyen answered ${res.status.toString()}`, false);
      const parsed = parseAdyenSettlementReport(
        await res.text(),
        credentials.merchantAccount,
        batch,
      );
      if (!parsed.ok) throw new AdyenUnavailable(parsed.detail, false);
      return { batch, rows: parsed.rows };
    },
  };
}

/** The columns this sync reads, as the report names them. */
export const ADYEN_REQUIRED_COLUMNS = [
  "Merchant Account",
  "Psp Reference",
  "Merchant Reference",
  "Type",
  "Modification Reference",
  "Gross Currency",
  "Gross Debit (GC)",
  "Gross Credit (GC)",
  "Net Currency",
  "Commission (NC)",
  "Markup (NC)",
  "Scheme Fees (NC)",
  "Interchange (NC)",
  "Batch Number",
] as const;

const FEE_COLUMNS = ["Commission (NC)", "Markup (NC)", "Scheme Fees (NC)", "Interchange (NC)"];

/**
 * An optional column a merchant adds through the report's column configuration (ADR-0639): Adyen's
 * own 16-character reference for a dispute. Every stage of one dispute carries the same one (Adyen's
 * dispute webhooks say so of their `pspReference`), so a `ChargebackReversed` row names the chargeback
 * it reverses by it. Read when present; never required, because the default report does not carry it.
 */
export const ADYEN_DISPUTE_REFERENCE_COLUMN = "Dispute Reference";

/**
 * An amount cell at the currency's ISO minor unit, or null when it is not a plain non-negative
 * decimal or is finer than the currency — refused, never rounded (ADR-0528). Empty is zero.
 */
export function adyenAmount(cell: string, currency: string): bigint | null {
  const places = isoMinorUnits(currency);
  if (places === null) return null;
  const t = cell.trim();
  if (t === "") return 0n;
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(t);
  if (m === null) return null;
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > places) return null;
  return BigInt(m[1]!) * 10n ** BigInt(places) + BigInt(frac.padEnd(places, "0") || "0");
}

function renderMinor(u: bigint, currency: string): string {
  const places = isoMinorUnits(currency) ?? 2;
  const text = u.toString().padStart(places + 1, "0");
  return places === 0 ? text : `${text.slice(0, -places)}.${text.slice(-places)}`;
}

export type AdyenReportParse =
  | { readonly ok: true; readonly rows: readonly AdyenSettlementRow[] }
  | { readonly ok: false; readonly detail: string };

/**
 * Reads one settlement details report. Strict, like the bank statement import: a missing column, a
 * row for another merchant account or batch, or an amount this binary cannot read refuses the whole
 * batch, because acting on part of a batch and then moving the cursor past it would lose the rest.
 * The detail names the row and the column, never a value.
 */
export function parseAdyenSettlementReport(
  text: string,
  merchantAccount: string,
  batch: number,
): AdyenReportParse {
  const csv = parseCsv(text, {
    maxBytes: 20_000_000,
    maxRows: 200_000,
    maxColumns: 200,
    maxCellChars: 2_000,
  });
  if (!csv.ok)
    return { ok: false, detail: `the settlement report could not be read: ${csv.refusal}` };
  const col = new Map(csv.headers.map((h, i) => [h.trim(), i]));
  const missing = ADYEN_REQUIRED_COLUMNS.filter((c) => !col.has(c));
  if (missing.length > 0)
    return {
      ok: false,
      detail: `the settlement report lacks the column(s) ${missing.join(", ")}`,
    };
  const cell = (cells: readonly string[], name: string): string =>
    (cells[col.get(name)!] ?? "").trim();
  const rows: AdyenSettlementRow[] = [];
  for (const r of csv.rows) {
    const where = `row ${r.rowNumber.toString()}`;
    if (cell(r.cells, "Merchant Account") !== merchantAccount)
      return { ok: false, detail: `${where} is for another merchant account` };
    const rowBatch = cell(r.cells, "Batch Number");
    if (rowBatch !== "" && rowBatch !== batch.toString())
      return { ok: false, detail: `${where} names another batch` };
    const type = cell(r.cells, "Type");
    const chargeback = ADYEN_CHARGEBACK_TYPES[type];
    if (type === ADYEN_PAYOUT_TYPE) {
      rows.push({ kind: "payout" });
      continue;
    }
    if (type === ADYEN_BALANCE_TRANSFER_TYPE) {
      const at = col.get(ADYEN_MODIFICATION_MERCHANT_REFERENCE_COLUMN);
      const transfer = at === undefined ? null : parseAdyenBalanceTransfer(r.cells[at] ?? "");
      if (transfer === null) rows.push({ kind: "other", type });
      else rows.push({ kind: "balance_transfer", ...transfer });
      continue;
    }
    if (type !== "Settled" && type !== "Refunded" && chargeback === undefined) {
      rows.push({ kind: "other", type: type === "" ? "(blank)" : type.slice(0, 40) });
      continue;
    }
    const psp = cell(r.cells, "Psp Reference");
    if (!/^[A-Za-z0-9]{1,32}$/.test(psp)) return { ok: false, detail: `${where}: Psp Reference` };
    const currency = cell(r.cells, "Gross Currency").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency) || isoMinorUnits(currency) === null)
      return { ok: false, detail: `${where}: Gross Currency` };
    // Adyen's fees on the row when they are in the gross currency; null otherwise.
    const rowFee = (): bigint | null => {
      if (cell(r.cells, "Net Currency").toUpperCase() !== currency) return null;
      let fee = 0n;
      for (const c of FEE_COLUMNS) {
        const f = adyenAmount(cell(r.cells, c), currency);
        if (f === null) return null;
        fee += f;
      }
      return fee;
    };
    if (chargeback !== undefined) {
      const modification = cell(r.cells, "Modification Reference");
      if (!/^[A-Za-z0-9]{1,32}$/.test(modification))
        return { ok: false, detail: `${where}: Modification Reference` };
      const disputeCell = col.has(ADYEN_DISPUTE_REFERENCE_COLUMN)
        ? cell(r.cells, ADYEN_DISPUTE_REFERENCE_COLUMN)
        : "";
      if (disputeCell !== "" && !/^[A-Za-z0-9]{1,32}$/.test(disputeCell))
        return { ok: false, detail: `${where}: ${ADYEN_DISPUTE_REFERENCE_COLUMN}` };
      const disputeReference = disputeCell === "" ? null : disputeCell;
      const column = chargeback === "chargeback_reversed" ? "Gross Credit (GC)" : "Gross Debit (GC)";
      const gross = adyenAmount(cell(r.cells, column), currency);
      if (gross === null || gross <= 0n) return { ok: false, detail: `${where}: ${column}` };
      if (chargeback === "chargeback_reversed") {
        rows.push({
          kind: "chargeback_reversed",
          pspReference: psp,
          modificationReference: modification,
          currency,
          amount: renderMinor(gross, currency),
          disputeReference,
        });
      } else {
        const fee = rowFee();
        rows.push({
          kind: "chargeback",
          second: chargeback === "second_chargeback",
          pspReference: psp,
          modificationReference: modification,
          currency,
          amount: renderMinor(gross, currency),
          // Zero is kept as zero: null means the fee is in another currency and is not booked here.
          fee: fee === null ? null : renderMinor(fee, currency),
          disputeReference,
        });
      }
      continue;
    }
    if (type === "Settled") {
      const gross = adyenAmount(cell(r.cells, "Gross Credit (GC)"), currency);
      if (gross === null || gross <= 0n)
        return { ok: false, detail: `${where}: Gross Credit (GC)` };
      const fee = rowFee();
      rows.push({
        kind: "settled",
        pspReference: psp,
        merchantReference: cell(r.cells, "Merchant Reference").slice(0, 80),
        currency,
        amount: renderMinor(gross, currency),
        fee: fee === null || fee === 0n ? null : renderMinor(fee, currency),
      });
    } else {
      const modification = cell(r.cells, "Modification Reference");
      if (!/^[A-Za-z0-9]{1,32}$/.test(modification))
        return { ok: false, detail: `${where}: Modification Reference` };
      const debit = adyenAmount(cell(r.cells, "Gross Debit (GC)"), currency);
      if (debit === null || debit <= 0n) return { ok: false, detail: `${where}: Gross Debit (GC)` };
      rows.push({
        kind: "refunded",
        pspReference: psp,
        modificationReference: modification,
        currency,
        amount: renderMinor(debit, currency),
      });
    }
  }
  return { ok: true, rows };
}
