import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import { randomUUID } from "node:crypto";

import type { PepperRing } from "@crossengin/crypto";

import { noticeLanguageOf, type BuiltinNoticeLanguage } from "./builtin-notice-content.js";
import { sendWithTimeout, type ChannelSender } from "./delivery-senders.js";
import {
  PHONE_CODE_TTL_MS,
  generatePhoneCode,
  hashPhoneCode,
  nextSendAllowedAt,
  normalizePhoneCode,
  pendingCodeFor,
  phoneCodeMatches,
  phoneConfirmed,
  type PhoneVerificationRecord,
} from "./phone-verification.js";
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
 * **A number is confirmed by a code before anything is texted to it** (ADR-0572). Setting a number
 * sends a six-digit code to it when this deployment has an SMS sender, and the number is addressed
 * by SMS and voice only once the code is typed back (`phone-verification.ts`); until then it is
 * stored and unconfirmed, and the page says so. With no SMS sender, or no credential pepper to hash
 * a code under, the number stays unconfirmed and the read route says which.
 */

export const PHONE_SET_OPERATION = "account.phone_set";
export const PHONE_CLEARED_OPERATION = "account.phone_cleared";
export const PHONE_CONFIRMED_OPERATION = "account.phone_confirmed";

/** The template id a confirmation text is sent under: never a dispatch, so never in the ledger. */
export const PHONE_CODE_TEMPLATE_ID = "platform.phone_confirmation_code";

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
  readonly operation:
    | typeof PHONE_SET_OPERATION
    | typeof PHONE_CLEARED_OPERATION
    | typeof PHONE_CONFIRMED_OPERATION;
  /** The caller's own tenant, from their own token, where that tenant's auditor can read it. */
  readonly tenantId: string | null;
  readonly userId: string;
  readonly roles: readonly string[];
  /** Whether a number was on record before this change; never the number. */
  readonly hadNumber: boolean;
  readonly at: string;
}

/** What confirming a number reads and writes. `PostgresPhoneVerificationStore` satisfies it. */
export interface PhoneVerificationStoreLike {
  get(userId: string): Promise<PhoneVerificationRecord | null>;
  recordCodeSent(input: {
    readonly userId: string;
    readonly phoneE164: string;
    readonly codeHash: string;
    readonly now: Date;
  }): Promise<PhoneVerificationRecord | null>;
  reserveAttempt(input: {
    readonly userId: string;
    readonly phoneE164: string;
    readonly now: Date;
  }): Promise<PhoneVerificationRecord | null>;
  confirm(input: {
    readonly userId: string;
    readonly phoneE164: string;
    readonly codeHash: string;
    readonly now: Date;
  }): Promise<PhoneVerificationRecord | null>;
}

/**
 * How a number is confirmed (ADR-0572). Required, and each part says which absence it is: a `null`
 * ring is a deployment with no credential pepper to hash a code under, and an `sms()` answering
 * `null` is one with no SMS sender — both leave a number unconfirmed and are said so on the read
 * route, rather than a missing part silently meaning "confirmed".
 */
export interface PhoneVerificationContext {
  readonly store: PhoneVerificationStoreLike;
  readonly ring: PepperRing | null;
  readonly sms: () => ChannelSender | null;
  /** The person's chosen language for the text, or null for English. */
  readonly localeOf: (userId: string) => Promise<string | null>;
  readonly sendTimeoutMs?: number;
}

