import { createHash, randomUUID } from "node:crypto";

import type { SystemWriteOrigin, TenantEntityAccess } from "@crossengin/operate-runtime";

import {
  buildBankFeedDispatches,
  type BankFeedNoticeEvent,
  type NoticeRecorder,
} from "./automation-notices.js";
import {
  BANK_FEED_LEASE_MS,
  BANK_FEED_REVOCATION_LEASE_MS,
  BANK_FEED_REVOCATION_MAX_ATTEMPTS,
  BANK_FEED_SYNC_INTERVAL_MAX_MINUTES,
  BANK_FEED_SYNC_INTERVAL_MIN_MINUTES,
  BANK_FEED_SYNC_INTERVAL_SLACK_MINUTES,
  BankFeedError,
  bankFeedDigest,
  openBankFeedValue,
  revocationRetryDelayMinutes,
  sealBankFeedValue,
  sealTenantToken,
  type BankFeedConnectContext,
  type BankFeedProvider,
  type BankFeedProviderName,
  type BankFeedRevocationStatus,
  type BankFeedSyncPage,
  type CredentialHolder,
  type FeedAccount,
  type FeedBalance,
  type FeedConsentState,
  type ProviderCredentials,
} from "./bank-feed-model.js";
import {
  BankFeedLinkTaken,
  newBankFeedConnectionId,
  newBankFeedLinkId,
  type BankFeedConnection,
  type BankFeedLink,
  type BankFeedStorePort,
} from "./bank-feed-store.js";

/**
 * The bank-feed service (ADR-0616): connecting a source, linking one of its accounts to a bank
 * account, and syncing — the one place that writes what a provider returned.
 *
 * Every line is written through the system writer, `bankStatementLine.create` on the gateway's own
 * handler, exactly as the file import writes one (ADR-0504): the guards, the audit row and the unique
 * `(account, external_id)` key are the same, so a line a feed brought in and the same line in a file a
 * person later imports are one line, and the matching that follows (ADR-0505 – ADR-0510) is the
 * matching a file gets. Nothing here touches the matching or the reconciliation.
 */

/** Most pages one account's sync reads in one run, so a drop of a thousand files cannot hold a run for hours. */
export const BANK_FEED_PAGES_PER_RUN = 50;
/** Most lines read back to learn which of a page's are already held. */
export const BANK_FEED_HELD_READ_CEILING = 20_000;
/** Most refusals and reported ids kept on a link's last result. */
export const BANK_FEED_RESULT_LIST_LIMIT = 20;

export const BANK_FEED_REFUSAL_CODES = [
  "bank_feeds_unavailable",
  "bank_feed_provider_unknown",
  "bank_feed_source_invalid",
  "bank_feed_connection_unknown",
  "bank_feed_connection_not_pending",
  "bank_feed_connection_not_active",
  "bank_feed_consent_failed",
  "bank_feed_provider_unavailable",
  "bank_feed_account_unknown",
  "bank_feed_currency_mismatch",
  "bank_feed_account_mismatch",
  "bank_feed_account_identifier_unset",
  "bank_feed_bank_account_linked",
  "bank_feed_account_linked",
  "bank_feed_link_unknown",
  "bank_feed_sync_in_progress",
  "bank_feed_consent_not_readable",
] as const;
export type BankFeedRefusalCode = (typeof BANK_FEED_REFUSAL_CODES)[number];

/** A request this service refuses, with the status the route answers it under. */
export class BankFeedRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: BankFeedRefusalCode | "bank_account_unknown",
    readonly detail: string,
  ) {
    super(detail);
    this.name = "BankFeedRefusal";
  }
}

/** What a provider error means to a person who asked for something now. */
function refusalOfProviderError(err: BankFeedError, during: string): BankFeedRefusal {
  if (err.code === "bank_feed_source_invalid")
    return new BankFeedRefusal(422, "bank_feed_source_invalid", err.message);
  if (err.kind === "retryable")
    return new BankFeedRefusal(503, "bank_feed_provider_unavailable", `${during}: ${err.message}`);
  return new BankFeedRefusal(
    422,
    "bank_feed_consent_failed",
    `${during}: ${err.message} (${err.code})`,
  );
}

export type BankFeedSyncReason = "schedule" | "sync_now" | "webhook" | "linked";

/** The system writer for one company and one cause, or why it cannot be had. */
export type BankFeedAccessResolver = (
  tenantId: string,
  origin: SystemWriteOrigin,
) => Promise<
  | { readonly kind: "access"; readonly access: TenantEntityAccess }
  | { readonly kind: "unavailable"; readonly reason: string }
>;

export interface BankFeedServiceOptions {
  readonly store: BankFeedStorePort;
  readonly secret: Uint8Array;
  readonly providers: ReadonlyMap<BankFeedProviderName, BankFeedProvider>;
  /** Where a provider returns the person's browser: the console's bank-feed return page. */
  readonly returnUrl: string;
  readonly accessFor: BankFeedAccessResolver;
  /** Where a consent that ended, or a statement file refused, is told; null tells nobody. */
  readonly notices: NoticeRecorder | null;
  /** The roles told: the same roles that may connect and link a feed. */
  readonly adminRoles: readonly string[];
  /**
   * Where a pending revocation's next attempt is armed to run at its own time (ADR-0641), rather
   * than at the next hourly job. Absent: the job's scheduled run is the only retry, as before.
   */
  readonly revocationTimers?: RevocationTimerPort;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}

/** The part of `BankFeedRevocationTimers` the service drives. */
export interface RevocationTimerPort {
  arm(tenantId: string, connectionId: string, nextAt: string): void;
  disarm(connectionId: string): void;
}

/** One connection as a person is shown it: never a credential. */
export interface BankFeedConnectionView {
  readonly connectionId: string;
  readonly provider: BankFeedProviderName;
  readonly status: BankFeedConnection["status"];
  readonly statusReason: string | null;
  readonly consentExpiresAt: string | null;
  /**
   * Whether a person must give consent again before the feed can sync (ADR-0619): the provider said
   * the consent ended, or the expiry it stated has passed even though no sync has met it yet.
   */
  readonly needsReconsent: boolean;
  /**
   * When the bank asks the person to reconfirm the consent (Yapily's `reconfirmBy`, ADR-0631), kept
   * apart from `consentExpiresAt`: a provider may keep reading past it, so passing it does not stop the
   * sync, while passing the expiry does.
   */
  readonly consentReconfirmBy: string | null;
  /** The reconfirmation date has passed on a connection that is still active (ADR-0631). */
  readonly needsReconfirm: boolean;
  /**
   * The stored expiry was never stated under the two-date model, so it may be the reconfirm-by date
   * (a Yapily row stored before ADR-0631, ADR-0652). The console says the date is unconfirmed and
   * offers a check; `needsReconsent` does not claim the consent ended on that date alone.
   */
  readonly consentExpiryUnconfirmed: boolean;
  /** A revocation at the provider owed after a disconnect, and where it stands (ADR-0631). */
  readonly revocation: BankFeedRevocationState | null;
  readonly createdAt: string;
}

/** Where a revocation that failed at disconnect stands (ADR-0631). Never a credential. */
export interface BankFeedRevocationState {
  readonly status: BankFeedRevocationStatus;
  /** Attempts made so far, the one at disconnect included. */
  readonly attempts: number;
  readonly maxAttempts: number;
  /** When the next attempt is due; null once it is no longer pending. */
  readonly nextAttemptAt: string | null;
  /** The last attempt's error code. */
  readonly lastError: string | null;
}

/**
 * What disconnecting did at the provider (ADR-0619). `revoked`: the provider ended the consent.
 * `already_ended`: the provider holds no live consent to end. `failed`: the provider could not be
 * asked or refused, so the consent may still be live there until it expires or the person revokes it
 * at their bank. `not_supported`: the source has nothing to revoke (an SFTP drop). `nothing_held`: the
 * connection held no credentials (it never finished connecting, or was disconnected already). The
 * credentials are forgotten here whatever the outcome.
 */
export type BankFeedRevocation =
  | { readonly outcome: "revoked" | "already_ended" | "not_supported" | "nothing_held" }
  | { readonly outcome: "failed"; readonly code: string; readonly detail: string };

export interface BankFeedLinkView {
  readonly linkId: string;
  readonly connectionId: string;
  readonly bankAccountId: string;
  readonly currency: string;
  readonly status: BankFeedLink["status"];
  readonly stopReason: string | null;
  readonly lastSyncedAt: string | null;
  readonly lastResult: Readonly<Record<string, unknown>> | null;
  readonly syncing: boolean;
  readonly syncIntervalMinutes: number | null;
}

