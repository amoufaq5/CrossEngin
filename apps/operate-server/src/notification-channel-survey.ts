import { NOTIFICATION_CHANNELS, type NotificationChannel } from "@crossengin/notifications";

import type { StoreKind } from "./cli.js";
import {
  BUILTIN_NOTICE_KINDS,
  BUILTIN_NOTICE_TEMPLATE_IDS,
  type BuiltinNoticeTemplateId,
  type NoticeProducer,
} from "./builtin-notice-content.js";
import { planRetry } from "./delivery-plan.js";
import { NOTICE_COPY_CHANNELS } from "./notification-channel-copies.js";
import { UNROUTED_ERROR_CODE, unroutedResult } from "./delivery-senders.js";

/**
 * Whether this deployment can deliver a notification on each channel — the question the old
 * `[notify] channels: …` line was read as answering and did not.
 *
 * That line listed the channels with a registered *sender*. A sender is only the last hop: a
 * message also needs something that writes a dispatch on its channel, a durable store to write it
 * into, and a drain to hand it to the sender. Measured with the workspace SQL scanner, there is one
 * `INSERT` into `meta.notification_dispatches` (`PostgresNotificationStore.record`) and its two
 * callers are a design-review decision, whose channel is the literal `in_app`, and the digest
 * summary, whose channel is copied from the dispatches it pools. So an operator who filled the SES
 * and Twilio variables read `[notify] channels: in_app, email, sms` and no email or SMS was ever
 * sent, because nothing could ask for one.
 *
 * Every input is required and none defaults (ADR-0413's rule: a survey that assumes its producers
 * are mounted prints the reassuring answer on exactly the deployment that does not mount them).
 */

/**
 * The code paths in this binary that *originate* a dispatch. The digest summary is not one: it
 * re-emits the channel of dispatches already written, so it can never put a message on a channel
 * nothing else reaches. Since ADR-0568 the list is `builtin-notice-content.ts`' producers, because
 * that module's total map is where each notice kind's producer and copy channels are stated.
 */
export type DispatchProducer = NoticeProducer;

const PRODUCER_DESCRIPTION: Readonly<Record<DispatchProducer, string>> = {
  design_review_decision:
    "a design-review decision, mounted by --design-review or --require-design-review",
  job_failure:
    "a failed background job run, mounted by --workflow-workers when a job has a handler (ADR-0500)",
  unusual_entries_scan:
    "the scheduled unusual-entries review, mounted by --unusual-entries-scan-hours (ADR-0500)",
  team_chat_mention: "an @mention in team chat, mounted by --team-chat (ADR-0566)",
  billing_band: "a billing band change, mounted by --module-billing (ADR-0525)",
  einvoice_rejection: "a tax authority's e-invoice rejection, mounted by --einvoicing (ADR-0530)",
  careers_application:
    "a new application through the public careers page, mounted by --careers (ADR-0570)",
  careers_applicant:
    "an applicant's own email (acknowledgement, interview, decision), mounted by --careers for a company that turns on recruiting.applicantEmails (ADR-0571)",
  scheduled_job_notice:
    "a job that raises a notice (a pharmacovigilance deadline, a batch-balance drift, an activity due), mounted by --workflow-workers",
  scheduled_report:
    "a scheduled saved report's result or refusal, mounted by --report-schedules (ADR-0582)",
  marketplace_tenancy_revisit:
    "an installed pack the deployment's tenancy no longer admits, mounted by --pack-catalog when a catalogued pack requires a dedicated tenant (ADR-0601)",
  subject_access_deadline:
    "a data subject's access request close to or past its Article 12(3) deadline, mounted by --subject-access-role (ADR-0600)",
  subject_access_extension:
    "the Article 12(3) notice of an extension, emailed to the requester's contact address, mounted by --subject-access-role (ADR-0600)",
  payroll_paid:
    "a payslip ready when a payroll run is paid, for an employee whose profile names a user (ADR-0606)",
  device_token_moved:
    "a phone's push token registered by another person in the company, told to its previous holder, mounted by --preference-routes (ADR-0633)",
  subject_erasure_review:
    "a kept record's review date after a person's erasure (pharmacovigilance records), mounted by --subject-erasure (ADR-0629)",
  payroll_link_scan:
    "an employee's payroll sign-in link gone stale, found by the hourly scan beside the job worker when payroll is wired (ADR-0645)",
};

/** The channels a notice is copied to, rather than originally written on (ADR-0568). */
const COPY_CHANNELS: ReadonlySet<NotificationChannel> = new Set(NOTICE_COPY_CHANNELS);

