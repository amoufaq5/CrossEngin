import { createNodePgConnection, parsePgEnvConfig, type PgConnection } from "@crossengin/kernel-pg";

import {
  isAcceptableTrackTraceEndpoint,
  resolveTrackTraceSecret,
  sealTrackTraceCredentials,
  TRACK_TRACE_AUTHORITIES,
  TRACK_TRACE_ENVIRONMENTS,
  type TrackTraceAuthority,
  type TrackTraceCredentials,
  type TrackTraceEnvironment,
} from "./track-trace-model.js";
import { TrackTraceService } from "./track-trace-service.js";
import { PostgresTrackTraceStore } from "./track-trace-store.js";
import { referenceTransports, type FetchLike } from "./track-trace-transports.js";

/**
 * `operate-server track-trace <action>` (ADR-0543): the operator's side of authority reporting.
 *
 *   connect   record (or replace) a tenant's connection to one authority; the credentials come from
 *             the environment and are sealed before they are stored
 *   disable   stop submitting to that authority (events keep queueing and wait)
 *   status    the tenant's connections and outbox counts
 *   drain     submit the tenant's due events now, as the scheduler would
 *
 * Every secret comes from the environment and never from argv (ADR-0301): `TRACK_TRACE_SECRET` seals
 * what is stored; `TRACK_TRACE_USERNAME`, `TRACK_TRACE_PASSWORD`, `TRACK_TRACE_TOKEN` and
 * `TRACK_TRACE_API_KEY` are whatever the authority issued.
 */

export const trackTraceHelpText = `usage: operate-server track-trace <action> --tenant <uuid> [options]

actions:
  connect   --authority rsd|tatmeen|eda --environment test|production --endpoint <url>
            --sender-gln <13-digit GLN the authority registered you under>
            credentials from the environment, by authority:
              rsd      TRACK_TRACE_USERNAME, TRACK_TRACE_PASSWORD
              tatmeen  TRACK_TRACE_API_KEY, optionally TRACK_TRACE_USERNAME + TRACK_TRACE_PASSWORD
              eda      TRACK_TRACE_TOKEN (bearer)
  disable   --authority rsd|tatmeen|eda
  status
  drain

common: --schema <meta schema> --format human|json
env:    TRACK_TRACE_SECRET (required), PG* connection variables

None of the three reference transports has been verified against the real authority.
`;

export class TrackTraceCommandUsage extends Error {}

