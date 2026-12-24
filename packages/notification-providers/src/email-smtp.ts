import {
  CHANNEL_CAPABILITIES,
  type DeliveryOutcome,
  type NotificationChannel,
  type ProviderKind,
} from "@crossengin/notifications";

import {
  defaultEmailComposer,
  type ChannelSender,
  type EmailComposer,
  type SendRequest,
  type SendResult,
} from "./email-ses.js";
import { buildMimeMessage } from "./email-mime.js";
import {
  channelMismatch,
  PLAIN_EMAIL_PATTERN,
  providerResult,
  RECIPIENT_NOT_AN_EMAIL_ERROR_CODE,
  refusedBeforeSend,
} from "./provider-http.js";
import {
  isSafeSmtpValue,
  sendSmtpMessage,
  smtpQueueId,
  type SmtpClientOptions,
  type SmtpReply,
  type SmtpSecurity,
  type SmtpStage,
} from "./smtp-client.js";

/*
 * The `smtp_relay` email provider (ADR-0605): any SMTP submission service — a company's own relay,
 * Microsoft 365 / Google Workspace SMTP relay, an SES or Mailgun SMTP endpoint, a postfix sidecar.
 *
 * Classification follows the reply code and, where the server sent one, the RFC 3463 enhanced code,
 * by the stage that failed, because the same `550` means different things at different stages:
 *
 * - any `4xx`: retryable — `rate_limited` when the enhanced code is `4.7.x` (the policy/rate class
 *   relays use for throttling), else `failed`;
 * - `5xx` at RCPT with an enhanced `5.1.x` (bad mailbox/address) or `5.2.1` (mailbox disabled), or
 *   with no enhanced code at all and a mailbox reply (`550`/`551`/`553`): `bounced_hard`;
 * - `5xx` at greeting, EHLO, STARTTLS, AUTH or MAIL FROM: `failed` — our configuration (credentials,
 *   a sender the relay will not accept, a relay that refuses us), retryable per ADR-0274;
 * - any other `5xx` (a policy refusal at RCPT, a message refused after DATA): `dropped`;
 * - a refusal of ours with no server reply (no STARTTLS, no AUTH mechanism, an over-size message):
 *   `failed` for a configuration we can fix, `dropped` for a message that is simply too large.
 */

const CONFIGURATION_STAGES: ReadonlySet<SmtpStage> = new Set([
  "greeting",
  "ehlo",
  "starttls",
  "auth",
  "mail",
]);

export function classifySmtpRefusal(
  stage: SmtpStage,
  reply: SmtpReply | null,
): { readonly outcome: DeliveryOutcome; readonly errorCode: string } {
  if (reply === null) {
    if (stage === "message") return { outcome: "dropped", errorCode: "smtp_message_too_large" };
    return { outcome: "failed", errorCode: `smtp_${stage}_refused_locally` };
  }
  const { code, enhanced } = reply;
  const suffix =
    enhanced === null ? String(code) : `${String(code)}_${enhanced.replace(/\./g, "_")}`;
  if (code >= 400 && code < 500) {
    return {
      outcome: enhanced?.startsWith("4.7.") === true ? "rate_limited" : "failed",
      errorCode: `smtp_${suffix}`,
    };
  }
  if (CONFIGURATION_STAGES.has(stage))
    return { outcome: "failed", errorCode: `smtp_${stage}_${suffix}` };
  if (stage === "rcpt") {
    const mailboxEnhanced =
      enhanced !== null && (enhanced.startsWith("5.1.") || enhanced === "5.2.1");
    const mailboxBare = enhanced === null && (code === 550 || code === 551 || code === 553);
    if (mailboxEnhanced || mailboxBare)
      return { outcome: "bounced_hard", errorCode: `smtp_${suffix}` };
  }
  return { outcome: "dropped", errorCode: `smtp_${suffix}` };
}

export interface SmtpEmailSenderOptions {
  readonly host: string;
  readonly port: number;
  readonly security: SmtpSecurity;
  readonly username?: string;
  readonly password?: string;
  readonly fromAddress: string;
  readonly fromName?: string;
  /** The EHLO name; the sender domain by default. */
  readonly heloName?: string;
  readonly tlsCa?: string;
  readonly connectTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly compose?: EmailComposer;
  readonly clock?: () => Date;
  /** Injected for tests; defaults to the real client. */
  readonly transport?: typeof sendSmtpMessage;
  readonly connector?: SmtpClientOptions["connector"];
}

