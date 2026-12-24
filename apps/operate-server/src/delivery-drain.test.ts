import {
  DeliveryAttemptSchema,
  RETRYABLE_DELIVERY_OUTCOMES,
  type DeliveryAttempt,
  type NotificationChannel,
  type DigestBatch,
  type NotificationDispatch,
  type SuppressionRecord,
  type UserPreferenceMatrix,
} from "@crossengin/notifications";
import type { UnreadableRow } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  QUIET_HOURS_DEFER_ERROR_CODE,
  QUIET_HOURS_DROP_ERROR_CODE,
  RECIPIENT_UNADDRESSABLE_ERROR_CODE,
  addressFor,
  contentRecipientOf,
  drainTenant,
  drainTenants,
  emptyPreferenceMatrix,
  terminalOutcomeFor,
  type DeliveryDrainOptions,
  type DeliveryStoreLike,
  type DigestStoreLike,
  type RecipientResolverLike,
} from "./delivery-drain.js";
import type { NotificationPolicy } from "./delivery-throttle.js";
import { DIGEST_REQUESTING_SYSTEM, DIGEST_TEMPLATE_ID } from "./digest-assembly.js";
import type { DigestAddResult } from "./digest-store.js";
import {
  SenderRegistry,
  InAppSender,
  type ChannelSender,
  type SendRequest,
  type SendResult,
} from "./delivery-senders.js";
import type { ClaimedDispatch, DispatchAdvanceUpdate, DueRetry } from "./delivery-store.js";
import type { ResolvedRecipient } from "./recipient-resolver.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const USER_A = "22222222-2222-4222-8222-222222222222";
const USER_B = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-08-23T12:00:00.000Z");

/**
 * Discards the reporter's findings, which these tests are entitled to do: none of them exercises
 * a store that can refuse a row, since every `FakeStore` hands back already-parsed records.
 *
 * Named rather than `() => {}` inline, copying `delivery-store.test.ts`: the parameter is required
 * precisely so a caller cannot forget it, and a test that quietly discards a report should say
 * that is what it is doing. Two arguments and not one — the drain's reporter carries the tenant,
 * because a drain sweeps every tenant and a finding naming none would be unactionable.
 */
const noUnreadable = (_row: UnreadableRow, _tenantId: string): void => undefined;

function dispatch(overrides: Partial<NotificationDispatch> = {}): NotificationDispatch {
  return {
    id: `disp_${"a".repeat(32)}`,
    tenantId: TENANT,
    templateId: "design_review.approved",
    templateVersion: "1.0.0",
    locale: "en",
    channel: "in_app",
    category: "transactional",
    priority: "high",
    audienceJson: { kind: "tenant_admins", tenantId: TENANT },
    variablesSha256: "b".repeat(64),
    correlationId: null,
    idempotencyKey: "design_review:p1:approved",
    status: "queued",
    queuedAt: NOW.toISOString(),
    startedAt: null,
    completedAt: null,
    recipientCount: 1,
    deliveredCount: 0,
    failedCount: 0,
    suppressedCount: 0,
    cancelledReason: null,
    requestedBy: null,
    requestingSystem: "operate-server.design-review",
    ...overrides,
  };
}

function recipient(userId: string, email: string): ResolvedRecipient {
  return {
    userId,
    email,
    phoneE164: null,
    displayName: null,
    primaryRole: "erp_admin",
    secondaryRoles: [],
  };
}

class FakeStore implements DeliveryStoreLike {
  readonly attempts: DeliveryAttempt[] = [];
  readonly advances: Array<{ rowId: string; update: DispatchAdvanceUpdate }> = [];
  claims: ClaimedDispatch[] = [];
  retries: DueRetry[] = [];
  claimCalls = 0;

  /** The lease the drain paces its heartbeat by; the default, as the real store's. */
  claimLeaseMs = 600_000;
  readonly renewals: string[] = [];
  /** `true` unless a test says the claim was taken away. */
  renewalOutcome = true;
  async renewClaim(_t: string, rowId: string): Promise<boolean> {
    this.renewals.push(rowId);
    return this.renewalOutcome;
  }
  async claimQueued(): Promise<readonly ClaimedDispatch[]> {
    this.claimCalls += 1;
    return this.claims;
  }
  async recordAttempt(_t: string, _r: string, attempt: DeliveryAttempt): Promise<boolean> {
    this.attempts.push(attempt);
    return true;
  }
  async advance(_t: string, rowId: string, update: DispatchAdvanceUpdate): Promise<boolean> {
    this.advances.push({ rowId, update });
    return true;
  }
  async dueRetries(): Promise<readonly DueRetry[]> {
    return this.retries;
  }
  readonly reconciles: string[] = [];
  attempted = new Set<string>();
  unsettled: string[] = [];
  async reconcile(_t: string, rowId: string): Promise<unknown> {
    this.reconciles.push(rowId);
    return undefined;
  }
  async attemptedRecipients(): Promise<ReadonlySet<string>> {
    return this.attempted;
  }
  async unsettledSending(): Promise<readonly string[]> {
    return this.unsettled;
  }
}

class FakeResolver implements RecipientResolverLike {
  suppressions: SuppressionRecord[] = [];
  preferences = new Map<string, UserPreferenceMatrix>();
  audienceCalls: unknown[] = [];

  constructor(public recipients: ResolvedRecipient[] = []) {}

  async resolveAudience(_t: string, audience: unknown): Promise<readonly ResolvedRecipient[]> {
    this.audienceCalls.push(audience);
    return this.recipients;
  }
  async preferencesFor(): Promise<ReadonlyMap<string, UserPreferenceMatrix>> {
    return this.preferences;
  }
  async activeSuppressions(): Promise<readonly SuppressionRecord[]> {
    return this.suppressions;
  }
}

class ScriptedSender implements ChannelSender {
  readonly channel: NotificationChannel = "in_app";
  readonly provider = "in_app_native" as const;
  readonly seen: SendRequest[] = [];
  constructor(private readonly results: SendResult[]) {}
  async send(request: SendRequest): Promise<SendResult> {
    this.seen.push(request);
    return this.results[Math.min(this.seen.length - 1, this.results.length - 1)] as SendResult;
  }
}

