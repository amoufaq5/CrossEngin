import {
  aeadOpen,
  aeadSeal,
  ColumnSecretRefused,
  derivePaymentGatewaySealingKey,
  parsePaymentGatewaySecret,
} from "@crossengin/crypto";
import { isoMinorUnits } from "@crossengin/operate-runtime";

/**
 * A company's own payment gateway (ADR-0604, ADR-0622): Stripe or Adyen, read by
 * `erp-core-payment-gateway-sync` to record the company's settled card payments and the refunds made
 * on them later.
 *
 * **What a charge becomes, and why.** Each settled charge that names an invoice is recorded as one
 * inbound `Payment` against that invoice — `method: card`, the charge's id as `reference`, Stripe's fee
 * as `fee_amount` — through the gateway's own create, submit and complete, exactly as a person
 * recording it would. Not a bank statement line for the payout: the bank's own export (ADR-0504)
 * already brings the payout in as a line, so writing it here too would record the cash twice, and the
 * existing reconciliation already joins the two — a payout is the sum of the charges' net cash less
 * refunds, which is ADR-0510's "several recorded payments making up one line", offered on the bank page
 * without a person typing anything.
 *
 * The key is the company's, never the deployment's: a Stripe **restricted** key (`rk_…`), which can be
 * scoped to reading charges, sealed with a key derived per tenant from `PAYMENT_GATEWAY_SECRET` and
 * stored nowhere in the clear. Nothing here has been run against Stripe itself; it was verified against
 * a local stand-in speaking Stripe's documented list shape.
 */

export const PAYMENT_GATEWAY_PROVIDERS = ["stripe", "adyen"] as const;
export type PaymentGatewayProvider = (typeof PAYMENT_GATEWAY_PROVIDERS)[number];

export const PAYMENT_GATEWAY_ENVIRONMENTS = ["test", "live"] as const;
export type PaymentGatewayEnvironment = (typeof PAYMENT_GATEWAY_ENVIRONMENTS)[number];

export const PAYMENT_GATEWAY_STATUSES = ["active", "disabled"] as const;
export type PaymentGatewayStatus = (typeof PAYMENT_GATEWAY_STATUSES)[number];

export const PAYMENT_GATEWAY_SECRET_VAR = "PAYMENT_GATEWAY_SECRET";
/** Where `operate-server payment-gateway connect` reads the key; never argv (ADR-0301). */
export const STRIPE_RESTRICTED_KEY_VAR = "STRIPE_RESTRICTED_KEY";

/**
 * A Stripe restricted key. A secret key (`sk_…`) is refused by name: it can move money, and the sync
 * needs to read charges and nothing else.
 */
const RESTRICTED_KEY = /^rk_(test|live)_[A-Za-z0-9]{16,247}$/;

export type RestrictedKeyCheck =
  | { readonly ok: true; readonly environment: PaymentGatewayEnvironment; readonly hint: string }
  | { readonly ok: false; readonly reason: "secret_key_refused" | "not_a_restricted_key" };

export function checkRestrictedKey(key: string): RestrictedKeyCheck {
  if (/^sk_(test|live)_/.test(key)) return { ok: false, reason: "secret_key_refused" };
  const m = RESTRICTED_KEY.exec(key);
  if (m === null) return { ok: false, reason: "not_a_restricted_key" };
  return { ok: true, environment: m[1] === "live" ? "live" : "test", hint: key.slice(-4) };
}

export type PaymentGatewaySecretResolution =
  | { readonly ok: true; readonly secret: Uint8Array }
  | {
      readonly ok: false;
      readonly refusal: "secret_absent" | "secret_refused";
      readonly detail: string;
    };

