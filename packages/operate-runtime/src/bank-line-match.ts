import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { parseDecimal } from "./decimal.js";
import { drainList } from "./list-drain.js";
import {
  PAYMENT_DIRECTION,
  paymentDirectionOf,
  type WriteGuard,
  type WriteGuardInput,
} from "./write-guards.js";

/**
 * A payment that records a bank statement line says what the bank said (ADR-0504, ADR-0505).
 *
 * A `BankStatementLine` is a fact imported from the bank: money in is a positive amount, money out a
 * negative one. The `Payment`s naming one through `bank_statement_line_id` are the books' record of
 * that movement, so between them they may move no more than it: the same currency, the direction the
 * sign gives (inbound for money in), and **net cash** adding up to at most the line's amount without
 * its sign. A line can be recorded by several payments (one transfer settling three invoices) and in
 * part (a line not yet fully explained); what it can never be is recorded twice over, which would mark
 * the line reconciled while the ledger says more money moved than the bank did — a wrong figure that
 * balances (ADR-0378), which no other check can see.
 *
 * Net cash is the payment's `amount` less its `fee_amount` for money in (the bank kept the fee from
 * what the customer sent) and plus it for money out (the bank charged the fee on top of what the
 * supplier received). The amount is what settles the document; the fee is posted to bank charges by
 * the settlement posting, and the cash line is the net — so a fee-netted transfer clears its whole
 * invoice and the cash account moves by exactly what the statement says.
 *
 * The line itself is held still once imported: its account, id, date, amount and currency are what
 * the bank reported and what a matched payment was checked against, so changing them afterwards
 * would leave the payment agreeing with a line that no longer exists. Its description and reference
 * stay editable by whoever may update a line, since a bank's narrative is sometimes wrong and nothing
 * was checked against it.
 */

export const BANK_LINE_ENTITY = "BankStatementLine";
export const BANK_LINE_REF_FIELD = "bank_statement_line_id";
/** The bank's fee carried by a payment: deducted from what arrived, or charged on top of what left. */
export const PAYMENT_FEE_FIELD = "fee_amount";
const PAYMENT_ENTITY = "Payment";

/**
 * The payment states that hold part of a line. A draft or pending payment holds its share as firmly
 * as a completed one, so two people splitting one line cannot both claim the same money while either
 * is still being approved; a failed or refunded payment moved nothing and releases it.
 */
export const BANK_LINE_HOLDING_STATES = ["draft", "pending", "completed"] as const;

/** Most payments naming one line that are summed before refusing rather than deciding from part of them. */
export const BANK_LINE_PAYMENT_CEILING = 1_000;

/**
 * Whether the served `Payment` has the fee field the guard and the posting read — over the resolved
 * field set, so a field a trait contributes counts as the served table has it.
 */
export function paymentFeeWired(manifest: Manifest): boolean {
  return paymentHasField(manifest, PAYMENT_FEE_FIELD);
}

function paymentHasField(manifest: Manifest, field: string): boolean {
  const payment = (manifest.entities ?? []).find((e) => e.name === PAYMENT_ENTITY);
  return (
    payment !== undefined && resolvedFields(payment, manifest.traits ?? []).some((f) => f.name === field)
  );
}

/**
 * A payment's net cash in units of 1/100: `amount − fee` inbound, `amount + fee` outbound. `null`
 * when the amount or the fee cannot be read, or the fee is negative or (inbound) not less than the
 * amount — a payment whose bank kept everything moved no cash and settles nothing a person could see.
 */
export function paymentNetCents(payment: Readonly<Record<string, unknown>>): bigint | null {
  const amount = cents(payment["amount"]);
  if (amount === null || amount <= 0n) return null;
  const rawFee = payment[PAYMENT_FEE_FIELD];
  const fee = rawFee === undefined || rawFee === null || rawFee === "" ? 0n : cents(rawFee);
  if (fee === null || fee < 0n) return null;
  const inbound = paymentDirectionOf(payment, PAYMENT_DIRECTION) === "inbound";
  if (inbound && fee >= amount) return null;
  return inbound ? amount - fee : amount + fee;
}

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
  return (
    (manifest.entities ?? []).some((e) => e.name === BANK_LINE_ENTITY) &&
    paymentHasField(manifest, BANK_LINE_REF_FIELD)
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

function renderCents(c: bigint): string {
  const neg = c < 0n;
  const abs = neg ? -c : c;
  return `${neg ? "-" : ""}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, "0")}`;
}

function holds(payment: Readonly<Record<string, unknown>>): boolean {
  const state = payment["state"];
  // A payment with no state yet is being created, and the create's own default is `draft`.
  return (
    state === undefined ||
    state === null ||
    (BANK_LINE_HOLDING_STATES as readonly unknown[]).includes(state)
  );
}

/**
 * The payment side: a write that names a line and holds part of it, when it is new or moves the line,
 * the money, the direction or the state (a failed payment brought back would claim its share again).
 */
export function bankLineMatchGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== PAYMENT_ENTITY) return null;
    if (input.operation === "delete") return null;
    const lineId = input.after[BANK_LINE_REF_FIELD];
    if (typeof lineId !== "string" || lineId.length === 0) return null;
    if (!holds(input.after)) return null;
    if (
      input.operation !== "create" &&
      !changed(input, [BANK_LINE_REF_FIELD, "amount", PAYMENT_FEE_FIELD, "currency", "direction"]) &&
      (input.before === null || holds(input.before))
    ) {
      return null;
    }
    // Locked, so two payments splitting one line are decided one after the other: each sums the
    // others' shares with the line held, and the second sees the first (ADR-0505). Outside a
    // transaction there is nothing to hold the lock for, and the store takes none.
    const line = await input.store.getLocked(input.tenantId, BANK_LINE_ENTITY, lineId, "exclusive");
    if (line === null) {
      return {
        status: 422,
        error: "bank_line_unknown",
        detail: "the bank statement line this payment names does not exist",
      };
    }
    const lineCents = cents(line["amount"]);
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
    const net = paymentNetCents(input.after);
    if (net === null) {
      return mismatch(
        "the payment moves no cash a statement line could record: its amount must be positive, and a fee must be zero or more and, on money in, less than the amount",
      );
    }
    const magnitude = inbound ? lineCents : -lineCents;
    let others = 0n;
    const outcome = await drainList(
      input.store,
      input.tenantId,
      PAYMENT_ENTITY,
      { sort: [], filters: [{ field: BANK_LINE_REF_FIELD, op: "eq", value: lineId }] },
      { ceiling: BANK_LINE_PAYMENT_CEILING },
      (rows) => {
        for (const p of rows) {
          if (p[BANK_LINE_REF_FIELD] !== lineId) continue;
          if (input.id !== null && p["id"] === input.id) continue;
          if (!holds(p)) continue;
          others += paymentNetCents(p) ?? 0n;
        }
      },
    );
    if (!outcome.complete) {
      return {
        status: 422,
        error: "read_ceiling_exceeded",
        detail: `more than ${BANK_LINE_PAYMENT_CEILING.toString()} payments name this bank statement line; it cannot be decided from part of them`,
      };
    }
    if (others + net > magnitude) {
      const free = magnitude - others;
      return {
        status: 422,
        error: "bank_line_overallocated",
        detail:
          `the bank statement line is ${renderCents(magnitude)}, other payments already record ${renderCents(others)} of it, ` +
          `and this one would record ${renderCents(net)}; at most ${renderCents(free < 0n ? 0n : free)} of the line is left`,
      };
    }
    return null;
  };
}

