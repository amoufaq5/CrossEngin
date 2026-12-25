import {
  FcmPushSender,
  MACHINE_DETECTION_MODES,
  MAX_VOICE_REPEAT_COUNT,
  MetadataServerFcmTokenProvider,
  SesEmailSender,
  ServiceAccountFcmTokenProvider,
  TwilioSmsSender,
  TwilioVoiceSender,
  WebPushClient,
  defaultEmailComposer,
  defaultSmsComposer,
  defaultVoiceComposer,
  normalizePrivateKeyPem,
  parseServiceAccountJson,
  type EmailComposer,
  type MachineDetectionMode,
  type SmsComposer,
  type VoiceComposer,
  isNativePushProvider,
  type NativePushProvider,
} from "@crossengin/notification-providers";

import type { NotificationChannel } from "@crossengin/notifications";

import {
  InAppSender,
  SenderRegistry,
  dispatchContentOf,
  type ChannelSender,
} from "./delivery-senders.js";
import type { PushSubscriptionSource } from "./push-subscription-store.js";
import type { DeviceTokenSource } from "./device-token-store.js";
import { NativePushChannelSender } from "./native-push-sender.js";
import {
  AWS_SMS_VARS,
  APNS_VARS,
  BIRD_VARS,
  EXPO_VARS,
  MAILGUN_VARS,
  POSTMARK_VARS,
  SENDGRID_VARS,
  SMTP_VARS,
  SNS_VARS,
  VONAGE_SMS_VARS,
  VONAGE_VOICE_VARS,
  buildApns,
  buildAwsEum,
  buildBird,
  buildExpo,
  buildMailgun,
  buildPostmark,
  buildSendGrid,
  buildSmtp,
  buildSns,
  buildVonageSms,
  buildVonageVoice,
  type ProviderBuildContext,
} from "./delivery-providers-env.js";
import {
  WEB_PUSH_PRIVATE_KEY_VAR,
  WEB_PUSH_SUBJECT_VAR,
  resolveWebPushConfig,
  type WebPushConfig,
} from "./web-push-env.js";
import { WEB_PUSH_PROVIDER, WebPushChannelSender } from "./web-push-sender.js";

/**
 * The composers every provider is built with: the dispatch's rendered template when the drain could
 * render one (`delivery-content.ts`, where the per-channel escaping happens), and the provider's own
 * identifier-only notice otherwise. Push takes none — a push payload may not vary with content
 * (ADR-0310) — so `FcmPushSender` keeps its own.
 */
export const renderedEmailComposer: EmailComposer = (request) => {
  const content = dispatchContentOf(request);
  if (content === null) return defaultEmailComposer(request);
  const fromName = content.sender?.fromName ?? null;
  const replyTo = content.sender?.replyTo ?? null;
  return {
    subject: content.subject,
    textBody: content.body,
    ...(content.htmlBody !== null ? { htmlBody: content.htmlBody } : {}),
    // A tenant's display name before the platform's verified address, and its reply-to (ADR-0568).
    ...(fromName !== null ? { fromName } : {}),
    ...(replyTo !== null ? { replyTo } : {}),
    ...(content.headers !== undefined && content.headers.length > 0
      ? { headers: content.headers }
      : {}),
  };
};

export const renderedSmsComposer: SmsComposer = (request) =>
  dispatchContentOf(request)?.body ?? defaultSmsComposer(request);

export const renderedVoiceComposer: VoiceComposer = (request) =>
  dispatchContentOf(request)?.body ?? defaultVoiceComposer(request);

/**
 * Builds the channel senders from the environment.
 *
 * From the environment and not from CLI flags, because every one of these values but the sender
 * identity is a credential, and a process's argv is readable by anyone who can run `ps`. The AI
 * providers already resolve this way (`buildDesignProviderFromEnv`); `--stripe-api-key` does not,
 * which is a weakness this does not copy.
 *
 * Absent configuration is not an error. A deployment that wants only in-app notices is the default,
 * and `in_app` is always registered — so the registry never comes back empty and a delivery for an
 * unconfigured channel is refused by `unroutedResult` with `no_sender_configured`. That outcome is
 * retryable, which buys the drain's backoff ladder and nothing more: the fifth attempt is recorded
 * `dropped` (about 450s of backoff at the drain's defaults), so a sender configured after that
 * delivers none of the backlog. And a registered sender is not a working channel: whether anything
 * produces a dispatch on it is `notification-channel-survey.ts`' question, not this module's.
 */
export interface SenderWiringReport {
  readonly channels: readonly string[];
  /** Why a channel the operator plainly meant to configure was not registered. */
  readonly skipped: readonly string[];
  /**
   * Web Push's configuration when its sender is registered on `push_mobile` (ADR-0579), which is
   * what the subscription routes hand a browser (the public key) and the boot line names; null when
   * Web Push is not configured or could not be registered.
   */
  readonly webPush: WebPushConfig | null;
  /** The provider behind each channel that has one, and whether it was declared or inferred (ADR-0605). */
  readonly selections: readonly ProviderSelection[];
  /**
   * The native push provider whose sender reaches people through their registered device tokens
   * (ADR-0624), or null when `push_mobile` is Web Push, unregistered, or a native provider with no
   * token store behind it. What the recipient resolver reads to know whose tokens to look for.
   */
  readonly nativePush: NativePushProvider | null;
}

export interface BuiltSenderRegistry {
  readonly registry: SenderRegistry;
  readonly report: SenderWiringReport;
  /**
   * The platform's own SES and Twilio settings, for a company's own sender to be built from
   * (ADR-0587): the same account and credentials with the company's address or number. `null` for a
   * channel whose platform sender was not registered — a company's own sender needs the platform's
   * account behind it, and with no platform channel no notice copy is written on it at all.
   */
  readonly platform: PlatformMessagingConfig;
}

export interface PlatformSesConfig {
  readonly region: string;
  readonly credentials: {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  };
  readonly fromAddress: string;
  readonly fromName: string | null;
  readonly configurationSetName: string | null;
  readonly baseUrl: string | null;
}

