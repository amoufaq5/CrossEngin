import { NOTIFICATION_CHANNELS, type NotificationChannel } from "@crossengin/notifications";
import {
  readWorkspaceSources,
  scanWorkspaceSql,
  stripComments,
} from "@crossengin/testing/strategy";
import { describe, expect, it } from "vitest";

import type { StoreKind } from "./cli.js";
import { BUILTIN_NOTICE_KINDS, BUILTIN_NOTICE_TEMPLATE_IDS } from "./builtin-notice-content.js";
import { addressFor } from "./delivery-drain.js";
import { NOTICE_COPY_CHANNELS } from "./notification-channel-copies.js";
import {
  CHANNEL_ADDRESS_SOURCE,
  NOTIFICATION_CHANNEL_VERDICT_DISPOSITION,
  formatNotificationChannelSurvey,
  surveyNotificationChannels,
  type DispatchProducer,
  type NotificationChannelSurveyInput,
  type NotificationChannelVerdict,
} from "./notification-channel-survey.js";

const ALL_PRODUCERS: ReadonlySet<DispatchProducer> = new Set([
  "design_review_decision",
  "job_failure",
  "unusual_entries_scan",
  "team_chat_mention",
  "billing_band",
  "einvoice_rejection",
  "scheduled_job_notice",
]);
const NONE: ReadonlySet<DispatchProducer> = new Set();

/** The shipped compose: `--store pg`, design review, a drain, and no SES or Twilio variable set. */
const SHIPPED: NotificationChannelSurveyInput = {
  registeredChannels: ["in_app"],
  mountedProducers: ALL_PRODUCERS,
  drainMounted: true,
  storeKind: "pg",
  consoleLinks: true,
};

function verdicts(
  input: NotificationChannelSurveyInput,
): Record<NotificationChannel, NotificationChannelVerdict | undefined> {
  const out: Record<NotificationChannel, NotificationChannelVerdict | undefined> = {
    in_app: undefined,
    email: undefined,
    sms: undefined,
    push_mobile: undefined,
    webhook: undefined,
    voice_call: undefined,
  };
  for (const c of surveyNotificationChannels(input).channels) out[c.channel] = c.verdict;
  return out;
}

function text(input: NotificationChannelSurveyInput): string {
  return formatNotificationChannelSurvey(surveyNotificationChannels(input))
    .map((l) => l.line)
    .join("\n");
}

function levels(input: NotificationChannelSurveyInput): readonly string[] {
  return formatNotificationChannelSurvey(surveyNotificationChannels(input)).map((l) => l.level);
}

