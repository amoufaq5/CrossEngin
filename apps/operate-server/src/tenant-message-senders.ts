import { TwilioSmsSender, type EmailComposer } from "@crossengin/notification-providers";
import type { NotificationChannel, ProviderKind } from "@crossengin/notifications";

import {
  renderedEmailComposer,
  renderedSmsComposer,
  sesSenderFrom,
  type PlatformMessagingConfig,
  type PlatformSesConfig,
  type PlatformTwilioConfig,
} from "./delivery-senders-env.js";
import {
  truncateErrorMessage,
  type ChannelSender,
  type SendRequest,
  type SendResult,
  type SenderRegistry,
} from "./delivery-senders.js";
import { openSubaccountToken, type MessageSenderConfig } from "./message-sender-model.js";

/**
 * Picks the sender per dispatch's company (ADR-0587). The drain asks the registry for one sender per
 * channel and hands it a `SendRequest` carrying the tenant, so routing is a sender that looks the
 * company up and either sends itself or hands the request to the platform's own sender.
 *
 * **When the platform's sender is used, and when it is not.** A company with nothing configured, or
 * whose mode is `platform`, gets the platform's sender — that is the default and nothing changed for
 * it. A company that chose its own domain or number is **never** sent from the platform's instead:
 *
 *   - email in `own_domain` whose identity is not verified (SES reported it failed on a later check,
 *     or the stored state is anything but `verified`) is refused `tenant_sender_unverified`, a
 *     retryable failure, so a check that turns verified again within the drain's backoff ladder still
 *     delivers, and one that does not ends `dropped` with that code;
 *   - SMS in `subaccount` whose token does not open (a rotated `MESSAGE_SENDER_SECRET`, or no secret)
 *     is refused `tenant_sender_unusable`, the same way.
 *
 * The reason is the one the slice was asked for: a company that put its own name on its notices has
 * told its customers where mail from it comes from, and a silent fallback would send their invoices
 * and alerts from an address they were told to distrust. Choosing `own_domain` is itself refused
 * until the domain is verified, so the refusal arm is reachable only when verification is lost later.
 *
 * Voice stays on the platform's number for every company: an assigned number may be messaging-only and
 * a subaccount's voice caller id is a separate decision (ADR-0328's reason the voice number is never
 * inherited), named as an open question rather than guessed.
 */

export const TENANT_SENDER_UNVERIFIED_ERROR_CODE = "tenant_sender_unverified";
export const TENANT_SENDER_UNUSABLE_ERROR_CODE = "tenant_sender_unusable";

/** Answers a company's sender configuration, or `null` for a company that never configured one. */
export interface MessageSenderSource {
  get(tenantId: string): Promise<MessageSenderConfig | null>;
}

/**
 * A short cache over the store, so a drain tick over many dispatches for one company reads its row
 * once. 30 s, the tenant-status directory's figure; `forget` is called by the routes on every change
 * in this process, so the console's own change bites at once and another replica's within the TTL.
 */
export class MessageSenderDirectory implements MessageSenderSource {
  private readonly entries = new Map<
    string,
    { readonly at: number; readonly value: Promise<MessageSenderConfig | null> }
  >();

  constructor(
    private readonly source: MessageSenderSource,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(tenantId: string): Promise<MessageSenderConfig | null> {
    const hit = this.entries.get(tenantId);
    const t = this.now();
    if (hit !== undefined && t - hit.at < this.ttlMs) return hit.value;
    const value = this.source.get(tenantId);
    this.entries.set(tenantId, { at: t, value });
    // A failed read is not remembered: the next dispatch asks again.
    value.catch(() => {
      if (this.entries.get(tenantId)?.value === value) this.entries.delete(tenantId);
    });
    if (this.entries.size > 10_000) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return value;
  }

  forget(tenantId: string): void {
    this.entries.delete(tenantId);
  }
}

function refused(
  channel: NotificationChannel,
  provider: ProviderKind,
  code: string,
  message: string,
): SendResult {
  void channel;
  return {
    outcome: "failed",
    provider,
    providerMessageId: null,
    httpStatus: null,
    bytesSent: null,
    errorCode: code,
    errorMessage: truncateErrorMessage(message),
  };
}

/** The status callback a company-routed SMS asks for: the platform's, with the company named on it. */
export function statusCallbackFor(platformUrl: string | null, tenantId: string): string | null {
  if (platformUrl === null) return null;
  try {
    const url = new URL(platformUrl);
    url.searchParams.set("crossengin_tenant", tenantId);
    return url.toString();
  } catch {
    return platformUrl;
  }
}

/** The email composer for a company's own address: its display name and reply-to win when set. */
function companyComposer(config: MessageSenderConfig): EmailComposer {
  return (request) => {
    const message = renderedEmailComposer(request);
    return {
      ...message,
      ...(config.emailFromName !== null ? { fromName: config.emailFromName } : {}),
      ...(config.emailReplyTo !== null ? { replyTo: config.emailReplyTo } : {}),
    };
  };
}

interface Cached {
  readonly key: string;
  readonly sender: ChannelSender;
}

export class TenantRoutedEmailSender implements ChannelSender {
  readonly channel: NotificationChannel = "email";
  readonly provider: ProviderKind;
  private readonly cache = new Map<string, Cached>();

