import {
  ApnsPushSender,
  AwsEumSmsSender,
  BIRD_SMS_CATEGORIES,
  BirdSmsSender,
  ExpoPushSender,
  MailgunEmailSender,
  MAX_VOICE_REPEAT_COUNT,
  normalizePrivateKeyPem,
  PostmarkEmailSender,
  SendGridEmailSender,
  SMTP_SECURITY_MODES,
  SmtpEmailSender,
  SnsSmsSender,
  VonageSmsSender,
  VonageVoiceSender,
  type EmailComposer,
  type SmsComposer,
  type SmtpSecurity,
  type VoiceComposer,
} from "@crossengin/notification-providers";

import type { ChannelSender } from "./delivery-senders.js";

/*
 * The providers ADR-0605 added, built from the environment — never from argv, for ADR-0301's reason:
 * every value here but the sender identity is a credential.
 *
 * Each builder follows the shape of `buildSes`/`buildTwilio`: it returns the sender, or `null` after
 * pushing the reason onto `notes` — what is missing, or the constructor's own refusal. Whether that
 * `null` costs the channel quietly or refuses the boot is `delivery-senders-env.ts`' decision, made
 * from whether the operator declared the provider; a builder only says what it found.
 *
 * Every provider's variables carry its own prefix, so the presence of one provider's settings is
 * never mistaken for another's — the shared AWS credentials are the one exception and are therefore
 * not in any presence list (`SNS_*` and `AWS_SMS_*` say which AWS service is meant).
 */

export interface ProviderBuildContext {
  readonly env: NodeJS.ProcessEnv;
  readonly notes: string[];
  readonly composeEmail: EmailComposer;
  readonly composeSms: SmsComposer;
  readonly composeVoice: VoiceComposer;
}