function producersOf(
  predicate: (kind: (typeof BUILTIN_NOTICE_KINDS)[BuiltinNoticeTemplateId]) => boolean,
): readonly DispatchProducer[] {
  const out = new Set<DispatchProducer>();
  for (const id of BUILTIN_NOTICE_TEMPLATE_IDS) {
    const kind = BUILTIN_NOTICE_KINDS[id];
    if (predicate(kind)) out.add(kind.producer);
  }
  return [...out];
}

/**
 * Total over the channels, so a seventh channel is a compile error here rather than a silence.
 * Derived from the notice kinds: a member's kind is written in-app and copied to email and text as
 * its entry says, and an applicant's kind is written straight to email (ADR-0571), so this cannot
 * claim a channel no kind reaches or miss one a kind does.
 */
const CHANNEL_DISPATCH_PRODUCERS: Readonly<
  Record<NotificationChannel, readonly DispatchProducer[]>
> = {
  in_app: producersOf((k) => k.reader.kind === "member"),
  email: producersOf(
    (k) => k.copies.email || k.reader.kind === "applicant" || k.reader.kind === "requester",
  ),
  sms: producersOf((k) => k.copies.sms),
  push_mobile: producersOf((k) => k.copies.push_mobile),
  webhook: [],
  voice_call: [],
};

/**
 * Where the drain takes each channel's recipient address from (`addressFor` in
 * `delivery-drain.ts`, which this mirrors and which a test holds to it). `null` is the claim that
 * no address source exists: a recipient on that channel is recorded `dropped` with
 * `recipient_unaddressable` rather than handed to a provider. Before, sms and voice were handed the
 * recipient's email and push the user's id.
 */
export const CHANNEL_ADDRESS_SOURCE: Readonly<Record<NotificationChannel, string | null>> = {
  in_app: "the user id",
  email: "meta.users.email",
  sms: "meta.users.phone_e164",
  voice_call: "meta.users.phone_e164",
  push_mobile:
    "meta.notification_push_subscriptions (each browser a person turned notifications on in), or " +
    "meta.notification_device_tokens for a native provider (each phone app a person signed in to)",
  webhook: null,
};

const NO_ADDRESS_REASON: Readonly<Record<NotificationChannel, string>> = {
  in_app: "",
  email: "",
  sms: "",
  voice_call: "",
  push_mobile: "",
  webhook: "no per-recipient webhook endpoint is modelled",
};

export type NotificationChannelVerdict =
  | "delivers"
  | "no_durable_store"
  | "producer_unmounted"
  | "copies_withheld"
  | "no_drain"
  | "produced_without_sender"
  | "registered_without_producer"
  | "not_registered";

/**
 * How loudly each verdict is said. `warn` is reserved for the two states an operator configured
 * into and cannot see from the sender list: a sender for a channel nothing produces, and a produced
 * channel with no sender. `no_drain` is info here because the drain-absence warning beside this
 * line already says it, and saying it twice at warn would make the two read as two faults.
 */
export const NOTIFICATION_CHANNEL_VERDICT_DISPOSITION: Readonly<
  Record<NotificationChannelVerdict, "silent" | "info" | "warn">
> = {
  delivers: "info",
  no_durable_store: "info",
  producer_unmounted: "info",
  copies_withheld: "info",
  no_drain: "info",
  produced_without_sender: "warn",
  registered_without_producer: "warn",
  not_registered: "silent",
};

const VERDICT_PHRASE: Readonly<Record<NotificationChannelVerdict, string>> = {
  delivers: "delivers to the recipients each audience resolves to",
  no_durable_store: "nothing is enqueued, because --store memory has no notification store",
  producer_unmounted: "nothing is enqueued, because its producer is not mounted",
  copies_withheld:
    "nothing is written on it, because a copy or an applicant's message is recorded on a channel only when it has a sender and a running drain",
  no_drain: "enqueued and never delivered, because no delivery drain is running",
  produced_without_sender: "produced with no sender registered",
  registered_without_producer: "sender registered, no producer in this binary",
  not_registered: "not registered",
};

export interface NotificationChannelSurveyInput {
  /**
   * The channels with a sender that can reach a recipient — `deliverableChannels`, which leaves out
   * a native push client with no device-token store behind it (ADR-0579, ADR-0624).
   */
  readonly registeredChannels: readonly NotificationChannel[];
  /** The empty set is the claim that nothing here writes a dispatch, not a default. */
  readonly mountedProducers: ReadonlySet<DispatchProducer>;
  readonly drainMounted: boolean;
  readonly storeKind: StoreKind;
  /** Whether `--console-url` is set, so an email or text copy can link back to the console. */
  readonly consoleLinks: boolean;
  /**
   * The provider behind each registered channel (ADR-0605), so the line says `email via sendgrid`
   * rather than leaving an operator to guess which of five email providers a channel sends through.
   * Absent means the caller did not say, and the line names the channel alone.
   */
  readonly providers?: Readonly<Partial<Record<NotificationChannel, string>>>;
}

