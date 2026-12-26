import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  isNativePushProvider,
  looksLikeApnsDeviceToken,
  looksLikeExpoPushToken,
  looksLikeFcmRegistrationToken,
  NATIVE_PUSH_PROVIDERS,
  type NativePushProvider,
} from "@crossengin/notification-providers";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import { selfGranted, type PreferenceSelfGrant } from "./preference-routes.js";
import {
  DeviceTokenContended,
  type DeviceTokenRecord,
  type DeviceTokenTakeoverPreparer,
  type OwnDeviceTokenStore,
} from "./device-token-store.js";

/**
 * A signed-in phone app registers the device token its platform push service gave it, and removes it
 * at sign-out (ADR-0624). The shape is the Web Push device routes' (ADR-0579), for the same reasons:
 *
 * - **The subject is the credential.** No id in a path, a body naming one is refused, and a
 *   credential that names nobody (a bare api-key, an agent) is 403 `not_a_person`.
 * - **The grant is the preferences routes' own**, because the device list sits on the page that sets
 *   the preferences.
 * - **Registering is recorded before it lands, and removing after.** A token widens where notices go
 *   — security alerts included, which no preference switches off — so an unrecordable registration
 *   is refused (503). Removing narrows delivery and is never refused for an audit outage.
 * - **The token never reaches the audit row or a response.** It addresses one device; the row says
 *   which provider it is for, and a listing shows its last six characters so a person can tell two
 *   phones apart.
 *
 * - **A token another person in the company holds moves to the caller, and that person is told**
 *   (ADR-0633): `onTakenOver` records an in-app notice, and its email copy (ADR-0641), to the previous
 *   holder inside the move's own transaction. The caller's answer is `refreshed` either way, so nothing about the other person
 *   reaches them.
 * - **A device is removed by its token (a phone app signing out) or by the id its listing shows (the
 *   console's device list, ADR-0633)**, never by both in one request.
 *
 * A token is accepted only for the provider this deployment sends push through: one provider per
 * channel (ADR-0605), so a token for another would be a row nothing ever reads. Removing works
 * whatever is configured now, so an app signed in before the provider changed can still sign out.
 */

export const DEVICE_REGISTERED_OPERATION = "account.device_registered";
export const DEVICE_REMOVED_OPERATION = "account.device_removed";

const SUBJECT_BODY_KEYS = ["userId", "user_id", "tenantId", "tenant_id", "subject"] as const;

export interface DeviceTokenAuditEvent {
  readonly operation: typeof DEVICE_REGISTERED_OPERATION | typeof DEVICE_REMOVED_OPERATION;
  readonly tenantId: string;
  readonly userId: string;
  readonly roles: readonly string[];
  /** The provider — never the token, which addresses one device. */
  readonly provider: NativePushProvider;
  readonly at: string;
}

/** What the test route sends: the provider's fixed notice to every device of one person. */
export type DeviceTestSender = (
  tenantId: string,
  userId: string,
  locale: string | null,
) => Promise<{
  readonly devices: number;
  readonly delivered: number;
  readonly gone: number;
  readonly failed: number;
}>;

export interface DeviceTokenRoutesContext {
  readonly store: OwnDeviceTokenStore;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  readonly allowedRoles: PreferenceSelfGrant;
  /**
   * The native push provider this deployment sends `push_mobile` through over the token table, or
   * null when it sends none (Web Push, or no push at all) — which makes the read route answer
   * `configured: null` and registration refuse with `push_provider_not_served`.
   */
  readonly provider: NativePushProvider | null;
  /** The person's account status; a suspended or retired account does not add a destination. */
  readonly userStatus: (userId: string) => Promise<string | null>;
  /** Required: adding a destination must be recordable before it lands. */
  readonly audit: (event: DeviceTokenAuditEvent) => Promise<void>;
  readonly testSend: DeviceTestSender | null;
  /**
   * Tells the previous holder when a registration moves a token from them (ADR-0633). Required, so a
   * wiring that forgets it is a compile error; `null` is the stated claim that this deployment has no
   * notification store to tell them through. A preparer (ADR-0641): asked for each registration before
   * the store's transaction opens, so the email copy's language is read off the pool there.
   */
  readonly onTakenOver: DeviceTokenTakeoverPreparer | null;
  readonly clock?: () => Date;
}

/** Fresh attempts at a registration that raced removals of its token, the first included. */
export const DEVICE_REGISTER_ATTEMPTS = 3;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The longest token accepted, matching the column's CHECK. */
export const MAX_DEVICE_TOKEN_LENGTH = 4096;
export const MAX_DEVICE_LABEL_LENGTH = 120;
/** One test push per person per this many milliseconds, as for Web Push. */
export const DEVICE_TEST_INTERVAL_MS = 30_000;