function opts(
  store: FakeStore,
  resolver: FakeResolver,
  senders: SenderRegistry = new SenderRegistry([new InAppSender()]),
): DeliveryDrainOptions {
  return { store, resolver, senders, clock: () => NOW, onUnreadable: noUnreadable };
}

function suppression(address: string, channel: NotificationChannel = "in_app"): SuppressionRecord {
  return {
    id: `supp_${"c".repeat(20)}`,
    tenantId: TENANT,
    channel,
    recipientAddress: address,
    reason: "manual_block",
    appliedAt: NOW.toISOString(),
    appliedBy: null,
    expiresAt: null,
    sourceDeliveryId: null,
  };
}

describe("delivery-drain — addressFor", () => {
  it("uses the user id for in_app", () => {
    expect(addressFor("in_app", recipient(USER_A, "a@x.test"))).toBe(USER_A);
  });

  // A push needs a device token and there is no device-token table, so the user id is not an
  // address: it was handed to FCM as one before, which answers `UNREGISTERED` for every user.
  it("answers null for push_mobile and webhook, which have no address source", () => {
    expect(addressFor("push_mobile", recipient(USER_A, "a@x.test"))).toBeNull();
    expect(addressFor("webhook", recipient(USER_A, "a@x.test"))).toBeNull();
  });

  it("uses the email for email", () => {
    expect(addressFor("email", recipient(USER_A, "a@x.test"))).toBe("a@x.test");
  });

  // ADR-0568: a suppression planned from an SES bounce stores the lowercased address and is matched
  // exactly, so a mixed-case stored address must be compared in the same spelling or a hard-bounced
  // mailbox is mailed again on every notice.
  it("spells the email the way a bounce suppression stores it", () => {
    expect(addressFor("email", recipient(USER_A, " Ann@Example.TEST "))).toBe("ann@example.test");
  });

  // Rewritten: this test used to pin that an sms was handed the recipient's email, because the
  // resolver read no phone column. It reads `meta.users.phone_e164` now.
  it("uses the E.164 phone for sms and voice_call, and null where none is stored", () => {
    const withPhone = { ...recipient(USER_A, "a@x.test"), phoneE164: "+15550100" };
    expect(addressFor("sms", withPhone)).toBe("+15550100");
    expect(addressFor("voice_call", withPhone)).toBe("+15550100");
    expect(addressFor("sms", recipient(USER_A, "a@x.test"))).toBeNull();
    expect(addressFor("voice_call", recipient(USER_A, "a@x.test"))).toBeNull();
  });
});

describe("delivery-drain — emptyPreferenceMatrix", () => {
  it("builds a matrix with no entries", () => {
    const m = emptyPreferenceMatrix(TENANT, USER_A, NOW);
    expect(m.entries).toEqual([]);
    expect(m.userId).toBe(USER_A);
    expect(m.tenantId).toBe(TENANT);
  });
});

describe("delivery-drain — terminalOutcomeFor", () => {
  it("keeps a retryable outcome while retries remain", () => {
    expect(terminalOutcomeFor("failed", true)).toBe("failed");
    expect(terminalOutcomeFor("deferred", true)).toBe("deferred");
  });

  it("converts every exhausted retryable outcome to dropped", () => {
    for (const outcome of RETRYABLE_DELIVERY_OUTCOMES) {
      expect(terminalOutcomeFor(outcome, false)).toBe("dropped");
    }
  });

  it("leaves a terminal outcome untouched", () => {
    expect(terminalOutcomeFor("delivered", false)).toBe("delivered");
    expect(terminalOutcomeFor("bounced_hard", false)).toBe("bounced_hard");
  });
});

