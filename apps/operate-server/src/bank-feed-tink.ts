import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import {
  BankFeedError,
  balancesOrProblem,
  clip,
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
 * Tink (ADR-0616), UK open banking, continuous access. From Tink's public documentation (cited in the
 * ADR): a client access token from `POST /api/v1/oauth/token` (`client_credentials`); a Tink user per
 * connection from `POST /api/v1/user/create`; a delegated authorization code from
 * `POST /api/v1/oauth/authorization-grant/delegate` (Tink Link's fixed `actor_client_id`) for the Tink
 * Link URL `link.tink.com/1.0/transactions/connect-accounts`, which returns the browser with a
 * `credentials_id`. Data is read with a user access token minted on demand —
 * `POST /api/v1/oauth/authorization-grant` for the user, then the code exchanged — so no user token or
 * refresh token is ever stored: the connection holds only the Tink user id and the credentials id.
 * Accounts from `/data/v2/accounts`, booked transactions from `/data/v2/transactions` (`pageToken`),
 * the consent's state and session expiry from `/api/v1/provider-consents`.
 *
 * The Tink user's `external_user_id` is the company's token sealed by this deployment, hex-encoded,
 * so a Tink webhook (`X-Tink-Signature: t=…,v1=…`, HMAC-SHA256 over `t.body`) is routed to its
 * company with no lookup across companies.
 */

export const TINK_DEFAULT_API_URL = "https://api.tink.com";
export const TINK_DEFAULT_LINK_URL = "https://link.tink.com";
/** Tink Link's own client id, which a delegated grant names (Tink's documentation; it never changes). */
export const TINK_LINK_ACTOR_CLIENT_ID = "df05e4b379934cd09963197cc855bfe9";
export const TINK_MAX_PAGES = 50;
export const TINK_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

const DELEGATE_SCOPE =
  "authorization:read,authorization:grant,credentials:refresh,credentials:read,credentials:write,providers:read,user:read";
const DATA_SCOPE = "accounts:read,balances:read,transactions:read,provider-consents:read";
/** A consent in one of these states will not refresh until a person reconnects it. */
const CONSENT_ENDED_STATUSES = new Set([
  "AUTHENTICATION_ERROR",
  "SESSION_EXPIRED",
  "DELETED",
  "PERMANENT_ERROR",
  "DISABLED",
]);

export interface TinkProviderOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly apiUrl?: string;
  readonly linkUrl?: string;
  readonly market?: string;
  readonly fetch?: BankFeedFetch;
}

/** A Tink amount (`unscaledValue` × 10^−`scale`) as decimal text, or null when it does not fit the ledger's places. */
export function tinkAmount(value: unknown): string | null {
  const v = rec(value);
  const raw = v["unscaledValue"];
  const unscaled =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" && Number.isSafeInteger(raw)
        ? raw.toString()
        : "";
  const scale = Number(v["scale"] ?? NaN);
  if (!/^-?\d{1,18}$/.test(unscaled) || !Number.isInteger(scale) || scale < -10 || scale > 18)
    return null;
  const negative = unscaled.startsWith("-");
  let digits = negative ? unscaled.slice(1) : unscaled;
  let text: string;
  if (scale <= 0) {
    text = digits + "0".repeat(-scale);
  } else {
    digits = digits.padStart(scale + 1, "0");
    const int = digits.slice(0, digits.length - scale);
    const frac = digits.slice(digits.length - scale).replace(/0+$/, "");
    if (frac.length > 3) return null;
    text = frac.length === 0 ? int : `${int}.${frac}`;
  }
  text = text.replace(/^0+(?=\d)/, "");
  return negative && !/^0(\.0+)?$/.test(text) ? `-${text}` : text;
}

