import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import { checkPushEndpoint, decodeWebPushKeys } from "@crossengin/notification-providers";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import { selfGranted, type PreferenceSelfGrant } from "./preference-routes.js";
import type { OwnPushSubscriptionStore } from "./push-subscription-store.js";

/**
 * A person turns push notifications on or off in the browser they are using (ADR-0579).
 *
 * The shape is `/v1/account/phone`'s (ADR-0569), and for the same reasons:
 *
 * - **The subject is the credential.** No id in a path, a body naming one is refused, and a credential
 *   that names nobody (a bare api-key, an agent) is 403 `not_a_person` — a service credential has no
 *   browser of its own to be interrupted on.
 * - **The grant is the preferences routes' own**, because the device toggle sits on the page that
 *   sets the preferences and two grants for one page would let a person reach half of it.
 * - **Turning a device on is recorded before it lands, and turning one off after.** A subscription
 *   widens where notices go — security alerts included, which no preference switches off — so a
 *   session that is not the person's own could add a browser it controls, and an unrecordable addition
 *   is refused (503). Removing one narrows delivery and is never refused for an audit outage.
 * - **The endpoint never reaches the audit row.** It identifies one browser; the row says which push
 *   service it is on (`fcm.googleapis.com`) and nothing else.
 *
 * What the routes cannot do is confirm that the browser making the request is the one that owns the
 * subscription: the browser hands the endpoint and keys over, and anybody holding a session could
 * hand over a different browser's. The consequence is bounded by the payload — every push says only
 * "you have a new notification" (`web-push-notice.ts`) — and by the limit per person.
 */

export const PUSH_SUBSCRIBED_OPERATION = "account.push_subscribed";
export const PUSH_UNSUBSCRIBED_OPERATION = "account.push_unsubscribed";

const SUBJECT_BODY_KEYS = ["userId", "user_id", "tenantId", "tenant_id", "subject"] as const;

export interface PushSubscriptionAuditEvent {
  readonly operation: typeof PUSH_SUBSCRIBED_OPERATION | typeof PUSH_UNSUBSCRIBED_OPERATION;
  readonly tenantId: string;
  readonly userId: string;
  readonly roles: readonly string[];
  /** The push service's host — never the endpoint, which identifies one browser. */
  readonly pushService: string;
  readonly at: string;
}

/** What the test route sends: the fixed notice to every browser of one person, outside the ledger. */
export type PushTestSender = (
  tenantId: string,
  userId: string,
  locale: string | null,
) => Promise<{
  readonly delivered: number;
  readonly gone: number;
  readonly failed: number;
  readonly devices: number;
}>;

export interface PushSubscriptionRoutesContext {
  readonly store: OwnPushSubscriptionStore;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The preference routes' own self-service grant. */
  readonly allowedRoles: PreferenceSelfGrant;
  /**
   * The deployment's VAPID public key (base64url) — what a browser subscribes with — or null when Web
   * Push is not configured, which makes the read route answer `configured: false` and the write
   * routes refuse with `web_push_not_configured`.
   */
  readonly applicationServerKey: string | null;
  readonly allowLoopbackEndpoints: boolean;
  /** The person's account status; a suspended or retired account does not add a destination. */
  readonly userStatus: (userId: string) => Promise<string | null>;
  /** Required: adding a destination must be recordable before it lands. */
  readonly audit: (event: PushSubscriptionAuditEvent) => Promise<void>;
  readonly testSend: PushTestSender | null;
  readonly clock?: () => Date;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** One test push per person per this many milliseconds: a test is for checking a device, not paging it. */
export const PUSH_TEST_INTERVAL_MS = 30_000;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function rolesOf(
  ctx: PushSubscriptionRoutesContext,
  principal: ResolvedPrincipal | null,
): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

function personOf(
  ctx: PushSubscriptionRoutesContext,
  principal: ResolvedPrincipal | null,
): { readonly userId: string; readonly tenantId: string } | HandlerOutput {
  if (principal === null) {
    return json(401, {
      error: "authentication_required",
      detail: "sign in to change notifications on this device",
    });
  }
  if (!selfGranted(ctx.allowedRoles, rolesOf(ctx, principal))) {
    return json(403, {
      error: "forbidden",
      detail: "notification settings are not granted to this role",
    });
  }
  if (principal.principalKind !== "user" || !UUID_RE.test(principal.principalId)) {
    return json(403, {
      error: "not_a_person",
      detail: `a ${principal.principalKind} credential has no browser of its own to notify`,
    });
  }
  if (principal.tenantId === null || !UUID_RE.test(principal.tenantId)) {
    return json(403, { error: "not_a_person", detail: "this credential names no workspace" });
  }
  return { userId: principal.principalId, tenantId: principal.tenantId };
}

function refuseSubjectKeys(body: Record<string, unknown>): HandlerOutput | null {
  for (const key of SUBJECT_BODY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      return json(400, {
        error: "invalid_request",
        detail: `${key} is not accepted here; the subject is taken from the credential`,
      });
    }
  }
  return null;
}

