import { createHmac, timingSafeEqual } from "node:crypto";

import { openTenantToken, rec, str, type BankFeedProviderName } from "./bank-feed-model.js";
import type { BankFeedService } from "./bank-feed-service.js";
import { tenantTokenOfTinkExternalUserId, verifyTinkSignature } from "./bank-feed-tink.js";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";

/**
 * The bank-feed webhook receiver (ADR-0616), in front of the gateway like the bounce webhook: a
 * provider sends no credential the gateway knows, so the request is authenticated here by the
 * provider's own signature, and refused before anything is read from it when that does not verify.
 *
 * - Lean signs the raw body with HMAC-SHA512 under the app's webhook secret, in `lean-signature:
 *   sha512=<hex>`. The company is found from the event's customer, whose `app_user_id` is the
 *   company's id sealed by this deployment when the customer was created — so no lookup crosses
 *   companies, and a forged customer id names nobody.
 * - Plaid sends a `Plaid-Verification` JWT (ES256) whose key is fetched from Plaid by its `kid`, and
 *   whose claims commit to the body's SHA-256 and an issue time no more than five minutes old. Each
 *   item's webhook URL carries the company's sealed token in its path.
 *
 * - Tink signs `t.body` with HMAC-SHA256 under the webhook secret, in `X-Tink-Signature: t=…,v1=…`,
 *   and the timestamp must be within five minutes. The company is the Tink user's
 *   `external_user_id`, which is its sealed token.
 *
 * TrueLayer's Data API v1, Yapily and an SFTP drop send no verifiable webhook, so they have none
 * here; they are synced on the schedule and by "Sync now".
 *
 * A verified event is answered 200 at once and acted on after: the provider's delivery window is
 * seconds, and a sync can take longer than that.
 */

export const BANK_FEED_WEBHOOK_PREFIX = "/v1/webhooks/bank-feeds/";
export const BANK_FEED_WEBHOOK_MAX_BYTES = 256 * 1024;

export interface LeanWebhookConfig {
  readonly webhookSecret: string;
  /** The `app_user_id` Lean holds for a customer, which is the company's sealed token. */
  readonly appUserIdOf: (customerId: string) => Promise<string | null>;
}

/** A verified Plaid event, or why it was refused. */
export type PlaidWebhookVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface PlaidWebhookConfig {
  readonly verify: (
    verificationJwt: string | null,
    body: Uint8Array,
  ) => Promise<PlaidWebhookVerdict>;
}

export interface TinkWebhookConfig {
  readonly webhookSecret: string;
}

export interface BankFeedWebhookContext {
  readonly service: Pick<BankFeedService, "onProviderEvent">;
  readonly secret: Uint8Array;
  readonly lean?: LeanWebhookConfig;
  readonly plaid?: PlaidWebhookConfig;
  readonly tink?: TinkWebhookConfig;
  readonly now?: () => Date;
  readonly onError?: (err: unknown) => void;
  /** Runs work after the answer; a test awaits it. */
  readonly defer?: (work: () => Promise<void>) => void;
}

function respond(status: number, body: unknown): RawHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function header(raw: RawHttpRequest, name: string): string | null {
  const v = raw.headers[name];
  return typeof v === "string" ? v : Array.isArray(v) ? (v[0] ?? null) : null;
}