/** `PAYMENT_GATEWAY_SECRET` from the environment only (ADR-0301), required by `--payment-gateway-sync`. */
export function resolvePaymentGatewaySecret(
  env: Readonly<Record<string, string | undefined>>,
): PaymentGatewaySecretResolution {
  const raw = env[PAYMENT_GATEWAY_SECRET_VAR];
  if (raw === undefined || raw === "") {
    return {
      ok: false,
      refusal: "secret_absent",
      detail: `${PAYMENT_GATEWAY_SECRET_VAR} is not set; it seals each company's payment-gateway key and is read from the environment only`,
    };
  }
  try {
    return { ok: true, secret: parsePaymentGatewaySecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused)
      return { ok: false, refusal: "secret_refused", detail: err.message };
    throw err;
  }
}

const AAD_TAG = "crossengin.payment-gateway-key.v1";

/** Binds the sealed key to its tenant and provider, so a row copied to another company does not open. */
function aadFor(tenantId: string, provider: PaymentGatewayProvider): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([AAD_TAG, tenantId, provider, "key"]));
}

export function sealGatewayKey(
  secret: Uint8Array,
  tenantId: string,
  provider: PaymentGatewayProvider,
  key: string,
): string {
  const sealed = aeadSeal(
    derivePaymentGatewaySealingKey(secret, tenantId),
    new TextEncoder().encode(key),
    aadFor(tenantId, provider),
  );
  return Buffer.from(sealed).toString("base64url");
}

/** A stored key that does not open under the current `PAYMENT_GATEWAY_SECRET`. Names no value. */
export class GatewayKeyUnopenable extends Error {
  constructor(readonly provider: PaymentGatewayProvider) {
    super(
      `the ${provider} key does not open under the current ${PAYMENT_GATEWAY_SECRET_VAR}; ` +
        "if the variable was changed, restore it, or connect the account again",
    );
    this.name = "GatewayKeyUnopenable";
  }
}

export function openGatewayKey(
  secret: Uint8Array,
  tenantId: string,
  provider: PaymentGatewayProvider,
  sealed: string,
): string {
  const opened = aeadOpen(
    derivePaymentGatewaySealingKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aadFor(tenantId, provider),
  );
  if (opened === null) throw new GatewayKeyUnopenable(provider);
  return new TextDecoder().decode(opened);
}

// ── Stripe ───────────────────────────────────────────────────────────────────────────────────────

/** The slice of a Stripe Charge object the sync reads (Stripe API 2024 shape). */
export interface StripeCharge {
  readonly id: string;
  readonly created: number;
  readonly amount: number;
  readonly amountCaptured: number;
  readonly amountRefunded: number;
  readonly currency: string;
  readonly status: string;
  readonly paid: boolean;
  readonly livemode: boolean;
  readonly metadata: Readonly<Record<string, string>>;
  /** The fee Stripe took, when the balance transaction is in the charge's own currency; null otherwise. */
  readonly fee: number | null;
  /** Whether a dispute (a chargeback or an inquiry) was ever opened on the charge (ADR-0630). */
  readonly disputed?: boolean;
  /** The charge's dispute as it stands now, when the read expanded it; null otherwise (ADR-0630). */
  readonly dispute?: StripeDispute | null;
}

/**
 * The statuses Stripe documents for a Dispute object, and what each means to the ERP (ADR-0630):
 * still open, closed in the merchant's favour, or lost. A status this binary does not know is left
 * to a person rather than guessed at.
 */
export const STRIPE_DISPUTE_OUTCOME: Readonly<Record<string, PaymentDisputeStatus>> = Object.freeze({
  warning_needs_response: "open",
  warning_under_review: "open",
  needs_response: "open",
  under_review: "open",
  // An inquiry (an early warning) that closed without becoming a chargeback: no money moved.
  warning_closed: "won",
  won: "won",
  lost: "lost",
});

/**
 * A payment dispute's state as the ERP keeps it (ADR-0630): `meta.payment_gateway_disputes.status`.
 * `open` moves no money in the ERP; `won` closes it; `lost` reverses the recorded payment.
 */
export const PAYMENT_DISPUTE_STATUSES = ["open", "won", "lost"] as const;
export type PaymentDisputeStatus = (typeof PAYMENT_DISPUTE_STATUSES)[number];

