import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import { PHONE_E164_RE, type UserRecord } from "./platform-users.js";
import { selfGranted, type PreferenceSelfGrant } from "./preference-routes.js";

/**
 * A person sets or clears their own phone number (ADR-0569).
 *
 * `meta.users.phone_e164` is the one place an SMS or a call can be addressed, and until this route
 * only an operator provisioning the person could write it — so a person who wanted their alerts by
 * text had to ask somebody to re-provision them, and nobody could. The shape is the preferences
 * routes' and `POST /v1/account/password`'s:
 *
 * - **The subject is the credential.** No id in the path, and a body naming one is refused rather
 *   than ignored (ADR-0331). A credential that names nobody — a bare api-key's `service_account`, an
 *   agent — is refused, because `principalId` is then a placeholder or an agent id and the write would
 *   land on a row that is not theirs or on none.
 * - **The grant is the preferences routes' own**, because the number is only ever read to deliver a
 *   notification, and the page that sets it is the page that sets the preferences. Two grants for one
 *   page would let a person reach half of it.
 * - **Setting a number is recorded before it lands, and clearing one after.** The asymmetry is
 *   ADR-0302's consent rule read for a destination: a number *widens* where notices go, including
 *   security alerts, which no preference can switch off — so a session that is not the person's own
 *   could redirect them, and an unrecordable redirection is refused (503). Clearing narrows delivery;
 *   refusing it because the audit log is down would keep texting somebody who asked to stop.
 * - **The number itself never reaches the audit row.** `meta.audit_log` outlives an Article 17
 *   erasure (it is a platform record), and a phone number is a direct identifier of a natural person,
 *   so the row says *that* it changed and whether one was held before, and nothing about the digits.
 *
 * Nothing verifies the number. There is no confirmation text, because confirming needs the SMS
 * delivery this number enables; the page says so, and an unverified number receiving somebody's
 * alerts after a typo is the open question this records rather than hides.
 */

export const PHONE_SET_OPERATION = "account.phone_set";
export const PHONE_CLEARED_OPERATION = "account.phone_cleared";

/** Body keys that would name a subject. Present ⇒ 400, as on the preference routes. */
const SUBJECT_BODY_KEYS = ["userId", "user_id", "tenantId", "tenant_id", "subject"] as const;

/** What the phone routes read and write. `PostgresUserStore` satisfies it. */
export interface AccountPhoneStore {
  getById(id: string): Promise<UserRecord | null>;
  setPhoneIfUnchanged(
    id: string,
    expected: string | null,
    next: string | null,
  ): Promise<UserRecord | null>;
}

export interface AccountPhoneAuditEvent {
  readonly operation: typeof PHONE_SET_OPERATION | typeof PHONE_CLEARED_OPERATION;
  /** The caller's own tenant, from their own token, where that tenant's auditor can read it. */
  readonly tenantId: string | null;
  readonly userId: string;
  readonly roles: readonly string[];
  /** Whether a number was on record before this change; never the number. */
  readonly hadNumber: boolean;
  readonly at: string;
}

export interface AccountPhoneRoutesContext {
  readonly store: AccountPhoneStore;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The preference routes' own self-service grant. */
  readonly allowedRoles: PreferenceSelfGrant;
  /** Required: a destination change must be recordable before it lands. */
  readonly audit: (event: AccountPhoneAuditEvent) => Promise<void>;
  readonly clock?: () => Date;
}

/**
 * The number as a person typed it, folded to E.164, or `null` when it cannot be one.
 *
 * Spaces, hyphens, dots and brackets are what people put between digit groups, and a leading `00`
 * is the international prefix most of the world dials, so both are accepted and folded. Anything
 * else — a letter, an extension, a national number with no country code — is refused rather than
 * guessed at, because a guessed country code sends somebody's alerts to a stranger.
 */
export function normalizePhoneInput(raw: string): string | null {
  const compact = raw.trim().replace(/[\s\-.()]/g, "");
  const international = compact.startsWith("00") ? `+${compact.slice(2)}` : compact;
  return PHONE_E164_RE.test(international) ? international : null;
}

export type PhoneBodyDecision =
  | { readonly kind: "ok"; readonly phoneE164: string | null; readonly expected: string | null }
  | { readonly kind: "invalid"; readonly code: "invalid_request" | "phone_number_invalid"; readonly detail: string };

/**
 * `{phoneE164: string | null, expected: string | null}`.
 *
 * `expected` is **required**, and it is the number the person was shown: the write is conditional on
 * it, so two tabs cannot have the stale one silently undo the other, and a number nobody looked at is
 * never replaced. `null` for either means "no number" — clearing, or replacing nothing.
 */
