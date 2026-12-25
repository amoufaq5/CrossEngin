import {
  BankFeedError,
  clip,
  decimalOf,
  defaultBankFeedFetch,
  isoDateOf,
  negateDecimal,
  rec,
  requestJson,
  str,
  todayOf,
  windowStart,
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

/**
 * Lean Technologies (ADR-0616): open banking in Saudi Arabia (SAMA-licensed) and the UAE.
 *
 * From Lean's public documentation (cited in the ADR): a backend token by OAuth client credentials
 * (`POST {auth}/oauth2/token`, `scope=api`, or `scope=customer.<customer_id>` for the Link SDK); a
 * Customer per company (`POST /customers/v1` with our `app_user_id`); the company connects its bank in
 * Lean's Link SDK, which makes an Entity; data is read from `/data/v2/accounts`, `…/balances` and
 * `…/transactions` by `entity_id`, paged by `page`/`size`.
 *
 * `app_user_id` is the company's id **sealed** (`sealTenantToken`), which is what Lean's webhook lets
 * this deployment route back to the company without storing Lean's customer id readable anywhere.
 */

export const LEAN_ENVIRONMENTS = {
  sandbox: { auth: "https://auth.sandbox.sa.leantech.me", api: "https://sandbox.sa.leantech.me" },
  production: { auth: "https://auth.sa.leantech.me", api: "https://api2.sa.leantech.me" },
} as const;

/** What the Link SDK is asked for: enough to read accounts, balances and booked transactions. */
export const LEAN_PERMISSIONS = ["accounts", "balance", "transactions"] as const;

export interface LeanProviderOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly environment: "sandbox" | "production";
  /** Overrides, for a stand-in or a regional host; both default to the environment's. */
  readonly authUrl?: string;
  readonly apiUrl?: string;
  readonly fetch?: BankFeedFetch;
  readonly now?: () => Date;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 200;

export class LeanProvider implements BankFeedProvider {
  readonly name = "lean" as const;
  readonly baseUrl: string;
  readonly environment: "sandbox" | "production";
  private readonly authUrl: string;
  private readonly fetchFn: BankFeedFetch;
  private readonly now: () => Date;
  private token: { value: string; until: number } | null = null;

  constructor(private readonly options: LeanProviderOptions) {
    this.environment = options.environment;
    this.baseUrl = (options.apiUrl ?? LEAN_ENVIRONMENTS[options.environment].api).replace(
      /\/+$/,
      "",
    );
    this.authUrl = (options.authUrl ?? LEAN_ENVIRONMENTS[options.environment].auth).replace(
      /\/+$/,
      "",
    );
    this.fetchFn = options.fetch ?? defaultBankFeedFetch;
    this.now = options.now ?? (() => new Date());
  }

  private async oauth(scope: string): Promise<{ token: string; expiresIn: number }> {
    const body = new URLSearchParams({
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
      grant_type: "client_credentials",
      scope,
    }).toString();
    const r = await requestJson(this.fetchFn, "Lean", `${this.authUrl}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const token = str(rec(r.body)["access_token"]);
    if (r.status !== 200 || token === null) {
      throw new BankFeedError(
        "rejected",
        "lean_token_refused",
        `Lean refused the client credentials (${r.status.toString()})`,
      );
    }
    const expiresIn = Number(rec(r.body)["expires_in"]);
    return { token, expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600 };
  }

  /** The `api`-scoped token, cached until a minute before it expires (Lean recommends caching it). */
  private async apiToken(): Promise<string> {
    const at = this.now().getTime();
    if (this.token !== null && this.token.until > at) return this.token.value;
    const t = await this.oauth("api");
    this.token = { value: t.token, until: at + (t.expiresIn - 60) * 1000 };
    return t.token;
  }

  private async call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const token = await this.apiToken();
    const r = await requestJson(this.fetchFn, "Lean", `${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const status = str(rec(r.body)["status"]);
    // Lean's data API answers a consent that expired, was revoked or suspended with CONSENT_EXPIRED
    // (403), and an entity that no longer exists with UNKNOWN_ENTITY (404): either way the company
    // must connect its bank again.
    if (status === "CONSENT_EXPIRED" || status === "RECONNECT_REQUIRED" || r.status === 403) {
      throw new BankFeedError(
        "consent_ended",
        "lean_consent_ended",
        "Lean says the bank consent has expired or was revoked",
      );
    }
    if (status === "UNKNOWN_ENTITY") {
      throw new BankFeedError(
        "consent_ended",
        "lean_entity_unknown",
        "Lean no longer holds this bank connection",
      );
    }
    if (r.status === 202 || status === "PENDING" || status === "PROCESSING_STARTED") {
      throw new BankFeedError(
        "retryable",
        "lean_data_pending",
        "Lean is still retrieving this account's data from the bank",
      );
    }
    if (status === "FAILED") {
      throw new BankFeedError(
        "retryable",
        "lean_bank_issue",
        "Lean could not retrieve the data from the bank this time",
      );
    }
    if (r.status >= 400) {
      throw new BankFeedError(
        "rejected",
        `lean_http_${r.status.toString()}`,
        `Lean refused the request (${r.status.toString()}${status !== null ? ` ${status}` : ""})`,
      );
    }
    return r;
  }

  async start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart> {
    let customerId = str(rec(ctx.reconnecting)["customerId"]);
    if (customerId === null) {
      const created = await this.call("POST", "/customers/v1", { app_user_id: ctx.tenantToken });
      customerId = str(rec(created.body)["customer_id"]);
      if (customerId === null)
        throw new BankFeedError(
          "rejected",
          "lean_customer_unreadable",
          "Lean answered without a customer id",
        );
    }
    // A customer-scoped token for the Link SDK, minted just before it is opened (it needs ten minutes).
    const customerToken = await this.oauth(`customer.${customerId}`);
    return {
      credentials: { customerId },
      lookupHandle: customerId,
      action: {
        kind: "lean_sdk",
        config: {
          app_token: this.options.clientId,
          customer_id: customerId,
          access_token: customerToken.token,
          permissions: [...LEAN_PERMISSIONS],
          sandbox: this.environment === "sandbox",
          success_redirect_url: `${ctx.returnUrl}?provider=lean&connection=${ctx.connectionId}&outcome=success`,
          fail_redirect_url: `${ctx.returnUrl}?provider=lean&connection=${ctx.connectionId}&outcome=failure`,
        },
      },
    };
  }

  /**
   * Finds the Entity the company's connection made. Lean names it in the `entity.created` webhook and
   * nowhere in the browser's return, so this asks Lean for the customer's entities and takes the one
   * named (a webhook) or the newest. None yet is a retryable answer: the webhook completes it later.
   */
  async complete(
    pending: ProviderCredentials,
    returned: Readonly<Record<string, string>>,
  ): Promise<BankFeedConnectComplete> {
    const customerId = str(rec(pending)["customerId"]);
    if (customerId === null)
      throw new BankFeedError(
        "rejected",
        "lean_customer_missing",
        "this connection holds no Lean customer",
      );
    const r = await this.call("GET", `/customers/v1/${encodeURIComponent(customerId)}/entities`);
    const list = Array.isArray(r.body)
      ? r.body
      : Array.isArray(rec(r.body)["data"])
        ? (rec(r.body)["data"] as unknown[])
        : [];
    const entities = list.map(rec).filter((e) => str(e["id"]) !== null);
    const named = returned["entityId"];
    const entity =
      named !== undefined
        ? entities.find((e) => e["id"] === named)
        : [...entities].sort((a, b) =>
            textOf(b["created_at"]).localeCompare(textOf(a["created_at"])),
          )[0];
    if (entity === undefined) {
      throw new BankFeedError(
        "retryable",
        "lean_entity_not_yet",
        "Lean has not yet recorded the bank connection; it completes when Lean reports it",
      );
    }
    const consent = (Array.isArray(entity["consents"]) ? (entity["consents"] as unknown[]) : [])
      .map(rec)
      .find((c) => c["consent_status"] === "ACTIVE");
    if (
      consent === undefined &&
      Array.isArray(entity["consents"]) &&
      (entity["consents"] as unknown[]).length > 0
    ) {
      throw new BankFeedError(
        "consent_ended",
        "lean_consent_not_active",
        "the bank connection's consent is not active",
      );
    }
    return {
      credentials: { customerId, entityId: String(entity["id"]) },
      lookupHandle: customerId,
      consentExpiresAt: str(consent?.["expiration_date_time"]),
    };
  }

  /**
   * Deletes the connection's entity at Lean (ADR-0619): `DELETE /customers/v1/{customer_id}/entities/{entity_id}`
   * with `{"reason": "USER_REQUESTED"}`, the value Lean's reference says always to pass
   * (https://docs.leantech.me/reference/deleteentity). A connection that never finished connecting holds
   * no entity, so there is nothing at Lean to revoke; the customer itself is left, as it holds no consent.
   */
  async revoke(creds: CredentialHolder): Promise<void> {
    const c = rec(creds.current());
    const customerId = str(c["customerId"]);
    const entityId = str(c["entityId"]);
    if (customerId === null || entityId === null) return;
    await this.call(
      "DELETE",
      `/customers/v1/${encodeURIComponent(customerId)}/entities/${encodeURIComponent(entityId)}`,
      { reason: "USER_REQUESTED" },
    );
  }

  /** The `app_user_id` Lean holds for a customer, which is how a webhook is routed to its company. */
  async appUserIdOf(customerId: string): Promise<string | null> {
    const r = await this.call("GET", `/customers/v1/${encodeURIComponent(customerId)}`);
    return str(rec(r.body)["app_user_id"]);
  }

  private entityOf(creds: CredentialHolder): string {
    const entityId = str(rec(creds.current())["entityId"]);
    if (entityId === null)
      throw new BankFeedError(
        "rejected",
        "lean_entity_missing",
        "this connection has not finished connecting",
      );
    return entityId;
  }

  private async paged(
    path: string,
    query: Record<string, string>,
    key: string,
  ): Promise<Readonly<Record<string, unknown>>[]> {
    const out: Readonly<Record<string, unknown>>[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({
        ...query,
        page: page.toString(),
        size: PAGE_SIZE.toString(),
      });
      const r = await this.call("GET", `${path}?${qs.toString()}`);
      const data = rec(rec(r.body)["data"]);
      const items = Array.isArray(data[key]) ? (data[key] as unknown[]).map(rec) : [];
      out.push(...items);
      const p = rec(data["page"]);
      const totalPages = Number(p["total_pages"]);
      if (!Number.isFinite(totalPages) || page + 1 >= totalPages || items.length === 0) return out;
    }
    throw new BankFeedError(
      "rejected",
      "lean_too_many_pages",
      `Lean returned more than ${MAX_PAGES.toString()} pages`,
    );
  }

  async accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]> {
    const accounts = await this.paged(
      "/data/v2/accounts",
      { entity_id: this.entityOf(creds) },
      "accounts",
    );
    return accounts.flatMap((a): FeedAccount[] => {
      const id = str(a["account_id"]);
      const currency = str(a["currency"]);
      if (id === null || currency === null) return [];
      const idents = (Array.isArray(a["account"]) ? (a["account"] as unknown[]) : []).map(rec);
      const iban = str(idents.find((i) => i["scheme_name"] === "IBAN")?.["identification"]);
      const bban = str(idents.find((i) => i["scheme_name"] === "BBAN")?.["identification"]);
      return [
        {
          providerAccountId: id,
          name: str(a["nickname"]) ?? str(a["account_sub_type"]),
          currency: currency.toUpperCase(),
          identifiers: {
            ...(iban !== null ? { iban } : {}),
            ...(bban !== null ? { accountNumber: bban } : {}),
          },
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
    const entityId = this.entityOf(creds);
    const from = windowStart(state, now);
    const to = todayOf(now);
    const path = `/data/v2/accounts/${encodeURIComponent(account.providerAccountId)}`;
    const rows = await this.paged(
      `${path}/transactions`,
      { entity_id: entityId, start_date: from, end_date: to },
      "transactions",
    );
    const transactions: FeedTransaction[] = [];
    for (const t of rows) {
      // Booked only: a pending line can still change or disappear, and a statement line cannot.
      if (t["status"] !== "BOOKED") continue;
      const id = str(t["transaction_id"]);
      const bookingDate = isoDateOf(t["booking_date_time"]);
      const amount = rec(t["amount"]);
      const figure = decimalOf(amount["amount"]);
      const indicator = t["credit_debit_indicator"];
      if (
        id === null ||
        bookingDate === null ||
        figure === null ||
        (indicator !== "CREDIT" && indicator !== "DEBIT")
      )
        continue;
      const credit = indicator === "CREDIT";
      const counterparty = credit
        ? str(rec(t["debtor_account"])["name"])
        : (str(rec(t["creditor_account"])["name"]) ??
          str(rec(t["merchant_details"])["merchant_name"]));
      transactions.push({
        externalId: `lean:${id}`,
        bookingDate,
        valueDate: isoDateOf(t["value_date_time"]),
        amount: credit ? figure.replace(/^-/, "") : negateDecimal(figure.replace(/^-/, "")),
        currency: (str(amount["currency"]) ?? account.currency).toUpperCase(),
        description: clip(t["transaction_information"], 500),
        counterparty: clip(counterparty, 200),
        reference: clip(t["transaction_reference"], 140),
      });
    }
    const balances: FeedBalance[] = [];
    const balanceRows = await this.paged(`${path}/balances`, { entity_id: entityId }, "balances");
    for (const b of balanceRows) {
      // Only a booked closing balance is a statement balance; an interim or available one is a moment
      // in a day whose later lines would make the reconciliation report money that is not missing.
      if (b["type"] !== "CLOSING_BOOKED") continue;
      const date = isoDateOf(b["date_time"]);
      const amount = rec(b["amount"]);
      const figure = decimalOf(amount["amount"]);
      if (date === null || figure === null) continue;
      const signed =
        b["credit_debit_indicator"] === "DEBIT" ? negateDecimal(figure.replace(/^-/, "")) : figure;
      balances.push({
        statementReference: `lean:closing:${date}`,
        closingDate: date,
        closingBalance: signed,
        currency: (str(amount["currency"]) ?? account.currency).toUpperCase(),
      });
    }
    return { transactions, balances, state: to, more: false };
  }
}

/** A timestamp field as text for ordering; anything that is not a string orders first. */
function textOf(v: unknown): string {
  return typeof v === "string" ? v : "";
}