describe("delivery-drain — drainTenant", () => {
  it("delivers to every resolved recipient and completes the dispatch", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.dispatches).toBe(1);
    expect(report.delivered).toBe(2);
    expect(report.failed).toBe(0);
    expect(store.advances[0]?.update.status).toBe("completed");
    expect(store.advances[0]?.update.deliveredCount).toBe(2);
  });

  it("overwrites the placeholder recipientCount with the resolved fan-out", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ recipientCount: 1 }) }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);

    await drainTenant(opts(store, resolver), TENANT);

    expect(store.advances[0]?.update.recipientCount).toBe(2);
  });

  it("passes the dispatch's own audienceJson to the resolver", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    await drainTenant(opts(store, resolver), TENANT);

    expect(resolver.audienceCalls[0]).toEqual({ kind: "tenant_admins", tenantId: TENANT });
  });

  it("records every attempt against the claimed row", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-9", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    await drainTenant(opts(store, resolver), TENANT);

    expect(store.attempts).toHaveLength(1);
    expect(store.advances[0]?.rowId).toBe("row-9");
  });

  it("writes attempts that pass DeliveryAttemptSchema", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    await drainTenant(opts(store, resolver), TENANT);

    for (const attempt of store.attempts) {
      expect(() => DeliveryAttemptSchema.parse(attempt)).not.toThrow();
    }
  });

  it("delivers a transactional notice to a suppressed recipient anyway", async () => {
    // transactional is a NON_SUPPRESSIBLE category: a review decision must reach the tenant
    // even if that address has been blocked for optional traffic.
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ category: "transactional" }) }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);
    resolver.suppressions = [suppression(USER_B)];

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.delivered).toBe(2);
    expect(report.suppressed).toBe(0);
  });

  it("records a suppressed attempt when the category IS suppressible", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ category: "operational_digest" }) }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);
    resolver.suppressions = [suppression(USER_B)];

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.delivered).toBe(1);
    expect(report.suppressed).toBe(1);
    const suppressed = store.attempts.filter((a) => a.outcome === "suppressed");
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]?.errorMessage).toBe("suppressed");
    expect(() => DeliveryAttemptSchema.parse(suppressed[0])).not.toThrow();
  });

  it("skips a marketing recipient who has not explicitly opted in", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ category: "marketing" }) }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.delivered).toBe(0);
    expect(report.suppressed).toBe(1);
    expect(store.attempts[0]?.errorMessage).toBe("not_opted_in");
  });

  it("completes a dispatch whose audience resolves to nobody, without any attempt", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];

    const report = await drainTenant(opts(store, new FakeResolver([])), TENANT);

    expect(store.attempts).toHaveLength(0);
    expect(store.advances[0]?.update.status).toBe("completed");
    expect(report.delivered).toBe(0);
  });

  it("deduplicates one address reached twice into a single delivery", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_A, "a@x.test"),
    ]);

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.delivered).toBe(1);
    expect(store.attempts).toHaveLength(1);
  });

  it("marks the dispatch failed when no recipient could be delivered to", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const senders = new SenderRegistry([
      new ScriptedSender([
        {
          outcome: "bounced_hard",
          provider: "in_app_native",
          providerMessageId: null,
          httpStatus: null,
          bytesSent: null,
          errorCode: "hard_bounce",
          errorMessage: "no such address",
        },
      ]),
    ]);

    const report = await drainTenant(opts(store, resolver, senders), TENANT);

    expect(report.failed).toBe(1);
    expect(store.advances[0]?.update.status).toBe("failed");
  });

  it("keeps the dispatch sending while a retry is pending", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const senders = new SenderRegistry([
      new ScriptedSender([
        {
          outcome: "deferred",
          provider: "in_app_native",
          providerMessageId: null,
          httpStatus: null,
          bytesSent: null,
          errorCode: null,
          errorMessage: null,
        },
      ]),
    ]);

    const report = await drainTenant(opts(store, resolver, senders), TENANT);

    expect(store.advances[0]?.update.status).toBe("sending");
    expect(store.advances[0]?.update.completedAt).toBeNull();
    expect(report.retryScheduled).toBe(1);
    expect(store.attempts[0]?.nextRetryAt).not.toBeNull();
  });

  it("drops a retryable outcome that has exhausted its attempts", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const senders = new SenderRegistry([
      new ScriptedSender([
        {
          outcome: "failed",
          provider: "in_app_native",
          providerMessageId: null,
          httpStatus: null,
          bytesSent: null,
          errorCode: "boom",
          errorMessage: "boom",
        },
      ]),
    ]);

    const report = await drainTenant({ ...opts(store, resolver, senders), maxAttempts: 1 }, TENANT);

    expect(store.attempts[0]?.outcome).toBe("dropped");
    expect(store.attempts[0]?.nextRetryAt).toBeNull();
    expect(store.attempts[0]?.errorCode).toBe("boom");
    expect(report.failed).toBe(1);
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
  });

  it("records an unrouted failure for a channel with no sender", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ channel: "email" }) }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    await drainTenant(opts(store, resolver, new SenderRegistry()), TENANT);

    expect(store.attempts[0]?.errorCode).toBe("no_sender_configured");
    expect(store.attempts[0]?.nextRetryAt).not.toBeNull();
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
  });

  it("drops an unrouted delivery once the default ladder is spent, so a sender configured later delivers none of it", async () => {
    const d = dispatch({ channel: "email" });
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const first = new FakeStore();
    first.claims = [{ rowId: "row-1", dispatch: d }];
    await drainTenant(opts(first, resolver, new SenderRegistry()), TENANT);
    const attempts: DeliveryAttempt[] = [...first.attempts];
    // Each pass is a due retry of the previous attempt, at the drain's defaults (no `maxAttempts`,
    // which is how node.ts builds it). Bounded so a ladder that stopped ending fails rather than hangs.
    for (let pass = 0; pass < 10; pass += 1) {
      const previous = attempts[attempts.length - 1];
      if (previous === undefined || previous.nextRetryAt === null) break;
      const store = new FakeStore();
      store.retries = [
        {
          rowId: "row-1",
          dispatch: { ...d, status: "sending" },
          recipientAddressSha256: previous.recipientAddressSha256,
          attemptNumber: previous.attemptNumber,
        },
      ];
      await drainTenant(opts(store, resolver, new SenderRegistry()), TENANT);
      attempts.push(...store.attempts);
    }

    expect(attempts.map((a) => a.outcome)).toEqual([
      "failed",
      "failed",
      "failed",
      "failed",
      "dropped",
    ]);
    expect(new Set(attempts.map((a) => a.errorCode))).toEqual(new Set(["no_sender_configured"]));
    const backoffSeconds = attempts
      .slice(0, 4)
      .map((a) => (Date.parse(a.nextRetryAt ?? "") - NOW.getTime()) / 1000);
    expect(backoffSeconds).toEqual([30, 60, 120, 240]);
    expect(attempts[4]?.nextRetryAt).toBeNull();
  });

  it("addresses an email dispatch by email, not user id", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ channel: "email" }) }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const sender = new ScriptedSender([
      {
        outcome: "delivered",
        provider: "in_app_native",
        providerMessageId: "m1",
        httpStatus: 202,
        bytesSent: 10,
        errorCode: null,
        errorMessage: null,
      },
    ]);
    const senders = new SenderRegistry();
    senders.register({ ...sender, channel: "email", send: (r) => sender.send(r) });

    await drainTenant(opts(store, resolver, senders), TENANT);

    expect(sender.seen[0]?.recipientAddress).toBe("a@x.test");
  });

  it("returns a zero report when nothing is queued", async () => {
    const report = await drainTenant(opts(new FakeStore(), new FakeResolver([])), TENANT);
    expect(report).toMatchObject({ dispatches: 0, delivered: 0, failed: 0, retryScheduled: 0 });
  });
});