export interface PlatformTwilioConfig {
  readonly accountSid: string;
  /** Exactly one credential form, as `TwilioSmsSender` takes it. */
  readonly credential:
    | { readonly kind: "api_key"; readonly apiKeySid: string; readonly apiKeySecret: string }
    | { readonly kind: "auth_token"; readonly authToken: string };
  readonly statusCallbackUrl: string | null;
  readonly baseUrl: string | null;
}

export interface PlatformMessagingConfig {
  readonly ses: PlatformSesConfig | null;
  readonly twilio: PlatformTwilioConfig | null;
}

function value(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * True when the operator has clearly started configuring a channel. Used to tell "not wanted" from
 * "wanted but incomplete" — the second deserves a warning, because silently sending nothing is how a
 * notification stack looks healthy while reaching no one.
 */
function anyPresent(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  return names.some((n) => value(env, n) !== null);
}

const SES_VARS = [
  "SES_REGION",
  "SES_FROM_ADDRESS",
  "SES_CONFIGURATION_SET",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
] as const;

const TWILIO_VARS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_FROM_NUMBER",
  "TWILIO_MESSAGING_SERVICE_SID",
] as const;

const FCM_VARS = [
  "FCM_PROJECT_ID",
  "FCM_CREDENTIAL_SOURCE",
  "FCM_SERVICE_ACCOUNT_JSON",
  "FCM_SERVICE_ACCOUNT_CLIENT_EMAIL",
  "FCM_SERVICE_ACCOUNT_PRIVATE_KEY",
  "FCM_METADATA_ENDPOINT",
  "FCM_METADATA_SERVICE_ACCOUNT",
  // Endpoint overrides. They were missing from this list, which made them the only two
  // `FCM_*` variables whose presence did not count as evidence that an operator had started
  // configuring push — so setting an override and forgetting `FCM_PROJECT_ID` skipped the channel
  // in silence, where every other half-configuration says what it needs. They belong here for the
  // same reason `FCM_METADATA_ENDPOINT` does: this list answers "did somebody mean to set this
  // up?", not "is this sufficient to construct a sender".
  "FCM_TOKEN_ENDPOINT",
  "FCM_BASE_URL",
] as const;

/**
 * Where an FCM access token comes from. Two routes, named rather than probed for.
 *
 * `service_account` is a key file; `metadata_server` is the GCE/GKE instance metadata server, which
 * is the configuration Google recommends and the one where there *is* no key file — with workload
 * identity the platform holds the credential and the network position is the credential.
 */
const FCM_CREDENTIAL_SOURCES = ["service_account", "metadata_server"] as const;
type FcmCredentialSource = (typeof FCM_CREDENTIAL_SOURCES)[number];

/**
 * Voice's **own** variables, and only its own, so a deployment that configures SMS alone stays
 * silent about voice (`anyPresent` below is what makes "not wanted" differ from "wanted but
 * incomplete", and a shared name here would collapse the two).
 */
const TWILIO_VOICE_VARS = [
  "TWILIO_VOICE_FROM_NUMBER",
  "TWILIO_VOICE_ACCOUNT_SID",
  "TWILIO_VOICE_AUTH_TOKEN",
  "TWILIO_VOICE_API_KEY_SID",
  "TWILIO_VOICE_API_KEY_SECRET",
  "TWILIO_VOICE_STATUS_CALLBACK_URL",
  "TWILIO_VOICE_MACHINE_DETECTION",
  "TWILIO_VOICE_REPEAT_COUNT",
  "TWILIO_VOICE_LANGUAGE",
  "TWILIO_VOICE_BASE_URL",
] as const;

/**
 * Constructs a sender, turning a rejected option set into a skipped channel.
 *
 * The providers validate in their constructors — a secret too short to derive a signing key, a
 * sender identity that is ambiguous — and throw. Letting that escape would mean a typo in one
 * credential takes down the whole API at boot, when the notification stack is not what the API is
 * for. So a refused sender costs that channel and nothing else, and the reason is reported.
 */
function construct<T>(label: string, skipped: string[], build: () => T): T | null {
  try {
    return build();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    skipped.push(`${label}: refused its configuration: ${reason}`);
    return null;
  }
}

function buildSes(
  env: NodeJS.ProcessEnv,
  skipped: string[],
): { readonly sender: ChannelSender; readonly config: PlatformSesConfig } | null {
  const region = value(env, "SES_REGION");
  const accessKeyId = value(env, "AWS_ACCESS_KEY_ID");
  const secretAccessKey = value(env, "AWS_SECRET_ACCESS_KEY");
  const fromAddress = value(env, "SES_FROM_ADDRESS");
  if (region === null || accessKeyId === null || secretAccessKey === null || fromAddress === null) {
    if (anyPresent(env, SES_VARS)) {
      skipped.push(
        "email (SES): needs SES_REGION, SES_FROM_ADDRESS, AWS_ACCESS_KEY_ID and " +
          "AWS_SECRET_ACCESS_KEY; partial configuration is ignored rather than guessed",
      );
    }
    return null;
  }
  // An endpoint override is a deployment concern, not a credential: SES is reachable through a VPC
  // interface endpoint and some networks only allow egress via a proxy. Same reasoning as the AI
  // providers' custom base URL (ADR-0280), and it is what makes this path verifiable against a local
  // endpoint instead of only against a fake.
  const baseUrl = value(env, "SES_ENDPOINT_URL");
  const sessionToken = value(env, "AWS_SESSION_TOKEN");
  const fromName = value(env, "SES_FROM_NAME");
  const configurationSetName = value(env, "SES_CONFIGURATION_SET");
  if (configurationSetName === null) {
    // Not fatal, but without a configuration set SES has no event destination, so no bounce ever
    // reaches the webhook and a hard-bounced address is retried forever.
    skipped.push(
      "email (SES): no SES_CONFIGURATION_SET, so bounces will not reach /v1/notifications/bounces",
    );
  }
  const config: PlatformSesConfig = {
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken !== null ? { sessionToken } : {}),
    },
    fromAddress,
    fromName,
    configurationSetName,
    baseUrl,
  };
  const sender = construct("email (SES)", skipped, () =>
    sesSenderFrom(config, renderedEmailComposer),
  );
  return sender === null ? null : { sender, config };
}

