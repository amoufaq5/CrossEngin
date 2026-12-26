import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
  type KeyObject,
} from "node:crypto";

import {
  BankFeedError,
  balancesOrProblem,
  clip,
  decimalOf,
  defaultBankFeedFetch,
  isoDateOf,
  negateDecimal,
  rec,
  requestJson,
  str,
  todayOf,
  type BankFeedConnectComplete,
  type BankFeedConnectContext,
  type BankFeedConnectStart,
  type BankFeedFetch,
  type BankFeedProvider,
  type BankFeedSyncAccount,
  type BankFeedSyncPage,
  type CredentialHolder,
  type FeedAccount,
  type FeedBalance,
  type FeedTransaction,
  type ProviderCredentials,
} from "./bank-feed-model.js";
import type { PlaidWebhookVerdict } from "./bank-feed-webhooks.js";

/**
 * Plaid (ADR-0616), UK, European and North American open banking. From Plaid's public documentation
 * (cited in the ADR): the client id and secret travel in each request body; `/link/token/create`
 * (the deployment's countries, `PLAID_COUNTRY_CODES`, `GB` by default; product `transactions`) gives the console a token to open Plaid Link with; Link hands back a public token
 * exchanged at `/item/public_token/exchange` for the item's access token; accounts and the item's
 * consent expiry from `/accounts/get`; transactions from `/transactions/sync`, asked per linked account
 * (ADR-0631) so each account has its own cursor, returning what was added, modified and removed. Plaid's amount is positive for money **out**, so it
 * is negated. A pending transaction is skipped; a removed or modified one that was already written is
 * reported on the link's result and never deleted or changed — the line is the company's record of
 * what the bank booked, and a person decides what a bank's later correction means.
 *
 * Webhooks are verified (`Plaid-Verification`, ES256 JWT, key fetched from
 * `/webhook_verification_key/get` by its `kid`; the claims commit to the body's SHA-256 and an issue
 * time within five minutes). The item's webhook URL carries the company's sealed token.
 */

export const PLAID_ENVIRONMENTS = {
  sandbox: "https://sandbox.plaid.com",
  production: "https://production.plaid.com",
} as const;

export const PLAID_SYNC_COUNT = 500;
export const PLAID_SYNC_PAGES_PER_CALL = 20;
export const PLAID_WEBHOOK_MAX_AGE_SECONDS = 5 * 60;

/**
 * The prefix a link's stored cursor carries once it is an account's own (ADR-0631). `/transactions/sync`
 * with `options.account_id` "effectively creates a separate incremental update stream — and therefore a
 * separate cursor — for that account", and a stream begun without it must not be continued with it:
 * "start fresh with a null cursor … Do not reuse any previously saved cursors"
 * (https://plaid.com/docs/api/products/transactions/). A stored cursor without the prefix is an
 * item-wide one from before, and is set aside once: the account's stream starts again from null, and
 * the lines it re-reads are the ones already held, which their `external_id` keeps from being written
 * twice.
 */
export const PLAID_ACCOUNT_CURSOR_PREFIX = "plaid-account-v1:";

/** The account's own cursor from a link's stored state, or null to start its stream afresh. */
export function plaidAccountCursor(state: string | null): string | null {
  if (state === null || !state.startsWith(PLAID_ACCOUNT_CURSOR_PREFIX)) return null;
  const cursor = state.slice(PLAID_ACCOUNT_CURSOR_PREFIX.length);
  return cursor.length > 0 ? cursor : null;
}

/**
 * The country codes `/link/token/create` accepts (https://plaid.com/docs/api/link/, `country_codes`:
 * "Possible values: US, GB, ES, NL, FR, IE, CA, DE, IT, PL, DK, NO, SE, EE, LT, LV, PT, BE, AT, FI").
 * Which of them a Plaid client may use is what Plaid approved it for, which this deployment cannot
 * see; a code outside this list is refused at boot rather than at the first Link.
 */
export const PLAID_COUNTRY_CODES = [
  "US",
  "GB",
  "ES",
  "NL",
  "FR",
  "IE",
  "CA",
  "DE",
  "IT",
  "PL",
  "DK",
  "NO",
  "SE",
  "EE",
  "LT",
  "LV",
  "PT",
  "BE",
  "AT",
  "FI",
] as const;
export type PlaidCountryCode = (typeof PLAID_COUNTRY_CODES)[number];
/** What a deployment that names no countries offers, which is what every deployment offered before ADR-0619. */
export const PLAID_DEFAULT_COUNTRY_CODES: readonly PlaidCountryCode[] = ["GB"];