/** Tink's signature over `t.body`, within the tolerance, compared in constant time. */
export function verifyTinkSignature(
  body: Uint8Array,
  header: string | null,
  secret: string,
  nowSeconds: number,
): boolean {
  if (header === null) return false;
  let t: string | null = null;
  const sigs: string[] = [];
  for (const kv of header.split(",")) {
    const [k, v] = kv.trim().split("=", 2);
    if (k === "t" && v !== undefined) t = v;
    if (k === "v1" && v !== undefined) sigs.push(v);
  }
  if (
    t === null ||
    !/^\d{1,12}$/.test(t) ||
    Math.abs(nowSeconds - Number(t)) > TINK_WEBHOOK_TOLERANCE_SECONDS
  )
    return false;
  const expected = createHmac("sha256", secret).update(`${t}.`).update(body).digest();
  return sigs.some((s) => {
    if (!/^[0-9a-f]{64}$/i.test(s)) return false;
    const given = Buffer.from(s.toLowerCase(), "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** The `t` of an `X-Tink-Signature` header, or null; read only after the header has verified. */
export function tinkSignatureTimestamp(header: string | null): string | null {
  if (header === null) return null;
  for (const kv of header.split(",")) {
    const [k, v] = kv.trim().split("=", 2);
    if (k === "t" && v !== undefined && /^\d{1,12}$/.test(v)) return v;
  }
  return null;
}

/** The company's sealed token as a Tink `external_user_id` (hex, as Tink suggests lower-case characters). */
export function tinkExternalUserId(tenantToken: string): string {
  return Buffer.from(tenantToken, "base64url").toString("hex");
}

export function tenantTokenOfTinkExternalUserId(external: string): string | null {
  if (!/^[0-9a-f]{20,400}$/.test(external) || external.length % 2 !== 0) return null;
  return Buffer.from(external, "hex").toString("base64url");
}

export class TinkProvider implements BankFeedProvider {
  readonly name = "tink" as const;
  readonly baseUrl: string;
  readonly environment = "production" as const;
  private readonly linkUrl: string;
  private readonly fetchFn: BankFeedFetch;

  constructor(private readonly options: TinkProviderOptions) {
    this.baseUrl = (options.apiUrl ?? TINK_DEFAULT_API_URL).replace(/\/+$/, "");
    this.linkUrl = (options.linkUrl ?? TINK_DEFAULT_LINK_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetch ?? defaultBankFeedFetch;
  }

  private get market(): string {
    return this.options.market ?? "GB";
  }

  private async form(
    path: string,
    fields: Record<string, string>,
    bearer: string | null,
  ): Promise<Readonly<Record<string, unknown>>> {
    const r = await requestJson(this.fetchFn, "Tink", `${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    });
    if (r.status >= 200 && r.status < 300) return rec(r.body);
    if (r.status === 400 || r.status === 401 || r.status === 404) {
      const code =
        str(rec(r.body)["errorCode"]) ?? str(rec(r.body)["error"]) ?? `http_${r.status.toString()}`;
      throw new BankFeedError(
        path.includes("authorization-grant") && r.status === 404 ? "consent_ended" : "rejected",
        `tink_${code.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`,
        `Tink refused the request (${r.status.toString()})`,
      );
    }
    throw new BankFeedError(
      "rejected",
      `tink_http_${r.status.toString()}`,
      `Tink refused the request (${r.status.toString()})`,
    );
  }

  private async clientToken(scope: string): Promise<string> {
    const body = await this.form(
      "/api/v1/oauth/token",
      {
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        grant_type: "client_credentials",
        scope,
      },
      null,
    );
    const token = str(body["access_token"]);
    if (token === null)
      throw new BankFeedError("rejected", "tink_token_refused", "Tink issued no client token");
    return token;
  }

  async start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart> {
    const held = rec(ctx.reconnecting);
    let userId = str(held["userId"]);
    if (userId === null) {
      const r = await requestJson(this.fetchFn, "Tink", `${this.baseUrl}/api/v1/user/create`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await this.clientToken("user:create")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          external_user_id: tinkExternalUserId(ctx.tenantToken),
          market: this.market,
          locale: "en_US",
        }),
      });
      userId = str(rec(r.body)["user_id"]);
      if (r.status >= 300 || userId === null)
        throw new BankFeedError(
          "rejected",
          "tink_user_refused",
          `Tink did not create the user (${r.status.toString()})`,
        );
    }
    const grant = await this.form(
      "/api/v1/oauth/authorization-grant/delegate",
      {
        actor_client_id: TINK_LINK_ACTOR_CLIENT_ID,
        user_id: userId,
        id_hint: ctx.connectionId,
        scope: DELEGATE_SCOPE,
      },
      await this.clientToken("authorization:grant"),
    );
    const code = str(grant["code"]);
    if (code === null)
      throw new BankFeedError(
        "rejected",
        "tink_grant_refused",
        "Tink issued no authorization code",
      );
    const nonce = randomBytes(16).toString("hex");
    const state = `${ctx.connectionId}.${nonce}`;
    const credentialsId = str(held["credentialsId"]);
    const qs = new URLSearchParams({
      client_id: this.options.clientId,
      redirect_uri: ctx.returnUrl,
      authorization_code: code,
      market: this.market,
      locale: "en_US",
      state,
      ...(credentialsId !== null ? { credentials_id: credentialsId } : {}),
    });
    const flow = credentialsId !== null ? "update-consent" : "connect-accounts";
    return {
      credentials: {
        userId,
        stateDigest: createHash("sha256").update(state).digest("hex"),
        ...(credentialsId !== null ? { credentialsId } : {}),
      },
      lookupHandle: userId,
      action: {
        kind: "redirect",
        url: `${this.linkUrl}/1.0/transactions/${flow}?${qs.toString()}`,
      },
    };
  }

  async complete(
    pending: ProviderCredentials,
    returned: Readonly<Record<string, string>>,
  ): Promise<BankFeedConnectComplete> {
    const p = rec(pending);
    if (returned["error"] !== undefined) {
      throw new BankFeedError(
        "rejected",
        "tink_link_error",
        `Tink Link returned ${returned["error"].slice(0, 60)}`,
      );
    }
    if (
      createHash("sha256")
        .update(returned["state"] ?? "")
        .digest("hex") !== p["stateDigest"]
    ) {
      throw new BankFeedError(
        "rejected",
        "tink_state_mismatch",
        "the returned state is not this connection's",
      );
    }
    const userId = str(p["userId"]);
    const credentialsId = returned["credentials_id"] ?? str(p["credentialsId"]);
    if (
      userId === null ||
      credentialsId === null ||
      credentialsId === undefined ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(credentialsId)
    ) {
      throw new BankFeedError(
        "rejected",
        "tink_credentials_missing",
        "Tink Link returned no credentials id",
      );
    }
    const credentials = { userId, credentialsId };
    const consent = await this.consent({
      current: () => credentials,
      replace: () => Promise.resolve(),
    });
    return { credentials, lookupHandle: userId, consentExpiresAt: consent };
  }

  private async userToken(creds: CredentialHolder, scope: string = DATA_SCOPE): Promise<string> {
    const userId = str(rec(creds.current())["userId"]);
    if (userId === null)
      throw new BankFeedError(
        "consent_ended",
        "tink_no_user",
        "this connection holds no Tink user",
      );
    const grant = await this.form(
      "/api/v1/oauth/authorization-grant",
      { user_id: userId, scope },
      await this.clientToken("authorization:grant"),
    );
    const code = str(grant["code"]);
    if (code === null)
      throw new BankFeedError(
        "rejected",
        "tink_grant_refused",
        "Tink issued no authorization code for the user",
      );
    const token = await this.form(
      "/api/v1/oauth/token",
      {
        code,
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        grant_type: "authorization_code",
      },
      null,
    );
    const access = str(token["access_token"]);
    if (access === null)
      throw new BankFeedError("rejected", "tink_token_refused", "Tink issued no user token");
    return access;
  }

  private async get(path: string, token: string): Promise<Readonly<Record<string, unknown>>> {
    const r = await requestJson(this.fetchFn, "Tink", `${this.baseUrl}${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (r.status === 200) return rec(r.body);
    if (r.status === 401 || r.status === 403)
      throw new BankFeedError(
        "consent_ended",
        "tink_unauthorised",
        `Tink refused the user's access (${r.status.toString()})`,
      );
    throw new BankFeedError(
      "rejected",
      `tink_http_${r.status.toString()}`,
      `Tink refused the request (${r.status.toString()})`,
    );
  }

  /** The consent's session expiry, or a stop when its state says a person must reconnect. */
  private async consent(creds: CredentialHolder, token?: string): Promise<string | null> {
    const credentialsId = str(rec(creds.current())["credentialsId"]);
    const body = await this.get(
      "/api/v1/provider-consents",
      token ?? (await this.userToken(creds)),
    );
    const list = Array.isArray(body["providerConsents"])
      ? (body["providerConsents"] as unknown[]).map(rec)
      : [];
    const mine = list.find((c) => c["credentialsId"] === credentialsId);
    if (mine === undefined)
      throw new BankFeedError(
        "consent_ended",
        "tink_consent_missing",
        "Tink holds no consent for this connection",
      );
    const status = str(mine["status"]) ?? "";
    if (CONSENT_ENDED_STATUSES.has(status))
      throw new BankFeedError(
        "consent_ended",
        `tink_${status.toLowerCase()}`,
        `the Tink consent is ${status}`,
      );
    if (status === "TEMPORARY_ERROR")
      throw new BankFeedError(
        "retryable",
        "tink_temporary_error",
        "the Tink consent is in a temporary error",
      );
    const expiry = mine["sessionExpiryDate"];
    return typeof expiry === "number" && Number.isFinite(expiry)
      ? new Date(expiry).toISOString()
      : null;
  }

  async accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]> {
    const token = await this.userToken(creds);
    const out: FeedAccount[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < TINK_MAX_PAGES; page += 1) {
      const qs = pageToken !== null ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
      const body = await this.get(`/data/v2/accounts${qs}`, token);
      for (const a of Array.isArray(body["accounts"])
        ? (body["accounts"] as unknown[]).map(rec)
        : []) {
        const id = str(a["id"]);
        const currency = str(rec(rec(rec(a["balances"])["booked"])["amount"])["currencyCode"]);
        if (id === null || currency === null) continue;
        const iban = str(rec(rec(a["identifiers"])["iban"])["iban"]);
        out.push({
          providerAccountId: id,
          name: str(a["name"]),
          currency: currency.toUpperCase(),
          identifiers: iban !== null ? { iban } : {},
        });
      }
      pageToken = str(body["nextPageToken"]);
      if (pageToken === null) break;
    }
    return out;
  }

  async sync(
    creds: CredentialHolder,
    account: BankFeedSyncAccount,
    state: string | null,
    now: Date,
  ): Promise<BankFeedSyncPage> {
    const token = await this.userToken(creds);
    const consentExpiresAt = await this.consent(creds, token);
    const from = windowStart(state, now);
    const to = todayOf(now);
    const transactions: FeedTransaction[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < TINK_MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({
        accountIdIn: account.providerAccountId,
        statusIn: "BOOKED",
        pageSize: "100",
        bookedDateGte: from,
        bookedDateLte: to,
      });
      if (pageToken !== null) qs.set("pageToken", pageToken);
      const body = await this.get(`/data/v2/transactions?${qs.toString()}`, token);
      for (const t of Array.isArray(body["transactions"])
        ? (body["transactions"] as unknown[]).map(rec)
        : []) {
        if (t["status"] !== "BOOKED" || t["accountId"] !== account.providerAccountId) continue;
        const id = str(t["id"]);
        const bookingDate = isoDateOf(rec(t["dates"])["booked"]);
        const amount = tinkAmount(rec(t["amount"])["value"]);
        if (id === null || bookingDate === null || amount === null) continue;
        const d = rec(t["descriptions"]);
        transactions.push({
          externalId: `tink:${id}`.slice(0, 120),
          bookingDate,
          valueDate: isoDateOf(rec(t["dates"])["value"]),
          amount,
          currency: (str(rec(t["amount"])["currencyCode"]) ?? account.currency).toUpperCase(),
          description: clip(d["original"] ?? d["display"], 500),
          counterparty: clip(rec(t["merchantInformation"])["merchantName"], 200),
          reference: clip(t["reference"], 140),
        });
      }
      pageToken = str(body["nextPageToken"]);
      if (pageToken === null) break;
    }
    const b = await balancesOrProblem(() => this.balances(token, account, now));
    return { transactions, ...b, state: to, more: false, consentExpiresAt };
  }

  /**
   * The account's balances (ADR-0619) from `/data/v2/accounts` (the `balances:read` scope;
   * https://docs.tink.com/resources/transactions/list-accounts-and-balances): `balances.booked` — booked
   * transactions only — is an interim booked balance, and `balances.available`, where the bank states
   * one, an interim available balance. Tink states what the account holds when it last refreshed
   * (`dates.lastRefreshed`), not what a day closed at, so neither is recorded as a closing balance.
   */
  private async balances(
    token: string,
    account: BankFeedSyncAccount,
    now: Date,
  ): Promise<FeedBalance[]> {
    let found: Readonly<Record<string, unknown>> | undefined;
    let pageToken: string | null = null;
    for (let page = 0; page < TINK_MAX_PAGES && found === undefined; page += 1) {
      const qs = pageToken !== null ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
      const body = await this.get(`/data/v2/accounts${qs}`, token);
      found = (
        Array.isArray(body["accounts"]) ? (body["accounts"] as unknown[]).map(rec) : []
      ).find((a) => a["id"] === account.providerAccountId);
      pageToken = str(body["nextPageToken"]);
      if (pageToken === null) break;
    }
    if (found === undefined) return [];
    const date = isoDateOf(rec(found["dates"])["lastRefreshed"]) ?? todayOf(now);
    const out: FeedBalance[] = [];
    for (const [field, balanceType] of [
      ["booked", "interim_booked"],
      ["available", "interim_available"],
    ] as const) {
      const amount = rec(rec(rec(found["balances"])[field])["amount"]);
      const figure = tinkAmount(amount["value"]);
      if (figure === null) continue;
      out.push({
        balanceType,
        statementReference: `tink:${balanceType}:${date}`,
        closingDate: date,
        closingBalance: figure,
        currency: (str(amount["currencyCode"]) ?? account.currency).toUpperCase(),
        fileFormat: "open_banking",
      });
    }
    return out;
  }

  /**
   * Deletes the Tink user this connection made (ADR-0619): `POST /api/v1/user/delete` with a user
   * token of scope `user:delete`; "when a user is deleted, all consents, related account information,
   * and transactions are also permanently deleted"
   * (https://docs.tink.com/resources/transactions/managing-consents). Each connection makes its own
   * Tink user, so deleting it ends this connection's consent and nobody else's. Tink answering the
   * user grant with 404 means the user is already gone, which reaches the caller as `consent_ended`.
   */
  async revoke(creds: CredentialHolder): Promise<void> {
    const token = await this.userToken(creds, "user:delete");
    const r = await requestJson(this.fetchFn, "Tink", `${this.baseUrl}/api/v1/user/delete`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    if (r.status >= 200 && r.status < 300) return;
    if (r.status === 401 || r.status === 404)
      throw new BankFeedError(
        "consent_ended",
        "tink_user_gone",
        "Tink no longer holds this connection's user",
      );
    throw new BankFeedError(
      "rejected",
      `tink_http_${r.status.toString()}`,
      `Tink refused the deletion (${r.status.toString()})`,
    );
  }
}
