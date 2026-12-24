import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";

import { truncateErrorMessage } from "./email-ses.js";

/*
 * The Web Push protocol (RFC 8030), message encryption (RFC 8291, the `aes128gcm` content coding of
 * RFC 8188) and VAPID (RFC 8292), over `node:crypto` and an injected `fetch` (ADR-0579).
 *
 * Why this exists beside `push-fcm.ts`: FCM HTTP v1 addresses a *device registration token* minted
 * by an app with the Firebase SDK, and a Firebase project behind it. The console is an installable
 * web app (ADR-0552), and a browser hands a web app a `PushSubscription` instead — an endpoint URL on
 * the browser vendor's push service, a P-256 public key and a 16-byte authentication secret. A
 * message to it is encrypted end to end to that key, so the push service carries ciphertext it cannot
 * read, and it is authorised by a JWT this deployment signs with its own VAPID key: no third-party
 * account, no SDK and no dependency.
 *
 * What this module does not decide: who is subscribed, where subscriptions are stored, which
 * endpoints are acceptable and what the message says. Those are the application's; this is the
 * protocol.
 */

/** Uncompressed P-256 point: 0x04 || X || Y. */
export const P256_PUBLIC_KEY_BYTES = 65;
/** RFC 8291 §3.2: the authentication secret is 16 octets. */
export const WEB_PUSH_AUTH_SECRET_BYTES = 16;
const P256_PRIVATE_KEY_BYTES = 32;
const SALT_BYTES = 16;
const CEK_BYTES = 16;
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
/**
 * The record size written into the header. RFC 8291 §4 sends a single record; 4096 is what every
 * push service accepts and the largest body they take, so the single record always fits under it.
 */
export const WEB_PUSH_RECORD_SIZE = 4096;
/**
 * The largest plaintext one record can carry: the record size less the padding delimiter (1) and the
 * GCM tag (16). A push service refuses a body over 4096 bytes, and the header (86 bytes) counts, so
 * the effective limit is a little lower; `encryptWebPushPayload` refuses past `MAX_WEB_PUSH_PLAINTEXT`.
 */
export const MAX_WEB_PUSH_PLAINTEXT = WEB_PUSH_RECORD_SIZE - 86 - 1 - GCM_TAG_BYTES;

// ── base64url ─────────────────────────────────────────────────────────────────────────────────────

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

/**
 * Decodes base64url, accepting the standard alphabet and padding too, because a browser's
 * `PushSubscription.toJSON()` is base64url while `getKey()` handed through `btoa` is not. Answers
 * `null` for anything that is not base64 at all, rather than letting Node's lenient decoder skip
 * characters.
 */
export function decodeBase64Url(value: string): Buffer | null {
  const normalised = value.trim().replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  if (!BASE64URL_RE.test(normalised) || normalised.length % 4 === 1) return null;
  return Buffer.from(normalised, "base64url");
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

// ── VAPID keys ────────────────────────────────────────────────────────────────────────────────────

export interface VapidKeys {
  /** The raw public key, base64url — what a browser's `applicationServerKey` is set to. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

export type VapidKeyRefusal = "not_base64url" | "wrong_length" | "not_on_curve";

export class VapidKeyRefused extends Error {
  readonly reason: VapidKeyRefusal;
  constructor(reason: VapidKeyRefusal, message: string) {
    super(message);
    this.name = "VapidKeyRefused";
    this.reason = reason;
  }
}

/**
 * The deployment's VAPID key pair from **one** value: the 32-byte P-256 private scalar, base64url
 * (the JWK `d`). The public half is derived, never configured beside it — a pair stated twice can be
 * stated inconsistently, and a browser subscribed under one public key while the server signs with
 * another gets a 403 on every message with nothing at boot saying why (ADR-0358's rule, one key
 * over). No error message here contains key material.
 */
export function vapidKeysFromPrivateKey(encoded: string): VapidKeys {
  const d = decodeBase64Url(encoded);
  if (d === null)
    throw new VapidKeyRefused("not_base64url", "the VAPID private key is not base64url");
  if (d.length !== P256_PRIVATE_KEY_BYTES) {
    throw new VapidKeyRefused(
      "wrong_length",
      `the VAPID private key must be a 32-byte P-256 scalar (a JWK "d"), got ${d.length.toString()} bytes`,
    );
  }
  let publicPoint: Buffer;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    publicPoint = ecdh.getPublicKey();
  } catch {
    throw new VapidKeyRefused(
      "not_on_curve",
      "the VAPID private key is not a valid P-256 private key",
    );
  }
  const privateKey = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: encodeBase64Url(d),
      x: encodeBase64Url(publicPoint.subarray(1, 33)),
      y: encodeBase64Url(publicPoint.subarray(33, 65)),
    },
    format: "jwk",
  });
  return { publicKey: encodeBase64Url(publicPoint), privateKey };
}