export function isPlaidCountryCode(value: unknown): value is PlaidCountryCode {
  return typeof value === "string" && (PLAID_COUNTRY_CODES as readonly string[]).includes(value);
}

/** Plaid's error codes that mean the person must reconnect the item. */
const CONSENT_ENDED = new Set([
  "ITEM_LOGIN_REQUIRED",
  "INVALID_ACCESS_TOKEN",
  "ACCESS_NOT_GRANTED",
  "ITEM_NOT_FOUND",
  "USER_PERMISSION_REVOKED",
  "NO_ACCOUNTS",
]);

export interface PlaidProviderOptions {
  readonly clientId: string;
  readonly secret: string;
  readonly environment: "sandbox" | "production";
  readonly apiUrl?: string;
  /** Where Plaid sends this deployment's item webhooks; null registers none. */
  readonly webhookBaseUrl: string | null;
  /** The countries Plaid Link offers banks from; `PLAID_DEFAULT_COUNTRY_CODES` when absent. */
  readonly countryCodes?: readonly PlaidCountryCode[];
  readonly fetch?: BankFeedFetch;
  readonly now?: () => Date;
}

export class PlaidProvider implements BankFeedProvider {
  readonly name = "plaid" as const;
  readonly baseUrl: string;
  readonly environment: "sandbox" | "production";
  private readonly fetchFn: BankFeedFetch;
  private readonly now: () => Date;
  private readonly keys = new Map<string, { key: KeyObject; expiredAt: number | null }>();

  constructor(private readonly options: PlaidProviderOptions) {
    this.environment = options.environment;
    this.baseUrl = (options.apiUrl ?? PLAID_ENVIRONMENTS[options.environment]).replace(/\/+$/, "");
    this.fetchFn = options.fetch ?? defaultBankFeedFetch;
    this.now = options.now ?? (() => new Date());
  }

