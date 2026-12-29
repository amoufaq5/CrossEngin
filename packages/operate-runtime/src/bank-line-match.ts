import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { parseDecimal } from "./decimal.js";
import { moneyFinerThanLedger, moneyUnits, renderMoney } from "./money.js";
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
    payment !== undefined &&
    resolvedFields(payment, manifest.traits ?? []).some((f) => f.name === field)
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

/**
 * A money value in ledger units (thousandths, ADR-0528), or null when it is no decimal or names an
 * amount finer than the ledger holds — refused rather than rounded, as it was at two decimals.
 * The name is the module's history: these were cents until money was stored to three decimals.
 */
function cents(value: unknown): bigint | null {
  if (parseDecimal(value) === null || moneyFinerThanLedger(value)) return null;
  return moneyUnits(value);
}

function changed(input: WriteGuardInput, fields: readonly string[]): boolean {
  if (input.before === null) return true;
  return fields.some((f) => String(input.before?.[f] ?? "") !== String(input.after[f] ?? ""));
}

function mismatch(detail: string) {
  return { status: 422, error: "bank_line_mismatch", detail } as const;
}

function renderCents(c: bigint): string {
  return renderMoney(c);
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

// ---- shares of one payment across several lines (ADR-0508) ---------------------------------------

export const PAYMENT_BANK_LINE_ENTITY = "PaymentBankLine";
/** The share's reference to its payment. Its line is `BANK_LINE_REF_FIELD`, as on a payment. */
export const PAYMENT_BANK_LINE_PAYMENT_FIELD = "payment_id";

type Rec = Readonly<Record<string, unknown>>;

/** Whether the manifest declares `PaymentBankLine` with the two references and the amount the guards read. */
export function paymentBankLinesWired(manifest: Manifest): boolean {
  const share = (manifest.entities ?? []).find((e) => e.name === PAYMENT_BANK_LINE_ENTITY);
  if (share === undefined) return false;
  const names = new Set(resolvedFields(share, manifest.traits ?? []).map((f) => f.name));
  return (
    names.has(PAYMENT_BANK_LINE_PAYMENT_FIELD) &&
    names.has(BANK_LINE_REF_FIELD) &&
    names.has("amount")
  );
}

/** A share's cash in 1/100, or null when its amount is unreadable or not positive. */
export function shareCents(share: Rec): bigint | null {
  const c = cents(share["amount"]);
  return c === null || c <= 0n ? null : c;
}

/**
 * The cash a payment's own `bank_statement_line_id` holds: its net less what its shares hold. A
 * payment spread over several lines names them by shares; its reference, when set as well, holds the
 * rest. Null when the payment moves no readable cash.
 */
export function primaryShareCents(payment: Rec, sharesTotal: bigint): bigint | null {
  const net = paymentNetCents(payment);
  return net === null ? null : net - sharesTotal;
}

type Block = { readonly status: number; readonly error: string; readonly detail: string };

function ceiling(what: string): Block {
  return {
    status: 422,
    error: "read_ceiling_exceeded",
    detail: `more than ${BANK_LINE_PAYMENT_CEILING.toString()} ${what}; it cannot be decided from part of them`,
  };
}

/** Every share of one payment, or a refusal past the ceiling. */
export async function sharesOfPayment(
  store: WriteGuardInput["store"],
  tenantId: string,
  paymentId: string,
): Promise<Rec[] | Block> {
  const rows: Rec[] = [];
  const outcome = await drainList(
    store,
    tenantId,
    PAYMENT_BANK_LINE_ENTITY,
    { sort: [], filters: [{ field: PAYMENT_BANK_LINE_PAYMENT_FIELD, op: "eq", value: paymentId }] },
    { ceiling: BANK_LINE_PAYMENT_CEILING },
    (page) => {
      for (const r of page) if (r[PAYMENT_BANK_LINE_PAYMENT_FIELD] === paymentId) rows.push(r);
    },
  );
  return outcome.complete ? rows : ceiling("bank line shares belong to this payment");
}

function totalOf(shares: readonly Rec[]): bigint {
  return shares.reduce((sum, s) => sum + (shareCents(s) ?? 0n), 0n);
}

/**
 * What everything but the write being decided holds of a line: each holding payment naming it by
 * reference holds its net less its shares, and each share naming it whose payment holds holds its
 * amount. `exclude` leaves out the payment or the share being written, whose new figure the caller adds.
 */
async function lineHeldByOthers(
  input: WriteGuardInput,
  lineId: string,
  exclude: { readonly paymentId: string | null; readonly shareId: string | null },
  sharesWired: boolean,
): Promise<bigint | Block> {
  let held = 0n;
  const primaries: Rec[] = [];
  const byRef = await drainList(
    input.store,
    input.tenantId,
    PAYMENT_ENTITY,
    { sort: [], filters: [{ field: BANK_LINE_REF_FIELD, op: "eq", value: lineId }] },
    { ceiling: BANK_LINE_PAYMENT_CEILING },
    (page) => {
      for (const p of page) {
        if (p[BANK_LINE_REF_FIELD] !== lineId) continue;
        if (exclude.paymentId !== null && p["id"] === exclude.paymentId) continue;
        if (holds(p)) primaries.push(p);
      }
    },
  );
  if (!byRef.complete) return ceiling("payments name this bank statement line");
  for (const p of primaries) {
    let shares: readonly Rec[] = [];
    if (sharesWired) {
      const read = await sharesOfPayment(input.store, input.tenantId, String(p["id"]));
      if (!Array.isArray(read)) return read as Block;
      shares = read;
    }
    const own = primaryShareCents(p, totalOf(shares));
    if (own !== null && own > 0n) held += own;
  }
  if (!sharesWired) return held;
  const shares: Rec[] = [];
  const byShare = await drainList(
    input.store,
    input.tenantId,
    PAYMENT_BANK_LINE_ENTITY,
    { sort: [], filters: [{ field: BANK_LINE_REF_FIELD, op: "eq", value: lineId }] },
    { ceiling: BANK_LINE_PAYMENT_CEILING },
    (page) => {
      for (const s of page) {
        if (s[BANK_LINE_REF_FIELD] !== lineId) continue;
        if (exclude.shareId !== null && s["id"] === exclude.shareId) continue;
        if (exclude.paymentId !== null && s[PAYMENT_BANK_LINE_PAYMENT_FIELD] === exclude.paymentId)
          continue;
        shares.push(s);
      }
    },
  );
  if (!byShare.complete) return ceiling("bank line shares name this bank statement line");
  for (const s of shares) {
    const payment = await input.store.get(
      input.tenantId,
      PAYMENT_ENTITY,
      String(s[PAYMENT_BANK_LINE_PAYMENT_FIELD]),
    );
    if (payment !== null && holds(payment)) held += shareCents(s) ?? 0n;
  }
  return held;
}

/**
 * Whether a line can record `want` more of a payment's cash: it exists, it is in the payment's
 * currency and direction, and what everything else holds of it plus `want` is no more than it.
 * Locks the line first, so two writes claiming one line are decided one after the other (ADR-0505).
 */
async function lineAdmits(
  input: WriteGuardInput,
  lineId: string,
  payment: Rec,
  want: bigint,
  exclude: { readonly paymentId: string | null; readonly shareId: string | null },
  sharesWired: boolean,
): Promise<Block | null> {
  const line = await input.store.getLocked(input.tenantId, BANK_LINE_ENTITY, lineId, "exclusive");
  if (line === null) {
    return {
      status: 422,
      error: "bank_line_unknown",
      detail: "the bank statement line named does not exist",
    };
  }
  const lineCents = cents(line["amount"]);
  if (lineCents === null || lineCents === 0n) {
    return mismatch("the bank statement line has no amount a payment can record");
  }
  const lineCurrency = String(line["currency"] ?? "").toUpperCase();
  const paymentCurrency = String(payment["currency"] ?? "").toUpperCase();
  if (lineCurrency !== paymentCurrency) {
    return mismatch(
      `the bank statement line is in ${lineCurrency} and the payment in ${paymentCurrency}; a payment recording a line moves the line's currency`,
    );
  }
  const inbound = lineCents > 0n;
  if ((paymentDirectionOf(payment, PAYMENT_DIRECTION) === "inbound") !== inbound) {
    return mismatch(
      `the bank statement line is money ${inbound ? "in" : "out"}, so a payment recording it is ${inbound ? "inbound" : "outbound"}`,
    );
  }
  const magnitude = inbound ? lineCents : -lineCents;
  const others = await lineHeldByOthers(input, lineId, exclude, sharesWired);
  if (typeof others !== "bigint") return others;
  if (others + want > magnitude) {
    const free = magnitude - others;
    return {
      status: 422,
      error: "bank_line_overallocated",
      detail:
        `the bank statement line is ${renderCents(magnitude)}, other payments already record ${renderCents(others)} of it, ` +
        `and this one would record ${renderCents(want)}; at most ${renderCents(free < 0n ? 0n : free)} of the line is left`,
    };
  }
  return null;
}

function exceeds(detail: string): Block {
  return { status: 422, error: "payment_bank_lines_exceed_payment", detail };
}

export interface BankLineMatchOptions {
  /** Whether `PaymentBankLine` is served, so shares are counted (ADR-0508). */
  readonly sharesWired?: boolean;
}

/**
 * The payment side: a write that names a line, or a payment that has shares, when it is new or moves
 * the line, the money, the currency, the direction or the state (a failed payment brought back would
 * claim its shares again).
 */
export function bankLineMatchGuard(options: BankLineMatchOptions = {}): WriteGuard {
  const sharesWired = options.sharesWired === true;
  return async (input) => {
    if (input.entity !== PAYMENT_ENTITY) return null;
    if (input.operation === "delete") return null;
    if (!holds(input.after)) return null;
    const lineId = input.after[BANK_LINE_REF_FIELD];
    const hasLine = typeof lineId === "string" && lineId.length > 0;
    const revived = input.before !== null && !holds(input.before);
    const moved = changed(input, [
      BANK_LINE_REF_FIELD,
      "amount",
      PAYMENT_FEE_FIELD,
      "currency",
      "direction",
    ]);
    if (input.operation !== "create" && !moved && !revived) return null;
    let shares: Rec[] = [];
    if (sharesWired && input.operation !== "create" && input.id !== null) {
      // The payment before its lines: the share guard takes them in the same order.
      await input.store.getLocked(input.tenantId, PAYMENT_ENTITY, input.id, "exclusive");
      const read = await sharesOfPayment(input.store, input.tenantId, input.id);
      if (!Array.isArray(read)) return read as Block;
      shares = read;
    }
    if (!hasLine && shares.length === 0) return null;
    const net = paymentNetCents(input.after);
    if (net === null) {
      return mismatch(
        "the payment moves no cash a statement line could record: its amount must be positive, and a fee must be zero or more and, on money in, less than the amount",
      );
    }
    const sharesTotal = totalOf(shares);
    if (sharesTotal > net) {
      return exceeds(
        `this payment's bank line shares record ${renderCents(sharesTotal)} and it moves ${renderCents(net)} of cash; remove a share or keep the amount`,
      );
    }
    const checks: { lineId: string; want: bigint }[] = [];
    if (hasLine) {
      const own = net - sharesTotal;
      if (own <= 0n) {
        return exceeds(
          "this payment's shares already record all of its cash, so the bank statement line it names would record nothing; clear that line or remove a share",
        );
      }
      checks.push({ lineId: lineId as string, want: own });
    }
    const recheckShares =
      revived || changed(input, ["currency", "direction"]) || input.operation === "create";
    if (recheckShares) {
      for (const sh of shares)
        checks.push({ lineId: String(sh[BANK_LINE_REF_FIELD]), want: shareCents(sh) ?? 0n });
    }
    checks.sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
    for (const c of checks) {
      const refused = await lineAdmits(
        input,
        c.lineId,
        input.after,
        c.want,
        { paymentId: input.id, shareId: null },
        sharesWired,
      );
      if (refused !== null) return refused;
    }
    return null;
  };
}

const PAYMENT_FIXED_STATES: readonly unknown[] = ["completed", "refunded"];

/**
 * The share side (ADR-0508): a payment's share of a line names a payment that holds cash, a line other
 * than the one the payment names itself, and a positive amount; the payment's shares never record more
 * cash than it moved (less than it, when it names a line of its own that holds the rest), and the line
 * never records more than it is. A completed payment's shares may be added — that says where its money
 * already went, and the placement effect moves the cash — but not changed or removed, as the payment
 * itself cannot be.
 */
export function paymentBankLineGuard(): WriteGuard {
  const invalid = (detail: string): Block => ({
    status: 422,
    error: "payment_bank_line_invalid",
    detail,
  });
  const fixed = (state: unknown): Block => ({
    status: 422,
    error: "payment_bank_line_fixed",
    detail: `a ${String(state)} payment's bank line shares cannot be changed or removed; refund the payment if the money was returned`,
  });
  return async (input) => {
    if (input.entity !== PAYMENT_BANK_LINE_ENTITY) return null;
    const subject = input.operation === "delete" ? input.before : input.after;
    if (subject === null) return null;
    const paymentId = subject[PAYMENT_BANK_LINE_PAYMENT_FIELD];
    if (typeof paymentId !== "string" || paymentId.length === 0)
      return invalid("a share names the payment it is part of");
    if (
      input.operation === "update" &&
      changed(input, [PAYMENT_BANK_LINE_PAYMENT_FIELD, BANK_LINE_REF_FIELD])
    ) {
      return invalid("a share's payment and line cannot be changed; record a new share instead");
    }
    const payment = await input.store.getLocked(
      input.tenantId,
      PAYMENT_ENTITY,
      paymentId,
      "exclusive",
    );
    if (payment === null) return invalid("the payment this share names does not exist");
    const state = payment["state"];

    if (input.operation === "delete") {
      if (PAYMENT_FIXED_STATES.includes(state)) return fixed(state);
      // Removing a share gives its cash back to the line the payment names itself, if any.
      const primary = payment[BANK_LINE_REF_FIELD];
      if (!holds(payment) || typeof primary !== "string" || primary.length === 0) return null;
      const read = await sharesOfPayment(input.store, input.tenantId, paymentId);
      if (!Array.isArray(read)) return read as Block;
      const rest = read.filter((r) => r["id"] !== input.id);
      const own = primaryShareCents(payment, totalOf(rest));
      if (own === null) return null;
      return lineAdmits(input, primary, payment, own, { paymentId, shareId: null }, true);
    }

    if (input.operation === "update" && PAYMENT_FIXED_STATES.includes(state)) return fixed(state);
    if (!holds(payment)) {
      return invalid(
        `a ${String(state)} payment moved no money, so it cannot record a bank statement line`,
      );
    }
    const lineId = input.after[BANK_LINE_REF_FIELD];
    if (typeof lineId !== "string" || lineId.length === 0)
      return invalid("a share names the bank statement line it records");
    if (payment[BANK_LINE_REF_FIELD] === lineId) {
      return invalid(
        "the payment already names this line itself; a share records a different line",
      );
    }
    const amount = shareCents(input.after);
    if (amount === null)
      return invalid(
        "a share's amount is the cash this line records of the payment: positive, to the cent",
      );
    const net = paymentNetCents(payment);
    if (net === null) return mismatch("the payment moves no cash a statement line could record");
    const read = await sharesOfPayment(input.store, input.tenantId, paymentId);
    if (!Array.isArray(read)) return read as Block;
    const others = totalOf(read.filter((r) => r["id"] !== input.id));
    const primary = payment[BANK_LINE_REF_FIELD];
    const hasPrimary = typeof primary === "string" && primary.length > 0;
    if (others + amount > net || (hasPrimary && others + amount >= net)) {
      const free = net - others - (hasPrimary ? 1n : 0n);
      return exceeds(
        `the payment moves ${renderCents(net)} of cash, its other shares record ${renderCents(others)}` +
          (hasPrimary ? " and the line it names itself must keep some of it" : "") +
          `; this share can record at most ${renderCents(free < 0n ? 0n : free)}`,
      );
    }
    return lineAdmits(input, lineId, payment, amount, { paymentId: null, shareId: input.id }, true);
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

/** The field recording the gateway payout that deducted a refunded payment's refund (ADR-0658). */
export const PAYMENT_REFUND_PAYOUT_FIELD = "refund_payout_reference";

export function paymentRefundPayoutWired(manifest: Manifest): boolean {
  return paymentHasField(manifest, PAYMENT_REFUND_PAYOUT_FIELD);
}

/**
 * Only a refunded payment has a refund for a payout to deduct (ADR-0658): naming one on a payment in
 * any other state would say the gateway took back money it never took, and — because the move that
 * takes the refund out of cash fires only on a refunded payment — would sit there moving nothing.
 */
export function paymentRefundPayoutGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== PAYMENT_ENTITY) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const v = input.after[PAYMENT_REFUND_PAYOUT_FIELD];
    if (v === undefined || v === null || v === "") return null;
    if (input.after["state"] === "refunded") return null;
    return {
      status: 422,
      error: "payment_refund_payout_not_refunded",
      detail:
        "refund_payout_reference names the gateway payout that deducted this payment's refund, so it may be set only on a refunded payment",
    };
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

// ---- a statement's stated balances (ADR-0594) ---------------------------------------------------

export const BANK_STATEMENT_BALANCE_ENTITY = "BankStatementBalance";

/** A statement's fields: what the bank stated, fixed once written, as a line's are. */
export const BANK_STATEMENT_FIXED_FIELDS = [
  "bank_account_id",
  "statement_reference",
  "opening_date",
  "opening_balance",
  "closing_date",
  "closing_balance",
  "currency",
] as const;

/**
 * Fixed once written too, where the manifest declares it (ADR-0619): turning an interim reading
 * into a closing balance would put a figure the bank stated mid-day into the statement chain. Kept
 * out of `BANK_STATEMENT_FIXED_FIELDS` so a manifest without the field still wires the guard.
 */
const BANK_STATEMENT_FIXED_WHEN_DECLARED = ["balance_type"] as const;

/** The readings a bank feed takes during the day (ADR-0619), as `balance_type` names them. */
const INTERIM_BALANCE_TYPES: ReadonlySet<unknown> = new Set([
  "interim_booked",
  "interim_available",
]);

/**
 * The one field an interim reading may change after it is written (ADR-0631): its balance, so the
 * day's row holds the latest reading a feed took rather than the first. Only while the row is an
 * interim reading before and after the write and its day is unchanged: a closing balance is still
 * fixed, and a reading cannot be moved to another day. This adds no way to put a figure the bank did
 * not state where a reconciliation reads it — an interim reading takes part in neither the statement
 * chain nor the ledger comparison, and whoever may update a statement may already delete and create one.
 */
const INTERIM_REFRESHABLE_FIELDS: ReadonlySet<string> = new Set(["closing_balance"]);

function isInterimRefresh(
  before: Readonly<Record<string, unknown>> | null,
  after: Readonly<Record<string, unknown>>,
): boolean {
  return (
    before !== null &&
    INTERIM_BALANCE_TYPES.has(before["balance_type"]) &&
    after["balance_type"] === before["balance_type"]
  );
}

/** Whether the manifest declares statement balances with the fields the guard and the reconciliation read. */
export function bankStatementsWired(manifest: Manifest): boolean {
  const entity = (manifest.entities ?? []).find((e) => e.name === BANK_STATEMENT_BALANCE_ENTITY);
  if (entity === undefined) return false;
  const names = new Set(resolvedFields(entity, manifest.traits ?? []).map((f) => f.name));
  return BANK_STATEMENT_FIXED_FIELDS.every((f) => names.has(f));
}

/**
 * A statement's balances are what the bank stated: in the bank account's own currency, opening no
 * later than closing, and fixed once written (`bank_statement_fixed`) — a reconciliation against a
 * closing balance somebody edited would compare the ledger with a figure the bank never gave.
 */
export function bankStatementGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== BANK_STATEMENT_BALANCE_ENTITY) return null;
    if (input.operation === "update") {
      const refresh = isInterimRefresh(input.before, input.after);
      const moved = [...BANK_STATEMENT_FIXED_FIELDS, ...BANK_STATEMENT_FIXED_WHEN_DECLARED].filter(
        (f) =>
          !(refresh && INTERIM_REFRESHABLE_FIELDS.has(f)) &&
          JSON.stringify(input.before?.[f] ?? null) !== JSON.stringify(input.after[f] ?? null),
      );
      if (moved.length > 0) {
        return {
          status: 409,
          error: "bank_statement_fixed",
          detail:
            `${moved.join(", ")} of a bank statement cannot change: they are what the bank stated. ` +
            "Delete the statement and import it again if the import was wrong",
        };
      }
      return null;
    }
    if (input.operation !== "create") return null;
    const opening = input.after["opening_date"];
    const closing = input.after["closing_date"];
    if (typeof opening === "string" && typeof closing === "string" && opening > closing) {
      return {
        status: 422,
        error: "bank_statement_dates_invalid",
        detail: "a statement's opening date is after its closing date",
      };
    }
    const accountId = input.after[BANK_LINE_ACCOUNT_FIELD];
    if (typeof accountId !== "string") return null;
    const account = await input.store.get(input.tenantId, BANK_ACCOUNT_ENTITY, accountId);
    if (account === null) return null;
    const currencyOf = (v: unknown): string => (typeof v === "string" ? v.toUpperCase() : "");
    const want = currencyOf(account["currency"]);
    const got = currencyOf(input.after["currency"]);
    if (want !== "" && got !== want) {
      return {
        status: 422,
        error: "bank_statement_currency_mismatch",
        detail: `the bank account is in ${want} and the statement is in ${got}`,
      };
    }
    return null;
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
export function cashLedgerAccountUnusable(
  account: Readonly<Record<string, unknown>>,
): string | null {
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
