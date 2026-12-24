import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import {
  TRACK_TRACE_AUTHORITIES,
  TRACK_TRACE_EVENT_STATUSES,
  type TrackTraceAuthority,
  type TrackTraceEvent,
  type TrackTraceEventStatus,
} from "./track-trace-model.js";
import { UNENCODABLE_CONTENT_TYPE } from "./track-trace-service.js";
import type { TrackTraceStorePort } from "./track-trace-store.js";
import type { TrackTraceTransport } from "./track-trace-transports.js";

/**
 * The console's view of a tenant's authority reporting (ADR-0543): the connections, the outbox's
 * counts, the events with the authority's own messages, and queueing a rejected or dead event again.
 * Role-gated by `--track-trace-role` (fail closed: no role, nobody); queueing again needs a person
 * and is recorded before it lands.
 */
export const TRACK_TRACE_OPERATIONS = Object.freeze({
  summary: "pharma.track_trace.summary",
  events: "pharma.track_trace.events.list",
  event: "pharma.track_trace.events.read",
  requeue: "pharma.track_trace.events.requeue",
});

/** The audit operation a requeue records. */
export const TRACK_TRACE_REQUEUED_OPERATION = "pharma.track_trace.requeued";

/** The refusals these routes answer beside the gateway's; each is in the console's refusal catalog. */
export const TRACK_TRACE_ROUTE_REFUSALS = Object.freeze({
  track_trace_event_unknown: 404,
  track_trace_event_not_requeueable: 409,
  track_trace_event_unencodable: 409,
  track_trace_filter_invalid: 400,
} as const);

export interface TrackTraceAuditEvent {
  readonly operation: string;
  readonly tenantId: string;
  readonly eventId: string;
  readonly principalId: string;
  readonly at: string;
  readonly detail: Record<string, unknown>;
}

export interface TrackTraceRoutesContext {
  readonly store: TrackTraceStorePort;
  readonly transports: Readonly<Record<TrackTraceAuthority, TrackTraceTransport>>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** `--track-trace-role`. Empty ⇒ nobody, and `buildTrackTraceRoutes` refuses it. */
  readonly roles: ReadonlySet<string>;
  readonly audit: (event: TrackTraceAuditEvent) => Promise<void>;
  readonly clock?: () => Date;
}

const EVENT_ID_PATTERN = "tte_[0-9a-f]{32}";
const MAX_LIMIT = 200;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(code: keyof typeof TRACK_TRACE_ROUTE_REFUSALS, detail: string): HandlerOutput {
  return json(TRACK_TRACE_ROUTE_REFUSALS[code], { error: code, detail });
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string; pattern: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: s.pattern },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

/** An event as the console shows it: the payload is offered on the single read, not in a list. */
function view(e: TrackTraceEvent, withPayload: boolean): Record<string, unknown> {
  return {
    eventId: e.eventId,
    authority: e.authority,
    eventKind: e.eventKind,
    sourceEntity: e.sourceEntity,
    sourceId: e.sourceId,
    occurredAt: e.occurredAt,
    packCount: e.packCount,
    status: e.status,
    attempts: e.attempts,
    nextAttemptAt: e.status === "pending" ? e.nextAttemptAt : null,
    lastAttemptAt: e.lastAttemptAt,
    authorityReference: e.authorityReference,
    messages: e.messages,
    requeueable:
      (e.status === "rejected" || e.status === "dead") &&
      e.contentType !== UNENCODABLE_CONTENT_TYPE,
    createdAt: e.createdAt,
    ...(withPayload ? { contentType: e.contentType, payload: e.payload } : {}),
  };
}

function one(q: unknown): string | undefined {
  return typeof q === "string" && q !== "" ? q : undefined;
}

