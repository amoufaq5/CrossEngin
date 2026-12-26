import { createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { PgConnection } from "@crossengin/kernel-pg";
import {
  decryptWebPushPayload,
  encodeBase64Url,
  type WebPushSendOutcome,
  type WebPushSubscriptionTarget,
} from "@crossengin/notification-providers";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  BUILTIN_NOTICE_KINDS,
  BUILTIN_NOTICE_TEMPLATE_IDS,
  builtinNoticeContent,
} from "./builtin-notice-content.js";
import { deliverableChannels, buildSenderRegistryFromEnv } from "./delivery-senders-env.js";
import { addressFor } from "./delivery-drain.js";
import { buildChannelCopyPlanner } from "./notification-channel-copies.js";
import type { DispatchInput } from "./notification-store.js";
import {
  PostgresPushSubscriptionStore,
  type PushSubscriptionRecord,
  type PushSubscriptionSource,
} from "./push-subscription-store.js";
import { resolveWebPushConfig } from "./web-push-env.js";
import {
  isConsolePushPath,
  WEB_PUSH_NOTICE,
  webPushPayload,
  webPushPayloadViolations,
} from "./web-push-notice.js";
import { WebPushChannelSender, type WebPushTransport } from "./web-push-sender.js";
import type { SendRequest } from "./delivery-senders.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-0000000000aa";
const D = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";

function browserKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = Buffer.alloc(16, 9);
  return {
    priv: ecdh.getPrivateKey(),
    p256dh: encodeBase64Url(ecdh.getPublicKey()),
    auth: encodeBase64Url(auth),
    authBytes: auth,
  };
}

function record(over: Partial<PushSubscriptionRecord> = {}): PushSubscriptionRecord {
  const keys = browserKeys();
  return {
    id: "00000000-0000-4000-8000-00000000c001",
    tenantId: TENANT,
    userId: USER,
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: keys.p256dh,
    authSecret: keys.auth,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...over,
  };
}

describe("the fixed push notice", () => {
  it("never varies with content: the payload is the notice and a checked path", () => {
    const p = webPushPayload("en", "/e/invoices/abc");
    expect(p).toEqual({
      v: 1,
      title: "CrossEngin",
      body: "You have a new notification in CrossEngin.",
      path: "/e/invoices/abc",
      tag: "crossengin-notice",
      lang: "en",
      dir: "ltr",
    });
    expect(webPushPayloadViolations(p)).toEqual([]);
    expect(webPushPayload("ar", null)).toMatchObject({
      path: "/notifications",
      dir: "rtl",
      body: WEB_PUSH_NOTICE.ar.body,
    });
  });

  it("refuses a path that is not one in this console, falling back to the inbox", () => {
    for (const bad of [
      "//evil.test/x",
      "https://evil.test",
      "/\\evil",
      "javascript:alert(1)",
      "/a b",
      `/${"x".repeat(600)}`,
    ]) {
      expect(isConsolePushPath(bad), bad).toBe(false);
      expect(webPushPayload("en", bad).path).toBe("/notifications");
    }
    expect(isConsolePushPath("/chat?channel=a&message=b")).toBe(true);
  });

  it("names every departure from the notice", () => {
    const p = webPushPayload("en", "/notifications");
    expect(
      webPushPayloadViolations({ ...p, body: "Invoice INV-1 for 400.00 was rejected" }),
    ).toEqual(["body"]);
    expect(webPushPayloadViolations({ ...p, title: "x" })).toEqual(["title"]);
    expect(webPushPayloadViolations({ ...p, extra: "y" } as typeof p)).toEqual(["keys"]);
  });

  it("is the text the service worker shows, in both languages, so the two ends cannot drift", () => {
    const sw = readFileSync(
      fileURLToPath(new URL("../../operate-web/public/sw.js", import.meta.url)),
      "utf8",
    );
    for (const lang of ["en", "ar"] as const) {
      expect(sw).toContain(`body: "${WEB_PUSH_NOTICE[lang].body}"`);
      expect(sw).toContain(`title: "${WEB_PUSH_NOTICE[lang].title}"`);
    }
    // The worker decides the words itself and reads only the language and the path from a payload.
    expect(sw).not.toMatch(/data\.title|data\.body/);
  });
});