export interface AccountPhoneRoutesContext {
  readonly store: AccountPhoneStore;
  readonly verification: PhoneVerificationContext;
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

/** Why a number cannot be confirmed on this deployment, or `available`. */
export type PhoneVerificationAvailability = "available" | "sms_not_configured" | "unavailable";

function availabilityOf(ctx: AccountPhoneRoutesContext): PhoneVerificationAvailability {
  if (ctx.verification.ring === null) return "unavailable";
  return ctx.verification.sms() === null ? "sms_not_configured" : "available";
}

function nowOf(ctx: AccountPhoneRoutesContext): Date {
  return (ctx.clock ?? ((): Date => new Date()))();
}

/** The number, whether it is confirmed, and whether a code is waiting — never the code. */
function view(
  ctx: AccountPhoneRoutesContext,
  user: UserRecord,
  record: PhoneVerificationRecord | null,
): Record<string, unknown> {
  return {
    phoneE164: user.phoneE164,
    confirmed: phoneConfirmed(record, user.phoneE164),
    pendingCode: pendingCodeFor(record, user.phoneE164, nowOf(ctx)),
    verification: availabilityOf(ctx),
  };
}

function unavailable(): HandlerOutput {
  return json(503, { error: "account_unavailable", detail: "your account could not be read just now" });
}

function buildReadHandler(ctx: AccountPhoneRoutesContext): Handler {
  return async ({ principal }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    let user: UserRecord | null;
    let record: PhoneVerificationRecord | null;
    try {
      user = await ctx.store.getById(person.userId);
      record = user === null ? null : await ctx.verification.store.get(person.userId);
    } catch {
      return unavailable();
    }
    if (user === null) {
      return json(404, { error: "user_unknown", detail: "this credential names a user that no longer exists" });
    }
    return json(200, view(ctx, user, record));
  };
}

/** The text a code goes out in. Short and in one segment; it names no company and no person. */
export function phoneCodeText(code: string, language: BuiltinNoticeLanguage): string {
  const minutes = Math.round(PHONE_CODE_TTL_MS / 60_000).toString();
  return language === "ar"
    ? `رمز تأكيد رقم هاتفك هو ${code}. تنتهي صلاحيته خلال ${minutes} دقائق. إذا لم تطلبه فتجاهل هذه الرسالة.`
    : `Your phone confirmation code is ${code}. It expires in ${minutes} minutes. If you did not ask for it, ignore this text.`;
}

/** What sending a code came to, as the set route and the re-send route report it. */
export type CodeSendOutcome =
  | { readonly state: "sent"; readonly expiresAt: string }
  | { readonly state: "rate_limited"; readonly retryAfterSeconds: number }
  | { readonly state: "already_confirmed" }
  | { readonly state: "not_available"; readonly reason: "sms_not_configured" | "unavailable" }
  | { readonly state: "send_failed"; readonly errorCode: string | null };

/**
 * Records a fresh code for the person's current number and texts it. The record comes first and is
 * the rate decision (`recordCodeSent` answers `null` past a limit); the text goes out only for a code
 * that was recorded, so a refused re-send texts nobody. A text the provider refuses leaves the code
 * recorded and unsent — the person asks again after the minute — and is reported, never thrown.
 */
async function sendCode(
  ctx: AccountPhoneRoutesContext,
  input: { readonly userId: string; readonly tenantId: string; readonly phoneE164: string },
): Promise<CodeSendOutcome> {
  const ring = ctx.verification.ring;
  if (ring === null) return { state: "not_available", reason: "unavailable" };
  const sender = ctx.verification.sms();
  if (sender === null) return { state: "not_available", reason: "sms_not_configured" };
  const now = nowOf(ctx);
  const before = await ctx.verification.store.get(input.userId);
  if (phoneConfirmed(before, input.phoneE164)) return { state: "already_confirmed" };
  const code = generatePhoneCode();
  const recorded = await ctx.verification.store.recordCodeSent({
    userId: input.userId,
    phoneE164: input.phoneE164,
    codeHash: hashPhoneCode(ring, input.userId, input.phoneE164, code),
    now,
  });
  if (recorded === null) {
    const latest = await ctx.verification.store.get(input.userId).catch(() => before);
    const at = nextSendAllowedAt(latest, input.phoneE164, now);
    return { state: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil((at.getTime() - now.getTime()) / 1000)) };
  }
  const language = noticeLanguageOf(await ctx.verification.localeOf(input.userId).catch(() => null)) ?? "en";
  const result = await sendWithTimeout(
    sender,
    {
      dispatchId: `phonecode_${randomUUID().replace(/-/g, "")}`,
      tenantId: input.tenantId,
      channel: "sms",
      templateId: PHONE_CODE_TEMPLATE_ID,
      locale: language,
      recipientAddress: input.phoneE164,
      attemptNumber: 1,
      content: { subject: "", body: phoneCodeText(code, language), htmlBody: null },
    },
    ctx.verification.sendTimeoutMs,
  );
  if (result.outcome !== "delivered" && result.outcome !== "queued") {
    return { state: "send_failed", errorCode: result.errorCode };
  }
  return { state: "sent", expiresAt: recorded.codeExpiresAt ?? new Date(now.getTime() + PHONE_CODE_TTL_MS).toISOString() };
}

