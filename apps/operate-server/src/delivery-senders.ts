import type {
  DeliveryOutcome,
  NotificationChannel,
  ProviderKind,
} from "@crossengin/notifications";

export interface SendRequest {
  readonly dispatchId: string;
  readonly tenantId: string;
  readonly channel: NotificationChannel;
  readonly templateId: string;
  readonly locale: string;
  readonly recipientAddress: string;
  readonly attemptNumber: number;
  /**
   * The template rendered for this dispatch, or `null` when nothing could render one — in which case
   * a provider sends its own identifier-only notice. Required, so a caller states which it holds.
   */
  readonly content: DispatchContent | null;
}

export interface DispatchContent {
  readonly subject: string;
  readonly body: string;
  readonly htmlBody: string | null;
  /**
   * Who an email appears to come from and where a reply goes, for this tenant (ADR-0568). Optional:
   * a tenant-authored template carries none, and the sender's own configured name is used.
   */
  readonly sender?: { readonly fromName: string | null; readonly replyTo: string | null };
  /** Extra email headers — `List-Unsubscribe` pointing at the person's notification settings. */
  readonly headers?: readonly { readonly name: string; readonly value: string }[];
  /**
   * For a push notification (ADR-0579): the console path it opens and how urgently the push service
   * should deliver it. Never text — the push sender writes the fixed notice itself, so `subject` and
   * `body` are not what a lock screen shows.
   */
  readonly push?: {
    readonly openPath: string | null;
    readonly urgency: "very-low" | "low" | "normal" | "high";
  };
}

/**
 * Reads the rendered content back off a request a provider composer was handed. A composer is typed
 * against the provider package's own `SendRequest`, which has no `content` field, so the value is
 * checked rather than asserted: anything that is not exactly this shape answers `null` and the
 * provider's default notice is sent.
 */