/**
 * A fee is a positive amount the bank took, and on money in it is less than what the customer sent.
 * Checked on every payment, whether or not it names a line, because the settlement posting reads it
 * either way and a negative fee would post a negative bank charge (ADR-0505).
 */
export function paymentFeeGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== PAYMENT_ENTITY) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    if (input.operation === "update" && !changed(input, [PAYMENT_FEE_FIELD, "amount", "direction"]))
      return null;
    const raw = input.after[PAYMENT_FEE_FIELD];
    if (raw === undefined || raw === null || raw === "") return null;
    const fee = cents(raw);
    if (fee === null || fee < 0n) {
      return {
        status: 422,
        error: "payment_fee_invalid",
        detail: "a payment's fee_amount is the bank's charge: zero or more, to the cent",
      };
    }
    const amount = cents(input.after["amount"]);
    const inbound = paymentDirectionOf(input.after, PAYMENT_DIRECTION) === "inbound";
    if (inbound && amount !== null && fee >= amount) {
      return {
        status: 422,
        error: "payment_fee_invalid",
        detail:
          "on money in the fee is what the bank kept from the amount the customer sent, so it must be less than the amount",
      };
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

// ---- the bank account's own ledger account (ADR-0506) -------------------------------------------

export const BANK_ACCOUNT_ENTITY = "BankAccount";
/** The `BankAccount` field naming the `LedgerAccount` its cash is posted to. */
export const BANK_ACCOUNT_LEDGER_FIELD = "ledger_account_id";
/** The `BankStatementLine` field naming the bank account it was imported into. */
export const BANK_LINE_ACCOUNT_FIELD = "bank_account_id";
const LEDGER_ACCOUNT_ENTITY = "LedgerAccount";

/**
 * Why a ledger account cannot hold a bank account's cash, or null when it can: it must be an asset,
 * active, and postable. Cash posted to a revenue account would read as income, to an archived one
 * as a balance nobody looks at, and to a header account as a posting the chart says cannot exist.
 * One predicate for the bank account's write guard and the settlement posting, so the account a
 * person was allowed to choose is the account the posting accepts.
 */
export function cashLedgerAccountUnusable(account: Readonly<Record<string, unknown>>): string | null {
  const code = String(account["account_code"] ?? account["id"] ?? "");
  if (account["account_type"] !== "asset") {
    return `ledger account ${code} is ${String(account["account_type"] ?? "untyped")}, and a bank account's cash is an asset`;
  }
  if (account["status"] === "archived") return `ledger account ${code} is archived`;
  if (account["is_postable"] === false) return `ledger account ${code} is not postable`;
  return null;
}

/** A bank account may name a ledger account only one its cash can be posted to. */
export function bankAccountLedgerGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== BANK_ACCOUNT_ENTITY) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const ledgerId = input.after[BANK_ACCOUNT_LEDGER_FIELD];
    if (typeof ledgerId !== "string" || ledgerId.length === 0) return null;
    if (input.operation === "update" && !changed(input, [BANK_ACCOUNT_LEDGER_FIELD])) return null;
    const account = await input.store.get(input.tenantId, LEDGER_ACCOUNT_ENTITY, ledgerId);
    // A ledger account that does not exist is the reference check's to refuse, by name.
    if (account === null) return null;
    const why = cashLedgerAccountUnusable(account);
    if (why === null) return null;
    return {
      status: 422,
      error: "bank_account_ledger_unusable",
      detail: `${why}; choose an active, postable asset account for this bank account's cash`,
    };
  };
}