/**
 * An SES sender from the platform's settings, with a different address or composer where a company's
 * own sender needs one (ADR-0587). The account, credentials, region and configuration set are always
 * the platform's: a company's domain is an identity in the platform's account, and its bounces reach
 * the platform's configuration set carrying the `tenant_id` tag every send already has.
 */
export function sesSenderFrom(
  config: PlatformSesConfig,
  compose: EmailComposer,
  override: { readonly fromAddress?: string; readonly fromName?: string | null } = {},
): SesEmailSender {
  const fromName = override.fromName !== undefined ? override.fromName : config.fromName;
  return new SesEmailSender({
    compose,
    region: config.region,
    credentials: config.credentials,
    fromAddress: override.fromAddress ?? config.fromAddress,
    ...(fromName !== null ? { fromName } : {}),
    ...(config.configurationSetName !== null
      ? { configurationSetName: config.configurationSetName }
      : {}),
    ...(config.baseUrl !== null ? { baseUrl: config.baseUrl } : {}),
  });
}

function buildTwilio(
  env: NodeJS.ProcessEnv,
  skipped: string[],
): { readonly sender: ChannelSender; readonly config: PlatformTwilioConfig } | null {
  const accountSid = value(env, "TWILIO_ACCOUNT_SID");
  const apiKeySid = value(env, "TWILIO_API_KEY_SID");
  const apiKeySecret = value(env, "TWILIO_API_KEY_SECRET");
  const authToken = value(env, "TWILIO_AUTH_TOKEN");
  const fromNumber = value(env, "TWILIO_FROM_NUMBER");
  const messagingServiceSid = value(env, "TWILIO_MESSAGING_SERVICE_SID");

  const hasCredential = (apiKeySid !== null && apiKeySecret !== null) || authToken !== null;
  const hasSender = fromNumber !== null || messagingServiceSid !== null;
  if (accountSid === null || !hasCredential || !hasSender) {
    if (anyPresent(env, TWILIO_VARS)) {
      skipped.push(
        "sms (Twilio): needs TWILIO_ACCOUNT_SID, a credential (TWILIO_API_KEY_SID + " +
          "TWILIO_API_KEY_SECRET, or TWILIO_AUTH_TOKEN) and a sender (TWILIO_FROM_NUMBER or " +
          "TWILIO_MESSAGING_SERVICE_SID)",
      );
    }
    return null;
  }
  // The provider takes exactly one sender identity, so two configured values have to be resolved
  // here rather than passed on. The messaging service wins: it is a pool that may contain this very
  // number, Twilio's own guidance for production traffic, and the one an operator adds *after*
  // starting with a single number — so it is the later intent of the two.
  const preferService = fromNumber !== null && messagingServiceSid !== null;
  if (preferService) {
    skipped.push(
      "sms (Twilio): both TWILIO_MESSAGING_SERVICE_SID and TWILIO_FROM_NUMBER are set; using the " +
        "messaging service and ignoring the number",
    );
  }

  const baseUrl = value(env, "TWILIO_BASE_URL");
  const statusCallbackUrl = value(env, "TWILIO_STATUS_CALLBACK_URL");
  if (statusCallbackUrl === null) {
    // Twilio reports delivery and carrier failure only to a status callback, so without one a
    // number that has stopped accepting messages never produces a suppression.
    skipped.push(
      "sms (Twilio): no TWILIO_STATUS_CALLBACK_URL, so carrier failures will not reach " +
        "/v1/notifications/bounces",
    );
  }
  const config: PlatformTwilioConfig = {
    accountSid,
    // An API key pair is preferred over the account's auth token: it is revocable on its own and
    // scoped, where the auth token is the account's root credential.
    credential:
      apiKeySid !== null && apiKeySecret !== null
        ? { kind: "api_key", apiKeySid, apiKeySecret }
        : { kind: "auth_token", authToken: authToken as string },
    statusCallbackUrl,
    baseUrl,
  };
  const sender = construct(
    "sms (Twilio)",
    skipped,
    () =>
      new TwilioSmsSender({
        compose: renderedSmsComposer,
        accountSid,
        ...(config.credential.kind === "api_key"
          ? { apiKeySid: config.credential.apiKeySid, apiKeySecret: config.credential.apiKeySecret }
          : { authToken: config.credential.authToken }),
        ...(messagingServiceSid !== null
          ? { messagingServiceSid }
          : { fromNumber: fromNumber as string }),
        ...(statusCallbackUrl !== null ? { statusCallbackUrl } : {}),
        ...(baseUrl !== null ? { baseUrl } : {}),
      }),
  );
  return sender === null ? null : { sender, config };
}

/*
 * Voice, which ADR-0310 built and nothing constructed (ADR-0328). `voice_call` had a sender, a
 * contract, templates and a dispatch ledger, and every delivery for it was refused
 * `no_sender_configured`.
 *
 * **The credential-sharing decision.** Voice shares the SMS sender's Twilio *account* and
 * credential by default, and takes its own caller id, which it never inherits. Both halves of that
 * are deliberate.
 *
 * Why it shares where ADR-0326's `PAGE_SMS_*` deliberately did not: that separation is about
 * *purpose*, not about Twilio. `SmsPageSender` exists to bypass preferences, suppressions and quiet
 * hours — a different job from delivering a tenant's notification, on a transport that must not be
 * able to acquire a reason not to arrive — so borrowing credentials configured for the notification
 * stack would have been exactly the implicit coupling ADR-0325 refused. `TwilioVoiceSender` is the
 * opposite case: it is a `ChannelSender` in that same notification stack, subject to the same
 * preferences, the same suppressions and the same drain, differing from `TwilioSmsSender` only in
 * the medium. Making an operator restate the same account sid and the same API key under a second
 * prefix would buy nothing and would add a second copy of a credential to rotate.
 *
 * Why the number is never inherited, and is required: `TWILIO_FROM_NUMBER` may legitimately be
 * unable to place a call. A short code, an alphanumeric sender id and a 10DLC number registered for
 * messaging are all valid SMS identities with no voice capability, and `TWILIO_FROM_NUMBER` may be
 * absent entirely because SMS is configured with a messaging service instead — which Calls has no
 * analogue for, so `TwilioVoiceSenderOptions.fromNumber` is required rather than one of two
 * identities. Defaulting it would produce a channel that registers at boot, looks healthy, and
 * fails on every call at the provider.
 *
 * And a deployment that *does* want a separate subaccount for voice can have one, per-variable. The
 * one thing that is refused is borrowing across accounts: if `TWILIO_VOICE_ACCOUNT_SID` names an
 * account other than the one SMS uses, a voice credential is required, because quietly presenting
 * one account's API key to another is a configuration mistake that only Twilio would catch.
 */