describe("surveyNotificationChannels", () => {
  it("answers once per channel, in NOTIFICATION_CHANNELS order", () => {
    expect(surveyNotificationChannels(SHIPPED).channels.map((c) => c.channel)).toEqual([
      ...NOTIFICATION_CHANNELS,
    ]);
  });

  it("says in_app delivers on the shipped compose and that no email or text copy is written", () => {
    const v = verdicts(SHIPPED);
    expect(v.in_app).toBe("delivers");
    // ADR-0568: the copy channels have producers now, and with no sender a copy is not written —
    // so they are said, at info, rather than left silent or called a backlog.
    expect(v.email).toBe("copies_withheld");
    expect(v.sms).toBe("copies_withheld");
    // ADR-0579: push copies have producers too, and with no Web Push sender none is written.
    expect(v.push_mobile).toBe("copies_withheld");
    for (const c of ["webhook", "voice_call"] as const) expect(v[c]).toBe("not_registered");
    expect(levels(SHIPPED)).toEqual(["info"]);
    expect(text(SHIPPED)).toBe(
      "[notify] channels — email, sms, push_mobile: nothing is written on it, because a copy or an applicant's message is recorded on a " +
        "channel only when it has a sender and a running drain; in_app: delivers to the recipients each audience resolves to",
    );
  });

  // Rewritten by ADR-0568: this test pinned that a configured SES/Twilio sender sent nothing,
  // because every dispatch was in_app. Email and text copies are produced now; the idle-sender
  // warning is still true of a channel nothing produces, which voice is.
  it("says email and sms deliver copies once SES and Twilio are configured, and still warns about an idle voice sender", () => {
    const input = {
      ...SHIPPED,
      registeredChannels: ["in_app", "email", "sms", "voice_call"],
    } as const;
    const v = verdicts(input);
    expect(v.email).toBe("delivers");
    expect(v.sms).toBe("delivers");
    expect(v.in_app).toBe("delivers");
    expect(v.voice_call).toBe("registered_without_producer");
    expect(levels(input)).toEqual(["info", "warn", "info"]);
    const out = text(input);
    expect(out).toContain(
      "[notify] email, sms: each in-app notice the platform raises is copied here",
    );
    expect(out).toContain("linking to the console page it is about");
    expect(out).toContain("voice_call: a sender is registered and no message will ever be sent");
    expect(out).toContain(
      "every dispatch this binary writes is on email, sms, push_mobile, in_app",
    );
    expect(out).toContain("reads a phone confirmation code out to a person who asks for a call");
  });

  it("names a missing --console-url when copies are delivered without links", () => {
    const input = {
      ...SHIPPED,
      registeredChannels: ["in_app", "email"],
      consoleLinks: false,
    } as const;
    expect(text(input)).toContain("with no link, because --console-url is not set");
    expect(text({ ...input, consoleLinks: true })).not.toContain("--console-url");
  });

  it("writes no copy with no drain, rather than calling it a backlog", () => {
    const input = {
      ...SHIPPED,
      registeredChannels: ["in_app", "email"],
      drainMounted: false,
    } as const;
    const v = verdicts(input);
    expect(v.email).toBe("copies_withheld");
    expect(v.in_app).toBe("no_drain");
  });

  it("copies to sms only the kinds that ask for it, and to email every kind", () => {
    const smsOnly = new Set<DispatchProducer>(["team_chat_mention"]);
    const input = {
      ...SHIPPED,
      registeredChannels: ["in_app", "email", "sms"],
      mountedProducers: smsOnly,
    } as const;
    const v = verdicts(input);
    expect(v.email).toBe("delivers");
    expect(v.sms).toBe("producer_unmounted");
  });

  it("does not say delivers when the only producer is not mounted (a --read-state-routes-only deployment)", () => {
    const input = { ...SHIPPED, mountedProducers: NONE };
    expect(verdicts(input).in_app).toBe("producer_unmounted");
    const out = text(input);
    expect(out).not.toContain("delivers");
    expect(out).toContain("--require-design-review");
    expect(levels(input)).toEqual(["info", "info"]);
  });

  it("does not say delivers with no drain, so it cannot contradict the drain-absence warning", () => {
    const input = { ...SHIPPED, drainMounted: false };
    expect(verdicts(input).in_app).toBe("no_drain");
    expect(text(input)).not.toContain("delivers");
  });

  it("names the memory store rather than an unmounted producer when nothing can be stored", () => {
    expect(verdicts({ ...SHIPPED, storeKind: "memory", mountedProducers: NONE }).in_app).toBe(
      "no_durable_store",
    );
  });

  it("keeps the idle-sender warning ahead of every deployment fact, because none of them fixes it", () => {
    for (const storeKind of ["memory", "pg", "pg-columns"] as const) {
      for (const drainMounted of [true, false]) {
        const v = verdicts({
          registeredChannels: ["voice_call"],
          mountedProducers: NONE,
          drainMounted,
          storeKind,
          consoleLinks: true,
        });
        expect(v.voice_call).toBe("registered_without_producer");
      }
    }
  });

  it("states the drop for a produced channel with no sender, from the drain's own ladder", () => {
    const input = { ...SHIPPED, registeredChannels: [] };
    expect(verdicts(input).in_app).toBe("produced_without_sender");
    // 30 + 60 + 120 + 240: measured from `decideRetry` at the drain's defaults (attempt 5 is
    // `max_attempts_exhausted`). A change to the ladder should land here and be read.
    expect(text(input)).toContain("no_sender_configured, is retried for about 450s of backoff");
    expect(levels(input)).toContain("warn");
  });

  it("reaches every verdict the disposition map declares, and no other", () => {
    const stores: readonly StoreKind[] = ["memory", "pg", "pg-columns"];
    const subsets: readonly (readonly NotificationChannel[])[] = [
      [],
      ["in_app"],
      ["in_app", "email"],
      ["email", "voice_call"],
    ];
    const reached = new Set<NotificationChannelVerdict>();
    let combos = 0;
    for (const storeKind of stores)
      for (const drainMounted of [true, false])
        for (const mountedProducers of [ALL_PRODUCERS, NONE])
          for (const registeredChannels of subsets) {
            combos += 1;
            for (const c of surveyNotificationChannels({
              storeKind,
              drainMounted,
              mountedProducers,
              registeredChannels,
              consoleLinks: true,
            }).channels)
              reached.add(c.verdict);
          }
    expect(combos).toBe(48);
    expect([...reached].sort()).toEqual(
      Object.keys(NOTIFICATION_CHANNEL_VERDICT_DISPOSITION).sort(),
    );
  });
});

