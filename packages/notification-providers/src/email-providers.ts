import type { NotificationChannel, ProviderKind } from "@crossengin/notifications";

import {
  defaultEmailComposer,
  formatFromHeader,
  sanitizeEmailHeaders,
  usableReplyTo,
  type ChannelSender,
  type EmailComposer,
  type SendRequest,
  type SendResult,
} from "./email-ses.js";
import {
  channelMismatch,
  classifyProviderFailure,
  deliveryRetryAfterMs,
  PLAIN_EMAIL_PATTERN,
  providerResult,
  RECIPIENT_NOT_AN_EMAIL_ERROR_CODE,
  refusedBeforeSend,
  safeJson,
  stringField,
  type ProviderCodeSets,
  type ProviderFetchLike,
} from "./provider-http.js";
import { basicAuthHeader, encodeTwilioForm } from "./sms-twilio.js";

/*
 * Three HTTP email providers (ADR-0605): SendGrid, Mailgun and Postmark. Each takes the same
 * `EmailComposer` SES takes, so the rendered template, the tenant's display name, its reply-to and
 * the `List-Unsubscribe` header reach every provider identically, and each puts the same three
 * correlation values (dispatch, tenant, attempt) where its bounce webhook echoes them back.
 *
 * None of them reports a dead mailbox synchronously the way SES's `MessageRejected` does, except
 * Postmark's `406` (a recipient Postmark has already marked inactive): a bounce arrives later on the
 * provider's webhook, which `bounce-webhook.ts` parses. So almost every refusal here is `dropped`
 * (our request) or `failed` (our configuration or their outage).
 */

function correlation(request: SendRequest): Record<string, string> {
  return {
    dispatch_id: request.dispatchId,
    tenant_id: request.tenantId,
    attempt: String(request.attemptNumber),
  };
}

function badRecipient(provider: ProviderKind, address: string): SendResult {
  // The address is never quoted: it is a person's mailbox, and an error message is an audit row.
  return refusedBeforeSend(
    provider,
    RECIPIENT_NOT_AN_EMAIL_ERROR_CODE,
    `recipient address (${address.length.toString()} chars) is not a plain email address`,
  );
}

interface EmailSenderBaseOptions {
  readonly fromAddress: string;
  readonly fromName?: string;
  readonly fetchImpl?: ProviderFetchLike;
  readonly baseUrl?: string;
  readonly compose?: EmailComposer;
  readonly clock?: () => Date;
}