/** Each provider's own shape test, so a token for one cannot be stored under another. */
const TOKEN_SHAPE: Readonly<Record<NativePushProvider, (token: string) => boolean>> = {
  apns: looksLikeApnsDeviceToken,
  expo: looksLikeExpoPushToken,
  fcm: looksLikeFcmRegistrationToken,
};

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function rolesOf(
  ctx: DeviceTokenRoutesContext,
  principal: ResolvedPrincipal | null,
): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

function personOf(
  ctx: DeviceTokenRoutesContext,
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
      detail: `a ${principal.principalKind} credential has no device of its own to notify`,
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

function unavailable(): HandlerOutput {
  return json(503, {
    error: "account_unavailable",
    detail: "your notification settings could not be read just now",
  });
}

function notServed(ctx: DeviceTokenRoutesContext, asked: string | null): HandlerOutput {
  return json(409, {
    error: "push_provider_not_served",
    detail:
      ctx.provider === null
        ? "this server does not send notifications to phone apps (NOTIFICATION_PUSH_PROVIDER names no APNs, Expo or FCM)"
        : `this server sends phone notifications through ${ctx.provider}, so a ${asked ?? "different"} token would reach nothing`,
  });
}

export type DeviceTokenBodyDecision =
  | {
      readonly kind: "ok";
      readonly provider: NativePushProvider;
      readonly token: string;
      readonly label: string | null;
    }
  | { readonly kind: "invalid"; readonly refusal: HandlerOutput };

/**
 * `{provider, token, label?}`. The token is checked against its own provider's shape, and never
 * echoed into a refusal: its length is said instead.
 */
export function decideDeviceTokenBody(
  body: Record<string, unknown> | null,
): DeviceTokenBodyDecision {
  if (body === null) {
    return {
      kind: "invalid",
      refusal: json(400, { error: "invalid_request", detail: "a JSON body is required" }),
    };
  }
  const provider = body["provider"];
  const token = body["token"];
  const label = body["label"];
  if (typeof provider !== "string" || !isNativePushProvider(provider)) {
    return {
      kind: "invalid",
      refusal: json(400, {
        error: "invalid_request",
        detail: `provider must be one of ${NATIVE_PUSH_PROVIDERS.join(", ")}`,
      }),
    };
  }
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_DEVICE_TOKEN_LENGTH) {
    return {
      kind: "invalid",
      refusal: json(400, {
        error: "invalid_request",
        detail: `token must be a string of 1 to ${MAX_DEVICE_TOKEN_LENGTH.toString()} characters`,
      }),
    };
  }
  if (!TOKEN_SHAPE[provider](token)) {
    return {
      kind: "invalid",
      refusal: json(400, {
        error: "device_token_invalid",
        detail: `the token (${token.length.toString()} characters) is not shaped like a ${provider} device token`,
      }),
    };
  }
  if (label !== undefined && label !== null) {
    if (
      typeof label !== "string" ||
      label.trim().length === 0 ||
      label.length > MAX_DEVICE_LABEL_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(label)
    ) {
      return {
        kind: "invalid",
        refusal: json(400, {
          error: "invalid_request",
          detail: `label must be 1 to ${MAX_DEVICE_LABEL_LENGTH.toString()} printable characters`,
        }),
      };
    }
  }
  return {
    kind: "ok",
    provider,
    token,
    label: typeof label === "string" ? label.trim() : null,
  };
}

/** What a listing says about one device: never the token, only its last six characters. */
function deviceView(record: DeviceTokenRecord): Record<string, unknown> {
  return {
    id: record.id,
    provider: record.provider,
    label: record.label,
    tokenEnding: record.token.slice(-6),
    registeredAt: record.createdAt,
    refreshedAt: record.updatedAt,
  };
}

function buildReadHandler(ctx: DeviceTokenRoutesContext): Handler {
  return async ({ principal }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (ctx.provider === null) return json(200, { configured: null, devices: [] });
    try {
      const devices = await ctx.store.listFor(person.tenantId, person.userId, ctx.provider);
      return json(200, { configured: ctx.provider, devices: devices.map(deviceView) });
    } catch {
      return unavailable();
    }
  };
}

