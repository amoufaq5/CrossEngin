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
   * Every `charge.refunded` event created at or after `createdGte` (Unix seconds), oldest first
   * (ADR-0622). Each carries the charge as it stood when the event was raised, so its
   * `amountRefunded` is the cumulative refunded total at that moment.
   */
  refundEventsSince(key: string, createdGte: number): Promise<readonly StripeRefundEvent[]>;
}

/** One `charge.refunded` event (ADR-0622): its id, when it was raised, and the charge it carries. */
export interface StripeRefundEvent {
  readonly id: string;
  readonly created: number;
  readonly livemode: boolean;
  readonly charge: StripeCharge;
}

const DEFAULT_STRIPE_BASE = "https://api.stripe.com";

/**
 * Lists `GET /v1/charges?created[gte]=…&limit=100&expand[]=data.balance_transaction`, following
 * `starting_after` until `has_more` is false. Stripe lists newest first, so the whole window is read
 * before anything is returned, and a window over {@link STRIPE_CHARGE_CEILING} refuses rather than
 * hand back its newest part — acting on a prefix would leave the older charges unrecorded with the
 * watermark already past them. `baseUrl` is `STRIPE_API_BASE_URL`'s, so a stand-in can answer.
 *
 * Refunds (ADR-0622) are read the same way from `GET /v1/events?type=charge.refunded`: a refund is
 * made on a charge the watermark is already past, so it is found by the event it raises and not by
 * re-reading charges. Stripe keeps events for 30 days, so a refund older than that is not found.
 */
export function buildStripeChargeReader(opts: {
  readonly fetch: StripeFetch;
  readonly baseUrl?: string | null;
}): StripeChargeReader {
  const base = (opts.baseUrl ?? DEFAULT_STRIPE_BASE).replace(/\/+$/, "");
  /**
   * Reads every page of one Stripe list, following `starting_after` until `has_more` is false, and
   * refuses past {@link STRIPE_CHARGE_CEILING} rather than hand back the newest part of a window.
   */
  async function listAll<T extends { readonly id: string }>(
    key: string,
    path: string,
    params: Readonly<Record<string, string>>,
    expand: readonly string[],
    parse: (raw: unknown) => T | null,
    what: string,
  ): Promise<T[]> {
    const out: T[] = [];
    let startingAfter: string | null = null;
    for (;;) {
      const q = new URLSearchParams({ ...params, limit: String(STRIPE_PAGE) });
      for (const e of expand) q.append("expand[]", e);
      if (startingAfter !== null) q.set("starting_after", startingAfter);
      let res: Awaited<ReturnType<StripeFetch>>;
      try {
        res = await opts.fetch(`${base}${path}?${q.toString()}`, {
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
      if (res.status === 429 || res.status >= 500)
        throw new StripeUnavailable(`Stripe answered ${res.status.toString()}`, true);
      if (!res.ok) throw new StripeUnavailable(`Stripe answered ${res.status.toString()}`, false);
      let body: unknown;
      try {
        body = JSON.parse(await res.text());
      } catch {
        throw new StripeUnavailable("Stripe's answer was not JSON", true);
      }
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
      startingAfter = out[out.length - 1]!.id;
    }
    return out;
  }
  const byCreated = <T extends { readonly id: string; readonly created: number }>(
    a: T,
    b: T,
  ): number => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    async chargesSince(key, createdGte) {
      const out = await listAll(
        key,
        "/v1/charges",
        { "created[gte]": String(createdGte) },
        ["data.balance_transaction"],
        parseCharge,
        "charges",
      );
      return out.sort(byCreated);
    },
    async refundEventsSince(key, createdGte) {
      const out = await listAll(
        key,
        "/v1/events",
        { type: "charge.refunded", "created[gte]": String(createdGte) },
        [],
        parseRefundEvent,
        "events",
      );
      return out.sort(byCreated);
    },
  };
}

/** A `charge.refunded` event; anything else (another type, an unreadable charge) is unreadable. */
function parseRefundEvent(raw: unknown): StripeRefundEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o["id"] === "string" && /^evt_[A-Za-z0-9]{1,200}$/.test(o["id"]) ? o["id"] : null;
  const created =
    typeof o["created"] === "number" && Number.isSafeInteger(o["created"]) ? o["created"] : null;
  if (id === null || created === null || o["type"] !== "charge.refunded") return null;
  const data = o["data"];
  const object =
    data !== null && typeof data === "object" ? (data as Record<string, unknown>)["object"] : null;
  const charge = parseCharge(object);
  if (charge === null) return null;
  return { id, created, livemode: o["livemode"] === true, charge };
}

function parseCharge(raw: unknown): StripeCharge | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const int = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) ? v : null;
  const id =
    typeof o["id"] === "string" && /^ch_[A-Za-z0-9]{1,200}$/.test(o["id"]) ? o["id"] : null;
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
