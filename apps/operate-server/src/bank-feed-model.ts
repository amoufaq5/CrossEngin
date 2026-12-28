import { createHmac } from "node:crypto";

import {
  aeadOpen,
  aeadSeal,
  ColumnSecretRefused,
  deriveBankFeedRoutingKey,
  deriveBankFeedSealingKey,
  parseBankFeedSecret,
} from "@crossengin/crypto";

/**
 * Bank feeds (ADR-0616): statement lines that arrive from the bank on a schedule rather than in a
 * file a person imports.
 *
 * One provider-neutral interface, {@link BankFeedProvider}, and five sources behind it: Lean (open
 * banking in Saudi Arabia and the UAE), TrueLayer, Yapily, Plaid and Tink (UK open banking), and an SFTP drop
 * (Egypt, and any bank with no API). A company chooses a source per bank account. Every line a feed
 * brings in is written the way the file import writes one (ADR-0504): the caller's — or the job's —
 * own `bankStatementLine.create`, keyed by the provider's transaction id as `external_id`, so a re-sync
 * writes nothing twice and the matching that follows (ADR-0505 – ADR-0510) is the matching a file gets.
 */

export const BANK_FEED_PROVIDERS = [
  "lean",
  "truelayer",
  "yapily",
  "plaid",
  "tink",
  "sftp",
] as const;
export type BankFeedProviderName = (typeof BANK_FEED_PROVIDERS)[number];

/**
 * A connection's state. `pending` is a consent being given (or an SFTP source not yet tried);
 * `consent_ended` is the provider saying the company's consent expired, was revoked, or needs the
 * person to sign in to their bank again — sync stops and a person is told to reconnect; `disabled`
 * is a person disconnecting it.
 */
export const BANK_FEED_CONNECTION_STATUSES = [
  "pending",
  "active",
  "consent_ended",
  "disabled",
] as const;
export type BankFeedConnectionStatus = (typeof BANK_FEED_CONNECTION_STATUSES)[number];

export const BANK_FEED_LINK_STATUSES = ["active", "stopped"] as const;
export type BankFeedLinkStatus = (typeof BANK_FEED_LINK_STATUSES)[number];

/**
 * The providers whose webhook deliveries are remembered so a retry or a replay is not acted on twice
 * (ADR-0619): Lean names each event by an `event_id` "to spot repeat deliveries", and a Tink delivery
 * is named by its signed timestamp and body. Plaid's verification token already expires five minutes
 * after it is issued, so a Plaid delivery is not remembered.
 */
export const BANK_FEED_WEBHOOK_DEDUP_PROVIDERS = ["lean", "tink"] as const;
export type BankFeedWebhookDedupProvider = (typeof BANK_FEED_WEBHOOK_DEDUP_PROVIDERS)[number];

/**
 * Where a revocation that failed at disconnect stands (ADR-0631). `pending`: it is retried on the
 * bank-feed job's runs, with the credentials kept sealed for that one call; `given_up`: the last
 * attempt failed and the company was told to revoke the access at its bank; `abandoned`: a person
 * stopped the retries. The credentials are forgotten in the last two.
 */
export const BANK_FEED_REVOCATION_STATUSES = ["pending", "given_up", "abandoned"] as const;
export type BankFeedRevocationStatus = (typeof BANK_FEED_REVOCATION_STATUSES)[number];

/** Attempts in all, the one at disconnect included, before a revocation is given up. */
export const BANK_FEED_REVOCATION_MAX_ATTEMPTS = 8;
/** The wait after the first failed attempt; each later one doubles it, up to the most. */
export const BANK_FEED_REVOCATION_FIRST_RETRY_MINUTES = 60;
export const BANK_FEED_REVOCATION_MAX_RETRY_MINUTES = 24 * 60;
/** How long one attempt holds a revocation before another run may take it. */
export const BANK_FEED_REVOCATION_LEASE_MS = 10 * 60 * 1000;

/**
 * Minutes to wait after `attemptsMade` failed attempts: 60, 120, 240, … up to a day. The job runs
 * hourly, so a retry happens at the first run at or after the time; with eight attempts the last is
 * about three and a half days after the disconnect.
 */
export function revocationRetryDelayMinutes(attemptsMade: number): number {
  const n = Math.max(1, Math.floor(attemptsMade));
  return Math.min(
    BANK_FEED_REVOCATION_MAX_RETRY_MINUTES,
    BANK_FEED_REVOCATION_FIRST_RETRY_MINUTES * 2 ** Math.min(n - 1, 30),
  );
}