describe("delivery-drain — retries", () => {
  it("re-sends a due retry with an incremented attempt number", async () => {
    const store = new FakeStore();
    const d = dispatch({ status: "sending" });
    store.retries = [
      {
        rowId: "row-1",
        dispatch: d,
        // sha256 of USER_A, the in_app address
        recipientAddressSha256: "",
        attemptNumber: 1,
      },
    ];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    // Resolve the real hash by draining a queued copy first.
    const probe = new FakeStore();
    probe.claims = [{ rowId: "row-0", dispatch: dispatch() }];
    await drainTenant(opts(probe, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    const hash = probe.attempts[0]?.recipientAddressSha256 ?? "";
    store.retries = [
      { rowId: "row-1", dispatch: d, recipientAddressSha256: hash, attemptNumber: 1 },
    ];

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.retriesAttempted).toBe(1);
    expect(store.attempts[0]?.attemptNumber).toBe(2);
    expect(store.attempts[0]?.attemptKind).toBe("retry");
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
  });

  // This test used to assert that nothing was recorded. That left the retry's attempt the latest
  // and still retryable, so the parent never settled and, with the retry leased, it came back once
  // a lease for ever. It is closed with a terminal attempt now, and no provider is called.
  it("settles a retry whose recipient has left the audience, without sending", async () => {
    const store = new FakeStore();
    store.retries = [
      {
        rowId: "row-1",
        dispatch: dispatch({ status: "sending" }),
        recipientAddressSha256: "f".repeat(64),
        attemptNumber: 1,
      },
    ];

    const report = await drainTenant(opts(store, new FakeResolver([])), TENANT);

    expect(report.retriesAttempted).toBe(0);
    expect(report.dropped).toBe(1);
    expect(store.attempts).toHaveLength(1);
    expect(store.attempts[0]?.outcome).toBe("dropped");
    expect(store.attempts[0]?.attemptNumber).toBe(2);
    expect(store.attempts[0]?.nextRetryAt).toBeNull();
    expect(store.attempts[0]?.sentAt).toBeNull();
    expect(store.attempts[0]?.errorCode).toBe("recipient_no_longer_sendable");
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
  });

  it("settles a retry whose recipient was suppressed since, as suppressed and without sending", async () => {
    const probe = new FakeStore();
    probe.claims = [{ rowId: "row-0", dispatch: dispatch({ category: "operational_digest" }) }];
    await drainTenant(opts(probe, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    const hash = probe.attempts[0]?.recipientAddressSha256 ?? "";
    const store = new FakeStore();
    store.retries = [
      {
        rowId: "row-1",
        dispatch: dispatch({ status: "sending", category: "operational_digest" }),
        recipientAddressSha256: hash,
        attemptNumber: 1,
      },
    ];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    resolver.suppressions = [suppression(USER_A)];
    const sender = new ScriptedSender([DELIVERED_RESULT]);

    const report = await drainTenant(opts(store, resolver, new SenderRegistry([sender])), TENANT);

    expect(sender.seen).toHaveLength(0);
    expect(report.suppressed).toBe(1);
    expect(report.retriesAttempted).toBe(0);
    expect(store.attempts.map((a) => a.outcome)).toEqual(["suppressed"]);
    expect(store.attempts[0]?.nextRetryAt).toBeNull();
  });

  // ADR-0583: a retry read the person's preferences as the defaults, so switching a channel off for
  // a kind of notice after the first attempt failed did not stop the retry.
  it("settles a retry whose recipient switched this channel off since, without sending", async () => {
    const probe = new FakeStore();
    probe.claims = [{ rowId: "row-0", dispatch: dispatch({ category: "operational_digest" }) }];
    await drainTenant(opts(probe, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    const hash = probe.attempts[0]?.recipientAddressSha256 ?? "";
    const store = new FakeStore();
    store.retries = [
      {
        rowId: "row-1",
        dispatch: dispatch({ status: "sending", category: "operational_digest" }),
        recipientAddressSha256: hash,
        attemptNumber: 1,
      },
    ];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    resolver.preferences.set(USER_A, {
      ...emptyPreferenceMatrix(TENANT, USER_A, NOW),
      entries: [
        {
          category: "operational_digest",
          channel: "in_app",
          optedIn: false,
          updatedAt: NOW.toISOString(),
          source: "user_set",
        },
      ],
    });
    const sender = new ScriptedSender([DELIVERED_RESULT]);

    const report = await drainTenant(opts(store, resolver, new SenderRegistry([sender])), TENANT);

    expect(sender.seen).toHaveLength(0);
    expect(report.retriesAttempted).toBe(0);
    expect(store.attempts.map((a) => a.outcome)).toEqual(["suppressed"]);
    expect(store.attempts[0]?.errorMessage).toBe("not_opted_in");
  });
});

const DELIVERED_RESULT: SendResult = {
  outcome: "delivered",
  provider: "in_app_native",
  providerMessageId: "m1",
  httpStatus: null,
  bytesSent: null,
  errorCode: null,
  errorMessage: null,
};

describe("delivery-drain — crash recovery, retry settlement and addressing (H-31)", () => {
  it("reconciles a retry's parent after the retry is attempted", async () => {
    const probe = new FakeStore();
    probe.claims = [{ rowId: "row-0", dispatch: dispatch() }];
    await drainTenant(opts(probe, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    const hash = probe.attempts[0]?.recipientAddressSha256 ?? "";
    const store = new FakeStore();
    store.retries = [
      {
        rowId: "row-1",
        dispatch: dispatch({ status: "sending" }),
        recipientAddressSha256: hash,
        attemptNumber: 1,
      },
    ];
    await drainTenant(opts(store, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    expect(store.reconciles).toEqual(["row-1"]);
  });

  it("settles every sending dispatch the store reports as having nothing pending", async () => {
    const store = new FakeStore();
    store.unsettled = ["row-7", "row-8"];
    await drainTenant(opts(store, new FakeResolver([])), TENANT);
    expect(store.reconciles).toEqual(["row-7", "row-8"]);
  });

  it("does not re-send to a recipient a reclaimed dispatch already attempted", async () => {
    const probe = new FakeStore();
    probe.claims = [{ rowId: "row-0", dispatch: dispatch() }];
    const both = [recipient(USER_A, "a@x.test"), recipient(USER_B, "b@x.test")];
    await drainTenant(opts(probe, new FakeResolver(both)), TENANT);
    const hashA = probe.attempts.find((a) => a.outcome === "delivered")?.recipientAddressSha256;

    const store = new FakeStore();
    store.claims = [{ rowId: "row-9", dispatch: dispatch({ status: "rendering" }) }];
    store.attempted = new Set([hashA ?? ""]);
    const sender = new ScriptedSender([DELIVERED_RESULT]);
    await drainTenant(opts(store, new FakeResolver(both), new SenderRegistry([sender])), TENANT);

    expect(sender.seen).toHaveLength(1);
    expect(store.attempts).toHaveLength(1);
    expect(store.attempts[0]?.recipientAddressSha256).not.toBe(hashA);
    // A reclaimed dispatch's counters are recomputed from the record, not from this pass.
    expect(store.advances).toEqual([]);
    expect(store.reconciles).toContain("row-9");
  });

  it("records an sms recipient with no stored phone as a dropped attempt, and sends nothing", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ channel: "sms" }) }];
    const sms = new ScriptedSender([DELIVERED_RESULT]);
    Object.assign(sms, { channel: "sms", provider: "twilio" });
    await drainTenant(
      opts(store, new FakeResolver([recipient(USER_A, "a@x.test")]), new SenderRegistry([sms])),
      TENANT,
    );
    expect(sms.seen).toEqual([]);
    expect(store.attempts).toHaveLength(1);
    expect(store.attempts[0]?.outcome).toBe("dropped");
    expect(store.attempts[0]?.errorCode).toBe(RECIPIENT_UNADDRESSABLE_ERROR_CODE);
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
    expect(store.advances[0]?.update.status).toBe("failed");
  });

  it("sends an sms to the recipient's E.164 phone, never to their email", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ channel: "sms" }) }];
    const sms = new ScriptedSender([DELIVERED_RESULT]);
    Object.assign(sms, { channel: "sms", provider: "twilio" });
    const withPhone = { ...recipient(USER_A, "a@x.test"), phoneE164: "+15550100" };
    await drainTenant(
      opts(store, new FakeResolver([withPhone]), new SenderRegistry([sms])),
      TENANT,
    );
    expect(sms.seen.map((r) => r.recipientAddress)).toEqual(["+15550100"]);
  });

  it("renders the content per recipient, handing each their own id and language (ADR-0572)", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const sender = new ScriptedSender([DELIVERED_RESULT]);
    const asked: unknown[] = [];
    await drainTenant(
      {
        ...opts(
          store,
          new FakeResolver([
            { ...recipient(USER_A, "a@x.test"), locale: "ar" },
            recipient(USER_B, "b@x.test"),
          ]),
          new SenderRegistry([sender]),
        ),
        content: async (_d, r) => {
          asked.push(r);
          return {
            kind: "rendered",
            content: { subject: "S", body: `for ${r?.userId ?? "?"}`, htmlBody: null },
          };
        },
      },
      TENANT,
    );
    expect(asked).toEqual([
      { userId: USER_A, locale: "ar" },
      { userId: USER_B, locale: null },
    ]);
    expect(sender.seen.map((r) => r.content?.body)).toEqual([`for ${USER_A}`, `for ${USER_B}`]);
  });

  it("names no person to the content source for a recipient that is not one", () => {
    expect(contentRecipientOf(undefined, "applicant:rec_cand1")).toEqual({
      userId: null,
      locale: null,
    });
    expect(contentRecipientOf({ ...recipient(USER_A, "a@x.test"), locale: "ar" }, USER_A)).toEqual({
      userId: USER_A,
      locale: "ar",
    });
  });

  it("sends with no content when the source declines or throws", async () => {
    for (const source of [
      async () => ({ kind: "not_rendered" as const, reason: "variables_not_persisted" as const }),
      async () => {
        throw new Error("boom");
      },
    ]) {
      const store = new FakeStore();
      store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
      const sender = new ScriptedSender([DELIVERED_RESULT]);
      await drainTenant(
        {
          ...opts(
            store,
            new FakeResolver([recipient(USER_A, "a@x.test")]),
            new SenderRegistry([sender]),
          ),
          content: source,
        },
        TENANT,
      );
      expect(sender.seen[0]?.content).toBeNull();
    }
  });

  it("drops a push recipient, because no device token exists to address", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ channel: "push_mobile" }) }];
    await drainTenant(opts(store, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    expect(store.attempts.map((a) => a.errorCode)).toEqual([RECIPIENT_UNADDRESSABLE_ERROR_CODE]);
  });
});