function buildTwilioVoice(env: NodeJS.ProcessEnv, skipped: string[]): ChannelSender | null {
  const fromNumber = value(env, "TWILIO_VOICE_FROM_NUMBER");
  const smsAccountSid = value(env, "TWILIO_ACCOUNT_SID");
  const voiceAccountSid = value(env, "TWILIO_VOICE_ACCOUNT_SID");
  const accountSid = voiceAccountSid ?? smsAccountSid;

  if (fromNumber === null || accountSid === null) {
    if (anyPresent(env, TWILIO_VOICE_VARS)) {
      skipped.push(
        "voice (Twilio): needs TWILIO_VOICE_FROM_NUMBER (a voice-capable caller id in E.164, " +
          "never inherited from TWILIO_FROM_NUMBER, which may be messaging-only) and an account " +
          "(TWILIO_ACCOUNT_SID, or TWILIO_VOICE_ACCOUNT_SID for a separate subaccount); partial " +
          "configuration is ignored rather than guessed",
      );
    }
    return null;
  }

  const credential = resolveVoiceCredential(env, {
    accountSid,
    sharesSmsAccount: smsAccountSid !== null && accountSid === smsAccountSid,
  });
  if (typeof credential === "string") {
    skipped.push(`voice (Twilio): ${credential}`);
    return null;
  }

  // Every one of these is refused rather than defaulted when it is malformed. A `repeatCount` of
  // `two` silently becoming 2, or an unknown detection mode silently becoming off, is a deployment
  // believing something about an automated phone call that is not true.
  const rawRepeatCount = value(env, "TWILIO_VOICE_REPEAT_COUNT");
  let repeatCount: number | null = null;
  if (rawRepeatCount !== null) {
    if (!/^\d+$/.test(rawRepeatCount)) {
      skipped.push(
        `voice (Twilio): TWILIO_VOICE_REPEAT_COUNT must be a whole number in 1..${String(MAX_VOICE_REPEAT_COUNT)}`,
      );
      return null;
    }
    repeatCount = Number.parseInt(rawRepeatCount, 10);
  }

  const rawMachineDetection = value(env, "TWILIO_VOICE_MACHINE_DETECTION");
  let machineDetection: MachineDetectionMode | null = null;
  if (rawMachineDetection !== null) {
    const mode = MACHINE_DETECTION_MODES.find((m) => m === rawMachineDetection);
    if (mode === undefined) {
      skipped.push(
        `voice (Twilio): TWILIO_VOICE_MACHINE_DETECTION must be one of ${MACHINE_DETECTION_MODES.join(", ")}`,
      );
      return null;
    }
    machineDetection = mode;
  }

  /*
   * Twilio reports a call's real outcome only to a status callback — the terminal `CallStatus`, its
   * `ErrorCode`, and `AnsweredBy` when machine detection is on. **Something consumes it now**
   * (ADR-0329): `twilio_voice` is the bounce webhook's third source, so a permanently undialable
   * number produces a real suppression, and this comment used to say the opposite because ADR-0310
   * left voice with no source at all.
   *
   * So it warns, like SMS's does, and for the same reason: without a callback URL no voice bounce
   * can ever arrive, and a channel that registers at boot and silently never suppresses is worse
   * than one that was skipped. What the warning names is the **path segment**, because the source
   * is declared by the URL the deployment configures rather than sniffed from the payload — posting
   * a call callback to `/twilio` would have it parsed as a *messaging* callback.
   */
  const statusCallbackUrl = value(env, "TWILIO_VOICE_STATUS_CALLBACK_URL");
  if (statusCallbackUrl === null) {
    skipped.push(
      "voice (Twilio): no TWILIO_VOICE_STATUS_CALLBACK_URL, so carrier failures will not reach " +
        "/v1/notifications/bounces/twilio_voice",
    );
  }
  const language = value(env, "TWILIO_VOICE_LANGUAGE");
  // The endpoint override falls back to SMS's: Calls and Messages are the same `api.twilio.com`
  // host, so a deployment behind one egress proxy should configure it once. Inheriting it is safe
  // in the way inheriting a credential across accounts is not — it is a route, not a secret.
  const baseUrl = value(env, "TWILIO_VOICE_BASE_URL") ?? value(env, "TWILIO_BASE_URL");

  return construct(
    "voice (Twilio)",
    skipped,
    () =>
      new TwilioVoiceSender({
        compose: renderedVoiceComposer,
        accountSid,
        ...credential,
        fromNumber,
        ...(statusCallbackUrl !== null ? { statusCallbackUrl } : {}),
        ...(machineDetection !== null ? { machineDetection } : {}),
        ...(repeatCount !== null ? { repeatCount } : {}),
        ...(language !== null ? { language } : {}),
        ...(baseUrl !== null ? { baseUrl } : {}),
      }),
  );
}

type TwilioCredential =
  | { readonly apiKeySid: string; readonly apiKeySecret: string }
  | { readonly authToken: string };

/**
 * Resolves voice's Twilio credential, or returns the reason it could not be.
 *
 * An API key pair is preferred over the account's auth token wherever both exist, for `buildTwilio`'s
 * reason: it is revocable on its own and scoped, where the auth token is the account's root
 * credential. Half a pair is refused rather than falling back to the auth token — the same rule and
 * the same reason, that silently substituting the root credential is a privilege escalation nobody
 * asked for.
 */
