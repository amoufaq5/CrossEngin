import { sha256, signAwsV4Headers, type AwsCredentials } from "@crossengin/crypto";
import {
  computeSmsSegments,
  type NotificationChannel,
  type ProviderKind,
} from "@crossengin/notifications";

import type { ChannelSender, SendRequest } from "./email-ses.js";
import {
  channelMismatch,
  classifyProviderFailure,
  deliveryRetryAfterMs,
  E164_PATTERN,
  providerResult,
  RECIPIENT_NOT_E164_ERROR_CODE,
  recordField,
  refusedBeforeSend,
  safeJson,
  stringField,
  type ProviderCodeSets,
  type ProviderFetchLike,
} from "./provider-http.js";
import {
  defaultSmsComposer,
  encodeTwilioForm,
  MAX_SMS_SEGMENTS,
  type SmsComposer,
  type SmsSendResult,
} from "./sms-twilio.js";

/*
 * Four SMS providers beside Twilio (ADR-0605): Vonage, Amazon SNS, Bird (the company formerly
 * MessageBird) and AWS End User Messaging SMS (the API that carried Amazon Pinpoint's SMS, kept
 * under the vocabulary's `aws_pinpoint` name). Each takes Twilio's `SmsComposer`, refuses a
 * recipient that is not E.164 before any network call, and reports `smsSegments` the way Twilio
 * does — from the provider when it says, else counted from the body.
 *
 * Two vendor facts shaped this module and are recorded so nobody "restores" the old names:
 *
 * - **MessageBird is Bird.** The `rest.messagebird.com/messages` API is the legacy one; Bird's
 *   current SMS API is `POST https://{region}.platform.bird.com/v1/sms/messages` with a regional
 *   `bk_{region}_…` key as a Bearer token. This client speaks the current API under the vocabulary's
 *   existing `messagebird` kind, because that kind is a stored value (`meta.notification_deliveries
 *   .provider`) and renaming it would orphan every row already written.
 * - **Amazon Pinpoint's engagement product reached end of support on 30 October 2026.** Its SMS
 *   sending moved to AWS End User Messaging SMS, whose `SendTextMessage` (service `sms-voice`,
 *   target `PinpointSMSVoiceV2`) continues; that is what `aws_pinpoint` sends through.
 */

function bodyFields(compose: SmsComposer, request: SendRequest): { text: string; bytes: number } {
  const text = compose(request);
  return { text, bytes: Buffer.byteLength(text, "utf8") };
}

function countedSegments(bodyBytes: number): number {
  return Math.min(computeSmsSegments(bodyBytes), MAX_SMS_SEGMENTS);
}

function notE164(provider: ProviderKind, address: string): SmsSendResult {
  return {
    ...refusedBeforeSend(
      provider,
      RECIPIENT_NOT_E164_ERROR_CODE,
      `recipient address (${address.length.toString()} chars) is not an E.164 telephone number`,
    ),
    smsSegments: null,
  };
}

function withSegments<T extends object>(
  result: T,
  segments: number | null,
): T & { smsSegments: number | null } {
  return { ...result, smsSegments: segments };
}

// ---------------------------------------------------------------------------
// Vonage — SMS API
// ---------------------------------------------------------------------------

/*
 *   POST https://rest.nexmo.com/sms/json   (form: api_key, api_secret, from, to, text, type, client-ref)
 * Always 200 when the request is well formed; each part carries its own `status`, `0` meaning
 * accepted and anything else an `error-text`. The destination is digits without the `+`. The
 * dispatch id rides as `client-ref`, which the delivery receipt echoes.
 */

export const VONAGE_SMS_BASE_URL = "https://rest.nexmo.com";
export const VONAGE_SMS_PATH = "/sms/json";

/** Status codes from the SMS API's per-message `status`. */
export const VONAGE_SMS_CODE_SETS: ProviderCodeSets = {
  // 7 "number barred" and 33 "number de-activated" name the destination.
  permanentRecipient: ["7", "33"],
  // Credentials, account, balance, sender and signature problems — all ours.
  configuration: ["4", "8", "9", "11", "14", "15", "29", "32"],
  throttle: ["1"],
};