function buildRegisterHandler(ctx: DeviceTokenRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (parsedBody !== null) {
      const refused = refuseSubjectKeys(parsedBody);
      if (refused !== null) return refused;
    }
    const decided = decideDeviceTokenBody(parsedBody);
    if (decided.kind === "invalid") return decided.refusal;
    if (ctx.provider === null || decided.provider !== ctx.provider) {
      return notServed(ctx, decided.provider);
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
        operation: DEVICE_REGISTERED_OPERATION,
        tenantId: person.tenantId,
        userId: person.userId,
        roles: rolesOf(ctx, principal),
        provider: decided.provider,
        at: (ctx.clock ?? ((): Date => new Date()))().toISOString(),
      });
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail: "notifications cannot be turned on while the change cannot be recorded",
      });
    }
    try {
      // Prepared before the store's transaction: the hook reads nothing on the pool once inside it.
      const onTakenOver =
        ctx.onTakenOver === null ? undefined : await ctx.onTakenOver(person.tenantId);
      // A registration that raced concurrent removals of its token is tried again in a fresh
      // transaction (ADR-0641), and answered by name if it still cannot settle: the store was not
      // down, so a 503 would send the app to retry for the wrong reason.
      for (let attempt = 1; ; attempt += 1) {
        try {
          const result = await ctx.store.register(
            person.tenantId,
            person.userId,
            { provider: decided.provider, token: decided.token, label: decided.label },
            onTakenOver,
          );
          return json(200, { outcome: result.outcome, evicted: result.evicted });
        } catch (err) {
          if (!(err instanceof DeviceTokenContended)) throw err;
          if (attempt >= DEVICE_REGISTER_ATTEMPTS) {
            return json(409, {
              error: "device_token_contended",
              detail:
                "this phone's token was being removed while it was registered; register it again",
            });
          }
        }
      }
    } catch {
      return unavailable();
    }
  };
}

function buildRemoveHandler(ctx: DeviceTokenRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (parsedBody === null)
      return json(400, { error: "invalid_request", detail: "a JSON body is required" });
    const refused = refuseSubjectKeys(parsedBody);
    if (refused !== null) return refused;
    const id = parsedBody["id"];
    const provider = parsedBody["provider"];
    const token = parsedBody["token"];
    let removedProvider: NativePushProvider | null;
    if (id !== undefined) {
      if (provider !== undefined || token !== undefined) {
        return json(400, {
          error: "invalid_request",
          detail: "name a device by its id or by its provider and token, not both",
        });
      }
      if (typeof id !== "string" || !UUID_RE.test(id)) {
        return json(400, {
          error: "invalid_request",
          detail: "id must be a device id from the listing",
        });
      }
      try {
        removedProvider = await ctx.store.removeById(
          person.tenantId,
          person.userId,
          id.toLowerCase(),
        );
      } catch {
        return unavailable();
      }
    } else {
      if (typeof provider !== "string" || !isNativePushProvider(provider)) {
        return json(400, {
          error: "invalid_request",
          detail: `provider must be one of ${NATIVE_PUSH_PROVIDERS.join(", ")}`,
        });
      }
      if (
        typeof token !== "string" ||
        token.length === 0 ||
        token.length > MAX_DEVICE_TOKEN_LENGTH
      ) {
        return json(400, { error: "invalid_request", detail: "token is required" });
      }
      try {
        removedProvider = (await ctx.store.remove(person.tenantId, person.userId, provider, token))
          ? provider
          : null;
      } catch {
        return unavailable();
      }
    }
    if (removedProvider !== null) {
      await ctx
        .audit({
          operation: DEVICE_REMOVED_OPERATION,
          tenantId: person.tenantId,
          userId: person.userId,
          roles: rolesOf(ctx, principal),
          provider: removedProvider,
          at: (ctx.clock ?? ((): Date => new Date()))().toISOString(),
        })
        .catch(() => undefined);
    }
    return json(200, { outcome: removedProvider !== null ? "removed" : "absent" });
  };
}

function buildTestHandler(ctx: DeviceTokenRoutesContext): Handler {
  const lastTest = new Map<string, number>();
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    if (ctx.provider === null || ctx.testSend === null) return notServed(ctx, null);
    const now = (ctx.clock ?? ((): Date => new Date()))().getTime();
    const key = `${person.tenantId}:${person.userId}`;
    const last = lastTest.get(key);
    if (last !== undefined && now - last < DEVICE_TEST_INTERVAL_MS) {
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
      return json(200, await ctx.testSend(person.tenantId, person.userId, locale));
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
    // Registering is an upsert on the token and removing is idempotent, so a retry answers the same;
    // the test send is not idempotent, and its own interval bounds a retry storm.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/** The four device routes. Refuses to build with no auditor, for the class comment's reason. */
export function buildDeviceTokenRoutes(
  ctx: DeviceTokenRoutesContext,
): readonly ExtraGatewayRoute[] {
  if (typeof ctx.audit !== "function") {
    throw new Error(
      "the device token routes require an auditor: adding a destination must be recordable",
    );
  }
  return [
    {
      route: route("account.devices.read", "GET", ["v1", "account", "devices"]),
      handler: buildReadHandler(ctx),
    },
    {
      route: route("account.devices.register", "PUT", ["v1", "account", "devices"]),
      handler: buildRegisterHandler(ctx),
    },
    {
      route: route("account.devices.remove", "POST", ["v1", "account", "devices", "remove"]),
      handler: buildRemoveHandler(ctx),
    },
    {
      route: route("account.devices.test", "POST", ["v1", "account", "devices", "test"]),
      handler: buildTestHandler(ctx),
    },
  ];
}
