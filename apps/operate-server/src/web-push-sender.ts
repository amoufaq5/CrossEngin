import type { NotificationChannel, ProviderKind } from "@crossengin/notifications";
import {
  checkPushEndpoint,
  type WebPushSendOutcome,
  type WebPushSubscriptionTarget,
  type WebPushUrgency,
} from "@crossengin/notification-providers";

import {
  CHANNEL_MISMATCH_ERROR_CODE,
  truncateErrorMessage,
  type ChannelSender,
  type SendRequest,
  type SendResult,
} from "./delivery-senders.js";
import { noticeLanguageOf } from "./builtin-notice-content.js";
import type { PushSubscriptionRecord, PushSubscriptionSource } from "./push-subscription-store.js";
import {
  webPushPayload,
  webPushPayloadViolations,
  type WebPushPayload,
} from "./web-push-notice.js";

/*
 * The `push_mobile` channel over Web Push (ADR-0579): one notice to every browser a person turned
 * notifications on in.
 *
 * The drain hands a push dispatch to one *recipient*, addressed by their user id, because a person
 * has as many push subscriptions as browsers and the ledger records one attempt per person
 * (`addressFor` answers the user id only when the person has at least one subscription, so an attempt
 * reaching this sender has somewhere to go). This sender fans out to each of them:
 *
 * - **Delivered if any device took it.** A retry would send the notice again to the devices that
 *   already have it, so one delivery settles the attempt even when another device's push service was
 *   briefly down — that device simply misses one generic "you have a new notification" line, and the
 *   inbox holds the notice either way.
 * - **A subscription the push service calls gone (404, 410) is deleted**, there and then: the browser
 *   unsubscribed, was reset or the user revoked permission, and it will never take another message.
 * - **Nothing delivered and something retryable** (429, a 5xx, the network) → `failed`, which the
 *   drain retries on its ladder.
 * - **Nothing delivered and nothing retryable** → `dropped`, with the reason, never `bounced_hard`:
 *   a hard bounce is a statement about an *address*, and this address is a person, so no suppression
 *   is ever inferred from a browser going away.
 *
 * The payload is `webPushPayload(locale, path)` and nothing else — the fixed notice in a language and
 * a console path — so no subject or body any template rendered reaches a lock screen through here,
 * and `webPushPayloadViolations` is checked before anything is encrypted.
 */

/** The send half of `WebPushClient`, so the sender is tested without the network. */
export interface WebPushTransport {
  send(
    target: WebPushSubscriptionTarget,
    plaintext: Uint8Array,
    opts: { readonly ttlSeconds?: number; readonly urgency?: WebPushUrgency },
  ): Promise<WebPushSendOutcome>;
}

export const WEB_PUSH_PROVIDER: ProviderKind = "web_push";

export const WEB_PUSH_ERROR_CODES = {
  recipientNotAPerson: "push_recipient_not_a_person",
  noSubscription: "push_no_subscription",
  allGone: "push_subscriptions_gone",
  payloadRefused: "push_payload_refused",
  endpointRefused: "push_endpoint_refused",
} as const;

export interface WebPushSenderOptions {
  readonly transport: WebPushTransport;
  readonly subscriptions: PushSubscriptionSource;
  /** Development only: a loopback stand-in may play a push service. */
  readonly allowLoopbackEndpoints: boolean;
  /** A removal that throws is reported here; the send's result is unaffected. */
  readonly onRemoveFailed?: (err: unknown) => void;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The open path and urgency a push dispatch's rendered content carries, when it carries them. */
function pushHints(request: SendRequest): {
  readonly path: string | null;
  readonly urgency: WebPushUrgency;
} {
  const push = request.content?.push;
  return { path: push?.openPath ?? null, urgency: push?.urgency ?? "normal" };
}

export interface WebPushFanOut {
  readonly delivered: number;
  readonly gone: number;
  readonly retryable: number;
  readonly rejected: number;
  readonly firstMessageId: string | null;
  readonly lastFailure: {
    readonly code: string;
    readonly message: string;
    readonly status: number | null;
  } | null;
}

/**
 * Sends one payload to each of a person's subscriptions, deleting the ones the push service calls
 * gone. Exported for the test route, which sends the same fixed notice outside the ledger.
 */
export async function fanOutWebPush(
  opts: WebPushSenderOptions,
  tenantId: string,
  subscriptions: readonly PushSubscriptionRecord[],
  payload: WebPushPayload,
  urgency: WebPushUrgency,
): Promise<WebPushFanOut> {
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  // In parallel: a person has at most `MAX_PUSH_SUBSCRIPTIONS_PER_PERSON` browsers, and one slow push
  // service (each send is bounded at 10 s) must not hold the drain for the sum of them. Each browser
  // gets its own encryption — its own salt and ephemeral key — inside the client.
  const outcomes = await Promise.all(
    subscriptions.map(
      async (
        sub,
      ): Promise<{
        readonly sub: PushSubscriptionRecord;
        readonly outcome: WebPushSendOutcome | null;
        readonly refusedBecause: string | null;
      }> => {
        // Checked again at send time, so a row stored under a looser rule never reaches the network.
        const endpoint = checkPushEndpoint(sub.endpoint, {
          allowLoopback: opts.allowLoopbackEndpoints,
        });
        if (!endpoint.ok) return { sub, outcome: null, refusedBecause: endpoint.reason };
        const outcome = await opts.transport.send(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.authSecret },
          plaintext,
          { urgency },
        );
        return { sub, outcome, refusedBecause: null };
      },
    ),
  );
  let delivered = 0;
  let gone = 0;
  let retryable = 0;
  let rejected = 0;
  let firstMessageId: string | null = null;
  let lastFailure: WebPushFanOut["lastFailure"] = null;
  for (const { sub, outcome, refusedBecause } of outcomes) {
    if (outcome === null) {
      rejected += 1;
      lastFailure = {
        code: WEB_PUSH_ERROR_CODES.endpointRefused,
        message: refusedBecause ?? "",
        status: null,
      };
      continue;
    }
    switch (outcome.kind) {
      case "delivered":
        delivered += 1;
        firstMessageId ??= outcome.messageId;
        break;
      case "gone":
        gone += 1;
        await opts.subscriptions
          .removeGone(tenantId, sub.id, sub.endpoint)
          .catch((err: unknown) => {
            opts.onRemoveFailed?.(err);
            return false;
          });
        break;
      case "retryable":
        retryable += 1;
        lastFailure = { code: outcome.code, message: outcome.message, status: outcome.status };
        break;
      case "rejected":
        rejected += 1;
        lastFailure = { code: outcome.code, message: outcome.message, status: outcome.status };
        break;
    }
  }
  return { delivered, gone, retryable, rejected, firstMessageId, lastFailure };
}