/** The least and most time a link may ask between two scheduled syncs, in minutes (ADR-0619). */
export const BANK_FEED_SYNC_INTERVAL_MIN_MINUTES = 60;
export const BANK_FEED_SYNC_INTERVAL_MAX_MINUTES = 10080;
/**
 * Slack allowed when deciding whether a link's interval has passed. The job runs on a cron and its
 * runs drift by seconds to minutes, so a link synced at 10:17:05 meets the next hourly run at
 * 11:17:02; measured without slack that run would be skipped and the link would sync every two hours.
 */
export const BANK_FEED_SYNC_INTERVAL_SLACK_MINUTES = 10;

/**
 * Which balance a provider stated (ADR-0619), in ISO 20022's names (`ClosingBooked`, `InterimBooked`,
 * `InterimAvailable`, as the open-banking standards and CAMT.053 spell them). Only a closing booked
 * balance is a statement's closing balance and is reconciled against the ledger (ADR-0594); an interim
 * one is what the account held at a moment of the day, booked lines only or including what is pending
 * and any overdraft, and is recorded beside the statements without ever being compared as one.
 */
export const BANK_FEED_BALANCE_TYPES = [
  "closing_booked",
  "interim_booked",
  "interim_available",
] as const;
export type BankFeedBalanceType = (typeof BANK_FEED_BALANCE_TYPES)[number];

export const BANK_FEED_SECRET_VAR = "BANK_FEED_SECRET";

/** How far back a newly linked account's first sync reads, in days. */
export const BANK_FEED_INITIAL_HISTORY_DAYS = 90;
/** Days a date-cursor sync re-reads before its cursor, so a line the bank books late is not missed. */
export const BANK_FEED_OVERLAP_DAYS = 3;
/** How long one account's sync may hold its lease before another may take it. */
export const BANK_FEED_LEASE_MS = 10 * 60 * 1000;

/**
 * What a provider said went wrong, in the three kinds a caller acts on differently. `retryable` is a
 * network or provider fault the next run meets fresh; `consent_ended` stops the connection's sync and
 * tells a person to reconnect, because no retry can give consent back; `rejected` is a request the
 * provider refused for a reason a retry would meet again (a malformed parameter, an unknown account).
 */
export type BankFeedErrorKind = "retryable" | "consent_ended" | "rejected";

export class BankFeedError extends Error {
  constructor(
    readonly kind: BankFeedErrorKind,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BankFeedError";
  }
}

/** What a provider issued for a connection, provider-shaped and only ever stored sealed. */
export type ProviderCredentials = Readonly<Record<string, unknown>>;

/**
 * The connection's credentials as the provider holds them, with the one way to change them. A
 * provider that rotates a token (TrueLayer's refresh token) calls `replace` **at once**, before using
 * the new access token: a rotated refresh token invalidates the old one, so persisting it only at the
 * end of a sync would lose the connection to any crash in between.
 */
export interface CredentialHolder {
  current(): ProviderCredentials;
  replace(next: ProviderCredentials): Promise<void>;
}

export interface FeedAccountIdentifiers {
  readonly iban?: string;
  readonly accountNumber?: string;
  /** The last digits only, which is all some providers return (Plaid's `mask`). */
  readonly mask?: string;
}

export interface FeedAccount {
  readonly providerAccountId: string;
  readonly name: string | null;
  readonly currency: string;
  readonly identifiers: FeedAccountIdentifiers;
}

/** One booked line, signed: positive is money in. */
export interface FeedTransaction {
  readonly externalId: string;
  readonly bookingDate: string;
  readonly valueDate: string | null;
  readonly amount: string;
  readonly currency: string;
  readonly description: string | null;
  readonly counterparty: string | null;
  readonly reference: string | null;
}

/**
 * A balance a provider stated. A booked closing balance for a day (ADR-0594) is what Lean, Yapily and
 * a statement file state; a current or available balance (TrueLayer, Plaid, Tink) is what the account
 * held at a moment, and is recorded with its `balanceType` so it is never read as a day's closing
 * balance (ADR-0619). One interim reading of each type is kept per day, and it is the latest a sync
 * read (ADR-0631): a later sync the same day replaces the balance of the day's row.
 */