describe("the push copy policy", () => {
  it("copies only member kinds, and never an applicant's message", () => {
    for (const id of BUILTIN_NOTICE_TEMPLATE_IDS) {
      const kind = BUILTIN_NOTICE_KINDS[id];
      if (kind.reader.kind === "applicant") expect(kind.copies.push_mobile, id).toBe(false);
    }
    const pushed = BUILTIN_NOTICE_TEMPLATE_IDS.filter(
      (id) => BUILTIN_NOTICE_KINDS[id].copies.push_mobile,
    ).sort();
    expect(pushed).toEqual(
      [
        "automation.activity_due",
        "automation.bank_feed",
        "automation.einvoice_rejected",
        "automation.job_failed",
        "automation.lot_balance_drift",
        "automation.pack_tenancy_lapsed",
        "automation.payment_dispute",
        "automation.payslip_ready",
        "automation.pv_deadline",
        "automation.report_run_refused",
        "automation.subject_access_deadline",
        "chat.mention",
        "design_review.approved",
        "design_review.rejected",
      ].sort(),
    );
  });

  it("writes a push copy only beside an in-app notice when push_mobile is deliverable", async () => {
    const primary: DispatchInput = {
      id: "disp_primary0000000000000000000000",
      tenantId: TENANT,
      templateId: "chat.mention",
      locale: "en",
      channel: "in_app",
      audience: { kind: "specific_user", userId: USER },
      variablesSha256: "0".repeat(64),
      correlationId: "channel:ch:msg",
      category: "system_notice",
      priority: "normal",
      idempotencyKey: "chat:mention:1",
    } as unknown as DispatchInput;
    const on = buildChannelCopyPlanner({
      registeredChannels: ["in_app", "push_mobile"],
      drainMounted: true,
    });
    const copies = await on(primary);
    expect(copies.map((c) => c.channel)).toEqual(["push_mobile"]);
    expect(copies[0]?.idempotencyKey).toBe("chat:mention:1#push_mobile");
    const off = buildChannelCopyPlanner({ registeredChannels: ["in_app"], drainMounted: true });
    expect(await off(primary)).toEqual([]);
  });

  it("renders a push copy as the fixed notice and the notice's own console page", async () => {
    const content = builtinNoticeContent({ consoleUrl: null, jobName: () => null });
    const dispatch = {
      templateId: "automation.einvoice_rejected",
      channel: "push_mobile",
      locale: "ar",
      correlationId: `edoc_${"a".repeat(32)}:inv_1`,
      tenantId: TENANT,
      category: "system_notice",
    } as never;
    const out = await content(dispatch);
    expect(out?.kind).toBe("rendered");
    if (out?.kind !== "rendered") return;
    expect(out.content.body).toBe(WEB_PUSH_NOTICE.ar.body);
    expect(out.content.push?.urgency).toBe("high");
    expect(out.content.push?.openPath).toBe("/e/invoices/inv_1");
  });
});

describe("addressFor push_mobile", () => {
  const base = {
    userId: USER,
    email: "a@b.test",
    phoneE164: null,
    displayName: null,
    primaryRole: "x",
    secondaryRoles: [],
  };
  it("is the person only when they have a subscribed browser", () => {
    expect(addressFor("push_mobile", base)).toBeNull();
    expect(addressFor("push_mobile", { ...base, pushSubscribed: true })).toBe(USER);
  });
});

