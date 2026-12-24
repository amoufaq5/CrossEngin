import { createPrivateKey, createSign, randomUUID, type KeyObject } from "node:crypto";

import type { NotificationChannel, ProviderKind } from "@crossengin/notifications";

import type { ChannelSender, SendRequest, SendResult } from "./email-ses.js";
import {
  channelMismatch,
  classifyProviderFailure,
  deliveryRetryAfterMs,
  E164_PATTERN,
  providerResult,
  RECIPIENT_NOT_E164_ERROR_CODE,
  refusedBeforeSend,
  safeJson,
  stringField,
  type ProviderFetchLike,
} from "./provider-http.js";
import {
  DEFAULT_VOICE_REPEAT_COUNT,
  defaultVoiceComposer,
  MAX_VOICE_REPEAT_COUNT,
  voiceLanguageFor,
  type VoiceComposer,
} from "./voice-twilio.js";

/*
 * Vonage Voice API (ADR-0605), the `vonage_voice` provider:
 *   POST https://api.nexmo.com/v1/calls        Authorization: Bearer <application JWT, RS256>
 * with an inline NCCO — one `talk` action — so the spoken text never sits at a URL Vonage fetches,
 * exactly as Twilio voice sends inline TwiML. The JWT is the Vonage *application* credential: an
 * RS256 token over `{application_id, iat, exp, jti}` signed with the application's private key,
 * minted per call with a five-minute life (a fresh `jti` each time is what Vonage expects).
 *
 * 201 `{uuid, status: "started"}` means the call was placed, which is as far as a synchronous send
 * sees — answered or not arrives on the event webhook. Errors are RFC 7807-ish `{type, title,
 * detail}`; classification is by status. The destination is digits without the `+`.
 */

export const VONAGE_API_BASE_URL = "https://api.nexmo.com";
export const VONAGE_CALLS_PATH = "/v1/calls";
/** Vonage's documented ceiling on one `talk` action's text. */
export const MAX_VONAGE_TALK_CHARACTERS = 1500;

export function signVonageApplicationJwt(input: {
  readonly key: KeyObject;
  readonly applicationId: string;
  readonly now: Date;
  readonly lifetimeSeconds?: number;
}): string {
  const iat = Math.floor(input.now.getTime() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      application_id: input.applicationId,
      iat,
      exp: iat + (input.lifetimeSeconds ?? 300),
      jti: randomUUID(),
    }),
  ).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(input.key).toString("base64url")}`;
}

export interface VonageVoiceSenderOptions {
  readonly applicationId: string;
  readonly privateKeyPem: string;
  /** A voice-capable number linked to the application, E.164. */
  readonly fromNumber: string;
  /** Where Vonage posts call events. */
  readonly eventUrl?: string;
  readonly repeatCount?: number;
  /** BCP-47 language for text-to-speech, e.g. `en-US`; a request's own locale wins when it is one. */
  readonly language?: string;
  readonly fetchImpl?: ProviderFetchLike;
  readonly baseUrl?: string;
  readonly compose?: VoiceComposer;
  readonly clock?: () => Date;
}

export class VonageVoiceSender implements ChannelSender {
  readonly channel: NotificationChannel = "voice_call";
  readonly provider: ProviderKind = "vonage_voice";
  private readonly key: KeyObject;
  private readonly opts: VonageVoiceSenderOptions;
  private readonly repeatCount: number;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly compose: VoiceComposer;

  constructor(opts: VonageVoiceSenderOptions) {
    if (!/^[0-9a-fA-F-]{36}$/.test(opts.applicationId)) {
      throw new Error("VonageVoiceSender: applicationId must be the application's UUID");
    }
    if (!E164_PATTERN.test(opts.fromNumber))
      throw new Error("VonageVoiceSender: fromNumber must be E.164");
    let key: KeyObject;
    try {
      key = createPrivateKey(opts.privateKeyPem);
    } catch {
      throw new Error("VonageVoiceSender: privateKeyPem is not a readable private key");
    }
    if (key.asymmetricKeyType !== "rsa")
      throw new Error("VonageVoiceSender: privateKeyPem must be the application's RSA key");
    const repeatCount = opts.repeatCount ?? DEFAULT_VOICE_REPEAT_COUNT;
    if (!Number.isInteger(repeatCount) || repeatCount < 1 || repeatCount > MAX_VOICE_REPEAT_COUNT) {
      throw new Error(
        `VonageVoiceSender: repeatCount must be 1..${MAX_VOICE_REPEAT_COUNT.toString()}`,
      );
    }
    if (opts.eventUrl !== undefined && !/^https:\/\//.test(opts.eventUrl)) {
      throw new Error("VonageVoiceSender: eventUrl must be https");
    }
    this.key = key;
    this.opts = opts;
    this.repeatCount = repeatCount;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.compose = opts.compose ?? defaultVoiceComposer;
  }

  buildPayload(request: SendRequest): string {
    /* eslint-disable-next-line no-control-regex -- control characters are not speech */
    const text = this.compose(request)
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .slice(0, MAX_VONAGE_TALK_CHARACTERS);
    return JSON.stringify({
      to: [{ type: "phone", number: request.recipientAddress.slice(1) }],
      from: { type: "phone", number: this.opts.fromNumber.slice(1) },
      ncco: [
        {
          action: "talk",
          text,
          language: voiceLanguageFor(request.locale, this.opts.language ?? "en-US"),
          loop: this.repeatCount,
        },
      ],
      ...(this.opts.eventUrl !== undefined ? { event_url: [this.opts.eventUrl] } : {}),
    });
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "voice_call") return channelMismatch(this.provider, request.channel);
    if (!E164_PATTERN.test(request.recipientAddress)) {
      return refusedBeforeSend(
        this.provider,
        RECIPIENT_NOT_E164_ERROR_CODE,
        `recipient address (${request.recipientAddress.length.toString()} chars) is not an E.164 telephone number`,
      );
    }
    const payload = this.buildPayload(request);
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const now = this.opts.clock?.() ?? new Date();
    const jwt = signVonageApplicationJwt({
      key: this.key,
      applicationId: this.opts.applicationId,
      now,
    });
    const response = await this.fetchImpl(
      `${this.opts.baseUrl ?? VONAGE_API_BASE_URL}${VONAGE_CALLS_PATH}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: payload,
      },
    );
    const parsed = safeJson(await response.text());
    if (!response.ok) {
      const classified = classifyProviderFailure("vonage_voice", response.status, null, {});
      return providerResult(this.provider, {
        ...classified,
        httpStatus: response.status,
        bytesSent,
        errorMessage:
          stringField(parsed, "title") ?? `Vonage responded ${response.status.toString()}`,
        retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, now),
      });
    }
    return providerResult(this.provider, {
      outcome: "delivered",
      providerMessageId: stringField(parsed, "uuid"),
      httpStatus: response.status,
      bytesSent,
    });
  }
}