export interface FeedBalance {
  /** Absent means a closing booked balance, which is all a feed stated before ADR-0619. */
  readonly balanceType?: BankFeedBalanceType;
  readonly statementReference: string;
  readonly closingDate: string;
  readonly closingBalance: string;
  readonly currency: string;
  readonly openingDate?: string | null;
  readonly openingBalance?: string | null;
  readonly addsUp?: boolean | null;
  /** `open_banking` for a provider's balance; a statement file's own format otherwise. */
  readonly fileFormat?: "camt053" | "mt940" | "open_banking";
}

/** A statement file an SFTP drop held, with what became of it. */
export interface FeedFileOutcome {
  readonly name: string;
  readonly size: number;
  readonly mtime: number;
  readonly outcome: "imported" | "refused";
  readonly detail: string | null;
}

/** What the console does to let a person give consent. */
export type BankFeedClientAction =
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "lean_sdk"; readonly config: Readonly<Record<string, unknown>> }
  | { readonly kind: "plaid_link"; readonly linkToken: string }
  | { readonly kind: "none" };

export interface BankFeedConnectStart {
  /** The pending state the provider needs to finish the connection, stored sealed. */
  readonly credentials: ProviderCredentials;
  readonly action: BankFeedClientAction;
  /** The provider's handle a webhook names (Lean's customer id), when it is known now. */
  readonly lookupHandle: string | null;
}

export interface BankFeedConnectComplete {
  readonly credentials: ProviderCredentials;
  readonly lookupHandle: string | null;
  readonly consentExpiresAt: string | null;
  /**
   * When the bank asks for the consent to be reconfirmed, where the provider states it (ADR-0631).
   * Present (a null included) only when the provider read both consent dates; absent says it did not,
   * and the service records the dates as unconfirmed (ADR-0652).
   */
  readonly consentReconfirmBy?: string | null;
}

/**
 * What a provider read from its own consent resource (ADR-0631): both instants, each null when the
 * provider states none. Unlike a page's `consentExpiresAt`, a null here is a statement and clears the
 * stored value, because the resource was read and said so.
 */
export interface FeedConsentState {
  readonly expiresAt: string | null;
  readonly reconfirmBy: string | null;
}

export interface BankFeedConnectContext {
  readonly tenantId: string;
  readonly connectionId: string;
  /** The company's id sealed for the provider to carry back (Lean's `app_user_id`, a Plaid webhook path). */
  readonly tenantToken: string;
  /** Where the provider returns the person's browser, for the redirect and SDK flows. */
  readonly returnUrl: string;
  /** A reconnection of a connection whose consent ended: the credentials it held. */
  readonly reconnecting: ProviderCredentials | null;
  /** Provider-specific input a person typed (an SFTP source's settings). */
  readonly input: Readonly<Record<string, unknown>>;
}

/** One page of a sync: what to write, and the cursor that is true once it is written. */
export interface BankFeedSyncPage {
  readonly transactions: readonly FeedTransaction[];
  readonly balances: readonly FeedBalance[];
  /** The cursor to store once this page's lines are written; null leaves it as it was. */
  readonly state: string | null;
  /** Whether another page follows from `state`. */
  readonly more: boolean;
  /** Ids the provider says it removed or changed after booking — reported, never acted on. */
  readonly removedExternalIds?: readonly string[];
  readonly modifiedExternalIds?: readonly string[];
  readonly files?: readonly FeedFileOutcome[];
  readonly consentExpiresAt?: string | null;
  /** The consent resource as the provider read it this sync (Yapily, ADR-0631); absent when not read. */
  readonly consentState?: FeedConsentState;
  /**
   * Why the page's balances could not be read when its lines could (ADR-0619): a provider error on the
   * balance call is recorded on the link's result and does not cost the page its lines.
   */
  readonly balanceProblem?: string;
  /** Run once the page's lines are written (an SFTP drop moves the file to `processed/`). */
  readonly afterWrite?: () => Promise<void>;
}

export interface BankFeedSyncAccount {
  /** The connection this account is read through, for a provider that names its consent by it (Yapily). */
  readonly connectionId: string;
  readonly providerAccountId: string;
  readonly currency: string;
  /** The bank account's own IBAN or number, which a statement file naming another account is refused against. */
  readonly bankAccountIdentifier: string | null;
}

/**
 * The connector interface (ADR-0616). Every source is one implementation; nothing outside a provider
 * module names a provider's API.
 */