export interface NotificationChannelReach {
  readonly channel: NotificationChannel;
  readonly verdict: NotificationChannelVerdict;
  /** Whether a sender is registered, which the verdict does not always say. */
  readonly registered: boolean;
  /** The provider behind the registered sender, when the caller said (ADR-0605). */
  readonly provider: string | null;
}

export interface NotificationChannelSurvey {
  /** In `NOTIFICATION_CHANNELS` order, one per channel. */
  readonly channels: readonly NotificationChannelReach[];
  readonly consoleLinks: boolean;
  /** Whether the applicant-email producer is mounted (`--careers` on a Postgres store), ADR-0571. */
  readonly applicantEmails: boolean;
}

function verdictFor(
  channel: NotificationChannel,
  input: NotificationChannelSurveyInput,
  registered: ReadonlySet<NotificationChannel>,
): NotificationChannelVerdict {
  const producers = CHANNEL_DISPATCH_PRODUCERS[channel];
  // Checked first because it is the one no configuration changes: a registered sender for a
  // channel nothing produces stays idle whatever the store, the drain or the flags say.
  if (producers.length === 0) {
    return registered.has(channel) ? "registered_without_producer" : "not_registered";
  }
  if (input.storeKind === "memory") return "no_durable_store";
  if (!producers.some((p) => input.mountedProducers.has(p))) return "producer_unmounted";
  // A copy channel is written only when it can be sent (`notification-channel-copies.ts`), so with
  // no sender or no drain nothing is queued on it — not a backlog awaiting a drain, not a dispatch
  // retried and dropped. Saying "no_drain" or "produced_without_sender" here would describe rows
  // that do not exist.
  if (COPY_CHANNELS.has(channel) && (!input.drainMounted || !registered.has(channel))) {
    return "copies_withheld";
  }
  if (!input.drainMounted) return "no_drain";
  if (!registered.has(channel)) return "produced_without_sender";
  return "delivers";
}

export function surveyNotificationChannels(
  input: NotificationChannelSurveyInput,
): NotificationChannelSurvey {
  const registered = new Set(input.registeredChannels);
  return {
    channels: NOTIFICATION_CHANNELS.map((channel) => ({
      channel,
      verdict: verdictFor(channel, input, registered),
      registered: registered.has(channel),
      provider: registered.has(channel) ? (input.providers?.[channel] ?? null) : null,
    })),
    consoleLinks: input.consoleLinks,
    applicantEmails: input.mountedProducers.has("careers_applicant"),
  };
}

/**
 * Seconds of backoff an unrouted delivery survives before the drain records it `dropped`, derived
 * from the drain's own retry planner at the defaults `node.ts` runs it with (it passes no
 * `maxAttempts`), so the figure in the boot line cannot drift from the ladder.
 */
function unroutedLifetimeSeconds(): number {
  const outcome = unroutedResult("email").outcome;
  const epoch = new Date(0);
  let total = 0;
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const retry = planRetry({ outcome, attemptNumber: attempt, now: epoch });
    if (!retry.shouldRetry || retry.nextRetryAt === null) return total;
    total += (Date.parse(retry.nextRetryAt) - epoch.getTime()) / 1000;
  }
  return total;
}

export interface NotificationSurveyLine {
  readonly level: "info" | "warn";
  readonly line: string;
}

