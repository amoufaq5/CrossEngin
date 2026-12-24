import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import {
  addressDomain,
  E164_PATTERN,
  isEmailSenderMode,
  isSmsSenderMode,
  normaliseAddress,
  normaliseDisplayName,
  normaliseDomain,
  platformDefaultConfig,
  sealSubaccountToken,
  senderView,
  TWILIO_ACCOUNT_SID_PATTERN,
  TWILIO_AUTH_TOKEN_PATTERN,
  type MessageSenderConfig,
  type PlatformSenderFacts,
} from "./message-sender-model.js";
import type { SesIdentityClient, TwilioAccountChecker } from "./message-sender-providers.js";
import {
  SenderDomainClaimed,
  SenderNumberAssignedElsewhere,
  type PostgresMessageSenderStore,
} from "./message-sender-store.js";

/**
 * Settings → Email and SMS sender (ADR-0587): a company's own email domain and SMS sender.
 *
 * **The grant.** `--admin-role`, the settings grant (ADR-0396), and not a dedicated flag: the
 * sender is a property of how the company presents itself — the same administrator who sets
 * `notifications.emailFromName` sets the address beside it — and ADR-0567's integrations made the
 * same choice for a company's outbound webhooks. The one exception is assigning a **platform** number,
 * which the platform owns and pays for, so it is the operator's act under `--platform-admin-role`.
 *
 * **Every change needs a person and is recorded first.** A credential naming nobody (a bare api-key,
 * an agent) is refused, and the change is recorded in the company's audit scope before it lands, so a
 * change that cannot be recorded is refused (503) rather than made silently (ADR-0313). An audit row
 * never carries the auth token, and the token is returned by no route — the view says whether a
 * subaccount is configured and which SID, never its secret.
 *
 * **What makes a domain safe to share one SES account.** A domain identity is account-wide, so the
 * routes refuse three ways of using a domain nobody proved: the platform's own sending domain; a
 * domain another company claimed (the unique index decides it); and a domain SES already holds an
 * identity for that this company did not create — adopting it would hand over a verified status
 * nobody proved here. Releasing a domain deletes its SES identity, so the next claimant must prove
 * it again.
 */
export const MESSAGE_SENDER_OPERATIONS = Object.freeze({
  read: "admin.message_sender.read",
  claimDomain: "admin.message_sender.email_domain.claim",
  checkDomain: "admin.message_sender.email_domain.check",
  releaseDomain: "admin.message_sender.email_domain.release",
  emailMode: "admin.message_sender.email_mode",
  setSubaccount: "admin.message_sender.sms_subaccount.set",
  removeSubaccount: "admin.message_sender.sms_subaccount.remove",
  smsMode: "admin.message_sender.sms_mode",
  assignNumber: "platform.message_sender.sms_number",
});

export const MESSAGE_SENDER_AUDIT_OPERATIONS = Object.freeze({
  domainClaimed: "message_sender.email_domain_claimed",
  domainChecked: "message_sender.email_domain_checked",
  domainReleased: "message_sender.email_domain_released",
  fromUpdated: "message_sender.email_from_updated",
  emailMode: "message_sender.email_mode_changed",
  subaccountSet: "message_sender.sms_subaccount_set",
  subaccountRemoved: "message_sender.sms_subaccount_removed",
  smsMode: "message_sender.sms_mode_changed",
  numberAssigned: "message_sender.sms_number_assigned",
});

/** Every code these routes answer beside the gateway's, with its status; each is in the console catalog. */
export const MESSAGE_SENDER_ROUTE_REFUSALS = Object.freeze({
  message_sender_body_invalid: 400,
  sender_mode_invalid: 400,
  sender_domain_invalid: 422,
  sender_address_invalid: 422,
  sender_domain_reserved: 409,
  sender_domain_claimed: 409,
  sender_domain_identity_exists: 409,
  sender_domain_change_requires_release: 409,
  sender_domain_unknown: 404,
  sender_domain_unverified: 409,
  platform_email_not_configured: 409,
  platform_sms_not_configured: 409,
  email_provider_unavailable: 503,
  sms_provider_unavailable: 503,
  message_sender_secret_unset: 503,
  sender_phone_invalid: 422,
  sender_account_sid_invalid: 422,
  sender_auth_token_invalid: 422,
  sender_subaccount_refused: 422,
  sender_number_not_owned: 422,
  sender_number_unassigned: 409,
  sender_subaccount_unknown: 409,
  sender_number_assigned_elsewhere: 409,
  sender_tenant_unknown: 404,
} as const satisfies Record<string, number>);

