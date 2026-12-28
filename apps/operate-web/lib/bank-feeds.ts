// Bank feeds' contract with `/v1/bank-feeds` (ADR-0616). Every request goes through this app's /api
// proxy. Which providers exist, every refusal and every sync's result come from the server; the one
// vocabulary held here is how each consent widget is opened, because the page has to act on the
// server's `action` before anything else is loaded.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export type BankFeedProviderName = "lean" | "truelayer" | "yapily" | "plaid" | "tink" | "sftp";

export interface BankFeedConnection {
  readonly connectionId: string;
  readonly provider: BankFeedProviderName;
  readonly status: "pending" | "active" | "consent_ended" | "disabled";
  readonly statusReason: string | null;
  readonly consentExpiresAt: string | null;
  /** The bank's consent has ended or passed its expiry, so the person must give it again (ADR-0619). */
  readonly needsReconsent: boolean;
  /** When the bank asks for the consent to be reconfirmed, apart from its expiry (ADR-0631). */
  readonly consentReconfirmBy?: string | null;
  /** The reconfirmation date has passed on an active connection; the sync still runs (ADR-0631). */
  readonly needsReconfirm?: boolean;
  /**
   * The stored expiry was never confirmed by the provider and may be a reconfirmation date (ADR-0652);
   * the page offers a check rather than saying the access has expired.
   */
  readonly consentExpiryUnconfirmed?: boolean;
  /** A revocation at the provider owed after a disconnect, and where it stands (ADR-0631). */
  readonly revocation?: BankFeedRevocationState | null;
  readonly createdAt: string;
}

export interface BankFeedRevocationState {
  readonly status: "pending" | "given_up" | "abandoned";
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string | null;
  readonly lastError: string | null;
}

/** What disconnecting asked the provider to do, as the server reports it (ADR-0619). */
export type BankFeedRevocation =
  | { readonly outcome: "revoked" | "already_ended" | "not_supported" | "nothing_held" }
  | { readonly outcome: "failed"; readonly code: string; readonly detail: string };

/** The least minutes between two scheduled syncs a link may ask for (ADR-0619). */
export const BANK_FEED_SYNC_INTERVALS: readonly number[] = [60, 240, 720, 1440, 10080];

export interface BankFeedLink {
  readonly linkId: string;
  readonly connectionId: string;
  readonly bankAccountId: string;
  readonly currency: string;
  readonly status: "active" | "stopped";
  readonly stopReason: string | null;
  readonly lastSyncedAt: string | null;
  readonly syncIntervalMinutes: number | null;
  readonly lastResult: BankFeedSyncResult | null;
  readonly syncing: boolean;
}

export interface BankFeedSyncResult {
  readonly at?: string;
  readonly outcome?: "synced" | "no_change" | "consent_ended" | "failed" | "skipped";
  readonly imported?: number;
  readonly alreadyImported?: number;
  readonly refused?: readonly { readonly externalId: string; readonly error: string }[];
  readonly balancesRecorded?: number;
  /** Interim readings of a day replaced by a later reading (ADR-0631). */
  readonly balancesRefreshed?: number;
  readonly filesImported?: number;
  readonly filesRefused?: readonly { readonly name: string; readonly detail: string | null }[];
  readonly removedReported?: readonly string[];
  readonly modifiedReported?: readonly string[];
  readonly error?: { readonly code: string; readonly message: string };
  readonly detail?: string;
}

export interface BankFeedOverview {
  readonly providers: readonly {
    readonly name: BankFeedProviderName;
    readonly environment: string;
  }[];
  readonly connections: readonly BankFeedConnection[];
  readonly links: readonly BankFeedLink[];
}

export interface BankFeedAccount {
  readonly providerAccountId: string;
  readonly name: string | null;
  readonly currency: string;
  readonly identifiers: {
    readonly iban?: string;
    readonly accountNumber?: string;
    readonly mask?: string;
  };
  readonly linkedTo: string | null;
}

export type BankFeedAction =
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "lean_sdk"; readonly config: Readonly<Record<string, unknown>> }
  | { readonly kind: "plaid_link"; readonly linkToken: string }
  | { readonly kind: "none" };

const BASE = "/api/v1/bank-feeds";

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function loadBankFeeds(): Promise<BankFeedOverview> {
  return call("GET", BASE);
}

export function connectBankFeed(
  provider: BankFeedProviderName,
  input: Readonly<Record<string, unknown>>,
): Promise<{ readonly connection: BankFeedConnection; readonly action: BankFeedAction }> {
  return call("POST", `${BASE}/connections`, { provider, input });
}

export function completeBankFeed(
  connectionId: string,
  returned: Readonly<Record<string, string>>,
): Promise<{ readonly connection: BankFeedConnection }> {
  return call("POST", `${BASE}/connections/${encodeURIComponent(connectionId)}/complete`, {
    returned,
  });
}

export function reconnectBankFeed(
  connectionId: string,
): Promise<{ readonly connection: BankFeedConnection; readonly action: BankFeedAction }> {
  return call("POST", `${BASE}/connections/${encodeURIComponent(connectionId)}/reconnect`, {});
}

export function disconnectBankFeed(
  connectionId: string,
): Promise<{ readonly connection: BankFeedConnection; readonly revocation: BankFeedRevocation }> {
  return call("POST", `${BASE}/connections/${encodeURIComponent(connectionId)}/disconnect`, {});
}

