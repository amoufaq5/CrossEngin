import { NotificationDispatchSchema } from "@crossengin/notifications";
import { describe, expect, it } from "vitest";

import { buildDeviceTokenMovedDispatch, buildJobFailureDispatch } from "./automation-notices.js";
import {
  buildChannelCopyPlanner,
  copyChannelsFor,
  copyIdempotencyKey,
  copyOf,
} from "./notification-channel-copies.js";
import { buildMentionDispatch } from "./team-chat-model.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const NOW = "2026-12-21T09:00:00.000Z";

const jobFailure = buildJobFailureDispatch(
  TENANT,
  { runId: RUN, jobId: "erp-core-overdue", status: "failed", code: null, completedAt: NOW },
  NOW,
);
const mention = buildMentionDispatch({
  tenantId: TENANT,
  channelId: "44444444-4444-4444-8444-444444444444",
  channelKind: "public",
  messageId: "55555555-5555-4555-8555-555555555555",
  mentionedUserId: USER,
  now: NOW,
});

describe("copyChannelsFor", () => {
  it("writes copies only on a registered channel, and none with no drain", () => {
    expect(copyChannelsFor({ registeredChannels: ["in_app"], drainMounted: true })).toEqual([]);
    expect(
      copyChannelsFor({ registeredChannels: ["in_app", "email", "sms"], drainMounted: true }),
    ).toEqual(["email", "sms"]);
    expect(
      copyChannelsFor({ registeredChannels: ["in_app", "email", "sms"], drainMounted: false }),
    ).toEqual([]);
  });
});

describe("buildChannelCopyPlanner", () => {
  const planner = buildChannelCopyPlanner({
    registeredChannels: ["in_app", "email", "sms"],
    drainMounted: true,
  });

  it("copies a mention to email only, keeping its audience, category and correlation", async () => {
    const copies = await planner(mention);
    expect(copies.map((c) => c.channel)).toEqual(["email"]);
    const [email] = copies;
    expect(email?.audienceJson).toEqual(mention.audienceJson);
    expect(email?.category).toBe(mention.category);
    expect(email?.correlationId).toBe(mention.correlationId);
    expect(email?.idempotencyKey).toBe(`${mention.idempotencyKey}#email`);
    expect(email?.id).not.toBe(mention.id);
    // A copy is a dispatch the ledger's contract accepts.
    expect(NotificationDispatchSchema.safeParse(email).success).toBe(true);
  });

  it("copies nothing that is not an in-app notice of a built-in kind", async () => {
    expect(await planner({ ...mention, channel: "email" })).toEqual([]);
    expect(await planner({ ...mention, templateId: "tenant.authored" })).toEqual([]);
  });

  it("writes the copy in the tenant's language when the platform has its notices in it", async () => {
    const arabic = buildChannelCopyPlanner({
      registeredChannels: ["in_app", "email"],
      drainMounted: true,
      localeFor: async () => "ar-AE",
    });
    expect((await arabic(jobFailure)).map((c) => c.locale)).toEqual(["ar"]);
    const french = buildChannelCopyPlanner({
      registeredChannels: ["in_app", "email"],
      drainMounted: true,
      localeFor: async () => "fr-FR",
    });
    expect((await french(jobFailure)).map((c) => c.locale)).toEqual(["en"]);
    const failing = buildChannelCopyPlanner({
      registeredChannels: ["in_app", "email"],
      drainMounted: true,
      localeFor: async () => {
        throw new Error("settings down");
      },
    });
    expect((await failing(jobFailure)).map((c) => c.locale)).toEqual(["en"]);
  });

  it("keys a copy deterministically and within the ledger's 255 characters", () => {
    expect(copyIdempotencyKey("k", "sms")).toBe("k#sms");
    const long = copyIdempotencyKey("x".repeat(260), "email");
    expect(long.length).toBeLessThanOrEqual(255);
    expect(long).toBe(copyIdempotencyKey("x".repeat(260), "email"));
    expect(copyOf(jobFailure, "email", "en").id).toBe(copyOf(jobFailure, "email", "en").id);
    expect(copyOf(jobFailure, "email", "en").id).not.toBe(copyOf(jobFailure, "sms", "en").id);
  });
});

describe("a prepared copy planner (ADR-0641)", () => {
  const moved = buildDeviceTokenMovedDispatch(
    TENANT,
    {
      deviceId: "66666666-6666-4666-8666-666666666666",
      previousUserId: USER,
      provider: "apns",
      tokenEnding: "a1b2",
    },
    NOW,
  );

  it("reads the tenant's language once, up front, and then plans with no read", async () => {
    let reads = 0;
    const planner = buildChannelCopyPlanner({
      registeredChannels: ["in_app", "email", "sms"],
      drainMounted: true,
      localeFor: async () => {
        reads += 1;
        return "ar-SA";
      },
    });
    const plan = await planner.prepare!(TENANT);
    expect(reads).toBe(1);
    const copies = plan(moved);
    expect(reads).toBe(1);
    // A device-moved notice is copied to email, never to a phone it is about.
    expect(copies.map((c) => [c.channel, c.locale])).toEqual([["email", "ar"]]);
    expect(copies).toEqual(await planner(moved));
  });

  it("plans nothing for another tenant's notice", async () => {
    const planner = buildChannelCopyPlanner({
      registeredChannels: ["in_app", "email"],
      drainMounted: true,
    });
    const plan = await planner.prepare!("77777777-7777-4777-8777-777777777777");
    expect(plan(moved)).toEqual([]);
  });
});