function notConfigured(): HandlerOutput {
  return json(409, {
    error: "web_push_not_configured",
    detail: "push notifications are not set up on this server (WEB_PUSH_VAPID_PRIVATE_KEY)",
  });
}

function unavailable(): HandlerOutput {
  return json(503, {
    error: "account_unavailable",
    detail: "your notification settings could not be read just now",
  });
}

/** The base64url form a key is stored in, whichever base64 alphabet and padding the browser used. */
function canonicalKey(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export type PushSubscriptionBodyDecision =
  | {
      readonly kind: "ok";
      readonly endpoint: string;
      readonly p256dh: string;
      readonly authSecret: string;
      readonly pushService: string;
    }
  | {
      readonly kind: "invalid";
      readonly code: "invalid_request" | "push_subscription_invalid" | "push_endpoint_refused";
      readonly detail: string;
    };

/**
 * `{endpoint, keys: {p256dh, auth}}` — `PushSubscription.toJSON()` exactly, so the console sends what
 * the browser gave it. `expirationTime` is accepted and ignored: browsers send `null`, and a
 * subscription that expires is reported gone by its push service, which removes it.
 */
export function decidePushSubscriptionBody(
  body: Record<string, unknown> | null,
  opts: { readonly allowLoopback: boolean },
): PushSubscriptionBodyDecision {
  if (body === null)
    return { kind: "invalid", code: "invalid_request", detail: "a JSON body is required" };
  const endpoint = body["endpoint"];
  const keys = body["keys"];
  if (
    typeof endpoint !== "string" ||
    typeof keys !== "object" ||
    keys === null ||
    Array.isArray(keys)
  ) {
    return {
      kind: "invalid",
      code: "invalid_request",
      detail: "endpoint and keys {p256dh, auth} are required",
    };
  }
  const p256dh = (keys as Record<string, unknown>)["p256dh"];
  const auth = (keys as Record<string, unknown>)["auth"];
  if (typeof p256dh !== "string" || typeof auth !== "string") {
    return {
      kind: "invalid",
      code: "invalid_request",
      detail: "keys.p256dh and keys.auth must be strings",
    };
  }
  const checked = checkPushEndpoint(endpoint, { allowLoopback: opts.allowLoopback });
  if (!checked.ok)
    return { kind: "invalid", code: "push_endpoint_refused", detail: checked.reason };
  const decoded = decodeWebPushKeys(p256dh, auth);
  if (decoded === null) {
    return {
      kind: "invalid",
      code: "push_subscription_invalid",
      detail: "keys.p256dh must be a P-256 public key and keys.auth a 16-byte secret, base64url",
    };
  }
  return {
    kind: "ok",
    endpoint,
    p256dh: canonicalKey(decoded.uaPublic),
    authSecret: canonicalKey(decoded.authSecret),
    pushService: checked.url.hostname,
  };
}

function buildReadHandler(ctx: PushSubscriptionRoutesContext): Handler {
  return async ({ principal }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    let subscriptions = 0;
    if (ctx.applicationServerKey !== null) {
      try {
        subscriptions = await ctx.store.countFor(person.tenantId, person.userId);
      } catch {
        return unavailable();
      }
    }
    return json(200, {
      configured: ctx.applicationServerKey !== null,
      applicationServerKey: ctx.applicationServerKey,
      subscriptions,
    });
  };
}

function buildSubscribeHandler(ctx: PushSubscriptionRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (ctx.applicationServerKey === null) return notConfigured();
    if (parsedBody !== null) {
      const refused = refuseSubjectKeys(parsedBody);
      if (refused !== null) return refused;
    }
    const decided = decidePushSubscriptionBody(parsedBody, {
      allowLoopback: ctx.allowLoopbackEndpoints,
    });
    if (decided.kind === "invalid") {
      if (decided.code === "push_endpoint_refused") {
        return json(400, { error: "push_endpoint_refused", detail: decided.detail });
      }
      if (decided.code === "push_subscription_invalid") {
        return json(400, { error: "push_subscription_invalid", detail: decided.detail });
      }
      return json(400, { error: "invalid_request", detail: decided.detail });
    }
    let status: string | null;
    try {
      status = await ctx.userStatus(person.userId);
    } catch {
      return unavailable();
    }
    if (status === null) {
      return json(404, {
        error: "user_unknown",
        detail: "this credential names a user that no longer exists",
      });
    }
    if (status !== "active") {
      return json(403, {
        error: "user_not_active",
        detail: `this account is ${status} and cannot turn notifications on`,
      });
    }
    try {
      await ctx.audit({
        operation: PUSH_SUBSCRIBED_OPERATION,
        tenantId: person.tenantId,
        userId: person.userId,
        roles: rolesOf(ctx, principal),
        pushService: decided.pushService,
        at: (ctx.clock ?? ((): Date => new Date()))().toISOString(),
      });
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail: "notifications cannot be turned on while the change cannot be recorded",
      });
    }
    try {
      const result = await ctx.store.subscribe(person.tenantId, person.userId, {
        endpoint: decided.endpoint,
        p256dh: decided.p256dh,
        authSecret: decided.authSecret,
      });
      return json(200, { outcome: result.outcome, evicted: result.evicted });
    } catch {
      return unavailable();
    }
  };
}