export function envValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function attempt<T>(label: string, notes: string[], build: () => T): T | null {
  try {
    return build();
  } catch (error) {
    notes.push(
      `${label}: refused its configuration: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function missing(ctx: ProviderBuildContext, label: string, required: readonly string[]): boolean {
  const absent = required.filter((n) => envValue(ctx.env, n) === null);
  if (absent.length === 0) return false;
  ctx.notes.push(`${label}: needs ${absent.join(", ")}`);
  return true;
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return envValue(env, name) ?? undefined;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

export const SENDGRID_VARS = [
  "SENDGRID_API_KEY",
  "SENDGRID_FROM_ADDRESS",
  "SENDGRID_FROM_NAME",
  "SENDGRID_BASE_URL",
] as const;
export const MAILGUN_VARS = [
  "MAILGUN_API_KEY",
  "MAILGUN_DOMAIN",
  "MAILGUN_FROM_ADDRESS",
  "MAILGUN_FROM_NAME",
  "MAILGUN_BASE_URL",
] as const;
export const POSTMARK_VARS = [
  "POSTMARK_SERVER_TOKEN",
  "POSTMARK_FROM_ADDRESS",
  "POSTMARK_FROM_NAME",
  "POSTMARK_MESSAGE_STREAM",
  "POSTMARK_BASE_URL",
] as const;
export const SMTP_VARS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURITY",
  "SMTP_USERNAME",
  "SMTP_PASSWORD",
  "SMTP_FROM_ADDRESS",
  "SMTP_FROM_NAME",
  "SMTP_HELO_NAME",
  "SMTP_TLS_CA",
] as const;

export function buildSendGrid(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "email (SendGrid)";
  if (missing(ctx, label, ["SENDGRID_API_KEY", "SENDGRID_FROM_ADDRESS"])) return null;
  const { env } = ctx;
  return attempt(
    label,
    ctx.notes,
    () =>
      new SendGridEmailSender({
        apiKey: envValue(env, "SENDGRID_API_KEY") as string,
        fromAddress: envValue(env, "SENDGRID_FROM_ADDRESS") as string,
        ...(optional(env, "SENDGRID_FROM_NAME") !== undefined
          ? { fromName: optional(env, "SENDGRID_FROM_NAME") }
          : {}),
        ...(optional(env, "SENDGRID_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "SENDGRID_BASE_URL") }
          : {}),
        compose: ctx.composeEmail,
      }),
  );
}

export function buildMailgun(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "email (Mailgun)";
  if (missing(ctx, label, ["MAILGUN_API_KEY", "MAILGUN_DOMAIN", "MAILGUN_FROM_ADDRESS"]))
    return null;
  const { env } = ctx;
  return attempt(
    label,
    ctx.notes,
    () =>
      new MailgunEmailSender({
        apiKey: envValue(env, "MAILGUN_API_KEY") as string,
        domain: envValue(env, "MAILGUN_DOMAIN") as string,
        fromAddress: envValue(env, "MAILGUN_FROM_ADDRESS") as string,
        ...(optional(env, "MAILGUN_FROM_NAME") !== undefined
          ? { fromName: optional(env, "MAILGUN_FROM_NAME") }
          : {}),
        ...(optional(env, "MAILGUN_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "MAILGUN_BASE_URL") }
          : {}),
        compose: ctx.composeEmail,
      }),
  );
}

export function buildPostmark(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "email (Postmark)";
  if (missing(ctx, label, ["POSTMARK_SERVER_TOKEN", "POSTMARK_FROM_ADDRESS"])) return null;
  const { env } = ctx;
  return attempt(
    label,
    ctx.notes,
    () =>
      new PostmarkEmailSender({
        serverToken: envValue(env, "POSTMARK_SERVER_TOKEN") as string,
        fromAddress: envValue(env, "POSTMARK_FROM_ADDRESS") as string,
        ...(optional(env, "POSTMARK_FROM_NAME") !== undefined
          ? { fromName: optional(env, "POSTMARK_FROM_NAME") }
          : {}),
        ...(optional(env, "POSTMARK_MESSAGE_STREAM") !== undefined
          ? { messageStream: optional(env, "POSTMARK_MESSAGE_STREAM") }
          : {}),
        ...(optional(env, "POSTMARK_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "POSTMARK_BASE_URL") }
          : {}),
        compose: ctx.composeEmail,
      }),
  );
}

/** The port a security mode means when none is given: submission, submissions, and plain relay. */
export const SMTP_DEFAULT_PORT: Readonly<Record<SmtpSecurity, number>> = {
  starttls: 587,
  tls: 465,
  none: 25,
};

export function buildSmtp(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "email (SMTP relay)";
  if (missing(ctx, label, ["SMTP_HOST", "SMTP_FROM_ADDRESS"])) return null;
  const { env } = ctx;
  const rawSecurity = envValue(env, "SMTP_SECURITY") ?? "starttls";
  const security = SMTP_SECURITY_MODES.find((m) => m === rawSecurity);
  if (security === undefined) {
    ctx.notes.push(`${label}: SMTP_SECURITY must be one of ${SMTP_SECURITY_MODES.join(", ")}`);
    return null;
  }
  const rawPort = envValue(env, "SMTP_PORT");
  if (rawPort !== null && !/^\d{1,5}$/.test(rawPort)) {
    ctx.notes.push(`${label}: SMTP_PORT must be a whole number`);
    return null;
  }
  const username = envValue(env, "SMTP_USERNAME");
  const password = envValue(env, "SMTP_PASSWORD");
  if ((username === null) !== (password === null)) {
    // Refused rather than sending unauthenticated: an operator who set one of the pair meant to log in.
    ctx.notes.push(`${label}: SMTP_USERNAME and SMTP_PASSWORD go together`);
    return null;
  }
  return attempt(
    label,
    ctx.notes,
    () =>
      new SmtpEmailSender({
        host: envValue(env, "SMTP_HOST") as string,
        port: rawPort === null ? SMTP_DEFAULT_PORT[security] : Number.parseInt(rawPort, 10),
        security,
        ...(username !== null && password !== null ? { username, password } : {}),
        fromAddress: envValue(env, "SMTP_FROM_ADDRESS") as string,
        ...(optional(env, "SMTP_FROM_NAME") !== undefined
          ? { fromName: optional(env, "SMTP_FROM_NAME") }
          : {}),
        ...(optional(env, "SMTP_HELO_NAME") !== undefined
          ? { heloName: optional(env, "SMTP_HELO_NAME") }
          : {}),
        ...(optional(env, "SMTP_TLS_CA") !== undefined
          ? { tlsCa: normalizePrivateKeyPem(optional(env, "SMTP_TLS_CA") as string) }
          : {}),
        compose: ctx.composeEmail,
      }),
  );
}

// ---------------------------------------------------------------------------
// SMS
// ---------------------------------------------------------------------------

export const VONAGE_SMS_VARS = [
  "VONAGE_API_KEY",
  "VONAGE_API_SECRET",
  "VONAGE_SMS_FROM",
  "VONAGE_SMS_STATUS_CALLBACK_URL",
  "VONAGE_SMS_BASE_URL",
] as const;
export const SNS_VARS = [
  "SNS_REGION",
  "SNS_SENDER_ID",
  "SNS_ORIGINATION_NUMBER",
  "SNS_ENDPOINT_URL",
] as const;
export const AWS_SMS_VARS = [
  "AWS_SMS_REGION",
  "AWS_SMS_ORIGINATION_IDENTITY",
  "AWS_SMS_CONFIGURATION_SET",
  "AWS_SMS_ENDPOINT_URL",
] as const;
export const BIRD_VARS = [
  "BIRD_API_KEY",
  "BIRD_SMS_FROM",
  "BIRD_SMS_CATEGORY",
  "BIRD_BASE_URL",
] as const;

export function buildVonageSms(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "sms (Vonage)";
  if (missing(ctx, label, ["VONAGE_API_KEY", "VONAGE_API_SECRET", "VONAGE_SMS_FROM"])) return null;
  const { env } = ctx;
  const callback = optional(env, "VONAGE_SMS_STATUS_CALLBACK_URL");
  if (callback === undefined) {
    ctx.notes.push(
      `${label}: no VONAGE_SMS_STATUS_CALLBACK_URL, so delivery receipts will not reach /v1/notifications/bounces/{tenant}/vonage`,
    );
  }
  return attempt(
    label,
    ctx.notes,
    () =>
      new VonageSmsSender({
        apiKey: envValue(env, "VONAGE_API_KEY") as string,
        apiSecret: envValue(env, "VONAGE_API_SECRET") as string,
        from: envValue(env, "VONAGE_SMS_FROM") as string,
        ...(callback !== undefined ? { statusCallbackUrl: callback } : {}),
        ...(optional(env, "VONAGE_SMS_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "VONAGE_SMS_BASE_URL") }
          : {}),
        compose: ctx.composeSms,
      }),
  );
}

function awsCredentials(env: NodeJS.ProcessEnv): {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
} {
  const sessionToken = optional(env, "AWS_SESSION_TOKEN");
  return {
    accessKeyId: envValue(env, "AWS_ACCESS_KEY_ID") as string,
    secretAccessKey: envValue(env, "AWS_SECRET_ACCESS_KEY") as string,
    ...(sessionToken !== undefined ? { sessionToken } : {}),
  };
}

export function buildSns(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "sms (Amazon SNS)";
  if (missing(ctx, label, ["SNS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]))
    return null;
  const { env } = ctx;
  ctx.notes.push(
    `${label}: SNS has no per-message delivery receipt over HTTP (its delivery logs go to CloudWatch), so no carrier failure will reach /v1/notifications/bounces`,
  );
  return attempt(
    label,
    ctx.notes,
    () =>
      new SnsSmsSender({
        region: envValue(env, "SNS_REGION") as string,
        credentials: awsCredentials(env),
        ...(optional(env, "SNS_SENDER_ID") !== undefined
          ? { senderId: optional(env, "SNS_SENDER_ID") }
          : {}),
        ...(optional(env, "SNS_ORIGINATION_NUMBER") !== undefined
          ? { originationNumber: optional(env, "SNS_ORIGINATION_NUMBER") }
          : {}),
        ...(optional(env, "SNS_ENDPOINT_URL") !== undefined
          ? { baseUrl: optional(env, "SNS_ENDPOINT_URL") }
          : {}),
        compose: ctx.composeSms,
      }),
  );
}

export function buildAwsEum(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "sms (AWS End User Messaging)";
  if (missing(ctx, label, ["AWS_SMS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]))
    return null;
  const { env } = ctx;
  const configurationSet = optional(env, "AWS_SMS_CONFIGURATION_SET");
  if (configurationSet === undefined) {
    ctx.notes.push(
      `${label}: no AWS_SMS_CONFIGURATION_SET, so no SMS event can reach /v1/notifications/bounces/{tenant}/aws_sms`,
    );
  }
  return attempt(
    label,
    ctx.notes,
    () =>
      new AwsEumSmsSender({
        region: envValue(env, "AWS_SMS_REGION") as string,
        credentials: awsCredentials(env),
        ...(optional(env, "AWS_SMS_ORIGINATION_IDENTITY") !== undefined
          ? { originationIdentity: optional(env, "AWS_SMS_ORIGINATION_IDENTITY") }
          : {}),
        ...(configurationSet !== undefined ? { configurationSetName: configurationSet } : {}),
        ...(optional(env, "AWS_SMS_ENDPOINT_URL") !== undefined
          ? { baseUrl: optional(env, "AWS_SMS_ENDPOINT_URL") }
          : {}),
        compose: ctx.composeSms,
      }),
  );
}

export function buildBird(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "sms (Bird)";
  if (missing(ctx, label, ["BIRD_API_KEY"])) return null;
  const { env } = ctx;
  const rawCategory = optional(env, "BIRD_SMS_CATEGORY");
  const category =
    rawCategory === undefined ? undefined : BIRD_SMS_CATEGORIES.find((c) => c === rawCategory);
  if (rawCategory !== undefined && category === undefined) {
    ctx.notes.push(`${label}: BIRD_SMS_CATEGORY must be one of ${BIRD_SMS_CATEGORIES.join(", ")}`);
    return null;
  }
  return attempt(
    label,
    ctx.notes,
    () =>
      new BirdSmsSender({
        apiKey: envValue(env, "BIRD_API_KEY") as string,
        ...(optional(env, "BIRD_SMS_FROM") !== undefined
          ? { from: optional(env, "BIRD_SMS_FROM") }
          : {}),
        ...(category !== undefined ? { category: category } : {}),
        ...(optional(env, "BIRD_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "BIRD_BASE_URL") }
          : {}),
        compose: ctx.composeSms,
      }),
  );
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

export const APNS_VARS = [
  "APNS_TEAM_ID",
  "APNS_KEY_ID",
  "APNS_PRIVATE_KEY",
  "APNS_TOPIC",
  "APNS_ENVIRONMENT",
  "APNS_ORIGIN",
] as const;
export const EXPO_VARS = ["EXPO_PUSH_ACCESS_TOKEN", "EXPO_PUSH_BASE_URL"] as const;

export function buildApns(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "push_mobile (APNs)";
  if (missing(ctx, label, ["APNS_TEAM_ID", "APNS_KEY_ID", "APNS_PRIVATE_KEY", "APNS_TOPIC"]))
    return null;
  const { env } = ctx;
  const environment = envValue(env, "APNS_ENVIRONMENT") ?? "production";
  if (environment !== "production" && environment !== "sandbox") {
    ctx.notes.push(`${label}: APNS_ENVIRONMENT must be production or sandbox`);
    return null;
  }
  return attempt(
    label,
    ctx.notes,
    () =>
      new ApnsPushSender({
        teamId: envValue(env, "APNS_TEAM_ID") as string,
        keyId: envValue(env, "APNS_KEY_ID") as string,
        privateKeyPem: normalizePrivateKeyPem(envValue(env, "APNS_PRIVATE_KEY") as string),
        topic: envValue(env, "APNS_TOPIC") as string,
        environment,
        ...(optional(env, "APNS_ORIGIN") !== undefined
          ? { origin: optional(env, "APNS_ORIGIN") }
          : {}),
      }),
  );
}

export function buildExpo(ctx: ProviderBuildContext): ChannelSender | null {
  const { env } = ctx;
  return attempt(
    "push_mobile (Expo)",
    ctx.notes,
    () =>
      new ExpoPushSender({
        ...(optional(env, "EXPO_PUSH_ACCESS_TOKEN") !== undefined
          ? { accessToken: optional(env, "EXPO_PUSH_ACCESS_TOKEN") }
          : {}),
        ...(optional(env, "EXPO_PUSH_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "EXPO_PUSH_BASE_URL") }
          : {}),
      }),
  );
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

export const VONAGE_VOICE_VARS = [
  "VONAGE_APPLICATION_ID",
  "VONAGE_PRIVATE_KEY",
  "VONAGE_VOICE_FROM_NUMBER",
  "VONAGE_VOICE_EVENT_URL",
  "VONAGE_VOICE_REPEAT_COUNT",
  "VONAGE_VOICE_LANGUAGE",
  "VONAGE_VOICE_BASE_URL",
] as const;

export function buildVonageVoice(ctx: ProviderBuildContext): ChannelSender | null {
  const label = "voice (Vonage)";
  if (
    missing(ctx, label, ["VONAGE_APPLICATION_ID", "VONAGE_PRIVATE_KEY", "VONAGE_VOICE_FROM_NUMBER"])
  )
    return null;
  const { env } = ctx;
  const rawRepeat = envValue(env, "VONAGE_VOICE_REPEAT_COUNT");
  if (rawRepeat !== null && !/^\d+$/.test(rawRepeat)) {
    ctx.notes.push(
      `${label}: VONAGE_VOICE_REPEAT_COUNT must be a whole number in 1..${String(MAX_VOICE_REPEAT_COUNT)}`,
    );
    return null;
  }
  if (optional(env, "VONAGE_VOICE_EVENT_URL") === undefined) {
    ctx.notes.push(
      `${label}: no VONAGE_VOICE_EVENT_URL, so no call event can reach /v1/notifications/bounces/{tenant}/vonage_voice` +
        " and a number that no longer exists is called again on every notice",
    );
  }
  return attempt(
    label,
    ctx.notes,
    () =>
      new VonageVoiceSender({
        applicationId: envValue(env, "VONAGE_APPLICATION_ID") as string,
        privateKeyPem: normalizePrivateKeyPem(envValue(env, "VONAGE_PRIVATE_KEY") as string),
        fromNumber: envValue(env, "VONAGE_VOICE_FROM_NUMBER") as string,
        ...(optional(env, "VONAGE_VOICE_EVENT_URL") !== undefined
          ? { eventUrl: optional(env, "VONAGE_VOICE_EVENT_URL") }
          : {}),
        ...(rawRepeat !== null ? { repeatCount: Number.parseInt(rawRepeat, 10) } : {}),
        ...(optional(env, "VONAGE_VOICE_LANGUAGE") !== undefined
          ? { language: optional(env, "VONAGE_VOICE_LANGUAGE") }
          : {}),
        ...(optional(env, "VONAGE_VOICE_BASE_URL") !== undefined
          ? { baseUrl: optional(env, "VONAGE_VOICE_BASE_URL") }
          : {}),
        compose: ctx.composeVoice,
      }),
  );
}