function codeSendRefusal(outcome: Exclude<CodeSendOutcome, { state: "sent" }>): HandlerOutput {
  switch (outcome.state) {
    case "rate_limited":
      return {
        kind: "json",
        status: 429,
        body: {
          error: "phone_code_rate_limited",
          detail: "a code was sent recently or too many were sent today; wait before asking again",
          retryAfterSeconds: outcome.retryAfterSeconds,
        },
        headers: { "retry-after": outcome.retryAfterSeconds.toString() },
      };
    case "already_confirmed":
      return json(409, { error: "phone_already_confirmed", detail: "this number is already confirmed" });
    case "not_available":
      if (outcome.reason === "sms_not_configured") {
        return json(503, {
          error: "phone_sms_not_configured",
          detail: "this server cannot send text messages, so a number cannot be confirmed yet",
        });
      }
      return json(503, {
        error: "phone_verification_unavailable",
        detail: "this server has no key to confirm phone numbers with",
      });
    case "send_failed":
      return json(502, {
        error: "phone_code_not_sent",
        detail: "the text message provider did not accept the code; try again in a minute",
      });
  }
}

/** The person's live number, or the refusal: no user, not active, or no number on record. */
async function activeNumberOf(
  ctx: AccountPhoneRoutesContext,
  userId: string,
): Promise<{ readonly user: UserRecord; readonly phoneE164: string } | HandlerOutput> {
  let user: UserRecord | null;
  try {
    user = await ctx.store.getById(userId);
  } catch {
    return unavailable();
  }
  if (user === null) {
    return json(404, { error: "user_unknown", detail: "this credential names a user that no longer exists" });
  }
  if (user.status !== "active") {
    return json(403, {
      error: "user_not_active",
      detail: `this account is ${user.status} and cannot confirm a phone number`,
    });
  }
  if (user.phoneE164 === null) {
    return json(409, { error: "phone_number_absent", detail: "there is no phone number on record to confirm" });
  }
  return { user, phoneE164: user.phoneE164 };
}

function buildSendCodeHandler(ctx: AccountPhoneRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    const named = subjectKeyIn(parsedBody);
    if (named !== null) {
      return json(400, { error: "invalid_request", detail: `${named} is not accepted here; the subject is taken from the credential` });
    }
    const held = await activeNumberOf(ctx, person.userId);
    if (!("phoneE164" in held)) return held;
    let outcome: CodeSendOutcome;
    try {
      outcome = await sendCode(ctx, { userId: person.userId, tenantId: principal?.tenantId ?? "", phoneE164: held.phoneE164 });
    } catch {
      return unavailable();
    }
    if (outcome.state !== "sent") return codeSendRefusal(outcome);
    return json(202, { state: "sent", expiresAt: outcome.expiresAt });
  };
}

