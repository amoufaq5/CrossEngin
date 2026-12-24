import { createHash } from "node:crypto";

import {
  BankFeedError,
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
 * Yapily (ADR-0616), UK open banking. From Yapily's public documentation (cited in the ADR): the
 * application authenticates with HTTP Basic (application key and secret); `POST /account-auth-requests`
 * with the institution, an application user id and a callback returns the bank's authorisation URL;
 * the bank returns the browser to the callback with a `consent` token, which every data call then
 * carries in a `Consent` header. Accounts from `GET /accounts`, transactions from
 * `GET /accounts/{id}/transactions` paged by `offset`/`limit`, balances from
 * `GET /accounts/{id}/balances`. A UK consent must be reconfirmed every 90 days; an ended one is
 * answered 401 or 403 and stops the feed.
 *
 * Yapily's webhooks are a private beta whose signed input is not documented, so a Yapily feed is
 * synced on the schedule and by "Sync now" only.
 */

export const YAPILY_DEFAULT_API_URL = "https://api.yapily.com";
export const YAPILY_PAGE_LIMIT = 1000;
export const YAPILY_MAX_PAGES = 20;

export interface YapilyProviderOptions {
  readonly applicationKey: string;
  readonly applicationSecret: string;
  readonly apiUrl?: string;
  readonly fetch?: BankFeedFetch;
}

export class YapilyProvider implements BankFeedProvider {
  readonly name = "yapily" as const;
  readonly baseUrl: string;
  readonly environment = "production" as const;
  private readonly fetchFn: BankFeedFetch;

  constructor(private readonly options: YapilyProviderOptions) {
    this.baseUrl = (options.apiUrl ?? YAPILY_DEFAULT_API_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetch ?? defaultBankFeedFetch;
  }

  private async call(
    method: string,
    path: string,
    consent: string | null,
    body?: unknown,
  ): Promise<unknown> {
    const basic = Buffer.from(
      `${this.options.applicationKey}:${this.options.applicationSecret}`,
    ).toString("base64");
    const r = await requestJson(this.fetchFn, "Yapily", `${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Basic ${basic}`,
        accept: "application/json",
        ...(consent !== null ? { consent } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (r.status >= 200 && r.status < 300) return r.body;
    const err = rec(rec(r.body)["error"]);
    const status = str(err["status"]) ?? "";
    if (
      consent !== null &&
      (r.status === 401 || r.status === 403 || /EXPIRED|REVOKED|REJECTED/i.test(status))
    ) {
      throw new BankFeedError(
        "consent_ended",
        "yapily_consent_ended",
        `Yapily refused the consent (${r.status.toString()}); reconnect the bank`,
      );
    }
    throw new BankFeedError(
      "rejected",
      `yapily_http_${r.status.toString()}`,
      `Yapily refused the request (${r.status.toString()})`,
    );
  }

  async start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart> {
    const reconnectInstitution = str(rec(ctx.reconnecting)["institutionId"]);
    const institutionId = str(ctx.input["institutionId"]) ?? reconnectInstitution;
    if (institutionId === null || !/^[A-Za-z0-9_-]{1,100}$/.test(institutionId)) {
      throw new BankFeedError(
        "rejected",
        "bank_feed_source_invalid",
        "institutionId is required: the Yapily institution the company banks with",
      );
    }
    const callback = `${ctx.returnUrl}?provider=yapily&connection=${ctx.connectionId}`;
    const created = rec(
      await this.call("POST", "/account-auth-requests", null, {
        applicationUserId: ctx.connectionId,
        institutionId,
        callback,
      }),
    );
    const url = str(rec(created["data"])["authorisationUrl"]);
    if (url === null)
      throw new BankFeedError(
        "rejected",
        "yapily_no_authorisation_url",
        "Yapily returned no authorisation URL",
      );
    return {
      credentials: { institutionId },
      lookupHandle: null,
      action: { kind: "redirect", url },
    };
  }

  async complete(
    pending: ProviderCredentials,
    returned: Readonly<Record<string, string>>,
  ): Promise<BankFeedConnectComplete> {
    const consent = returned["consent"];
    if (consent === undefined || consent.length === 0) {
      throw new BankFeedError(
        "rejected",
        "yapily_consent_missing",
        "the bank returned no consent token (the person may have cancelled)",
      );
    }
    const credentials = { institutionId: rec(pending)["institutionId"] ?? null, consent };
    // The consent must open the accounts before it is kept.
    await this.call("GET", "/accounts", consent);
    return { credentials, lookupHandle: null, consentExpiresAt: null };
  }

  private consentOf(creds: CredentialHolder): string {
    const c = str(rec(creds.current())["consent"]);
    if (c === null)
      throw new BankFeedError(
        "consent_ended",
        "yapily_consent_missing",
        "this connection holds no Yapily consent",
      );
    return c;
  }

  async accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]> {
    const data = rec(await this.call("GET", "/accounts", this.consentOf(creds)))["data"];
    return (Array.isArray(data) ? data.map(rec) : []).flatMap((a): FeedAccount[] => {
      const id = str(a["id"]);
      const currency = str(a["currency"]);
      if (id === null || currency === null) return [];
      const ids = Array.isArray(a["accountIdentifications"])
        ? (a["accountIdentifications"] as unknown[]).map(rec)
        : [];
      const iban = ids.find((i) => i["type"] === "IBAN");
      const number = ids.find((i) => i["type"] === "ACCOUNT_NUMBER");
      return [
        {
          providerAccountId: id,
          name: str(a["nickname"]) ?? str(a["description"]),
          currency: currency.toUpperCase(),
          identifiers: {
            ...(str(iban?.["identification"]) !== null
              ? { iban: str(iban?.["identification"]) as string }
              : {}),
            ...(str(number?.["identification"]) !== null
              ? { accountNumber: str(number?.["identification"]) as string }
              : {}),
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
    const consent = this.consentOf(creds);
    const from = windowStart(state, now);
    const to = todayOf(now);
    const path = `/accounts/${encodeURIComponent(account.providerAccountId)}`;
    const transactions: FeedTransaction[] = [];
    for (let page = 0; page < YAPILY_MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({
        from: `${from}T00:00:00.000Z`,
        before: `${to}T23:59:59.999Z`,
        limit: String(YAPILY_PAGE_LIMIT),
        offset: String(page * YAPILY_PAGE_LIMIT),
      });
      const body = rec(await this.call("GET", `${path}/transactions?${qs.toString()}`, consent));
      const rows = Array.isArray(body["data"]) ? (body["data"] as unknown[]).map(rec) : [];
      for (const t of rows) {
        if (str(t["status"]) !== null && t["status"] !== "BOOKED") continue;
        const bookingDate = isoDateOf(t["bookingDateTime"]) ?? isoDateOf(t["date"]);
        const amount = decimalOf(t["amount"]);
        if (bookingDate === null || amount === null) continue;
        const description = clip(t["description"], 500);
        const reference = clip(t["reference"], 140);
        // Yapily's id where the bank gives one, else a fingerprint of what the bank stated — stable
        // across re-reads, which is what keeps a re-sync from writing a line twice.
        const id =
          str(t["id"]) ??
          createHash("sha256")
            .update(JSON.stringify([bookingDate, amount, description, reference]))
            .digest("hex")
            .slice(0, 40);
        transactions.push({
          externalId: `yap:${id}`.slice(0, 120),
          bookingDate,
          valueDate: isoDateOf(t["valueDateTime"]),
          amount,
          currency: (str(t["currency"]) ?? account.currency).toUpperCase(),
          description,
          counterparty: clip(rec(t["payeeDetails"])["name"] ?? rec(t["payerDetails"])["name"], 200),
          reference,
        });
      }
      const total = Number(rec(rec(body["meta"])["pagination"])["totalCount"]);
      if (
        rows.length < YAPILY_PAGE_LIMIT ||
        (Number.isFinite(total) && (page + 1) * YAPILY_PAGE_LIMIT >= total)
      )
        break;
    }
    const balances: FeedBalance[] = [];
    const b = rec(rec(await this.call("GET", `${path}/balances`, consent))["data"]);
    for (const bal of Array.isArray(b["balances"]) ? (b["balances"] as unknown[]).map(rec) : []) {
      if (bal["type"] !== "CLOSING_BOOKED") continue;
      const date = isoDateOf(bal["dateTime"]);
      const amount = decimalOf(rec(bal["balanceAmount"])["amount"]);
      if (date === null || amount === null) continue;
      balances.push({
        statementReference: `yap:closing:${date}`,
        closingDate: date,
        closingBalance: amount,
        currency: account.currency,
        fileFormat: "open_banking",
      });
    }
    return { transactions, balances, state: to, more: false };
  }
}
