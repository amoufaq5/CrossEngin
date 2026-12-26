import { sha256 } from "@crossengin/crypto";
import type { NotificationChannel } from "@crossengin/notifications";

import {
  BUILTIN_NOTICE_KINDS,
  isBuiltinNoticeTemplate,
  noticeLanguageOf,
  type BuiltinNoticeLanguage,
} from "./builtin-notice-content.js";
import type { DispatchInput } from "./notification-store.js";

/*
 * Email and text copies of the notices the platform raises (ADR-0568).
 *
 * Every producer in this binary records one in-app notice. Rather than teach each of them about
 * email — and have the next producer forget — the notification store
 * records the copies beside the in-app notice, in the same transaction, from the in-app notice
 * itself: one dispatch per channel, the same template, correlation id, audience and category, and an
 * idempotency key derived from the in-app one so a retry of the producer finds all of them. The drain
 * then delivers each copy to each recipient exactly as it delivers the in-app notice, which means
 * every person's preferences and every suppression are applied per channel by the same eligibility
 * check, and a category nobody may opt out of stays one nobody may opt out of.
 *
 * A copy is recorded only for a channel this deployment can actually send on — a registered sender
 * and a running drain. A copy written for a channel with no sender is a dispatch that can only be
 * retried for about 450 seconds and then recorded `dropped`, and one written with no drain sits queued
 * until a drain is mounted, possibly weeks later, and is then sent stale. Neither is a notice anyone
 * gets, so neither is written; the channel survey says which channels carry copies and why.
 */

/** The channels a built-in notice may be copied to. */
export const NOTICE_COPY_CHANNELS = [
  "email",
  "sms",
  "push_mobile",
] as const satisfies readonly NotificationChannel[];
export type NoticeCopyChannel = (typeof NOTICE_COPY_CHANNELS)[number];

export interface ChannelCopyPolicyOptions {
  /**
   * The channels with a registered sender that can reach a recipient (`deliverableChannels` in
   * `delivery-senders-env.ts`): every registered channel, except that `push_mobile` counts only when
   * its sender reaches a person — Web Push (ADR-0579) or a native client over the device-token table
   * (ADR-0624); a bare native client has nothing to address, so a push copy for it could only be
   * recorded unaddressable.
   */
  readonly registeredChannels: readonly NotificationChannel[];
  /** Whether a delivery drain runs in this process (`--notification-drain-ms`). */
  readonly drainMounted: boolean;
  /**
   * The tenant's preferred locale (`defaults.locale` in its settings). A copy is written in the
   * tenant's language when the platform has its notices in that language; otherwise in the in-app
   * notice's. A lookup that throws costs the language, never the copy.
   */
  readonly localeFor?: (tenantId: string) => Promise<string | null>;
}

/** A planner whose one pool read (the tenant's language) is already done: pure, no I/O. */
export type PreparedCopyPlanner = (primary: DispatchInput) => readonly DispatchInput[];

export interface ChannelCopyPlanner {
  (primary: DispatchInput): Promise<readonly DispatchInput[]>;
  /**
   * Reads what the plan needs from the pool for one tenant now, and answers a pure planner for that
   * tenant (ADR-0641) — for a producer that records its notice on a transaction it already holds,
   * where a read on the pool would be ADR-0422's deadlock. Absent on a planner that reads nothing.
   */
  readonly prepare?: (tenantId: string) => Promise<PreparedCopyPlanner>;
}

/** The channels this deployment writes copies on: those with a sender, and none without a drain. */
export function copyChannelsFor(opts: ChannelCopyPolicyOptions): readonly NoticeCopyChannel[] {
  if (!opts.drainMounted) return [];
  const registered = new Set(opts.registeredChannels);
  return NOTICE_COPY_CHANNELS.filter((c) => registered.has(c));
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** The copy's idempotency key: readable where it fits, a digest of the in-app key where it does not. */
export function copyIdempotencyKey(primaryKey: string, channel: NoticeCopyChannel): string {
  const readable = `${primaryKey}#${channel}`;
  return readable.length <= MAX_IDEMPOTENCY_KEY_LENGTH
    ? readable
    : `copy#${channel}#${sha256(primaryKey)}`;
}

const DISPATCH_ID_HEX = 32;

/** The copy itself: the in-app notice with its channel, key, id and locale replaced. */
export function copyOf(
  primary: DispatchInput,
  channel: NoticeCopyChannel,
  language: BuiltinNoticeLanguage,
): DispatchInput {
  const idempotencyKey = copyIdempotencyKey(primary.idempotencyKey, channel);
  return {
    ...primary,
    id: `disp_${sha256(`${primary.tenantId}:${idempotencyKey}`).slice(0, DISPATCH_ID_HEX)}`,
    channel,
    locale: language,
    idempotencyKey,
  };
}

/**
 * The copies for one in-app notice under this deployment's channels. Only an in-app notice of a
 * built-in kind is copied — a tenant-authored template cannot be rendered at delivery time (its
 * variables are not stored), and a digest summary re-emits a channel the notices it pools already
 * chose — and only to the channels its kind asks for.
 */
export function buildChannelCopyPlanner(opts: ChannelCopyPolicyOptions): ChannelCopyPlanner {
  const channels = copyChannelsFor(opts);
  const wantedFor = (primary: DispatchInput): readonly NoticeCopyChannel[] => {
    if (primary.channel !== "in_app" || !isBuiltinNoticeTemplate(primary.templateId)) return [];
    const kind = BUILTIN_NOTICE_KINDS[primary.templateId];
    return channels.filter((c) => kind.copies[c]);
  };
  const tenantLanguageOf = async (tenantId: string): Promise<BuiltinNoticeLanguage | null> => {
    if (opts.localeFor === undefined) return null;
    try {
      return noticeLanguageOf(await opts.localeFor(tenantId));
    } catch {
      return null;
    }
  };
  const plan = (
    primary: DispatchInput,
    wanted: readonly NoticeCopyChannel[],
    tenantLanguage: BuiltinNoticeLanguage | null,
  ): readonly DispatchInput[] => {
    const language = tenantLanguage ?? noticeLanguageOf(primary.locale) ?? "en";
    return wanted.map((c) => copyOf(primary, c, language));
  };
  const planner = async (primary: DispatchInput): Promise<readonly DispatchInput[]> => {
    const wanted = wantedFor(primary);
    if (wanted.length === 0) return [];
    return plan(primary, wanted, await tenantLanguageOf(primary.tenantId));
  };
  return Object.assign(planner, {
    prepare: async (tenantId: string): Promise<PreparedCopyPlanner> => {
      const tenantLanguage = channels.length === 0 ? null : await tenantLanguageOf(tenantId);
      return (primary) =>
        primary.tenantId !== tenantId ? [] : plan(primary, wantedFor(primary), tenantLanguage);
    },
  });
}