function resolveVoiceCredential(
  env: NodeJS.ProcessEnv,
  ctx: { readonly accountSid: string; readonly sharesSmsAccount: boolean },
): TwilioCredential | string {
  const apiKeySid = value(env, "TWILIO_VOICE_API_KEY_SID");
  const apiKeySecret = value(env, "TWILIO_VOICE_API_KEY_SECRET");
  const authToken = value(env, "TWILIO_VOICE_AUTH_TOKEN");

  if (apiKeySid !== null || apiKeySecret !== null) {
    return apiKeySid !== null && apiKeySecret !== null
      ? { apiKeySid, apiKeySecret }
      : "TWILIO_VOICE_API_KEY_SID and TWILIO_VOICE_API_KEY_SECRET go together; half a pair is " +
          "refused rather than falling back to an account auth token";
  }
  if (authToken !== null) return { authToken };

  if (!ctx.sharesSmsAccount) {
    return (
      "TWILIO_VOICE_ACCOUNT_SID names an account other than TWILIO_ACCOUNT_SID, so it needs its " +
      "own credential (TWILIO_VOICE_API_KEY_SID + TWILIO_VOICE_API_KEY_SECRET, or " +
      "TWILIO_VOICE_AUTH_TOKEN); one account's credential is never presented to another"
    );
  }

  const sharedKeySid = value(env, "TWILIO_API_KEY_SID");
  const sharedKeySecret = value(env, "TWILIO_API_KEY_SECRET");
  if (sharedKeySid !== null && sharedKeySecret !== null) {
    return { apiKeySid: sharedKeySid, apiKeySecret: sharedKeySecret };
  }
  const sharedAuthToken = value(env, "TWILIO_AUTH_TOKEN");
  if (sharedAuthToken !== null) return { authToken: sharedAuthToken };

  return (
    "no credential for the Twilio account; set TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET (shared " +
    "with sms) or TWILIO_VOICE_API_KEY_SID + TWILIO_VOICE_API_KEY_SECRET"
  );
}

/**
 * Mobile push, which ADR-0310 built and could not wire (ADR-0327).
 *
 * `FcmPushSender` has existed and been tested since ADR-0310 and `buildSenderRegistryFromEnv` never
 * constructed it, for one reason: FCM HTTP v1 wants a short-lived OAuth2 access token, and minting
 * one is a private key, a second endpoint and a refresh cache — "env vars cannot express an
 * `FcmAccessTokenProvider`". They can express the *credential*, and the provider is now a real
 * implementation, so this is the wiring that was missing rather than a guess.
 *
 * The service account arrives as the key file **verbatim** in one variable. Splitting it into three
 * is what produces the classic literal-`\n` private key that OpenSSL then refuses; a deployment that
 * does keep them in separate secrets can use the pair instead, and the provider normalises the PEM.
 * Either way it is a private key, which is the strongest case there is for ADR-0301's rule that
 * these come from the environment and never from argv.
 */
function buildFcm(env: NodeJS.ProcessEnv, skipped: string[]): ChannelSender | null {
  const projectId = value(env, "FCM_PROJECT_ID");
  const json = value(env, "FCM_SERVICE_ACCOUNT_JSON");
  const clientEmail = value(env, "FCM_SERVICE_ACCOUNT_CLIENT_EMAIL");
  const privateKeyPem = value(env, "FCM_SERVICE_ACCOUNT_PRIVATE_KEY");
  const hasKey = json !== null || (clientEmail !== null && privateKeyPem !== null);

  const declared = value(env, "FCM_CREDENTIAL_SOURCE");
  if (declared !== null && !isFcmCredentialSource(declared)) {
    skipped.push(
      `push_mobile (FCM): FCM_CREDENTIAL_SOURCE must be one of ${FCM_CREDENTIAL_SOURCES.join(", ")}`,
    );
    return null;
  }
  /*
   * The selection, and why it is asymmetric.
   *
   * A key file is unambiguous evidence of intent: there is no reason to set
   * `FCM_SERVICE_ACCOUNT_JSON` other than to use it, so that route stays inferred from its own
   * presence and existing deployments are unaffected. The metadata route is configured by
   * **nothing** — the network position is the credential — so there is no evidence to infer from,
   * and its absence of configuration is indistinguishable from "push was never wanted". That is the
   * one route that has to be *declared*, which is also why nothing here probes the metadata server
   * to find out: a boot-time link-local request would add this module's timeout to every start and
   * answer a question the deployment is better placed to answer than we are.
   */
  const source: FcmCredentialSource | null = declared ?? (hasKey ? "service_account" : null);
  const configured = source === "metadata_server" || hasKey;
  if (projectId === null || source === null || !configured) {
    if (anyPresent(env, FCM_VARS)) {
      skipped.push(
        "push_mobile (FCM): needs FCM_PROJECT_ID and a credential source — either " +
          "FCM_SERVICE_ACCOUNT_JSON, or both FCM_SERVICE_ACCOUNT_CLIENT_EMAIL and " +
          "FCM_SERVICE_ACCOUNT_PRIVATE_KEY, or FCM_CREDENTIAL_SOURCE=metadata_server on " +
          "GCE/GKE; partial configuration is ignored rather than guessed",
      );
    }
    return null;
  }
  if (source === "metadata_server" && hasKey) {
    // Two plausible configurations, resolved here rather than refused — `buildTwilio`'s rule for
    // two sender identities. The explicit declaration wins over inferred evidence, and the one that
    // lost is named, because a key left beside a metadata deployment is usually a stale secret.
    skipped.push(
      "push_mobile (FCM): FCM_CREDENTIAL_SOURCE=metadata_server, so the service-account key " +
        "configured beside it is ignored",
    );
  }

  const tokenEndpoint = value(env, "FCM_TOKEN_ENDPOINT");
  const metadataEndpoint = value(env, "FCM_METADATA_ENDPOINT");
  const metadataServiceAccount = value(env, "FCM_METADATA_SERVICE_ACCOUNT");
  const baseUrl = value(env, "FCM_BASE_URL");
  return construct("push_mobile (FCM)", skipped, () => {
    // Built here, inside `construct`, so a malformed key or a bad endpoint override costs this
    // channel and not the boot — both providers refuse at construction (an EC key, a non-https
    // token endpoint, a plaintext metadata endpoint off the instance) rather than at 3am, and
    // neither echoes credential material into the reason.
    const tokens: FcmTokenSource =
      source === "metadata_server"
        ? new MetadataServerFcmTokenProvider({
            ...(metadataEndpoint !== null ? { endpoint: metadataEndpoint } : {}),
            ...(metadataServiceAccount !== null ? { serviceAccount: metadataServiceAccount } : {}),
          })
        : buildServiceAccountTokens({
            json,
            clientEmail,
            privateKeyPem,
            tokenEndpoint,
          });
    return new FcmPushSender({
      projectId,
      accessToken: tokens.asProvider(),
      // So a credential FCM refuses is not re-presented on every send for the rest of its cached
      // lifetime (ADR-0327). Both routes answer it, which is what makes them interchangeable here.
      invalidateToken: () => tokens.invalidate(),
      ...(baseUrl !== null ? { baseUrl } : {}),
    });
  });
}