export function decidePhoneBody(body: Record<string, unknown> | null): PhoneBodyDecision {
  if (body === null) {
    return { kind: "invalid", code: "invalid_request", detail: "a JSON body is required" };
  }
  for (const key of SUBJECT_BODY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      return {
        kind: "invalid",
        code: "invalid_request",
        detail: `${key} is not accepted here; the subject is taken from the credential`,
      };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(body, "phoneE164")) {
    return { kind: "invalid", code: "invalid_request", detail: "phoneE164 is required (null clears it)" };
  }
  if (!Object.prototype.hasOwnProperty.call(body, "expected")) {
    return {
      kind: "invalid",
      code: "invalid_request",
      detail: "expected is required: the number you were shown, or null if you were shown none",
    };
  }
  const rawPhone = body["phoneE164"];
  const rawExpected = body["expected"];
  if (rawExpected !== null && typeof rawExpected !== "string") {
    return { kind: "invalid", code: "invalid_request", detail: "expected must be a string or null" };
  }
  if (rawPhone === null) return { kind: "ok", phoneE164: null, expected: rawExpected };
  if (typeof rawPhone !== "string") {
    return { kind: "invalid", code: "invalid_request", detail: "phoneE164 must be a string or null" };
  }
  const phoneE164 = normalizePhoneInput(rawPhone);
  if (phoneE164 === null) {
    return {
      kind: "invalid",
      code: "phone_number_invalid",
      detail:
        "a phone number must be in international form: + then the country code and number," +
        " 7 to 15 digits in all",
    };
  }
  return { kind: "ok", phoneE164, expected: rawExpected };
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function rolesOf(ctx: AccountPhoneRoutesContext, principal: ResolvedPrincipal | null): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

/** The person, from the credential, or the refusal. Checked in the order the preference routes use. */
function personOf(
  ctx: AccountPhoneRoutesContext,
  principal: ResolvedPrincipal | null,
): { readonly userId: string } | HandlerOutput {
  if (principal === null) {
    return json(401, { error: "authentication_required", detail: "sign in to change your phone number" });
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
      detail: `a ${principal.principalKind} credential has no phone number of its own`,
    });
  }
  return { userId: principal.principalId };
}

function view(user: UserRecord): Record<string, unknown> {
  return { phoneE164: user.phoneE164 };
}

function unavailable(): HandlerOutput {
  return json(503, { error: "account_unavailable", detail: "your account could not be read just now" });
}

function buildReadHandler(ctx: AccountPhoneRoutesContext): Handler {
  return async ({ principal }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    let user: UserRecord | null;
    try {
      user = await ctx.store.getById(person.userId);
    } catch {
      return unavailable();
    }
    if (user === null) {
      return json(404, { error: "user_unknown", detail: "this credential names a user that no longer exists" });
    }
    return json(200, view(user));
  };
}

function buildSetHandler(ctx: AccountPhoneRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    const decided = decidePhoneBody(parsedBody);
    if (decided.kind === "invalid") {
      if (decided.code === "phone_number_invalid") {
        return json(400, { error: "phone_number_invalid", detail: decided.detail });
      }
      return json(400, { error: "invalid_request", detail: decided.detail });
    }

    let current: UserRecord | null;
    try {
      current = await ctx.store.getById(person.userId);
    } catch {
      return unavailable();
    }
    if (current === null) {
      return json(404, { error: "user_unknown", detail: "this credential names a user that no longer exists" });
    }
    if (current.status !== "active") {
      // The standing check refuses a suspended person's session within its cache TTL; this is the
      // backstop for that window. Changing where alerts go is not something a suspended account does.
      return json(403, {
        error: "user_not_active",
        detail: `this account is ${current.status} and cannot change its own phone number`,
      });
    }
    if (current.phoneE164 !== decided.expected) {
      return json(409, {
        error: "phone_number_changed",
        detail: "the phone number on record is not the one you were shown; reload and try again",
        phoneE164: current.phoneE164,
      });
    }
    if (current.phoneE164 === decided.phoneE164) {
      // Nothing to write and nothing to record: the row already says this.
      return json(200, { ...view(current), outcome: "unchanged" });
    }

    const clearing = decided.phoneE164 === null;
    const event: AccountPhoneAuditEvent = {
      operation: clearing ? PHONE_CLEARED_OPERATION : PHONE_SET_OPERATION,
      tenantId: principal?.tenantId ?? null,
      userId: person.userId,
      roles: rolesOf(ctx, principal),
      hadNumber: current.phoneE164 !== null,
      at: (ctx.clock ?? ((): Date => new Date()))().toISOString(),
    };
    if (!clearing) {
      try {
        await ctx.audit(event);
      } catch {
        return json(503, {
          error: "audit_unavailable",
          detail: "a phone number cannot be set while the change cannot be recorded",
        });
      }
    }

    let written: UserRecord | null;
    try {
      written = await ctx.store.setPhoneIfUnchanged(person.userId, decided.expected, decided.phoneE164);
    } catch {
      return unavailable();
    }
    if (written === null) {
      // The premise failed between the read and the write: say which, from the row as it is now.
      const now = await ctx.store.getById(person.userId).catch(() => null);
      if (now === null) {
        return json(404, { error: "user_unknown", detail: "this credential names a user that no longer exists" });
      }
      if (now.status !== "active") {
        return json(403, {
          error: "user_not_active",
          detail: `this account is ${now.status} and cannot change its own phone number`,
        });
      }
      return json(409, {
        error: "phone_number_changed",
        detail: "the phone number on record is not the one you were shown; reload and try again",
        phoneE164: now.phoneE164,
      });
    }
    if (clearing) {
      // Best effort, after the write: the person asked to stop being texted, and that has happened.
      await ctx.audit(event).catch(() => undefined);
    }
    return json(200, { ...view(written), outcome: clearing ? "cleared" : "set" });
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
    // The write is conditional on `expected`, so a retry of one that landed answers 200 `unchanged`
    // when it asked for what is now stored, or 409 when it did not.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/** `GET` and `PUT /v1/account/phone`. Refuses to build with no auditor, for the class comment's reason. */
export function buildAccountPhoneRoutes(ctx: AccountPhoneRoutesContext): readonly ExtraGatewayRoute[] {
  if (typeof ctx.audit !== "function") {
    throw new Error("the phone route requires an auditor: a change of where alerts go must be recordable");
  }
  return [
    { route: route("account.phone.read", "GET", ["v1", "account", "phone"]), handler: buildReadHandler(ctx) },
    { route: route("account.phone.set", "PUT", ["v1", "account", "phone"]), handler: buildSetHandler(ctx) },
  ];
}
