import { createPrivateKey, createSign, randomUUID, type KeyObject } from "node:crypto";
import { connect as http2Connect, type ClientHttp2Session } from "node:http2";

import type { NotificationChannel, ProviderKind } from "@crossengin/notifications";

import type { ChannelSender, SendRequest, SendResult } from "./email-ses.js";
import {
  channelMismatch,
  classifyProviderFailure,
  deliveryRetryAfterMs,
  providerResult,
  recordField,
  refusedBeforeSend,
  safeJson,
  stringField,
  type ProviderCodeSets,
  type ProviderFetchLike,
} from "./provider-http.js";
import {
  DEFAULT_PUSH_NOTICE,
  defaultPushComposer,
  noticeForLocale,
  PUSH_PAYLOAD_REFUSED_ERROR_CODE,
  PUSH_RECIPIENT_REFUSED_ERROR_CODE,
  pushPayloadViolations,
  type ComposedPush,
  type PushComposer,
  type PushNotice,
} from "./push-fcm.js";

/*
 * Two mobile push providers beside FCM (ADR-0605): Apple Push Notification service (token-based
 * authentication over HTTP/2) and Expo's push service. Both send exactly what FCM sends — a notice
 * from the deployment's declared catalog plus request identifiers — and both run the same
 * `pushPayloadViolations` check before anything leaves the process (ADR-0310: nothing in a push
 * payload may vary with the notification's content).
 *
 * Like FCM, each sends to one device token per call. The server wraps whichever of the three is
 * chosen in a fan-out over a person's registered tokens (`meta.notification_device_tokens`,
 * ADR-0624), which is what reaches a person.
 */

/**
 * The push providers that address a phone app by a device token the app registered (ADR-0624), as
 * opposed to Web Push, which addresses a browser by its subscription. These are the values
 * `meta.notification_device_tokens.provider` admits, and each one's sender classifies a token the
 * service no longer knows as `bounced_hard` (APNs `Unregistered`, Expo `DeviceNotRegistered`, FCM
 * `UNREGISTERED`/`NOT_FOUND`), which is what lets the drain delete it.
 */
export const NATIVE_PUSH_PROVIDERS = ["apns", "expo", "fcm"] as const;
export type NativePushProvider = (typeof NATIVE_PUSH_PROVIDERS)[number];

export function isNativePushProvider(value: string): value is NativePushProvider {
  return (NATIVE_PUSH_PROVIDERS as readonly string[]).includes(value);
}

interface PushCatalogOptions {
  readonly notices?: readonly PushNotice[];
  readonly noticeLocales?: readonly string[];
  readonly compose?: PushComposer;
}

class PushCatalog {
  readonly notices: readonly PushNotice[];
  private readonly locales: readonly string[];
  private readonly compose: PushComposer;

  constructor(label: string, opts: PushCatalogOptions) {
    const notices = opts.notices ?? [DEFAULT_PUSH_NOTICE];
    if (notices.length === 0) throw new Error(`${label}: notices must not be empty`);
    for (const n of notices) {
      if (n.title.length === 0 || n.body.length === 0)
        throw new Error(`${label}: every notice needs a title and a body`);
    }
    if (opts.noticeLocales !== undefined && opts.noticeLocales.length !== notices.length) {
      throw new Error(`${label}: noticeLocales must have one entry per notice`);
    }
    this.notices = notices;
    this.locales = opts.noticeLocales ?? [];
    this.compose = opts.compose ?? defaultPushComposer;
  }

  composeFor(request: SendRequest): ComposedPush {
    return this.compose(request, noticeForLocale(this.notices, request.locale, this.locales));
  }

  violations(request: SendRequest, composed: ComposedPush, bytes: number): readonly string[] {
    return pushPayloadViolations({
      composed,
      notices: this.notices,
      request,
      serializedBytes: bytes,
    });
  }
}

function refusedRecipient(provider: ProviderKind, address: string, what: string): SendResult {
  // A device token in an error message is a device token in the audit table; the length is not.
  return refusedBeforeSend(
    provider,
    PUSH_RECIPIENT_REFUSED_ERROR_CODE,
    `recipient address (${address.length.toString()} chars) is not shaped like ${what}`,
  );
}

// ---------------------------------------------------------------------------
// APNs — token-based authentication, HTTP/2
// ---------------------------------------------------------------------------