/** The slice of a Stripe Dispute object the sync reads (ADR-0630). */
export interface StripeDispute {
  readonly id: string;
  readonly chargeId: string;
  readonly created: number;
  /** The disputed amount, in the charge currency's minor units. */
  readonly amount: number;
  readonly currency: string;
  readonly status: string;
  readonly livemode: boolean;
  /**
   * The net fee Stripe kept for the dispute across its balance transactions (a withdrawal's fee less
   * any fee it returned), in the dispute's currency; null when a balance transaction is in another
   * currency or the dispute carried none this binary could read.
   */
  readonly fee: number | null;
  /**
   * The disputed money Stripe took from the balance and the money it gave back, across the dispute's
   * balance transactions (ADR-0639), each in the dispute's currency's minor units and never negative;
   * null when a balance transaction is in another currency or carried no readable amount. Stripe
   * documents zero, one or two of them: the withdrawal when the dispute opened, and the reinstatement
   * when it was won — including a late win after it was lost, and the over-debited part of a partly
   * refunded payment (`charge.dispute.funds_reinstated`).
   */
  readonly withdrawn?: number | null;
  readonly reinstated?: number | null;
}

/**
 * One Stripe payout (`GET /v1/payouts`, ADR-0649): the money Stripe sent from the company's balance
 * to its bank. Read only for a company that books card money through a gateway clearing account, to
 * move each card payment it paid out from that account to cash.
 */
export interface StripePayout {
  readonly id: string;
  readonly created: number;
  /** Stripe's documented `pending`, `in_transit`, `paid`, `failed` or `canceled`; anything else is kept as read. */
  readonly status: string;
  readonly livemode: boolean;
  /**
   * Whether Stripe made it on its own schedule. Stripe lists the balance transactions a payout paid
   * out (`GET /v1/balance_transactions?payout=…`) for automatic payouts only, so a manual payout's
   * charges cannot be told and it is reported rather than guessed at.
   */
  readonly automatic: boolean;
}

/**
 * One balance transaction a Stripe payout carried (`GET /v1/balance_transactions?payout=…`, its
 * `source` expanded; ADR-0649, ADR-0658), reduced to what moves card money between the clearing
 * account and cash:
 *
 * - `charge`: a charge the payout paid out (`chargeId` its id);
 * - `refund`: a refund the payout deducted (`chargeId` the refunded charge, `ref` the refund's id);
 * - `dispute`: a dispute's withdrawal or reinstatement the payout carried (`chargeId` the disputed
 *   charge, `ref` the dispute's id) — Stripe books both as `adjustment` transactions whose source is
 *   the dispute;
 * - `payout_failure`: an earlier payout that failed and whose money this payout pays again (`ref`
 *   the failed payout's id);
 * - `other`: anything else (Stripe's own fees, transfers, a refund failure), counted by its type.
 */
export interface StripePayoutTransaction {
  readonly id: string;
  readonly kind: "charge" | "refund" | "dispute" | "payout_failure" | "other";
  readonly type: string;
  readonly chargeId: string | null;
  readonly ref: string | null;
}

/** One Stripe refund (`GET /v1/refunds`, ADR-0630): only what finds its charge again. */
export interface StripeRefund {
  readonly id: string;
  readonly chargeId: string;
  readonly created: number;
}

export class StripeUnavailable extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "StripeUnavailable";
  }
}

/** How many charges one run reads before refusing rather than act on part of a window. */
export const STRIPE_CHARGE_CEILING = 10_000;
const STRIPE_PAGE = 100;

export type StripeFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}>;