/**
 * The map of which channels have a producer is a declaration, and a declaration nothing compares
 * goes stale silently. These read the workspace from disk and anchor on what a second producer
 * cannot avoid: the table's one INSERT, the store's constructions, and the dispatch row's own
 * `audienceJson` field, which a producer must supply (it is required on `DispatchInput`). They
 * deliberately do not key on a receiver's variable name or on a `channel: "…"` literal anywhere,
 * since a template's content carries one and the digest summary takes its channel from a variable.
 */
describe("the address source map (H-31)", () => {
  it("agrees with addressFor on which channels have an address at all", () => {
    const r = {
      userId: "22222222-2222-4222-8222-222222222222",
      email: "a@x.test",
      phoneE164: "+15550100",
      displayName: null,
      primaryRole: "erp_admin",
      secondaryRoles: [],
    };
    // A push address exists for a person with a subscribed browser (ADR-0579), so `r` carries one.
    const withPush = { ...r, pushSubscribed: true };
    for (const channel of NOTIFICATION_CHANNELS) {
      expect(addressFor(channel, withPush) === null, channel).toBe(
        CHANNEL_ADDRESS_SOURCE[channel] === null,
      );
    }
    expect(addressFor("push_mobile", r)).toBeNull();
  });

  it("says a delivering push channel carries only the fixed line, and warns of no unaddressable channel", () => {
    const withPush = { ...SHIPPED, registeredChannels: ["in_app", "push_mobile"] } as const;
    expect(verdicts(withPush).push_mobile).toBe("delivers");
    expect(text(withPush)).toContain(
      "[notify] push_mobile: each in-app notice of a kind that waits on its recipient is pushed",
    );
    expect(text(withPush)).toContain("never the notice's own text");
    expect(text({ ...withPush, consoleLinks: false })).not.toContain("--console-url");
    expect(text(withPush)).not.toContain("recipient_unaddressable");
    const withWebhook = { ...SHIPPED, registeredChannels: ["in_app", "webhook"] } as const;
    expect(text(withWebhook)).toContain("recorded dropped (recipient_unaddressable), never sent");
  });
});

