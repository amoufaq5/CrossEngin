import {
  NOTIFICATION_UNSUBSCRIBE_DERIVATION_INFO,
  aeadOpen,
  aeadSeal,
  deriveNotificationUnsubscribeKey,
  type PepperRing,
} from "@crossengin/crypto";
import {
  CONTENT_CATEGORIES,
  NOTIFICATION_CHANNELS,
  isCategorySuppressible,
  type ContentCategory,
  type NotificationChannel,
} from "@crossengin/notifications";

import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import type {
  PreferenceSubject,
  PreferenceWrite,
  PreferenceWriteResult,
} from "./preference-store.js";

/*
 * RFC 8058 one-click unsubscribe (ADR-0572).
 *
 * ADR-0568 pointed a notice email's `List-Unsubscribe` at the console's notification settings — a
 * page behind a sign-in, which a mailbox provider cannot use and which bulk-sender rules now expect
 * to be one-click. So a suppressible notice email carries, per recipient, a link that opts **exactly
 * that person** out of **exactly that category on that channel**, with `List-Unsubscribe-Post:
 * List-Unsubscribe=One-Click`, and the provider POSTs to it with no account.
 *
 * The link is a capability, so its token is **sealed** (AES-256-GCM under a key derived from the
 * credential pepper) rather than signed in the clear: a URL a mailbox provider logs must name neither
 * the company nor the person. It names the pepper version it was sealed under, so a pepper rotation
 * that keeps the old version retired (ADR-0482) does not break a link in an email from last year. It
 * carries no expiry, because an opt-out is the person's to make for as long as the notices come, and
 * acting on it twice is acting on it once.
 *
 * What holding a link lets anyone do is turn one kind of notice off for one person on one channel —
 * which is what that person may do anyway, and which narrows delivery. So the endpoint answers the
 * same for every parseable request (a valid token, a forged one, a category that cannot be switched
 * off) and shows nothing about who it was for; only a valid token can reach the 503 for a write the
 * database refused, as with the careers withdrawal link (ADR-0570).
 */

/** The API path a one-click POST lands on, in front of the gateway. */
export const UNSUBSCRIBE_PATH = "/v1/public/notifications/unsubscribe";

/**
 * The console path the link in an email names. The console's handler forwards to `UNSUBSCRIBE_PATH`
 * — it is the one origin a deployment configures for links (`--console-url`) — and sends a person who
 * opens the link in a browser to a page that asks before acting, because RFC 8058 forbids acting on
 * a GET (a link scanner would otherwise unsubscribe everybody).
 */
export const CONSOLE_UNSUBSCRIBE_PATH = "/api/unsubscribe";

/** The one body RFC 8058 defines for the POST. */
export const ONE_CLICK_BODY = "List-Unsubscribe=One-Click";

const TOKEN = /^([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{40,400})$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PAYLOAD_TAG = "u1";
const MAX_BODY_BYTES = 4 * 1024;

export interface UnsubscribeTarget {
  readonly tenantId: string;
  readonly userId: string;
  readonly category: ContentCategory;
  readonly channel: NotificationChannel;
}

const AAD = new TextEncoder().encode(NOTIFICATION_UNSUBSCRIBE_DERIVATION_INFO);

function keyFor(pepper: string): Uint8Array {
  return deriveNotificationUnsubscribeKey(new TextEncoder().encode(pepper));
}

/**
 * `<pepper version>.<base64url sealed payload>` for one person, category and channel, or `null` for
 * a target no link may be made for — a category nobody may opt out of offers no opt-out (ADR-0568's
 * rule: a remedy that cannot work is worse than none).
 */
export function sealUnsubscribeToken(ring: PepperRing, target: UnsubscribeTarget): string | null {
  if (!isCategorySuppressible(target.category)) return null;
  if (!UUID_RE.test(target.tenantId) || !UUID_RE.test(target.userId)) return null;
  // Canonical JSON of an array (ADR-0346), led by a tag so a later payload shape is a new tag rather
  // than a reinterpretation of this one.
  const plaintext = new TextEncoder().encode(
    JSON.stringify([
      PAYLOAD_TAG,
      target.tenantId.toLowerCase(),
      target.userId.toLowerCase(),
      target.category,
      target.channel,
    ]),
  );
  const sealed = Buffer.from(aeadSeal(keyFor(ring.pepper), plaintext, AAD)).toString("base64url");
  return `${ring.version.toString()}.${sealed}`;
}

/** The target a token was sealed for, or `null` for anything that is not one. Never throws. */
export function openUnsubscribeToken(ring: PepperRing, token: string): UnsubscribeTarget | null {
  const m = TOKEN.exec(token);
  if (m === null) return null;
  const version = Number(m[1]);
  const pepper = version === ring.version ? ring.pepper : (ring.retired.get(version) ?? null);
  if (pepper === null) return null;
  let opened: Uint8Array | null;
  try {
    opened = aeadOpen(keyFor(pepper), Buffer.from(m[2] ?? "", "base64url"), AAD);
  } catch {
    return null;
  }
  if (opened === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(opened));
  } catch {
    return null;
  }
  if (!Array.isArray(payload) || payload.length !== 5 || payload[0] !== PAYLOAD_TAG) return null;
  const [, tenantId, userId, category, channel] = payload as readonly unknown[];
  if (typeof tenantId !== "string" || !UUID_RE.test(tenantId)) return null;
  if (typeof userId !== "string" || !UUID_RE.test(userId)) return null;
  if (typeof category !== "string" || !(CONTENT_CATEGORIES as readonly string[]).includes(category))
    return null;
  if (
    typeof channel !== "string" ||
    !(NOTIFICATION_CHANNELS as readonly string[]).includes(channel)
  )
    return null;
  return {
    tenantId,
    userId,
    category: category as ContentCategory,
    channel: channel as NotificationChannel,
  };
}