  private async call(
    path: string,
    body: Record<string, unknown>,
  ): Promise<Readonly<Record<string, unknown>>> {
    const r = await requestJson(this.fetchFn, "Plaid", `${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: this.options.clientId,
        secret: this.options.secret,
        ...body,
      }),
    });
    const out = rec(r.body);
    if (r.status === 200) return out;
    const code = str(out["error_code"]) ?? `http_${r.status.toString()}`;
    if (CONSENT_ENDED.has(code)) {
      throw new BankFeedError(
        "consent_ended",
        `plaid_${code.toLowerCase()}`,
        `Plaid says the item needs to be reconnected (${code})`,
      );
    }
    if (code === "INVALID_ACCOUNT_ID") {
      // Plaid: "An error will be returned if a provided account_id is not associated with the Item" —
      // the person took the account out of the item at their bank. Reported on the link each run.
      throw new BankFeedError(
        "rejected",
        "plaid_account_not_in_item",
        "Plaid no longer offers this account through the connection; reconnect and choose it, or unlink it",
      );
    }
    if (code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION")
      throw new BankFeedError(
        "retryable",
        "plaid_sync_mutation",
        "Plaid's data changed during the sync",
      );
    if (code === "PRODUCT_NOT_READY" || out["error_type"] === "RATE_LIMIT_EXCEEDED") {
      throw new BankFeedError(
        "retryable",
        `plaid_${code.toLowerCase()}`,
        `Plaid is not ready (${code})`,
      );
    }
    throw new BankFeedError(
      "rejected",
      `plaid_${code.toLowerCase()}`,
      `Plaid refused the request (${code})`,
    );
  }

  /** The countries this deployment offers in Plaid Link. */
  get countryCodes(): readonly PlaidCountryCode[] {
    return this.options.countryCodes ?? PLAID_DEFAULT_COUNTRY_CODES;
  }

  /**
   * The countries one connection's Link offers: the deployment's, or — when the person names some in
   * `input.countryCodes` — those, each of which the deployment must offer. A reconnection keeps the
   * countries its connection was made with.
   */
  private countriesFor(ctx: BankFeedConnectContext): readonly PlaidCountryCode[] {
    const held = rec(ctx.reconnecting)["countryCodes"];
    const asked = ctx.input["countryCodes"] ?? held;
    if (asked === undefined || asked === null) return this.countryCodes;
    if (
      !Array.isArray(asked) ||
      asked.length === 0 ||
      asked.length > PLAID_COUNTRY_CODES.length ||
      !asked.every((c) => isPlaidCountryCode(c) && this.countryCodes.includes(c))
    ) {
      throw new BankFeedError(
        "rejected",
        "bank_feed_source_invalid",
        `countryCodes must be a non-empty list drawn from this deployment's Plaid countries (${this.countryCodes.join(", ")})`,
      );
    }
    return [...new Set(asked as PlaidCountryCode[])];
  }

  async start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart> {
    const reconnectToken = str(rec(ctx.reconnecting)["accessToken"]);
    const countryCodes = this.countriesFor(ctx);
    const created = await this.call("/link/token/create", {
      client_name: "CrossEngin",
      country_codes: countryCodes,
      language: "en",
      user: { client_user_id: ctx.connectionId },
      redirect_uri: ctx.returnUrl,
      ...(this.options.webhookBaseUrl !== null
        ? {
            webhook: `${this.options.webhookBaseUrl}/v1/webhooks/bank-feeds/plaid/${ctx.tenantToken}`,
          }
        : {}),
      // Update mode (a reconnect) names the item's access token and no products.
      ...(reconnectToken !== null
        ? { access_token: reconnectToken }
        : { products: ["transactions"] }),
    });
    const linkToken = str(created["link_token"]);
    if (linkToken === null)
      throw new BankFeedError("rejected", "plaid_no_link_token", "Plaid returned no link token");
    return {
      credentials:
        reconnectToken !== null
          ? { reconnecting: ctx.reconnecting, countryCodes }
          : { countryCodes },
      lookupHandle: null,
      action: { kind: "plaid_link", linkToken },
    };
  }

  async complete(
    pending: ProviderCredentials,
    returned: Readonly<Record<string, string>>,
  ): Promise<BankFeedConnectComplete> {
    const previous = rec(rec(pending)["reconnecting"]);
    const publicToken = returned["public_token"];
    let accessToken: string;
    let itemId: string;
    if (publicToken === undefined || publicToken.length === 0) {
      // Update mode returns no public token: the item and its access token are the ones it held.
      const held = str(previous["accessToken"]);
      const heldItem = str(previous["itemId"]);
      if (held === null || heldItem === null)
        throw new BankFeedError(
          "rejected",
          "plaid_public_token_missing",
          "Plaid Link returned no public token",
        );
      accessToken = held;
      itemId = heldItem;
    } else {
      const exchanged = await this.call("/item/public_token/exchange", {
        public_token: publicToken,
      });
      const a = str(exchanged["access_token"]);
      const i = str(exchanged["item_id"]);
      if (a === null || i === null)
        throw new BankFeedError(
          "rejected",
          "plaid_exchange_failed",
          "Plaid returned no access token",
        );
      accessToken = a;
      itemId = i;
    }
    const got = await this.call("/accounts/get", { access_token: accessToken });
    const countryCodes = rec(pending)["countryCodes"];
    return {
      credentials: {
        accessToken,
        itemId,
        ...(Array.isArray(countryCodes) ? { countryCodes } : {}),
      },
      lookupHandle: itemId,
      consentExpiresAt: str(rec(got["item"])["consent_expiration_time"]),
    };
  }

  private tokenOf(creds: CredentialHolder): string {
    const t = str(rec(creds.current())["accessToken"]);
    if (t === null)
      throw new BankFeedError(
        "consent_ended",
        "plaid_no_access_token",
        "this connection holds no Plaid access token",
      );
    return t;
  }

  async accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]> {
    const got = await this.call("/accounts/get", { access_token: this.tokenOf(creds) });
    const accounts = Array.isArray(got["accounts"]) ? (got["accounts"] as unknown[]).map(rec) : [];
    return accounts.flatMap((a): FeedAccount[] => {
      const id = str(a["account_id"]);
      const currency = str(rec(a["balances"])["iso_currency_code"]);
      if (id === null || currency === null) return [];
      const mask = str(a["mask"]);
      return [
        {
          providerAccountId: id,
          name: str(a["official_name"]) ?? str(a["name"]),
          currency: currency.toUpperCase(),
          identifiers: mask !== null ? { mask } : {},
        },
      ];
    });
  }

  async sync(
    creds: CredentialHolder,
    account: BankFeedSyncAccount,
    state: string | null,
    now: Date,
  ): Promise<BankFeedSyncPage> {
    const accessToken = this.tokenOf(creds);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const transactions: FeedTransaction[] = [];
      const removed: string[] = [];
      const modified: string[] = [];
      let cursor = plaidAccountCursor(state);
      let more = false;
      try {
        for (let page = 0; page < PLAID_SYNC_PAGES_PER_CALL; page += 1) {
          const body = await this.call("/transactions/sync", {
            access_token: accessToken,
            count: PLAID_SYNC_COUNT,
            ...(cursor !== null ? { cursor } : {}),
            // The account's own stream (ADR-0631): adding or removing another account on the item
            // neither replays nor skips this one's transactions, and none of theirs is read here.
            options: { account_id: account.providerAccountId },
          });
          // Kept as a backstop: the stream is this account's, so this filters nothing it was asked for.
          const mine = (key: string): Readonly<Record<string, unknown>>[] =>
            (Array.isArray(body[key]) ? (body[key] as unknown[]).map(rec) : []).filter(
              (t) => t["account_id"] === account.providerAccountId,
            );
          for (const t of mine("added")) {
            if (t["pending"] === true) continue;
            const id = str(t["transaction_id"]);
            const bookingDate = isoDateOf(t["date"]);
            const out = decimalOf(t["amount"]);
            if (id === null || bookingDate === null || out === null) continue;
            transactions.push({
              externalId: `plaid:${id}`.slice(0, 120),
              bookingDate,
              valueDate: null,
              amount: negateDecimal(out),
              currency: (str(t["iso_currency_code"]) ?? account.currency).toUpperCase(),
              description: clip(t["name"], 500),
              counterparty: clip(t["merchant_name"], 200),
              reference: null,
            });
          }
          for (const t of mine("modified")) {
            const id = str(t["transaction_id"]);
            if (id !== null && t["pending"] !== true) modified.push(`plaid:${id}`);
          }
          for (const t of mine("removed")) {
            const id = str(t["transaction_id"]);
            if (id !== null) removed.push(`plaid:${id}`);
          }
          cursor = str(body["next_cursor"]) ?? cursor;
          more = body["has_more"] === true;
          if (!more) break;
        }
        // Balances once the transactions are in hand, and only on the page that ends the sync.
        const b = more
          ? { balances: [] }
          : await balancesOrProblem(() => this.balances(accessToken, account, now));
        return {
          transactions,
          ...b,
          state: cursor === null ? null : `${PLAID_ACCOUNT_CURSOR_PREFIX}${cursor}`,
          more,
          removedExternalIds: removed,
          modifiedExternalIds: modified,
        };
      } catch (err) {
        // Plaid's rule: data that changed mid-pagination restarts the loop from where this call began.
        if (err instanceof BankFeedError && err.code === "plaid_sync_mutation" && attempt < 2)
          continue;
        throw err;
      }
    }
    throw new BankFeedError(
      "retryable",
      "plaid_sync_mutation",
      "Plaid's data kept changing during the sync",
    );
  }

  /**
   * The account's balances (ADR-0619) from `/accounts/get`, which "retrieves cached information,
   * rather than extracting fresh information from the institution" (https://plaid.com/docs/api/accounts/),
   * so it costs no real-time balance call. `balances.current` is "the total amount of funds in or owed
   * by the account" and `balances.available` "the amount of funds available to be withdrawn … as
   * determined by the financial institution": an interim booked and an interim available balance.
   * Only a `depository` account's are recorded, because for a credit or loan account `current` is what
   * is **owed**, whose sign a bank statement would state the other way round. Plaid dates a cached
   * balance for one institution only, so each is dated today.
   */
  private async balances(
    accessToken: string,
    account: BankFeedSyncAccount,
    now: Date,
  ): Promise<FeedBalance[]> {
    const got = await this.call("/accounts/get", { access_token: accessToken });
    const a = (Array.isArray(got["accounts"]) ? (got["accounts"] as unknown[]).map(rec) : []).find(
      (x) => x["account_id"] === account.providerAccountId,
    );
    if (a === undefined || a["type"] !== "depository") return [];
    const b = rec(a["balances"]);
    const currency = (str(b["iso_currency_code"]) ?? account.currency).toUpperCase();
    const date = todayOf(now);
    const out: FeedBalance[] = [];
    for (const [field, balanceType] of [
      ["current", "interim_booked"],
      ["available", "interim_available"],
    ] as const) {
      const amount = decimalOf(b[field]);
      if (amount === null) continue;
      out.push({
        balanceType,
        statementReference: `plaid:${balanceType}:${date}`,
        closingDate: date,
        closingBalance: amount,
        currency,
        fileFormat: "open_banking",
      });
    }
    return out;
  }

  /**
   * Removes the item at Plaid (ADR-0619): `/item/remove`, after which the "access_token … is no longer
   * valid and cannot be used to access any data that was associated with the Item"
   * (https://plaid.com/docs/api/items/). Plaid notes that some OAuth institutions may still list the
   * connection in their own permission manager; ending it there is the person's, at their bank.
   */
  async revoke(creds: CredentialHolder): Promise<void> {
    await this.call("/item/remove", { access_token: this.tokenOf(creds) });
  }

  private async keyFor(kid: string): Promise<KeyObject | null> {
    const cached = this.keys.get(kid);
    const nowS = Math.floor(this.now().getTime() / 1000);
    if (cached !== undefined && (cached.expiredAt === null || cached.expiredAt > nowS))
      return cached.key;
    const got = rec((await this.call("/webhook_verification_key/get", { key_id: kid }))["key"]);
    if (
      got["alg"] !== "ES256" ||
      got["crv"] !== "P-256" ||
      str(got["x"]) === null ||
      str(got["y"]) === null
    )
      return null;
    const expired = typeof got["expired_at"] === "number" ? got["expired_at"] : null;
    if (expired !== null && expired <= nowS) return null;
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: got["x"] as string, y: got["y"] as string },
      format: "jwk",
    });
    this.keys.set(kid, { key, expiredAt: expired });
    return key;
  }

  /** Verifies a webhook's `Plaid-Verification` JWT against the body it came with. */
  async verifyWebhook(jwt: string | null, body: Uint8Array): Promise<PlaidWebhookVerdict> {
    if (jwt === null) return { ok: false, reason: "header_missing" };
    const parts = jwt.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed" };
    const [h, p, s] = parts as [string, string, string];
    let header: Readonly<Record<string, unknown>>;
    let payload: Readonly<Record<string, unknown>>;
    try {
      header = rec(JSON.parse(Buffer.from(h, "base64url").toString("utf8")));
      payload = rec(JSON.parse(Buffer.from(p, "base64url").toString("utf8")));
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (header["alg"] !== "ES256") return { ok: false, reason: "algorithm" };
    const kid = str(header["kid"]);
    if (kid === null || !/^[A-Za-z0-9_-]{1,200}$/.test(kid)) return { ok: false, reason: "kid" };
    let key: KeyObject | null;
    try {
      key = await this.keyFor(kid);
    } catch {
      return { ok: false, reason: "key_unavailable" };
    }
    if (key === null) return { ok: false, reason: "key" };
    const signature = Buffer.from(s, "base64url");
    if (
      signature.length !== 64 ||
      !verifySignature(
        "sha256",
        Buffer.from(`${h}.${p}`),
        { key, dsaEncoding: "ieee-p1363" },
        signature,
      )
    ) {
      return { ok: false, reason: "signature" };
    }
    const iat = payload["iat"];
    const nowS = Math.floor(this.now().getTime() / 1000);
    if (typeof iat !== "number" || iat > nowS + 60 || nowS - iat > PLAID_WEBHOOK_MAX_AGE_SECONDS)
      return { ok: false, reason: "stale" };
    const claimed = str(payload["request_body_sha256"]);
    const actual = createHash("sha256").update(body).digest("hex");
    if (
      claimed === null ||
      claimed.length !== actual.length ||
      !timingSafeEqual(Buffer.from(claimed), Buffer.from(actual))
    ) {
      return { ok: false, reason: "body" };
    }
    return { ok: true };
  }
}