/** RFC 8292 §2: `sub` is a contact for the push service operator — `mailto:` or an `https:` URL. */
export function isVapidSubject(value: string): boolean {
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/** The push service's origin, which is the JWT's audience (RFC 8292 §2). */
export function pushServiceOrigin(endpoint: string): string {
  return new URL(endpoint).origin;
}

/**
 * Twelve hours, inside RFC 8292's 24-hour ceiling with room for a skewed clock at either end. A token
 * is minted per message, so nothing here is cached and a rotated key takes effect on the next one.
 */
export const VAPID_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;

/** A compact ES256 JWT for one push service origin, signed in JOSE (r‖s) form. */
export function signVapidJwt(input: {
  readonly keys: VapidKeys;
  readonly audience: string;
  readonly subject: string;
  readonly now: Date;
}): string {
  const header = encodeBase64Url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(input.now.getTime() / 1000) + VAPID_TOKEN_LIFETIME_SECONDS;
  const claims = encodeBase64Url(
    Buffer.from(JSON.stringify({ aud: input.audience, exp, sub: input.subject })),
  );
  const signingInput = `${header}.${claims}`;
  const signature = cryptoSign("sha256", Buffer.from(signingInput), {
    key: input.keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${encodeBase64Url(signature)}`;
}

/** RFC 8292 §3: the `vapid` authentication scheme, carrying the token and the public key. */
export function vapidAuthorization(jwt: string, publicKey: string): string {
  return `vapid t=${jwt}, k=${publicKey}`;
}

// ── RFC 8291 message encryption ───────────────────────────────────────────────────────────────────

/** A browser's subscription keys, as decoded bytes. */
export interface WebPushRecipientKeys {
  /** `p256dh`: the user agent's P-256 public key, uncompressed (65 bytes). */
  readonly uaPublic: Uint8Array;
  /** `auth`: the 16-byte authentication secret. */
  readonly authSecret: Uint8Array;
}

/**
 * Decodes and checks a subscription's two keys; `null` when either is malformed or the public key is
 * not a point on P-256 (computing an ECDH secret against it is the check, so a key that would make
 * every message fail is refused when it is offered rather than when the first notice is sent).
 */
export function decodeWebPushKeys(p256dh: string, auth: string): WebPushRecipientKeys | null {
  const uaPublic = decodeBase64Url(p256dh);
  const authSecret = decodeBase64Url(auth);
  if (uaPublic === null || authSecret === null) return null;
  if (uaPublic.length !== P256_PUBLIC_KEY_BYTES || uaPublic[0] !== 0x04) return null;
  if (authSecret.length !== WEB_PUSH_AUTH_SECRET_BYTES) return null;
  try {
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(uaPublic);
  } catch {
    return null;
  }
  return { uaPublic, authSecret };
}

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** HKDF-Expand for one block (L ≤ 32): HMAC(PRK, info ‖ 0x01), truncated. */
function expandOne(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  return hmac(prk, Buffer.concat([info, Buffer.from([0x01])])).subarray(0, length);
}

export interface WebPushEncryptionInput {
  readonly plaintext: Uint8Array;
  readonly recipient: WebPushRecipientKeys;
  /**
   * The application server's ephemeral private key (32 bytes) and the salt (16 bytes). Both are
   * random per message and exist as parameters only so RFC 8291's Appendix A vector can be
   * reproduced byte for byte; a production caller passes neither.
   */
  readonly ephemeralPrivateKey?: Uint8Array;
  readonly salt?: Uint8Array;
}

export class WebPushPayloadTooLarge extends Error {
  constructor(bytes: number) {
    super(
      `a Web Push payload may be at most ${MAX_WEB_PUSH_PLAINTEXT.toString()} bytes, got ${bytes.toString()}`,
    );
    this.name = "WebPushPayloadTooLarge";
  }
}

/**
 * The `aes128gcm` body for one message: `salt(16) ‖ rs(4, big-endian) ‖ idlen(1) ‖ as_public(65) ‖
 * AES-128-GCM(plaintext ‖ 0x02) ‖ tag(16)`.
 *
 * The derivation is RFC 8291 §3.3–3.4 exactly: the ECDH secret between a fresh ephemeral key and the
 * browser's key is combined with the browser's authentication secret (`PRK_key = HMAC(auth, ecdh)`,
 * `IKM = HKDF-Expand(PRK_key, "WebPush: info" ‖ 0 ‖ ua_public ‖ as_public)`), and the content key and
 * nonce come from RFC 8188 over a random salt. One record, delimited by 0x02 and unpadded — the
 * payload is a fixed notice whose length says nothing, so padding would hide nothing.
 */
export function encryptWebPushPayload(input: WebPushEncryptionInput): Uint8Array {
  if (input.plaintext.length > MAX_WEB_PUSH_PLAINTEXT) {
    throw new WebPushPayloadTooLarge(input.plaintext.length);
  }
  const ecdh = createECDH("prime256v1");
  if (input.ephemeralPrivateKey !== undefined) ecdh.setPrivateKey(input.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(input.recipient.uaPublic);
  const salt = input.salt !== undefined ? Buffer.from(input.salt) : randomBytes(SALT_BYTES);
  if (salt.length !== SALT_BYTES) throw new Error("a Web Push salt is 16 bytes");

  const prkKey = hmac(input.recipient.authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "latin1"),
    input.recipient.uaPublic,
    asPublic,
  ]);
  const ikm = expandOne(prkKey, keyInfo, 32);
  const prk = hmac(salt, ikm);
  const cek = expandOne(prk, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), CEK_BYTES);
  const nonce = expandOne(prk, Buffer.from("Content-Encoding: nonce\0", "latin1"), NONCE_BYTES);

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const sealed = Buffer.concat([
    cipher.update(Buffer.concat([input.plaintext, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const header = Buffer.alloc(SALT_BYTES + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(WEB_PUSH_RECORD_SIZE, SALT_BYTES);
  header.writeUInt8(asPublic.length, SALT_BYTES + 4);
  return Buffer.concat([header, asPublic, sealed]);
}

// ── Sending ───────────────────────────────────────────────────────────────────────────────────────

/** RFC 8030 §5.3. */
export const WEB_PUSH_URGENCIES = ["very-low", "low", "normal", "high"] as const;
export type WebPushUrgency = (typeof WEB_PUSH_URGENCIES)[number];

/**
 * The fetch this module needs: a binary body, a status and the `Location` header (the push service's
 * message id, RFC 8030 §5). The global `fetch` satisfies it.
 */
export type WebPushFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: Uint8Array;
    signal?: AbortSignal;
    redirect?: "manual" | "error" | "follow";
  },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

export interface WebPushSubscriptionTarget {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/**
 * What one message to one subscription came to. `gone` is the push service saying this subscription
 * will never receive another message (404, 410), which is the one answer that means "delete it".
 */
export type WebPushSendOutcome =
  | { readonly kind: "delivered"; readonly status: number; readonly messageId: string | null }
  | { readonly kind: "gone"; readonly status: number }
  | {
      readonly kind: "rejected";
      readonly status: number | null;
      readonly code: WebPushRejection;
      readonly message: string;
    }
  | {
      readonly kind: "retryable";
      readonly status: number | null;
      readonly code: WebPushRetryable;
      readonly message: string;
    };

/**
 * Permanent for this message: a malformed request, a payload the service refuses, keys the
 * subscription cannot be encrypted to, or a VAPID token the service does not accept — the last is
 * what a subscription made under an earlier VAPID key answers, and it is not `gone`, because the same
 * answer for every subscription would mean the deployment's key changed, and deleting every
 * subscription over our own misconfiguration would be the wrong remedy.
 */
export type WebPushRejection =
  | "web_push_bad_request"
  | "web_push_payload_too_large"
  | "web_push_unauthorized"
  | "web_push_keys_invalid"
  | "web_push_unexpected_status";

export type WebPushRetryable =
  | "web_push_rate_limited"
  | "web_push_server_error"
  | "web_push_network_error";

/** The status classification, which is the whole of RFC 8030's error vocabulary that matters here. */
export function classifyWebPushStatus(
  status: number,
): "delivered" | "gone" | WebPushRejection | Exclude<WebPushRetryable, "web_push_network_error"> {
  if (status >= 200 && status < 300) return "delivered";
  if (status === 404 || status === 410) return "gone";
  if (status === 413) return "web_push_payload_too_large";
  if (status === 401 || status === 403) return "web_push_unauthorized";
  if (status === 429) return "web_push_rate_limited";
  if (status >= 500) return "web_push_server_error";
  if (status === 400) return "web_push_bad_request";
  return "web_push_unexpected_status";
}

export interface WebPushClientOptions {
  readonly keys: VapidKeys;
  readonly subject: string;
  readonly fetchImpl?: WebPushFetch;
  readonly clock?: () => Date;
  readonly timeoutMs?: number;
}

export const DEFAULT_WEB_PUSH_TIMEOUT_MS = 10_000;
/** A day: a notice older than that on a phone is stale, and the inbox still has it. */
export const DEFAULT_WEB_PUSH_TTL_SECONDS = 24 * 60 * 60;

export class WebPushClient {
  private readonly keys: VapidKeys;
  private readonly subject: string;
  private readonly fetchImpl: WebPushFetch;
  private readonly clock: () => Date;
  private readonly timeoutMs: number;

  constructor(opts: WebPushClientOptions) {
    if (!isVapidSubject(opts.subject)) {
      throw new Error("the VAPID subject must be a mailto: address or an https: URL");
    }
    this.keys = opts.keys;
    this.subject = opts.subject;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as WebPushFetch);
    this.clock = opts.clock ?? ((): Date => new Date());
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WEB_PUSH_TIMEOUT_MS;
  }

  get publicKey(): string {
    return this.keys.publicKey;
  }

  /**
   * Encrypts and posts one message. Never throws for anything the network or the push service does;
   * a thrown error here is a programming error. Redirects are refused rather than followed: a push
   * service answers a message itself, and following a 3xx would post the VAPID token elsewhere.
   */
  async send(
    target: WebPushSubscriptionTarget,
    plaintext: Uint8Array,
    opts: { readonly ttlSeconds?: number; readonly urgency?: WebPushUrgency } = {},
  ): Promise<WebPushSendOutcome> {
    const keys = decodeWebPushKeys(target.p256dh, target.auth);
    if (keys === null) {
      return {
        kind: "rejected",
        status: null,
        code: "web_push_keys_invalid",
        message: "the subscription's keys are not a P-256 public key and a 16-byte secret",
      };
    }
    let body: Uint8Array;
    let audience: string;
    try {
      body = encryptWebPushPayload({ plaintext, recipient: keys });
      audience = pushServiceOrigin(target.endpoint);
    } catch (err) {
      return {
        kind: "rejected",
        status: null,
        code:
          err instanceof WebPushPayloadTooLarge
            ? "web_push_payload_too_large"
            : "web_push_keys_invalid",
        message: truncateErrorMessage(err instanceof Error ? err.message : String(err)),
      };
    }
    const jwt = signVapidJwt({
      keys: this.keys,
      audience,
      subject: this.subject,
      now: this.clock(),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(target.endpoint, {
        method: "POST",
        headers: {
          authorization: vapidAuthorization(jwt, this.keys.publicKey),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(Math.max(0, Math.floor(opts.ttlSeconds ?? DEFAULT_WEB_PUSH_TTL_SECONDS))),
          urgency: opts.urgency ?? "normal",
        },
        body,
        signal: controller.signal,
        redirect: "manual",
      });
      const verdict = classifyWebPushStatus(response.status);
      if (verdict === "delivered") {
        return {
          kind: "delivered",
          status: response.status,
          messageId: response.headers.get("location"),
        };
      }
      if (verdict === "gone") return { kind: "gone", status: response.status };
      if (verdict === "web_push_rate_limited" || verdict === "web_push_server_error") {
        return {
          kind: "retryable",
          status: response.status,
          code: verdict,
          message: `the push service answered ${response.status.toString()}`,
        };
      }
      return {
        kind: "rejected",
        status: response.status,
        code: verdict,
        message: `the push service answered ${response.status.toString()}`,
      };
    } catch (err) {
      return {
        kind: "retryable",
        status: null,
        code: "web_push_network_error",
        message: truncateErrorMessage(
          controller.signal.aborted
            ? `no answer from the push service within ${this.timeoutMs.toString()} ms`
            : err instanceof Error
              ? err.message
              : String(err),
        ),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ── Push service endpoints ────────────────────────────────────────────────────────────────────────

/**
 * The push services browsers use today. An endpoint is a URL the *browser* hands us, so without a
 * fence a subscription is a way to make this server POST to any address a signed-in person names;
 * the push services are a short, stable list, so the fence is an allow-list rather than an
 * address check: Chrome, Edge-on-Android, Opera, Brave and Samsung Internet use FCM, Firefox uses
 * Mozilla's autopush, Edge on Windows uses WNS, and Safari (macOS 13+, iOS/iPadOS 16.4+ installed)
 * uses Apple's.
 */
export const KNOWN_PUSH_SERVICE_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
];
export const KNOWN_PUSH_SERVICE_SUFFIXES: readonly string[] = [
  ".push.services.mozilla.com",
  ".notify.windows.com",
  ".push.apple.com",
];

export type PushEndpointCheck =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly reason: string };

/**
 * Whether an endpoint names a known push service over https, with no credentials, no port other than
 * 443 and no fragment. `allowLoopback` (development only) admits `http://` and `https://` endpoints
 * on `127.0.0.1`, `::1` and `localhost`, so a local stand-in can play a push service.
 */
export function checkPushEndpoint(
  raw: string,
  opts: { readonly allowLoopback: boolean },
): PushEndpointCheck {
  if (raw.length === 0 || raw.length > 2048) {
    return { ok: false, reason: "an endpoint is 1 to 2048 characters" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "the endpoint is not a URL" };
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    return { ok: false, reason: "an endpoint carries no credentials and no fragment" };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (loopback) {
    return opts.allowLoopback && (url.protocol === "http:" || url.protocol === "https:")
      ? { ok: true, url }
      : { ok: false, reason: "a loopback endpoint is accepted only in development" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only https endpoints are accepted" };
  if (url.port !== "" && url.port !== "443") {
    return { ok: false, reason: "a push service is reached on the https port" };
  }
  const known =
    KNOWN_PUSH_SERVICE_HOSTS.includes(host) ||
    KNOWN_PUSH_SERVICE_SUFFIXES.some(
      (suffix) => host.endsWith(suffix) && host.length > suffix.length,
    );
  return known
    ? { ok: true, url }
    : { ok: false, reason: `${host} is not a push service this server sends to` };
}

// ── The receiving side ────────────────────────────────────────────────────────────────────────────

/**
 * Decrypts an `aes128gcm` Web Push body with the subscription's private key — the browser's half of
 * RFC 8291. Nothing in the server calls it; it is here so a test, or a local stand-in playing a push
 * service, proves a payload by opening it rather than by comparing it to the encryptor's own output.
 * Answers `null` for any body it cannot open.
 */
export function decryptWebPushPayload(input: {
  readonly body: Uint8Array;
  /** The browser's P-256 private scalar (32 bytes). */
  readonly uaPrivateKey: Uint8Array;
  readonly authSecret: Uint8Array;
}): Uint8Array | null {
  try {
    const body = Buffer.from(input.body);
    const salt = body.subarray(0, SALT_BYTES);
    const rs = body.readUInt32BE(SALT_BYTES);
    const idlen = body.readUInt8(SALT_BYTES + 4);
    const keyStart = SALT_BYTES + 5;
    const asPublic = body.subarray(keyStart, keyStart + idlen);
    const record = body.subarray(keyStart + idlen);
    if (record.length > rs || record.length < GCM_TAG_BYTES + 1) return null;
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(input.uaPrivateKey);
    const uaPublic = ecdh.getPublicKey();
    const ecdhSecret = ecdh.computeSecret(asPublic);
    const prkKey = hmac(input.authSecret, ecdhSecret);
    const ikm = expandOne(
      prkKey,
      Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic]),
      32,
    );
    const prk = hmac(salt, ikm);
    const cek = expandOne(prk, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), CEK_BYTES);
    const nonce = expandOne(prk, Buffer.from("Content-Encoding: nonce\0", "latin1"), NONCE_BYTES);
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(record.subarray(record.length - GCM_TAG_BYTES));
    const padded = Buffer.concat([
      decipher.update(record.subarray(0, record.length - GCM_TAG_BYTES)),
      decipher.final(),
    ]);
    // Strip the padding: trailing zeros, then the last-record delimiter 0x02.
    let end = padded.length - 1;
    while (end >= 0 && padded[end] === 0x00) end -= 1;
    if (end < 0 || padded[end] !== 0x02) return null;
    return padded.subarray(0, end);
  } catch {
    return null;
  }
}