  constructor(
    private readonly platform: ChannelSender,
    private readonly ses: PlatformSesConfig,
    private readonly directory: MessageSenderSource,
  ) {
    this.provider = platform.provider;
  }

  async send(request: SendRequest): Promise<SendResult> {
    const config = await this.directory.get(request.tenantId);
    if (config === null || config.emailMode === "platform") return this.platform.send(request);
    if (
      config.emailIdentityStatus !== "verified" ||
      config.emailFromAddress === null ||
      config.emailDomain === null
    ) {
      return refused(
        this.channel,
        this.provider,
        TENANT_SENDER_UNVERIFIED_ERROR_CODE,
        "this company sends email from its own domain, and the domain is not verified; not sent from the platform's address instead",
      );
    }
    const key = `${String(config.revision)}:${config.emailFromAddress}`;
    let cached = this.cache.get(request.tenantId);
    if (cached === undefined || cached.key !== key) {
      cached = {
        key,
        sender: sesSenderFrom(this.ses, companyComposer(config), {
          fromAddress: config.emailFromAddress,
          fromName: config.emailFromName,
        }),
      };
      this.cache.set(request.tenantId, cached);
    }
    return cached.sender.send(request);
  }
}

export class TenantRoutedSmsSender implements ChannelSender {
  readonly channel: NotificationChannel = "sms";
  readonly provider: ProviderKind;
  private readonly cache = new Map<string, Cached>();

  constructor(
    private readonly platform: ChannelSender,
    private readonly twilio: PlatformTwilioConfig,
    private readonly directory: MessageSenderSource,
    /** `MESSAGE_SENDER_SECRET`, or `null` when unset — a subaccount then cannot be opened. */
    private readonly secret: Uint8Array | null,
  ) {
    this.provider = platform.provider;
  }

  private build(config: MessageSenderConfig, tenantId: string): ChannelSender | string {
    const statusCallbackUrl = statusCallbackFor(this.twilio.statusCallbackUrl, tenantId);
    const shared = {
      compose: renderedSmsComposer,
      ...(statusCallbackUrl !== null ? { statusCallbackUrl } : {}),
      ...(this.twilio.baseUrl !== null ? { baseUrl: this.twilio.baseUrl } : {}),
    };
    if (config.smsMode === "assigned_number") {
      if (config.smsAssignedNumber === null)
        return "this company sends SMS from an assigned number and none is assigned";
      const credential = this.twilio.credential;
      return new TwilioSmsSender({
        ...shared,
        accountSid: this.twilio.accountSid,
        ...(credential.kind === "api_key"
          ? { apiKeySid: credential.apiKeySid, apiKeySecret: credential.apiKeySecret }
          : { authToken: credential.authToken }),
        fromNumber: config.smsAssignedNumber,
      });
    }
    const sid = config.smsSubaccountSid;
    const sealed = config.smsSubaccountTokenSealed;
    const from = config.smsSubaccountFromNumber;
    if (sid === null || sealed === null || from === null)
      return "this company sends SMS from its own Twilio account and none is configured";
    if (this.secret === null)
      return "this company's Twilio token is sealed, and MESSAGE_SENDER_SECRET is not set on this deployment";
    const token = openSubaccountToken(this.secret, tenantId, sid, sealed);
    if (token === null)
      return "this company's Twilio token does not open with this deployment's MESSAGE_SENDER_SECRET";
    return new TwilioSmsSender({ ...shared, accountSid: sid, authToken: token, fromNumber: from });
  }

  async send(request: SendRequest): Promise<SendResult> {
    const config = await this.directory.get(request.tenantId);
    if (config === null || config.smsMode === "platform") return this.platform.send(request);
    const key = `${config.smsMode}:${String(config.revision)}`;
    let cached = this.cache.get(request.tenantId);
    if (cached === undefined || cached.key !== key) {
      const built = this.build(config, request.tenantId);
      if (typeof built === "string") {
        return refused(
          this.channel,
          this.provider,
          TENANT_SENDER_UNUSABLE_ERROR_CODE,
          `${built}; not sent from the platform's number instead`,
        );
      }
      cached = { key, sender: built };
      this.cache.set(request.tenantId, cached);
    }
    return cached.sender.send(request);
  }
}

export interface TenantRoutingOutcome {
  readonly email: boolean;
  readonly sms: boolean;
}

/**
 * Replaces the registry's email and SMS senders with routing ones, each wrapping the platform's. A
 * channel whose platform sender is not registered is left alone: there is no account to route through
 * and no copy is written on it.
 */
export function installTenantRouting(
  registry: SenderRegistry,
  platform: PlatformMessagingConfig,
  directory: MessageSenderSource,
  secret: Uint8Array | null,
): TenantRoutingOutcome {
  const email = registry.for("email");
  const sms = registry.for("sms");
  const routeEmail = email !== null && platform.ses !== null;
  const routeSms = sms !== null && platform.twilio !== null;
  if (routeEmail && platform.ses !== null)
    registry.register(new TenantRoutedEmailSender(email, platform.ses, directory));
  if (routeSms && platform.twilio !== null)
    registry.register(new TenantRoutedSmsSender(sms, platform.twilio, directory, secret));
  return { email: routeEmail, sms: routeSms };
}
