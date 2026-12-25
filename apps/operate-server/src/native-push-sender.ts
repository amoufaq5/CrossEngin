import {
  RETRYABLE_DELIVERY_OUTCOMES,
  type NotificationChannel,
  type ProviderKind,
} from "@crossengin/notifications";
import type { NativePushProvider } from "@crossengin/notification-providers";

import {
  CHANNEL_MISMATCH_ERROR_CODE,
  truncateErrorMessage,
  type ChannelSender,
  type SendRequest,
  type SendResult,
} from "./delivery-senders.js";
import type { DeviceTokenRecord, DeviceTokenSource } from "./device-token-store.js";

/*
 * The `push_mobile` channel over a native push service — APNs, Expo or FCM — reaching every phone app
 * a person signed in to (ADR-0624).
 *
 * The provider clients in `@crossengin/notification-providers` each send to one device token. The
 * ledger records one attempt per *person* on every channel, so the drain addresses a push by the
 * person's user id (`addressFor` answers it only when the person has at least one token for this
 * provider), and this sender fans out to each of their tokens through the wrapped client. Web Push's
 * rules (ADR-0579), for the same reasons:
 *
 * - **Delivered if any device took it.** A retry would send the notice again to the devices that
 *   already have it.
 * - **A token the provider reports gone is deleted** there and then — every one of the three clients
 *   classifies a token the service no longer knows as `bounced_hard` (APNs `Unregistered`, Expo
 *   `DeviceNotRegistered`, FCM `UNREGISTERED`/`NOT_FOUND`). Nothing else deletes a token: APNs's
 *   `BadDeviceToken`, for one, is what every device answers when the deployment's environment
 *   variable points sandbox tokens at production, and deleting on it would empty the table over one
 *   setting.
 * - **Nothing delivered and something retryable** → that outcome (`rate_limited` or `failed`), which
 *   the drain retries on its ladder.
 * - **Nothing delivered and nothing retryable** → `dropped`, never `bounced_hard`: a hard bounce is a
 *   statement about an *address*, and this address is a person, so no suppression is ever inferred
 *   from a phone app being uninstalled.
 *
 * The payload is whatever the wrapped client composes — a notice from its declared catalog plus
 * request identifiers, checked by `pushPayloadViolations` before anything leaves (ADR-0310) — so this
 * wrapper adds no content of its own and never puts a token in an error message.
 */

export const NATIVE_PUSH_ERROR_CODES = {
  recipientNotAPerson: "push_recipient_not_a_person",
  noDevice: "push_no_device",
  allGone: "push_devices_gone",
} as const;

export interface NativePushSenderOptions {
  /** The provider client, which sends to one device token per call. */
  readonly inner: ChannelSender;
  readonly provider: NativePushProvider;
  readonly tokens: DeviceTokenSource;
  /** A removal that throws is reported here; the send's result is unaffected. */
  readonly onRemoveFailed?: (err: unknown) => void;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface NativePushFanOut {
  readonly delivered: number;
  readonly gone: number;
  readonly failed: number;
  readonly firstDelivered: SendResult | null;
  readonly lastRetryable: SendResult | null;
  readonly lastTerminal: SendResult | null;
}

/**
 * Sends one request to each of a person's tokens, deleting the ones the provider calls gone. Exported
 * for the device routes' test send, which reaches the same tokens outside the ledger.
 */
export async function fanOutNativePush(
  opts: NativePushSenderOptions,
  request: SendRequest,
  tokens: readonly DeviceTokenRecord[],
): Promise<NativePushFanOut> {
  // In parallel, as Web Push does: a person has at most `MAX_DEVICE_TOKENS_PER_PERSON`, and one slow
  // device must not hold the drain for the sum of them. A client that throws costs its own device and
  // nothing else; the throw is counted as a retryable failure, as the drain would count it.
  const results = await Promise.all(
    tokens.map(async (t): Promise<{ token: DeviceTokenRecord; result: SendResult | null }> => {
      try {
        return {
          token: t,
          result: await opts.inner.send({ ...request, recipientAddress: t.token }),
        };
      } catch {
        return { token: t, result: null };
      }
    }),
  );
  let delivered = 0;
  let gone = 0;
  let failed = 0;
  let firstDelivered: SendResult | null = null;
  let lastRetryable: SendResult | null = null;
  let lastTerminal: SendResult | null = null;
  for (const { token, result } of results) {
    if (result === null) {
      failed += 1;
      lastRetryable = {
        outcome: "failed",
        provider: opts.inner.provider,
        providerMessageId: null,
        httpStatus: null,
        bytesSent: null,
        errorCode: "sender_threw",
        errorMessage: "the push client threw before it answered",
      };
      continue;
    }
    if (result.outcome === "delivered") {
      delivered += 1;
      firstDelivered ??= result;
    } else if (result.outcome === "bounced_hard") {
      gone += 1;
      await opts.tokens
        .removeInvalid(request.tenantId, token.id, token.token)
        .catch((err: unknown) => {
          opts.onRemoveFailed?.(err);
          return false;
        });
    } else if (RETRYABLE_DELIVERY_OUTCOMES.has(result.outcome)) {
      failed += 1;
      lastRetryable = result;
    } else {
      failed += 1;
      lastTerminal = result;
    }
  }
  return { delivered, gone, failed, firstDelivered, lastRetryable, lastTerminal };
}

function result(
  provider: ProviderKind,
  outcome: SendResult["outcome"],
  fields: Partial<Omit<SendResult, "outcome" | "provider">> = {},
): SendResult {
  return {
    outcome,
    provider,
    providerMessageId: fields.providerMessageId ?? null,
    httpStatus: fields.httpStatus ?? null,
    bytesSent: fields.bytesSent ?? null,
    errorCode: fields.errorCode ?? null,
    errorMessage:
      fields.errorMessage !== undefined && fields.errorMessage !== null
        ? truncateErrorMessage(fields.errorMessage)
        : null,
    ...(fields.retryAfterMs !== undefined ? { retryAfterMs: fields.retryAfterMs } : {}),
  };
}

export class NativePushChannelSender implements ChannelSender {
  readonly channel: NotificationChannel = "push_mobile";
  readonly provider: ProviderKind;
  /** Read by `deliverableChannels`: this sender reaches a person, not one device. */
  readonly addressesPeople = true;

