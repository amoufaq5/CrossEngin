import type { NotificationChannel, SuppressionReason } from "@crossengin/notifications";

import type {
  BounceWebhookRefusal,
  BounceWebhookSource,
  RecognizedBounceEvent,
} from "./bounce-webhook.js";

/*
 * The payload shapes of the providers added in ADR-0605, each read into the same
 * `RecognizedBounceEvent` the SES and Twilio readers produce. They run only after
 * `handleBounceWebhook` has verified the platform's own HMAC envelope over the raw bytes — the same
 * contract as SES and Twilio: the deployment's edge terminates the provider's native scheme and
 * re-signs the body for one tenant, which is what binds an event to a tenant and gives it a replay
 * window (see `bounce-webhook.ts`' header for why a native scheme cannot do either here).
 *
 * The rules every reader below follows, inherited from the SES and Twilio readers:
 *
 * - **Nothing is guessed.** A payload missing the field that names its verdict, or naming a verdict
 *   this module does not model, is refused — never read as "not a failure".
 * - **Only the destination's own facts suppress.** A dead mailbox, an invalid number, a complaint
 *   and an unsubscribe say something about the address; a provider's content filter, a sender
 *   reputation block or an account problem say something about *us*, and suppress nothing.
 * - **A transient verdict is `transient`**, which suppresses only when the deployment configured
 *   `transientSuppressionHours`, exactly as for SES.
 * - **One unusable entry refuses the batch.** SendGrid posts events in batches; a suppressible event
 *   with no recipient refuses the whole request, because a partially believed batch is invisible.
 */

export type RecognizedReason = SuppressionReason | "transient";

export interface RecognizedSignal {
  readonly event: RecognizedBounceEvent;
  readonly reason: RecognizedReason;
}

export type ProviderRecognition =
  | { readonly ok: true; readonly signals: readonly RecognizedSignal[] }
  | { readonly ok: false; readonly refusal: BounceWebhookRefusal; readonly reason: string };

const MAX_ADDRESS = 500;