export interface StripeChargeReader {
  /** Every charge created at or after `createdGte` (Unix seconds), oldest first. */
  chargesSince(key: string, createdGte: number): Promise<readonly StripeCharge[]>;
  /**
   * Every `charge.refunded` and `charge.dispute.*` event created at or after `createdGte` (Unix
   * seconds), oldest first (ADR-0622, ADR-0630). A refund event carries the charge as it stood when
   * the event was raised, so its `amountRefunded` is the cumulative refunded total at that moment; a
   * dispute event carries the dispute.
   */
  eventsSince(key: string, createdGte: number): Promise<readonly StripeGatewayEvent[]>;
  /**
   * Every refund created at or after `createdGte`, oldest first (`GET /v1/refunds`, ADR-0630). Read
   * only for a window older than Stripe's event retention, where the events no longer exist.
   */
  refundsSince(key: string, createdGte: number): Promise<readonly StripeRefund[]>;
  /** Every dispute created at or after `createdGte`, oldest first (`GET /v1/disputes`, ADR-0630). */
  disputesSince(key: string, createdGte: number): Promise<readonly StripeDispute[]>;
  /**
   * One charge as it stands now, with its balance transaction and its dispute expanded
   * (`GET /v1/charges/{id}`, ADR-0630); null when Stripe has no such charge.
   */
  charge(key: string, chargeId: string): Promise<StripeCharge | null>;
  /** Every payout created at or after `createdGte`, oldest first (`GET /v1/payouts`, ADR-0649). */
  payoutsSince(key: string, createdGte: number): Promise<readonly StripePayout[]>;
  /**
   * Every balance transaction one automatic payout carried, each read as the charge, refund, dispute
   * or failed payout it moved (`GET /v1/balance_transactions?payout=…&expand[]=data.source`,
   * ADR-0649, ADR-0658). Stripe lists them for automatic payouts only; a failed payout's list stays
   * readable, which is how its payments are found again.
   */
  payoutTransactions(key: string, payoutId: string): Promise<readonly StripePayoutTransaction[]>;
}

/** One `charge.refunded` event (ADR-0622): its id, when it was raised, and the charge it carries. */
export interface StripeRefundEvent {
  readonly kind: "refund";
  readonly id: string;
  readonly created: number;
  readonly livemode: boolean;
  readonly charge: StripeCharge;
}

/** One `charge.dispute.*` event (ADR-0630): the dispute as it stood when the event was raised. */
export interface StripeDisputeEvent {
  readonly kind: "dispute";
  readonly id: string;
  readonly created: number;
  readonly livemode: boolean;
  readonly dispute: StripeDispute;
}

export type StripeGatewayEvent = StripeRefundEvent | StripeDisputeEvent;

/** The event types the sync reads (ADR-0622, ADR-0630). */
export const STRIPE_SYNC_EVENT_TYPES = [
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
] as const;

/**
 * How long Stripe keeps an event (its documented 30 days), less a day: a window that starts earlier
 * than this is also read from `GET /v1/refunds` and `GET /v1/disputes`, because its events are gone
 * (ADR-0630).
 */
export const STRIPE_EVENT_RETENTION_SECONDS = 29 * 86_400;
/**
 * Every Stripe read after the first starts this far before the stored watermark (ADR-0630). An
 * object can become listable a moment after its `created` second, so a read from exactly the
 * watermark could pass one created just before it; re-reading is harmless, because a refund or a
 * dispute is applied by state, never by count.
 */
export const STRIPE_READ_OVERLAP_SECONDS = 300;

const DEFAULT_STRIPE_BASE = "https://api.stripe.com";

/**
 * Lists `GET /v1/charges?created[gte]=…&limit=100&expand[]=data.balance_transaction`, following
 * `starting_after` until `has_more` is false. Stripe lists newest first, so the whole window is read
 * before anything is returned, and a window over {@link STRIPE_CHARGE_CEILING} refuses rather than
 * hand back its newest part — acting on a prefix would leave the older charges unrecorded with the
 * watermark already past them. `baseUrl` is `STRIPE_API_BASE_URL`'s, so a stand-in can answer.
 *
 * Refunds (ADR-0622) and disputes (ADR-0630) are read the same way from `GET /v1/events` with
 * `types[]` naming `charge.refunded` and the `charge.dispute.*` events: a refund or a dispute is made
 * on a charge the watermark is already past, so it is found by the event it raises and not by
 * re-reading charges. Stripe keeps events for 30 days, so for a window that starts earlier the sync
 * also lists `GET /v1/refunds` and `GET /v1/disputes` (ADR-0630), and fetches each charge they name
 * with `GET /v1/charges/{id}`.
 */