export interface TrackTraceCommandOptions {
  readonly action: "connect" | "disable" | "status" | "drain";
  readonly tenantId: string;
  readonly authority: TrackTraceAuthority | null;
  readonly environment: TrackTraceEnvironment | null;
  readonly endpoint: string | null;
  readonly senderGln: string | null;
  readonly schema: string | null;
  readonly format: "human" | "json";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN = [
  "--tenant",
  "--authority",
  "--environment",
  "--endpoint",
  "--sender-gln",
  "--schema",
  "--format",
];

export function parseTrackTraceArgs(argv: readonly string[]): TrackTraceCommandOptions {
  const action = argv[0];
  if (action !== "connect" && action !== "disable" && action !== "status" && action !== "drain") {
    throw new TrackTraceCommandUsage(`unknown track-trace action ${JSON.stringify(action ?? "")}`);
  }
  const values = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (!flag.startsWith("--") || value === undefined)
      throw new TrackTraceCommandUsage(`expected --flag value, got ${JSON.stringify(flag)}`);
    if (!KNOWN.includes(flag)) throw new TrackTraceCommandUsage(`unknown argument: ${flag}`);
    values.set(flag, value);
  }
  const tenantId = values.get("--tenant");
  if (tenantId === undefined || !UUID.test(tenantId))
    throw new TrackTraceCommandUsage("--tenant <uuid> is required");
  const authority = values.get("--authority") ?? null;
  if (authority !== null && !(TRACK_TRACE_AUTHORITIES as readonly string[]).includes(authority)) {
    throw new TrackTraceCommandUsage("--authority must be rsd, tatmeen or eda");
  }
  const environment = values.get("--environment") ?? null;
  if (
    environment !== null &&
    !(TRACK_TRACE_ENVIRONMENTS as readonly string[]).includes(environment)
  ) {
    throw new TrackTraceCommandUsage("--environment must be test or production");
  }
  const format = values.get("--format") ?? "human";
  if (format !== "human" && format !== "json")
    throw new TrackTraceCommandUsage("--format must be human or json");
  const opts: TrackTraceCommandOptions = {
    action,
    tenantId: tenantId.toLowerCase(),
    authority: authority as TrackTraceAuthority | null,
    environment: environment as TrackTraceEnvironment | null,
    endpoint: values.get("--endpoint") ?? null,
    senderGln: values.get("--sender-gln") ?? null,
    schema: values.get("--schema") ?? null,
    format,
  };
  if (action === "connect") {
    const missing = (
      [
        ["--authority", opts.authority],
        ["--environment", opts.environment],
        ["--endpoint", opts.endpoint],
        ["--sender-gln", opts.senderGln],
      ] as const
    )
      .filter(([, v]) => v === null)
      .map(([f]) => f);
    if (missing.length > 0) throw new TrackTraceCommandUsage(`connect needs ${missing.join(", ")}`);
    if (!isAcceptableTrackTraceEndpoint(opts.endpoint!))
      throw new TrackTraceCommandUsage(
        "--endpoint must be an https URL (http only to a loopback host)",
      );
    if (!/^[0-9]{13}$/.test(opts.senderGln!))
      throw new TrackTraceCommandUsage("--sender-gln is the 13-digit GLN");
  }
  if (action === "disable" && opts.authority === null)
    throw new TrackTraceCommandUsage("disable needs --authority");
  return opts;
}

/**
 * The credentials an authority's reference transport uses, read from the environment, or the names
 * of the variables that are missing. Never echoes a value.
 */
export function credentialsFromEnv(
  authority: TrackTraceAuthority,
  env: Readonly<Record<string, string | undefined>>,
):
  | { readonly ok: true; readonly credentials: TrackTraceCredentials }
  | { readonly ok: false; readonly missing: readonly string[] } {
  const v = (name: string): string | undefined => {
    const x = env[name];
    return x === undefined || x === "" ? undefined : x;
  };
  const username = v("TRACK_TRACE_USERNAME");
  const password = v("TRACK_TRACE_PASSWORD");
  if (authority === "rsd") {
    const missing = [
      username === undefined ? "TRACK_TRACE_USERNAME" : null,
      password === undefined ? "TRACK_TRACE_PASSWORD" : null,
    ].flatMap((x) => (x === null ? [] : [x]));
    return missing.length > 0
      ? { ok: false, missing }
      : { ok: true, credentials: { username: username!, password: password! } };
  }
  if (authority === "eda") {
    const token = v("TRACK_TRACE_TOKEN");
    return token === undefined
      ? { ok: false, missing: ["TRACK_TRACE_TOKEN"] }
      : { ok: true, credentials: { token } };
  }
  const apiKey = v("TRACK_TRACE_API_KEY");
  if (apiKey === undefined) return { ok: false, missing: ["TRACK_TRACE_API_KEY"] };
  if ((username === undefined) !== (password === undefined)) {
    return {
      ok: false,
      missing: [username === undefined ? "TRACK_TRACE_USERNAME" : "TRACK_TRACE_PASSWORD"],
    };
  }
  return {
    ok: true,
    credentials: { apiKey, ...(username !== undefined ? { username, password: password! } : {}) },
  };
}

export interface TrackTraceCommandIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly connect?: () => PgConnection;
  readonly fetch?: FetchLike;
}