export interface VonageSmsSenderOptions {
  readonly apiKey: string;
  readonly apiSecret: string;
  /** A number in E.164 or an alphanumeric sender id (≤ 11 characters). */
  readonly from: string;
  /** Where Vonage posts the delivery receipt; the webhook source `vonage` parses it. */
  readonly statusCallbackUrl?: string;
  readonly fetchImpl?: ProviderFetchLike;
  readonly baseUrl?: string;
  readonly compose?: SmsComposer;
  readonly clock?: () => Date;
}

export class VonageSmsSender implements ChannelSender {
  readonly channel: NotificationChannel = "sms";
  readonly provider: ProviderKind = "vonage";
  private readonly opts: VonageSmsSenderOptions;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly compose: SmsComposer;

  constructor(opts: VonageSmsSenderOptions) {
    if (!/^[A-Za-z0-9]{6,32}$/.test(opts.apiKey))
      throw new Error("VonageSmsSender: apiKey is required");
    if (opts.apiSecret.length < 8) throw new Error("VonageSmsSender: apiSecret is required");
    if (!E164_PATTERN.test(opts.from) && !/^[A-Za-z0-9 ]{1,11}$/.test(opts.from)) {
      throw new Error(
        "VonageSmsSender: from must be an E.164 number or an alphanumeric sender id of at most 11 characters",
      );
    }
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.compose = opts.compose ?? defaultSmsComposer;
  }