describe("delivery-drain — drainTenants", () => {
  it("aggregates across tenants", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenants(opts(store, resolver), [TENANT, TENANT]);

    expect(report.tenants).toBe(2);
    expect(report.dispatches).toBe(2);
    expect(report.delivered).toBe(2);
  });

  it("routes one tenant's failure to onError and keeps sweeping", async () => {
    const errors: string[] = [];
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const failing: DeliveryStoreLike = {
      ...store,
      claimQueued: async (tenantId: string) => {
        if (tenantId === "bad") throw new Error("nope");
        return store.claimQueued();
      },
      recordAttempt: (t, r, a) => store.recordAttempt(t, r, a),
      advance: (t, r, u) => store.advance(t, r, u),
      dueRetries: () => store.dueRetries(),
      reconcile: (t, r) => store.reconcile(t, r),
      attemptedRecipients: () => store.attemptedRecipients(),
      unsettledSending: () => store.unsettledSending(),
      renewClaim: (t, r) => store.renewClaim(t, r),
    };

    const report = await drainTenants(
      {
        store: failing,
        resolver,
        senders: new SenderRegistry([new InAppSender()]),
        clock: () => NOW,
        onUnreadable: noUnreadable,
        onError: (_e, t) => errors.push(t),
      },
      ["bad", TENANT],
    );

    expect(errors).toEqual(["bad"]);
    expect(report.tenants).toBe(1);
    expect(report.delivered).toBe(1);
  });

  it("returns an empty report for no tenants", async () => {
    const report = await drainTenants(opts(new FakeStore(), new FakeResolver([])), []);
    expect(report).toMatchObject({ tenants: 0, dispatches: 0, delivered: 0 });
  });
});