function isFcmCredentialSource(raw: string): raw is FcmCredentialSource {
  return (FCM_CREDENTIAL_SOURCES as readonly string[]).includes(raw);
}

/**
 * What this wiring needs of a token provider, which is all the two routes have in common.
 *
 * Structural on purpose: ADR-0310's seam is the bare function type `() => Promise<string>`, so
 * neither provider class can `implements` it, and naming the pair here keeps the selection above a
 * choice of constructor rather than a branch repeated at every use.
 */
interface FcmTokenSource {
  asProvider(): () => Promise<string>;
  invalidate(): void;
}

function buildServiceAccountTokens(input: {
  readonly json: string | null;
  readonly clientEmail: string | null;
  readonly privateKeyPem: string | null;
  readonly tokenEndpoint: string | null;
}): FcmTokenSource {
  const credentials =
    input.json !== null
      ? parseServiceAccountJson(input.json)
      : {
          clientEmail: input.clientEmail as string,
          // `parseServiceAccountJson` normalises the key it reads; the split form has to do the
          // same, or the literal-`\n` key an env var or Kubernetes secret produces — the most
          // common way this configuration goes wrong — is refused as undecodable.
          privateKeyPem: normalizePrivateKeyPem(input.privateKeyPem as string),
        };
  return new ServiceAccountFcmTokenProvider({
    credentials: {
      ...credentials,
      ...(input.tokenEndpoint !== null ? { tokenUri: input.tokenEndpoint } : {}),
    },
  });
}

/**
 * The registry the server actually delivers through: in-app always, plus whichever real channels the
 * environment fully configures.
 */
export interface SenderRegistryOptions {
  /**
   * Where Web Push reads a person's subscriptions and removes the ones a push service calls gone. A
   * Postgres store only: with none, Web Push is skipped with the reason even when it is configured.
   */
  readonly webPushSubscriptions?: PushSubscriptionSource;
  readonly onPushRemoveFailed?: (err: unknown) => void;
  /**
   * Where APNs, Expo and FCM read a person's device tokens and remove the ones the provider calls
   * gone (ADR-0624). A Postgres store only: with none, a native push provider is registered and
   * reaches nobody, and the boot says so.
   */
  readonly deviceTokens?: DeviceTokenSource;
  readonly onDeviceTokenRemoveFailed?: (err: unknown) => void;
}

/**
 * The variable that names a channel's provider (ADR-0605). One provider per channel: the registry
 * holds one sender per channel, and two configured email providers is a deployment that has not said
 * which one it sends from.
 */
export const NOTIFICATION_PROVIDER_VARS = {
  email: "NOTIFICATION_EMAIL_PROVIDER",
  sms: "NOTIFICATION_SMS_PROVIDER",
  push_mobile: "NOTIFICATION_PUSH_PROVIDER",
  voice_call: "NOTIFICATION_VOICE_PROVIDER",
} as const;
export type SelectableChannel = keyof typeof NOTIFICATION_PROVIDER_VARS;

/** The value that turns a channel off on purpose, whatever is configured beside it. */
export const NO_PROVIDER = "none";

/**
 * Every provider this binary can build, per channel, and the variables whose presence says an
 * operator meant to configure it. A presence list names only the provider's **own** variables: the
 * shared AWS credentials belong to three providers (SES, SNS, End User Messaging) and so are evidence
 * for none of them.
 *
 * `legacy` marks the providers built before ADR-0605. An inferred legacy provider that is half
 * configured keeps costing its channel with a warning rather than refusing the boot, because that is
 * what an existing deployment's boot has always done; a provider an operator *declares*, or one of
 * the providers ADR-0605 added, refuses the boot instead.
 */
export const NOTIFICATION_PROVIDER_CANDIDATES: Readonly<
  Record<
    SelectableChannel,
    readonly {
      readonly provider: string;
      readonly presence: readonly string[];
      readonly legacy: boolean;
    }[]
  >
> = {
  email: [
    {
      provider: "ses",
      presence: [
        "SES_REGION",
        "SES_FROM_ADDRESS",
        "SES_FROM_NAME",
        "SES_CONFIGURATION_SET",
        "SES_ENDPOINT_URL",
      ],
      legacy: true,
    },
    { provider: "smtp_relay", presence: SMTP_VARS, legacy: false },
    { provider: "sendgrid", presence: SENDGRID_VARS, legacy: false },
    { provider: "mailgun", presence: MAILGUN_VARS, legacy: false },
    { provider: "postmark", presence: POSTMARK_VARS, legacy: false },
  ],
  sms: [
    { provider: "twilio", presence: TWILIO_VARS, legacy: true },
    { provider: "vonage", presence: VONAGE_SMS_VARS, legacy: false },
    { provider: "aws_sns", presence: SNS_VARS, legacy: false },
    { provider: "aws_pinpoint", presence: AWS_SMS_VARS, legacy: false },
    { provider: "messagebird", presence: BIRD_VARS, legacy: false },
  ],
  push_mobile: [
    {
      provider: WEB_PUSH_PROVIDER,
      presence: [WEB_PUSH_PRIVATE_KEY_VAR, WEB_PUSH_SUBJECT_VAR],
      legacy: true,
    },
    { provider: "fcm", presence: FCM_VARS, legacy: true },
    { provider: "apns", presence: APNS_VARS, legacy: false },
    // Expo needs no credential at all, so no variable is evidence of it: it is chosen only by
    // declaration. An access token alone (the account's "enhanced security" setting) does count.
    { provider: "expo", presence: EXPO_VARS, legacy: false },
  ],
  voice_call: [
    { provider: "twilio_voice", presence: TWILIO_VOICE_VARS, legacy: true },
    { provider: "vonage_voice", presence: VONAGE_VOICE_VARS, legacy: false },
  ],
};