/** The absolute link an email's `List-Unsubscribe` names, on the console's origin. */
export function unsubscribeLink(consoleUrl: string, token: string): string {
  return `${consoleUrl.replace(/\/+$/, "")}${CONSOLE_UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}`;
}

/** What the endpoint writes through. `PostgresNotificationPreferenceStore` satisfies it. */
export interface UnsubscribePreferenceStore {
  put(subject: PreferenceSubject, write: PreferenceWrite): Promise<PreferenceWriteResult>;
}

export interface UnsubscribeAuditEvent {
  readonly tenantId: string;
  readonly userId: string;
  readonly category: ContentCategory;
  readonly channel: NotificationChannel;
  readonly at: string;
}

export interface UnsubscribeInterceptorContext {
  /** The credential pepper ring, or null — then nothing can be verified and every request is 503. */
  readonly ring: PepperRing | null;
  readonly store: UnsubscribePreferenceStore;
  /**
   * Records the opt-out after it lands, best-effort: it narrows delivery, so refusing it because the
   * audit log is down would keep mailing somebody who asked to stop (ADR-0569's clearing rule).
   */
  readonly audit?: (event: UnsubscribeAuditEvent) => Promise<void>;
  readonly onError?: (err: unknown) => void;
  readonly clock?: () => Date;
}

function respond(
  status: number,
  body: unknown,
  extra: Readonly<Record<string, string>> = {},
): RawHttpResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

const DONE = { status: "unsubscribed" } as const;

/** The `t` query value of an unsubscribe request, or null when the URL is not this endpoint's. */
export function unsubscribeTokenOf(url: string): { readonly token: string | null } | null {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://localhost");
  } catch {
    return null;
  }
  if (parsed.pathname !== UNSUBSCRIBE_PATH) return null;
  const token = parsed.searchParams.get("t");
  return { token: token === null || token.length === 0 ? null : token };
}

/** Whether a request names this endpoint, for the pre-auth limiter in front of it. */
export function isUnsubscribePath(url: string): boolean {
  return unsubscribeTokenOf(url) !== null;
}

/** Whether a body is RFC 8058's one-click body (form-encoded, so its key and value are matched decoded). */
export function isOneClickBody(body: Uint8Array | null): boolean {
  if (body === null || body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES) return false;
  const params = new URLSearchParams(new TextDecoder().decode(body));
  return params.get("List-Unsubscribe") === "One-Click";
}

/**
 * `POST /v1/public/notifications/unsubscribe?t=<token>` with the body `List-Unsubscribe=One-Click`.
 * Answers `null` for every other path, so the dispatch falls through to the gateway.
 */
export function buildUnsubscribeInterceptor(
  ctx: UnsubscribeInterceptorContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  const clock = ctx.clock ?? ((): Date => new Date());
  return async (raw, body) => {
    const route = unsubscribeTokenOf(raw.url);
    if (route === null) return null;
    if (raw.method.toUpperCase() !== "POST") {
      // RFC 8058 §3.2: a GET must not unsubscribe, or a link scanner would act for everybody.
      return respond(
        405,
        { error: "method_not_allowed", detail: "an unsubscribe is sent with POST" },
        { allow: "POST" },
      );
    }
    if (!isOneClickBody(body)) {
      return respond(400, {
        error: "invalid_request",
        detail: `the body must be ${ONE_CLICK_BODY}`,
      });
    }
    if (ctx.ring === null) {
      return respond(503, {
        error: "unsubscribe_unavailable",
        detail:
          "this server cannot check unsubscribe links; change your notification settings in the console",
      });
    }
    const target = route.token === null ? null : openUnsubscribeToken(ctx.ring, route.token);
    // The same answer for a forged token and for a category nobody may switch off: neither tells the
    // caller anything about whom the link was for.
    if (target === null || !isCategorySuppressible(target.category)) return respond(200, DONE);
    const at = clock().toISOString();
    try {
      await ctx.store.put(
        { tenantId: target.tenantId, userId: target.userId },
        {
          category: target.category,
          channel: target.channel,
          optedIn: false,
          // The person's own act, made through the link they were sent.
          source: "user_set",
          at,
          updatedBy: target.userId,
        },
      );
    } catch (err) {
      // A person who no longer exists cannot be mailed either: their opt-out has nothing to stop.
      if (isForeignKeyViolation(err)) return respond(200, DONE);
      ctx.onError?.(err);
      return respond(503, {
        error: "unsubscribe_unavailable",
        detail:
          "your request cannot be taken right now; try again later or change your notification settings in the console",
      });
    }
    if (ctx.audit !== undefined) {
      await ctx
        .audit({
          tenantId: target.tenantId,
          userId: target.userId,
          category: target.category,
          channel: target.channel,
          at,
        })
        .catch((err: unknown) => ctx.onError?.(err));
    }
    return respond(200, DONE);
  };
}

function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "23503";
}