export async function trackTraceCommand(
  argv: readonly string[],
  io: TrackTraceCommandIo,
): Promise<number> {
  if (argv[0] === undefined || argv[0] === "--help" || argv[0] === "help") {
    io.stdout(trackTraceHelpText);
    return 0;
  }
  let opts: TrackTraceCommandOptions;
  try {
    opts = parseTrackTraceArgs(argv);
  } catch (err) {
    if (err instanceof TrackTraceCommandUsage) {
      io.stderr(`error: ${err.message}\n\n${trackTraceHelpText}`);
      return 2;
    }
    throw err;
  }
  const secret = resolveTrackTraceSecret(io.env);
  if (!secret.ok) {
    io.stderr(`error: ${secret.detail}\n`);
    return 2;
  }
  let credentials: TrackTraceCredentials | null = null;
  if (opts.action === "connect") {
    const c = credentialsFromEnv(opts.authority!, io.env);
    if (!c.ok) {
      io.stderr(
        `error: the ${opts.authority!} connection needs ${c.missing.join(", ")} in the environment\n`,
      );
      return 2;
    }
    credentials = c.credentials;
  }
  const conn = (io.connect ?? (() => createNodePgConnection(parsePgEnvConfig())))();
  const out = (value: unknown, human: string): void =>
    io.stdout(opts.format === "json" ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
  try {
    const store = new PostgresTrackTraceStore(conn, {
      ...(opts.schema !== null ? { schema: opts.schema } : {}),
      onUnreadable: (row) =>
        io.stderr(
          `[track-trace] a stored row ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}\n`,
        ),
    });
    if (opts.action === "connect") {
      const sealed = sealTrackTraceCredentials(
        secret.secret,
        opts.tenantId,
        opts.authority!,
        credentials!,
      );
      const c = await store.upsertConnection({
        tenantId: opts.tenantId,
        authority: opts.authority!,
        environment: opts.environment!,
        endpoint: opts.endpoint!,
        senderGln: opts.senderGln!,
        credentialsSealed: sealed,
        createdBy: "operator:cli",
      });
      out(
        {
          connection: {
            authority: c.authority,
            environment: c.environment,
            status: c.status,
            senderGln: c.senderGln,
          },
        },
        `connected ${c.authority} (${c.environment}) as GLN ${c.senderGln}; reference transport, not verified against the authority`,
      );
      return 0;
    }
    if (opts.action === "disable") {
      const c = await store.setConnectionStatus(opts.tenantId, opts.authority!, "disabled");
      if (c === null) {
        io.stderr(`error: the tenant has no ${opts.authority!} connection\n`);
        return 1;
      }
      out(
        { connection: { authority: c.authority, status: c.status } },
        `${c.authority} disabled; events keep queueing and wait`,
      );
      return 0;
    }
    if (opts.action === "status") {
      const [connections, counts] = await Promise.all([
        store.connections(opts.tenantId),
        store.counts(opts.tenantId),
      ]);
      out(
        {
          connections: connections.map((c) => ({
            authority: c.authority,
            environment: c.environment,
            status: c.status,
            senderGln: c.senderGln,
          })),
          counts,
        },
        [
          ...(connections.length === 0
            ? ["no authority connected"]
            : connections.map(
                (c) => `${c.authority}: ${c.environment}, ${c.status}, GLN ${c.senderGln}`,
              )),
          ...counts.map((n) => `  ${n.authority} ${n.status}: ${n.count.toString()}`),
        ].join("\n"),
      );
      return 0;
    }
    const service = new TrackTraceService({
      store,
      secret: secret.secret,
      transports: referenceTransports(io.fetch ?? ((url, init) => fetch(url, init))),
    });
    const r = await service.drainTenant(opts.tenantId);
    out(
      r,
      `claimed ${r.claimed.toString()}: accepted ${r.accepted.toString()}, rejected ${r.rejected.toString()}, retried ${r.retried.toString()}, dead ${r.dead.toString()}`,
    );
    return r.rejected > 0 || r.dead > 0 ? 1 : 0;
  } finally {
    await conn.close();
  }
}
