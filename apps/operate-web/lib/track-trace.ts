// The track-and-trace page's contract with `/v1/pharma/track-trace` (ADR-0543): which authorities
// this workspace reports to, what is waiting, what the authority said, and queueing a rejected or
// dead report again. The server decides every rule; this module holds the vocabulary and the
// sentences that say what each status means to the person reading it.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export const TRACK_TRACE_AUTHORITIES = ["rsd", "tatmeen", "eda"] as const;
export type TrackTraceAuthority = (typeof TRACK_TRACE_AUTHORITIES)[number];

export const TRACK_TRACE_STATUSES = ["pending", "accepted", "rejected", "dead"] as const;
export type TrackTraceStatus = (typeof TRACK_TRACE_STATUSES)[number];

export interface TrackTraceMessage {
  readonly level: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
}

export interface TrackTraceAuthoritySummary {
  readonly authority: TrackTraceAuthority;
  readonly specification: "published" | "unpublished";
  readonly connection: {
    readonly environment: string;
    readonly status: "active" | "disabled";
    readonly senderGln: string;
    readonly endpointHost: string;
    readonly updatedAt: string;
  } | null;
  readonly counts: Readonly<Record<TrackTraceStatus, number>>;
}

export interface TrackTraceEventView {
  readonly eventId: string;
  readonly authority: TrackTraceAuthority;
  readonly eventKind: string;
  readonly sourceEntity: string;
  readonly sourceId: string;
  readonly occurredAt: string;
  readonly packCount: number;
  readonly status: TrackTraceStatus;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly authorityReference: string | null;
  readonly messages: readonly TrackTraceMessage[];
  readonly requeueable: boolean;
  readonly createdAt: string;
}

/** The authority's name in the page's language. */
export function authorityLabel(a: TrackTraceAuthority): string {
  switch (a) {
    case "rsd":
      return tr("trackTrace.authority_rsd");
    case "tatmeen":
      return tr("trackTrace.authority_tatmeen");
    case "eda":
      return tr("trackTrace.authority_eda");
  }
}

export function statusLabel(s: TrackTraceStatus): string {
  return tr(`trackTrace.status_${s}`);
}

/** What happened to the packs, in the page's language; an unknown kind is shown as sent. */
export function eventKindLabel(kind: string): string {
  switch (kind) {
    case "receive":
      return tr("trackTrace.kind_receive");
    case "dispatch":
      return tr("trackTrace.kind_dispatch");
    case "return_receive":
      return tr("trackTrace.kind_return_receive");
    case "return_dispatch":
      return tr("trackTrace.kind_return_dispatch");
    case "decommission":
      return tr("trackTrace.kind_decommission");
    default:
      return kind;
  }
}

/** The one sentence that says what a status means for the person. */
export function statusSentence(e: Pick<TrackTraceEventView, "status" | "requeueable">): string {
  switch (e.status) {
    case "pending":
      return tr("trackTrace.pendingSentence");
    case "accepted":
      return tr("trackTrace.acceptedSentence");
    case "rejected":
      return e.requeueable ? tr("trackTrace.rejectedSentence") : tr("trackTrace.unencodableSentence");
    case "dead":
      return tr("trackTrace.deadSentence");
  }
}

/** The events that need a person: rejected or dead, newest first as the server answers them. */
export function needsAttention(events: readonly TrackTraceEventView[]): readonly TrackTraceEventView[] {
  return events.filter((e) => e.status === "rejected" || e.status === "dead");
}

async function call<T>(method: "GET" | "POST", path: string): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { accept: "application/json", ...(method === "POST" ? { "content-type": "application/json" } : {}) },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function trackTraceSummary(): Promise<{ readonly authorities: readonly TrackTraceAuthoritySummary[] }> {
  return call("GET", "/api/v1/pharma/track-trace");
}

export function trackTraceEvents(status: TrackTraceStatus | null): Promise<{ readonly data: readonly TrackTraceEventView[] }> {
  const q = status === null ? "?limit=100" : `?limit=100&status=${encodeURIComponent(status)}`;
  return call("GET", `/api/v1/pharma/track-trace/events${q}`);
}

export function requeueTrackTraceEvent(eventId: string): Promise<TrackTraceEventView> {
  return call("POST", `/api/v1/pharma/track-trace/events/${encodeURIComponent(eventId)}/requeue`);
}