/*
 *   POST https://api.push.apple.com/3/device/{deviceToken}         (sandbox: api.sandbox.push.apple.com)
 *   authorization: bearer <ES256 JWT {iss: teamId, iat} with kid = keyId>, apns-topic: <bundle id>,
 *   apns-push-type: alert, apns-priority: 10
 * HTTP/2 only — APNs refuses HTTP/1.1 — which is why this provider has its own transport seam
 * instead of `fetch`. The JWT is signed with the `.p8` key Apple issues (P-256), in the raw
 * `r || s` form JOSE requires, and reused for 50 minutes: Apple refuses a token older than an hour
 * and throttles one refreshed more than every 20 minutes (`TooManyProviderTokenUpdates`).
 *
 * Classification: `410 Unregistered` is the one permanent-recipient verdict. `BadDeviceToken` is
 * *not* — a sandbox token sent to production (or the reverse) answers it for every device, so
 * calling it a hard bounce would bounce a whole deployment over one environment variable; it is
 * `dropped`, terminal for the attempt with nothing suppressed. `DeviceTokenNotForTopic` and the
 * provider-token reasons are our configuration.
 */

export const APNS_PRODUCTION_ORIGIN = "https://api.push.apple.com";
export const APNS_SANDBOX_ORIGIN = "https://api.sandbox.push.apple.com";
export const APNS_TOKEN_LIFETIME_MS = 50 * 60 * 1000;

export const APNS_CODE_SETS: ProviderCodeSets = {
  permanentRecipient: ["Unregistered"],
  configuration: [
    "InvalidProviderToken",
    "ExpiredProviderToken",
    "MissingProviderToken",
    "TopicDisallowed",
    "BadTopic",
    "MissingTopic",
    "DeviceTokenNotForTopic",
    "BadCertificate",
    "BadCertificateEnvironment",
    "Forbidden",
  ],
  throttle: ["TooManyRequests", "TooManyProviderTokenUpdates"],
};

export interface ApnsHttpRequest {
  readonly origin: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface ApnsHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type ApnsTransport = (request: ApnsHttpRequest) => Promise<ApnsHttpResponse>;

/** A device token is hex; Apple says not to assume its length, so only a floor and a ceiling. */
export function looksLikeApnsDeviceToken(address: string): boolean {
  return /^[0-9a-fA-F]{64,200}$/.test(address);
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export function signApnsProviderToken(input: {
  readonly key: KeyObject;
  readonly keyId: string;
  readonly teamId: string;
  readonly issuedAt: Date;
}): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: input.keyId }));
  const claims = base64url(
    JSON.stringify({ iss: input.teamId, iat: Math.floor(input.issuedAt.getTime() / 1000) }),
  );
  const signer = createSign("SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign({ key: input.key, dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${base64url(signature)}`;
}

/**
 * One HTTP/2 session per origin, opened lazily and replaced when it closes or errors. A stream that
 * fails rejects its own request; the drain records `failed` / `sender_threw` and retries.
 */
export function http2ApnsTransport(
  opts: { readonly timeoutMs?: number; readonly ca?: string } = {},
): ApnsTransport {
  const sessions = new Map<string, ClientHttp2Session>();
  const sessionFor = (origin: string): ClientHttp2Session => {
    const existing = sessions.get(origin);
    if (existing !== undefined && !existing.closed && !existing.destroyed) return existing;
    const session = http2Connect(origin, opts.ca !== undefined ? { ca: opts.ca } : {});
    const forget = (): void => {
      if (sessions.get(origin) === session) sessions.delete(origin);
    };
    session.on("close", forget);
    session.on("error", forget);
    session.on("goaway", forget);
    // An idle session must not keep the process alive at shutdown.
    session.unref();
    sessions.set(origin, session);
    return session;
  };
  return (request) =>
    new Promise((resolve, reject) => {
      const session = sessionFor(request.origin);
      const stream = session.request({
        ":method": "POST",
        ":path": request.path,
        ...request.headers,
      });
      stream.setTimeout(opts.timeoutMs ?? 15_000, () => {
        stream.close();
        reject(new Error("APNs request timed out"));
      });
      let status = 0;
      const headers: Record<string, string> = {};
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on("response", (h) => {
        status = Number(h[":status"] ?? 0);
        for (const [k, v] of Object.entries(h)) {
          if (!k.startsWith(":") && v !== undefined)
            headers[k] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      });
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 64 * 1024) chunks.push(chunk);
      });
      stream.on("end", () =>
        resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
      stream.on("error", reject);
      stream.end(request.body);
    });
}

export interface ApnsPushSenderOptions extends PushCatalogOptions {
  readonly teamId: string;
  readonly keyId: string;
  /** The `.p8` private key, PEM. */
  readonly privateKeyPem: string;
  /** The app's bundle id, sent as `apns-topic`. */
  readonly topic: string;
  readonly environment?: "production" | "sandbox";
  readonly transport?: ApnsTransport;
  readonly origin?: string;
  readonly clock?: () => Date;
}

