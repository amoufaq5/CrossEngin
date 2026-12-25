import { createNodePgConnection, parsePgEnvConfig, type PgConnection } from "@crossengin/kernel-pg";

import {
  checkRestrictedKey,
  resolvePaymentGatewaySecret,
  sealGatewayKey,
  STRIPE_RESTRICTED_KEY_VAR,
  type PaymentGatewayEnvironment,
  type PaymentGatewayProvider,
} from "./payment-gateway.js";
import {
  ADYEN_REPORT_API_KEY_VAR,
  checkAdyenCredentials,
  encodeAdyenCredentials,
} from "./payment-gateway-adyen.js";
import { PostgresPaymentGatewayStore } from "./payment-gateway-store.js";

/**
 * `operate-server payment-gateway <action>` (ADR-0604, ADR-0622): the operator's side of a company's
 * own Stripe or Adyen connection, which `erp-core-payment-gateway-sync` reads.
 *
 *   connect   record (or replace) the company's Stripe restricted key, or its Adyen report user's API
 *             key and merchant account, sealed before it is stored
 *   disable   stop syncing (the key stays sealed in the row until it is connected again)
 *   status    the connection, its last four characters, the watermark and the last sync's outcome
 *
 * The key comes from `STRIPE_RESTRICTED_KEY` or `ADYEN_REPORT_API_KEY` and the sealing secret from
 * `PAYMENT_GATEWAY_SECRET`, all from the environment and never argv (ADR-0301). A person re-syncs a
 * window from Settings (ADR-0622) rather than reconnecting.
 */

export const paymentGatewayHelpText = `usage: operate-server payment-gateway <action> --tenant <uuid> [options]

actions:
  connect   --provider stripe (the default) [--since <ISO instant>]
              the key comes from ${STRIPE_RESTRICTED_KEY_VAR} (a restricted key, rk_..., with read access to
              charges and events); the first sync records charges created at or after --since, or
              after now when it is not given, and refunds raised from the same instant
            --provider adyen --merchant-account <code> --first-batch <n> [--environment test|live]
              the key comes from ${ADYEN_REPORT_API_KEY_VAR} (a report user's API key that may download
              reports); the first sync reads settlement batch --first-batch and those after it
  disable   [--provider stripe|adyen]
  status    [--provider stripe|adyen]

common: --schema <meta schema> --format human|json
env:    PAYMENT_GATEWAY_SECRET (required), PG* connection variables

The Stripe and Adyen clients have been verified against local stand-ins only, not against Stripe or
Adyen.
`;

export class PaymentGatewayCommandUsage extends Error {}

