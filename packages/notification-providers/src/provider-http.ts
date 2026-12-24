import {
  RETRYABLE_DELIVERY_OUTCOMES,
  type DeliveryOutcome,
  type ProviderKind,
} from "@crossengin/notifications";

import {
  CHANNEL_MISMATCH_ERROR_CODE,
  truncateErrorMessage,
  type SendResult,
} from "./email-ses.js";
import { parseRetryAfter, RETRY_AFTER_HEADER, type PageFetchLike } from "./retry-after.js";

/*
 * What every HTTP notification provider added in ADR-0605 has in common, in one place so the eleven
 * clients cannot come to disagree about it:
 *
 * - **The fetch seam** is `PageFetchLike` — `FetchLike` with the response's headers optional — so a
 *   real `fetch` exposes `Retry-After` and every existing test double still satisfies it.
 * - **The classification rule** is the one SES, Twilio and FCM already follow, stated once over a
 *   provider's own code vocabulary: 429 or a named throttle → `rate_limited`; 5xx → `failed`; a named
 *   permanent-recipient code → `bounced_hard`; a named configuration code or 401/403 → `failed`
 *   (ADR-0274: our configuration, so the dispatch survives the retry ladder); any other 4xx →
 *   `dropped`, because the byte-identical retry cannot succeed.
 * - **`Retry-After`** is read only on a retryable outcome and is clamped to the drain's own backoff
 *   ceiling: a provider may ask us to wait longer than our backoff would, never longer than an hour.
 * - **No message content in an error.** Every `errorMessage` built here is the provider's own error
 *   prose or a fixed sentence; nothing here interpolates a body, a subject or a recipient address.
 */

export type ProviderFetchLike = PageFetchLike;

/** The drain caps its own backoff at an hour (`decideRetry`); a provider's wait is capped the same. */
export const MAX_DELIVERY_RETRY_AFTER_MS = 3_600_000;

export interface ProviderCodeSets {
  readonly permanentRecipient?: readonly string[];
  readonly configuration?: readonly string[];
  readonly throttle?: readonly string[];
}

export interface ProviderFailureClassification {
  readonly outcome: DeliveryOutcome;
  readonly errorCode: string;
}

/** `prefix_code`, lowercased and stripped to the characters an error code may hold, ≤ 60 chars. */
export function providerErrorCode(prefix: string, code: string): string {
  const tail = code
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${prefix}_${tail.length === 0 ? "error" : tail}`.slice(0, 60);
}

export function classifyProviderFailure(
  prefix: string,
  status: number,
  code: string | null,
  sets: ProviderCodeSets,
): ProviderFailureClassification {
  const named = code === null ? null : providerErrorCode(prefix, code);
  if (status === 429 || (code !== null && (sets.throttle ?? []).includes(code))) {
    return { outcome: "rate_limited", errorCode: named ?? `${prefix}_throttled` };
  }
  if (status >= 500) return { outcome: "failed", errorCode: named ?? `${prefix}_server_error` };
  if (code !== null && (sets.permanentRecipient ?? []).includes(code)) {
    return { outcome: "bounced_hard", errorCode: named ?? `${prefix}_recipient_rejected` };
  }
  if (
    (code !== null && (sets.configuration ?? []).includes(code)) ||
    status === 401 ||
    status === 403
  ) {
    return { outcome: "failed", errorCode: named ?? `${prefix}_not_authorized` };
  }
  return { outcome: "dropped", errorCode: named ?? `${prefix}_rejected` };
}

/** The wait a response asks for, or null — and null for a terminal outcome, where it means nothing. */
export function deliveryRetryAfterMs(
  response: { readonly headers?: { get(name: string): string | null } },
  outcome: DeliveryOutcome,
  now: Date = new Date(),
): number | null {
  if (!RETRYABLE_DELIVERY_OUTCOMES.has(outcome)) return null;
  return parseRetryAfter(
    response.headers?.get(RETRY_AFTER_HEADER) ?? null,
    now,
    MAX_DELIVERY_RETRY_AFTER_MS,
  );
}

export function providerResult(
  provider: ProviderKind,
  fields: Partial<Omit<SendResult, "provider">> & { readonly outcome: DeliveryOutcome },
): SendResult {
  return {
    outcome: fields.outcome,
    provider,
    providerMessageId: fields.providerMessageId ?? null,
    httpStatus: fields.httpStatus ?? null,
    bytesSent: fields.bytesSent ?? null,
    errorCode: fields.errorCode ?? null,
    errorMessage:
      fields.errorMessage === null || fields.errorMessage === undefined
        ? null
        : truncateErrorMessage(fields.errorMessage),
    ...(fields.retryAfterMs !== undefined && fields.retryAfterMs !== null
      ? { retryAfterMs: fields.retryAfterMs }
      : {}),
  };
}

/** A refusal made before any network call: retryable `failed`, because it is our configuration. */
export function refusedBeforeSend(
  provider: ProviderKind,
  errorCode: string,
  message: string,
): SendResult {
  return providerResult(provider, { outcome: "failed", errorCode, errorMessage: message });
}

export function channelMismatch(provider: ProviderKind, channel: string): SendResult {
  return refusedBeforeSend(
    provider,
    CHANNEL_MISMATCH_ERROR_CODE,
    `${provider} sender cannot send channel ${channel}`,
  );
}

export function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function stringField(record: Record<string, unknown> | null, key: string): string | null {
  if (record === null) return null;
  const v = record[key];
  if (typeof v === "string" && v.length > 0) return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

export function recordField(
  record: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  if (record === null) return null;
  const v = record[key];
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** E.164: a `+`, a non-zero digit, at most fifteen digits in all. */
export const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/;

export const RECIPIENT_NOT_E164_ERROR_CODE = "recipient_not_e164";

/**
 * A plain mailbox `local@domain`, nothing that could close a header or a command: no whitespace, no
 * angle brackets, no comma or semicolon (which would add a second recipient to a header), no control
 * characters. A shape check — whether the mailbox exists is the provider's question.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point of this pattern
export const PLAIN_EMAIL_PATTERN = /^[^\s<>,;"()\\[\]\u0000-\u001f\u007f]+@[^\s<>,;"()\\[\]@\u0000-\u001f\u007f]+\.[^\s<>,;"()\\[\]@\u0000-\u001f\u007f]+$/;

export const RECIPIENT_NOT_AN_EMAIL_ERROR_CODE = "recipient_not_an_email_address";