export function buildStripeChargeReader(opts: {
  readonly fetch: StripeFetch;
  readonly baseUrl?: string | null;
}): StripeChargeReader {
  const base = (opts.baseUrl ?? DEFAULT_STRIPE_BASE).replace(/\/+$/, "");
  /** One GET; the parsed JSON body, or null on a 404. Every other failure is a `StripeUnavailable`. */
  async function getJson(key: string, url: string, what: string): Promise<unknown> {
    let res: Awaited<ReturnType<StripeFetch>>;
    try {
      res = await opts.fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${key}`, "stripe-version": "2024-06-20" },
      });
    } catch {
      throw new StripeUnavailable("Stripe could not be reached", true);
    }
    if (res.status === 401 || res.status === 403) {
      throw new StripeUnavailable(
        `Stripe refused the key (${res.status.toString()}): it may be revoked, or lack read access to ${what}`,
        false,
      );
    }
    if (res.status === 404) return null;
    if (res.status === 429 || res.status >= 500)
      throw new StripeUnavailable(`Stripe answered ${res.status.toString()}`, true);
    if (!res.ok) throw new StripeUnavailable(`Stripe answered ${res.status.toString()}`, false);
    try {
      return JSON.parse(await res.text());
    } catch {
      throw new StripeUnavailable("Stripe's answer was not JSON", true);
    }
  }
  /**
   * Reads every page of one Stripe list, following `starting_after` until `has_more` is false, and
   * refuses past {@link STRIPE_CHARGE_CEILING} rather than hand back the newest part of a window.
   */
  async function listAll<T extends { readonly id: string }>(
    key: string,
    path: string,
    params: readonly (readonly [string, string])[],
    parse: (raw: unknown) => T | null,
    what: string,
  ): Promise<T[]> {
    const out: T[] = [];
    let startingAfter: string | null = null;
    for (;;) {
      const q = new URLSearchParams(params.map(([k, v]): [string, string] => [k, v]));
      q.append("limit", String(STRIPE_PAGE));
      if (startingAfter !== null) q.set("starting_after", startingAfter);
      const body = await getJson(key, `${base}${path}?${q.toString()}`, what);
      if (body === null) throw new StripeUnavailable(`Stripe answered 404 for ${what}`, false);
      const page = body as { data?: unknown; has_more?: unknown };
      if (!Array.isArray(page.data) || typeof page.has_more !== "boolean")
        throw new StripeUnavailable("Stripe's answer was not a list", false);
      for (const raw of page.data) {
        const item = parse(raw);
        if (item === null)
          throw new StripeUnavailable(`Stripe returned ${what} this binary cannot read`, false);
        out.push(item);
        if (out.length > STRIPE_CHARGE_CEILING) {
          throw new StripeUnavailable(
            `more than ${STRIPE_CHARGE_CEILING.toString()} ${what} since the watermark; nothing was recorded`,
            false,
          );
        }
      }
      if (!page.has_more || page.data.length === 0) break;
      // The cursor is the last raw item's id, which every list above has (an event's, a refund's).
      const last = page.data[page.data.length - 1] as { id?: unknown } | null;
      if (last === null || typeof last.id !== "string") break;
      startingAfter = last.id;
    }
    return out;
  }
  const byCreated = <T extends { readonly id: string; readonly created: number }>(
    a: T,
    b: T,
  ): number => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const since = (createdGte: number): [string, string] => ["created[gte]", String(createdGte)];
  return {
    async chargesSince(key, createdGte) {
      const out = await listAll(
        key,
        "/v1/charges",
        [since(createdGte), ["expand[]", "data.balance_transaction"]],
        parseCharge,
        "charges",
      );
      return out.sort(byCreated);
    },
    async eventsSince(key, createdGte) {
      const out = await listAll(
        key,
        "/v1/events",
        [...STRIPE_SYNC_EVENT_TYPES.map((t): [string, string] => ["types[]", t]), since(createdGte)],
        parseGatewayEvent,
        "events",
      );
      return out.sort(byCreated);
    },
    async refundsSince(key, createdGte) {
      const out = await listAll(key, "/v1/refunds", [since(createdGte)], parseRefund, "refunds");
      return out.sort(byCreated);
    },
    async disputesSince(key, createdGte) {
      const out = await listAll(key, "/v1/disputes", [since(createdGte)], parseDispute, "disputes");
      return out.sort(byCreated);
    },
    async payoutsSince(key, createdGte) {
      const out = await listAll(key, "/v1/payouts", [since(createdGte)], parsePayout, "payouts");
      return out.sort(byCreated);
    },
    async payoutTransactions(key, payoutId) {
      if (!PAYOUT_ID.test(payoutId)) return [];
      return listAll(
        key,
        "/v1/balance_transactions",
        [
          ["payout", payoutId],
          ["expand[]", "data.source"],
        ],
        parsePayoutTransaction,
        "balance transactions",
      );
    },
    async charge(key, chargeId) {
      if (!CHARGE_ID.test(chargeId)) return null;
      const q = new URLSearchParams([
        ["expand[]", "balance_transaction"],
        ["expand[]", "dispute"],
      ]);
      const body = await getJson(
        key,
        `${base}/v1/charges/${encodeURIComponent(chargeId)}?${q.toString()}`,
        "charges",
      );
      if (body === null) return null;
      const c = parseCharge(body);
      if (c === null) throw new StripeUnavailable("Stripe returned a charge this binary cannot read", false);
      return c;
    },
  };
}

const CHARGE_ID = /^ch_[A-Za-z0-9]{1,200}$/;
const DISPUTE_ID = /^dp_[A-Za-z0-9]{1,120}$/;
/** A Stripe payout id; it is recorded on each payment it paid out, whose field holds 120 characters. */
const PAYOUT_ID = /^po_[A-Za-z0-9]{1,100}$/;

function parsePayout(raw: unknown): StripePayout | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && PAYOUT_ID.test(o["id"]) ? o["id"] : null;
  const created = int(o["created"]);
  const status = typeof o["status"] === "string" ? o["status"].slice(0, 40) : null;
  if (id === null || created === null || status === null) return null;
  return {
    id,
    created,
    status,
    livemode: o["livemode"] === true,
    // Stripe documents `automatic` as a boolean; one it does not state is treated as manual, so its
    // charges are not looked up through a list that serves automatic payouts only.
    automatic: o["automatic"] === true,
  };
}

/** An object's id, from a string or an expanded object; empty when it names none. */
function objectId(v: unknown): string {
  if (typeof v === "string") return v;
  if (v !== null && typeof v === "object" && typeof (v as { id?: unknown }).id === "string")
    return (v as { id: string }).id;
  return "";
}

/**
 * One balance transaction of a payout (ADR-0658), as {@link StripePayoutTransaction} reads it. Its
 * `source` is expanded, so a refund names its charge and a dispute adjustment its disputed charge; a
 * source the list did not expand (a stand-in, an older answer) is read by its id's prefix, and a
 * refund or dispute whose charge cannot be told is kept as `other` rather than refusing the list.
 */
function parsePayoutTransaction(raw: unknown): StripePayoutTransaction | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id =
    typeof o["id"] === "string" && /^txn_[A-Za-z0-9]{1,200}$/.test(o["id"]) ? o["id"] : null;
  if (id === null) return null;
  const type = typeof o["type"] === "string" ? o["type"].slice(0, 40) : "";
  const src = o["source"];
  const sourceId = objectId(src);
  const sourceCharge =
    src !== null && typeof src === "object"
      ? objectId((src as Record<string, unknown>)["charge"])
      : "";
  const other: StripePayoutTransaction = { id, kind: "other", type, chargeId: null, ref: null };
  if (type === "charge" || type === "payment") {
    return CHARGE_ID.test(sourceId)
      ? { id, kind: "charge", type, chargeId: sourceId, ref: null }
      : other;
  }
  if (type === "refund" || type === "payment_refund") {
    return /^(re|pyr)_[A-Za-z0-9]{1,200}$/.test(sourceId) && CHARGE_ID.test(sourceCharge)
      ? { id, kind: "refund", type, chargeId: sourceCharge, ref: sourceId }
      : other;
  }
  if (type === "adjustment" && DISPUTE_ID.test(sourceId)) {
    return CHARGE_ID.test(sourceCharge)
      ? { id, kind: "dispute", type, chargeId: sourceCharge, ref: sourceId }
      : other;
  }
  if (type === "payout_failure") {
    return PAYOUT_ID.test(sourceId)
      ? { id, kind: "payout_failure", type, chargeId: null, ref: sourceId }
      : other;
  }
  return other;
}

/**
 * A `charge.refunded` or `charge.dispute.*` event; anything else (another type, an unreadable object)
 * is unreadable, so the whole read refuses rather than pass it.
 */
function parseGatewayEvent(raw: unknown): StripeGatewayEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && /^evt_[A-Za-z0-9]{1,200}$/.test(o["id"]) ? o["id"] : null;
  const created =
    typeof o["created"] === "number" && Number.isSafeInteger(o["created"]) ? o["created"] : null;
  const type = typeof o["type"] === "string" ? o["type"] : null;
  if (id === null || created === null || type === null) return null;
  const data = o["data"];
  const object =
    data !== null && typeof data === "object" ? (data as Record<string, unknown>)["object"] : null;
  const livemode = o["livemode"] === true;
  if (type === "charge.refunded") {
    const charge = parseCharge(object);
    return charge === null ? null : { kind: "refund", id, created, livemode, charge };
  }
  if ((STRIPE_SYNC_EVENT_TYPES as readonly string[]).includes(type)) {
    const dispute = parseDispute(object);
    return dispute === null ? null : { kind: "dispute", id, created, livemode, dispute };
  }
  return null;
}

function int(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) ? v : null;
}

function parseRefund(raw: unknown): StripeRefund | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && /^(re|pyr)_[A-Za-z0-9]{1,200}$/.test(o["id"]) ? o["id"] : null;
  const created = int(o["created"]);
  // A refund names its charge by id (or, expanded, as an object); one naming none (a refund of a
  // payment with no charge) is read and counted as naming nothing.
  const c = o["charge"];
  const chargeId =
    typeof c === "string"
      ? c
      : c !== null && typeof c === "object" && typeof (c as { id?: unknown }).id === "string"
        ? (c as { id: string }).id
        : "";
  if (id === null || created === null) return null;
  return { id, created, chargeId: CHARGE_ID.test(chargeId) ? chargeId : "" };
}

function parseDispute(raw: unknown): StripeDispute | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && DISPUTE_ID.test(o["id"]) ? o["id"] : null;
  const c = o["charge"];
  const chargeId =
    typeof c === "string"
      ? c
      : c !== null && typeof c === "object" && typeof (c as { id?: unknown }).id === "string"
        ? (c as { id: string }).id
        : null;
  const created = int(o["created"]);
  const amount = int(o["amount"]);
  const currency =
    typeof o["currency"] === "string" && /^[a-z]{3}$/.test(o["currency"]) ? o["currency"] : null;
  const status = typeof o["status"] === "string" ? o["status"] : null;
  if (
    id === null ||
    chargeId === null ||
    !CHARGE_ID.test(chargeId) ||
    created === null ||
    amount === null ||
    amount < 0 ||
    currency === null ||
    status === null
  )
    return null;
  // The net fee across the dispute's balance transactions, in its own currency. Stripe takes a fee
  // when the funds are withdrawn and, in some countries, returns it when the merchant wins; a balance
  // transaction in another currency (a settlement-currency conversion) leaves the fee unknown here.
  let fee: number | null = null;
  // The money itself, the same way (ADR-0639): a negative balance transaction is the withdrawal, a
  // positive one the reinstatement. Only read when every one of them is in the dispute's currency.
  let withdrawn: number | null = null;
  let reinstated: number | null = null;
  const bts = o["balance_transactions"];
  if (Array.isArray(bts)) {
    fee = 0;
    withdrawn = 0;
    reinstated = 0;
    for (const bt of bts) {
      const b = bt !== null && typeof bt === "object" ? (bt as Record<string, unknown>) : null;
      const f = b === null ? null : int(b["fee"]);
      const a = b === null ? null : int(b["amount"]);
      if (b === null || b["currency"] !== currency) {
        fee = null;
        withdrawn = null;
        reinstated = null;
        break;
      }
      fee = f === null || fee === null ? null : fee + f;
      if (a === null || withdrawn === null || reinstated === null) {
        withdrawn = null;
        reinstated = null;
      } else if (a < 0) withdrawn -= a;
      else reinstated += a;
    }
  }
  return {
    id,
    chargeId,
    created,
    amount,
    currency,
    status,
    livemode: o["livemode"] === true,
    fee,
    withdrawn,
    reinstated,
  };
}

function parseCharge(raw: unknown): StripeCharge | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && CHARGE_ID.test(o["id"]) ? o["id"] : null;
  const created = int(o["created"]);
  const amount = int(o["amount"]);
  const currency =
    typeof o["currency"] === "string" && /^[a-z]{3}$/.test(o["currency"]) ? o["currency"] : null;
  if (id === null || created === null || amount === null || currency === null) return null;
  const metadata: Record<string, string> = {};
  const m = o["metadata"];
  if (m !== null && typeof m === "object") {
    for (const [k, v] of Object.entries(m as Record<string, unknown>))
      if (typeof v === "string") metadata[k] = v;
  }
  let fee: number | null = null;
  const bt = o["balance_transaction"];
  if (bt !== null && typeof bt === "object") {
    const b = bt as Record<string, unknown>;
    if (b["currency"] === currency && int(b["fee"]) !== null) fee = int(b["fee"]);
  }
  const d = o["dispute"];
  return {
    id,
    created,
    amount,
    amountCaptured: int(o["amount_captured"]) ?? amount,
    amountRefunded: int(o["amount_refunded"]) ?? 0,
    currency,
    status: typeof o["status"] === "string" ? o["status"] : "",
    paid: o["paid"] === true,
    livemode: o["livemode"] === true,
    metadata,
    fee,
    disputed: o["disputed"] === true || (d !== null && d !== undefined),
    dispute: d !== null && typeof d === "object" ? parseDispute(d) : null,
  };
}

/**
 * Currencies whose exponent Stripe documents differently from ISO 4217 (ISK, HUF, TWD, UGX): a charge
 * in one cannot be turned into a decimal without guessing which exponent the integer is in, so the sync
 * records none of them and says so.
 */
export const STRIPE_EXPONENT_AMBIGUOUS = new Set(["ISK", "HUF", "TWD", "UGX"]);

/**
 * A Stripe integer amount in `currency` as the decimal the ledger stores, or null where the exponent is
 * ambiguous or the ISO minor unit is unknown. Exact: built from the integer's digits, never through a
 * floating division.
 */
export function stripeAmountToDecimal(minorUnits: number, currency: string): string | null {
  const code = currency.toUpperCase();
  if (STRIPE_EXPONENT_AMBIGUOUS.has(code)) return null;
  const places = isoMinorUnits(code);
  if (places === null || places > 3 || !Number.isSafeInteger(minorUnits) || minorUnits < 0)
    return null;
  const digits = String(minorUnits).padStart(places + 1, "0");
  return places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** The invoice a charge names in its metadata: an id, else an invoice number. */
export function chargeInvoiceRef(
  c: StripeCharge,
): { readonly kind: "id" | "number"; readonly value: string } | null {
  const id = c.metadata["crossengin_invoice_id"];
  if (typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)) return { kind: "id", value: id };
  const number = c.metadata["crossengin_invoice_number"] ?? c.metadata["invoice_number"];
  if (typeof number === "string" && number.length > 0 && number.length <= 50)
    return { kind: "number", value: number };
  return null;
}