describe("delivery-drain — quiet hours", () => {
  const QUIET: NotificationPolicy = {
    quietHours: {
      startTime: "22:00",
      endTime: "07:00",
      timezone: "UTC",
      behavior: "defer_to_morning",
      bypassCategories: [],
    },
    digestFrequency: "immediate",
    digestMaxItems: 50,
  };
  // 23:30 UTC — inside the 22:00→07:00 window.
  const NIGHT = new Date("2026-08-23T23:30:00.000Z");

  function nightOpts(
    store: FakeStore,
    resolver: FakeResolver,
    policy: NotificationPolicy,
    digests?: DigestStoreLike,
  ): DeliveryDrainOptions {
    return {
      store,
      resolver,
      senders: new SenderRegistry([new InAppSender()]),
      clock: () => NIGHT,
      onUnreadable: noUnreadable,
      policySource: async () => policy,
      ...(digests !== undefined ? { digests } : {}),
    };
  }

  it("defers instead of sending inside quiet hours", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(nightOpts(store, resolver, QUIET), TENANT);

    expect(report.delivered).toBe(0);
    expect(report.deferred).toBe(1);
    expect(store.attempts[0]?.outcome).toBe("deferred");
    expect(store.attempts[0]?.errorCode).toBe(QUIET_HOURS_DEFER_ERROR_CODE);
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
  });

  it("releases the deferred notice at the end of the quiet window", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    await drainTenant(nightOpts(store, resolver, QUIET), TENANT);

    const releaseAt = store.attempts[0]?.nextRetryAt ?? "";
    expect(Date.parse(releaseAt)).toBeGreaterThan(NIGHT.getTime());
    expect(new Date(releaseAt).toISOString()).toBe("2026-08-24T07:00:00.000Z");
  });

  it("keeps the dispatch sending, not completed, while notices are deferred", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    await drainTenant(nightOpts(store, resolver, QUIET), TENANT);

    expect(store.advances[0]?.update.status).toBe("sending");
    expect(store.advances[0]?.update.completedAt).toBeNull();
  });

  it("sends outside the quiet window", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(
      { ...nightOpts(store, resolver, QUIET), clock: () => new Date("2026-08-23T12:00:00.000Z") },
      TENANT,
    );

    expect(report.delivered).toBe(1);
    expect(report.deferred).toBe(0);
  });

  it("lets a critical-priority notice through quiet hours", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ priority: "critical" }) }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(nightOpts(store, resolver, QUIET), TENANT);

    expect(report.delivered).toBe(1);
  });

  it("lets a bypass category through quiet hours", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ category: "security_alert" }) }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const policy: NotificationPolicy = {
      ...QUIET,
      quietHours: { ...QUIET.quietHours!, bypassCategories: ["security_alert"] },
    };

    const report = await drainTenant(nightOpts(store, resolver, policy), TENANT);

    expect(report.delivered).toBe(1);
  });

  it("drops silently under a drop_silently policy, terminally", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const policy: NotificationPolicy = {
      ...QUIET,
      quietHours: { ...QUIET.quietHours!, behavior: "drop_silently" },
    };

    const report = await drainTenant(nightOpts(store, resolver, policy), TENANT);

    expect(report.dropped).toBe(1);
    expect(store.attempts[0]?.outcome).toBe("dropped");
    expect(store.attempts[0]?.nextRetryAt).toBeNull();
    expect(store.attempts[0]?.errorCode).toBe(QUIET_HOURS_DROP_ERROR_CODE);
    expect(store.advances[0]?.update.status).toBe("failed");
  });

  it("sends when the policy source throws", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(
      {
        ...nightOpts(store, resolver, QUIET),
        policySource: async () => {
          throw new Error("settings unreadable");
        },
      },
      TENANT,
    );

    expect(report.delivered).toBe(1);
  });

  it("sends when no policy source is wired at all", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(opts(store, resolver), TENANT);

    expect(report.delivered).toBe(1);
  });
});

describe("delivery-drain — digest batching", () => {
  const BATCH: NotificationPolicy = {
    quietHours: {
      startTime: "22:00",
      endTime: "07:00",
      timezone: "UTC",
      behavior: "batch_until_morning",
      bypassCategories: [],
    },
    digestFrequency: "hourly",
    digestMaxItems: 50,
  };
  const NIGHT = new Date("2026-08-23T23:30:00.000Z");

  class FakeDigests implements DigestStoreLike {
    readonly opened: DigestBatch[] = [];
    readonly added: string[] = [];
    async openOrReuse(_t: string, batch: DigestBatch): Promise<DigestBatch> {
      const existing = this.opened.find((b) => b.id === batch.id);
      if (existing !== undefined) return existing;
      this.opened.push(batch);
      return batch;
    }
    async addItem(_t: string, digestId: string): Promise<DigestAddResult> {
      this.added.push(digestId);
      return { added: true, itemCount: this.added.length, closed: false };
    }
  }

  function batchOpts(
    store: FakeStore,
    resolver: FakeResolver,
    digests: DigestStoreLike,
  ): DeliveryDrainOptions {
    return {
      store,
      resolver,
      senders: new SenderRegistry([new InAppSender()]),
      clock: () => NIGHT,
      onUnreadable: noUnreadable,
      policySource: async () => BATCH,
      digests,
    };
  }

  it("pools each recipient into a digest instead of sending", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);
    const digests = new FakeDigests();

    const report = await drainTenant(batchOpts(store, resolver, digests), TENANT);

    expect(report.batched).toBe(2);
    expect(report.delivered).toBe(0);
    expect(digests.added).toHaveLength(2);
  });

  it("opens one digest per user, not one per dispatch", async () => {
    const store = new FakeStore();
    store.claims = [
      { rowId: "row-1", dispatch: dispatch() },
      { rowId: "row-2", dispatch: dispatch({ id: `disp_${"c".repeat(32)}` }) },
    ];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const digests = new FakeDigests();

    await drainTenant(batchOpts(store, resolver, digests), TENANT);

    expect(digests.opened).toHaveLength(1);
    expect(digests.added).toHaveLength(2);
    expect(digests.added[0]).toBe(digests.added[1]);
  });

  it("releases every notice in a window at the same instant", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);

    await drainTenant(batchOpts(store, resolver, new FakeDigests()), TENANT);

    const releases = new Set(store.attempts.map((a) => a.nextRetryAt));
    expect(releases.size).toBe(1);
    expect([...releases][0]).toBe("2026-08-24T00:00:00.000Z");
  });

  it("degrades to a plain quiet-hours defer when no digest store is wired", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(
      {
        store,
        resolver,
        senders: new SenderRegistry([new InAppSender()]),
        clock: () => NIGHT,
        onUnreadable: noUnreadable,
        policySource: async () => BATCH,
      },
      TENANT,
    );

    expect(report.batched).toBe(1);
    // Still the quantized hourly boundary, so a degraded batch releases together.
    expect(store.attempts[0]?.nextRetryAt).toBe("2026-08-24T00:00:00.000Z");
  });

  it("degrades to a defer when the digest store throws", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    const errors: unknown[] = [];

    const report = await drainTenant(
      {
        ...batchOpts(store, resolver, {
          openOrReuse: async () => {
            throw new Error("digest table gone");
          },
          addItem: async () => ({ added: false, itemCount: 0, closed: false }),
        }),
        onError: (err) => errors.push(err),
      },
      TENANT,
    );

    expect(report.batched).toBe(1);
    expect(errors).toHaveLength(1);
    expect(store.attempts[0]?.outcome).toBe("deferred");
  });
});