export class ApnsPushSender implements ChannelSender {
  readonly channel: NotificationChannel = "push_mobile";
  readonly provider: ProviderKind = "apns";
  private readonly catalog: PushCatalog;
  private readonly key: KeyObject;
  private readonly teamId: string;
  private readonly keyId: string;
  private readonly topic: string;
  private readonly origin: string;
  private readonly transport: ApnsTransport;
  private readonly clock: () => Date;
  private token: { readonly value: string; readonly issuedAt: number } | null = null;

  constructor(opts: ApnsPushSenderOptions) {
    if (!/^[A-Z0-9]{10}$/.test(opts.teamId))
      throw new Error("ApnsPushSender: teamId must be the 10-character Apple team id");
    if (!/^[A-Z0-9]{10}$/.test(opts.keyId))
      throw new Error("ApnsPushSender: keyId must be the 10-character key id");
    if (!/^[A-Za-z0-9.-]{3,155}$/.test(opts.topic))
      throw new Error("ApnsPushSender: topic must be the app's bundle id");
    let key: KeyObject;
    try {
      key = createPrivateKey(opts.privateKeyPem);
    } catch {
      // The key itself is never echoed into the reason.
      throw new Error("ApnsPushSender: privateKeyPem is not a readable private key");
    }
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error(
        "ApnsPushSender: privateKeyPem must be the P-256 (.p8) key Apple issues for APNs",
      );
    }
    this.catalog = new PushCatalog("ApnsPushSender", opts);
    this.key = key;
    this.teamId = opts.teamId;
    this.keyId = opts.keyId;
    this.topic = opts.topic;
    this.origin =
      opts.origin ??
      (opts.environment === "sandbox" ? APNS_SANDBOX_ORIGIN : APNS_PRODUCTION_ORIGIN);
    this.transport = opts.transport ?? http2ApnsTransport();
    this.clock = opts.clock ?? ((): Date => new Date());
  }

  private providerToken(now: Date): string {
    if (this.token !== null && now.getTime() - this.token.issuedAt < APNS_TOKEN_LIFETIME_MS)
      return this.token.value;
    const value = signApnsProviderToken({
      key: this.key,
      keyId: this.keyId,
      teamId: this.teamId,
      issuedAt: now,
    });
    this.token = { value, issuedAt: now.getTime() };
    return value;
  }

  buildPayload(composed: ComposedPush): string {
    return JSON.stringify({
      aps: { alert: { title: composed.notice.title, body: composed.notice.body } },
      ...composed.data,
    });
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "push_mobile") return channelMismatch(this.provider, request.channel);
    if (!looksLikeApnsDeviceToken(request.recipientAddress)) {
      return refusedRecipient(this.provider, request.recipientAddress, "an APNs device token");
    }
    const composed = this.catalog.composeFor(request);
    const payload = this.buildPayload(composed);
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const violations = this.catalog.violations(request, composed, bytesSent);
    if (violations.length > 0) {
      return refusedBeforeSend(
        this.provider,
        PUSH_PAYLOAD_REFUSED_ERROR_CODE,
        `composed push payload is not reference-only: ${violations.join(", ")}`,
      );
    }
    const now = this.clock();
    const response = await this.transport({
      origin: this.origin,
      path: `/3/device/${request.recipientAddress.toLowerCase()}`,
      headers: {
        authorization: `bearer ${this.providerToken(now)}`,
        "apns-topic": this.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-id": randomUUID(),
        "content-type": "application/json",
      },
      body: payload,
    });
    if (response.status === 200) {
      return providerResult(this.provider, {
        outcome: "delivered",
        providerMessageId: response.headers["apns-id"] ?? null,
        httpStatus: 200,
        bytesSent,
      });
    }
    const reason = stringField(safeJson(response.body), "reason");
    if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") this.token = null;
    const classified = classifyProviderFailure("apns", response.status, reason, APNS_CODE_SETS);
    return providerResult(this.provider, {
      ...classified,
      httpStatus: response.status,
      bytesSent,
      errorMessage: reason ?? `APNs responded ${response.status.toString()}`,
      retryAfterMs: deliveryRetryAfterMs(
        {
          headers: { get: (n: string): string | null => response.headers[n.toLowerCase()] ?? null },
        },
        classified.outcome,
        now,
      ),
    });
  }
}

// ---------------------------------------------------------------------------
// Expo — push service
// ---------------------------------------------------------------------------