/** How a channel's provider was chosen, for the boot line and the channel survey. */
export interface ProviderSelection {
  readonly channel: SelectableChannel;
  readonly provider: string;
  readonly how: "declared" | "inferred";
}

/**
 * The notification configuration cannot be served as written: a declared provider that is not
 * built, a declared provider that is not configured, or more than one provider configured for one
 * channel with none declared. Thrown at boot, because each of these is a deployment that believes it
 * sends from somewhere it does not.
 */
export class NotificationProviderConfigRefused extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(`notification providers: ${reasons.join("; ")}`);
    this.name = "NotificationProviderConfigRefused";
    this.reasons = reasons;
  }
}

interface ChosenSender {
  readonly sender: ChannelSender;
  readonly ses?: PlatformSesConfig;
  readonly twilio?: PlatformTwilioConfig;
  readonly webPush?: WebPushConfig;
}

function buildProvider(
  provider: string,
  env: NodeJS.ProcessEnv,
  opts: SenderRegistryOptions,
  notes: string[],
): ChosenSender | null {
  const ctx: ProviderBuildContext = {
    env,
    notes,
    composeEmail: renderedEmailComposer,
    composeSms: renderedSmsComposer,
    composeVoice: renderedVoiceComposer,
  };
  const wrap = (sender: ChannelSender | null): ChosenSender | null =>
    sender === null ? null : { sender };
  switch (provider) {
    case "ses": {
      const built = buildSes(env, notes);
      return built === null ? null : { sender: built.sender, ses: built.config };
    }
    case "twilio": {
      const built = buildTwilio(env, notes);
      return built === null ? null : { sender: built.sender, twilio: built.config };
    }
    case WEB_PUSH_PROVIDER: {
      const built = buildWebPush(env, opts, notes);
      return built === null ? null : { sender: built.sender, webPush: built.config };
    }
    case "twilio_voice":
      return wrap(buildTwilioVoice(env, notes));
    case "fcm":
      return wrap(buildFcm(env, notes));
    case "smtp_relay":
      return wrap(buildSmtp(ctx));
    case "sendgrid":
      return wrap(buildSendGrid(ctx));
    case "mailgun":
      return wrap(buildMailgun(ctx));
    case "postmark":
      return wrap(buildPostmark(ctx));
    case "vonage":
      return wrap(buildVonageSms(ctx));
    case "aws_sns":
      return wrap(buildSns(ctx));
    case "aws_pinpoint":
      return wrap(buildAwsEum(ctx));
    case "messagebird":
      return wrap(buildBird(ctx));
    case "apns":
      return wrap(buildApns(ctx));
    case "expo":
      return wrap(buildExpo(ctx));
    case "vonage_voice":
      return wrap(buildVonageVoice(ctx));
    default:
      return null;
  }
}

/**
 * Chooses and builds one channel's sender. Refusals go to `refusals` (the boot is refused); notes
 * about what was found go to `skipped` (printed as warnings).
 */
function selectChannel(
  channel: SelectableChannel,
  env: NodeJS.ProcessEnv,
  opts: SenderRegistryOptions,
  skipped: string[],
  refusals: string[],
): { readonly chosen: ChosenSender; readonly selection: ProviderSelection } | null {
  const variable = NOTIFICATION_PROVIDER_VARS[channel];
  const candidates = NOTIFICATION_PROVIDER_CANDIDATES[channel];
  const present = candidates.filter((c) => anyPresent(env, c.presence));
  const declared = value(env, variable);

  if (declared !== null) {
    const ignored = (keep: string | null): void => {
      const others = present.filter((c) => c.provider !== keep).map((c) => c.provider);
      if (others.length > 0) {
        skipped.push(
          `${channel}: ${variable}=${declared}, so the ${others.join(", ")} settings beside it are ignored`,
        );
      }
    };
    if (declared === NO_PROVIDER) {
      ignored(null);
      return null;
    }
    const candidate = candidates.find((c) => c.provider === declared);
    if (candidate === undefined) {
      refusals.push(
        `${variable}=${declared} names no ${channel} provider this binary builds; it takes ` +
          `${[...candidates.map((c) => c.provider), NO_PROVIDER].join(", ")}`,
      );
      return null;
    }
    ignored(candidate.provider);
    const notes: string[] = [];
    const chosen = buildProvider(candidate.provider, env, opts, notes);
    if (chosen === null) {
      refusals.push(
        `${variable}=${declared} and it is not configured: ${notes.length > 0 ? notes.join("; ") : "it could not be built"}`,
      );
      return null;
    }
    skipped.push(...notes);
    return { chosen, selection: { channel, provider: candidate.provider, how: "declared" } };
  }

  if (present.length === 0) return null;
  if (present.length > 1) {
    // The one combination an existing deployment can already hold: Web Push and FCM together, which
    // ADR-0579 resolved in Web Push's favour, and still does when no provider is named (ADR-0624).
    const legacyPush =
      channel === "push_mobile" &&
      present.length === 2 &&
      present.some((c) => c.provider === WEB_PUSH_PROVIDER) &&
      present.some((c) => c.provider === "fcm");
    if (!legacyPush) {
      refusals.push(
        `${channel} has settings for ${present.map((c) => c.provider).join(" and ")}; set ${variable} to the one ` +
          `this deployment sends from (or ${NO_PROVIDER})`,
      );
      return null;
    }
  }

  const ordered =
    present.length === 1 ? present : present.filter((c) => c.provider === WEB_PUSH_PROVIDER);
  const candidate = ordered[0] as (typeof present)[number];
  const notes: string[] = [];
  let chosen = buildProvider(candidate.provider, env, opts, notes);
  if (chosen === null && present.length > 1) {
    // Web Push could not be registered (no Postgres store, or a refused key): FCM keeps push_mobile,
    // as it did before ADR-0605.
    skipped.push(...notes);
    notes.length = 0;
    const fallback = present.find((c) => c.provider === "fcm");
    if (fallback !== undefined) {
      chosen = buildProvider(fallback.provider, env, opts, notes);
      if (chosen !== null) {
        skipped.push(...notes);
        return { chosen, selection: { channel, provider: fallback.provider, how: "inferred" } };
      }
    }
  } else if (chosen !== null && present.length > 1) {
    // Web Push won; build FCM only to say whether it would have worked, as before.
    const fcmNotes: string[] = [];
    if (buildProvider("fcm", env, opts, fcmNotes) !== null) {
      skipped.push(
        "push_mobile (FCM): configured, and not registered because Web Push takes push_mobile when both" +
          " are set and none is named; set NOTIFICATION_PUSH_PROVIDER=fcm to reach phone apps instead, or" +
          " unset the FCM_* variables to silence this",
      );
    } else {
      skipped.push(...fcmNotes);
    }
  }
  if (chosen === null) {
    if (candidate.legacy) {
      skipped.push(...notes);
    } else {
      refusals.push(
        `${channel} has ${candidate.provider} settings and they are incomplete: ${notes.join("; ") || "it could not be built"}`,
      );
    }
    return null;
  }
  skipped.push(...notes);
  return { chosen, selection: { channel, provider: candidate.provider, how: "inferred" } };
}