export interface BankFeedSyncSummary {
  /** Revocations retried on this run (ADR-0631), and how many of them ended or were given up. */
  readonly revocationsRetried: number;
  readonly revocationsCompleted: number;
  readonly revocationsGivenUp: number;
  readonly links: number;
  /** Links a scheduled run left alone because their own interval had not passed (ADR-0619). */
  readonly deferredLinks: number;
  readonly imported: number;
  readonly alreadyImported: number;
  readonly refusedLines: number;
  readonly failedLinks: number;
  readonly stoppedLinks: number;
  readonly skippedLinks: number;
}

interface SealedConnection {
  readonly active: ProviderCredentials | null;
  readonly pending: ProviderCredentials | null;
  /**
   * A disconnected connection's credentials, kept for one call only — the revocation that failed at
   * disconnect and is retried (ADR-0631). Never used to read data; forgotten once the retry ends.
   */
  readonly revoking?: ProviderCredentials | null;
}

/** One attempt to revoke at the provider: what happened, and the credentials as they stand after it. */
interface RevocationAttempt {
  readonly revocation: BankFeedRevocation;
  /** Whether a later attempt could succeed where this one failed (an outage, a provider not configured now). */
  readonly retryable: boolean;
  /** The credentials after the attempt (a provider may have rotated a token while trying). */
  readonly credentials: ProviderCredentials | null;
}

const FORGOTTEN: SealedConnection = { active: null, pending: null, revoking: null };

const normalIdentifier = (s: string): string => s.replace(/\s+/g, "").toUpperCase();

/** Two decimal figures that are the same amount however many trailing zeros each was written with. */
function sameDecimal(a: unknown, b: string): boolean {
  const norm = (v: unknown): string | null => {
    const t = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : null;
    if (t === null || !/^-?\d+(\.\d+)?$/.test(t)) return null;
    const neg = t.startsWith("-");
    const [whole = "0", frac = ""] = (neg ? t.slice(1) : t).split(".");
    const w = whole.replace(/^0+(?=\d)/, "");
    const f = frac.replace(/0+$/, "");
    const body = f.length > 0 ? `${w}.${f}` : w;
    return neg && body !== "0" ? `-${body}` : body;
  };
  const x = norm(a);
  return x !== null && x === norm(b);
}

/**
 * One reading per statement reference out of a page's balances, chosen by one rule whatever the
 * provider (ADR-0641). A closing balance is what a statement stated, so the first
 * reading of a reference is kept; an interim reading describes the balance as the provider read it,
 * so the last reading of a reference in the page is kept, because it is the one read latest. Across
 * pages the same rule holds without this: each page re-reads what is stored, so a later page's
 * interim reading refreshes the row an earlier page wrote, and a later page never replaces a closing
 * balance.
 */
export function latestBalanceReadings(balances: readonly FeedBalance[]): readonly FeedBalance[] {
  const chosen = new Map<string, FeedBalance>();
  for (const b of balances) {
    const interim = b.balanceType !== undefined && b.balanceType !== "closing_booked";
    if (interim || !chosen.has(b.statementReference)) chosen.set(b.statementReference, b);
  }
  return [...chosen.values()];
}

/** Two instants, or two nulls, that name the same moment however each was written. */
function sameInstant(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return Date.parse(a) === Date.parse(b);
}

/**
 * Whether the provider has stated this row's two consent dates (ADR-0660).
 *
 * `consentStatedAt` says so for every row written since ADR-0652. A row written between ADR-0631 and
 * ADR-0652 has it null, and for one of them the fact is still in the row: every writer of
 * `consent_reconfirm_by` there has ever been — connecting, a sync, and the restatement ADR-0641 added —
 * wrote it in the same update as `consent_expires_at`, from one read of the provider's consent
 * resource, so a non-null reconfirm-by date is that statement. What the row does not hold is *when*:
 * the instant was never stored, so none is written here (any value would be a guess) and the next sync
 * or consent check stamps the real one. A row with no reconfirm-by date cannot be told from one stored
 * before ADR-0631, whose expiry may be the reconfirm-by date, and stays unconfirmed until it is asked.
 */
export function consentDatesStated(
  c: Pick<BankFeedConnection, "consentStatedAt" | "consentReconfirmBy">,
): boolean {
  return c.consentStatedAt !== null || c.consentReconfirmBy !== null;
}

/**
 * How many never-stated consents one boot asks the provider about (ADR-0664). Such rows exist only
 * from before ADR-0652 and each is restated once, so this bounds a first boot after upgrade, not a
 * steady state; the rest wait for their next sync or a person's check.
 */
export const BANK_FEED_BOOT_CONSENT_RESTATEMENTS = 200;

export class BankFeedService {
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  constructor(private readonly o: BankFeedServiceOptions) {
    this.now = o.now ?? (() => new Date());
    this.log = o.log ?? ((line) => console.warn(line));
  }

  get providerNames(): readonly BankFeedProviderName[] {
    return [...this.o.providers.keys()];
  }

  private provider(name: BankFeedProviderName): BankFeedProvider {
    const p = this.o.providers.get(name);
    if (p === undefined)
      throw new BankFeedRefusal(
        400,
        "bank_feed_provider_unknown",
        `this deployment has no ${name} bank feed configured`,
      );
    return p;
  }

  private open(c: BankFeedConnection): SealedConnection {
    const v = openBankFeedValue(
      this.o.secret,
      c.tenantId,
      c.connectionId,
      "credentials",
      c.credentialsSealed,
    );
    if (v === null || typeof v !== "object") {
      throw new BankFeedError(
        "consent_ended",
        "bank_feed_credentials_unreadable",
        "the connection's stored credentials do not open under this deployment's BANK_FEED_SECRET",
      );
    }
    const r = v as Record<string, unknown>;
    return {
      active: (r["active"] as ProviderCredentials | null | undefined) ?? null,
      pending: (r["pending"] as ProviderCredentials | null | undefined) ?? null,
      revoking: (r["revoking"] as ProviderCredentials | null | undefined) ?? null,
    };
  }

  private seal(tenantId: string, connectionId: string, value: SealedConnection): string {
    return sealBankFeedValue(this.o.secret, tenantId, connectionId, "credentials", value);
  }

  private context(
    c: { tenantId: string; connectionId: string },
    input: Readonly<Record<string, unknown>>,
    reconnecting: ProviderCredentials | null,
  ): BankFeedConnectContext {
    return {
      tenantId: c.tenantId,
      connectionId: c.connectionId,
      tenantToken: sealTenantToken(this.o.secret, c.tenantId),
      returnUrl: this.o.returnUrl,
      reconnecting,
      input,
    };
  }

  private digestOf(provider: BankFeedProviderName, handle: string | null): string | null {
    return handle === null ? null : bankFeedDigest(this.o.secret, provider, handle);
  }

  /**
   * The credentials a provider holds while it works, persisted the moment a provider rotates them —
   * as the connection's active credentials, or, for a revocation retried after a disconnect
   * (ADR-0631), as the credentials kept for that call, and only while the revocation is still pending.
   */
  private holder(
    c: BankFeedConnection,
    active: ProviderCredentials,
    field: "active" | "revoking" = "active",
  ): CredentialHolder {
    let current = active;
    return {
      current: () => current,
      replace: async (next) => {
        current = next;
        await this.o.store.updateConnection(c.tenantId, c.connectionId, {
          credentialsSealed: this.seal(
            c.tenantId,
            c.connectionId,
            field === "active"
              ? { active: next, pending: null }
              : { active: null, pending: null, revoking: next },
          ),
          ...(field === "revoking" ? { onlyWhileRevocationPending: true } : {}),
        });
      },
    };
  }

  private async connectionOrRefuse(
    tenantId: string,
    connectionId: string,
  ): Promise<BankFeedConnection> {
    const c = await this.o.store.connection(tenantId, connectionId);
    if (c === null)
      throw new BankFeedRefusal(
        404,
        "bank_feed_connection_unknown",
        "no bank-feed connection with that id in this workspace",
      );
    return c;
  }

  // ── What a person sees ─────────────────────────────────────────────────────────────────────────

  async overview(
    tenantId: string,
  ): Promise<{ connections: BankFeedConnectionView[]; links: BankFeedLinkView[] }> {
    const [connections, links] = await Promise.all([
      this.o.store.connections(tenantId),
      this.o.store.links(tenantId),
    ]);
    const at = this.now().getTime();
    return {
      connections: connections.map((c) => this.view(c)),
      links: links.map((l) => ({
        linkId: l.linkId,
        connectionId: l.connectionId,
        bankAccountId: l.bankAccountId,
        currency: l.currency,
        status: l.status,
        stopReason: l.stopReason,
        lastSyncedAt: l.lastSyncedAt,
        lastResult: l.lastResult,
        syncing: l.syncLeaseUntil !== null && Date.parse(l.syncLeaseUntil) > at,
        syncIntervalMinutes: l.syncIntervalMinutes,
      })),
    };
  }

