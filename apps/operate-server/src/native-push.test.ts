import type { PgConnection } from "@crossengin/kernel-pg";
import { ExpoPushSender } from "@crossengin/notification-providers";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import type { ChannelSender, SendRequest, SendResult } from "./delivery-senders.js";
import { buildSenderRegistryFromEnv, deliverableChannels } from "./delivery-senders-env.js";
import {
  PostgresDeviceTokenStore,
  type DeviceTokenRecord,
  type DeviceTokenSource,
} from "./device-token-store.js";
import { NATIVE_PUSH_ERROR_CODES, NativePushChannelSender } from "./native-push-sender.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const USER = "44444444-4444-4444-4444-444444444444";
const TOKEN_A = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]";
const TOKEN_B = "ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]";
const OTHER = "55555555-5555-5555-5555-555555555555";
const DEVICE = "00000000-0000-4000-8000-00000000d00a";

function request(over: Partial<SendRequest> = {}): SendRequest {
  return {
    dispatchId: "disp_1",
    tenantId: TENANT,
    channel: "push_mobile",
    templateId: "design_review_decided",
    locale: "en",
    recipientAddress: USER,
    attemptNumber: 1,
    content: null,
    ...over,
  };
}

function record(id: string, token: string): DeviceTokenRecord {
  return {
    id,
    tenantId: TENANT,
    userId: USER,
    provider: "expo",
    token,
    label: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
}

function answer(outcome: SendResult["outcome"], errorCode: string | null = null): SendResult {
  return {
    outcome,
    provider: "expo",
    providerMessageId: outcome === "delivered" ? "tkt" : null,
    httpStatus: 200,
    bytesSent: 10,
    errorCode,
    errorMessage: errorCode,
  };
}

/** A push client that answers per token, recording which tokens it was asked for. */
function inner(byToken: Readonly<Record<string, SendResult | "throw">>): {
  sender: ChannelSender;
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    sender: {
      channel: "push_mobile",
      provider: "expo",
      send: async (r) => {
        asked.push(r.recipientAddress);
        const a = byToken[r.recipientAddress];
        if (a === "throw" || a === undefined) throw new Error("boom");
        return a;
      },
    },
  };
}

function tokens(list: DeviceTokenRecord[]): { source: DeviceTokenSource; removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    source: {
      listFor: async () => list,
      removeInvalid: async (_t, id) => {
        removed.push(id);
        return true;
      },
    },
  };
}

describe("NativePushChannelSender (ADR-0624)", () => {
  it("sends to every device a person registered and is delivered if any took it", async () => {
    const i = inner({ [TOKEN_A]: answer("delivered"), [TOKEN_B]: answer("failed", "x") });
    const t = tokens([record("a", TOKEN_A), record("b", TOKEN_B)]);
    const s = new NativePushChannelSender({ inner: i.sender, provider: "expo", tokens: t.source });
    const r = await s.send(request());
    expect(r.outcome).toBe("delivered");
    expect(i.asked.sort()).toEqual([TOKEN_A, TOKEN_B]);
    expect(t.removed).toEqual([]);
  });

  it("deletes a token the provider calls gone, and never reports a hard bounce for a person", async () => {
    const i = inner({
      [TOKEN_A]: answer("bounced_hard", "expo_devicenotregistered"),
      [TOKEN_B]: answer("bounced_hard", "expo_devicenotregistered"),
    });
    const t = tokens([record("a", TOKEN_A), record("b", TOKEN_B)]);
    const r = await new NativePushChannelSender({
      inner: i.sender,
      provider: "expo",
      tokens: t.source,
    }).send(request());
    expect(r.outcome).toBe("dropped");
    expect(r.errorCode).toBe(NATIVE_PUSH_ERROR_CODES.allGone);
    expect(t.removed.sort()).toEqual(["a", "b"]);
  });

  it("answers a retryable outcome when nothing was delivered and something can be retried", async () => {
    const i = inner({ [TOKEN_A]: answer("rate_limited", "429"), [TOKEN_B]: "throw" });
    const t = tokens([record("a", TOKEN_A), record("b", TOKEN_B)]);
    const r = await new NativePushChannelSender({
      inner: i.sender,
      provider: "expo",
      tokens: t.source,
    }).send(request());
    expect(["rate_limited", "failed"]).toContain(r.outcome);
    expect(t.removed).toEqual([]);
  });

  it("drops a person with no device, and an address that is not a person, without asking the client", async () => {
    const i = inner({});
    const none = await new NativePushChannelSender({
      inner: i.sender,
      provider: "expo",
      tokens: tokens([]).source,
    }).send(request());
    expect(none).toMatchObject({ outcome: "dropped", errorCode: NATIVE_PUSH_ERROR_CODES.noDevice });
    const notPerson = await new NativePushChannelSender({
      inner: i.sender,
      provider: "expo",
      tokens: tokens([record("a", TOKEN_A)]).source,
    }).send(request({ recipientAddress: TOKEN_A }));
    expect(notPerson.errorCode).toBe(NATIVE_PUSH_ERROR_CODES.recipientNotAPerson);
    expect(i.asked).toEqual([]);
  });

  it("refuses to wrap a client for another provider", () => {
    expect(
      () =>
        new NativePushChannelSender({
          inner: inner({}).sender,
          provider: "apns",
          tokens: tokens([]).source,
        }),
    ).toThrow(/sends through expo/);
  });
});