export interface PaymentGatewayCommandOptions {
  readonly action: "connect" | "disable" | "status";
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly since: string | null;
  readonly merchantAccount: string | null;
  readonly firstBatch: number | null;
  /** Adyen's host: the key does not say which environment it is for. Stripe's key does. */
  readonly environment: PaymentGatewayEnvironment;
  readonly schema: string | null;
  readonly format: "human" | "json";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN = [
  "--tenant",
  "--provider",
  "--since",
  "--merchant-account",
  "--first-batch",
  "--environment",
  "--schema",
  "--format",
];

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
  const provider = values.get("--provider") ?? "stripe";
  if (provider !== "stripe" && provider !== "adyen")
    throw new PaymentGatewayCommandUsage("--provider must be stripe or adyen");
  const merchantAccount = values.get("--merchant-account") ?? null;
  const environment = values.get("--environment") ?? "test";
  if (environment !== "test" && environment !== "live")
    throw new PaymentGatewayCommandUsage("--environment must be test or live");
  if (values.has("--environment") && (provider !== "adyen" || action !== "connect"))
    throw new PaymentGatewayCommandUsage(
      "--environment is taken by connect --provider adyen only (a Stripe key names its own)",
    );
  const firstBatchRaw = values.get("--first-batch") ?? null;
  let firstBatch: number | null = null;
  if (provider === "adyen") {
    if (values.has("--since"))
      throw new PaymentGatewayCommandUsage(
        "--since is for Stripe; Adyen starts at --first-batch",
      );
    if (action === "connect") {
      if (merchantAccount === null || firstBatchRaw === null)
        throw new PaymentGatewayCommandUsage(
          "connect --provider adyen needs --merchant-account and --first-batch",
        );
    } else if (merchantAccount !== null || firstBatchRaw !== null) {
      throw new PaymentGatewayCommandUsage(
        "--merchant-account and --first-batch are taken by connect only",
      );
    }
    if (firstBatchRaw !== null) {
      const n = Number(firstBatchRaw);
      if (!Number.isInteger(n) || n < 1 || n > 2_000_000_000)
        throw new PaymentGatewayCommandUsage("--first-batch is a settlement batch number (1 or more)");
      firstBatch = n;
    }
  } else if (merchantAccount !== null || firstBatchRaw !== null) {
    throw new PaymentGatewayCommandUsage(
      "--merchant-account and --first-batch are for --provider adyen",
    );
  }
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
    provider,
    since: since === null ? null : new Date(Date.parse(since)).toISOString(),
    merchantAccount,
    firstBatch,
    environment,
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
  let sealed: string | null = null;
  let environment: PaymentGatewayEnvironment = "test";
  let hint = "";
  if (opts.action === "connect" && opts.provider === "stripe") {
    const key = io.env[STRIPE_RESTRICTED_KEY_VAR] ?? "";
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
          ? "error: that is a Stripe secret key (sk_...); create a restricted key (rk_...) with read access to charges and events instead — the sync never needs to move money\n"
          : "error: that is not a Stripe restricted key (rk_test_... or rk_live_...)\n",
      );
      return 2;
    }
    environment = c.environment;
    hint = c.hint;
    sealed = sealGatewayKey(secret.secret, opts.tenantId, "stripe", key);
  } else if (opts.action === "connect") {
    const key = io.env[ADYEN_REPORT_API_KEY_VAR] ?? "";
    if (key === "") {
      io.stderr(
        `error: connect --provider adyen reads the key from ${ADYEN_REPORT_API_KEY_VAR}, which is not set\n`,
      );
      return 2;
    }
    const c = checkAdyenCredentials(key, opts.merchantAccount ?? "");
    if (!c.ok) {
      io.stderr(
        c.reason === "merchant_account_invalid"
          ? "error: --merchant-account is not an Adyen merchant account code\n"
          : `error: ${ADYEN_REPORT_API_KEY_VAR} is not an Adyen API key\n`,
      );
      return 2;
    }
    // Adyen's environments are separate hosts with separate keys and the key does not say which, so
    // the operator names it (--environment, test unless given).
    environment = opts.environment;
    hint = c.hint;
    sealed = sealGatewayKey(
      secret.secret,
      opts.tenantId,
      "adyen",
      encodeAdyenCredentials({ apiKey: key, merchantAccount: opts.merchantAccount ?? "" }),
    );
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
        provider: opts.provider,
        environment,
        keySealed: sealed!,
        keyHint: hint,
        syncedThrough: opts.since,
        settledBatchThrough: opts.firstBatch === null ? null : opts.firstBatch - 1,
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
        c.provider === "adyen"
          ? `connected adyen (${c.environment}, key ending ${c.keyHint}); settlement batches from ${String((c.settledBatchThrough ?? 0) + 1)} are recorded by erp-core-payment-gateway-sync`
          : `connected stripe (${c.environment}, key ending ${c.keyHint}); charges created from ${c.syncedThrough ?? "now"} are recorded by erp-core-payment-gateway-sync`,
      );
      return 0;
    }
    if (opts.action === "disable") {
      const c = await store.setStatus(opts.tenantId, opts.provider, "disabled");
      if (c === null) {
        io.stderr(`error: the tenant has no ${opts.provider} connection\n`);
        return 1;
      }
      out(
        { connection: { provider: c.provider, status: c.status } },
        `${c.provider} disabled; nothing is synced until it is connected again`,
      );
      return 0;
    }
    const c = await store.get(opts.tenantId, opts.provider);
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
          refundsSyncedThrough: c.refundsSyncedThrough,
          settledBatchThrough: c.settledBatchThrough,
          lastSyncedAt: c.lastSyncedAt,
          lastSyncError: c.lastSyncError,
        },
      },
      [
        `${c.provider}: ${c.environment}, key ending ${c.keyHint}, ${c.status}`,
        c.provider === "adyen"
          ? `  settlement batches read through ${c.settledBatchThrough?.toString() ?? "(none)"}; last sync ${c.lastSyncedAt ?? "(never)"}`
          : `  synced through ${c.syncedThrough ?? "(not yet)"}; refunds through ${c.refundsSyncedThrough ?? c.syncedThrough ?? "(not yet)"}; last sync ${c.lastSyncedAt ?? "(never)"}`,
        ...(c.lastSyncError !== null ? [`  last sync refused: ${c.lastSyncError}`] : []),
      ].join("\n"),
    );
    return 0;
  } finally {
    await conn.close();
  }
}