export function buildSenderRegistryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: SenderRegistryOptions = {},
): BuiltSenderRegistry {
  const skipped: string[] = [];
  const refusals: string[] = [];
  const senders: ChannelSender[] = [new InAppSender()];
  const selections: ProviderSelection[] = [];
  let ses: PlatformSesConfig | null = null;
  let twilio: PlatformTwilioConfig | null = null;
  let webPush: WebPushConfig | null = null;
  let nativePush: NativePushProvider | null = null;
  for (const channel of Object.keys(NOTIFICATION_PROVIDER_VARS) as SelectableChannel[]) {
    const result = selectChannel(channel, env, opts, skipped, refusals);
    if (result === null) continue;
    const provider = result.selection.provider;
    // A native push client sends to one device token; the drain addresses a person, so the client is
    // wrapped in the fan-out over that person's tokens when a store holds them (ADR-0624).
    const native =
      channel === "push_mobile" && isNativePushProvider(provider) && opts.deviceTokens !== undefined
        ? new NativePushChannelSender({
            inner: result.chosen.sender,
            provider,
            tokens: opts.deviceTokens,
            ...(opts.onDeviceTokenRemoveFailed !== undefined
              ? { onRemoveFailed: opts.onDeviceTokenRemoveFailed }
              : {}),
          })
        : null;
    if (native !== null) nativePush = native.nativeProvider;
    senders.push(native ?? result.chosen.sender);
    selections.push(result.selection);
    ses = result.chosen.ses ?? ses;
    twilio = result.chosen.twilio ?? twilio;
    webPush = result.chosen.webPush ?? webPush;
    // FCM's own case is said nowhere, as before ADR-0605: `deliverableChannels` already leaves it out
    // of every copy policy, and a warning on every FCM boot would be a new line on an old deployment.
    if (
      channel === "push_mobile" &&
      native === null &&
      (result.selection.provider === "apns" || result.selection.provider === "expo")
    ) {
      skipped.push(
        `push_mobile (${result.selection.provider}): registered, and nothing is delivered on it — device tokens are ` +
          "kept in Postgres (meta.notification_device_tokens), and this deployment has no Postgres store",
      );
    }
  }
  if (refusals.length > 0) throw new NotificationProviderConfigRefused(refusals);
  const registry = new SenderRegistry(senders);
  return {
    registry,
    report: { channels: registry.channels(), skipped, webPush, selections, nativePush },
    platform: { ses, twilio },
  };
}

/** The `[notify] providers` boot line: which provider serves each channel, and how it was chosen. */
export function formatProviderSelections(selections: readonly ProviderSelection[]): string {
  if (selections.length === 0) {
    return "[notify] providers: none configured, so only in-app notices exist (set NOTIFICATION_<CHANNEL>_PROVIDER and that provider's variables)";
  }
  return `[notify] providers: ${selections.map((s) => `${s.channel} via ${s.provider} (${s.how})`).join(", ")}`;
}

/**
 * The channels a notice copy may be written on (ADR-0568, ADR-0579, ADR-0624): every registered
 * channel, with `push_mobile` only when its sender reaches a person — Web Push, or a native client
 * wrapped over the device-token table. A bare native client (no Postgres store) addresses one token
 * and nothing hands it one, so a push copy would be a dispatch every recipient of which is recorded
 * unaddressable.
 */
export function deliverableChannels(registry: SenderRegistry): readonly NotificationChannel[] {
  return registry.channels().filter((c) => c !== "push_mobile" || pushReachesPeople(registry));
}

/**
 * Whether the registered `push_mobile` sender reaches a person: Web Push (their browsers, ADR-0579)
 * or a native client wrapped over their device tokens (ADR-0624). A bare native client sends to one
 * token and no table addresses it, so it reaches nobody.
 */
export function pushReachesPeople(registry: SenderRegistry): boolean {
  const sender = registry.for("push_mobile");
  return sender?.provider === WEB_PUSH_PROVIDER || sender instanceof NativePushChannelSender;
}

function buildWebPush(
  env: NodeJS.ProcessEnv,
  opts: SenderRegistryOptions,
  skipped: string[],
): { readonly sender: ChannelSender; readonly config: WebPushConfig } | null {
  const resolved = resolveWebPushConfig(env);
  if (resolved.kind === "absent") return null;
  if (resolved.kind === "refused") {
    skipped.push(`push_mobile (Web Push): ${resolved.reason}`);
    return null;
  }
  if (opts.webPushSubscriptions === undefined) {
    skipped.push(
      "push_mobile (Web Push): configured, and needs a Postgres store to keep browser subscriptions in (--store pg or pg-columns)",
    );
    return null;
  }
  const config = resolved.config;
  return construct("push_mobile (Web Push)", skipped, () => ({
    config,
    sender: new WebPushChannelSender({
      transport: new WebPushClient({ keys: config.keys, subject: config.subject }),
      subscriptions: opts.webPushSubscriptions as PushSubscriptionSource,
      allowLoopbackEndpoints: config.allowLoopbackEndpoints,
      ...(opts.onPushRemoveFailed !== undefined ? { onRemoveFailed: opts.onPushRemoveFailed } : {}),
    }),
  }));
}
