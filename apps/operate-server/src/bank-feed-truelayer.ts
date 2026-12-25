import { createHash, randomBytes } from "node:crypto";

import {
  BankFeedError,
  balancesOrProblem,
  clip,
  decimalOf,
  defaultBankFeedFetch,
  isoDateOf,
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
 * TrueLayer's Data API v1 (ADR-0616), UK open banking.
 *
 * From TrueLayer's public documentation (cited in the ADR): an auth link to `https://auth.truelayer.com/`
 * with `response_type=code`, `scope=accounts balance transactions offline_access`, `providers` and a
 * `state`; the browser returns with a `code` exchanged at `POST {auth}/connect/token`
 * (`grant_type=authorization_code`); the one-hour access token is renewed with the refresh token
 * (`grant_type=refresh_token`), which returns a new refresh token as well; data from
 * `/data/v1/accounts` and `/data/v1/accounts/{id}/transactions?from=&to=` (settled transactions only —
 * pending ones are a separate endpoint this never calls). A UK connection lasts at most 90 days before
 * the company must reconfirm it; `/data/v1/me` states `consent_expires_at`.
 *
 * TrueLayer's Data API v1 sends no signed webhooks of its own (its webhooks there are completion
 * notices for asynchronous calls this does not make), so a TrueLayer feed is synced on the schedule
 * and by "Sync now" only.
 */

export const TRUELAYER_ENVIRONMENTS = {
  sandbox: { auth: "https://auth.truelayer-sandbox.com", api: "https://api.truelayer-sandbox.com" },
  production: { auth: "https://auth.truelayer.com", api: "https://api.truelayer.com" },
} as const;

export const TRUELAYER_SCOPE = "accounts balance transactions offline_access";
/** The providers offered in the auth dialog: every UK open-banking bank, or the mock bank in sandbox. */
export const TRUELAYER_DEFAULT_PROVIDERS = {
  sandbox: "uk-cs-mock uk-ob-all",
  production: "uk-ob-all",
} as const;

export interface TrueLayerProviderOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly environment: "sandbox" | "production";
  readonly authUrl?: string;
  readonly apiUrl?: string;
  readonly providers?: string;
  readonly fetch?: BankFeedFetch;
  readonly now?: () => Date;
}

/** TrueLayer answers a lapsed or revoked consent with these on a data call or a refresh. */
const CONSENT_ENDED_ERRORS = new Set([
  "access_denied",
  "sca_exceeded",
  "invalid_grant",
  "consent_expired",
]);

export class TrueLayerProvider implements BankFeedProvider {
  readonly name = "truelayer" as const;
  readonly baseUrl: string;
  readonly environment: "sandbox" | "production";
  private readonly authUrl: string;
  private readonly fetchFn: BankFeedFetch;
  private readonly now: () => Date;

  constructor(private readonly options: TrueLayerProviderOptions) {
    this.environment = options.environment;
    this.baseUrl = (options.apiUrl ?? TRUELAYER_ENVIRONMENTS[options.environment].api).replace(
      /\/+$/,
      "",
    );
    this.authUrl = (options.authUrl ?? TRUELAYER_ENVIRONMENTS[options.environment].auth).replace(
      /\/+$/,
      "",
    );
    this.fetchFn = options.fetch ?? defaultBankFeedFetch;
    this.now = options.now ?? (() => new Date());
  }

  start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart> {
    // The state carries the connection, so the return page knows which one to complete, and a nonce
    // only this connection's pending credentials hold, so a forged return cannot complete it.
    const nonce = randomBytes(16).toString("hex");
    const state = `${ctx.connectionId}.${nonce}`;
    const qs = new URLSearchParams({
      response_type: "code",
      client_id: this.options.clientId,
      redirect_uri: ctx.returnUrl,
      scope: TRUELAYER_SCOPE,
      state,
      providers: this.options.providers ?? TRUELAYER_DEFAULT_PROVIDERS[this.environment],
    });
    return Promise.resolve({
      credentials: { stateDigest: createHash("sha256").update(state).digest("hex") },
      lookupHandle: null,
      action: { kind: "redirect", url: `${this.authUrl}/?${qs.toString().replace(/\+/g, "%20")}` },
    });
  }

