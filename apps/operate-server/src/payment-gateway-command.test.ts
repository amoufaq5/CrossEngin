import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  parsePaymentGatewayArgs,
  paymentGatewayCommand,
  PaymentGatewayCommandUsage,
} from "./payment-gateway-command.js";
import { openGatewayKey } from "./payment-gateway.js";
import { decodeAdyenCredentials } from "./payment-gateway-adyen.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SECRET = "crossengin-payment-gateway-secret-0123456789XYZ!";

/** Records every statement; answers the upsert with the row it was given. */
function fakeConn(): PgConnection & { calls: { sql: string; params: readonly unknown[] }[] } {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const conn = {
    calls,
    async query<R>(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult<R>> {
      calls.push({ sql, params });
      if (/^\s*INSERT INTO meta\.tenant_payment_gateways/.test(sql)) {
        const row = {
          tenant_id: params[0],
          provider: params[1],
          environment: params[2],
          key_sealed: params[3],
          key_hint: params[4],
          status: "active",
          synced_through: params[5] ?? "2026-03-01T00:00:00.000Z",
          refunds_synced_through: params[5] ?? "2026-03-01T00:00:00.000Z",
          settled_batch_through: params[7] ?? null,
          last_synced_at: null,
          last_sync_error: null,
          created_by: params[6],
          created_at: "2026-03-01T00:00:00.000Z",
          updated_at: "2026-03-01T00:00:00.000Z",
        };
        return { rows: [row as R], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
      return fn(conn as unknown as PgConnection);
    },
    async close(): Promise<void> {},
  };
  return conn as unknown as PgConnection & { calls: typeof calls };
}

describe("operate-server payment-gateway (ADR-0604)", () => {
  it("parses connect with --since, and refuses what it does not know", () => {
    expect(
      parsePaymentGatewayArgs(["connect", "--tenant", TENANT, "--since", "2026-02-01T00:00:00Z"]),
    ).toMatchObject({
      action: "connect",
      since: "2026-02-01T00:00:00.000Z",
    });
    expect(() => parsePaymentGatewayArgs(["connect"])).toThrow(PaymentGatewayCommandUsage);
    expect(() =>
      parsePaymentGatewayArgs(["status", "--tenant", TENANT, "--since", "2026-02-01T00:00:00Z"]),
    ).toThrow(/connect only/);
    expect(() =>
      parsePaymentGatewayArgs(["connect", "--tenant", TENANT, "--since", "yesterday"]),
    ).toThrow(/ISO instant/);
    expect(() => parsePaymentGatewayArgs(["drain", "--tenant", TENANT])).toThrow(/unknown/);
  });

  it("seals the key from the environment and stores it under the tenant's own context", async () => {
    const conn = fakeConn();
    const out: string[] = [];
    const code = await paymentGatewayCommand(["connect", "--tenant", TENANT, "--format", "json"], {
      env: {
        PAYMENT_GATEWAY_SECRET: SECRET,
        STRIPE_RESTRICTED_KEY: "rk_test_abcdefghijklmnopQRST",
      },
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      connect: () => conn,
    });
    expect(code).toBe(0);
    expect(conn.calls[0]?.sql).toMatch(/set_config\('app\.current_tenant_id'/);
    const insert = conn.calls.find((c) => /INSERT INTO meta\.tenant_payment_gateways/.test(c.sql))!;
    expect(insert.params.slice(0, 3)).toEqual([TENANT, "stripe", "test"]);
    expect(insert.params[4]).toBe("QRST");
    expect(String(insert.params[3])).not.toContain("rk_test");
    expect(
      openGatewayKey(new TextEncoder().encode(SECRET), TENANT, "stripe", String(insert.params[3])),
    ).toBe("rk_test_abcdefghijklmnopQRST");
    expect(out.join("")).not.toContain("abcdefghijklmnop");
  });

  it("refuses a secret key, a missing key and a missing sealing secret before connecting", async () => {
    const run = (env: Record<string, string>) => {
      const err: string[] = [];
      return paymentGatewayCommand(["connect", "--tenant", TENANT], {
        env,
        stdout: () => undefined,
        stderr: (t) => err.push(t),
        connect: () => {
          throw new Error("must not connect");
        },
      }).then((code) => ({ code, err: err.join("") }));
    };
    expect(
      await run({
        PAYMENT_GATEWAY_SECRET: SECRET,
        STRIPE_RESTRICTED_KEY: `sk_${"live"}_abcdefghijklmnop1234`,
      }),
    ).toMatchObject({ code: 2, err: expect.stringMatching(/restricted key/) });
    expect(await run({ PAYMENT_GATEWAY_SECRET: SECRET })).toMatchObject({
      code: 2,
      err: expect.stringMatching(/STRIPE_RESTRICTED_KEY/),
    });
    expect(await run({ STRIPE_RESTRICTED_KEY: "rk_test_abcdefghijklmnop" })).toMatchObject({
      code: 2,
      err: expect.stringMatching(/PAYMENT_GATEWAY_SECRET/),
    });
  });

  it("connects Adyen: seals the key with its merchant account, and starts at --first-batch (ADR-0622)", async () => {
    expect(() =>
      parsePaymentGatewayArgs(["connect", "--tenant", TENANT, "--provider", "adyen"]),
    ).toThrow(/--merchant-account and --first-batch/);
    expect(() =>
      parsePaymentGatewayArgs([
        "connect",
        "--tenant",
        TENANT,
        "--provider",
        "stripe",
        "--first-batch",
        "3",
      ]),
    ).toThrow(/--provider adyen/);
    const conn = fakeConn();
    const out: string[] = [];
    const code = await paymentGatewayCommand(
      [
        "connect",
        "--tenant",
        TENANT,
        "--provider",
        "adyen",
        "--merchant-account",
        "AcmeEcom",
        "--first-batch",
        "12",
        "--format",
        "json",
      ],
      {
        env: { PAYMENT_GATEWAY_SECRET: SECRET, ADYEN_REPORT_API_KEY: "AQEtestfake0000example0000notarealkey==-fake0000=-x,Q:8G~b*2Y" },
        stdout: (t) => out.push(t),
        stderr: (t) => out.push(t),
        connect: () => conn,
      },
    );
    expect(out.join("")).not.toContain("AQEtestfake");
    expect(code).toBe(0);
    const insert = conn.calls.find((c) => /INSERT INTO meta\.tenant_payment_gateways/.test(c.sql))!;
    expect(insert.params.slice(0, 3)).toEqual([TENANT, "adyen", "test"]);
    expect(insert.params[7]).toBe(11);
    const opened = openGatewayKey(
      new TextEncoder().encode(SECRET),
      TENANT,
      "adyen",
      String(insert.params[3]),
    );
    expect(decodeAdyenCredentials(opened ?? "")).toEqual({
      apiKey: "AQEtestfake0000example0000notarealkey==-fake0000=-x,Q:8G~b*2Y",
      merchantAccount: "AcmeEcom",
    });
  });
});
