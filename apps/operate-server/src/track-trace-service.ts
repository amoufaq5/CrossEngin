import type { PgConnection } from "@crossengin/kernel-pg";
import type { SupplyChainEvent } from "@crossengin/operate-runtime";

import { EpcUnencodable, PAYLOAD_FOR_AUTHORITY } from "./track-trace-epcis.js";
import {
  AUTHORITY_FOR_MARKET,
  AUTHORITY_REPORTS_KIND,
  openTrackTraceCredentials,
  TRACK_TRACE_MAX_ATTEMPTS,
  trackTraceBackoffMs,
  TrackTraceCredentialsUnopenable,
  trackTraceSubmissionOrder,
  type TrackTraceAuthority,
  type TrackTraceCredentials,
  type TrackTraceEvent,
  type TrackTraceMessage,
} from "./track-trace-model.js";
import { newTrackTraceEventId, type TrackTraceEventInsert, type TrackTraceOutcome, type TrackTraceStorePort } from "./track-trace-store.js";
import type { TrackTraceSubmission, TrackTraceTransport } from "./track-trace-transports.js";

/**
 * The content type an event is queued under when its message could not be built (ADR-0543): the
 * payload is then the event as the runtime described it, kept so a person can see what was owed, and
 * it is never sent — a requeue of such a row is refused, because resending would send this, not a
 * message the authority reads.
 */
export const UNENCODABLE_CONTENT_TYPE = "application/vnd.crossengin.track-trace-unencodable+json";

export interface DrainReport {
  readonly tenantId: string;
  readonly claimed: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly retried: number;
  readonly dead: number;
  readonly lost: number;
}

export interface TrackTraceServiceDeps {
  readonly store: TrackTraceStorePort;
  readonly secret: Uint8Array;
  readonly transports: Readonly<Record<TrackTraceAuthority, TrackTraceTransport>>;
  /** Events claimed per tenant per pass. */
  readonly batchSize?: number;
  /** How long a claim holds a row before another drainer may take it. */
  readonly leaseMs?: number;
}

/**
 * Queues supply-chain events in the write's own transaction and drains them to the authorities
 * (ADR-0543). Nothing here throws on the authority's account: an unreachable or failing authority is
 * an outcome recorded on the row, so the drain carries on with the next event and the next tenant.
 */
export class TrackTraceService {
  private readonly batchSize: number;
  private readonly leaseMs: number;

  constructor(private readonly deps: TrackTraceServiceDeps) {
    this.batchSize = deps.batchSize ?? 50;
    this.leaseMs = deps.leaseMs ?? 120_000;
  }

  /**
   * Turns the runtime's events into outbox rows for the authorities this tenant is connected to. An
   * event whose location's market has no authority, or whose authority this tenant has not
   * connected, or that this authority is not told (packing, to RSD — ADR-0555), owes nothing and is not
   * queued.
   */
  async queue(tenantId: string, events: readonly SupplyChainEvent[], tx: PgConnection | undefined): Promise<number> {
    if (events.length === 0) return 0;
    const owed = events.flatMap((e) => {
      const authority = e.location === null ? undefined : AUTHORITY_FOR_MARKET[e.location.market];
      return authority === undefined || !AUTHORITY_REPORTS_KIND[authority][e.kind] ? [] : [{ event: e, authority }];
    });
    if (owed.length === 0) return 0;
    const active = await this.deps.store.activeConnections(tenantId, tx);
    const rows: TrackTraceEventInsert[] = [];
    for (const { event, authority } of owed) {
      const senderGln = active.get(authority);
      if (senderGln === undefined) continue;
      rows.push(this.row(tenantId, authority, event, senderGln));
    }
    return rows.length === 0 ? 0 : this.deps.store.enqueue(tenantId, rows, tx);
  }

  private row(tenantId: string, authority: TrackTraceAuthority, event: SupplyChainEvent, senderGln: string): TrackTraceEventInsert {
    const eventId = newTrackTraceEventId();
    const base = {
      tenantId,
      eventId,
      authority,
      eventKind: event.kind,
      dedupeKey: event.dedupeKey.slice(0, 300),
      sourceEntity: event.sourceEntity,
      sourceId: event.sourceId,
      occurredAt: event.occurredAt,
      packCount: Math.max(1, event.packs.length),
    };
    try {
      const message = PAYLOAD_FOR_AUTHORITY[authority](event, eventId, senderGln);
      return { ...base, payload: message.body, contentType: message.contentType, status: "pending", messages: [] };
    } catch (err) {
      if (!(err instanceof EpcUnencodable)) throw err;
      return {
        ...base,
        payload: JSON.stringify(event),
        contentType: UNENCODABLE_CONTENT_TYPE,
        status: "rejected",
        messages: [{ level: "error", code: "payload_unencodable", message: `the event could not be written as the authority's message: ${err.message}` }],
      };
    }
  }