export function buildTrackTraceRoutes(ctx: TrackTraceRoutesContext): readonly ExtraGatewayRoute[] {
  if (ctx.roles.size === 0) {
    throw new Error(
      "track-and-trace routes require at least one --track-trace-role: with none, every request is refused",
    );
  }
  const now = (): string => (ctx.clock ?? ((): Date => new Date()))().toISOString();

  type Gate =
    | { readonly ok: true; readonly tenantId: string }
    | { readonly ok: false; readonly out: HandlerOutput };
  const gate = (principal: ResolvedPrincipal | null): Gate => {
    if (principal === null)
      return { ok: false, out: json(401, { error: "authentication_required" }) };
    if (principal.tenantId === null)
      return {
        ok: false,
        out: json(401, { error: "tenant_required", detail: "request principal has no tenant" }),
      };
    const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
    if (![primaryRole, ...(secondaryRoles ?? [])].some((r) => ctx.roles.has(r))) {
      return { ok: false, out: json(403, { error: "forbidden", detail: "insufficient role" }) };
    }
    return { ok: true, tenantId: principal.tenantId };
  };

  const summary: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const [connections, counts] = await Promise.all([
      ctx.store.connections(g.tenantId),
      ctx.store.counts(g.tenantId),
    ]);
    return json(200, {
      authorities: TRACK_TRACE_AUTHORITIES.map((authority) => {
        const c = connections.find((x) => x.authority === authority) ?? null;
        const byStatus = Object.fromEntries(
          TRACK_TRACE_EVENT_STATUSES.map((s) => [
            s,
            counts.find((n) => n.authority === authority && n.status === s)?.count ?? 0,
          ]),
        );
        return {
          authority,
          specification: ctx.transports[authority].specification,
          connection:
            c === null
              ? null
              : {
                  environment: c.environment,
                  status: c.status,
                  senderGln: c.senderGln,
                  endpointHost: hostOf(c.endpoint),
                  updatedAt: c.updatedAt,
                },
          counts: byStatus,
        };
      }),
    });
  };

  const list: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const status = one(input.request.query["status"]);
    const authority = one(input.request.query["authority"]);
    const limitRaw = one(input.request.query["limit"]);
    if (
      status !== undefined &&
      !(TRACK_TRACE_EVENT_STATUSES as readonly string[]).includes(status)
    ) {
      return refuse(
        "track_trace_filter_invalid",
        `status must be one of ${TRACK_TRACE_EVENT_STATUSES.join(", ")}`,
      );
    }
    if (
      authority !== undefined &&
      !(TRACK_TRACE_AUTHORITIES as readonly string[]).includes(authority)
    ) {
      return refuse(
        "track_trace_filter_invalid",
        `authority must be one of ${TRACK_TRACE_AUTHORITIES.join(", ")}`,
      );
    }
    let limit = 50;
    if (limitRaw !== undefined) {
      if (!/^\d{1,4}$/.test(limitRaw) || Number(limitRaw) < 1)
        return refuse("track_trace_filter_invalid", "limit is a whole number from 1");
      limit = Math.min(MAX_LIMIT, Number(limitRaw));
    }
    const events = await ctx.store.events(g.tenantId, {
      limit,
      ...(status !== undefined ? { status: status as TrackTraceEventStatus } : {}),
      ...(authority !== undefined ? { authority: authority as TrackTraceAuthority } : {}),
    });
    return json(200, { data: events.map((e) => view(e, false)), limit });
  };

  const read: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const e = await ctx.store.event(g.tenantId, input.params["id"] ?? "");
    if (e === null) return refuse("track_trace_event_unknown", "no such event for this tenant");
    return json(200, view(e, true));
  };

  const requeue: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const userId = principalUserId(input.principal);
    if (userId === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail:
          "queueing a report again is attributed to the person who did it, and this credential names nobody; sign in as a user",
      });
    }
    const id = input.params["id"] ?? "";
    const current = await ctx.store.event(g.tenantId, id);
    if (current === null)
      return refuse("track_trace_event_unknown", "no such event for this tenant");
    if (current.contentType === UNENCODABLE_CONTENT_TYPE) {
      return refuse(
        "track_trace_event_unencodable",
        "this event could not be written as the authority's message, so sending it again would send nothing the authority reads; correct the master data (GLN, company-prefix length) and report it by hand",
      );
    }
    if (current.status !== "rejected" && current.status !== "dead") {
      return refuse(
        "track_trace_event_not_requeueable",
        `the event is ${current.status}; only a rejected or dead event is queued again`,
      );
    }
    try {
      await ctx.audit({
        operation: TRACK_TRACE_REQUEUED_OPERATION,
        tenantId: g.tenantId,
        eventId: id,
        principalId: userId,
        at: now(),
        detail: { authority: current.authority, from: current.status, attempts: current.attempts },
      });
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail: "a report cannot be queued again while the act cannot be recorded",
      });
    }
    const after = await ctx.store.requeue(g.tenantId, id);
    if (after === null)
      return refuse(
        "track_trace_event_not_requeueable",
        "the event changed while it was being queued again",
      );
    return json(200, view(after, false));
  };

  const base = ["v1", "pharma", "track-trace"] as const;
  const id = { param: "id", pattern: EVENT_ID_PATTERN };
  const op = TRACK_TRACE_OPERATIONS;
  return [
    { route: route(op.summary, "GET", [...base]), handler: summary },
    { route: route(op.events, "GET", [...base, "events"]), handler: list },
    { route: route(op.event, "GET", [...base, "events", id]), handler: read },
    { route: route(op.requeue, "POST", [...base, "events", id, "requeue"]), handler: requeue },
  ];
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}