describe("the producer map against the workspace", () => {
  const sources = readWorkspaceSources().files.filter((f) => !f.file.endsWith(".test.ts"));

  it("finds exactly one INSERT into meta.notification_dispatches, in the notification store", () => {
    const scan = scanWorkspaceSql();
    const inserts = scan.statements.filter((s) => s.kind === "insert");
    // Non-vacuity: the scanner sees the workspace's inserts and this table's other statements.
    expect(inserts.length).toBeGreaterThan(50);
    expect(
      scan.statements.filter((s) => s.table === "notification_dispatches").length,
    ).toBeGreaterThanOrEqual(4);
    expect(inserts.filter((s) => s.table === "notification_dispatches").map((s) => s.file)).toEqual(
      ["apps/operate-server/src/notification-store.ts"],
    );
  });

  it("constructs PostgresNotificationStore only where its two callers are wired", () => {
    const counts = new Map<string, number>();
    for (const f of sources) {
      const n = (stripComments(f.text).match(/\bnew\s+PostgresNotificationStore\s*\(/g) ?? [])
        .length;
      if (n > 0) counts.set(f.file, n);
    }
    // node.ts: the design-review notifier's store, the digest assembler's sink, ADR-0500's
    // automation notices (constructed only when the shared store was not, and shared with the
    // e-invoice rejection notice of ADR-0530 through one memoized helper), and ADR-0525's billing
    // band notices, which ride `automation-notices.ts`' builder (in_app, tenant_admins) and so add no
    // producer to the map. A fifth construction is a fifth way into the table — re-adjudicate the
    // producer map before moving this number.
    expect(Object.fromEntries(counts)).toEqual({ "apps/operate-server/src/node.ts": 4 });
  });

  type AudienceRole = "declares_shape" | "maps_stored_row" | "originates" | "inherits";
  const AUDIENCE_ROLES: Readonly<Record<string, AudienceRole>> = {
    "apps/operate-server/src/notification-store.ts": "declares_shape",
    "packages/notifications/src/delivery.ts": "declares_shape",
    "apps/operate-server/src/delivery-store.ts": "maps_stored_row",
    "apps/operate-server/src/design-notifications.ts": "originates",
    "apps/operate-server/src/automation-notices.ts": "originates",
    // ADR-0566: an @mention in team chat is an in_app notice to one person.
    "apps/operate-server/src/team-chat-model.ts": "originates",
    // ADR-0570: a new careers application is an in_app notice to the recruiters.
    "apps/operate-server/src/recruiting-notices.ts": "originates",
    // ADR-0571: an applicant's own email, straight to the candidate the audience names.
    "apps/operate-server/src/applicant-notices.ts": "originates",
    // ADR-0600: the Article 12(3) notice of an extension, to the data subject's contact address.
    "apps/operate-server/src/subject-access-notices.ts": "originates",
    "apps/operate-server/src/digest-assembly.ts": "inherits",
  };
  const audienceFiles = sources.filter((f) =>
    /\baudienceJson\s*\??\s*:/.test(stripComments(f.text)),
  );

  it("accounts for every module that writes an audienceJson, in both directions", () => {
    expect(audienceFiles.length).toBeGreaterThanOrEqual(3);
    expect(audienceFiles.map((f) => f.file).sort()).toEqual(Object.keys(AUDIENCE_ROLES).sort());
  });

  it("matches the channels an originating builder writes to the channels the survey says are produced", () => {
    const written = new Set<string>();
    for (const f of audienceFiles.filter((x) => AUDIENCE_ROLES[x.file] === "originates")) {
      for (const m of stripComments(f.text).matchAll(/\bchannel\s*:\s*"([a-z_]+)"/g)) {
        written.add(m[1] ?? "");
      }
    }
    expect(written.size).toBeGreaterThan(0);
    const produced = surveyNotificationChannels({
      registeredChannels: [...NOTIFICATION_CHANNELS],
      mountedProducers: ALL_PRODUCERS,
      drainMounted: true,
      storeKind: "pg",
      consoleLinks: true,
    })
      .channels.filter((c) => c.verdict === "delivers")
      .map((c) => c.channel);
    // The builders write in_app; ADR-0568's copies are the in-app notice re-channelled by the store,
    // so the produced set is what the builders write plus the channels a kind is copied to.
    const copied = new Set<string>();
    for (const id of BUILTIN_NOTICE_TEMPLATE_IDS) {
      for (const c of NOTICE_COPY_CHANNELS) if (BUILTIN_NOTICE_KINDS[id].copies[c]) copied.add(c);
    }
    expect([...new Set([...written, ...copied])].sort()).toEqual([...produced].sort());
  });

  it("keeps the digest summary's channel inherited rather than chosen", () => {
    const digest = audienceFiles.find((f) => AUDIENCE_ROLES[f.file] === "inherits");
    const body = stripComments(digest?.text ?? "");
    expect(body).toMatch(/\bchannel\s*:\s*input\.digest\.channel\b/);
    expect(body).not.toMatch(/\bchannel\s*:\s*"/);
  });
});