export function formatNotificationChannelSurvey(
  survey: NotificationChannelSurvey,
): readonly NotificationSurveyLine[] {
  const shown = survey.channels.filter(
    (c) => NOTIFICATION_CHANNEL_VERDICT_DISPOSITION[c.verdict] !== "silent",
  );
  const groups = new Map<NotificationChannelVerdict, NotificationChannel[]>();
  for (const c of shown) groups.set(c.verdict, [...(groups.get(c.verdict) ?? []), c.channel]);
  const providerOf = new Map(survey.channels.map((c) => [c.channel, c.provider]));
  const named = (channel: NotificationChannel): string => {
    const provider = providerOf.get(channel) ?? null;
    return provider === null ? channel : `${channel} via ${provider}`;
  };
  const summary =
    groups.size === 0
      ? "no channel is produced or registered"
      : [...groups]
          .map(([verdict, chans]) => `${chans.map(named).join(", ")}: ${VERDICT_PHRASE[verdict]}`)
          .join("; ");
  const lines: NotificationSurveyLine[] = [
    { level: "info", line: `[notify] channels — ${summary}` },
  ];

  const unmounted = groups.get("producer_unmounted") ?? [];
  if (unmounted.length > 0) {
    const producers = [...new Set(unmounted.flatMap((c) => CHANNEL_DISPATCH_PRODUCERS[c]))].map(
      (p) => PRODUCER_DESCRIPTION[p],
    );
    lines.push({
      level: "info",
      line: `[notify] ${unmounted.join(", ")} is produced in this binary only by ${producers.join("; or ")}`,
    });
  }

  const idle = groups.get("registered_without_producer") ?? [];
  if (idle.length > 0) {
    const produced = NOTIFICATION_CHANNELS.filter((c) => CHANNEL_DISPATCH_PRODUCERS[c].length > 0);
    const reach =
      produced.length === 0
        ? "nothing in this binary writes a dispatch on any channel"
        : `every dispatch this binary writes is on ${produced.join(", ")}`;
    lines.push({
      level: "warn",
      line:
        `[notify] ${idle.join(", ")}: a sender is registered and no message will ever be sent on ` +
        `${idle.length === 1 ? "it" : "them"} — ${reach}. No flag or environment variable changes that.` +
        // Not a dispatch, so not this survey's subject, but it is the one use the sender has (ADR-0583):
        // without the clause the line reads as though configuring voice were pointless.
        (idle.includes("voice_call")
          ? " (A voice sender is still used outside the ledger: it reads a phone confirmation code out to" +
            " a person who asks for a call under Account → Notification settings, with --preference-routes.)"
          : ""),
    });
  }

  // Push is said on its own line: it carries no message text and opens a console path, which needs no
  // --console-url, so the sentence below would be wrong about it either way (ADR-0579).
  const copied = survey.channels
    .filter(
      (c) =>
        COPY_CHANNELS.has(c.channel) && c.channel !== "push_mobile" && c.verdict === "delivers",
    )
    .map((c) => c.channel);
  if (copied.length > 0) {
    lines.push({
      level: "info",
      line:
        `[notify] ${copied.join(", ")}: each in-app notice the platform raises is copied here, to recipients` +
        " whose preferences allow it" +
        (survey.consoleLinks
          ? ", linking to the console page it is about"
          : " — with no link, because --console-url is not set (add it so a message can link to the console page it is about)"),
    });
  }

  if (survey.channels.some((c) => c.channel === "push_mobile" && c.verdict === "delivers")) {
    lines.push({
      level: "info",
      line:
        // Browsers (ADR-0579) and phone apps (ADR-0624) say different fixed lines, and only the
        // browser's links to a console page, so this line names neither's wording.
        "[notify] push_mobile: each in-app notice of a kind that waits on its recipient is pushed, to every browser" +
        " or phone app they turned notifications on in, as a fixed notice from the deployment's own catalog" +
        " — never the notice's own text",
    });
  }

  const applicantEmail = survey.channels.find((c) => c.channel === "email");
  if (applicantEmail?.verdict === "delivers" && survey.applicantEmails) {
    lines.push({
      level: "info",
      line:
        "[notify] email: an applicant who applied through a careers page is written to directly — an acknowledgement," +
        " an interview's time and a decision — for each company that turns on recruiting.applicantEmails",
    });
  }

  const unaddressable = survey.channels
    .filter((c) => c.registered && CHANNEL_ADDRESS_SOURCE[c.channel] === null)
    .map((c) => c.channel);
  if (unaddressable.length > 0) {
    lines.push({
      level: "warn",
      line:
        `[notify] ${unaddressable.join(", ")}: ` +
        unaddressable.map((c) => NO_ADDRESS_REASON[c]).join("; ") +
        " — a recipient there is recorded dropped (recipient_unaddressable), never sent.",
    });
  }

  const unsent = groups.get("produced_without_sender") ?? [];
  if (unsent.length > 0) {
    const seconds = unroutedLifetimeSeconds();
    lines.push({
      level: "warn",
      line:
        `[notify] ${unsent.join(", ")}: dispatches are produced and no sender is registered, so each ` +
        `delivery fails ${UNROUTED_ERROR_CODE}, is retried for about ${seconds.toString()}s of ` +
        "backoff and is then recorded dropped — a sender configured after that delivers none of it.",
    });
  }
  return lines;
}