function buildConfirmHandler(ctx: AccountPhoneRoutesContext): Handler {
  return async ({ principal, parsedBody }): Promise<HandlerOutput> => {
    const person = personOf(ctx, principal);
    if (!("userId" in person)) return person;
    const named = subjectKeyIn(parsedBody);
    if (named !== null) {
      return json(400, { error: "invalid_request", detail: `${named} is not accepted here; the subject is taken from the credential` });
    }
    const code = normalizePhoneCode(parsedBody?.["code"]);
    if (code === null) {
      return json(400, { error: "phone_code_malformed", detail: "a code is the six digits the text message carried" });
    }
    const ring = ctx.verification.ring;
    if (ring === null) {
      return json(503, { error: "phone_verification_unavailable", detail: "this server has no key to confirm phone numbers with" });
    }
    const held = await activeNumberOf(ctx, person.userId);
    if (!("phoneE164" in held)) return held;
    const now = nowOf(ctx);
    let reserved: PhoneVerificationRecord | null;
    try {
      const current = await ctx.verification.store.get(person.userId);
      if (phoneConfirmed(current, held.phoneE164)) {
        return json(409, { error: "phone_already_confirmed", detail: "this number is already confirmed" });
      }
      // The attempt is spent before the code is compared, so guesses racing each other cannot each
      // read an unspent count (`reserveAttempt`).
      reserved = await ctx.verification.store.reserveAttempt({ userId: person.userId, phoneE164: held.phoneE164, now });
    } catch {
      return unavailable();
    }
    if (reserved === null || reserved.codeHash === null) {
      return json(409, {
        error: "phone_code_absent",
        detail: "there is no live code for this number: it expired, every try was used, or none was sent; ask for a new one",
      });
    }
    if (!phoneCodeMatches(ring, person.userId, held.phoneE164, code, reserved.codeHash)) {
      const attemptsLeft = Math.max(0, pendingCodeFor(reserved, held.phoneE164, now)?.attemptsLeft ?? 0);
      return json(422, {
        error: "phone_code_wrong",
        detail: attemptsLeft > 0 ? "that is not the code that was sent" : "that is not the code that was sent, and no tries are left; ask for a new one",
        attemptsLeft,
      });
    }
    // Recorded before it lands, for the setting's reason: a confirmed number is where texts go.
    try {
      await ctx.audit({
        operation: PHONE_CONFIRMED_OPERATION,
        tenantId: principal?.tenantId ?? null,
        userId: person.userId,
        roles: rolesOf(ctx, principal),
        hadNumber: true,
        at: now.toISOString(),
      });
    } catch {
      return json(503, { error: "audit_unavailable", detail: "a phone number cannot be confirmed while the change cannot be recorded" });
    }
    let confirmed: PhoneVerificationRecord | null;
    try {
      confirmed = await ctx.verification.store.confirm({
        userId: person.userId,
        phoneE164: held.phoneE164,
        codeHash: reserved.codeHash,
        now,
      });
    } catch {
      return unavailable();
    }
    if (confirmed === null) {
      // A re-send replaced the code between the attempt and the confirmation.
      return json(409, { error: "phone_code_absent", detail: "the code was replaced by a newer one; use the newest text" });
    }
    return json(200, view(ctx, held.user, confirmed));
  };
}

function subjectKeyIn(body: Record<string, unknown> | null): string | null {
  if (body === null) return null;
  for (const key of SUBJECT_BODY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) return key;
  }
  return null;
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
      const record = await ctx.verification.store.get(person.userId).catch(() => null);
      return json(200, { ...view(ctx, current, record), outcome: "unchanged" });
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
    if (clearing) {
      const record = await ctx.verification.store.get(person.userId).catch(() => null);
      return json(200, { ...view(ctx, written, record), outcome: "cleared" });
    }
    // A new number is unconfirmed until its code comes back (ADR-0572). The code is sent here, after
    // the number has landed; a code that could not be sent costs the code and never the number, and
    // the answer says which so the page can offer a re-send.
    let code: CodeSendOutcome;
    try {
      code = await sendCode(ctx, { userId: person.userId, tenantId: principal?.tenantId ?? "", phoneE164: written.phoneE164 ?? "" });
    } catch {
      code = { state: "send_failed", errorCode: null };
    }
    const record = await ctx.verification.store.get(person.userId).catch(() => null);
    return json(200, { ...view(ctx, written, record), outcome: "set", code });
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
    {
      route: route("account.phone.code.send", "POST", ["v1", "account", "phone", "code"]),
      handler: buildSendCodeHandler(ctx),
    },
    {
      route: route("account.phone.confirm", "POST", ["v1", "account", "phone", "confirmation"]),
      handler: buildConfirmHandler(ctx),
    },
  ];
}