function refuse(refusal: BounceWebhookRefusal, reason: string): ProviderRecognition {
  return { ok: false, refusal, reason };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(record: Record<string, unknown> | null, key: string): string | null {
  if (record === null) return null;
  const v = record[key];
  if (typeof v === "string" && v.length > 0) return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function usable(address: string | null): address is string {
  return address !== null && address.length <= MAX_ADDRESS;
}

function signal(
  source: BounceWebhookSource,
  channel: NotificationChannel,
  kind: RecognizedBounceEvent["kind"],
  address: string,
  reason: RecognizedReason,
  providerMessageId: string | null,
  providerCode: string | null,
): RecognizedSignal {
  return {
    reason,
    event: {
      source,
      channel,
      kind,
      addresses: [address],
      providerMessageId: providerMessageId === null ? null : providerMessageId.slice(0, 200),
      providerCode: providerCode === null ? null : providerCode.slice(0, 120),
    },
  };
}

function kindFor(
  reason: RecognizedReason,
  failureKind: RecognizedBounceEvent["kind"],
): RecognizedBounceEvent["kind"] {
  if (reason === "transient") return "transient_bounce";
  if (reason === "spam_complaint") return "complaint";
  if (reason === "unsubscribe") return "unsubscribe";
  return failureKind;
}

// ---------------------------------------------------------------------------
// SendGrid Event Webhook
// ---------------------------------------------------------------------------

/** Every event type SendGrid's Event Webhook defines; anything else is not SendGrid's. */
export const SENDGRID_EVENT_TYPES: readonly string[] = [
  "processed",
  "dropped",
  "delivered",
  "deferred",
  "bounce",
  "open",
  "click",
  "spamreport",
  "unsubscribe",
  "group_unsubscribe",
  "group_resubscribe",
];

/** A `dropped` event's `reason` that names the address rather than the message or the account. */
export const SENDGRID_DROPPED_REASONS: Readonly<Record<string, SuppressionReason>> = {
  "Bounced Address": "hard_bounce",
  "Unsubscribed Address": "unsubscribe",
  "Spam Reporting Address": "spam_complaint",
};

/**
 * The body is a JSON array of events. `bounce` with `type: "bounce"` is a hard bounce and with
 * `type: "blocked"` a receiver's temporary refusal (transient); `spamreport` is a complaint;
 * `unsubscribe` and `group_unsubscribe` are unsubscribes; `dropped` suppresses only for the three
 * address reasons above. Every other event type is progress and is skipped.
 */
export function recognizeSendGridEvents(body: string): ProviderRecognition {
  const parsed = parseJson(body);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return refuse("payload_unrecognized", "body is not a SendGrid event array");
  }
  if (parsed.length > 1000)
    return refuse("payload_unrecognized", "SendGrid batch exceeds 1000 events");
  const signals: RecognizedSignal[] = [];
  for (const entry of parsed) {
    const e = asRecord(entry);
    const type = str(e, "event");
    if (e === null || type === null || !SENDGRID_EVENT_TYPES.includes(type)) {
      return refuse("payload_unrecognized", "a batch entry is not a SendGrid event");
    }
    let reason: RecognizedReason | null = null;
    if (type === "bounce") {
      const bounceType = str(e, "type");
      if (bounceType === "bounce") reason = "hard_bounce";
      else if (bounceType === "blocked") reason = "transient";
      else return refuse("payload_unrecognized", "bounce event carries no type SendGrid defines");
    } else if (type === "spamreport") {
      reason = "spam_complaint";
    } else if (type === "unsubscribe" || type === "group_unsubscribe") {
      reason = "unsubscribe";
    } else if (type === "dropped") {
      reason = SENDGRID_DROPPED_REASONS[str(e, "reason") ?? ""] ?? null;
    }
    if (reason === null) continue;
    const email = str(e, "email");
    if (!usable(email)) return refuse("recipient_missing", `a ${type} event names no usable email`);
    signals.push(
      signal(
        "sendgrid",
        "email",
        kindFor(reason, "hard_bounce"),
        email,
        reason,
        str(e, "sg_message_id"),
        str(e, "status") ?? type,
      ),
    );
  }
  if (signals.length === 0)
    return refuse("event_not_suppressible", "no event in the batch is a suppression signal");
  return { ok: true, signals };
}

// ---------------------------------------------------------------------------
// Mailgun webhooks
// ---------------------------------------------------------------------------

/** Mailgun's own suppression reasons on a `failed` event it did not even attempt. */
export const MAILGUN_SUPPRESSED_REASONS: Readonly<Record<string, SuppressionReason>> = {
  "suppress-bounce": "hard_bounce",
  "suppress-unsubscribe": "unsubscribe",
  "suppress-complaint": "spam_complaint",
};

/**
 * `{"signature": {…}, "event-data": {event, severity, reason, recipient, message: {headers:
 * {"message-id"}}}}`. `failed` with `severity: "permanent"` is a hard bounce (or one of Mailgun's
 * own suppression reasons above); `severity: "temporary"` is transient; `complained` is a complaint;
 * `unsubscribed` an unsubscribe. A permanent failure whose `reason` is `generic` or `old` is
 * Mailgun giving up on *delivery*, not learning the mailbox is dead, and suppresses nothing.
 */
export function recognizeMailgunEvent(body: string): ProviderRecognition {
  const root = asRecord(parseJson(body));
  const data = asRecord(root?.["event-data"]);
  const event = str(data, "event");
  if (data === null || event === null)
    return refuse("payload_unrecognized", "body is not a Mailgun webhook");
  const recipient = str(data, "recipient");
  const messageId = str(asRecord(asRecord(data["message"])?.["headers"] ?? null), "message-id");
  const status = asRecord(data["delivery-status"]);
  const code = str(status, "code");
  let reason: RecognizedReason | null;
  if (event === "failed") {
    const severity = str(data, "severity");
    const mgReason = str(data, "reason") ?? "";
    if (severity === "temporary") reason = "transient";
    else if (severity === "permanent") {
      reason =
        MAILGUN_SUPPRESSED_REASONS[mgReason] ?? (mgReason === "bounce" ? "hard_bounce" : null);
      if (reason === null) {
        return refuse(
          "event_not_suppressible",
          `permanent failure with reason ${mgReason.slice(0, 40)} names no dead mailbox`,
        );
      }
    } else {
      return refuse("payload_unrecognized", "failed event carries no severity Mailgun defines");
    }
  } else if (event === "complained") {
    reason = "spam_complaint";
  } else if (event === "unsubscribed") {
    reason = "unsubscribe";
  } else if (["accepted", "delivered", "opened", "clicked", "rejected", "stored"].includes(event)) {
    return refuse("event_not_suppressible", `Mailgun event ${event} carries no suppression signal`);
  } else {
    return refuse("payload_unrecognized", "event is not one Mailgun defines");
  }
  if (!usable(recipient))
    return refuse("recipient_missing", "Mailgun event names no usable recipient");
  return {
    ok: true,
    signals: [
      signal(
        "mailgun",
        "email",
        kindFor(reason, "hard_bounce"),
        recipient,
        reason,
        messageId,
        code ?? event,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------
// Postmark webhooks
// ---------------------------------------------------------------------------

/** Postmark bounce `Type`s that name the mailbox, and what they mean. */
export const POSTMARK_BOUNCE_TYPES: Readonly<Record<string, RecognizedReason | null>> = {
  HardBounce: "hard_bounce",
  BadEmailAddress: "hard_bounce",
  SpamNotification: "spam_complaint",
  SpamComplaint: "spam_complaint",
  Unsubscribe: "unsubscribe",
  SoftBounce: "transient",
  Transient: "transient",
  DnsError: "transient",
  // Postmark's own decisions, or a content/policy refusal: nothing about the mailbox.
  Blocked: null,
  ManuallyDeactivated: null,
  VirusNotification: null,
  ChallengeVerification: null,
  AutoResponder: null,
  AddressChange: null,
  SMTPApiError: null,
  InboundError: null,
  DMARCPolicy: null,
  TemplateRenderingFailed: null,
  Undeliverable: null,
  OpenRelayTest: null,
  Subscribe: null,
  Unknown: null,
};

export const POSTMARK_SUPPRESSION_REASONS: Readonly<Record<string, SuppressionReason>> = {
  HardBounce: "hard_bounce",
  SpamComplaint: "spam_complaint",
  ManualSuppression: "unsubscribe",
};

/**
 * Three record types: `Bounce` (`Type`, `Email`), `SpamComplaint` (`Email`) and
 * `SubscriptionChange` (`Recipient`, `SuppressSending`, `SuppressionReason`). A subscription change
 * that *lifts* a suppression (`SuppressSending: false`) is not acted on: this route only ever adds
 * suppressions, and removing one is an operator's decision.
 */
export function recognizePostmarkEvent(body: string): ProviderRecognition {
  const e = asRecord(parseJson(body));
  const recordType = str(e, "RecordType");
  if (e === null || recordType === null)
    return refuse("payload_unrecognized", "body is not a Postmark webhook");
  const messageId = str(e, "MessageID");
  if (recordType === "Bounce") {
    const type = str(e, "Type");
    if (type === null || !(type in POSTMARK_BOUNCE_TYPES)) {
      return refuse("payload_unrecognized", "bounce carries no Type Postmark defines");
    }
    const reason = POSTMARK_BOUNCE_TYPES[type] ?? null;
    if (reason === null)
      return refuse("event_not_suppressible", `bounce type ${type} names no dead mailbox`);
    const email = str(e, "Email");
    if (!usable(email)) return refuse("recipient_missing", "bounce names no usable Email");
    return {
      ok: true,
      signals: [
        signal("postmark", "email", kindFor(reason, "hard_bounce"), email, reason, messageId, type),
      ],
    };
  }
  if (recordType === "SpamComplaint") {
    const email = str(e, "Email");
    if (!usable(email)) return refuse("recipient_missing", "complaint names no usable Email");
    return {
      ok: true,
      signals: [
        signal(
          "postmark",
          "email",
          "complaint",
          email,
          "spam_complaint",
          messageId,
          "SpamComplaint",
        ),
      ],
    };
  }
  if (recordType === "SubscriptionChange") {
    if (e["SuppressSending"] !== true) {
      return refuse("event_not_suppressible", "subscription change does not suppress sending");
    }
    const why = str(e, "SuppressionReason");
    const reason = why === null ? undefined : POSTMARK_SUPPRESSION_REASONS[why];
    if (reason === undefined)
      return refuse("payload_unrecognized", "subscription change names no reason Postmark defines");
    const recipient = str(e, "Recipient");
    if (!usable(recipient))
      return refuse("recipient_missing", "subscription change names no usable Recipient");
    return {
      ok: true,
      signals: [
        signal(
          "postmark",
          "email",
          kindFor(reason, "hard_bounce"),
          recipient,
          reason,
          messageId,
          why,
        ),
      ],
    };
  }
  if (["Delivery", "Open", "Click", "Inbound"].includes(recordType)) {
    return refuse(
      "event_not_suppressible",
      `Postmark ${recordType} record carries no suppression signal`,
    );
  }
  return refuse("payload_unrecognized", "RecordType is not one Postmark defines");
}

// ---------------------------------------------------------------------------
// Vonage SMS delivery receipts
// ---------------------------------------------------------------------------

/** The DLR statuses the SMS API defines. */
export const VONAGE_DLR_STATUSES: readonly string[] = [
  "delivered",
  "expired",
  "failed",
  "rejected",
  "accepted",
  "buffered",
  "unknown",
];

/**
 * DLR `err-code`s that name the destination: 3 "absent subscriber — permanent" and 9 "illegal
 * number" are dead numbers, 4 "call barred by user" is the subscriber refusing us. Everything else
 * (network errors, our balance, anti-spam and content filters, a handset that was busy or off) is a
 * moment or ourselves.
 */
export const VONAGE_DLR_SUPPRESSION_REASONS: Readonly<Record<string, SuppressionReason>> = {
  "3": "hard_bounce",
  "9": "hard_bounce",
  "4": "unsubscribe",
};

/** A DLR arrives as JSON or as form fields, depending on the account's webhook format. */
function dlrFields(body: string): Record<string, unknown> | null {
  const json = asRecord(parseJson(body));
  if (json !== null) return json;
  if (!body.includes("=")) return null;
  return Object.fromEntries(new URLSearchParams(body).entries());
}

export function recognizeVonageDeliveryReceipt(body: string): ProviderRecognition {
  const f = dlrFields(body);
  const status = str(f, "status");
  if (f === null || status === null)
    return refuse("payload_unrecognized", "body is not a Vonage delivery receipt");
  if (!VONAGE_DLR_STATUSES.includes(status))
    return refuse("payload_unrecognized", "status is not one Vonage defines");
  if (status !== "failed" && status !== "rejected" && status !== "expired") {
    return refuse("event_not_suppressible", `delivery status ${status} is not a failure`);
  }
  const code = str(f, "err-code");
  const reason = code === null ? undefined : VONAGE_DLR_SUPPRESSION_REASONS[code];
  if (reason === undefined) {
    return refuse(
      "event_not_suppressible",
      `err-code ${code ?? "<missing>"} is not a known suppression signal`,
    );
  }
  const msisdn = str(f, "msisdn");
  if (!usable(msisdn) || !/^\+?[0-9]{6,15}$/.test(msisdn)) {
    return refuse("recipient_missing", "receipt names no usable msisdn");
  }
  // Vonage reports the number without its `+`; the stored address is E.164, so it is restored here
  // before normalising, or the row would match no address the platform sends to.
  const address = msisdn.startsWith("+") ? msisdn : `+${msisdn}`;
  return {
    ok: true,
    signals: [
      signal(
        "vonage",
        "sms",
        kindFor(reason, "sms_failure"),
        address,
        reason,
        str(f, "messageId"),
        code,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------
// Vonage Voice call events (ADR-0624)
// ---------------------------------------------------------------------------

/**
 * Every `status` the Voice API posts to an application's event URL. Anything else is not a Vonage
 * call event and is refused rather than read as "not a failure".
 */
export const VONAGE_VOICE_STATUSES: readonly string[] = [
  "started",
  "ringing",
  "answered",
  "busy",
  "cancelled",
  "unanswered",
  "disconnected",
  "rejected",
  "failed",
  "human",
  "machine",
  "timeout",
  "completed",
  "record",
  "input",
  "transfer",
];

/**
 * The statuses on which Vonage says why a call did not connect (`detail`). Only these are read for a
 * suppression: a call that rang, was answered, was busy or went unanswered reached a live line.
 */
const VONAGE_VOICE_FAILURE_STATUSES: ReadonlySet<string> = new Set(["failed", "rejected"]);

/**
 * The call `detail` values that name the destination as dead: `invalid_number` (the number does not
 * exist) and `number_out_of_service` (it no longer does). Every other detail — `declined` (a person
 * refused the call, which is a moment and not a preference this channel can record), `restricted`
 * and `cannot_route` (our route or our account), `unavailable`, `carrier_timeout`, `ring_timeout`,
 * `media_timeout`, `internal_error`, `unknown` — says something about the moment or about us, and
 * suppresses nothing. A detail this table does not name is refused `event_not_suppressible`, never
 * guessed. Both suppressing details map to `hard_bounce`: a callee cannot reply STOP to a call, so no
 * voice event means `unsubscribe` (ADR-0329's finding for Twilio Voice).
 */
export const VONAGE_VOICE_SUPPRESSION_REASONS: Readonly<Record<string, SuppressionReason>> = {
  invalid_number: "hard_bounce",
  number_out_of_service: "hard_bounce",
};

/**
 * A Vonage Voice event (`/v1/notifications/bounces/{tenant}/vonage_voice`): `{uuid,
 * conversation_uuid, status, direction, from, to, detail?}`, JSON. Only an **outbound** call's event
 * is read, because an inbound one names this deployment's own number in `to`. The destination is
 * digits without the `+`, restored here as for an SMS receipt.
 */
export function recognizeVonageVoiceEvent(body: string): ProviderRecognition {
  const e = asRecord(parseJson(body));
  const status = str(e, "status");
  if (e === null || status === null || str(e, "conversation_uuid") === null) {
    return refuse("payload_unrecognized", "body is not a Vonage Voice call event");
  }
  if (!VONAGE_VOICE_STATUSES.includes(status))
    return refuse("payload_unrecognized", "status is not one the Voice API defines");
  if (str(e, "direction") !== "outbound") {
    return refuse("event_not_suppressible", "only an outbound call's event names a destination");
  }
  if (!VONAGE_VOICE_FAILURE_STATUSES.has(status)) {
    return refuse("event_not_suppressible", `call status ${status} is not a failure to connect`);
  }
  const detail = str(e, "detail");
  const reason = detail === null ? undefined : VONAGE_VOICE_SUPPRESSION_REASONS[detail];
  if (reason === undefined) {
    return refuse(
      "event_not_suppressible",
      `call detail ${detail ?? "<missing>"} is not a known suppression signal`,
    );
  }
  const to = str(e, "to");
  if (!usable(to) || !/^\+?[0-9]{6,15}$/.test(to)) {
    return refuse("recipient_missing", "event names no usable destination number");
  }
  const address = to.startsWith("+") ? to : `+${to}`;
  return {
    ok: true,
    signals: [
      signal(
        "vonage_voice",
        "voice_call",
        "voice_failure",
        address,
        reason,
        str(e, "uuid"),
        detail,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------
// AWS End User Messaging SMS events (through an SNS event destination)
// ---------------------------------------------------------------------------

/** The `messageStatus` values End User Messaging defines for an SMS event. */
export const AWS_SMS_MESSAGE_STATUSES: readonly string[] = [
  "SUCCESSFUL",
  "DELIVERED",
  "PENDING",
  "INVALID",
  "UNREACHABLE",
  "UNKNOWN",
  "BLOCKED",
  "CARRIER_UNREACHABLE",
  "SPAM",
  "INVALID_MESSAGE",
  "CARRIER_BLOCKED",
  "TTL_EXPIRED",
  "ACCEPTED",
  "FAILED",
  "SENT",
  "UNROUTABLE",
  "QUEUED",
  "PROTECT_BLOCKED",
];

/**
 * `INVALID` is a number that does not exist; `BLOCKED` is the recipient's device blocking our
 * originator, which is the recipient's choice and therefore an unsubscribe. `SPAM` and
 * `CARRIER_BLOCKED` are a carrier's verdict on our *content*, and suppress nothing.
 */
export const AWS_SMS_SUPPRESSION_REASONS: Readonly<Record<string, SuppressionReason>> = {
  INVALID: "hard_bounce",
  BLOCKED: "unsubscribe",
};

/** The event arrives bare or wrapped in an SNS `Notification` whose `Message` is the event as a string. */
function unwrapSns(body: string): Record<string, unknown> | null {
  const outer = asRecord(parseJson(body));
  if (outer === null) return null;
  const type = str(outer, "Type");
  if (type === null) return outer;
  if (type !== "Notification") return null;
  const message = str(outer, "Message");
  return message === null ? null : asRecord(parseJson(message));
}

export function recognizeAwsSmsEvent(body: string): ProviderRecognition {
  const e = unwrapSns(body);
  const eventType = str(e, "eventType");
  if (e === null || eventType === null || !eventType.startsWith("TEXT_")) {
    return refuse("payload_unrecognized", "body is not an End User Messaging SMS event");
  }
  const status = str(e, "messageStatus");
  if (status === null || !AWS_SMS_MESSAGE_STATUSES.includes(status)) {
    return refuse("payload_unrecognized", "messageStatus is not one End User Messaging defines");
  }
  const reason = AWS_SMS_SUPPRESSION_REASONS[status];
  if (reason === undefined)
    return refuse("event_not_suppressible", `message status ${status} is not a suppression signal`);
  const to = str(e, "destinationPhoneNumber");
  if (!usable(to))
    return refuse("recipient_missing", "event names no usable destinationPhoneNumber");
  return {
    ok: true,
    signals: [
      signal(
        "aws_sms",
        "sms",
        kindFor(reason, "sms_failure"),
        to,
        reason,
        str(e, "messageId"),
        status,
      ),
    ],
  };
}