describe("resolveWebPushConfig", () => {
  it("is absent with nothing set and configured with a key and a subject", () => {
    expect(resolveWebPushConfig({}).kind).toBe("absent");
    const r = resolveWebPushConfig({
      WEB_PUSH_VAPID_PRIVATE_KEY: D,
      WEB_PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
    });
    expect(r.kind).toBe("configured");
    if (r.kind === "configured") expect(r.config.allowLoopbackEndpoints).toBe(false);
  });

  it("refuses a half configuration, a placeholder, a bad key and a bad subject, never echoing the key", () => {
    const cases: Record<string, string>[] = [
      { WEB_PUSH_VAPID_SUBJECT: "mailto:ops@example.test" },
      { WEB_PUSH_VAPID_PRIVATE_KEY: D },
      { WEB_PUSH_VAPID_PRIVATE_KEY: "REPLACE_WITH_A_KEY", WEB_PUSH_VAPID_SUBJECT: "mailto:a@b.c" },
      { WEB_PUSH_VAPID_PRIVATE_KEY: "short", WEB_PUSH_VAPID_SUBJECT: "mailto:a@b.c" },
      { WEB_PUSH_VAPID_PRIVATE_KEY: D, WEB_PUSH_VAPID_SUBJECT: "http://x.test" },
    ];
    for (const env of cases) {
      const r = resolveWebPushConfig(env);
      expect(r.kind, JSON.stringify(Object.keys(env))).toBe("refused");
      if (r.kind === "refused") expect(r.reason).not.toContain(D);
    }
  });
});

const noSubs: PushSubscriptionSource = { listFor: async () => [], removeGone: async () => false };

describe("buildSenderRegistryFromEnv with Web Push", () => {
  it("registers Web Push on push_mobile, ahead of FCM, and counts it deliverable", () => {
    const env = {
      WEB_PUSH_VAPID_PRIVATE_KEY: D,
      WEB_PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
      FCM_PROJECT_ID: "p",
      FCM_CREDENTIAL_SOURCE: "metadata_server",
    };
    const built = buildSenderRegistryFromEnv(env, { webPushSubscriptions: noSubs });
    expect(built.registry.for("push_mobile")?.provider).toBe("web_push");
    expect(built.report.webPush?.subject).toBe("mailto:ops@example.test");
    expect(built.report.skipped.some((s) => s.includes("Web Push takes push_mobile"))).toBe(true);
    expect(deliverableChannels(built.registry)).toContain("push_mobile");
  });

  it("is skipped with the reason without a Postgres store, and FCM alone is not deliverable", () => {
    const env = {
      WEB_PUSH_VAPID_PRIVATE_KEY: D,
      WEB_PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
    };
    const built = buildSenderRegistryFromEnv(env);
    expect(built.registry.for("push_mobile")).toBeNull();
    expect(built.report.skipped.join("\n")).toContain("needs a Postgres store");
    const fcmOnly = buildSenderRegistryFromEnv({
      FCM_PROJECT_ID: "p",
      FCM_CREDENTIAL_SOURCE: "metadata_server",
    });
    expect(fcmOnly.registry.for("push_mobile")?.provider).toBe("fcm");
    expect(deliverableChannels(fcmOnly.registry)).not.toContain("push_mobile");
  });
});