  /** One pass over one tenant: claim what is due, submit each, record each answer. */
  async drainTenant(tenantId: string): Promise<DrainReport> {
    // A claim answers its rows in no particular order; an authority reading a packing before the receipt
    // that brought the packs in, or a shipping before the packing, reads them out of order (ADR-0555).
    const claims = [...(await this.deps.store.claimDue(tenantId, this.batchSize, this.leaseMs))].sort((x, y) => trackTraceSubmissionOrder(x.event, y.event));
    const report = { tenantId, claimed: claims.length, accepted: 0, rejected: 0, retried: 0, dead: 0, lost: 0 };
    const credentials = new Map<TrackTraceAuthority, TrackTraceCredentials | { readonly unavailable: readonly TrackTraceMessage[] }>();
    for (const { event, claimToken } of claims) {
      const submission = await this.submit(tenantId, event, credentials);
      const outcome = this.outcomeOf(event, submission);
      const stored = await this.deps.store.recordOutcome(tenantId, event.eventId, claimToken, outcome);
      if (stored === null) {
        report.lost += 1;
        continue;
      }
      if (stored.status === "accepted") report.accepted += 1;
      else if (stored.status === "rejected") report.rejected += 1;
      else if (stored.status === "dead") report.dead += 1;
      else report.retried += 1;
    }
    return report;
  }

  private async submit(
    tenantId: string,
    event: TrackTraceEvent,
    cache: Map<TrackTraceAuthority, TrackTraceCredentials | { readonly unavailable: readonly TrackTraceMessage[] }>,
  ): Promise<TrackTraceSubmission> {
    const connection = await this.deps.store.connection(tenantId, event.authority);
    if (connection === null || connection.status !== "active") {
      return {
        kind: "retry",
        messages: [{ level: "warning", code: "connection_inactive", message: `the ${event.authority} connection is ${connection === null ? "absent" : "disabled"}; the event waits` }],
      };
    }
    let creds = cache.get(event.authority);
    if (creds === undefined) {
      try {
        creds = openTrackTraceCredentials(this.deps.secret, tenantId, event.authority, connection.credentialsSealed);
      } catch (err) {
        if (!(err instanceof TrackTraceCredentialsUnopenable)) throw err;
        creds = { unavailable: [{ level: "error", code: "credentials_unopenable", message: err.message }] };
      }
      cache.set(event.authority, creds);
    }
    if ("unavailable" in creds) return { kind: "retry", messages: creds.unavailable };
    return this.deps.transports[event.authority].submit({ connection, credentials: creds, event });
  }

  private outcomeOf(event: TrackTraceEvent, submission: TrackTraceSubmission): TrackTraceOutcome {
    const attempts = event.attempts + 1;
    if (submission.kind === "accepted") {
      return { status: "accepted", attempts, nextAttemptInMs: 0, authorityReference: submission.reference, messages: submission.messages };
    }
    if (submission.kind === "rejected") {
      return { status: "rejected", attempts, nextAttemptInMs: 0, authorityReference: null, messages: submission.messages };
    }
    if (attempts >= TRACK_TRACE_MAX_ATTEMPTS) {
      return {
        status: "dead",
        attempts,
        nextAttemptInMs: 0,
        authorityReference: null,
        messages: [
          ...submission.messages,
          { level: "error", code: "retries_exhausted", message: `no answer from the authority after ${attempts} attempts; queue it again once the cause is fixed` },
        ],
      };
    }
    return { status: "pending", attempts, nextAttemptInMs: trackTraceBackoffMs(attempts), authorityReference: null, messages: submission.messages };
  }

  /** One pass over every tenant. A tenant whose pass throws is reported and does not stop the rest. */
  async drainAll(onTenantError: (tenantId: string, err: unknown) => void): Promise<readonly DrainReport[]> {
    const out: DrainReport[] = [];
    for (const tenantId of await this.deps.store.tenantIds()) {
      try {
        const r = await this.drainTenant(tenantId);
        if (r.claimed > 0) out.push(r);
      } catch (err) {
        onTenantError(tenantId, err);
      }
    }
    return out;
  }
}