/*
 *   POST https://exp.host/--/api/v2/push/send       [Authorization: Bearer <access token>]
 * One message in, one ticket out: `{"data":{"status":"ok","id":"…"}}` or
 * `{"data":{"status":"error","message","details":{"error":"DeviceNotRegistered"}}}`, with a 200 either
 * way; request-level failures are `{"errors":[{"code","message"}]}`. `DeviceNotRegistered` is the
 * permanent-recipient verdict; `InvalidCredentials` and `MismatchSenderId` are our configuration.
 * The ticket id is a receipt id: whether the platform push service delivered it is a second lookup
 * (`getReceipts`) this provider does not make, so `delivered` means accepted, as for every provider.
 */

export const EXPO_API_BASE_URL = "https://exp.host";
export const EXPO_SEND_PATH = "/--/api/v2/push/send";

export const EXPO_CODE_SETS: ProviderCodeSets = {
  permanentRecipient: ["DeviceNotRegistered"],
  configuration: [
    "InvalidCredentials",
    "MismatchSenderId",
    "UNAUTHORIZED",
    "PUSH_TOO_MANY_EXPERIENCE_IDS",
  ],
  throttle: ["MessageRateExceeded", "TOO_MANY_REQUESTS"],
};

export function looksLikeExpoPushToken(address: string): boolean {
  return /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/.test(address);
}

export interface ExpoPushSenderOptions extends PushCatalogOptions {
  /** An Expo access token, when the project has enhanced push security on. */
  readonly accessToken?: string;
  readonly fetchImpl?: ProviderFetchLike;
  readonly baseUrl?: string;
  readonly clock?: () => Date;
}

export class ExpoPushSender implements ChannelSender {
  readonly channel: NotificationChannel = "push_mobile";
  readonly provider: ProviderKind = "expo";
  private readonly catalog: PushCatalog;
  private readonly accessToken: string | null;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly baseUrl: string;
  private readonly clock: () => Date;

  constructor(opts: ExpoPushSenderOptions) {
    if (opts.accessToken !== undefined && !/^[A-Za-z0-9_-]{20,200}$/.test(opts.accessToken)) {
      throw new Error("ExpoPushSender: accessToken is not an Expo access token");
    }
    this.catalog = new PushCatalog("ExpoPushSender", opts);
    this.accessToken = opts.accessToken ?? null;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.baseUrl = opts.baseUrl ?? EXPO_API_BASE_URL;
    this.clock = opts.clock ?? ((): Date => new Date());
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "push_mobile") return channelMismatch(this.provider, request.channel);
    if (!looksLikeExpoPushToken(request.recipientAddress)) {
      return refusedRecipient(this.provider, request.recipientAddress, "an Expo push token");
    }
    const composed = this.catalog.composeFor(request);
    const payload = JSON.stringify({
      to: request.recipientAddress,
      title: composed.notice.title,
      body: composed.notice.body,
      data: composed.data,
      priority: "high",
    });
    const bytesSent = Buffer.byteLength(payload, "utf8");
    const violations = this.catalog.violations(request, composed, bytesSent);
    if (violations.length > 0) {
      return refusedBeforeSend(
        this.provider,
        PUSH_PAYLOAD_REFUSED_ERROR_CODE,
        `composed push payload is not reference-only: ${violations.join(", ")}`,
      );
    }
    const response = await this.fetchImpl(`${this.baseUrl}${EXPO_SEND_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(this.accessToken !== null ? { authorization: `Bearer ${this.accessToken}` } : {}),
      },
      body: payload,
    });
    const now = this.clock();
    const parsed = safeJson(await response.text());
    const errors = parsed?.["errors"];
    if (!response.ok || Array.isArray(errors)) {
      const first =
        Array.isArray(errors) && typeof errors[0] === "object" && errors[0] !== null
          ? (errors[0] as Record<string, unknown>)
          : null;
      const classified = classifyProviderFailure(
        "expo",
        response.ok ? 400 : response.status,
        stringField(first, "code"),
        EXPO_CODE_SETS,
      );
      return providerResult(this.provider, {
        ...classified,
        httpStatus: response.status,
        bytesSent,
        // The code and never Expo's prose, which quotes the push token back.
        errorMessage: stringField(first, "code") ?? `Expo responded ${response.status.toString()}`,
        retryAfterMs: deliveryRetryAfterMs(response, classified.outcome, now),
      });
    }
    const ticket = recordField(parsed, "data");
    if (stringField(ticket, "status") !== "ok") {
      const detail = stringField(recordField(ticket, "details"), "error");
      const classified = classifyProviderFailure("expo", 400, detail, EXPO_CODE_SETS);
      return providerResult(this.provider, {
        ...classified,
        httpStatus: response.status,
        bytesSent,
        errorMessage: detail ?? "Expo returned a ticket that is not ok",
      });
    }
    return providerResult(this.provider, {
      outcome: "delivered",
      providerMessageId: stringField(ticket, "id"),
      httpStatus: response.status,
      bytesSent,
    });
  }
}