export interface BankFeedProvider {
  readonly name: BankFeedProviderName;
  /** Where its traffic goes, for the boot line. */
  readonly baseUrl: string;
  readonly environment: "sandbox" | "production" | "configured";
  start(ctx: BankFeedConnectContext): Promise<BankFeedConnectStart>;
  /** Finishes a consent with what the browser brought back (a code, a consent token, a public token). */
  complete(
    pending: ProviderCredentials,
    returned: Readonly<Record<string, string>>,
    ctx: BankFeedConnectContext,
  ): Promise<BankFeedConnectComplete>;
  accounts(creds: CredentialHolder): Promise<readonly FeedAccount[]>;
  sync(
    creds: CredentialHolder,
    account: BankFeedSyncAccount,
    state: string | null,
    now: Date,
  ): Promise<BankFeedSyncPage>;
  /**
   * Ends the consent at the provider (ADR-0619), where the provider documents a call for it: Lean
   * deletes the entity, TrueLayer deletes the credential, Yapily deletes the consent, Plaid removes the
   * item and Tink deletes the user it made for the connection. Absent where there is nothing to revoke
   * (an SFTP drop). A `consent_ended` error means the provider already holds no live consent.
   */
  revoke?(creds: CredentialHolder, ctx: { readonly connectionId: string }): Promise<void>;
  /**
   * The consent's instants as the provider states them now, where it documents a consent resource
   * (Yapily, ADR-0641). Asked only when a stored expiry has passed, so a date stored wrongly before
   * ADR-0631 is confirmed with the provider before the feed stops. Throws `consent_ended` for a
   * consent that has ended; null when the provider cannot find it.
   */
  readConsentState?(
    creds: CredentialHolder,
    ctx: { readonly connectionId: string },
  ): Promise<FeedConsentState | null>;
}

// ── Sealing ─────────────────────────────────────────────────────────────────────────────────────────

export type BankFeedSecretResolution =
  | { readonly ok: true; readonly secret: Uint8Array }
  | {
      readonly ok: false;
      readonly refusal: "secret_absent" | "secret_refused";
      readonly detail: string;
    };

export function resolveBankFeedSecret(
  env: Readonly<Record<string, string | undefined>>,
): BankFeedSecretResolution {
  const raw = env[BANK_FEED_SECRET_VAR];
  if (raw === undefined || raw === "") {
    return {
      ok: false,
      refusal: "secret_absent",
      detail:
        `${BANK_FEED_SECRET_VAR} is not set; generate one with ` +
        `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'`,
    };
  }
  try {
    return { ok: true, secret: parseBankFeedSecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused)
      return { ok: false, refusal: "secret_refused", detail: err.message };
    throw err;
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Associated data: the tenant, the connection and the field, so a copied value does not open. */
function aad(tenantId: string, connectionId: string, field: string): Uint8Array {
  return enc.encode(JSON.stringify(["crossengin.bank-feed.v1", tenantId, connectionId, field]));
}

export function sealBankFeedValue(
  secret: Uint8Array,
  tenantId: string,
  connectionId: string,
  field: string,
  value: unknown,
): string {
  const sealed = aeadSeal(
    deriveBankFeedSealingKey(secret, tenantId),
    enc.encode(JSON.stringify(value)),
    aad(tenantId, connectionId, field),
  );
  return Buffer.from(sealed).toString("base64url");
}

/** The sealed value, or null when it does not open under this tenant and connection. */
export function openBankFeedValue(
  secret: Uint8Array,
  tenantId: string,
  connectionId: string,
  field: string,
  sealed: string,
): unknown {
  const opened = aeadOpen(
    deriveBankFeedSealingKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aad(tenantId, connectionId, field),
  );
  if (opened === null) return null;
  try {
    return JSON.parse(dec.decode(opened));
  } catch {
    return null;
  }
}

const TENANT_TOKEN_AAD = enc.encode("crossengin.bank-feed.tenant-token.v1");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The company's id sealed for a provider to carry back to this deployment, so the provider never
 * holds it readable and a webhook can be routed to its company without any cross-company lookup.
 * Random nonce: two tokens for one company differ, which is fine because only this deployment opens one.
 */
export function sealTenantToken(secret: Uint8Array, tenantId: string): string {
  return Buffer.from(
    aeadSeal(deriveBankFeedRoutingKey(secret), enc.encode(tenantId), TENANT_TOKEN_AAD),
  ).toString("base64url");
}

export function openTenantToken(secret: Uint8Array, token: string): string | null {
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) return null;
  const opened = aeadOpen(
    deriveBankFeedRoutingKey(secret),
    Buffer.from(token, "base64url"),
    TENANT_TOKEN_AAD,
  );
  if (opened === null) return null;
  const tenantId = dec.decode(opened);
  return UUID_RE.test(tenantId) ? tenantId.toLowerCase() : null;
}

/** A keyed digest of a provider's handle, compared inside the company once a webhook names it. */
export function bankFeedDigest(
  secret: Uint8Array,
  provider: BankFeedProviderName,
  handle: string,
): string {
  return createHmac("sha256", deriveBankFeedRoutingKey(secret))
    .update(`${provider}\u0000${handle}`)
    .digest("hex");
}

// ── Values from a provider ──────────────────────────────────────────────────────────────────────────

const DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

/** The calendar date at the start of an ISO date or instant, or null. */
export function isoDateOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = DATE_RE.exec(value);
  return m === null ? null : (m[1] ?? null);
}