function buildUnsubscribeHandler(ctx: PushSubscriptionRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (parsedBody === null)
      return json(400, { error: "invalid_request", detail: "a JSON body is required" });
    const refused = refuseSubjectKeys(parsedBody);
    if (refused !== null) return refused;
    const endpoint = parsedBody["endpoint"];
    if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2048) {
      return json(400, { error: "invalid_request", detail: "endpoint is required" });
    }
    let removed: boolean;
    try {
      // Removing works whether or not Web Push is configured now: a browser subscribed before the key
      // was unset must still be able to say it no longer wants notices.
      removed = await ctx.store.unsubscribe(person.tenantId, person.userId, endpoint);
    } catch {
      return unavailable();
    }
    if (removed) {
      let host = "unknown";
      try {
        host = new URL(endpoint).hostname;
      } catch {
        host = "unknown";
      }
      await ctx
        .audit({
          operation: PUSH_UNSUBSCRIBED_OPERATION,
          tenantId: person.tenantId,
          userId: person.userId,
          roles: rolesOf(ctx, principal),
          pushService: host,
          at: (ctx.clock ?? ((): Date => new Date()))().toISOString(),
        })
        .catch(() => undefined);
    }
    return json(200, { outcome: removed ? "removed" : "absent" });
  };
}

function buildTestHandler(ctx: PushSubscriptionRoutesContext): Handler {
  const lastTest = new Map<string, number>();
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (ctx.applicationServerKey === null || ctx.testSend === null) return notConfigured();
    const now = (ctx.clock ?? ((): Date => new Date()))().getTime();
    const key = `${person.tenantId}:${person.userId}`;
    const last = lastTest.get(key);
    if (last !== undefined && now - last < PUSH_TEST_INTERVAL_MS) {
      return json(429, {
        error: "push_test_too_soon",
        detail:
          "a test notification was sent a moment ago; wait half a minute before sending another",
      });
    }
    lastTest.set(key, now);
    if (lastTest.size > 10_000) lastTest.clear();
    const locale =
      parsedBody !== null && typeof parsedBody["locale"] === "string" ? parsedBody["locale"] : null;
    try {
      const sent = await ctx.testSend(person.tenantId, person.userId, locale);
      return json(200, sent);
    } catch {
      return unavailable();
    }
  };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: readonly string[],
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((value) => ({ kind: "literal", value }));
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    // Subscribing is an upsert on the endpoint and removing is idempotent, so a retry answers the
    // same; the test send is not idempotent, and its own interval bounds a retry storm.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/** The four device routes. Refuses to build with no auditor, for the class comment's reason. */
export function buildPushSubscriptionRoutes(
  ctx: PushSubscriptionRoutesContext,
): readonly ExtraGatewayRoute[] {
  if (typeof ctx.audit !== "function") {
    throw new Error(
      "the push subscription routes require an auditor: adding a destination must be recordable",
    );
  }
  return [
    {
      route: route("account.push.read", "GET", ["v1", "account", "push"]),
      handler: buildReadHandler(ctx),
    },
    {
      route: route("account.push.subscribe", "PUT", ["v1", "account", "push", "subscription"]),
      handler: buildSubscribeHandler(ctx),
    },
    {
      route: route("account.push.unsubscribe", "POST", [
        "v1",
        "account",
        "push",
        "subscription",
        "remove",
      ]),
      handler: buildUnsubscribeHandler(ctx),
    },
    {
      route: route("account.push.test", "POST", ["v1", "account", "push", "test"]),
      handler: buildTestHandler(ctx),
    },
  ];
}