  async send(request: SendRequest): Promise<SmsSendResult> {
    if (request.channel !== "sms")
      return withSegments(channelMismatch(this.provider, request.channel), null);
    if (!E164_PATTERN.test(request.recipientAddress))
      return notE164(this.provider, request.recipientAddress);
    const { text, bytes } = bodyFields(this.compose, request);
    const form = encodeTwilioForm({
      api_key: this.opts.apiKey,
      api_secret: this.opts.apiSecret,
      from: this.opts.from.replace(/^\+/, ""),
      to: request.recipientAddress.slice(1),
      text,
      // Unicode unless the body is plain ASCII: GSM-7 covers most of ASCII, and a body outside it
      // sent as `text` arrives as question marks.
      ...(/^[\u0020-\u007e\n\r]*$/.test(text) ? {} : { type: "unicode" }),
      "client-ref": request.dispatchId.slice(0, 100),
      ...(this.opts.statusCallbackUrl !== undefined
        ? { callback: this.opts.statusCallbackUrl }
        : {}),
    });
    const bytesSent = Buffer.byteLength(form, "utf8");
    const response = await this.fetchImpl(
      `${this.opts.baseUrl ?? VONAGE_SMS_BASE_URL}${VONAGE_SMS_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form,
      },
    );
    const now = this.opts.clock?.() ?? new Date();
    const parsed = safeJson(await response.text());
    if (!response.ok) {
      const classified = classifyProviderFailure(
        "vonage",
        response.status,
        null,
        VONAGE_SMS_CODE_SETS,
      );
      return withSegments(
        providerResult(this.provider, {
          ...classified,
          httpStatus: response.status,
          bytesSent,
          errorMessage:
            stringField(parsed, "error-text") ?? `Vonage responded ${response.status.toString()}`,
          retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, now),
        }),
        null,
      );
    }
    const messages = Array.isArray(parsed?.["messages"]) ? (parsed["messages"] as unknown[]) : [];
    const parts = messages.filter(
      (m): m is Record<string, unknown> => typeof m === "object" && m !== null,
    );
    const failedPart = parts.find((p) => stringField(p, "status") !== "0");
    if (parts.length === 0 || failedPart !== undefined) {
      const code = failedPart === undefined ? null : stringField(failedPart, "status");
      // Status 5 is Vonage's internal error: theirs, so retryable like a 5xx.
      const classified =
        code === "5"
          ? { outcome: "failed" as const, errorCode: "vonage_5" }
          : classifyProviderFailure("vonage", 400, code, VONAGE_SMS_CODE_SETS);
      return withSegments(
        providerResult(this.provider, {
          ...classified,
          httpStatus: response.status,
          bytesSent,
          errorMessage:
            (failedPart === undefined ? null : stringField(failedPart, "error-text")) ??
            "Vonage accepted the request and reported no message",
        }),
        null,
      );
    }
    const first = parts[0] ?? null;
    return withSegments(
      providerResult(this.provider, {
        outcome: "delivered",
        providerMessageId: stringField(first, "message-id"),
        httpStatus: response.status,
        bytesSent,
      }),
      Math.min(parts.length, MAX_SMS_SEGMENTS) || countedSegments(bytes),
    );
  }
}

// ---------------------------------------------------------------------------
// Amazon SNS — Publish to a phone number
// ---------------------------------------------------------------------------

/*
 *   POST https://sns.{region}.amazonaws.com/   Action=Publish&PhoneNumber=…&Message=…  (SigV4, "sns")
 * The response is XML. `Transactional` is always set, because a notification is not marketing and
 * SNS routes the two differently. An opted-out number answers `OptedOut`, which is `suppressed`:
 * terminal, and not a bounce — the recipient chose it. SNS has no per-message HTTP delivery receipt;
 * its delivery logs go to CloudWatch, so this provider has no bounce webhook source.
 */

export const SNS_SERVICE_NAME = "sns";

export function snsEndpointHost(region: string): string {
  return `sns.${region}.amazonaws.com`;
}

export const SNS_CODE_SETS: ProviderCodeSets = {
  configuration: [
    "AuthorizationError",
    "InvalidClientTokenId",
    "SignatureDoesNotMatch",
    "AccessDenied",
    "AccessDeniedException",
    "ExpiredToken",
    "InvalidSecurity",
    "UnrecognizedClientException",
    "KMSAccessDenied",
    "KMSDisabled",
  ],
  throttle: ["Throttling", "ThrottledException"],
};

export interface AwsSmsSenderBaseOptions {
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly fetchImpl?: ProviderFetchLike;
  readonly baseUrl?: string;
  readonly compose?: SmsComposer;
  readonly clock?: () => Date;
}

function requireAws(label: string, opts: AwsSmsSenderBaseOptions): void {
  if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(opts.region))
    throw new Error(`${label}: region must be an AWS region such as eu-west-1`);
  if (opts.credentials.accessKeyId.length === 0)
    throw new Error(`${label}: credentials.accessKeyId is required`);
  if (opts.credentials.secretAccessKey.length < 12) {
    throw new Error(`${label}: credentials.secretAccessKey must be at least 12 characters`);
  }
}

export function xmlText(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]{1,1000})</${tag}>`).exec(xml);
  if (m === null || m[1] === undefined) return null;
  return m[1]
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export interface SnsSmsSenderOptions extends AwsSmsSenderBaseOptions {
  /** An alphanumeric sender id, where the destination country supports one. */
  readonly senderId?: string;
  /** An origination number in E.164 (a long code, toll-free or 10DLC number you own). */
  readonly originationNumber?: string;
}

export class SnsSmsSender implements ChannelSender {
  readonly channel: NotificationChannel = "sms";
  readonly provider: ProviderKind = "aws_sns";
  private readonly opts: SnsSmsSenderOptions;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly compose: SmsComposer;

  constructor(opts: SnsSmsSenderOptions) {
    requireAws("SnsSmsSender", opts);
    if (opts.senderId !== undefined && !/^[A-Za-z0-9-]{1,11}$/.test(opts.senderId)) {
      throw new Error("SnsSmsSender: senderId must be 1..11 letters, digits or hyphens");
    }
    if (opts.originationNumber !== undefined && !E164_PATTERN.test(opts.originationNumber)) {
      throw new Error("SnsSmsSender: originationNumber must be E.164");
    }
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.compose = opts.compose ?? defaultSmsComposer;
  }

  buildForm(request: SendRequest, text: string): string {
    const attributes: [string, string][] = [["AWS.SNS.SMS.SMSType", "Transactional"]];
    if (this.opts.senderId !== undefined)
      attributes.push(["AWS.SNS.SMS.SenderID", this.opts.senderId]);
    if (this.opts.originationNumber !== undefined)
      attributes.push(["AWS.MM.SMS.OriginationNumber", this.opts.originationNumber]);
    const form: Record<string, string> = {
      Action: "Publish",
      Version: "2010-03-31",
      PhoneNumber: request.recipientAddress,
      Message: text,
    };
    attributes.forEach(([name, value], i) => {
      const n = String(i + 1);
      form[`MessageAttributes.entry.${n}.Name`] = name;
      form[`MessageAttributes.entry.${n}.Value.DataType`] = "String";
      form[`MessageAttributes.entry.${n}.Value.StringValue`] = value;
    });
    return encodeTwilioForm(form);
  }

  async send(request: SendRequest): Promise<SmsSendResult> {
    if (request.channel !== "sms")
      return withSegments(channelMismatch(this.provider, request.channel), null);
    if (!E164_PATTERN.test(request.recipientAddress))
      return notE164(this.provider, request.recipientAddress);
    const { text, bytes } = bodyFields(this.compose, request);
    const form = this.buildForm(request, text);
    const bytesSent = Buffer.byteLength(form, "utf8");
    const now = this.opts.clock?.() ?? new Date();
    const host = snsEndpointHost(this.opts.region);
    const headers = signAwsV4Headers({
      method: "POST",
      canonicalUri: "/",
      canonicalQuery: "",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8", host },
      payloadHash: sha256(form),
      region: this.opts.region,
      service: SNS_SERVICE_NAME,
      credentials: this.opts.credentials,
      now,
    });
    const response = await this.fetchImpl(`${this.opts.baseUrl ?? `https://${host}`}/`, {
      method: "POST",
      headers,
      body: form,
    });
    const xml = await response.text();
    if (!response.ok) {
      const code = xmlText(xml, "Code");
      const classified =
        code === "OptedOut"
          ? { outcome: "suppressed" as const, errorCode: "aws_sns_opted_out" }
          : classifyProviderFailure("aws_sns", response.status, code, SNS_CODE_SETS);
      return withSegments(
        providerResult(this.provider, {
          ...classified,
          httpStatus: response.status,
          bytesSent,
          errorMessage: xmlText(xml, "Message") ?? `SNS responded ${response.status.toString()}`,
          retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, now),
        }),
        null,
      );
    }
    return withSegments(
      providerResult(this.provider, {
        outcome: "delivered",
        providerMessageId: xmlText(xml, "MessageId"),
        httpStatus: response.status,
        bytesSent,
      }),
      countedSegments(bytes),
    );
  }
}