  // ── Connecting ─────────────────────────────────────────────────────────────────────────────────

  async connect(
    tenantId: string,
    providerName: BankFeedProviderName,
    input: Readonly<Record<string, unknown>>,
    createdBy: string | null,
  ): Promise<{ connection: BankFeedConnectionView; action: unknown }> {
    const provider = this.provider(providerName);
    const connectionId = newBankFeedConnectionId();
    const ctx = this.context({ tenantId, connectionId }, input, null);
    let start;
    try {
      start = await provider.start(ctx);
    } catch (err) {
      if (err instanceof BankFeedError)
        throw refusalOfProviderError(err, `starting the ${providerName} connection`);
      throw err;
    }
    let connection = await this.o.store.insertConnection({
      tenantId,
      connectionId,
      provider: providerName,
      status: "pending",
      credentialsSealed: this.seal(tenantId, connectionId, {
        active: null,
        pending: start.credentials,
      }),
      lookupDigest: this.digestOf(providerName, start.lookupHandle),
      createdBy,
    });
    // A source with nothing for the browser to do (an SFTP drop) is completed at once: its "consent"
    // is the server accepting its pinned host key and credential.
    if (start.action.kind === "none")
      connection = await this.completeConnection(connection, {}, input);
    return { connection: this.view(connection), action: start.action };
  }

  async reconnect(
    tenantId: string,
    connectionId: string,
  ): Promise<{ connection: BankFeedConnectionView; action: unknown }> {
    const c = await this.connectionOrRefuse(tenantId, connectionId);
    if (c.status === "disabled")
      throw new BankFeedRefusal(
        409,
        "bank_feed_connection_not_active",
        "a disconnected feed cannot be reconnected; connect it again",
      );
    const provider = this.provider(c.provider);
    const sealed = this.open(c);
    if (provider.name === "sftp") {
      throw new BankFeedRefusal(
        409,
        "bank_feed_connection_not_active",
        "an SFTP source is reconnected by connecting it again with its corrected settings",
      );
    }
    const ctx = this.context(c, {}, sealed.active);
    let start;
    try {
      start = await provider.start(ctx);
    } catch (err) {
      if (err instanceof BankFeedError)
        throw refusalOfProviderError(err, `restarting the ${c.provider} consent`);
      throw err;
    }
    const next = await this.o.store.updateConnection(tenantId, connectionId, {
      credentialsSealed: this.seal(tenantId, connectionId, {
        active: sealed.active,
        pending: start.credentials,
      }),
      ...(start.lookupHandle !== null
        ? { lookupDigest: this.digestOf(c.provider, start.lookupHandle) }
        : {}),
    });
    return { connection: this.view(next ?? c), action: start.action };
  }

  /** Finishes a consent with what the browser brought back (a code, a consent token, a public token). */
  async complete(
    tenantId: string,
    connectionId: string,
    returned: Readonly<Record<string, string>>,
  ): Promise<BankFeedConnectionView> {
    const c = await this.connectionOrRefuse(tenantId, connectionId);
    return this.view(await this.completeConnection(c, returned, {}));
  }

  private async completeConnection(
    c: BankFeedConnection,
    returned: Readonly<Record<string, string>>,
    input: Readonly<Record<string, unknown>>,
  ): Promise<BankFeedConnection> {
    const sealed = this.open(c);
    if (sealed.pending === null)
      throw new BankFeedRefusal(
        409,
        "bank_feed_connection_not_pending",
        "this connection is not waiting for a consent",
      );
    const provider = this.provider(c.provider);
    let done;
    try {
      done = await provider.complete(
        sealed.pending,
        returned,
        this.context(c, input, sealed.active),
      );
    } catch (err) {
      if (err instanceof BankFeedError)
        throw refusalOfProviderError(err, `completing the ${c.provider} connection`);
      throw err;
    }
    const next = await this.o.store.updateConnection(c.tenantId, c.connectionId, {
      status: "active",
      statusReason: null,
      credentialsSealed: this.seal(c.tenantId, c.connectionId, {
        active: done.credentials,
        pending: null,
      }),
      consentExpiresAt: done.consentExpiresAt,
      consentReconfirmBy: done.consentReconfirmBy ?? null,
      // Both dates as the provider stated them on connecting (ADR-0652); absent when it did not.
      ...(done.consentReconfirmBy !== undefined ? { consentStated: true as const } : {}),
      ...(done.lookupHandle !== null
        ? { lookupDigest: this.digestOf(c.provider, done.lookupHandle) }
        : {}),
    });
    // A reconnection gives its accounts back their sync.
    await this.o.store.setLinksStatus(c.tenantId, c.connectionId, "active", null);
    return next ?? c;
  }

  /**
   * Disconnects a feed (ADR-0619, ADR-0631): asks the provider to end the consent where it documents a
   * call for it, then stops the links and stops reading data **whatever the provider answered**.
   *
   * A revocation that failed for a reason a later attempt could clear (the provider down, or not
   * configured here now) is retried on the bank-feed job's runs, with growing waits, up to
   * `BANK_FEED_REVOCATION_MAX_ATTEMPTS` attempts in all; the credentials are kept sealed until then
   * for that one call and for nothing else. One that failed for a reason a retry would meet again, or
   * whose last attempt failed, is given up: the credentials are forgotten and the company is told to
   * revoke the access at its bank. The failure is on the answer and in the connection's reason either
   * way, never hidden.
   */
  async disconnect(
    tenantId: string,
    connectionId: string,
  ): Promise<{ connection: BankFeedConnectionView; revocation: BankFeedRevocation }> {
    const c = await this.connectionOrRefuse(tenantId, connectionId);
    // Disconnected already: nothing more is asked of the provider, and a revocation still being
    // retried keeps its state (rewriting the row here would cancel it).
    if (c.status === "disabled")
      return { connection: this.view(c), revocation: { outcome: "nothing_held" } };
    const attempt = await this.attemptRevocation(c, this.openActive(c), "active");
    await this.o.store.setLinksStatus(tenantId, connectionId, "stopped", "disconnected");
    const revocation = attempt.revocation;
    const retry =
      revocation.outcome === "failed" && attempt.retryable && attempt.credentials !== null;
    const givenUp = revocation.outcome === "failed" && !retry;
    const reason =
      revocation.outcome !== "failed"
        ? "disconnected by a person"
        : retry
          ? `disconnected by a person; the provider's revocation failed (${revocation.code}) and is being retried`
          : `disconnected by a person; the provider's revocation failed (${revocation.code}), so the consent may stay live there until it expires`;
    const next = await this.o.store.updateConnection(tenantId, connectionId, {
      status: "disabled",
      statusReason: reason.slice(0, 300),
      // Nothing more can be read: the active credentials are forgotten. Only a revocation still owed
      // keeps them, under their own field, for that one call.
      credentialsSealed: this.seal(
        tenantId,
        connectionId,
        retry ? { active: null, pending: null, revoking: attempt.credentials } : FORGOTTEN,
      ),
      lookupDigest: null,
      revocationAttempts: revocation.outcome === "failed" ? 1 : 0,
      revocationStatus: retry ? "pending" : givenUp ? "given_up" : null,
      revocationNextAt: retry ? this.after(revocationRetryDelayMinutes(1)) : null,
      revocationLastError: revocation.outcome === "failed" ? revocation.code.slice(0, 300) : null,
    });
    if (revocation.outcome === "failed") {
      this.log(
        `[bank-feeds] ${c.provider} connection ${connectionId} disconnected; revocation at the provider failed: ${revocation.code}` +
          (retry ? " (retried when its next attempt is due)" : ""),
      );
    }
    if (givenUp) await this.notify(c, "revocation_failed", `${connectionId}:given_up`);
    if (next !== null) this.armRevocationTimers([next]);
    return { connection: this.view(next ?? c), revocation };
  }

  /** The connection's active credentials for a revocation, or why they cannot be had. */
  private openActive(c: BankFeedConnection): ProviderCredentials | BankFeedError | null {
    try {
      return this.open(c).active;
    } catch (err) {
      if (err instanceof BankFeedError) return err;
      throw err;
    }
  }

  private after(minutes: number): string {
    return new Date(this.now().getTime() + minutes * 60_000).toISOString();
  }