describe("WebPushChannelSender", () => {
  function request(over: Partial<SendRequest> = {}): SendRequest {
    return {
      dispatchId: "disp_1",
      tenantId: TENANT,
      channel: "push_mobile",
      templateId: "chat.mention",
      locale: "en",
      recipientAddress: USER,
      attemptNumber: 1,
      content: {
        subject: "Mentioned by Bob in #finance: the Q3 numbers are wrong",
        body: "Mentioned by Bob in #finance: the Q3 numbers are wrong",
        htmlBody: null,
        push: { openPath: "/chat?channel=c&message=m", urgency: "normal" },
      },
      ...over,
    };
  }

  function transport(outcomes: readonly WebPushSendOutcome["kind"][]) {
    const sent: { target: WebPushSubscriptionTarget; plaintext: Uint8Array }[] = [];
    let i = 0;
    const t: WebPushTransport = {
      send: async (target, plaintext) => {
        sent.push({ target, plaintext });
        const kind = outcomes[i++] ?? "delivered";
        if (kind === "delivered") return { kind, status: 201, messageId: `m${i}` };
        if (kind === "gone") return { kind, status: 410 };
        if (kind === "retryable")
          return { kind, status: 503, code: "web_push_server_error", message: "503" };
        return { kind: "rejected", status: 403, code: "web_push_unauthorized", message: "403" };
      },
    };
    return { t, sent };
  }

  it("sends the fixed notice — never the content's text — to every browser, and is delivered if any took it", async () => {
    const subs = [
      record(),
      record({
        id: "00000000-0000-4000-8000-00000000c002",
        endpoint: "https://web.push.apple.com/x",
      }),
    ];
    const removed: string[] = [];
    const { t, sent } = transport(["gone", "delivered"]);
    const sender = new WebPushChannelSender({
      transport: t,
      subscriptions: {
        listFor: async () => subs,
        removeGone: async (_t, id) => (removed.push(id), true),
      },
      allowLoopbackEndpoints: false,
    });
    const r = await sender.send(request());
    expect(r).toMatchObject({
      outcome: "delivered",
      provider: "web_push",
      providerMessageId: "m2",
    });
    expect(removed).toEqual(["00000000-0000-4000-8000-00000000c001"]);
    for (const s of sent) {
      const payload = JSON.parse(Buffer.from(s.plaintext).toString()) as Record<string, unknown>;
      expect(payload).toMatchObject({
        body: WEB_PUSH_NOTICE.en.body,
        path: "/chat?channel=c&message=m",
      });
      expect(Buffer.from(s.plaintext).toString()).not.toContain("Q3");
    }
  });

  it("drops when every browser is gone, fails retryably when one was only unreachable", async () => {
    const subs = [record()];
    const gone = new WebPushChannelSender({
      transport: transport(["gone"]).t,
      subscriptions: { listFor: async () => subs, removeGone: async () => true },
      allowLoopbackEndpoints: false,
    });
    expect(await gone.send(request())).toMatchObject({
      outcome: "dropped",
      errorCode: "push_subscriptions_gone",
    });
    const down = new WebPushChannelSender({
      transport: transport(["retryable"]).t,
      subscriptions: { listFor: async () => subs, removeGone: async () => true },
      allowLoopbackEndpoints: false,
    });
    expect(await down.send(request())).toMatchObject({
      outcome: "failed",
      errorCode: "web_push_server_error",
      httpStatus: 503,
    });
    const refused = new WebPushChannelSender({
      transport: transport(["rejected"]).t,
      subscriptions: { listFor: async () => subs, removeGone: async () => true },
      allowLoopbackEndpoints: false,
    });
    expect(await refused.send(request())).toMatchObject({
      outcome: "dropped",
      errorCode: "web_push_unauthorized",
    });
  });

  it("refuses a recipient that is not a person, and a stored endpoint the fence no longer admits", async () => {
    const { t, sent } = transport([]);
    const sender = new WebPushChannelSender({
      transport: t,
      subscriptions: {
        listFor: async () => [record({ endpoint: "https://example.com/push" })],
        removeGone: async () => false,
      },
      allowLoopbackEndpoints: false,
    });
    expect(await sender.send(request({ recipientAddress: "fcm-token" }))).toMatchObject({
      outcome: "dropped",
      errorCode: "push_recipient_not_a_person",
    });
    expect(await sender.send(request())).toMatchObject({
      outcome: "dropped",
      errorCode: "push_endpoint_refused",
    });
    expect(sent).toHaveLength(0);
  });

  it("encrypts to the subscription's key end to end through the real client", async () => {
    const keys = browserKeys();
    const sub = record({ p256dh: keys.p256dh, authSecret: keys.auth });
    const { WebPushClient, vapidKeysFromPrivateKey } =
      await import("@crossengin/notification-providers");
    let body: Uint8Array = new Uint8Array();
    const client = new WebPushClient({
      keys: vapidKeysFromPrivateKey(D),
      subject: "mailto:ops@example.test",
      fetchImpl: async (_url, init) => {
        body = init.body;
        return { status: 201, headers: { get: () => null } };
      },
    });
    const sender = new WebPushChannelSender({
      transport: client,
      subscriptions: { listFor: async () => [sub], removeGone: async () => false },
      allowLoopbackEndpoints: false,
    });
    expect((await sender.send(request({ locale: "ar" }))).outcome).toBe("delivered");
    const opened = decryptWebPushPayload({
      body,
      uaPrivateKey: keys.priv,
      authSecret: keys.authBytes,
    });
    expect(JSON.parse(Buffer.from(opened ?? []).toString())).toMatchObject({
      lang: "ar",
      body: WEB_PUSH_NOTICE.ar.body,
    });
  });
});