export type MessageSenderRouteRefusal = keyof typeof MESSAGE_SENDER_ROUTE_REFUSALS;

export interface MessageSenderAuditEvent {
  readonly operation: string;
  readonly tenantId: string;
  readonly principalId: string;
  readonly at: string;
  /** Never a token: domain, address, number, SID, mode and status only. */
  readonly detail: Record<string, unknown>;
}

export interface MessageSenderRoutesContext {
  readonly store: Pick<
    PostgresMessageSenderStore,
    | "get"
    | "claimDomain"
    | "updateEmailFrom"
    | "recordIdentityStatus"
    | "releaseDomain"
    | "setEmailMode"
    | "setSubaccount"
    | "clearSubaccount"
    | "setSmsMode"
    | "assignNumber"
  >;
  /** The platform's SES account, or `null` when the platform sends no email. */
  readonly ses: Pick<SesIdentityClient, "create" | "get" | "remove"> | null;
  readonly twilio: Pick<TwilioAccountChecker, "checkNumber">;
  /** The platform's own Twilio account, for checking a number it assigns; `null` when SMS is not configured. */
  readonly platformTwilio: {
    readonly accountSid: string;
    readonly authUser: string;
    readonly authSecret: string;
  } | null;
  readonly platform: PlatformSenderFacts;
  /** `MESSAGE_SENDER_SECRET`, or `null` — a subaccount then cannot be saved. */
  readonly secret: Uint8Array | null;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** `--admin-role`. Empty ⇒ nobody, and the builder refuses it. */
  readonly roles: ReadonlySet<string>;
  /** `--platform-admin-role`, for the operator's number assignment. */
  readonly platformRoles: ReadonlySet<string>;
  readonly audit: (event: MessageSenderAuditEvent) => Promise<void>;
  /** Called after every change, so the drain's cache stops answering the old configuration. */
  readonly onChanged?: (tenantId: string) => void;
  readonly clock?: () => Date;
}

const UUID_PATTERN = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(code: MessageSenderRouteRefusal, detail: string): HandlerOutput {
  return json(MESSAGE_SENDER_ROUTE_REFUSALS[code], { error: code, detail });
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string; pattern: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: s.pattern },
  );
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
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