// ---------------------------------------------------------------------------
// AWS End User Messaging SMS — SendTextMessage  (vocabulary: aws_pinpoint)
// ---------------------------------------------------------------------------

/*
 *   POST https://sms-voice.{region}.amazonaws.com/   X-Amz-Target: PinpointSMSVoiceV2.SendTextMessage
 *   Content-Type: application/x-amz-json-1.0, SigV4 service "sms-voice"
 * A configuration set's SNS event destination is what reaches the bounce webhook's `aws_sms`
 * source. An opted-out destination answers `ConflictException` with reason
 * `DESTINATION_PHONE_NUMBER_OPTED_OUT`, which is `suppressed`.
 */

export const AWS_EUM_SERVICE_NAME = "sms-voice";
export const AWS_EUM_SEND_TARGET = "PinpointSMSVoiceV2.SendTextMessage";

export function awsEumEndpointHost(region: string): string {
  return `sms-voice.${region}.amazonaws.com`;
}

export const AWS_EUM_CODE_SETS: ProviderCodeSets = {
  configuration: [
    "AccessDeniedException",
    "ResourceNotFoundException",
    "UnrecognizedClientException",
    "InvalidSignatureException",
    "ExpiredTokenException",
    "ServiceQuotaExceededException",
  ],
  throttle: ["ThrottlingException"],
};

export interface AwsEumSmsSenderOptions extends AwsSmsSenderBaseOptions {
  /** A phone number, pool, sender id or their ARN; omitted lets the service choose. */
  readonly originationIdentity?: string;
  /** The configuration set whose SNS event destination feeds `/v1/notifications/bounces/…/aws_sms`. */
  readonly configurationSetName?: string;
}

export class AwsEumSmsSender implements ChannelSender {
  readonly channel: NotificationChannel = "sms";
  readonly provider: ProviderKind = "aws_pinpoint";
  private readonly opts: AwsEumSmsSenderOptions;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly compose: SmsComposer;