describe("delivery-drain — a digest summary is never re-pooled", () => {
  const BATCH_ALL: NotificationPolicy = {
    quietHours: {
      startTime: "22:00",
      endTime: "07:00",
      timezone: "UTC",
      behavior: "batch_until_morning",
      bypassCategories: [],
    },
    digestFrequency: "hourly",
    digestMaxItems: 50,
  };
  const NIGHT = new Date("2026-08-23T23:30:00.000Z");

  function summaryDispatch(): NotificationDispatch {
    return dispatch({
      id: `disp_${"f".repeat(32)}`,
      templateId: DIGEST_TEMPLATE_ID,
      requestingSystem: DIGEST_REQUESTING_SYSTEM,
      correlationId: `dgst_${"d".repeat(32)}`,
    });
  }

  function nightBatchOpts(store: FakeStore, resolver: FakeResolver): DeliveryDrainOptions {
    return {
      store,
      resolver,
      senders: new SenderRegistry([new InAppSender()]),
      clock: () => NIGHT,
      onUnreadable: noUnreadable,
      policySource: async () => BATCH_ALL,
    };
  }

  it("sends a digest summary inside quiet hours instead of pooling it again", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: summaryDispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(nightBatchOpts(store, resolver), TENANT);

    expect(report.delivered).toBe(1);
    expect(report.batched).toBe(0);
    expect(store.advances[0]?.update.status).toBe("completed");
  });

  it("still pools an ordinary notice under the same policy", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(nightBatchOpts(store, resolver), TENANT);

    expect(report.batched).toBe(1);
    expect(report.delivered).toBe(0);
  });

  it("does not exempt a notice that only borrows the digest template id", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch({ templateId: DIGEST_TEMPLATE_ID }) }];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(nightBatchOpts(store, resolver), TENANT);

    expect(report.batched).toBe(1);
  });

  it("sends a due digest-summary retry rather than deferring it again", async () => {
    const probe = new FakeStore();
    probe.claims = [{ rowId: "row-0", dispatch: summaryDispatch() }];
    await drainTenant(opts(probe, new FakeResolver([recipient(USER_A, "a@x.test")])), TENANT);
    const hash = probe.attempts[0]?.recipientAddressSha256 ?? "";

    const store = new FakeStore();
    store.retries = [
      {
        rowId: "row-1",
        dispatch: { ...summaryDispatch(), status: "sending" },
        recipientAddressSha256: hash,
        attemptNumber: 1,
      },
    ];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);

    const report = await drainTenant(nightBatchOpts(store, resolver), TENANT);

    expect(report.retriesAttempted).toBe(1);
    expect(store.attempts[0]?.outcome).toBe("delivered");
  });
});

