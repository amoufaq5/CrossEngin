import type { Manifest } from "@crossengin/kernel/manifest";

import { parseDecimal } from "./decimal.js";
import {
  PAYMENT_DIRECTION,
  paymentDirectionOf,
  type WriteGuard,
  type WriteGuardInput,
} from "./write-guards.js";

/**
 * A payment that records a bank statement line says what the bank said (ADR-0504).
 *
 * A `BankStatementLine` is a fact imported from the bank: money in is a positive amount, money out a
 * negative one. A `Payment` naming one through `bank_statement_line_id` is the books' record of that
 * movement, so it must move the same money: the same currency, the line's amount without its sign,
 * and the direction the sign gives (inbound for money in). A payment that disagrees would mark the
 * line reconciled while the ledger says something else — a wrong figure that balances (ADR-0378),
 * which no other check can see.
 *
 * The line itself is held still once imported: its account, id, date, amount and currency are what
 * the bank reported and what a matched payment was checked against, so changing them afterwards
 * would leave the payment agreeing with a line that no longer exists. Its description and reference
 * stay editable by whoever may update a line, since a bank's narrative is sometimes wrong and nothing
 * was checked against it.
 */

export const BANK_LINE_ENTITY = "BankStatementLine";
export const BANK_LINE_REF_FIELD = "bank_statement_line_id";
const PAYMENT_ENTITY = "Payment";

/** The line's fields a matched payment was checked against, fixed once the line exists. */
export const BANK_LINE_FIXED_FIELDS = [
  "bank_account_id",
  "external_id",
  "booking_date",
  "amount",
  "currency",
] as const;

/** Whether the manifest declares the two entities and the reference the guards read. */
export function bankLineMatchWired(manifest: Manifest): boolean {
  const entities = manifest.entities ?? [];
  const payment = entities.find((e) => e.name === PAYMENT_ENTITY);
  return (
    entities.some((e) => e.name === BANK_LINE_ENTITY) &&
    payment !== undefined &&
    payment.fields.some((f) => f.name === BANK_LINE_REF_FIELD)
  );
}

function cents(value: unknown): bigint | null {
  const d = parseDecimal(value);
  if (d === null) return null;
  let u = d.units;
  if (d.scale < 2) u *= 10n ** BigInt(2 - d.scale);
  else if (d.scale > 2) {
    const div = 10n ** BigInt(d.scale - 2);
    if (u % div !== 0n) return null;
    u /= div;
  }
  return d.negative ? -u : u;
}

function changed(input: WriteGuardInput, fields: readonly string[]): boolean {
  if (input.before === null) return true;
  return fields.some((f) => String(input.before?.[f] ?? "") !== String(input.after[f] ?? ""));
}

function mismatch(detail: string) {
  return { status: 422, error: "bank_line_mismatch", detail } as const;
}

/** The payment side: create, or an update changing the line, the amount, the currency or the direction. */
export function bankLineMatchGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== PAYMENT_ENTITY) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const lineId = input.after[BANK_LINE_REF_FIELD];
    if (typeof lineId !== "string" || lineId.length === 0) return null;
    if (
      input.operation === "update" &&
      !changed(input, [BANK_LINE_REF_FIELD, "amount", "currency", "direction"])
    ) {
      return null;
    }
    const line = await input.store.get(input.tenantId, BANK_LINE_ENTITY, lineId);
    if (line === null) {
      return {
        status: 422,
        error: "bank_line_unknown",
        detail: "the bank statement line this payment names does not exist",
      };
    }
    const lineCents = cents(line["amount"]);
    const paymentCents = cents(input.after["amount"]);
    if (lineCents === null || lineCents === 0n) {
      return mismatch("the bank statement line has no amount a payment can record");
    }
    const lineCurrency = String(line["currency"] ?? "").toUpperCase();
    const paymentCurrency = String(input.after["currency"] ?? "").toUpperCase();
    if (lineCurrency !== paymentCurrency) {
      return mismatch(
        `the bank statement line is in ${lineCurrency} and the payment in ${paymentCurrency}; a payment recording a line moves the line's currency`,
      );
    }
    const inbound = lineCents > 0n;
    const direction = paymentDirectionOf(input.after, PAYMENT_DIRECTION);
    if ((direction === "inbound") !== inbound) {
      return mismatch(
        `the bank statement line is money ${inbound ? "in" : "out"}, so a payment recording it is ${inbound ? "inbound" : "outbound"}`,
      );
    }
    const magnitude = inbound ? lineCents : -lineCents;
    if (paymentCents !== magnitude) {
      return mismatch(
        "the payment's amount is not the bank statement line's amount; a line is recorded by one payment for its whole amount",
      );
    }
    return null;
  };
}

/** The line side: what the bank reported is not edited after import. */
export function bankStatementLineFixedGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== BANK_LINE_ENTITY || input.operation !== "update") return null;
    const moved = BANK_LINE_FIXED_FIELDS.filter(
      (f) => String(input.before?.[f] ?? "") !== String(input.after[f] ?? ""),
    );
    if (moved.length === 0) return null;
    return {
      status: 409,
      error: "bank_line_fixed",
      detail:
        `${moved.join(", ")} of an imported bank statement line cannot change: they are what the bank reported. ` +
        "Delete the line and import the statement again if the import was wrong",
    };
  };
}