  constructor(opts: AwsEumSmsSenderOptions) {
    requireAws("AwsEumSmsSender", opts);
    if (
      opts.originationIdentity !== undefined &&
      !/^[A-Za-z0-9_:/+.-]{1,256}$/.test(opts.originationIdentity)
    ) {
      throw new Error("AwsEumSmsSender: originationIdentity is not a valid identity or ARN");
    }
    if (
      opts.configurationSetName !== undefined &&
      !/^[A-Za-z0-9_:/-]{1,256}$/.test(opts.configurationSetName)
    ) {
      throw new Error("AwsEumSmsSender: configurationSetName is not a valid name or ARN");
    }
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.compose = opts.compose ?? defaultSmsComposer;
  }

  async send(request: SendRequest): Promise<SmsSendResult> {
    if (request.channel !== "sms")
      return withSegments(channelMismatch(this.provider, request.channel), null);
    if (!E164_PATTERN.test(request.recipientAddress))
      return notE164(this.provider, request.recipientAddress);
    const { text, bytes } = bodyFields(this.compose, request);
    const payload = JSON.stringify({
      DestinationPhoneNumber: request.recipientAddress,
      MessageBody: text,
      MessageType: "TRANSACTIONAL",
      ...(this.opts.originationIdentity !== undefined
        ? { OriginationIdentity: this.opts.originationIdentity }
        : {}),
      ...(this.opts.configurationSetName !== undefined
        ? { ConfigurationSetName: this.opts.configurationSetName }
        : {}),
      // Echoed on every event the configuration set publishes, so a webhook event names its dispatch.
      Context: { dispatch_id: request.dispatchId, tenant_id: request.tenantId },
    });
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const now = this.opts.clock?.() ?? new Date();
    const host = awsEumEndpointHost(this.opts.region);
    const headers = signAwsV4Headers({
      method: "POST",
      canonicalUri: "/",
      canonicalQuery: "",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        host,
        "x-amz-target": AWS_EUM_SEND_TARGET,
      },
      payloadHash: sha256(payload),
      region: this.opts.region,
      service: AWS_EUM_SERVICE_NAME,
      credentials: this.opts.credentials,
      now,
    });
    const response = await this.fetchImpl(`${this.opts.baseUrl ?? `https://${host}`}/`, {
      method: "POST",
      headers,
      body: payload,
    });
    const parsed = safeJson(await response.text());
    if (!response.ok) {
      const rawType = stringField(parsed, "__type") ?? stringField(parsed, "code");
      const type = rawType === null ? null : (rawType.split("#").pop() ?? rawType);
      const reason = stringField(parsed, "Reason");
      const classified =
        type === "ConflictException" && reason === "DESTINATION_PHONE_NUMBER_OPTED_OUT"
          ? { outcome: "suppressed" as const, errorCode: "aws_pinpoint_destination_opted_out" }
          : classifyProviderFailure("aws_pinpoint", response.status, type, AWS_EUM_CODE_SETS);
      return withSegments(
        providerResult(this.provider, {
          ...classified,
          httpStatus: response.status,
          bytesSent,
          errorMessage:
            stringField(parsed, "message") ??
            stringField(parsed, "Message") ??
            `End User Messaging responded ${response.status.toString()}`,
          retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, now),
        }),
        null,
      );
    }
    return withSegments(
      providerResult(this.provider, {
        outcome: "delivered",
        providerMessageId: stringField(parsed, "MessageId"),
        httpStatus: response.status,
        bytesSent,
      }),
      countedSegments(bytes),
    );
  }
}

// ---------------------------------------------------------------------------
// Bird — SMS API  (vocabulary: messagebird)
// ---------------------------------------------------------------------------

/*
 *   POST https://{region}.platform.bird.com/v1/sms/messages     Authorization: Bearer bk_{region}_…
 * 202 with `{id, status: "accepted", segments: {count}}`. Errors are `{"error":{"type","code",
 * "message"}}`; the `type` is the coarse class and is what classifies. An `Idempotency-Key` derived
 * from the dispatch and the recipient makes a retry after a lost response a replay rather than a
 * second text — the attempt number is deliberately left out of it, for exactly that reason.
 */