/** Asks the provider for the consent's dates now (ADR-0652). */
export function refreshBankFeedConsent(
  connectionId: string,
): Promise<{ readonly connection: BankFeedConnection }> {
  return call(
    "POST",
    `${BASE}/connections/${encodeURIComponent(connectionId)}/refresh-consent`,
    {},
  );
}

/** Stops retrying a revocation that failed at disconnect, forgetting what was kept for it (ADR-0631). */
export function stopBankFeedRevocation(
  connectionId: string,
): Promise<{ readonly connection: BankFeedConnection }> {
  return call(
    "POST",
    `${BASE}/connections/${encodeURIComponent(connectionId)}/stop-revocation`,
    {},
  );
}

export function setBankFeedInterval(
  linkId: string,
  minutes: number | null,
): Promise<{ readonly link: BankFeedLink }> {
  return call("POST", `${BASE}/links/${encodeURIComponent(linkId)}/interval`, { minutes });
}

export function bankFeedAccounts(
  connectionId: string,
): Promise<{ readonly accounts: readonly BankFeedAccount[] }> {
  return call("GET", `${BASE}/connections/${encodeURIComponent(connectionId)}/accounts`);
}

export function linkBankFeed(body: {
  connectionId: string;
  providerAccountId: string;
  bankAccountId: string;
}): Promise<{ readonly link: BankFeedLink }> {
  return call("POST", `${BASE}/links`, body);
}

export function unlinkBankFeed(linkId: string): Promise<{ readonly unlinked: boolean }> {
  return call("POST", `${BASE}/links/${encodeURIComponent(linkId)}/unlink`, {});
}

export function syncBankFeed(linkId: string): Promise<{ readonly link: BankFeedLink }> {
  return call("POST", `${BASE}/links/${encodeURIComponent(linkId)}/sync`, {});
}

/**
 * Which connection a provider's return names. TrueLayer and Tink carry it in `state`
 * (`<connectionId>.<nonce>`); Lean and Yapily in `connection`; a Plaid OAuth return in the session
 * this page stored before opening Link.
 */
export function connectionOfReturn(
  params: Readonly<Record<string, string>>,
  stored: string | null,
): string | null {
  const direct = params["connection"];
  if (direct !== undefined && /^bfc_[0-9a-f]{32}$/.test(direct)) return direct;
  const state = params["state"];
  const fromState = state?.split(".")[0];
  if (fromState !== undefined && /^bfc_[0-9a-f]{32}$/.test(fromState)) return fromState;
  return stored !== null && /^bfc_[0-9a-f]{32}$/.test(stored) ? stored : null;
}

/** What the browser brought back, minus this app's own routing keys. */
export function returnedFields(params: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === "connection" || k === "provider" || k === "outcome") continue;
    out[k] = v;
  }
  return out;
}

export const PLAID_SESSION_KEY = "crossengin.bank-feed.plaid";

const SCRIPTS: Readonly<Record<"lean" | "plaid", string>> = {
  lean: "https://cdn.leantech.me/link/loader/prod/sa/latest/lean-link-loader.min.js",
  plaid: "https://cdn.plaid.com/link/v2/stable/link-initialize.js",
};

/** Loads a provider's consent widget once; the page policy admits it only when the deployment names it. */
export function loadWidget(name: "lean" | "plaid"): Promise<void> {
  const src = SCRIPTS[name];
  if (document.querySelector(`script[src="${src}"]`) !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(name)); // i18n-exempt: the provider name, never shown; the caller renders its own sentence;
    document.head.appendChild(el);
  });
}

/** One line saying what the last sync did, built only from the server's figures. */
export function resultSentence(r: BankFeedSyncResult | null): string {
  if (r === null) return "";
  if (r.outcome === "consent_ended") return tr("bankFeeds.resultConsentEnded");
  if (r.outcome === "failed")
    return tr("bankFeeds.resultFailed", { message: r.error?.message ?? r.detail ?? "" });
  if (r.outcome === "skipped") return tr("bankFeeds.resultSkipped", { message: r.detail ?? "" });
  const parts: string[] = [];
  if ((r.imported ?? 0) > 0) parts.push(tr("bankFeeds.resultImported", { count: r.imported ?? 0 }));
  if ((r.alreadyImported ?? 0) > 0)
    parts.push(tr("bankFeeds.resultAlready", { count: r.alreadyImported ?? 0 }));
  if ((r.refused?.length ?? 0) > 0)
    parts.push(tr("bankFeeds.resultRefused", { count: r.refused?.length ?? 0 }));
  if ((r.balancesRecorded ?? 0) > 0)
    parts.push(tr("bankFeeds.resultBalances", { count: r.balancesRecorded ?? 0 }));
  if ((r.balancesRefreshed ?? 0) > 0)
    parts.push(tr("bankFeeds.resultBalancesRefreshed", { count: r.balancesRefreshed ?? 0 }));
  if ((r.filesRefused?.length ?? 0) > 0)
    parts.push(tr("bankFeeds.resultFilesRefused", { count: r.filesRefused?.length ?? 0 }));
  if ((r.removedReported?.length ?? 0) > 0)
    parts.push(tr("bankFeeds.resultRemoved", { count: r.removedReported?.length ?? 0 }));
  if ((r.modifiedReported?.length ?? 0) > 0)
    parts.push(tr("bankFeeds.resultModified", { count: r.modifiedReported?.length ?? 0 }));
  return parts.length === 0 ? tr("bankFeeds.resultNoChange") : parts.join(" · ");
}