  /** One call to the provider's revocation, classified by whether a later attempt could do better. */
  private async attemptRevocation(
    c: BankFeedConnection,
    creds: ProviderCredentials | BankFeedError | null,
    field: "active" | "revoking",
  ): Promise<RevocationAttempt> {
    if (creds instanceof BankFeedError) {
      // Credentials that do not open under this deployment's secret open under no later attempt.
      return {
        revocation: { outcome: "failed", code: creds.code, detail: creds.message },
        retryable: false,
        credentials: null,
      };
    }
    if (creds === null)
      return { revocation: { outcome: "nothing_held" }, retryable: false, credentials: null };
    const provider = this.o.providers.get(c.provider);
    if (provider === undefined) {
      // Retryable: an operator who removed the provider's settings by mistake may put them back.
      return {
        revocation: {
          outcome: "failed",
          code: "bank_feed_provider_unknown",
          detail: `this deployment no longer has a ${c.provider} bank feed configured, so the consent could not be revoked`,
        },
        retryable: true,
        credentials: creds,
      };
    }
    if (provider.revoke === undefined)
      return { revocation: { outcome: "not_supported" }, retryable: false, credentials: null };
    const holder = this.holder(c, creds, field);
    try {
      await provider.revoke(holder, { connectionId: c.connectionId });
      return { revocation: { outcome: "revoked" }, retryable: false, credentials: null };
    } catch (err) {
      if (err instanceof BankFeedError) {
        if (err.kind === "consent_ended")
          return { revocation: { outcome: "already_ended" }, retryable: false, credentials: null };
        return {
          revocation: { outcome: "failed", code: err.code, detail: err.message.slice(0, 300) },
          // A request the provider refused (`rejected`) is refused again next time.
          retryable: err.kind === "retryable",
          credentials: holder.current(),
        };
      }
      return {
        revocation: {
          outcome: "failed",
          code: err instanceof Error ? err.name : "error",
          detail: "the revocation call failed unexpectedly",
        },
        retryable: true,
        credentials: holder.current(),
      };
    }
  }

  /**
   * Retries the company's revocations that are due (ADR-0631): from the bank-feed job's scheduled
   * run, and — when this process holds revocation timers — from the timer armed for each pending
   * revocation's next attempt (ADR-0641), so a due retry runs within minutes rather than at the next
   * hourly job. The timer path is not gated on the company's tenant state: a revocation writes no
   * business record, and it is the one act a suspended or archived company most needs done. Each is taken with a conditional claim, so two runs never call one provider twice for it. One
   * that succeeds, or finds the consent already gone, forgets the credentials; one whose last allowed
   * attempt fails is given up, forgets them too, and tells the company to revoke the access at its bank.
   */
  async retryRevocations(
    tenantId: string,
  ): Promise<{ retried: number; completed: number; givenUp: number }> {
    const out = { retried: 0, completed: 0, givenUp: 0 };
    const at = this.now().getTime();
    const held = await this.o.store.connections(tenantId);
    const due = held.filter(
      (c) =>
        c.revocationStatus === "pending" &&
        c.revocationNextAt !== null &&
        Date.parse(c.revocationNextAt) <= at,
    );
    await this.retryDue(tenantId, due, out);
    // Whatever is still pending gets a timer for its next attempt (ADR-0641) — the ones just moved
    // on, and any this process had no timer for (it restarted, or another replica disconnected it).
    // A failed retry arms nothing here; the scheduled job's next run still finds it.
    if (this.o.revocationTimers !== undefined && held.some((c) => c.revocationStatus === "pending"))
      this.armRevocationTimers(await this.o.store.connections(tenantId));
    return out;
  }

  /** Arms a timer for each pending revocation, and drops the timer of every other connection. */
  private armRevocationTimers(conns: readonly BankFeedConnection[]): void {
    const timers = this.o.revocationTimers;
    if (timers === undefined) return;
    for (const c of conns) {
      if (c.revocationStatus === "pending" && c.revocationNextAt !== null)
        timers.arm(c.tenantId, c.connectionId, c.revocationNextAt);
      else timers.disarm(c.connectionId);
    }
  }

  private async retryDue(
    tenantId: string,
    due: readonly BankFeedConnection[],
    out: { retried: number; completed: number; givenUp: number },
  ): Promise<void> {
    for (const candidate of due) {
      const c = await this.o.store.claimRevocation(
        tenantId,
        candidate.connectionId,
        BANK_FEED_REVOCATION_LEASE_MS,
      );
      if (c === null) continue;
      out.retried += 1;
      let creds: ProviderCredentials | BankFeedError | null;
      try {
        creds = this.open(c).revoking ?? null;
      } catch (err) {
        if (!(err instanceof BankFeedError)) throw err;
        creds = err;
      }
      const attempt =
        creds === null
          ? ({
              revocation: {
                outcome: "failed",
                code: "bank_feed_credentials_absent",
                detail: "no credentials were kept for the revocation",
              },
              retryable: false,
              credentials: null,
            } satisfies RevocationAttempt)
          : await this.attemptRevocation(c, creds, "revoking");
      const attempts = c.revocationAttempts + 1;
      const r = attempt.revocation;
      if (r.outcome === "revoked" || r.outcome === "already_ended") {
        out.completed += 1;
        await this.o.store.updateConnection(tenantId, c.connectionId, {
          credentialsSealed: this.seal(tenantId, c.connectionId, FORGOTTEN),
          statusReason:
            r.outcome === "revoked"
              ? `disconnected by a person; the provider confirmed the revocation on attempt ${attempts.toString()}`
              : `disconnected by a person; the provider reported the consent already ended, on attempt ${attempts.toString()}`,
          revocationStatus: null,
          revocationAttempts: attempts,
          revocationNextAt: null,
          revocationLastError: null,
          onlyWhileRevocationPending: true,
        });
        continue;
      }
      // A provider that no longer documents a revocation call (`not_supported`) cannot be asked again:
      // that is given up like a refusal, with its own code.
      const code = r.outcome === "failed" ? r.code : "bank_feed_revocation_not_supported";
      if (
        r.outcome === "failed" &&
        attempt.retryable &&
        attempt.credentials !== null &&
        attempts < BANK_FEED_REVOCATION_MAX_ATTEMPTS
      ) {
        await this.o.store.updateConnection(tenantId, c.connectionId, {
          credentialsSealed: this.seal(tenantId, c.connectionId, {
            active: null,
            pending: null,
            revoking: attempt.credentials,
          }),
          revocationAttempts: attempts,
          revocationNextAt: this.after(revocationRetryDelayMinutes(attempts)),
          revocationLastError: code.slice(0, 300),
          onlyWhileRevocationPending: true,
        });
        continue;
      }
      out.givenUp += 1;
      const done = await this.o.store.updateConnection(tenantId, c.connectionId, {
        credentialsSealed: this.seal(tenantId, c.connectionId, FORGOTTEN),
        statusReason:
          `disconnected by a person; the provider's revocation failed ${attempts.toString()} time(s) (${code}), so the consent may stay live there until it expires — revoke it with the bank`.slice(
            0,
            300,
          ),
        revocationStatus: "given_up",
        revocationAttempts: attempts,
        revocationNextAt: null,
        revocationLastError: code.slice(0, 300),
        onlyWhileRevocationPending: true,
      });
      // A person who stopped the retries meanwhile was already told; nothing more is said.
      if (done !== null) {
        this.log(
          `[bank-feeds] ${c.provider} connection ${c.connectionId}: revocation given up after ${attempts.toString()} attempt(s): ${code}`,
        );
        await this.notify(c, "revocation_failed", `${c.connectionId}:given_up`);
      }
    }
  }

  /**
   * Stops retrying a revocation and forgets the credentials kept for it (ADR-0631): ADR-0619's promise
   * that a disconnect stops this deployment holding the credentials, kept for a person who would rather
   * revoke the access at the bank than wait for the provider. A connection with no revocation pending
   * is answered as it stands.
   */
  async stopRevocation(tenantId: string, connectionId: string): Promise<BankFeedConnectionView> {
    const c = await this.connectionOrRefuse(tenantId, connectionId);
    if (c.revocationStatus !== "pending") return this.view(c);
    const next = await this.o.store.updateConnection(tenantId, connectionId, {
      credentialsSealed: this.seal(tenantId, connectionId, FORGOTTEN),
      statusReason:
        `disconnected by a person; retrying the provider's revocation was stopped (${c.revocationLastError ?? "failed"}) — revoke the access with the bank`.slice(
          0,
          300,
        ),
      revocationStatus: "abandoned",
      revocationNextAt: null,
      onlyWhileRevocationPending: true,
    });
    this.o.revocationTimers?.disarm(connectionId);
    return this.view(next ?? (await this.connectionOrRefuse(tenantId, connectionId)));
  }