describe("the sender registry over device tokens (ADR-0624)", () => {
  const env = { NOTIFICATION_PUSH_PROVIDER: "expo" } as NodeJS.ProcessEnv;

  it("wraps the native client when a token store is wired, and push then reaches people", () => {
    const wired = buildSenderRegistryFromEnv(env, { deviceTokens: tokens([]).source });
    expect(wired.report.nativePush).toBe("expo");
    expect(wired.registry.for("push_mobile")).toBeInstanceOf(NativePushChannelSender);
    expect(deliverableChannels(wired.registry)).toContain("push_mobile");
  });

  it("leaves the bare client, and says push reaches no one, with no token store", () => {
    const bare = buildSenderRegistryFromEnv(env, {});
    expect(bare.report.nativePush).toBeNull();
    expect(bare.registry.for("push_mobile")).toBeInstanceOf(ExpoPushSender);
    expect(deliverableChannels(bare.registry)).not.toContain("push_mobile");
  });
});

describe("PostgresDeviceTokenStore (ADR-0624)", () => {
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

  it("registers a new token under the row's tenant and evicts past the limit", async () => {
    const f = fake([[{ id: DEVICE }], []]);
    const store = new PostgresDeviceTokenStore(f.conn, {
      onUnreadable: () => undefined,
      maxPerPerson: 2,
    });
    const moves: unknown[] = [];
    const r = await store.register(
      TENANT,
      USER,
      { provider: "expo", token: TOKEN_A, label: null },
      async (_tx, move) => {
        moves.push(move);
      },
    );
    expect(r).toEqual({ outcome: "registered", evicted: 0, movedFromAnotherPerson: false });
    expect(moves).toEqual([]);
    expect(f.tenant()).toBe(TENANT);
    const statements = f.captured.filter((c) => !c.sql.includes("set_config"));
    expect(statements[0]?.sql).toMatch(
      /ON CONFLICT \(tenant_id, provider, token\) DO NOTHING RETURNING id/,
    );
    expect(statements[1]?.sql).toMatch(
      /DELETE FROM "meta"\."notification_device_tokens".*LIMIT \$3/,
    );
    expect(statements[1]?.params).toEqual([TENANT, USER, 2]);
  });

  it("refreshes the caller's own token without calling the takeover hook", async () => {
    const f = fake([[], [{ id: DEVICE, user_id: USER.toUpperCase() }], [], []]);
    const store = new PostgresDeviceTokenStore(f.conn, { onUnreadable: () => undefined });
    const moves: unknown[] = [];
    const r = await store.register(
      TENANT,
      USER,
      { provider: "expo", token: TOKEN_A, label: "Phone" },
      async (_tx, move) => {
        moves.push(move);
      },
    );
    expect(r).toEqual({ outcome: "refreshed", evicted: 0, movedFromAnotherPerson: false });
    expect(moves).toEqual([]);
  });

  it("moves a token another person holds, reads who held it under a row lock, and calls the hook in the same transaction (ADR-0633)", async () => {
    const f = fake([[], [{ id: DEVICE, user_id: OTHER }], [], []]);
    const store = new PostgresDeviceTokenStore(f.conn, { onUnreadable: () => undefined });
    const moves: unknown[] = [];
    let hookTx: unknown = null;
    const r = await store.register(
      TENANT,
      USER,
      { provider: "expo", token: TOKEN_A, label: null },
      async (tx, move) => {
        hookTx = tx;
        moves.push(move);
      },
    );
    expect(r).toEqual({ outcome: "refreshed", evicted: 0, movedFromAnotherPerson: true });
    expect(moves).toEqual([
      { tenantId: TENANT, deviceId: DEVICE, provider: "expo", token: TOKEN_A, previousUserId: OTHER },
    ]);
    expect(hookTx).toBe(f.conn);
    const statements = f.captured.filter((c) => !c.sql.includes("set_config"));
    expect(statements[1]?.sql).toMatch(/SELECT id, user_id FROM .* FOR UPDATE/);
    expect(statements[2]?.sql).toMatch(/^UPDATE .* SET user_id = \$2::uuid/);
    expect(statements[2]?.params).toEqual([TENANT, USER, null, DEVICE]);
  });

  it("propagates a takeover hook's failure, so the move does not commit without its notice", async () => {
    const f = fake([[], [{ id: DEVICE, user_id: OTHER }], [], []]);
    const store = new PostgresDeviceTokenStore(f.conn, { onUnreadable: () => undefined });
    await expect(
      store.register(TENANT, USER, { provider: "expo", token: TOKEN_A, label: null }, async () => {
        throw new Error("notice store down");
      }),
    ).rejects.toThrow("notice store down");
  });

  it("inserts again when the conflicting row vanished, and refuses to claim a row that is not there", async () => {
    const again = fake([[], [], [{ id: DEVICE }], []]);
    const store = new PostgresDeviceTokenStore(again.conn, { onUnreadable: () => undefined });
    expect(
      await store.register(TENANT, USER, { provider: "expo", token: TOKEN_A, label: null }),
    ).toEqual({ outcome: "registered", evicted: 0, movedFromAnotherPerson: false });
    const never = fake([[], [], [], []]);
    const store2 = new PostgresDeviceTokenStore(never.conn, { onUnreadable: () => undefined });
    await expect(
      store2.register(TENANT, USER, { provider: "expo", token: TOKEN_A, label: null }),
    ).rejects.toThrow(/could not be settled/);
  });

  it("reads one provider's tokens, reporting a row it cannot represent rather than throwing", async () => {
    const good = {
      id: "00000000-0000-4000-8000-00000000d001",
      tenant_id: TENANT,
      user_id: USER,
      provider: "expo",
      token: TOKEN_A,
      label: null,
      created_at: new Date("2026-12-25T00:00:00Z"),
      updated_at: "2026-12-25T00:00:00Z",
    };
    const f = fake([
      [good, { ...good, id: "00000000-0000-4000-8000-00000000d002", provider: "sms" }],
    ]);
    const unreadable: string[] = [];
    const store = new PostgresDeviceTokenStore(f.conn, {
      onUnreadable: (row) => unreadable.push(row.identity ?? ""),
    });
    const rows = await store.listFor(TENANT, USER, "expo");
    expect(rows.map((r) => r.token)).toEqual([TOKEN_A]);
    expect(unreadable).toEqual(["00000000-0000-4000-8000-00000000d002"]);
    const select = f.captured.find((c) => c.sql.startsWith("SELECT id"));
    expect(select?.params).toEqual([TENANT, USER, "expo"]);
  });

  it("removes a gone token by id and token, and the caller's own by provider and token", async () => {
    const f = fake([[], []]);
    const store = new PostgresDeviceTokenStore(f.conn, { onUnreadable: () => undefined });
    await store.removeInvalid(TENANT, "id1", TOKEN_A);
    await store.remove(TENANT, USER, "expo", TOKEN_A);
    const statements = f.captured.filter((c) => !c.sql.includes("set_config"));
    expect(statements[0]?.params).toEqual([TENANT, "id1", TOKEN_A]);
    expect(statements[1]?.params).toEqual([TENANT, USER, "expo", TOKEN_A]);
  });

  it("removes the caller's own row by id and answers its provider, or null for none (ADR-0633)", async () => {
    const f = fake([[{ provider: "expo" }], []]);
    const store = new PostgresDeviceTokenStore(f.conn, { onUnreadable: () => undefined });
    expect(await store.removeById(TENANT, USER, DEVICE)).toBe("expo");
    expect(await store.removeById(TENANT, USER, DEVICE)).toBeNull();
    const statements = f.captured.filter((c) => !c.sql.includes("set_config"));
    expect(statements[0]?.sql).toMatch(
      /DELETE FROM .* WHERE tenant_id = \$1::uuid AND user_id = \$2::uuid AND id = \$3::uuid RETURNING provider/,
    );
    expect(statements[0]?.params).toEqual([TENANT, USER, DEVICE]);
  });
});