describe("PostgresPushSubscriptionStore", () => {
  function fake(rows: Record<string, unknown>[][]) {
    const captured: { sql: string; params: readonly unknown[] }[] = [];
    let tenant: string | null = null;
    let next = 0;
    const conn = {
      query: async (sql: string, params?: readonly unknown[]) => {
        const p = params ?? [];
        captured.push({ sql, params: p });
        if (sql.includes("set_config")) {
          tenant = String(p[0]);
          return { rows: [], rowCount: 0 };
        }
        assertBindArity(sql, p);
        const r = rows[next++] ?? [];
        return { rows: r, rowCount: r.length };
      },
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
        fn(conn as unknown as PgConnection),
    };
    return { conn: conn as unknown as PgConnection, captured, tenant: () => tenant };
  }

  it("subscribes under the row's tenant context and evicts past the limit in the same transaction", async () => {
    const f = fake([[{ inserted: true }], []]);
    const store = new PostgresPushSubscriptionStore(f.conn, {
      onUnreadable: () => undefined,
      maxPerPerson: 3,
    });
    const r = await store.subscribe(TENANT, USER, {
      endpoint: "https://fcm.googleapis.com/x",
      p256dh: "p",
      authSecret: "a",
    });
    expect(r).toEqual({ outcome: "subscribed", evicted: 0 });
    expect(f.tenant()).toBe(TENANT);
    expect(f.captured[1]?.sql).toMatch(
      /ON CONFLICT \(tenant_id, endpoint\) DO UPDATE SET user_id = EXCLUDED.user_id/,
    );
    expect(f.captured[2]?.sql).toMatch(
      /DELETE FROM "meta"\."notification_push_subscriptions".*LIMIT \$3/,
    );
    expect(f.captured[2]?.params).toEqual([TENANT, USER, 3]);
  });

  it("reads a person's rows, reporting a row it cannot represent rather than throwing", async () => {
    const good = {
      id: "00000000-0000-4000-8000-00000000c001",
      tenant_id: TENANT,
      user_id: USER,
      endpoint: "https://fcm.googleapis.com/x",
      p256dh: "p",
      auth_secret: "a",
      created_at: new Date("2026-12-23T00:00:00Z"),
      updated_at: "2026-12-23T00:00:00Z",
    };
    const f = fake([[good, { ...good, id: "00000000-0000-4000-8000-00000000c002", endpoint: "" }]]);
    const unreadable: string[] = [];
    const store = new PostgresPushSubscriptionStore(f.conn, {
      onUnreadable: (row) => unreadable.push(row.identity ?? ""),
    });
    const rows = await store.listFor(TENANT, USER);
    expect(rows.map((r) => r.authSecret)).toEqual(["a"]);
    expect(unreadable).toEqual(["00000000-0000-4000-8000-00000000c002"]);
  });

  it("removes a gone row by id and endpoint, and the caller's own by endpoint", async () => {
    const f = fake([[], []]);
    const store = new PostgresPushSubscriptionStore(f.conn, { onUnreadable: () => undefined });
    await store.removeGone(TENANT, "id1", "https://e");
    await store.unsubscribe(TENANT, USER, "https://e");
    const statements = f.captured.filter((c) => !c.sql.includes("set_config"));
    expect(statements[0]?.params).toEqual([TENANT, "id1", "https://e"]);
    expect(statements[1]?.params).toEqual([TENANT, USER, "https://e"]);
  });
});