  private view(c: BankFeedConnection): BankFeedConnectionView {
    const expired =
      c.consentExpiresAt !== null && Date.parse(c.consentExpiresAt) <= this.now().getTime();
    const unconfirmed = this.expiryUnconfirmed(c);
    return {
      connectionId: c.connectionId,
      provider: c.provider,
      status: c.status,
      statusReason: c.statusReason,
      consentExpiresAt: c.consentExpiresAt,
      needsReconsent:
        c.status === "consent_ended" || (c.status === "active" && expired && !unconfirmed),
      consentExpiryUnconfirmed: unconfirmed,
      consentReconfirmBy: c.consentReconfirmBy,
      needsReconfirm:
        c.status === "active" &&
        c.consentReconfirmBy !== null &&
        Date.parse(c.consentReconfirmBy) <= this.now().getTime(),
      revocation:
        c.revocationStatus === null
          ? null
          : {
              status: c.revocationStatus,
              attempts: c.revocationAttempts,
              maxAttempts: BANK_FEED_REVOCATION_MAX_ATTEMPTS,
              nextAttemptAt: c.revocationStatus === "pending" ? c.revocationNextAt : null,
              lastError: c.revocationLastError,
            },
      createdAt: c.createdAt,
    };
  }

  /**
   * Whether the stored expiry may be another date (ADR-0652): the provider keeps two consent dates and
   * can be asked for them (`readConsentState`), and it has never stated them on this row. A provider
   * with one date, or one this deployment no longer configures, is answered from its stored date.
   * "Never stated" is `consentDatesStated`, which also reads a row stored before ADR-0652 (ADR-0660).
   */
  private expiryUnconfirmed(c: BankFeedConnection): boolean {
    return (
      c.status === "active" &&
      c.consentExpiresAt !== null &&
      !consentDatesStated(c) &&
      this.o.providers.get(c.provider)?.readConsentState !== undefined
    );
  }

  /**
   * Whether a connection's stored expiry is unconfirmed (ADR-0652): what the console calls it, and
   * what {@link restateUnconfirmedConsents} asks the provider about at boot (ADR-0664).
   */
  consentDatesUnconfirmed(c: BankFeedConnection): boolean {
    return this.expiryUnconfirmed(c);
  }

  /**
   * Asks the provider once for the dates of each connection whose consent dates were never stated on
   * its row (ADR-0664) — a Yapily row stored before ADR-0652 with no reconfirm-by date, which
   * `consentDatesStated` cannot tell from one stored before ADR-0631 whose expiry may be the
   * reconfirm-by date. Run at boot, so such a row reads correctly without waiting for a sync (a
   * connection with no linked account never syncs) or for a person to press Check.
   *
   * Each connection goes through {@link refreshConsent}, the same read a person's check makes: a live
   * consent's two dates are stored as stated, one the provider reports ended is ended as a sync would
   * end it. Nothing is derived — a reconfirm-by date is a fact of the bank's consent (only a UK consent
   * has one, and a reauthorised consent moves it), so a date computed from when the row was created
   * would be a guess the console then shows as the bank's. A read that fails leaves the row as it
   * was, still unconfirmed, and is counted; at most `limit` connections are asked, the rest counted.
   */
  async restateUnconfirmedConsents(
    items: readonly { readonly tenantId: string; readonly connectionId: string }[],
    limit: number,
  ): Promise<{
    readonly restated: number;
    readonly ended: number;
    readonly failed: number;
    /** Each distinct reason a read failed: a refusal's or provider error's code, else the error's name. */
    readonly failureCodes: readonly string[];
    readonly deferred: number;
  }> {
    let restated = 0;
    let ended = 0;
    let failed = 0;
    const failureCodes = new Set<string>();
    for (const item of items.slice(0, limit)) {
      try {
        const view = await this.refreshConsent(item.tenantId, item.connectionId);
        if (view.status === "active") restated += 1;
        else ended += 1;
      } catch (err) {
        failed += 1;
        failureCodes.add(
          err instanceof BankFeedRefusal || err instanceof BankFeedError
            ? err.code
            : err instanceof Error
              ? err.name
              : "error",
        );
      }
    }
    return {
      restated,
      ended,
      failed,
      failureCodes: [...failureCodes].sort(),
      deferred: Math.max(0, items.length - limit),
    };
  }

  /**
   * Asks the provider for the consent's dates now (ADR-0652), for a person who wants to know rather
   * than wait for the next sync. A live consent's two dates are stored as stated; a consent the
   * provider reports ended, cannot find, or states expired is ended exactly as a sync would end it,
   * and the view says so. A read that fails for any other reason is refused and changes nothing.
   */
  async refreshConsent(tenantId: string, connectionId: string): Promise<BankFeedConnectionView> {
    const c = await this.connectionOrRefuse(tenantId, connectionId);
    const creds = this.activeCredentials(c);
    const provider = this.provider(c.provider);
    if (provider.readConsentState === undefined) {
      throw new BankFeedRefusal(
        409,
        "bank_feed_consent_not_readable",
        `${c.provider} does not state a consent's dates on request; its expiry is the one it gave when connected`,
      );
    }
    let stated: FeedConsentState | null;
    try {
      stated = await provider.readConsentState(this.holder(c, creds), {
        connectionId: c.connectionId,
      });
    } catch (err) {
      if (err instanceof BankFeedError) {
        if (err.kind === "consent_ended") {
          await this.endConsent(c, err);
          return this.view((await this.o.store.connection(tenantId, connectionId)) ?? c);
        }
        throw refusalOfProviderError(err, `reading the ${c.provider} consent`);
      }
      throw err;
    }
    const at = this.now().getTime();
    if (stated === null || (stated.expiresAt !== null && Date.parse(stated.expiresAt) <= at)) {
      await this.endConsent(
        c,
        stated === null
          ? new BankFeedError(
              "consent_ended",
              "consent_not_found",
              "the provider holds no consent for this connection",
            )
          : new BankFeedError(
              "consent_ended",
              "consent_expired",
              `the bank consent expired at ${stated.expiresAt ?? ""}`,
            ),
      );
      return this.view((await this.o.store.connection(tenantId, connectionId)) ?? c);
    }
    const next = await this.o.store.updateConnection(tenantId, connectionId, {
      consentExpiresAt: stated.expiresAt,
      consentReconfirmBy: stated.reconfirmBy,
      consentStated: true,
    });
    return this.view(next ?? c);
  }

  private activeCredentials(c: BankFeedConnection): ProviderCredentials {
    if (c.status !== "active") {
      throw new BankFeedRefusal(
        409,
        "bank_feed_connection_not_active",
        `this connection is ${c.status}${c.statusReason !== null ? ` (${c.statusReason})` : ""}`,
      );
    }
    const sealed = this.open(c);
    if (sealed.active === null)
      throw new BankFeedRefusal(
        409,
        "bank_feed_connection_not_active",
        "this connection holds no credentials",
      );
    return sealed.active;
  }

  /** The accounts the connection reaches, each with the bank account it is linked to, if any. */
  async accounts(
    tenantId: string,
    connectionId: string,
  ): Promise<readonly (FeedAccount & { readonly linkedTo: string | null })[]> {
    const c = await this.connectionOrRefuse(tenantId, connectionId);
    const creds = this.activeCredentials(c);
    let accounts;
    try {
      accounts = await this.provider(c.provider).accounts(this.holder(c, creds));
    } catch (err) {
      if (err instanceof BankFeedError) {
        if (err.kind === "consent_ended") await this.endConsent(c, err);
        throw refusalOfProviderError(err, `listing the ${c.provider} accounts`);
      }
      throw err;
    }
    const links = await this.o.store.links(tenantId);
    const byDigest = new Map(links.map((l) => [l.providerAccountDigest, l.bankAccountId]));
    return accounts.map((a) => ({
      ...a,
      linkedTo:
        byDigest.get(bankFeedDigest(this.o.secret, c.provider, a.providerAccountId)) ?? null,
    }));
  }

  // ── Linking ────────────────────────────────────────────────────────────────────────────────────