/**
 * A provider's JSON number as the decimal text the line's `amount` takes, or null when it is not a
 * finite number or has more decimals than the ledger holds (thousandths, ADR-0528). The text the
 * number was written as survives `String()` for every value with at most three decimals, so no figure
 * is rounded here; one finer than its currency is refused by the line's own write.
 */
export function decimalOf(value: unknown): string | null {
  if (typeof value === "string" && /^-?\d{1,15}(\.\d{1,3})?$/.test(value)) return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const s = String(value);
  if (!/^-?\d{1,15}(\.\d{1,3})?$/.test(s)) return null;
  return s;
}

export function negateDecimal(s: string): string {
  if (s.startsWith("-")) return s.slice(1);
  return /^0(\.0+)?$/.test(s) ? s : `-${s}`;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function todayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Truncates provider text to the line field's length, so a long description is not a refused line. */
export function clip(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t.length === 0 ? null : t.slice(0, max);
}

/** The start of a date-cursor sync window: the stored cursor less the overlap, or the initial history. */
export function windowStart(state: string | null, now: Date): string {
  const cursor = state !== null && /^\d{4}-\d{2}-\d{2}$/.test(state) ? state : null;
  return cursor === null
    ? addDays(todayOf(now), -BANK_FEED_INITIAL_HISTORY_DAYS)
    : addDays(cursor, -BANK_FEED_OVERLAP_DAYS);
}

/** An https base URL, or http to loopback (the local stand-ins). */
export function isAcceptableBankFeedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

/** A fetch, injectable so the providers are tested without a network. */
export type BankFeedFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  readonly status: number;
  text(): Promise<string>;
}>;

export const BANK_FEED_HTTP_TIMEOUT_MS = 30_000;

export const defaultBankFeedFetch: BankFeedFetch = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(BANK_FEED_HTTP_TIMEOUT_MS) });
  return { status: res.status, text: () => res.text() };
};

/** A request whose network failure or 5xx/429 is retryable, and whose body is parsed JSON. */
export async function requestJson(
  fetchFn: BankFeedFetch,
  provider: string,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<{ readonly status: number; readonly body: unknown }> {
  let res;
  try {
    res = await fetchFn(url, init);
  } catch (err) {
    throw new BankFeedError(
      "retryable",
      "provider_unreachable",
      `${provider} could not be reached: ${err instanceof Error ? err.name : "error"}`,
    );
  }
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (res.status === 429 || res.status >= 500) {
    throw new BankFeedError(
      "retryable",
      `provider_http_${res.status.toString()}`,
      `${provider} answered ${res.status.toString()}`,
    );
  }
  return { status: res.status, body };
}

/**
 * A balance read that must not cost a page its lines (ADR-0619): a refused or failed balance call is
 * answered as no balances plus the reason, while a consent that ended still stops the sync.
 */
export async function balancesOrProblem(
  read: () => Promise<FeedBalance[]>,
): Promise<{ readonly balances: FeedBalance[]; readonly balanceProblem?: string }> {
  try {
    return { balances: await read() };
  } catch (err) {
    if (err instanceof BankFeedError && err.kind !== "consent_ended")
      return { balances: [], balanceProblem: `${err.code}: ${err.message}`.slice(0, 300) };
    throw err;
  }
}

export function rec(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