function result(
  outcome: SendResult["outcome"],
  fields: Partial<Omit<SendResult, "outcome" | "provider">> = {},
): SendResult {
  return {
    outcome,
    provider: WEB_PUSH_PROVIDER,
    providerMessageId: fields.providerMessageId ?? null,
    httpStatus: fields.httpStatus ?? null,
    bytesSent: fields.bytesSent ?? null,
    errorCode: fields.errorCode ?? null,
    errorMessage:
      fields.errorMessage !== undefined && fields.errorMessage !== null
        ? truncateErrorMessage(fields.errorMessage)
        : null,
  };
}

export class WebPushChannelSender implements ChannelSender {
  readonly channel: NotificationChannel = "push_mobile";
  readonly provider: ProviderKind = WEB_PUSH_PROVIDER;

  constructor(private readonly opts: WebPushSenderOptions) {}

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "push_mobile") {
      return result("failed", {
        errorCode: CHANNEL_MISMATCH_ERROR_CODE,
        errorMessage: `web push sender cannot send channel ${request.channel}`,
      });
    }
    if (!UUID_RE.test(request.recipientAddress)) {
      return result("dropped", {
        errorCode: WEB_PUSH_ERROR_CODES.recipientNotAPerson,
        errorMessage: "a push recipient is addressed by a person's user id",
      });
    }
    const hints = pushHints(request);
    const payload = webPushPayload(noticeLanguageOf(request.locale) ?? "en", hints.path);
    const violations = webPushPayloadViolations(payload);
    if (violations.length > 0) {
      return result("dropped", {
        errorCode: WEB_PUSH_ERROR_CODES.payloadRefused,
        errorMessage: `the push payload departs from the fixed notice: ${violations.join(", ")}`,
      });
    }
    // A read that throws propagates: the drain turns a thrown sender into a retryable failure, which
    // is right for a database that was briefly unreachable.
    const subscriptions = await this.opts.subscriptions.listFor(
      request.tenantId,
      request.recipientAddress,
    );
    if (subscriptions.length === 0) {
      return result("dropped", {
        errorCode: WEB_PUSH_ERROR_CODES.noSubscription,
        errorMessage: "the person has no browser subscribed to notifications any more",
      });
    }
    const fan = await fanOutWebPush(
      this.opts,
      request.tenantId,
      subscriptions,
      payload,
      hints.urgency,
    );
    if (fan.delivered > 0) {
      return result("delivered", { providerMessageId: fan.firstMessageId });
    }
    if (fan.retryable > 0) {
      return result(fan.lastFailure?.code === "web_push_rate_limited" ? "rate_limited" : "failed", {
        errorCode: fan.lastFailure?.code ?? null,
        errorMessage: fan.lastFailure?.message ?? null,
        httpStatus: fan.lastFailure?.status ?? null,
      });
    }
    if (fan.rejected === 0) {
      return result("dropped", {
        errorCode: WEB_PUSH_ERROR_CODES.allGone,
        errorMessage: `every subscribed browser (${fan.gone.toString()}) had unsubscribed; their subscriptions were removed`,
      });
    }
    return result("dropped", {
      errorCode: fan.lastFailure?.code ?? null,
      errorMessage: fan.lastFailure?.message ?? null,
      httpStatus: fan.lastFailure?.status ?? null,
    });
  }
}