  private async token(form: Record<string, string>): Promise<ProviderCredentials> {
    const r = await requestJson(this.fetchFn, "TrueLayer", `${this.authUrl}/connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        ...form,
      }).toString(),
    });
    const body = rec(r.body);
    if (r.status === 400 && body["error"] === "invalid_grant") {
      throw new BankFeedError(
        "consent_ended",
        "truelayer_invalid_grant",
        "TrueLayer no longer accepts this connection's grant; reconnect the bank",
      );
    }
    const access = str(body["access_token"]);
    const refresh = str(body["refresh_token"]);
    if (r.status !== 200 || access === null) {
      throw new BankFeedError(
        "rejected",
        "truelayer_token_refused",
        `TrueLayer refused the token request (${r.status.toString()})`,
      );
    }
    const expiresIn = Number(body["expires_in"]);
    return {
      accessToken: access,
      refreshToken: refresh ?? form["refresh_token"] ?? null,
      accessExpiresAt:
        this.now().getTime() +
        (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
    };
  }

  async complete(
    pending: ProviderCredentials,
    returned: Readonly<Record<string, string>>,
    ctx: BankFeedConnectContext,
  ): Promise<BankFeedConnectComplete> {
    const code = returned["code"];
    const state = returned["state"] ?? "";
    if (code === undefined || code.length === 0)
      throw new BankFeedError(
        "rejected",
        "truelayer_code_missing",
        "no authorisation code was returned",
      );
    if (createHash("sha256").update(state).digest("hex") !== rec(pending)["stateDigest"]) {
      throw new BankFeedError(
        "rejected",
        "truelayer_state_mismatch",
        "the returned state is not this connection's",
      );
    }
    const credentials = await this.token({
      grant_type: "authorization_code",
      redirect_uri: ctx.returnUrl,
      code,
    });
    if (credentials["refreshToken"] === null) {
      throw new BankFeedError(
        "rejected",
        "truelayer_no_refresh_token",
        "TrueLayer issued no refresh token, so the feed could not run past an hour (offline_access)",
      );
    }
    // Reading the consent's expiry can itself refresh the access token, and TrueLayer rotates the
    // refresh token on every refresh, so the credentials stored are whatever this call ends holding.
    let held = credentials;
    const me = await this.data(
      { current: () => held, replace: (next) => Promise.resolve(void (held = next)) },
      "/data/v1/me",
    );
    const first = rec(
      (Array.isArray(rec(me)["results"]) ? (rec(me)["results"] as unknown[]) : [])[0],
    );
    return {
      credentials: held,
      lookupHandle: null,
      consentExpiresAt: str(first["consent_expires_at"]),
    };
  }

  /** A current access token, refreshed (and the rotated refresh token stored at once) when it is near expiry. */
  private async accessToken(creds: CredentialHolder, force = false): Promise<string> {
    const c = rec(creds.current());
    const access = str(c["accessToken"]);
    const until = Number(c["accessExpiresAt"]);
    if (
      !force &&
      access !== null &&
      Number.isFinite(until) &&
      until - 60_000 > this.now().getTime()
    )
      return access;
    const refresh = str(c["refreshToken"]);
    if (refresh === null)
      throw new BankFeedError(
        "consent_ended",
        "truelayer_no_refresh_token",
        "this connection holds no refresh token",
      );
    const next = await this.token({ grant_type: "refresh_token", refresh_token: refresh });
    await creds.replace(next);
    return String(next["accessToken"]);
  }

  private async data(creds: CredentialHolder, path: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.accessToken(creds, attempt > 0);
      const r = await requestJson(this.fetchFn, "TrueLayer", `${this.baseUrl}${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
      if (r.status === 200) return r.body;
      const error = str(rec(r.body)["error"]);
      if (r.status === 401 && attempt === 0) continue; // an access token rejected early: refresh once
      if (r.status === 403 || (error !== null && CONSENT_ENDED_ERRORS.has(error))) {
        throw new BankFeedError(
          "consent_ended",
          `truelayer_${error ?? "forbidden"}`,
          "TrueLayer says the connection's consent has ended; reconnect the bank",
        );
      }
      throw new BankFeedError(
        "rejected",
        `truelayer_http_${r.status.toString()}`,
        `TrueLayer refused the request (${r.status.toString()}${error !== null ? ` ${error}` : ""})`,
      );
    }
    throw new BankFeedError(
      "consent_ended",
      "truelayer_unauthorised",
      "TrueLayer refused a freshly refreshed access token",
    );
  }

  private results(body: unknown): Readonly<Record<string, unknown>>[] {
    const r = rec(body)["results"];
    return Array.isArray(r) ? r.map(rec) : [];
  }

  async accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]> {
    return this.results(await this.data(creds, "/data/v1/accounts")).flatMap((a): FeedAccount[] => {
      const id = str(a["account_id"]);
      const currency = str(a["currency"]);
      if (id === null || currency === null) return [];
      const n = rec(a["account_number"]);
      const iban = str(n["iban"]);
      const number = str(n["number"]);
      return [
        {
          providerAccountId: id,
          name: str(a["display_name"]),
          currency: currency.toUpperCase(),
          identifiers: {
            ...(iban !== null ? { iban } : {}),
            ...(number !== null ? { accountNumber: number } : {}),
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
    const from = windowStart(state, now);
    const to = todayOf(now);
    const me = this.results(await this.data(creds, "/data/v1/me"))[0];
    const consentExpiresAt = str(me?.["consent_expires_at"]);
    const qs = new URLSearchParams({ from, to });
    const rows = this.results(
      await this.data(
        creds,
        `/data/v1/accounts/${encodeURIComponent(account.providerAccountId)}/transactions?${qs.toString()}`,
      ),
    );
    const transactions: FeedTransaction[] = [];
    for (const t of rows) {
      // `transaction_id` "may change between requests"; the normalised provider id is TrueLayer's own
      // stable identifier, and a stable id is what makes a re-sync write nothing twice.
      const id =
        str(t["normalised_provider_transaction_id"]) ??
        str(t["provider_transaction_id"]) ??
        str(t["transaction_id"]);
      const bookingDate = isoDateOf(t["timestamp"]);
      const amount = decimalOf(t["amount"]);
      if (id === null || bookingDate === null || amount === null) continue;
      transactions.push({
        externalId: `tl:${id}`,
        bookingDate,
        valueDate: null,
        amount,
        currency: (str(t["currency"]) ?? account.currency).toUpperCase(),
        description: clip(t["description"], 500),
        counterparty: clip(t["merchant_name"], 200),
        reference: clip(rec(t["meta"])["provider_reference"], 140),
      });
    }
    const b = await balancesOrProblem(() => this.balances(creds, account, now));
    return { transactions, ...b, state: to, more: false, consentExpiresAt };
  }

  /**
   * The account's balance (ADR-0619), from `GET /data/v1/accounts/{account_id}/balance`
   * (https://docs.truelayer.com/reference/getaccountbalance): `current` is "the amount of funds within
   * the account. This does not include any pending transactions", which is an interim booked balance,
   * and `available` "takes into account any pending transactions and includes any overdraft facility",
   * an interim available one. Neither is what a day closed at, so neither is recorded as a closing
   * balance; each is dated by its `update_timestamp`, or today when TrueLayer omits it.
   */
  private async balances(
    creds: CredentialHolder,
    account: BankFeedSyncAccount,
    now: Date,
  ): Promise<FeedBalance[]> {
    const b = this.results(
      await this.data(
        creds,
        `/data/v1/accounts/${encodeURIComponent(account.providerAccountId)}/balance`,
      ),
    )[0];
    if (b === undefined) return [];
    const date = isoDateOf(b["update_timestamp"]) ?? todayOf(now);
    const currency = (str(b["currency"]) ?? account.currency).toUpperCase();
    const out: FeedBalance[] = [];
    for (const [field, balanceType] of [
      ["current", "interim_booked"],
      ["available", "interim_available"],
    ] as const) {
      const amount = decimalOf(b[field]);
      if (amount === null) continue;
      out.push({
        balanceType,
        statementReference: `tl:${balanceType}:${date}`,
        closingDate: date,
        closingBalance: amount,
        currency,
        fileFormat: "open_banking",
      });
    }
    return out;
  }

  /**
   * Deletes the credential at TrueLayer (ADR-0619): `DELETE {auth}/api/delete` with the connection's
   * access token, "Delete a connection to a user's accounts"
   * (https://docs.truelayer.com/reference/deletecredential). The access token is refreshed first when
   * it has lapsed, as for any call; a refresh TrueLayer refuses (`invalid_grant`) means it already holds
   * no live consent, which reaches the caller as `consent_ended`.
   */
  async revoke(creds: CredentialHolder): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.accessToken(creds, attempt > 0);
      const r = await requestJson(this.fetchFn, "TrueLayer", `${this.authUrl}/api/delete`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
      if (r.status >= 200 && r.status < 300) return;
      if (r.status === 401 && attempt === 0) continue;
      const error = str(rec(r.body)["error"]);
      if (r.status === 403 || (error !== null && CONSENT_ENDED_ERRORS.has(error))) {
        throw new BankFeedError(
          "consent_ended",
          `truelayer_${error ?? "forbidden"}`,
          "TrueLayer holds no live consent for this connection",
        );
      }
      throw new BankFeedError(
        "rejected",
        `truelayer_http_${r.status.toString()}`,
        `TrueLayer refused the deletion (${r.status.toString()}${error !== null ? ` ${error}` : ""})`,
      );
    }
    throw new BankFeedError(
      "consent_ended",
      "truelayer_unauthorised",
      "TrueLayer refused a freshly refreshed access token",
    );
  }
}
