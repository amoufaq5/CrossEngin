import type { PgConnection } from "@crossengin/kernel-pg";
import type { WriteEffect } from "@crossengin/operate-runtime";

import type { AmbientTransactions } from "./ambient-transaction.js";
import { trackTraceEffect } from "./track-trace-effect.js";
import {
  resolveTrackTraceSecret,
  TRACK_TRACE_SECRET_VAR,
  type TrackTraceAuthority,
} from "./track-trace-model.js";
import { TrackTraceService, type DrainReport } from "./track-trace-service.js";
import { PostgresTrackTraceStore } from "./track-trace-store.js";
import {
  referenceTransports,
  type FetchLike,
  type TrackTraceTransport,
} from "./track-trace-transports.js";

/**
 * `--track-trace` (ADR-0543): the store, the service, the write effect that queues reports in the
 * document's own transaction, and the drain scheduler. Refuses to build without `TRACK_TRACE_SECRET`,
 * because a connection's stored credentials cannot be opened without it and a deployment that asked
 * for reporting must not boot into one that silently never reports.
 */
export interface TrackTraceWiring {
  readonly store: PostgresTrackTraceStore;
  readonly service: TrackTraceService;
  readonly transports: Readonly<Record<TrackTraceAuthority, TrackTraceTransport>>;
  readonly effect: WriteEffect;
  readonly scheduler: TrackTraceDrainScheduler;
}

export class TrackTraceUnavailable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "TrackTraceUnavailable";
  }
}

export function buildTrackTrace(deps: {
  readonly conn: PgConnection | undefined;
  readonly schemaOpt: { readonly schema?: string };
  readonly ambient: AmbientTransactions | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly drainMs: number;
  readonly fetch?: FetchLike;
  readonly log?: (line: string) => void;
}): TrackTraceWiring {
  if (deps.conn === undefined || deps.ambient === undefined) {
    throw new TrackTraceUnavailable("--track-trace needs a Postgres store");
  }
  const secret = resolveTrackTraceSecret(deps.env);
  if (!secret.ok) throw new TrackTraceUnavailable(`--track-trace: ${secret.detail}`);
  const log = deps.log ?? ((line: string): void => console.error(line));
  const store = new PostgresTrackTraceStore(deps.conn, {
    ...deps.schemaOpt,
    onUnreadable: (row) =>
      log(
        `[track-trace] a stored row ${row.identity ?? "(unidentified)"} could not be read: ${row.detail}`,
      ),
  });
  const transports = referenceTransports(deps.fetch ?? ((url, init) => fetch(url, init)));
  const service = new TrackTraceService({ store, secret: secret.secret, transports });
  const ambient = deps.ambient;
  return {
    store,
    service,
    transports,
    effect: trackTraceEffect(service, () => ambient.current()),
    scheduler: new TrackTraceDrainScheduler(service, deps.drainMs, log),
  };
}

/**
 * The drain, on a timer in this process. One pass at a time: a pass still running when the next
 * tick fires is not joined by another, so a slow authority does not stack passes. Each row is held
 * by a claim token, so two replicas draining at once submit each event once.
 */
export class TrackTraceDrainScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly service: TrackTraceService,
    private readonly intervalMs: number,
    private readonly log: (line: string) => void,
    /**
     * The tenants with an event due (ADR-0650), from the due-work probe; `null` when it could not
     * answer. Absent, every tenant is visited on every pass, as before. Settable after construction
     * because the probe's availability is known only once the server has asked the catalog.
     */
    public dueTenants: (() => Promise<ReadonlySet<string> | null>) | null = null,
  ) {}

  async runOnce(): Promise<readonly DrainReport[]> {
    if (this.running) return [];
    this.running = true;
    try {
      let only: ReadonlySet<string> | null = null;
      if (this.dueTenants !== null) {
        try {
          only = await this.dueTenants();
        } catch (err) {
          this.log(
            `[track-trace] due-work probe failed; this pass visits every tenant: ${err instanceof Error ? err.message : String(err)}`,
          );
          only = null;
        }
      }
      const reports = await this.service.drainAll(
        (tenantId, err) =>
          this.log(
            `[track-trace] drain failed for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        only,
      );
      for (const r of reports) {
        console.info(
          `[track-trace] tenant ${r.tenantId}: ${(r.claimed - r.held).toString()} submitted — accepted ${r.accepted.toString()}, rejected ${r.rejected.toString()}, retrying ${r.retried.toString()}, dead ${r.dead.toString()}${r.held > 0 ? `; ${r.held.toString()} held back behind an earlier event still waiting` : ""}`,
        );
      }
      return reports;
    } catch (err) {
      this.log(
        `[track-trace] drain pass failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The boot line: what reporting does on this deployment, and what it does not. */
export function formatTrackTrace(drainMs: number, roles: readonly string[]): string {
  return (
    `[track-trace] reporting on: serialised pharma events are queued for RSD (SA), Tatmeen (AE) and EDA (EG)` +
    ` per tenant connection, drained every ${String(drainMs)} ms; routes /v1/pharma/track-trace for ${roles.join(", ")}.` +
    ` The transports are reference shapes, not verified against the authorities; ${TRACK_TRACE_SECRET_VAR} seals credentials`
  );
}