export class SmtpEmailSender implements ChannelSender {
  readonly channel: NotificationChannel = "email";
  readonly provider: ProviderKind = "smtp_relay";
  private readonly client: SmtpClientOptions;
  private readonly fromAddress: string;
  private readonly fromName: string | null;
  private readonly compose: EmailComposer;
  private readonly clock: () => Date;
  private readonly transport: typeof sendSmtpMessage;

  constructor(opts: SmtpEmailSenderOptions) {
    if (!/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:.]+\]$/.test(opts.host)) {
      throw new Error("SmtpEmailSender: host must be a host name or a bracketed address");
    }
    if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
      throw new Error("SmtpEmailSender: port must be 1..65535");
    }
    if (!PLAIN_EMAIL_PATTERN.test(opts.fromAddress)) {
      throw new Error("SmtpEmailSender: fromAddress must be a plain email address");
    }
    if ((opts.username === undefined) !== (opts.password === undefined)) {
      throw new Error("SmtpEmailSender: username and password go together");
    }
    if (opts.username !== undefined && opts.security === "none") {
      // Refused here as well as in the client, so the misconfiguration costs the channel at boot
      // rather than every send: credentials never travel in cleartext.
      throw new Error(
        "SmtpEmailSender: a username needs security starttls or tls; credentials are never sent in cleartext",
      );
    }
    const domain = opts.fromAddress.slice(opts.fromAddress.lastIndexOf("@") + 1);
    const heloName = opts.heloName ?? domain;
    if (!isSafeSmtpValue(heloName))
      throw new Error("SmtpEmailSender: heloName is not a valid host name");
    this.client = {
      host: opts.host.replace(/^\[|\]$/g, ""),
      port: opts.port,
      security: opts.security,
      ...(opts.username !== undefined
        ? { username: opts.username, password: opts.password ?? "" }
        : {}),
      heloName,
      maxMessageBytes: CHANNEL_CAPABILITIES.email.maxBodyBytes,
      ...(opts.connectTimeoutMs !== undefined ? { connectTimeoutMs: opts.connectTimeoutMs } : {}),
      ...(opts.commandTimeoutMs !== undefined ? { commandTimeoutMs: opts.commandTimeoutMs } : {}),
      ...(opts.tlsCa !== undefined ? { tls: { ca: opts.tlsCa } } : {}),
      ...(opts.connector !== undefined ? { connector: opts.connector } : {}),
    };
    this.fromAddress = opts.fromAddress;
    this.fromName = opts.fromName ?? null;
    this.compose = opts.compose ?? defaultEmailComposer;
    this.clock = opts.clock ?? ((): Date => new Date());
    this.transport = opts.transport ?? sendSmtpMessage;
  }

  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "email") return channelMismatch(this.provider, request.channel);
    if (!PLAIN_EMAIL_PATTERN.test(request.recipientAddress)) {
      return refusedBeforeSend(
        this.provider,
        RECIPIENT_NOT_AN_EMAIL_ERROR_CODE,
        `recipient address (${request.recipientAddress.length.toString()} chars) is not a plain email address`,
      );
    }
    const mime = buildMimeMessage({
      composed: this.compose(request),
      fromAddress: this.fromAddress,
      defaultFromName: this.fromName,
      to: request.recipientAddress,
      now: this.clock(),
      // Bounce messages quote the original headers, so a DSN can still be tied to its dispatch.
      correlation: {
        "X-CrossEngin-Dispatch": request.dispatchId,
        "X-CrossEngin-Tenant": request.tenantId,
      },
    });
    const outcome = await this.transport(this.client, {
      from: this.fromAddress,
      to: request.recipientAddress,
      message: mime.message,
    });
    if (outcome.ok) {
      return providerResult(this.provider, {
        outcome: "delivered",
        providerMessageId: smtpQueueId(outcome.reply) ?? mime.messageId,
        bytesSent: outcome.bytes,
      });
    }
    const classified = classifySmtpRefusal(outcome.stage, outcome.reply);
    // The server's reply text names the stage's problem ("5.1.1 user unknown"); it may quote the
    // recipient back, so only the code and the stage reach the record, never the server's prose.
    return providerResult(this.provider, {
      ...classified,
      bytesSent: outcome.bytes,
      errorMessage:
        outcome.reply === null
          ? outcome.reason
          : `${outcome.reason} (${String(outcome.reply.code)}${outcome.reply.enhanced !== null ? ` ${outcome.reply.enhanced}` : ""})`,
    });
  }
}