  /**
   * Links a feed account to a bank account the caller can see. The currency must match, and so must
   * the account's identity: when the provider names the account (an IBAN, a number, or Plaid's last
   * digits), the bank account must carry an identifier and they must agree — a feed is never written
   * into an account nobody has said is the same one.
   */
  async link(input: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly providerAccountId: string;
    /** The bank account as the system reads it — its identifier unredacted, for the comparison only. */
    readonly bankAccount: Readonly<Record<string, unknown>>;
    readonly bankAccountId: string;
    readonly createdBy: string | null;
  }): Promise<BankFeedLinkView> {
    const c = await this.connectionOrRefuse(input.tenantId, input.connectionId);
    const accounts = await this.accounts(input.tenantId, input.connectionId);
    const feed = accounts.find((a) => a.providerAccountId === input.providerAccountId);
    if (feed === undefined)
      throw new BankFeedRefusal(
        404,
        "bank_feed_account_unknown",
        "the connection does not reach an account with that id",
      );
    const currency =
      typeof input.bankAccount["currency"] === "string"
        ? input.bankAccount["currency"].toUpperCase()
        : "";
    if (currency !== feed.currency.toUpperCase()) {
      throw new BankFeedRefusal(
        422,
        "bank_feed_currency_mismatch",
        `the feed account is in ${feed.currency} and the bank account in ${currency || "no currency"}`,
      );
    }
    const known =
      typeof input.bankAccount["account_identifier"] === "string"
        ? normalIdentifier(input.bankAccount["account_identifier"])
        : "";
    const ids = feed.identifiers;
    const named =
      ids.iban !== undefined || ids.accountNumber !== undefined || ids.mask !== undefined;
    if (named) {
      if (known === "") {
        throw new BankFeedRefusal(
          422,
          "bank_feed_account_identifier_unset",
          "the provider names the account, and this bank account has no IBAN or number to compare it with; set the bank account's identifier first",
        );
      }
      const agrees =
        (ids.iban !== undefined && normalIdentifier(ids.iban) === known) ||
        (ids.accountNumber !== undefined &&
          (normalIdentifier(ids.accountNumber) === known ||
            known.endsWith(normalIdentifier(ids.accountNumber)))) ||
        (ids.iban === undefined &&
          ids.accountNumber === undefined &&
          ids.mask !== undefined &&
          known.endsWith(normalIdentifier(ids.mask)));
      if (!agrees) {
        throw new BankFeedRefusal(
          422,
          "bank_feed_account_mismatch",
          "the provider's account is not the account this bank account's identifier names",
        );
      }
    }
    let link;
    try {
      link = await this.o.store.insertLink({
        tenantId: input.tenantId,
        linkId: newBankFeedLinkId(),
        connectionId: c.connectionId,
        bankAccountId: input.bankAccountId,
        providerAccountDigest: bankFeedDigest(this.o.secret, c.provider, feed.providerAccountId),
        providerAccountSealed: sealBankFeedValue(
          this.o.secret,
          input.tenantId,
          c.connectionId,
          "provider_account",
          feed.providerAccountId,
        ),
        currency: feed.currency.toUpperCase(),
        createdBy: input.createdBy,
      });
    } catch (err) {
      if (err instanceof BankFeedLinkTaken) {
        throw err.which === "bank_account"
          ? new BankFeedRefusal(
              409,
              "bank_feed_bank_account_linked",
              "this bank account already has a feed; unlink it first",
            )
          : new BankFeedRefusal(
              409,
              "bank_feed_account_linked",
              "this feed account is already linked to another bank account",
            );
      }
      throw err;
    }
    return this.linkView(link);
  }

  async unlink(tenantId: string, linkId: string): Promise<void> {
    if (!(await this.o.store.deleteLink(tenantId, linkId))) {
      throw new BankFeedRefusal(
        404,
        "bank_feed_link_unknown",
        "no bank-feed link with that id in this workspace",
      );
    }
  }

  private linkView(l: BankFeedLink): BankFeedLinkView {
    return {
      linkId: l.linkId,
      connectionId: l.connectionId,
      bankAccountId: l.bankAccountId,
      currency: l.currency,
      status: l.status,
      stopReason: l.stopReason,
      lastSyncedAt: l.lastSyncedAt,
      lastResult: l.lastResult,
      syncing: false,
      syncIntervalMinutes: l.syncIntervalMinutes,
    };
  }

  /**
   * Sets the least time between two scheduled syncs of one link (ADR-0619), or clears it. Sync now and
   * a provider's webhook are not held to it: a person asking, or a bank saying data is ready, is the
   * reason to read now.
   */
  async setSyncInterval(
    tenantId: string,
    linkId: string,
    minutes: number | null,
  ): Promise<BankFeedLinkView> {
    if (
      minutes !== null &&
      (!Number.isInteger(minutes) ||
        minutes < BANK_FEED_SYNC_INTERVAL_MIN_MINUTES ||
        minutes > BANK_FEED_SYNC_INTERVAL_MAX_MINUTES)
    ) {
      throw new BankFeedRefusal(
        422,
        "bank_feed_source_invalid",
        `a sync interval is whole minutes from ${BANK_FEED_SYNC_INTERVAL_MIN_MINUTES.toString()} to ${BANK_FEED_SYNC_INTERVAL_MAX_MINUTES.toString()}, or null for every run`,
      );
    }
    const next = await this.o.store.setLinkSyncInterval(tenantId, linkId, minutes);
    if (next === null)
      throw new BankFeedRefusal(
        404,
        "bank_feed_link_unknown",
        "no bank-feed link with that id in this workspace",
      );
    return this.linkView(next);
  }

  /** Whether a scheduled run should leave this link alone because its own interval has not passed. */
  private deferredByInterval(l: BankFeedLink): boolean {
    if (l.syncIntervalMinutes === null || l.lastSyncedAt === null) return false;
    const due =
      Date.parse(l.lastSyncedAt) +
      (l.syncIntervalMinutes - BANK_FEED_SYNC_INTERVAL_SLACK_MINUTES) * 60_000;
    return this.now().getTime() < due;
  }

  // ── Consent ending ─────────────────────────────────────────────────────────────────────────────

  /** Stops the connection's sync and tells the admins to reconnect, once per time it ends. */
  private async endConsent(c: BankFeedConnection, err: BankFeedError): Promise<void> {
    if (c.status === "consent_ended" || c.status === "disabled") return;
    const reason = `${err.code}: ${err.message}`.slice(0, 300);
    const next = await this.o.store.updateConnection(c.tenantId, c.connectionId, {
      status: "consent_ended",
      statusReason: reason,
    });
    await this.o.store.setLinksStatus(
      c.tenantId,
      c.connectionId,
      "stopped",
      "consent ended; reconnect the bank",
    );
    this.log(`[bank-feeds] ${c.provider} connection ${c.connectionId} stopped: ${err.code}`);
    await this.notify(c, "consent_ended", next?.statusChangedAt ?? this.now().toISOString());
  }

  private async notify(
    c: BankFeedConnection,
    event: BankFeedNoticeEvent,
    discriminator: string,
  ): Promise<void> {
    if (this.o.notices === null) return;
    for (const dispatch of buildBankFeedDispatches(
      c.tenantId,
      { provider: c.provider, event, connectionId: c.connectionId, discriminator },
      this.o.adminRoles,
      this.now().toISOString(),
    )) {
      try {
        await this.o.notices.record(dispatch);
      } catch (e) {
        this.log(
          `[bank-feeds] the ${event} notice for connection ${c.connectionId} could not be recorded: ${e instanceof Error ? e.name : "error"}`,
        );
      }
    }
  }

  // ── Syncing ────────────────────────────────────────────────────────────────────────────────────

  private originOf(reason: BankFeedSyncReason): SystemWriteOrigin {
    return {
      kind: "bank_feed",
      operation: reason === "webhook" ? "webhook" : "sync_now",
      syncId: randomUUID(),
    };
  }

  /** "Sync now" for one link, as a person asked. */
  async syncNow(tenantId: string, linkId: string): Promise<BankFeedLinkView> {
    const link = await this.o.store.link(tenantId, linkId);
    if (link === null)
      throw new BankFeedRefusal(
        404,
        "bank_feed_link_unknown",
        "no bank-feed link with that id in this workspace",
      );
    const resolved = await this.o.accessFor(tenantId, this.originOf("sync_now"));
    if (resolved.kind === "unavailable")
      throw new BankFeedRefusal(503, "bank_feeds_unavailable", resolved.reason);
    const out = await this.syncLink(tenantId, linkId, resolved.access, "sync_now");
    if (out === "leased")
      throw new BankFeedRefusal(
        409,
        "bank_feed_sync_in_progress",
        "this account is already being synced",
      );
    const after = await this.o.store.link(tenantId, linkId);
    return this.linkView(after ?? link);
  }

  /** Every active link of one company: the job's run, or a webhook's. */
  async syncTenant(
    access: TenantEntityAccess,
    reason: BankFeedSyncReason,
    connectionId?: string,
  ): Promise<BankFeedSyncSummary> {
    const links = (await this.o.store.links(access.tenantId)).filter(
      (l) =>
        l.status === "active" && (connectionId === undefined || l.connectionId === connectionId),
    );
    // A revocation owed after a disconnect is retried on the scheduled run only: a webhook names one
    // connection that is live, and "Sync now" one link.
    let revocations = { retried: 0, completed: 0, givenUp: 0 };
    if (reason === "schedule" && connectionId === undefined) {
      try {
        revocations = await this.retryRevocations(access.tenantId);
      } catch (err) {
        this.log(
          `[bank-feeds] retrying revocations for a company failed: ${err instanceof Error ? err.name : "error"}`,
        );
      }
    }
    const sum = {
      revocationsRetried: revocations.retried,
      revocationsCompleted: revocations.completed,
      revocationsGivenUp: revocations.givenUp,
      links: links.length,
      deferredLinks: 0,
      imported: 0,
      alreadyImported: 0,
      refusedLines: 0,
      failedLinks: 0,
      stoppedLinks: 0,
      skippedLinks: 0,
    };
    for (const l of links) {
      if (reason === "schedule" && this.deferredByInterval(l)) {
        sum.deferredLinks += 1;
        continue;
      }
      const out = await this.syncLink(access.tenantId, l.linkId, access, reason);
      if (out === "leased") {
        sum.skippedLinks += 1;
        continue;
      }
      sum.imported += Number(out["imported"] ?? 0);
      sum.alreadyImported += Number(out["alreadyImported"] ?? 0);
      sum.refusedLines += Array.isArray(out["refused"]) ? (out["refused"] as unknown[]).length : 0;
      if (out["outcome"] === "failed") sum.failedLinks += 1;
      if (out["outcome"] === "consent_ended") sum.stoppedLinks += 1;
    }
    return sum;
  }

  /** A webhook's sync for one company's connection, built with the webhook's own origin. */
  async syncConnectionForWebhook(
    tenantId: string,
    connectionId: string,
  ): Promise<BankFeedSyncSummary | null> {
    const resolved = await this.o.accessFor(tenantId, this.originOf("webhook"));
    if (resolved.kind === "unavailable") {
      this.log(
        `[bank-feeds] a webhook for connection ${connectionId} could not sync: ${resolved.reason}`,
      );
      return null;
    }
    return this.syncTenant(resolved.access, "webhook", connectionId);
  }

  /**
   * One account's sync. Takes the link's lease (so two runs never write one account at once), reads
   * page after page from the provider, writes each page's lines and balances, and keeps the cursor
   * only once a page is written — so a run that stops part-way re-reads that page next time, and the
   * unique `external_id` makes the re-read write nothing twice.
   */
  async syncLink(
    tenantId: string,
    linkId: string,
    access: TenantEntityAccess,
    reason: BankFeedSyncReason,
  ): Promise<Readonly<Record<string, unknown>> | "leased"> {
    const link = await this.o.store.claimLink(tenantId, linkId, BANK_FEED_LEASE_MS);
    if (link === null) return "leased";
    const result: Record<string, unknown> = {
      at: this.now().toISOString(),
      reason,
      outcome: "synced",
      imported: 0,
      alreadyImported: 0,
      refused: [] as unknown[],
      balancesRecorded: 0,
      filesImported: 0,
      filesRefused: [] as unknown[],
      removedReported: [] as string[],
      modifiedReported: [] as string[],
    };
    let state = link.syncState;
    let synced = false;
    let stop: { status: "stopped"; stopReason: string } | null = null;
    try {
      const stored = await this.o.store.connection(tenantId, link.connectionId);
      if (stored === null || stored.status !== "active") {
        result["outcome"] = "skipped";
        result["detail"] =
          stored === null ? "the connection is gone" : `the connection is ${stored.status}`;
        return result;
      }
      const c = await this.confirmStoredExpiry(stored, result);
      const provider = this.provider(c.provider);
      const providerAccountId = openBankFeedValue(
        this.o.secret,
        tenantId,
        c.connectionId,
        "provider_account",
        link.providerAccountSealed,
      );
      if (typeof providerAccountId !== "string") {
        throw new BankFeedError(
          "rejected",
          "bank_feed_link_unreadable",
          "the link's stored account does not open under this deployment's BANK_FEED_SECRET",
        );
      }
      const bankAccount = await access.read("BankAccount", link.bankAccountId);
      if (bankAccount === null) {
        stop = { status: "stopped", stopReason: "the bank account no longer exists" };
        result["outcome"] = "failed";
        result["error"] = {
          code: "bank_account_unknown",
          message: "the linked bank account no longer exists",
        };
        return result;
      }
      const identifier =
        typeof bankAccount["account_identifier"] === "string"
          ? bankAccount["account_identifier"]
          : null;
      const holder = this.holder(c, this.activeCredentials(c));
      await access.assertWritable();
      for (let page = 0; page < BANK_FEED_PAGES_PER_RUN; page += 1) {
        const p: BankFeedSyncPage = await provider.sync(
          holder,
          {
            connectionId: c.connectionId,
            providerAccountId,
            currency: link.currency,
            bankAccountIdentifier: identifier,
          },
          state,
          this.now(),
        );
        if (p.balanceProblem !== undefined) result["balanceSkipped"] = p.balanceProblem;
        const written = await this.writePage(access, link, p, result);
        if (!written) break; // refused for a reason every line shares: keep the cursor where it was
        if (p.state !== null) state = p.state;
        synced = true;
        if (p.consentState !== undefined) {
          // The provider read its consent resource: both instants are what it states, nulls included.
          if (
            c.consentStatedAt === null ||
            !sameInstant(p.consentState.expiresAt, c.consentExpiresAt) ||
            !sameInstant(p.consentState.reconfirmBy, c.consentReconfirmBy)
          ) {
            await this.o.store.updateConnection(tenantId, c.connectionId, {
              consentExpiresAt: p.consentState.expiresAt,
              consentReconfirmBy: p.consentState.reconfirmBy,
              consentStated: true,
            });
          }
        } else if (
          p.consentExpiresAt !== undefined &&
          p.consentExpiresAt !== null &&
          p.consentExpiresAt !== c.consentExpiresAt
        ) {
          await this.o.store.updateConnection(tenantId, c.connectionId, {
            consentExpiresAt: p.consentExpiresAt,
          });
        }
        for (const f of p.files ?? []) {
          if (f.outcome === "refused") {
            const refused = result["filesRefused"] as unknown[];
            if (refused.length < BANK_FEED_RESULT_LIST_LIMIT)
              refused.push({ name: f.name, detail: f.detail });
            await this.notify(
              c,
              "file_refused",
              createHash("sha256")
                .update(`${f.name}\u0000${f.size.toString()}\u0000${f.mtime.toString()}`)
                .digest("hex")
                .slice(0, 16),
            );
          } else {
            result["filesImported"] = Number(result["filesImported"]) + 1;
          }
        }
        if (p.afterWrite !== undefined) {
          try {
            await p.afterWrite();
          } catch (e) {
            result["afterWriteFailed"] = e instanceof Error ? e.message.slice(0, 200) : "error";
          }
        }
        if (!p.more) break;
        await this.o.store.renewLink(tenantId, linkId, BANK_FEED_LEASE_MS);
      }
      if (Number(result["imported"]) === 0 && (result["refused"] as unknown[]).length === 0)
        result["outcome"] = "no_change";
      return result;
    } catch (err) {
      if (err instanceof BankFeedError) {
        result["error"] = { code: err.code, message: err.message.slice(0, 300) };
        if (err.kind === "consent_ended") {
          result["outcome"] = "consent_ended";
          const c = await this.o.store.connection(tenantId, link.connectionId);
          if (c !== null) await this.endConsent(c, err);
          stop = { status: "stopped", stopReason: "consent ended; reconnect the bank" };
        } else {
          result["outcome"] = "failed";
        }
        return result;
      }
      if (err instanceof BankFeedRefusal) {
        result["outcome"] = "failed";
        result["error"] = { code: err.code, message: err.detail };
        return result;
      }
      // A tenant that may not be written, or an unexpected fault: recorded on the link, then rethrown
      // so the job's run says so too.
      result["outcome"] = "failed";
      result["error"] = {
        code: err instanceof Error ? err.name : "error",
        message: err instanceof Error ? err.message.slice(0, 300) : "error",
      };
      throw err;
    } finally {
      await this.o.store.releaseLink(tenantId, linkId, {
        syncState: state,
        lastResult: result,
        synced,
        ...(stop !== null ? { status: stop.status, stopReason: stop.stopReason } : {}),
      });
    }
  }

  /**
   * A stored consent expiry that has passed, confirmed with the provider before the feed stops
   * (ADR-0641). A Yapily connection stored before ADR-0631 holds whichever of `expiresAt` and
   * `reconfirmBy` came first in `consent_expires_at`, so a passed reconfirmation date read as an ended
   * consent and stopped a feed the bank still served. Where the provider documents a consent resource,
   * it is read: a later expiry it states (or none) is stored with its reconfirmation date and the sync
   * goes on; an expiry it confirms as passed, or a consent it reports ended, stops the feed as before.
   * A provider with no consent resource is not asked, and its stored expiry is the answer. A read that
   * fails for any other reason fails this sync without ending the consent — a stored date the provider
   * could not be asked about is not evidence enough to stop a feed for good.
   */
  private async confirmStoredExpiry(
    c: BankFeedConnection,
    result: Record<string, unknown>,
  ): Promise<BankFeedConnection> {
    const at = this.now().getTime();
    if (c.consentExpiresAt === null || Date.parse(c.consentExpiresAt) > at) return c;
    const expired = new BankFeedError(
      "consent_ended",
      "consent_expired",
      `the bank consent expired at ${c.consentExpiresAt}`,
    );
    const provider = this.provider(c.provider);
    if (provider.readConsentState === undefined) throw expired;
    const stated = await provider.readConsentState(this.holder(c, this.activeCredentials(c)), {
      connectionId: c.connectionId,
    });
    if (stated === null) throw expired;
    if (stated.expiresAt !== null && Date.parse(stated.expiresAt) <= at) throw expired;
    const next = await this.o.store.updateConnection(c.tenantId, c.connectionId, {
      consentExpiresAt: stated.expiresAt,
      consentReconfirmBy: stated.reconfirmBy,
      consentStated: true,
    });
    result["consentRestated"] = {
      storedExpiry: c.consentExpiresAt,
      expiresAt: stated.expiresAt,
      reconfirmBy: stated.reconfirmBy,
    };
    this.log(
      `[bank-feeds] ${c.provider} connection ${c.connectionId}: the stored consent expiry had passed and the provider states the consent live; both dates restated`,
    );
    return (
      next ?? {
        ...c,
        consentExpiresAt: stated.expiresAt,
        consentReconfirmBy: stated.reconfirmBy,
        consentStatedAt: this.now().toISOString(),
      }
    );
  }

  /**
   * Writes one page: its lines, then its balances. Answers false when a refusal every line shares
   * (a missing grant, a tenant that may not be written, an audit row that cannot be made) stopped it,
   * so the caller keeps the cursor and the next run reads the page again.
   */
  private async writePage(
    access: TenantEntityAccess,
    link: BankFeedLink,
    page: BankFeedSyncPage,
    result: Record<string, unknown>,
  ): Promise<boolean> {
    const refused = result["refused"] as { externalId: string; error: string }[];
    for (const id of page.removedExternalIds ?? []) {
      const list = result["removedReported"] as string[];
      if (list.length < BANK_FEED_RESULT_LIST_LIMIT) list.push(id);
    }
    for (const id of page.modifiedExternalIds ?? []) {
      const list = result["modifiedReported"] as string[];
      if (list.length < BANK_FEED_RESULT_LIST_LIMIT) list.push(id);
    }
    if (page.transactions.length > 0) {
      const dates = page.transactions.map((t) => t.bookingDate).sort();
      const existing = await access.readAll(
        "BankStatementLine",
        {
          filters: [
            { field: "bank_account_id", value: link.bankAccountId },
            { field: "booking_date", op: "gte", value: dates[0] ?? "" },
            { field: "booking_date", op: "lte", value: dates[dates.length - 1] ?? "" },
          ],
        },
        {
          ceiling: BANK_FEED_HELD_READ_CEILING,
          computing: "the account's lines over the feed's dates",
        },
      );
      const held = new Set(
        existing.map((e) => e["external_id"]).filter((x): x is string => typeof x === "string"),
      );
      for (const t of page.transactions) {
        if (held.has(t.externalId)) {
          result["alreadyImported"] = Number(result["alreadyImported"]) + 1;
          continue;
        }
        const out = await access.create("BankStatementLine", {
          bank_account_id: link.bankAccountId,
          external_id: t.externalId,
          booking_date: t.bookingDate,
          ...(t.valueDate !== null ? { value_date: t.valueDate } : {}),
          amount: t.amount,
          currency: link.currency,
          ...(t.description !== null ? { description: t.description } : {}),
          ...(t.counterparty !== null ? { counterparty: t.counterparty } : {}),
          ...(t.reference !== null ? { reference: t.reference } : {}),
        });
        if (out.kind === "written") {
          result["imported"] = Number(result["imported"]) + 1;
          held.add(t.externalId);
        } else if (out.error === "unique_violation") {
          result["alreadyImported"] = Number(result["alreadyImported"]) + 1;
        } else {
          if (refused.length < BANK_FEED_RESULT_LIST_LIMIT)
            refused.push({ externalId: t.externalId, error: out.error });
          if (out.status === 403 || out.status >= 500) return false;
        }
      }
    }
    if (page.balances.length > 0) {
      const existing = await access.readAll(
        "BankStatementBalance",
        { filters: [{ field: "bank_account_id", value: link.bankAccountId }] },
        { ceiling: BANK_FEED_HELD_READ_CEILING, computing: "the account's recorded statements" },
      );
      const held = new Map<string, Readonly<Record<string, unknown>>>();
      for (const e of existing) {
        const ref = e["statement_reference"];
        if (typeof ref === "string") held.set(ref, e);
      }
      for (const b of latestBalanceReadings(page.balances)) {
        const stored = held.get(b.statementReference);
        if (stored !== undefined) {
          // A closing balance is what a statement stated and stays as first written. An interim
          // reading of the same day keeps the latest figure a sync read (ADR-0631): the day's row is
          // refreshed when the bank now states a different balance, and left alone when it does not.
          if (
            b.balanceType !== undefined &&
            b.balanceType !== "closing_booked" &&
            stored["balance_type"] === b.balanceType &&
            typeof stored["id"] === "string" &&
            !sameDecimal(stored["closing_balance"], b.closingBalance)
          ) {
            const out = await access.update("BankStatementBalance", stored["id"], {
              closing_balance: b.closingBalance,
            });
            if (out.kind === "written") {
              result["balancesRefreshed"] = Number(result["balancesRefreshed"] ?? 0) + 1;
            } else {
              result["balanceRefused"] = out.error;
            }
          }
          continue;
        }
        const out = await access.create("BankStatementBalance", {
          bank_account_id: link.bankAccountId,
          statement_reference: b.statementReference,
          file_format: b.fileFormat ?? "open_banking",
          // Only a closing balance is named: an older manifest without the field still takes one,
          // and an interim balance it could not tell apart is not written (ADR-0619).
          ...(b.balanceType !== undefined && b.balanceType !== "closing_booked"
            ? { balance_type: b.balanceType }
            : {}),
          ...(b.openingDate !== undefined && b.openingDate !== null
            ? { opening_date: b.openingDate }
            : {}),
          ...(b.openingBalance !== undefined && b.openingBalance !== null
            ? { opening_balance: b.openingBalance }
            : {}),
          closing_date: b.closingDate,
          closing_balance: b.closingBalance,
          currency: link.currency,
          ...(b.addsUp !== undefined && b.addsUp !== null ? { lines_add_up: b.addsUp } : {}),
        });
        if (out.kind === "written") {
          result["balancesRecorded"] = Number(result["balancesRecorded"]) + 1;
          // The written row's id is kept, so a later reading of the same reference in this sync
          // refreshes it rather than being skipped as one it could not address (ADR-0641).
          const writtenId = out.record?.["id"];
          held.set(b.statementReference, {
            ...(typeof writtenId === "string" ? { id: writtenId } : {}),
            ...(b.balanceType !== undefined ? { balance_type: b.balanceType } : {}),
            closing_balance: b.closingBalance,
          });
        } else if (out.error !== "unique_violation" && out.error !== "operation_not_served") {
          result["balanceRefused"] = out.error;
        }
      }
    }
    return true;
  }

  // ── Webhooks ───────────────────────────────────────────────────────────────────────────────────

  /**
   * A provider said something changed for the connection whose handle digests to `digest`: complete a
   * consent still pending (Lean tells its webhook before the browser comes back), stop a consent the
   * provider says ended, and otherwise sync. The answer to the provider never waits on the sync.
   */
  async onProviderEvent(
    tenantId: string,
    provider: BankFeedProviderName,
    handle: string,
    event: "changed" | "consent_ended",
    detail: string,
  ): Promise<"unknown" | "accepted"> {
    const c = await this.o.store.connectionByDigest(
      tenantId,
      provider,
      bankFeedDigest(this.o.secret, provider, handle),
    );
    if (c === null) return "unknown";
    if (event === "consent_ended") {
      await this.endConsent(
        c,
        new BankFeedError("consent_ended", detail, `the provider reported ${detail}`),
      );
      return "accepted";
    }
    let current = c;
    if (c.status === "pending" && provider === "lean") {
      try {
        current = await this.completeConnection(c, {}, {});
      } catch (err) {
        this.log(
          `[bank-feeds] a lean webhook could not complete connection ${c.connectionId}: ${err instanceof Error ? err.name : "error"}`,
        );
        return "accepted";
      }
    }
    if (current.status === "active")
      await this.syncConnectionForWebhook(tenantId, current.connectionId);
    return "accepted";
  }
}