/** A display name with nothing that could end a phrase or a header, for a provider that encodes it. */
export function cleanDisplayName(raw: string): string | null {
  /* eslint-disable-next-line no-control-regex -- removing control characters is the point */
  const name = raw.replace(/[\u0000-\u001f\u007f"<>\\]/g, "").trim();
  return name.length === 0 ? null : name;
}

function requireFrom(label: string, fromAddress: string): void {
  if (!PLAIN_EMAIL_PATTERN.test(fromAddress)) {
    throw new Error(`${label}: fromAddress must be a plain email address`);
  }
}

// ---------------------------------------------------------------------------
// SendGrid — v3 Mail Send
// ---------------------------------------------------------------------------

/*
 *   POST https://api.sendgrid.com/v3/mail/send        (EU subusers: https://api.eu.sendgrid.com)
 *   Authorization: Bearer <API key with mail.send>
 * 202 Accepted with an `X-Message-Id` header and an empty body. Errors are
 * `{"errors":[{"message","field","help"}]}`; SendGrid names no error codes, so classification is by
 * status alone. The correlation values travel as `custom_args`, which the Event Webhook echoes on
 * every event for that message.
 */

export const SENDGRID_API_BASE_URL = "https://api.sendgrid.com";
export const SENDGRID_SEND_PATH = "/v3/mail/send";

export interface SendGridEmailSenderOptions extends EmailSenderBaseOptions {
  readonly apiKey: string;
}

export class SendGridEmailSender implements ChannelSender {
  readonly channel: NotificationChannel = "email";
  readonly provider: ProviderKind = "sendgrid";
  private readonly apiKey: string;
  private readonly fromAddress: string;
  private readonly fromName: string | null;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly baseUrl: string;
  private readonly compose: EmailComposer;
  private readonly clock: () => Date;

  constructor(opts: SendGridEmailSenderOptions) {
    if (!/^SG\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(opts.apiKey)) {
      throw new Error("SendGridEmailSender: apiKey must be a SendGrid API key (SG.<id>.<secret>)");
    }
    requireFrom("SendGridEmailSender", opts.fromAddress);
    this.apiKey = opts.apiKey;
    this.fromAddress = opts.fromAddress;
    this.fromName = opts.fromName ?? null;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.baseUrl = opts.baseUrl ?? SENDGRID_API_BASE_URL;
    this.compose = opts.compose ?? defaultEmailComposer;
    this.clock = opts.clock ?? ((): Date => new Date());
  }

  buildPayload(request: SendRequest): string {
    const m = this.compose(request);
    // SendGrid composes the header itself from a raw name, so the name is cleaned and not encoded.
    const name = cleanDisplayName(m.fromName ?? this.fromName ?? "");
    const headers = sanitizeEmailHeaders(m.headers);
    const replyTo = usableReplyTo(m.replyTo);
    return JSON.stringify({
      personalizations: [
        { to: [{ email: request.recipientAddress }], custom_args: correlation(request) },
      ],
      from: { email: this.fromAddress, ...(name !== null ? { name } : {}) },
      ...(replyTo !== null ? { reply_to: { email: replyTo } } : {}),
      subject: m.subject,
      content: [
        { type: "text/plain", value: m.textBody },
        ...(m.htmlBody !== undefined ? [{ type: "text/html", value: m.htmlBody }] : []),
      ],
      ...(headers.length > 0
        ? { headers: Object.fromEntries(headers.map((h) => [h.name, h.value])) }
        : {}),
    });
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "email") return channelMismatch(this.provider, request.channel);
    if (!PLAIN_EMAIL_PATTERN.test(request.recipientAddress)) {
      return badRecipient(this.provider, request.recipientAddress);
    }
    const payload = this.buildPayload(request);
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const response = await this.fetchImpl(`${this.baseUrl}${SENDGRID_SEND_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: payload,
    });
    const text = await response.text();
    if (!response.ok) {
      const classified = classifyProviderFailure("sendgrid", response.status, null, {});
      return providerResult(this.provider, {
        ...classified,
        httpStatus: response.status,
        bytesSent,
        errorMessage:
          sendGridErrorMessage(text) ?? `SendGrid responded ${response.status.toString()}`,
        retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, this.clock()),
      });
    }
    return providerResult(this.provider, {
      outcome: "delivered",
      providerMessageId: response.headers?.get("x-message-id") ?? null,
      httpStatus: response.status,
      bytesSent,
    });
  }
}

export function sendGridErrorMessage(body: string): string | null {
  const parsed = safeJson(body);
  const errors = parsed?.["errors"];
  if (!Array.isArray(errors)) return null;
  const messages = errors
    .map((e) =>
      typeof e === "object" && e !== null
        ? stringField(e as Record<string, unknown>, "message")
        : null,
    )
    .filter((m): m is string => m !== null);
  return messages.length === 0 ? null : messages.join("; ");
}

// ---------------------------------------------------------------------------
// Mailgun — Messages API
// ---------------------------------------------------------------------------

/*
 *   POST https://api.mailgun.net/v3/{domain}/messages      (EU: https://api.eu.mailgun.net)
 *   Authorization: Basic base64("api:" + <API key>), application/x-www-form-urlencoded
 * 200 `{"id":"<…@domain>","message":"Queued. Thank you."}`. Errors carry `{"message"}`. The
 * correlation values travel as `v:` user variables, which come back on every webhook event as
 * `user-variables`. A wrong domain answers 404, which is our configuration and therefore `failed`.
 */

export const MAILGUN_API_BASE_URL = "https://api.mailgun.net";

export function mailgunMessagesPath(domain: string): string {
  return `/v3/${encodeURIComponent(domain)}/messages`;
}

export interface MailgunEmailSenderOptions extends EmailSenderBaseOptions {
  readonly apiKey: string;
  readonly domain: string;
}

export class MailgunEmailSender implements ChannelSender {
  readonly channel: NotificationChannel = "email";
  readonly provider: ProviderKind = "mailgun";
  private readonly apiKey: string;
  private readonly domain: string;
  private readonly fromAddress: string;
  private readonly fromName: string | null;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly baseUrl: string;
  private readonly compose: EmailComposer;
  private readonly clock: () => Date;

  constructor(opts: MailgunEmailSenderOptions) {
    if (opts.apiKey.length < 16) throw new Error("MailgunEmailSender: apiKey is required");
    if (!/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(opts.domain)) {
      throw new Error("MailgunEmailSender: domain must be a sending domain such as mg.example.com");
    }
    requireFrom("MailgunEmailSender", opts.fromAddress);
    this.apiKey = opts.apiKey;
    this.domain = opts.domain;
    this.fromAddress = opts.fromAddress;
    this.fromName = opts.fromName ?? null;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.baseUrl = opts.baseUrl ?? MAILGUN_API_BASE_URL;
    this.compose = opts.compose ?? defaultEmailComposer;
    this.clock = opts.clock ?? ((): Date => new Date());
  }

  buildForm(request: SendRequest): string {
    const m = this.compose(request);
    const replyTo = usableReplyTo(m.replyTo);
    const form: Record<string, string> = {
      from: formatFromHeader(m.fromName ?? this.fromName, this.fromAddress),
      to: request.recipientAddress,
      subject: m.subject,
      text: m.textBody,
      ...(m.htmlBody !== undefined ? { html: m.htmlBody } : {}),
      ...(replyTo !== null ? { "h:Reply-To": replyTo } : {}),
    };
    for (const h of sanitizeEmailHeaders(m.headers)) form[`h:${h.name}`] = h.value;
    for (const [k, v] of Object.entries(correlation(request))) form[`v:${k}`] = v;
    return encodeTwilioForm(form);
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "email") return channelMismatch(this.provider, request.channel);
    if (!PLAIN_EMAIL_PATTERN.test(request.recipientAddress)) {
      return badRecipient(this.provider, request.recipientAddress);
    }
    const form = this.buildForm(request);
    const bytesSent = Buffer.byteLength(form, "utf8");
    const response = await this.fetchImpl(`${this.baseUrl}${mailgunMessagesPath(this.domain)}`, {
      method: "POST",
      headers: {
        authorization: basicAuthHeader("api", this.apiKey),
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form,
    });
    const text = await response.text();
    const parsed = safeJson(text);
    if (!response.ok) {
      // A 404 is the domain not existing in this account: our configuration, retryable.
      const classified =
        response.status === 404
          ? { outcome: "failed" as const, errorCode: "mailgun_domain_not_found" }
          : classifyProviderFailure("mailgun", response.status, null, {});
      return providerResult(this.provider, {
        ...classified,
        httpStatus: response.status,
        bytesSent,
        errorMessage:
          stringField(parsed, "message") ?? `Mailgun responded ${response.status.toString()}`,
        retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, this.clock()),
      });
    }
    return providerResult(this.provider, {
      outcome: "delivered",
      providerMessageId: stringField(parsed, "id")?.slice(0, 255) ?? null,
      httpStatus: response.status,
      bytesSent,
    });
  }
}

// ---------------------------------------------------------------------------
// Postmark — single email
// ---------------------------------------------------------------------------

/*
 *   POST https://api.postmarkapp.com/email
 *   X-Postmark-Server-Token: <server token>, JSON
 * 200 `{"ErrorCode":0,"MessageID":"…"}`. A refusal is 422 (or 401) carrying a numeric `ErrorCode`,
 * which classifies: `406` is a recipient Postmark has already deactivated after a hard bounce or a
 * complaint, the one synchronous dead-recipient signal among the three; `10` (bad token), `400`/`401`
 * (sender signature missing or unconfirmed), `412` (account pending) and `405` (not allowed to send)
 * are our configuration. The correlation values travel as `Metadata`, echoed on every webhook.
 */

export const POSTMARK_API_BASE_URL = "https://api.postmarkapp.com";
export const POSTMARK_SEND_PATH = "/email";

export const POSTMARK_CODE_SETS: ProviderCodeSets = {
  permanentRecipient: ["406"],
  configuration: ["10", "400", "401", "405", "412", "413"],
  throttle: ["429"],
};

export interface PostmarkEmailSenderOptions extends EmailSenderBaseOptions {
  readonly serverToken: string;
  /** The message stream; Postmark's default transactional stream when unset. */
  readonly messageStream?: string;
}

export class PostmarkEmailSender implements ChannelSender {
  readonly channel: NotificationChannel = "email";
  readonly provider: ProviderKind = "postmark";
  private readonly serverToken: string;
  private readonly messageStream: string;
  private readonly fromAddress: string;
  private readonly fromName: string | null;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly baseUrl: string;
  private readonly compose: EmailComposer;
  private readonly clock: () => Date;

  constructor(opts: PostmarkEmailSenderOptions) {
    if (
      !/^[0-9a-fA-F-]{20,64}$/.test(opts.serverToken) &&
      opts.serverToken !== "POSTMARK_API_TEST"
    ) {
      throw new Error("PostmarkEmailSender: serverToken must be a Postmark server API token");
    }
    if (opts.messageStream !== undefined && !/^[a-z0-9-]{1,30}$/.test(opts.messageStream)) {
      throw new Error("PostmarkEmailSender: messageStream must be a stream id such as outbound");
    }
    requireFrom("PostmarkEmailSender", opts.fromAddress);
    this.serverToken = opts.serverToken;
    this.messageStream = opts.messageStream ?? "outbound";
    this.fromAddress = opts.fromAddress;
    this.fromName = opts.fromName ?? null;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.baseUrl = opts.baseUrl ?? POSTMARK_API_BASE_URL;
    this.compose = opts.compose ?? defaultEmailComposer;
    this.clock = opts.clock ?? ((): Date => new Date());
  }

  buildPayload(request: SendRequest): string {
    const m = this.compose(request);
    const headers = sanitizeEmailHeaders(m.headers);
    const replyTo = usableReplyTo(m.replyTo);
    return JSON.stringify({
      From: formatFromHeader(m.fromName ?? this.fromName, this.fromAddress),
      To: request.recipientAddress,
      Subject: m.subject,
      TextBody: m.textBody,
      ...(m.htmlBody !== undefined ? { HtmlBody: m.htmlBody } : {}),
      ...(replyTo !== null ? { ReplyTo: replyTo } : {}),
      ...(headers.length > 0
        ? { Headers: headers.map((h) => ({ Name: h.name, Value: h.value })) }
        : {}),
      MessageStream: this.messageStream,
      Metadata: correlation(request),
    });
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "email") return channelMismatch(this.provider, request.channel);
    if (!PLAIN_EMAIL_PATTERN.test(request.recipientAddress)) {
      return badRecipient(this.provider, request.recipientAddress);
    }
    const payload = this.buildPayload(request);
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const response = await this.fetchImpl(`${this.baseUrl}${POSTMARK_SEND_PATH}`, {
      method: "POST",
      headers: {
        "x-postmark-server-token": this.serverToken,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: payload,
    });
    const text = await response.text();
    const parsed = safeJson(text);
    const code = stringField(parsed, "ErrorCode");
    if (!response.ok || (code !== null && code !== "0")) {
      const status = response.ok ? 422 : response.status;
      const classified = classifyProviderFailure("postmark", status, code, POSTMARK_CODE_SETS);
      return providerResult(this.provider, {
        ...classified,
        httpStatus: response.status,
        bytesSent,
        errorMessage:
          stringField(parsed, "Message") ?? `Postmark responded ${response.status.toString()}`,
        retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, this.clock()),
      });
    }
    return providerResult(this.provider, {
      outcome: "delivered",
      providerMessageId: stringField(parsed, "MessageID"),
      httpStatus: response.status,
      bytesSent,
    });
  }
}
