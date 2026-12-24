import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import { BUILTIN_NOTICE_LANGUAGES, type BuiltinNoticeLanguage } from "./builtin-notice-content.js";
import { selfGranted, type PreferenceSelfGrant } from "./preference-routes.js";

/**
 * A person's language for the emails and texts they are sent (ADR-0572).
 *
 * The console's language is a per-browser cookie (ADR-0532), which no server process can read when
 * it renders a notice minutes later, so every email and text went out in the tenant's language — an
 * Arabic-reading person in an English-speaking company was mailed in English whatever they chose in
 * the console. The console now writes the person's choice here when they change its language, and
 * the notice renderer reads it per recipient at send time.
 *
 * The shape is the phone route's: the subject is the credential, a body naming one is refused
 * (ADR-0331), a credential naming nobody is 403 `not_a_person`, and the grant is the preference
 * routes' own, because the setting is shown on the same page. **Not audited**: a language is neither
 * consent nor a destination — it changes which words a notice is in, not whether or where it goes —
 * and recording every console language switch would bury the rows an audit exists to surface.
 */

/** Body keys that would name a subject. Present ⇒ 400, as on the phone and preference routes. */
const SUBJECT_BODY_KEYS = ["userId", "user_id", "tenantId", "tenant_id", "subject"] as const;

/** What the language routes read and write. `PostgresUserStore` satisfies it. */
export interface AccountLanguageStore {
  preferredLocaleOf(id: string): Promise<string | null | undefined>;
  setPreferredLocale(id: string, preferredLocale: string | null): Promise<boolean>;
}

export interface AccountLanguageRoutesContext {
  readonly store: AccountLanguageStore;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The preference routes' own self-service grant. */
  readonly allowedRoles: PreferenceSelfGrant;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/**
 * `{locale: "en" | "ar" | null}`: one of the languages a notice is written in, or `null` to go back to
 * the tenant's. Any other tag is refused rather than stored, because a stored language a notice is
 * never written in would read as honoured while every message went out in English.
 */
export type LanguageBodyDecision =
  | { readonly kind: "ok"; readonly locale: BuiltinNoticeLanguage | null }
  | {
      readonly kind: "invalid";
      readonly code: "invalid_request" | "language_unsupported";
      readonly detail: string;
    };

export function decideLanguageBody(body: Record<string, unknown> | null): LanguageBodyDecision {
  if (body === null)
    return { kind: "invalid", code: "invalid_request", detail: "a JSON body is required" };
  for (const key of SUBJECT_BODY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      return {
        kind: "invalid",
        code: "invalid_request",
        detail: `${key} is not accepted here; the subject is taken from the credential`,
      };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(body, "locale")) {
    return {
      kind: "invalid",
      code: "invalid_request",
      detail: "locale is required (null returns to the workspace's language)",
    };
  }
  const raw = body["locale"];
  if (raw === null) return { kind: "ok", locale: null };
  if (typeof raw === "string" && (BUILTIN_NOTICE_LANGUAGES as readonly string[]).includes(raw)) {
    return { kind: "ok", locale: raw as BuiltinNoticeLanguage };
  }
  return {
    kind: "invalid",
    code: "language_unsupported",
    detail: `notices are written in ${BUILTIN_NOTICE_LANGUAGES.join(" and ")}; choose one of them or null`,
  };
}

function personOf(
  ctx: AccountLanguageRoutesContext,
  principal: ResolvedPrincipal | null,
): { readonly userId: string } | HandlerOutput {
  if (principal === null) {
    return json(401, {
      error: "authentication_required",
      detail: "sign in to change your language",
    });
  }
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  if (!selfGranted(ctx.allowedRoles, [primaryRole, ...(secondaryRoles ?? [])])) {
    return json(403, {
      error: "forbidden",
      detail: "notification settings are not granted to this role",
    });
  }
  if (principal.principalKind !== "user" || !UUID_RE.test(principal.principalId)) {
    return json(403, {
      error: "not_a_person",
      detail: `a ${principal.principalKind} credential has no language of its own`,
    });
  }
  return { userId: principal.principalId };
}

function unavailable(): HandlerOutput {
  return json(503, {
    error: "account_unavailable",
    detail: "your account could not be read just now",
  });
}

function buildReadHandler(ctx: AccountLanguageRoutesContext): Handler {
  return async ({ principal }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    let locale: string | null | undefined;
    try {
      locale = await ctx.store.preferredLocaleOf(person.userId);
    } catch {
      return unavailable();
    }
    if (locale === undefined) {
      return json(404, {
        error: "user_unknown",
        detail: "this credential names a user that no longer exists",
      });
    }
    return json(200, { locale, languages: BUILTIN_NOTICE_LANGUAGES });
  };
}

function buildSetHandler(ctx: AccountLanguageRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    const decided = decideLanguageBody(parsedBody);
    if (decided.kind === "invalid") {
      if (decided.code === "language_unsupported") {
        return json(400, { error: "language_unsupported", detail: decided.detail });
      }
      return json(400, { error: "invalid_request", detail: decided.detail });
    }
    let written: boolean;
    try {
      written = await ctx.store.setPreferredLocale(person.userId, decided.locale);
    } catch {
      return unavailable();
    }
    if (!written) {
      return json(403, {
        error: "user_not_active",
        detail: "this account is not active and cannot change its own language",
      });
    }
    return json(200, { locale: decided.locale, languages: BUILTIN_NOTICE_LANGUAGES });
  };
}

function route(operationId: string, method: RouteDefinition["method"]): RouteDefinition {
  const pathSegments: PathSegment[] = ["v1", "account", "language"].map((value) => ({
    kind: "literal",
    value,
  }));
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
    // Setting the same language twice stores the same value.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/** `GET` and `PUT /v1/account/language`. */
export function buildAccountLanguageRoutes(
  ctx: AccountLanguageRoutesContext,
): readonly ExtraGatewayRoute[] {
  return [
    { route: route("account.language.read", "GET"), handler: buildReadHandler(ctx) },
    { route: route("account.language.set", "PUT"), handler: buildSetHandler(ctx) },
  ];
}