/** Lean's signature over the raw body, compared in constant time. */
export function verifyLeanSignature(
  body: Uint8Array,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (signatureHeader === null) return false;
  const m = /^sha512=([0-9a-f]{128})$/i.exec(signatureHeader.trim());
  if (m === null) return false;
  const expected = createHmac("sha512", secret).update(body).digest();
  const given = Buffer.from((m[1] as string).toLowerCase(), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The provider (and, for Plaid, the company token) a webhook URL names, or null when it is not one of these. */
export function bankFeedWebhookTarget(
  url: string,
): { readonly provider: BankFeedProviderName; readonly token: string | null } | null {
  let path: string;
  try {
    path = new URL(url, "http://localhost").pathname;
  } catch {
    return null;
  }
  if (!path.startsWith(BANK_FEED_WEBHOOK_PREFIX)) return null;
  const rest = path.slice(BANK_FEED_WEBHOOK_PREFIX.length).split("/");
  if (rest[0] === "lean" && rest.length === 1) return { provider: "lean", token: null };
  if (rest[0] === "tink" && rest.length === 1) return { provider: "tink", token: null };
  if (rest[0] === "plaid" && rest.length === 2 && /^[A-Za-z0-9_-]{20,200}$/.test(rest[1] ?? ""))
    return { provider: "plaid", token: rest[1] ?? null };
  return null;
}

/** Plaid's webhook codes that mean the item's consent ended and a person must reconnect it. */
const PLAID_CONSENT_ENDED = new Set([
  "ITEM_LOGIN_REQUIRED",
  "PENDING_EXPIRATION",
  "PENDING_DISCONNECT",
  "USER_PERMISSION_REVOKED",
  "USER_ACCOUNT_REVOKED",
]);
/** Tink credentials states a refresh can finish in that need a person to reconnect. */
const TINK_CONSENT_ENDED = new Set([
  "AUTHENTICATION_ERROR",
  "SESSION_EXPIRED",
  "DELETED",
  "PERMANENT_ERROR",
  "DISABLED",
]);

export function buildBankFeedWebhookInterceptor(
  ctx: BankFeedWebhookContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  const defer =
    ctx.defer ??
    ((work: () => Promise<void>): void => {
      void work().catch((err: unknown) => ctx.onError?.(err));
    });
  return async (raw, body) => {
    const target = bankFeedWebhookTarget(raw.url);
    if (target === null) {
      if (raw.url.startsWith(BANK_FEED_WEBHOOK_PREFIX))
        return respond(404, { error: "not_found", detail: "no bank-feed webhook at this path" });
      return null;
    }
    if (raw.method.toUpperCase() !== "POST")
      return respond(405, { error: "method_not_allowed", detail: "a webhook is sent with POST" });
    const bytes = body ?? new Uint8Array();
    if (bytes.length > BANK_FEED_WEBHOOK_MAX_BYTES)
      return respond(413, {
        error: "request_body_too_large",
        detail: "the webhook body is too large",
      });

    if (target.provider === "lean") {
      const lean = ctx.lean;
      if (lean === undefined)
        return respond(404, {
          error: "not_found",
          detail: "this deployment has no Lean bank feed configured",
        });
      if (!verifyLeanSignature(bytes, header(raw, "lean-signature"), lean.webhookSecret)) {
        return respond(401, {
          error: "signature_invalid",
          detail: "the lean-signature header does not verify",
        });
      }
      let event: Readonly<Record<string, unknown>>;
      try {
        event = rec(JSON.parse(new TextDecoder().decode(bytes)));
      } catch {
        return respond(400, { error: "invalid_request", detail: "the body is not JSON" });
      }
      const payload = rec(event["payload"]);
      const customerId = str(payload["customer_id"]);
      const type = str(event["type"]) ?? "";
      if (customerId !== null && /^[A-Za-z0-9-]{1,100}$/.test(customerId)) {
        defer(async () => {
          const token = await lean.appUserIdOf(customerId);
          const tenantId = token === null ? null : openTenantToken(ctx.secret, token);
          if (tenantId === null) return;
          const revoked =
            type === "entity.updated" &&
            /REVOKED|EXPIRED/i.test(JSON.stringify(payload["consents"] ?? payload["status"] ?? ""));
          await ctx.service.onProviderEvent(
            tenantId,
            "lean",
            customerId,
            revoked ? "consent_ended" : "changed",
            revoked ? "lean_consent_revoked" : type,
          );
        });
      }
      return respond(200, { received: true });
    }

    if (target.provider === "tink") {
      const tink = ctx.tink;
      if (tink === undefined)
        return respond(404, {
          error: "not_found",
          detail: "this deployment has no Tink bank feed configured",
        });
      const nowS = Math.floor((ctx.now ?? (() => new Date()))().getTime() / 1000);
      if (!verifyTinkSignature(bytes, header(raw, "x-tink-signature"), tink.webhookSecret, nowS)) {
        return respond(401, {
          error: "signature_invalid",
          detail: "the X-Tink-Signature header does not verify",
        });
      }
      let event: Readonly<Record<string, unknown>>;
      try {
        event = rec(JSON.parse(new TextDecoder().decode(bytes)));
      } catch {
        return respond(400, { error: "invalid_request", detail: "the body is not JSON" });
      }
      const context = rec(event["context"]);
      const userId = str(context["userId"]);
      const external = str(context["externalUserId"]);
      const token = external === null ? null : tenantTokenOfTinkExternalUserId(external);
      const tenantId = token === null ? null : openTenantToken(ctx.secret, token);
      const status =
        str(rec(event["content"])["credentialsStatus"]) ??
        str(rec(event["content"])["status"]) ??
        "";
      if (tenantId !== null && userId !== null && /^[A-Za-z0-9_-]{1,100}$/.test(userId)) {
        const ended = TINK_CONSENT_ENDED.has(status);
        defer(async () => {
          await ctx.service.onProviderEvent(
            tenantId,
            "tink",
            userId,
            ended ? "consent_ended" : "changed",
            ended ? `tink_${status.toLowerCase()}` : (str(event["event"]) ?? "event"),
          );
        });
      }
      return respond(200, { received: true });
    }

    // Plaid.
    const plaid = ctx.plaid;
    if (plaid === undefined)
      return respond(404, {
        error: "not_found",
        detail: "this deployment has no Plaid bank feed configured",
      });
    const verdict = await plaid.verify(header(raw, "plaid-verification"), bytes);
    if (!verdict.ok)
      return respond(401, {
        error: "signature_invalid",
        detail: `the Plaid-Verification token does not verify (${verdict.reason})`,
      });
    const tenantId = target.token === null ? null : openTenantToken(ctx.secret, target.token);
    // A verified Plaid event for a token this deployment cannot open is acknowledged and dropped: Plaid
    // retries anything else, and there is no company to act for.
    if (tenantId === null) return respond(200, { received: true });
    let event: Readonly<Record<string, unknown>>;
    try {
      event = rec(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
      return respond(400, { error: "invalid_request", detail: "the body is not JSON" });
    }
    const itemId = str(event["item_id"]);
    const code = str(event["webhook_code"]) ?? "";
    const errorCode = str(rec(event["error"])["error_code"]);
    if (itemId !== null && /^[A-Za-z0-9_-]{1,200}$/.test(itemId)) {
      const ended =
        PLAID_CONSENT_ENDED.has(code) || (code === "ERROR" && errorCode === "ITEM_LOGIN_REQUIRED");
      defer(async () => {
        await ctx.service.onProviderEvent(
          tenantId,
          "plaid",
          itemId,
          ended ? "consent_ended" : "changed",
          ended ? `plaid_${code.toLowerCase()}` : code,
        );
      });
    }
    return respond(200, { received: true });
  };
}