function record(body: unknown): Record<string, unknown> | null {
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

export function buildMessageSenderRoutes(
  ctx: MessageSenderRoutesContext,
): readonly ExtraGatewayRoute[] {
  if (ctx.roles.size === 0) {
    throw new Error(
      "message sender routes require at least one --admin-role: with none, every request is refused",
    );
  }
  const now = (): Date => (ctx.clock ?? ((): Date => new Date()))();

  type Gate =
    | { readonly ok: true; readonly tenantId: string; readonly userId: string }
    | { readonly ok: false; readonly out: HandlerOutput };
  const holds = (principal: ResolvedPrincipal, roles: ReadonlySet<string>): boolean => {
    const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
    return [primaryRole, ...(secondaryRoles ?? [])].some((r) => roles.has(r));
  };
  const gate = (principal: ResolvedPrincipal | null, write: boolean): Gate => {
    if (principal === null)
      return { ok: false, out: json(401, { error: "authentication_required" }) };
    if (principal.tenantId === null)
      return {
        ok: false,
        out: json(401, { error: "tenant_required", detail: "request principal has no tenant" }),
      };
    if (!holds(principal, ctx.roles))
      return { ok: false, out: json(403, { error: "forbidden", detail: "insufficient role" }) };
    const userId = principalUserId(principal);
    if (write && userId === null) {
      return {
        ok: false,
        out: json(403, {
          error: "principal_names_no_person",
          detail:
            "a sender change is attributed to the person who made it, and this credential names nobody; sign in as a user",
        }),
      };
    }
    return { ok: true, tenantId: principal.tenantId, userId: userId ?? "" };
  };

  const recorded = async (
    event: Omit<MessageSenderAuditEvent, "at">,
  ): Promise<HandlerOutput | null> => {
    try {
      await ctx.audit({ ...event, at: now().toISOString() });
      return null;
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail: "a sender change is refused while it cannot be recorded",
      });
    }
  };

  const current = async (tenantId: string): Promise<MessageSenderConfig> =>
    (await ctx.store.get(tenantId)) ?? platformDefaultConfig(tenantId);
  const view = (c: MessageSenderConfig): HandlerOutput => json(200, senderView(c, ctx.platform));
  const changed = (tenantId: string): void => ctx.onChanged?.(tenantId);

  const read: Handler = async (input) => {
    const g = gate(input.principal, false);
    if (!g.ok) return g.out;
    return view(await current(g.tenantId));
  };

  const claimDomain: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    const body = record(input.parsedBody);
    if (body === null)
      return refuse(
        "message_sender_body_invalid",
        "the body is a JSON object {domain, fromAddress, fromName?, replyTo?}",
      );
    const ses = ctx.ses;
    if (ses === null || !ctx.platform.emailConfigured) {
      return refuse(
        "platform_email_not_configured",
        "this deployment does not send email through Amazon SES, and a company's own domain is verified in the platform's SES account (ADR-0587, ADR-0605)",
      );
    }
    const domain = normaliseDomain(body["domain"]);
    if (domain === null)
      return refuse("sender_domain_invalid", "domain is a DNS name such as mail.example.com");
    const fromAddress = normaliseAddress(body["fromAddress"]);
    if (fromAddress === null || addressDomain(fromAddress) !== domain) {
      return refuse(
        "sender_address_invalid",
        `fromAddress is a plain address at ${domain}, such as notices@${domain}`,
      );
    }
    const fromName = body["fromName"] === undefined ? null : normaliseDisplayName(body["fromName"]);
    if (fromName === undefined)
      return refuse(
        "message_sender_body_invalid",
        "fromName is at most 120 characters with no line breaks, quotes or angle brackets",
      );
    const replyRaw = body["replyTo"];
    const replyTo =
      replyRaw === undefined || replyRaw === null || replyRaw === ""
        ? null
        : normaliseAddress(replyRaw);
    if (replyTo === null && replyRaw !== undefined && replyRaw !== null && replyRaw !== "") {
      return refuse("sender_address_invalid", "replyTo is a plain email address");
    }
    if (
      ctx.platform.platformEmailDomain !== null &&
      (domain === ctx.platform.platformEmailDomain ||
        ctx.platform.platformEmailDomain.endsWith(`.${domain}`))
    ) {
      return refuse(
        "sender_domain_reserved",
        "this is the platform's own sending domain, which no company may claim",
      );
    }
    const before = await current(g.tenantId);
    if (before.emailDomain !== null && before.emailDomain !== domain) {
      return refuse(
        "sender_domain_change_requires_release",
        `this company has claimed ${before.emailDomain}; release it before claiming another domain`,
      );
    }
    if (before.emailDomain === domain) {
      // The same domain again: only the address, name and reply-to move; the identity stays as it is.
      const denied = await recorded({
        operation: MESSAGE_SENDER_AUDIT_OPERATIONS.fromUpdated,
        tenantId: g.tenantId,
        principalId: g.userId,
        detail: { domain, fromAddress, fromName, replyTo },
      });
      if (denied !== null) return denied;
      const after = await ctx.store.updateEmailFrom(g.tenantId, {
        emailFromAddress: fromAddress,
        emailFromName: fromName,
        emailReplyTo: replyTo,
        updatedBy: g.userId,
      });
      changed(g.tenantId);
      return view(after ?? (await current(g.tenantId)));
    }
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.domainClaimed,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { domain, fromAddress, fromName, replyTo },
    });
    if (denied !== null) return denied;
    class ProvisionRefused extends Error {
      constructor(readonly out: HandlerOutput) {
        super("provision refused");
      }
    }
    try {
      const after = await ctx.store.claimDomain(
        g.tenantId,
        {
          emailDomain: domain,
          emailFromAddress: fromAddress,
          emailFromName: fromName,
          emailReplyTo: replyTo,
          updatedBy: g.userId,
        },
        async () => {
          const created = await ses.create(domain);
          if (created.ok) return { status: created.status, tokens: created.tokens };
          if (created.kind === "already_exists") {
            throw new ProvisionRefused(
              refuse(
                "sender_domain_identity_exists",
                "the platform's email account already holds this domain, and this company did not create it; ask the platform operator",
              ),
            );
          }
          throw new ProvisionRefused(
            refuse(
              "email_provider_unavailable",
              "the email provider did not create the domain identity; try again",
            ),
          );
        },
      );
      changed(g.tenantId);
      return json(201, senderView(after, ctx.platform));
    } catch (err) {
      if (err instanceof ProvisionRefused) return err.out;
      if (err instanceof SenderDomainClaimed) {
        return refuse(
          "sender_domain_claimed",
          "another company has claimed this domain; ask the platform operator if it is yours",
        );
      }
      throw err;
    }
  };

  const checkDomain: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    const before = await current(g.tenantId);
    if (before.emailDomain === null)
      return refuse("sender_domain_unknown", "this company has claimed no domain");
    if (ctx.ses === null)
      return refuse(
        "platform_email_not_configured",
        "this deployment does not send email through Amazon SES",
      );
    const observed = await ctx.ses.get(before.emailDomain);
    if (!observed.ok) {
      return refuse(
        "email_provider_unavailable",
        observed.kind === "not_found"
          ? "the email provider holds no identity for this domain; release it and claim it again"
          : "the email provider did not answer; try again",
      );
    }
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.domainChecked,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { domain: before.emailDomain, identityStatus: observed.status },
    });
    if (denied !== null) return denied;
    const after = await ctx.store.recordIdentityStatus(g.tenantId, {
      emailDomain: before.emailDomain,
      emailIdentityStatus: observed.status,
      emailDkimTokens: observed.tokens,
    });
    changed(g.tenantId);
    return view(after ?? (await current(g.tenantId)));
  };

  const releaseDomain: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    const before = await current(g.tenantId);
    if (before.emailDomain === null)
      return refuse("sender_domain_unknown", "this company has claimed no domain");
    const ses = ctx.ses;
    if (ses === null)
      return refuse(
        "platform_email_not_configured",
        "this deployment does not send email through Amazon SES",
      );
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.domainReleased,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { domain: before.emailDomain },
    });
    if (denied !== null) return denied;
    class ReleaseRefused extends Error {}
    try {
      const after = await ctx.store.releaseDomain(g.tenantId, g.userId, async (domain) => {
        if (!(await ses.remove(domain))) throw new ReleaseRefused();
      });
      changed(g.tenantId);
      return view(after ?? (await current(g.tenantId)));
    } catch (err) {
      if (err instanceof ReleaseRefused) {
        return refuse(
          "email_provider_unavailable",
          "the email provider did not delete the domain identity, so the domain stays claimed; try again",
        );
      }
      throw err;
    }
  };

  const emailMode: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    const mode = record(input.parsedBody)?.["mode"];
    if (!isEmailSenderMode(mode))
      return refuse("sender_mode_invalid", "mode is platform or own_domain");
    const before = await current(g.tenantId);
    if (mode === "own_domain") {
      if (before.emailDomain === null)
        return refuse("sender_domain_unknown", "claim a domain before sending from it");
      if (before.emailIdentityStatus !== "verified") {
        return refuse(
          "sender_domain_unverified",
          "the domain is not verified yet; add the DNS records, then check again",
        );
      }
    }
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.emailMode,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { from: before.emailMode, to: mode, domain: before.emailDomain },
    });
    if (denied !== null) return denied;
    const after = await ctx.store.setEmailMode(g.tenantId, {
      emailMode: mode,
      updatedBy: g.userId,
    });
    if (after === null)
      return refuse(
        "sender_domain_unverified",
        "the domain stopped being verified before the change landed; check it again",
      );
    changed(g.tenantId);
    return view(after);
  };

  const setSubaccount: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    if (!ctx.platform.smsConfigured)
      return refuse(
        "platform_sms_not_configured",
        "this deployment does not send SMS through Twilio",
      );
    if (ctx.secret === null) {
      return refuse(
        "message_sender_secret_unset",
        "a Twilio token is sealed under MESSAGE_SENDER_SECRET, which this deployment has not set",
      );
    }
    const body = record(input.parsedBody);
    if (body === null)
      return refuse(
        "message_sender_body_invalid",
        "the body is a JSON object {accountSid, authToken, fromNumber}",
      );
    const accountSid = typeof body["accountSid"] === "string" ? body["accountSid"].trim() : "";
    if (!TWILIO_ACCOUNT_SID_PATTERN.test(accountSid))
      return refuse(
        "sender_account_sid_invalid",
        "accountSid is AC followed by 32 lowercase hexadecimal characters",
      );
    const authToken = typeof body["authToken"] === "string" ? body["authToken"].trim() : "";
    if (!TWILIO_AUTH_TOKEN_PATTERN.test(authToken)) {
      return refuse(
        "sender_auth_token_invalid",
        "authToken is the account's 32-character auth token (an API key secret is not accepted here)",
      );
    }
    const fromNumber = typeof body["fromNumber"] === "string" ? body["fromNumber"].trim() : "";
    if (!E164_PATTERN.test(fromNumber))
      return refuse("sender_phone_invalid", "fromNumber is in E.164 form, such as +971501234567");
    const check = await ctx.twilio.checkNumber({
      accountSid,
      authUser: accountSid,
      authSecret: authToken,
      phoneNumber: fromNumber,
    });
    if (!check.ok) {
      if (check.kind === "credentials_refused")
        return refuse(
          "sender_subaccount_refused",
          "Twilio did not accept this account SID and token, or the account is not active",
        );
      if (check.kind === "number_not_owned")
        return refuse("sender_number_not_owned", "this Twilio account does not own that number");
      return refuse("sms_provider_unavailable", "Twilio did not answer; try again");
    }
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.subaccountSet,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { accountSid, fromNumber },
    });
    if (denied !== null) return denied;
    const after = await ctx.store.setSubaccount(g.tenantId, {
      smsSubaccountSid: accountSid,
      smsSubaccountTokenSealed: sealSubaccountToken(ctx.secret, g.tenantId, accountSid, authToken),
      smsSubaccountFromNumber: fromNumber,
      updatedBy: g.userId,
    });
    changed(g.tenantId);
    return view(after);
  };

  const removeSubaccount: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    const before = await current(g.tenantId);
    if (before.smsSubaccountSid === null)
      return refuse("sender_subaccount_unknown", "this company has no Twilio account configured");
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.subaccountRemoved,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { accountSid: before.smsSubaccountSid },
    });
    if (denied !== null) return denied;
    const after = await ctx.store.clearSubaccount(g.tenantId, g.userId);
    changed(g.tenantId);
    return view(after ?? (await current(g.tenantId)));
  };

  const smsMode: Handler = async (input) => {
    const g = gate(input.principal, true);
    if (!g.ok) return g.out;
    const mode = record(input.parsedBody)?.["mode"];
    if (!isSmsSenderMode(mode))
      return refuse("sender_mode_invalid", "mode is platform, assigned_number or subaccount");
    if (mode !== "platform" && !ctx.platform.smsConfigured)
      return refuse(
        "platform_sms_not_configured",
        "this deployment does not send SMS through Twilio",
      );
    const before = await current(g.tenantId);
    if (mode === "assigned_number" && before.smsAssignedNumber === null) {
      return refuse(
        "sender_number_unassigned",
        "the platform operator has assigned this company no number",
      );
    }
    if (mode === "subaccount" && before.smsSubaccountSid === null) {
      return refuse("sender_subaccount_unknown", "configure the company's Twilio account first");
    }
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.smsMode,
      tenantId: g.tenantId,
      principalId: g.userId,
      detail: { from: before.smsMode, to: mode },
    });
    if (denied !== null) return denied;
    const after = await ctx.store.setSmsMode(g.tenantId, { smsMode: mode, updatedBy: g.userId });
    if (after === null)
      return refuse(
        "sender_subaccount_unknown",
        "what this mode names was removed before the change landed",
      );
    changed(g.tenantId);
    return view(after);
  };

  /** The operator's act: the tenant is the path's, not the caller's, and the caller holds the platform grant. */
  const assignNumber: Handler = async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!holds(principal, ctx.platformRoles))
      return json(403, { error: "forbidden", detail: "insufficient role" });
    const userId = principalUserId(principal);
    // The bootstrap api-key names nobody and is how an operator works before anyone signs in, so the
    // operator's act is attributed to the credential's principal id when no person is named.
    const actor = userId ?? principal.principalId;
    const tenantId = (input.params["id"] ?? "").toLowerCase();
    const body = record(input.parsedBody);
    if (body === null || !("number" in body))
      return refuse(
        "message_sender_body_invalid",
        "the body is a JSON object {number} (null to take the number back)",
      );
    const raw = body["number"];
    const number = raw === null ? null : typeof raw === "string" ? raw.trim() : undefined;
    if (number === undefined || (number !== null && !E164_PATTERN.test(number))) {
      return refuse(
        "sender_phone_invalid",
        "number is in E.164 form, such as +971501234567, or null",
      );
    }
    if (number !== null) {
      if (ctx.platformTwilio === null)
        return refuse(
          "platform_sms_not_configured",
          "this deployment does not send SMS through Twilio",
        );
      const check = await ctx.twilio.checkNumber({ ...ctx.platformTwilio, phoneNumber: number });
      if (!check.ok) {
        if (check.kind === "number_not_owned")
          return refuse(
            "sender_number_not_owned",
            "the platform's Twilio account does not own that number",
          );
        return refuse(
          "sms_provider_unavailable",
          "Twilio did not answer for the platform's account; try again",
        );
      }
    }
    const denied = await recorded({
      operation: MESSAGE_SENDER_AUDIT_OPERATIONS.numberAssigned,
      tenantId,
      principalId: actor,
      detail: { number },
    });
    if (denied !== null) return denied;
    try {
      const after = await ctx.store.assignNumber(tenantId, {
        smsAssignedNumber: number,
        updatedBy: actor,
      });
      changed(tenantId);
      return view(after);
    } catch (err) {
      if (err instanceof SenderNumberAssignedElsewhere) {
        return refuse(
          "sender_number_assigned_elsewhere",
          "this number is already assigned to another company",
        );
      }
      if (
        typeof err === "object" &&
        err !== null &&
        (err as { readonly code?: unknown }).code === "23503"
      ) {
        return refuse("sender_tenant_unknown", "no company has this id");
      }
      throw err;
    }
  };

  const base = ["v1", "admin", "message-sender"] as const;
  const op = MESSAGE_SENDER_OPERATIONS;
  return [
    { route: route(op.read, "GET", [...base]), handler: read },
    { route: route(op.claimDomain, "PUT", [...base, "email-domain"]), handler: claimDomain },
    {
      route: route(op.checkDomain, "POST", [...base, "email-domain", "check"]),
      handler: checkDomain,
    },
    {
      route: route(op.releaseDomain, "POST", [...base, "email-domain", "release"]),
      handler: releaseDomain,
    },
    { route: route(op.emailMode, "PUT", [...base, "email-mode"]), handler: emailMode },
    { route: route(op.setSubaccount, "PUT", [...base, "sms-subaccount"]), handler: setSubaccount },
    {
      route: route(op.removeSubaccount, "POST", [...base, "sms-subaccount", "remove"]),
      handler: removeSubaccount,
    },
    { route: route(op.smsMode, "PUT", [...base, "sms-mode"]), handler: smsMode },
    {
      route: route(op.assignNumber, "PUT", [
        "v1",
        "platform",
        "tenants",
        { param: "id", pattern: UUID_PATTERN },
        "message-sender",
        "sms-number",
      ]),
      handler: assignNumber,
    },
  ];
}