describe("delivery-drain — claim heartbeat (ADR-0476)", () => {
  /** A clock that advances `stepMs` on every read, so a fan-out takes measurable time. */
  function steppingClock(stepMs: number): () => Date {
    let t = NOW.getTime();
    return () => {
      const d = new Date(t);
      t += stepMs;
      return d;
    };
  }

  it("issues no heartbeat while the fan-out stays inside a third of the lease", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);
    await drainTenant({ ...opts(store, resolver), clock: steppingClock(1) }, TENANT);
    expect(store.attempts).toHaveLength(2);
    expect(store.renewals).toEqual([]);
  });

  it("renews the claim once a third of the lease has passed, during the fan-out", async () => {
    const store = new FakeStore();
    store.claimLeaseMs = 30_000;
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const recipients = Array.from({ length: 6 }, (_, i) =>
      recipient(`4444444${i.toString()}-4444-4444-8444-444444444444`, `u${i.toString()}@x.test`),
    );
    const resolver = new FakeResolver(recipients);
    // Every clock read is 2 s: a recipient step reads the clock a handful of times, so a 10 s
    // heartbeat interval (30 s / 3) is crossed more than once across six recipients.
    await drainTenant({ ...opts(store, resolver), clock: steppingClock(2_000) }, TENANT);
    expect(store.attempts).toHaveLength(6);
    expect(store.renewals.length).toBeGreaterThanOrEqual(2);
    expect(new Set(store.renewals)).toEqual(new Set(["row-1"]));
  });

  it("renews a dispatch whose turn comes after most of the batch's lease is spent", async () => {
    // The batch is claimed together and drained one dispatch at a time, so a later dispatch's lease
    // is aged from the batch's claim — it is renewed on its first step, before any send.
    const store = new FakeStore();
    store.claimLeaseMs = 9_000;
    store.claims = [
      { rowId: "row-1", dispatch: dispatch() },
      { rowId: "row-2", dispatch: dispatch({ id: `disp_${"b".repeat(32)}` }) },
    ];
    const resolver = new FakeResolver([recipient(USER_A, "a@x.test")]);
    await drainTenant({ ...opts(store, resolver), clock: steppingClock(1_000) }, TENANT);
    expect(store.renewals).toContain("row-2");
  });

  it("renews the rows still waiting in the batch while an earlier dispatch fans out (review)", async () => {
    // A long fan-out on row-1 ages row-2's claim too. Renewing only the row being drained lets
    // row-2 lapse and be taken by a second drain before this one reaches it.
    const log: string[] = [];
    class LoggingStore extends FakeStore {
      override async renewClaim(t: string, rowId: string): Promise<boolean> {
        log.push(`renew:${rowId}`);
        return super.renewClaim(t, rowId);
      }
      override async advance(
        t: string,
        rowId: string,
        update: DispatchAdvanceUpdate,
      ): Promise<boolean> {
        log.push(`advance:${rowId}`);
        return super.advance(t, rowId, update);
      }
    }
    const store = new LoggingStore();
    store.claimLeaseMs = 30_000;
    store.claims = [
      { rowId: "row-1", dispatch: dispatch() },
      { rowId: "row-2", dispatch: dispatch({ id: `disp_${"b".repeat(32)}` }) },
    ];
    const recipients = Array.from({ length: 6 }, (_, i) =>
      recipient(`4444444${i.toString()}-4444-4444-8444-444444444444`, `u${i.toString()}@x.test`),
    );
    await drainTenant(
      { ...opts(store, new FakeResolver(recipients)), clock: steppingClock(2_000) },
      TENANT,
    );
    const firstAdvance = log.indexOf("advance:row-1");
    expect(firstAdvance).toBeGreaterThan(0);
    expect(log.slice(0, firstAdvance)).toContain("renew:row-2");
    // and a drained row is released: nothing renews row-1 after its dispatch has been advanced
    expect(log.slice(firstAdvance + 1)).not.toContain("renew:row-1");
  });

  it("reports a renewal that finds the claim gone, and keeps sending", async () => {
    const store = new FakeStore();
    store.claimLeaseMs = 3;
    store.renewalOutcome = false;
    store.claims = [{ rowId: "row-1", dispatch: dispatch() }];
    const resolver = new FakeResolver([
      recipient(USER_A, "a@x.test"),
      recipient(USER_B, "b@x.test"),
    ]);
    const errors: string[] = [];
    await drainTenant(
      {
        ...opts(store, resolver),
        clock: steppingClock(10),
        onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
      },
      TENANT,
    );
    expect(store.attempts).toHaveLength(2);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/claim on dispatch row row-1 was not renewed/);
  });
});

describe("delivery-drain — an applicant's email (ADR-0571)", () => {
  const AUDIENCE = { kind: "job_applicant", tenantId: TENANT, candidateId: "rec_cand1" };
  const applicantDispatch = (): NotificationDispatch =>
    dispatch({
      templateId: "recruiting.applicant.acknowledgement",
      channel: "email",
      audienceJson: AUDIENCE,
      correlationId: "rec_app1:",
      idempotencyKey: "recruiting.applicant.acknowledgement:rec_app1:received",
    });
  const applicant = (
    email: string,
    withheld?: { code: string; reason: string },
  ): ResolvedRecipient => ({
    userId: "applicant:rec_cand1",
    email,
    phoneE164: null,
    displayName: null,
    primaryRole: "",
    secondaryRoles: [],
    ...(withheld !== undefined ? { withheld } : {}),
  });
  function emailSender(): ScriptedSender {
    const s = new ScriptedSender([DELIVERED_RESULT]);
    Object.assign(s, { channel: "email", provider: "ses" });
    return s;
  }
  const rendered = async () => ({
    kind: "rendered" as const,
    content: { subject: "S", body: "B", htmlBody: null },
  });

  it("sends to the address the candidate holds now", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: applicantDispatch() }];
    const sender = emailSender();
    await drainTenant(
      {
        ...opts(
          store,
          new FakeResolver([applicant("Ann@Example.test")]),
          new SenderRegistry([sender]),
        ),
        content: rendered,
      },
      TENANT,
    );
    expect(sender.seen.map((r) => r.recipientAddress)).toEqual(["ann@example.test"]);
    expect(store.attempts[0]?.outcome).toBe("delivered");
  });

  it("records an anonymised applicant dropped, with the code, and sends nothing", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: applicantDispatch() }];
    const sender = emailSender();
    await drainTenant(
      {
        ...opts(
          store,
          new FakeResolver([applicant("", { code: "applicant_anonymised", reason: "anonymised" })]),
          new SenderRegistry([sender]),
        ),
        content: rendered,
      },
      TENANT,
    );
    expect(sender.seen).toEqual([]);
    expect(store.attempts.map((a) => [a.outcome, a.errorCode])).toEqual([
      ["dropped", "applicant_anonymised"],
    ]);
    expect(() => DeliveryAttemptSchema.parse(store.attempts[0])).not.toThrow();
  });

  it("records a message it cannot render dropped, never the provider's identifier-only notice", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: applicantDispatch() }];
    const sender = emailSender();
    await drainTenant(
      {
        ...opts(store, new FakeResolver([applicant("a@x.test")]), new SenderRegistry([sender])),
        content: async () => ({
          kind: "not_rendered" as const,
          reason: "template_unreadable" as const,
        }),
      },
      TENANT,
    );
    expect(sender.seen).toEqual([]);
    expect(store.attempts.map((a) => [a.outcome, a.errorCode])).toEqual([
      ["dropped", "applicant_notice_unrendered"],
    ]);
  });

  it("is not held by the company's quiet hours, which are its rules for its own people", async () => {
    const store = new FakeStore();
    store.claims = [{ rowId: "row-1", dispatch: applicantDispatch() }];
    const sender = emailSender();
    await drainTenant(
      {
        ...opts(store, new FakeResolver([applicant("a@x.test")]), new SenderRegistry([sender])),
        clock: () => new Date("2026-08-23T23:30:00.000Z"),
        content: rendered,
        policySource: async () => ({
          quietHours: {
            startTime: "22:00",
            endTime: "07:00",
            timezone: "UTC",
            behavior: "defer_to_morning",
            bypassCategories: [],
          },
          digestFrequency: "hourly",
          digestMaxItems: 50,
        }),
      },
      TENANT,
    );
    expect(sender.seen).toHaveLength(1);
  });
});