export function dispatchContentOf(request: object): DispatchContent | null {
  if (!("content" in request)) return null;
  const c: unknown = request.content;
  if (typeof c !== "object" || c === null) return null;
  if (!("subject" in c) || !("body" in c) || !("htmlBody" in c)) return null;
  const { subject, body, htmlBody } = c;
  if (typeof subject !== "string" || typeof body !== "string") return null;
  if (htmlBody !== null && typeof htmlBody !== "string") return null;
  if (body.length === 0) return null;
  const sender = "sender" in c ? senderOf(c.sender) : undefined;
  const headers = "headers" in c ? headersOf(c.headers) : undefined;
  return {
    subject,
    body,
    htmlBody,
    ...(sender !== undefined ? { sender } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

function nullableString(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" ? v : undefined;
}

function senderOf(v: unknown): DispatchContent["sender"] {
  if (typeof v !== "object" || v === null) return undefined;
  const fromName = "fromName" in v ? nullableString(v.fromName) : undefined;
  const replyTo = "replyTo" in v ? nullableString(v.replyTo) : undefined;
  if (fromName === undefined || replyTo === undefined) return undefined;
  return { fromName, replyTo };
}

function headersOf(v: unknown): DispatchContent["headers"] {
  if (!Array.isArray(v)) return undefined;
  const out: { name: string; value: string }[] = [];
  for (const h of v as readonly unknown[]) {
    if (typeof h !== "object" || h === null || !("name" in h) || !("value" in h)) return undefined;
    if (typeof h.name !== "string" || typeof h.value !== "string") return undefined;
    out.push({ name: h.name, value: h.value });
  }
  return out;
}

export interface SendResult {
  readonly outcome: DeliveryOutcome;
  readonly provider: ProviderKind;
  readonly providerMessageId: string | null;
  readonly httpStatus: number | null;
  readonly bytesSent: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  /**
   * How long the provider asked to be left alone before a retry (`Retry-After`), on a retryable
   * outcome, when it said. Optional because most providers never say (ADR-0605).
   */
  readonly retryAfterMs?: number | null;
}

export interface ChannelSender {
  readonly channel: NotificationChannel;
  readonly provider: ProviderKind;
  send(request: SendRequest): Promise<SendResult>;
}

export const MAX_ERROR_MESSAGE_LENGTH = 500;

export const UNROUTED_ERROR_CODE = "no_sender_configured";
export const CHANNEL_MISMATCH_ERROR_CODE = "channel_mismatch";
export const SEND_TIMEOUT_ERROR_CODE = "send_timeout";
export const SENDER_THREW_ERROR_CODE = "sender_threw";

// The internal provider: nothing leaves the platform, so no vendor is implicated. It backs the
// in-app sender and the unrouted result, neither of which touches a third-party network.
const INTERNAL_PROVIDER: ProviderKind = "in_app_native";

export function truncateErrorMessage(message: string): string {
  return message.length <= MAX_ERROR_MESSAGE_LENGTH
    ? message
    : message.slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function messageFromThrown(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return String(error);
}

/**
 * The result for a channel this deployment configured no sender for.
 *
 * A *function* and deliberately not a `ChannelSender` implementation. There was a
 * `UnroutableChannelSender` class here and nothing ever constructed it: `drainOnce` asks
 * `senders.for(channel)` and calls this directly on `null` (`delivery-drain.ts`), so a stand-in
 * sender object standing where a sender is absent was never needed, and a registry that answers a
 * sender for every channel would have made `for()` unable to say "nothing is configured" at all.
 * Removed in ADR-0337 rather than wired, because it was a second spelling of this function and not
 * a gap — and the comment in `delivery-senders-env.ts` that credited the class with this refusal
 * was simply wrong about which code performs it.
 */
export function unroutedResult(channel: NotificationChannel): SendResult {
  return {
    outcome: "failed",
    provider: INTERNAL_PROVIDER,
    providerMessageId: null,
    httpStatus: null,
    bytesSent: null,
    errorCode: UNROUTED_ERROR_CODE,
    errorMessage: truncateErrorMessage(
      `no sender configured for channel ${channel}`,
    ),
  };
}

export class InAppSender implements ChannelSender {
  readonly channel: NotificationChannel = "in_app";
  readonly provider: ProviderKind = INTERNAL_PROVIDER;

  // An in-app notification IS the persisted dispatch row the tenant reads over
  // GET /v1/meta/notifications, so it is delivered by virtue of being persisted and readable.
  // There is no network hop to await and no provider to acknowledge it: this sender is a real
  // terminal sink, not a stub standing in for one.
  async send(request: SendRequest): Promise<SendResult> {
    if (request.channel !== "in_app") {
      return {
        outcome: "failed",
        provider: this.provider,
        providerMessageId: null,
        httpStatus: null,
        bytesSent: null,
        errorCode: CHANNEL_MISMATCH_ERROR_CODE,
        errorMessage: truncateErrorMessage(
          `in-app sender cannot send channel ${request.channel}`,
        ),
      };
    }
    return {
      outcome: "delivered",
      provider: this.provider,
      providerMessageId: request.dispatchId,
      httpStatus: null,
      bytesSent: null,
      errorCode: null,
      errorMessage: null,
    };
  }
}

export class SenderRegistry {
  private readonly senders = new Map<NotificationChannel, ChannelSender>();

  constructor(senders: readonly ChannelSender[] = []) {
    for (const sender of senders) this.register(sender);
  }

  register(sender: ChannelSender): void {
    this.senders.set(sender.channel, sender);
  }

  for(channel: NotificationChannel): ChannelSender | null {
    return this.senders.get(channel) ?? null;
  }

  channels(): readonly NotificationChannel[] {
    return [...this.senders.keys()];
  }
}

export function defaultSenderRegistry(): SenderRegistry {
  return new SenderRegistry([new InAppSender()]);
}

export const DEFAULT_SEND_TIMEOUT_MS = 10_000;

export interface SendTimer {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const SYSTEM_TIMER: SendTimer = {
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (handle: unknown): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function timeoutResult(sender: ChannelSender, timeoutMs: number): SendResult {
  return {
    outcome: "failed",
    provider: sender.provider,
    providerMessageId: null,
    httpStatus: null,
    bytesSent: null,
    errorCode: SEND_TIMEOUT_ERROR_CODE,
    errorMessage: truncateErrorMessage(
      `sender for channel ${sender.channel} exceeded the ${timeoutMs}ms send budget`,
    ),
  };
}

function thrownResult(sender: ChannelSender, error: unknown): SendResult {
  return {
    outcome: "failed",
    provider: sender.provider,
    providerMessageId: null,
    httpStatus: null,
    bytesSent: null,
    errorCode: SENDER_THREW_ERROR_CODE,
    errorMessage: truncateErrorMessage(messageFromThrown(error)),
  };
}

export function sendWithTimeout(
  sender: ChannelSender,
  request: SendRequest,
  timeoutMs: number = DEFAULT_SEND_TIMEOUT_MS,
  timer: SendTimer = SYSTEM_TIMER,
): Promise<SendResult> {
  return new Promise<SendResult>((resolve) => {
    let settled = false;
    const handle = timer.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(timeoutResult(sender, timeoutMs));
    }, timeoutMs);

    const settle = (result: SendResult): void => {
      if (settled) return;
      settled = true;
      timer.clearTimeout(handle);
      resolve(result);
    };

    try {
      void Promise.resolve(sender.send(request)).then(
        (result) => {
          settle(result);
        },
        (error: unknown) => {
          settle(thrownResult(sender, error));
        },
      );
    } catch (error) {
      settle(thrownResult(sender, error));
    }
  });
}