  constructor(private readonly opts: NativePushSenderOptions) {
    if (opts.inner.channel !== "push_mobile") {
      throw new Error("NativePushChannelSender wraps a push_mobile client");
    }
    if (opts.inner.provider !== opts.provider) {
      throw new Error(
        `NativePushChannelSender: the client sends through ${opts.inner.provider}, not ${opts.provider}`,
      );
    }
    this.provider = opts.inner.provider;
  }

  get nativeProvider(): NativePushProvider {
    return this.opts.provider;
  }

  /** The wiring this sender fans out with, for the device routes' test send. */
  get options(): NativePushSenderOptions {
    return this.opts;
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "push_mobile") {
      return result(this.provider, "failed", {
        errorCode: CHANNEL_MISMATCH_ERROR_CODE,
        errorMessage: `native push sender cannot send channel ${request.channel}`,
      });
    }
    if (!UUID_RE.test(request.recipientAddress)) {
      return result(this.provider, "dropped", {
        errorCode: NATIVE_PUSH_ERROR_CODES.recipientNotAPerson,
        errorMessage: "a push recipient is addressed by a person's user id",
      });
    }
    // A read that throws propagates: the drain turns a thrown sender into a retryable failure.
    const tokens = await this.opts.tokens.listFor(
      request.tenantId,
      request.recipientAddress,
      this.opts.provider,
    );
    if (tokens.length === 0) {
      return result(this.provider, "dropped", {
        errorCode: NATIVE_PUSH_ERROR_CODES.noDevice,
        errorMessage: "the person has no phone app registered for notifications any more",
      });
    }
    const fan = await fanOutNativePush(this.opts, request, tokens);
    if (fan.firstDelivered !== null) {
      return result(this.provider, "delivered", {
        providerMessageId: fan.firstDelivered.providerMessageId,
        httpStatus: fan.firstDelivered.httpStatus,
        bytesSent: fan.firstDelivered.bytesSent,
      });
    }
    if (fan.lastRetryable !== null) {
      return result(this.provider, fan.lastRetryable.outcome, {
        httpStatus: fan.lastRetryable.httpStatus,
        errorCode: fan.lastRetryable.errorCode,
        errorMessage: fan.lastRetryable.errorMessage,
        ...(fan.lastRetryable.retryAfterMs !== undefined
          ? { retryAfterMs: fan.lastRetryable.retryAfterMs }
          : {}),
      });
    }
    if (fan.lastTerminal === null) {
      return result(this.provider, "dropped", {
        errorCode: NATIVE_PUSH_ERROR_CODES.allGone,
        errorMessage: `every registered device (${fan.gone.toString()}) had uninstalled the app or let its token lapse; their tokens were removed`,
      });
    }
    // A terminal answer is reported as `dropped` whatever it was, for the class comment's reason: a
    // `bounced_hard` here would plan a suppression against a person.
    return result(this.provider, "dropped", {
      httpStatus: fan.lastTerminal.httpStatus,
      errorCode: fan.lastTerminal.errorCode,
      errorMessage: fan.lastTerminal.errorMessage,
    });
  }
}