export const BIRD_REGIONS = ["us1", "eu1"] as const;
export type BirdRegion = (typeof BIRD_REGIONS)[number];
export const BIRD_SMS_PATH = "/v1/sms/messages";
export const BIRD_SMS_CATEGORIES = [
  "transactional",
  "service",
  "authentication",
  "marketing",
] as const;
export type BirdSmsCategory = (typeof BIRD_SMS_CATEGORIES)[number];

export function birdBaseUrl(region: BirdRegion): string {
  return `https://${region}.platform.bird.com`;
}

export const BIRD_CODE_SETS: ProviderCodeSets = {
  configuration: [
    "auth_error",
    "billing_error",
    "permission_error",
    "not_found_error",
    "misdirected_error",
  ],
  throttle: ["rate_limit_error"],
};

export interface BirdSmsSenderOptions {
  readonly apiKey: string;
  /** A number you own in E.164 or an alphanumeric sender id; omitted when a messaging profile supplies one. */
  readonly from?: string;
  readonly category?: BirdSmsCategory;
  readonly fetchImpl?: ProviderFetchLike;
  readonly baseUrl?: string;
  readonly compose?: SmsComposer;
  readonly clock?: () => Date;
}

export class BirdSmsSender implements ChannelSender {
  readonly channel: NotificationChannel = "sms";
  readonly provider: ProviderKind = "messagebird";
  private readonly opts: BirdSmsSenderOptions;
  private readonly baseUrl: string;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly compose: SmsComposer;

  constructor(opts: BirdSmsSenderOptions) {
    const m = /^bk_(us1|eu1)_[A-Za-z0-9_-]{8,}$/.exec(opts.apiKey);
    if (m === null)
      throw new Error("BirdSmsSender: apiKey must be a regional Bird key (bk_us1_… or bk_eu1_…)");
    if (
      opts.from !== undefined &&
      !E164_PATTERN.test(opts.from) &&
      !/^[A-Za-z0-9 ]{1,11}$/.test(opts.from)
    ) {
      throw new Error("BirdSmsSender: from must be an E.164 number or an alphanumeric sender id");
    }
    this.opts = opts;
    // The key names its region and Bird refuses a key on the other region's host, so the host is
    // derived from the key rather than configured beside it.
    this.baseUrl = opts.baseUrl ?? birdBaseUrl(m[1] as BirdRegion);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.compose = opts.compose ?? defaultSmsComposer;
  }

  async send(request: SendRequest): Promise<SmsSendResult> {
    if (request.channel !== "sms")
      return withSegments(channelMismatch(this.provider, request.channel), null);
    if (!E164_PATTERN.test(request.recipientAddress))
      return notE164(this.provider, request.recipientAddress);
    const { text, bytes } = bodyFields(this.compose, request);
    const payload = JSON.stringify({
      to: request.recipientAddress,
      ...(this.opts.from !== undefined ? { from: this.opts.from } : {}),
      text,
      category: this.opts.category ?? "transactional",
    });
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const response = await this.fetchImpl(`${this.baseUrl}${BIRD_SMS_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.opts.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
        "idempotency-key": `ce-${sha256(`${request.dispatchId}:${request.recipientAddress}`).slice(0, 48)}`,
      },
      body: payload,
    });
    const now = this.opts.clock?.() ?? new Date();
    const parsed = safeJson(await response.text());
    if (!response.ok) {
      const error = recordField(parsed, "error");
      const classified = classifyProviderFailure(
        "bird",
        response.status,
        stringField(error, "type"),
        BIRD_CODE_SETS,
      );
      return withSegments(
        providerResult(this.provider, {
          ...classified,
          httpStatus: response.status,
          bytesSent,
          errorMessage:
            stringField(error, "message") ?? `Bird responded ${response.status.toString()}`,
          retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, now),
        }),
        null,
      );
    }
    const count = Number(stringField(recordField(parsed, "segments"), "count"));
    return withSegments(
      providerResult(this.provider, {
        outcome: "delivered",
        providerMessageId: stringField(parsed, "id"),
        httpStatus: response.status,
        bytesSent,
      }),
      Number.isInteger(count) && count > 0
        ? Math.min(count, MAX_SMS_SEGMENTS)
        : countedSegments(bytes),
    );
  }
}
