import { createNodePgConnection, parsePgEnvConfig, type PgConnection } from "@crossengin/kernel-pg";

import {
  checkRestrictedKey,
  resolvePaymentGatewaySecret,
  sealGatewayKey,
  STRIPE_RESTRICTED_KEY_VAR,
} from "./payment-gateway.js";
import { PostgresPaymentGatewayStore } from "./payment-gateway-store.js";

/**
 * `operate-server payment-gateway <action>` (ADR-0604): the operator's side of a company's own Stripe
 * connection, which `erp-core-payment-gateway-sync` reads.
 *
 *   connect   record (or replace) the company's Stripe restricted key, sealed before it is stored
 *   disable   stop syncing (the key stays sealed in the row until it is connected again)
 *   status    the connection, its last four characters, the watermark and the last sync's outcome
 *
 * The key comes from `STRIPE_RESTRICTED_KEY` and the sealing secret from `PAYMENT_GATEWAY_SECRET`, both
 * from the environment and never argv (ADR-0301).
 */

export const paymentGatewayHelpText = `usage: operate-server payment-gateway <action> --tenant <uuid> [options]

actions:
  connect   [--since <ISO instant>]   the key comes from ${STRIPE_RESTRICTED_KEY_VAR} (a restricted key, rk_...,
            with read access to charges); the first sync records charges created at or after --since,
            or after now when it is not given
  disable
  status

common: --schema <meta schema> --format human|json
env:    PAYMENT_GATEWAY_SECRET (required), PG* connection variables

The Stripe client has been verified against a local stand-in only, not against Stripe.
`;

export class PaymentGatewayCommandUsage extends Error {}

export interface PaymentGatewayCommandOptions {
  readonly action: "connect" | "disable" | "status";
  readonly tenantId: string;
  readonly since: string | null;
  readonly schema: string | null;
  readonly format: "human" | "json";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN = ["--tenant", "--since", "--schema", "--format"];

export function parsePaymentGatewayArgs(argv: readonly string[]): PaymentGatewayCommandOptions {
  const action = argv[0];
  if (action !== "connect" && action !== "disable" && action !== "status") {
    throw new PaymentGatewayCommandUsage(
      `unknown payment-gateway action ${JSON.stringify(action ?? "")}`,
    );
  }
  const values = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (!flag.startsWith("--") || value === undefined)
      throw new PaymentGatewayCommandUsage(`expected --flag value, got ${JSON.stringify(flag)}`);
    if (!KNOWN.includes(flag)) throw new PaymentGatewayCommandUsage(`unknown argument: ${flag}`);
    values.set(flag, value);
  }
  const tenantId = values.get("--tenant");
  if (tenantId === undefined || !UUID.test(tenantId))
    throw new PaymentGatewayCommandUsage("--tenant <uuid> is required");
  const since = values.get("--since") ?? null;
  if (since !== null) {
    if (action !== "connect")
      throw new PaymentGatewayCommandUsage("--since is taken by connect only");
    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(since) ||
      !Number.isFinite(Date.parse(since))
    ) {
      throw new PaymentGatewayCommandUsage(
        "--since is an ISO instant with an offset, e.g. 2026-12-01T00:00:00Z",
      );
    }
  }
  const format = values.get("--format") ?? "human";
  if (format !== "human" && format !== "json")
    throw new PaymentGatewayCommandUsage("--format must be human or json");
  return {
    action,
    tenantId: tenantId.toLowerCase(),
    since: since === null ? null : new Date(Date.parse(since)).toISOString(),
    schema: values.get("--schema") ?? null,
    format,
  };
}

export interface PaymentGatewayCommandIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly connect?: () => PgConnection;
}

export async function paymentGatewayCommand(
  argv: readonly string[],
  io: PaymentGatewayCommandIo,
): Promise<number> {
  if (argv[0] === undefined || argv[0] === "--help" || argv[0] === "help") {
    io.stdout(paymentGatewayHelpText);
    return 0;
  }
  let opts: PaymentGatewayCommandOptions;
  try {
    opts = parsePaymentGatewayArgs(argv);
  } catch (err) {
    if (err instanceof PaymentGatewayCommandUsage) {
      io.stderr(`error: ${err.message}\n\n${paymentGatewayHelpText}`);
      return 2;
    }
    throw err;
  }
  const secret = resolvePaymentGatewaySecret(io.env);
  if (!secret.ok) {
    io.stderr(`error: ${secret.detail}\n`);
    return 2;
  }
  let key: string | null = null;
  let check: Extract<ReturnType<typeof checkRestrictedKey>, { ok: true }> | null = null;
  if (opts.action === "connect") {
    key = io.env[STRIPE_RESTRICTED_KEY_VAR] ?? "";
    if (key === "") {
      io.stderr(
        `error: connect reads the key from ${STRIPE_RESTRICTED_KEY_VAR}, which is not set\n`,
      );
      return 2;
    }
    const c = checkRestrictedKey(key);
    if (!c.ok) {
      io.stderr(
        c.reason === "secret_key_refused"
          ? "error: that is a Stripe secret key (sk_...); create a restricted key (rk_...) with read access to charges instead — the sync never needs to move money\n"
          : "error: that is not a Stripe restricted key (rk_test_... or rk_live_...)\n",
      );
      return 2;
    }
    check = c;
  }
  const conn = (io.connect ?? (() => createNodePgConnection(parsePgEnvConfig())))();
  const out = (value: unknown, human: string): void =>
    io.stdout(opts.format === "json" ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
  try {
    const store = new PostgresPaymentGatewayStore(
      conn,
      opts.schema !== null ? { schema: opts.schema } : {},
    );
    if (opts.action === "connect") {
      const c = await store.upsert({
        tenantId: opts.tenantId,
        provider: "stripe",
        environment: check!.environment,
        keySealed: sealGatewayKey(secret.secret, opts.tenantId, "stripe", key!),
        keyHint: check!.hint,
        syncedThrough: opts.since,
        createdBy: "operator:cli",
      });
      out(
        {
          connection: {
            provider: c.provider,
            environment: c.environment,
            keyHint: c.keyHint,
            status: c.status,
            syncedThrough: c.syncedThrough,
          },
        },
        `connected stripe (${c.environment}, key ending ${c.keyHint}); charges created from ${c.syncedThrough ?? "now"} are recorded by erp-core-payment-gateway-sync`,
      );
      return 0;
    }
    if (opts.action === "disable") {
      const c = await store.setStatus(opts.tenantId, "stripe", "disabled");
      if (c === null) {
        io.stderr("error: the tenant has no stripe connection\n");
        return 1;
      }
      out(
        { connection: { provider: c.provider, status: c.status } },
        "stripe disabled; nothing is synced until it is connected again",
      );
      return 0;
    }
    const c = await store.get(opts.tenantId, "stripe");
    if (c === null) {
      out({ connection: null }, "no payment gateway connected");
      return 0;
    }
    out(
      {
        connection: {
          provider: c.provider,
          environment: c.environment,
          keyHint: c.keyHint,
          status: c.status,
          syncedThrough: c.syncedThrough,
          lastSyncedAt: c.lastSyncedAt,
          lastSyncError: c.lastSyncError,
        },
      },
      [
        `stripe: ${c.environment}, key ending ${c.keyHint}, ${c.status}`,
        `  synced through ${c.syncedThrough ?? "(not yet)"}; last sync ${c.lastSyncedAt ?? "(never)"}`,
        ...(c.lastSyncError !== null ? [`  last sync refused: ${c.lastSyncError}`] : []),
      ].join("\n"),
    );
    return 0;
  } finally {
    await conn.close();
  }
}
