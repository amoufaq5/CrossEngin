import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import {
  checkEndpointUrl,
  displayUrl,
  isIntegrationEndpointKind,
  newEndpointId,
  newSigningSecret,
  PRODUCED_PLATFORM_EVENTS,
  RECORD_EVENT_PATTERN,
  SECRET_ROTATION_OVERLAP_MS,
  sealIntegrationValue,
  sha256Hex,
  type EndpointUrlRefusal,
  type UrlPolicy,
} from "./integrations-model.js";
import type { IntegrationService } from "./integrations-service.js";
import type {
  PostgresIntegrationStore,
  WebhookDelivery,
  WebhookEndpoint,
} from "./integrations-store.js";

/**
 * Settings → Integrations (ADR-0567): a tenant administrator's outbound webhooks, Slack and Microsoft
 * Teams connections. Every route is gated on `--admin-role`'s set; every change needs a person (an
 * api-key or an agent names nobody to attribute it to) and is recorded in the tenant's own audit scope
 * **before** it lands, so a change that cannot be recorded is refused (503) rather than made silently.
 *
 * A webhook's signing secret is returned **once**, on create and on rotation, and never again; a Slack
 * or Teams URL is never returned at all, only its scheme and host, because the URL is the credential.
 */
export const INTEGRATION_OPERATIONS = Object.freeze({
  list: "admin.integrations.list",
  create: "admin.integrations.create",
  update: "admin.integrations.update",
  remove: "admin.integrations.delete",
  rotate: "admin.integrations.rotate_secret",
  test: "admin.integrations.test",
  deliveries: "admin.integrations.deliveries.list",
  requeue: "admin.integrations.deliveries.requeue",
});

export const INTEGRATION_AUDIT_OPERATIONS = Object.freeze({
  created: "integrations.endpoint_created",
  updated: "integrations.endpoint_updated",
  deleted: "integrations.endpoint_deleted",
  rotated: "integrations.secret_rotated",
  tested: "integrations.test_sent",
  requeued: "integrations.delivery_requeued",
});

/** Every code these routes answer beside the gateway's, with its status; each is in the console catalog. */
export const INTEGRATION_ROUTE_REFUSALS = Object.freeze({
  integration_body_invalid: 400,
  integration_kind_invalid: 400,
  integration_events_invalid: 422,
  integration_unknown: 404,
  integration_not_webhook: 409,
  integration_delivery_not_requeueable: 409,
  integration_limit_reached: 409,
  url_malformed: 422,
  url_not_https: 422,
  url_has_credentials: 422,
  url_host_forbidden: 422,
  url_address_forbidden: 422,
  url_not_slack_webhook: 422,
  url_not_teams_webhook: 422,
} as const satisfies Record<string, number> & Record<EndpointUrlRefusal, number>);

export type IntegrationRouteRefusal = keyof typeof INTEGRATION_ROUTE_REFUSALS;

export const MAX_ENDPOINTS_PER_TENANT = 25;
const MAX_EVENTS = 200;

export interface IntegrationAuditEvent {
  readonly operation: string;
  readonly tenantId: string;
  readonly endpointId: string;
  readonly principalId: string;
  readonly at: string;
  readonly detail: Record<string, unknown>;
}

export interface IntegrationRoutesContext {
  readonly store: Pick<
    PostgresIntegrationStore,
    | "endpointsOf"
    | "endpoint"
    | "insertEndpoint"
    | "patchEndpoint"
    | "rotateSecret"
    | "deleteEndpoint"
    | "deliveriesOf"
    | "requeue"
  >;
  readonly service: Pick<IntegrationService, "queueTest">;
  readonly secret: Uint8Array;
  readonly policy: UrlPolicy;
  /** The record events this deployment's manifest can produce (`producibleEntityEventNames`). */
  readonly recordEvents: ReadonlySet<string>;
  /**
   * The platform events this deployment's wiring produces (ADR-0574): `PRODUCED_PLATFORM_EVENTS`
   * narrowed to the surfaces that are mounted — no `billing.*` without the Stripe webhook, no
   * `manifest.*` without the design store, no `tenant.*` without the platform console. All of them
   * when omitted.
   */
  readonly platformEvents?: ReadonlySet<string>;
  /**
   * Events this deployment produces outside the platform set (ADR-0628): `report.delivered`, which a
   * declared report's scheduled webhook delivery is sent as, when `--report-schedules` runs them. An
   * endpoint receives a report only after an administrator subscribes it to this.
   */
  readonly extraEvents?: readonly string[];
  readonly consoleUrl: string | null;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** `--admin-role`. Empty ⇒ nobody, and `buildIntegrationRoutes` refuses it. */
  readonly roles: ReadonlySet<string>;
  readonly audit: (event: IntegrationAuditEvent) => Promise<void>;
  readonly clock?: () => Date;
}

const ENDPOINT_ID_PATTERN = "whk_[A-Za-z0-9]{8,32}";
const DELIVERY_ID_PATTERN = "whd_[0-9a-f]{32}";

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(code: IntegrationRouteRefusal, detail: string): HandlerOutput {
  return json(INTEGRATION_ROUTE_REFUSALS[code], { error: code, detail });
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

export function endpointView(e: WebhookEndpoint): Record<string, unknown> {
  return {
    endpointId: e.endpointId,
    kind: e.kind,
    url: e.url,
    events: e.events,
    description: e.description,
    enabled: e.enabled,
    disabledReason: e.disabledReason,
    signingSecretFingerprint: e.signingSecretSha256?.slice(0, 12) ?? null,
    secretRotatedAt: e.secretRotatedAt,
    previousSecretValidUntil: e.previousSecretUntil,
    createdAt: e.createdAt,
    createdBy: e.createdBy,
    updatedAt: e.updatedAt,
    lastDeliveredAt: e.lastDeliveredAt,
    lastFailureAt: e.lastFailureAt,
    consecutiveFailures: e.consecutiveFailures,
  };
}

export function deliveryView(d: WebhookDelivery): Record<string, unknown> {
  return {
    deliveryId: d.deliveryId,
    event: d.event,
    status: d.status,
    attempt: d.attempt,
    maxAttempts: d.maxAttempts,
    responseStatus: d.responseStatus,
    sourceEntity: d.sourceEntity,
    sourceId: d.sourceId,
    isTest: d.isTest,
    createdAt: d.createdAt,
    signedAt: d.signedAt,
    deliveredAt: d.deliveredAt,
    failedAt: d.failedAt,
    failureReason: d.failureReason,
    nextRetryAt: d.nextRetryAt,
    droppedReason: d.droppedReason,
    requeueable: d.status === "failed" || d.status === "dropped",
  };
}

function record(body: unknown): Record<string, unknown> | null {
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function description(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" ? null : t.slice(0, 200);
}

export function buildIntegrationRoutes(
  ctx: IntegrationRoutesContext,
): readonly ExtraGatewayRoute[] {
  if (ctx.roles.size === 0) {
    throw new Error(
      "integration routes require at least one --admin-role: with none, every request is refused",
    );
  }
  const now = (): Date => (ctx.clock ?? ((): Date => new Date()))();
  const platformEvents: readonly string[] = [
    ...PRODUCED_PLATFORM_EVENTS.filter(
      (e) => ctx.platformEvents === undefined || ctx.platformEvents.has(e),
    ),
    ...(ctx.extraEvents ?? []),
  ];
  const subscribable = new Set<string>([...platformEvents, ...ctx.recordEvents]);

  type Gate =
    | { readonly ok: true; readonly tenantId: string; readonly userId: string | null }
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
    return { ok: true, tenantId: principal.tenantId, userId: principalUserId(principal) };
  };
  const person = (g: { readonly userId: string | null }): HandlerOutput | null =>
    g.userId === null
      ? json(403, {
          error: "principal_names_no_person",
          detail:
            "an integration change is attributed to the person who made it, and this credential names nobody; sign in as a user",
        })
      : null;

  const recorded = async (
    event: Omit<IntegrationAuditEvent, "at">,
  ): Promise<HandlerOutput | null> => {
    try {
      await ctx.audit({ ...event, at: now().toISOString() });
      return null;
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail: "an integration change is refused while it cannot be recorded",
      });
    }
  };

  const checkEvents = (
    raw: unknown,
  ):
    | { readonly ok: true; readonly events: readonly string[] }
    | { readonly ok: false; readonly out: HandlerOutput } => {
    if (
      !Array.isArray(raw) ||
      raw.length === 0 ||
      raw.length > MAX_EVENTS ||
      raw.some((e) => typeof e !== "string")
    ) {
      return {
        ok: false,
        out: refuse(
          "integration_events_invalid",
          `events is a list of 1 to ${String(MAX_EVENTS)} event names`,
        ),
      };
    }
    const events = [...new Set(raw as string[])].sort();
    const unknown = events.filter((e) => !subscribable.has(e));
    if (unknown.length > 0) {
      const hint = unknown.some((e) => RECORD_EVENT_PATTERN.test(e))
        ? " (a record event must name an entity and a verb this deployment's manifest produces)"
        : "";
      return {
        ok: false,
        out: refuse(
          "integration_events_invalid",
          `no producer for: ${unknown.slice(0, 10).join(", ")}${hint}`,
        ),
      };
    }
    return { ok: true, events };
  };

  const list: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const endpoints = await ctx.store.endpointsOf(g.tenantId);
    const recordEvents = [...ctx.recordEvents].sort();
    return json(200, {
      data: endpoints.map(endpointView),
      events: { platform: platformEvents, records: recordEvents },
      consoleLinks: ctx.consoleUrl !== null,
      maxEndpoints: MAX_ENDPOINTS_PER_TENANT,
    });
  };

  const create: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const nobody = person(g);
    if (nobody !== null || g.userId === null)
      return nobody ?? json(403, { error: "principal_names_no_person" });
    const body = record(input.parsedBody);
    if (body === null)
      return refuse(
        "integration_body_invalid",
        "the body is a JSON object {kind, url, events, description?}",
      );
    if (!isIntegrationEndpointKind(body["kind"]))
      return refuse("integration_kind_invalid", "kind is one of webhook, slack, teams");
    const kind = body["kind"];
    if (typeof body["url"] !== "string")
      return refuse("integration_body_invalid", "url is a string");
    const checked = checkEndpointUrl(kind, body["url"].trim(), ctx.policy);
    if (!checked.ok) return refuse(checked.code, checked.detail);
    const events = checkEvents(body["events"]);
    if (!events.ok) return events.out;
    const existing = await ctx.store.endpointsOf(g.tenantId);
    if (existing.length >= MAX_ENDPOINTS_PER_TENANT) {
      return refuse(
        "integration_limit_reached",
        `a workspace holds at most ${String(MAX_ENDPOINTS_PER_TENANT)} connections; remove one first`,
      );
    }
    const endpointId = newEndpointId();
    const signingSecret = kind === "webhook" ? newSigningSecret() : null;
    const denied = await recorded({
      operation: INTEGRATION_AUDIT_OPERATIONS.created,
      tenantId: g.tenantId,
      endpointId,
      principalId: g.userId,
      detail: { kind, host: checked.url.host, events: events.events },
    });
    if (denied !== null) return denied;
    const fullUrl = checked.url.toString();
    const created = await ctx.store.insertEndpoint({
      tenantId: g.tenantId,
      endpointId,
      kind,
      url: kind === "webhook" ? fullUrl : displayUrl(checked.url),
      urlSealed:
        kind === "webhook"
          ? null
          : sealIntegrationValue(ctx.secret, g.tenantId, endpointId, "url", fullUrl),
      events: events.events,
      signingSecretSha256: signingSecret === null ? null : sha256Hex(signingSecret),
      secretSealed:
        signingSecret === null
          ? null
          : sealIntegrationValue(ctx.secret, g.tenantId, endpointId, "secret", signingSecret),
      description: description(body["description"]) ?? null,
      createdBy: g.userId,
    });
    return json(201, {
      ...endpointView(created),
      ...(signingSecret !== null ? { signingSecret } : {}),
    });
  };

  const update: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const nobody = person(g);
    if (nobody !== null || g.userId === null)
      return nobody ?? json(403, { error: "principal_names_no_person" });
    const id = input.params["id"] ?? "";
    const body = record(input.parsedBody);
    if (body === null)
      return refuse(
        "integration_body_invalid",
        "the body is a JSON object {events?, enabled?, description?}",
      );
    const current = await ctx.store.endpoint(g.tenantId, id);
    if (current === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    let events: readonly string[] | undefined;
    if (body["events"] !== undefined) {
      const checked = checkEvents(body["events"]);
      if (!checked.ok) return checked.out;
      events = checked.events;
    }
    if (body["enabled"] !== undefined && typeof body["enabled"] !== "boolean")
      return refuse("integration_body_invalid", "enabled is a boolean");
    const enabled = body["enabled"];
    const desc = description(body["description"]);
    const denied = await recorded({
      operation: INTEGRATION_AUDIT_OPERATIONS.updated,
      tenantId: g.tenantId,
      endpointId: id,
      principalId: g.userId,
      detail: {
        ...(events !== undefined ? { events } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      },
    });
    if (denied !== null) return denied;
    const after = await ctx.store.patchEndpoint(g.tenantId, id, {
      ...(events !== undefined ? { events } : {}),
      ...(enabled !== undefined
        ? { enabled, disabledReason: enabled ? null : "disabled by an administrator" }
        : {}),
      ...(desc !== undefined ? { description: desc } : {}),
    });
    if (after === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    return json(200, endpointView(after));
  };

  const remove: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const nobody = person(g);
    if (nobody !== null || g.userId === null)
      return nobody ?? json(403, { error: "principal_names_no_person" });
    const id = input.params["id"] ?? "";
    const current = await ctx.store.endpoint(g.tenantId, id);
    if (current === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    const denied = await recorded({
      operation: INTEGRATION_AUDIT_OPERATIONS.deleted,
      tenantId: g.tenantId,
      endpointId: id,
      principalId: g.userId,
      detail: { kind: current.kind },
    });
    if (denied !== null) return denied;
    await ctx.store.deleteEndpoint(g.tenantId, id);
    return { kind: "empty", status: 204 };
  };

  const rotate: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const nobody = person(g);
    if (nobody !== null || g.userId === null)
      return nobody ?? json(403, { error: "principal_names_no_person" });
    const id = input.params["id"] ?? "";
    const current = await ctx.store.endpoint(g.tenantId, id);
    if (current === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    if (current.kind !== "webhook") {
      return refuse(
        "integration_not_webhook",
        "only a webhook has a signing secret; to change a Slack or Teams URL, remove the connection and add it again",
      );
    }
    const until = new Date(now().getTime() + SECRET_ROTATION_OVERLAP_MS).toISOString();
    const denied = await recorded({
      operation: INTEGRATION_AUDIT_OPERATIONS.rotated,
      tenantId: g.tenantId,
      endpointId: id,
      principalId: g.userId,
      detail: { previousValidUntil: until },
    });
    if (denied !== null) return denied;
    const signingSecret = newSigningSecret();
    const after = await ctx.store.rotateSecret(g.tenantId, id, {
      secretSealed: sealIntegrationValue(ctx.secret, g.tenantId, id, "secret", signingSecret),
      signingSecretSha256: sha256Hex(signingSecret),
      previousSecretUntil: until,
    });
    if (after === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    return json(200, { ...endpointView(after), signingSecret });
  };

  const test: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const nobody = person(g);
    if (nobody !== null || g.userId === null)
      return nobody ?? json(403, { error: "principal_names_no_person" });
    const id = input.params["id"] ?? "";
    const current = await ctx.store.endpoint(g.tenantId, id);
    if (current === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    const denied = await recorded({
      operation: INTEGRATION_AUDIT_OPERATIONS.tested,
      tenantId: g.tenantId,
      endpointId: id,
      principalId: g.userId,
      detail: {},
    });
    if (denied !== null) return denied;
    const deliveryId = await ctx.service.queueTest(current, g.userId);
    return json(202, {
      deliveryId,
      detail: "queued; the delivery log shows the receiver's answer once the drain has sent it",
    });
  };

  const deliveries: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const id = input.params["id"] ?? "";
    const current = await ctx.store.endpoint(g.tenantId, id);
    if (current === null)
      return refuse("integration_unknown", "no such connection in this workspace");
    const rows = await ctx.store.deliveriesOf(g.tenantId, id, 100);
    return json(200, { data: rows.map(deliveryView) });
  };

  const requeue: Handler = async (input) => {
    const g = gate(input.principal);
    if (!g.ok) return g.out;
    const nobody = person(g);
    if (nobody !== null || g.userId === null)
      return nobody ?? json(403, { error: "principal_names_no_person" });
    const deliveryId = input.params["deliveryId"] ?? "";
    const denied = await recorded({
      operation: INTEGRATION_AUDIT_OPERATIONS.requeued,
      tenantId: g.tenantId,
      endpointId: deliveryId,
      principalId: g.userId,
      detail: {},
    });
    if (denied !== null) return denied;
    const after = await ctx.store.requeue(g.tenantId, deliveryId);
    if (after === null)
      return refuse(
        "integration_delivery_not_requeueable",
        "only a failed or dropped delivery is sent again, and only one in this workspace",
      );
    return json(200, deliveryView(after));
  };

  const base = ["v1", "admin", "integrations"] as const;
  const id = { param: "id", pattern: ENDPOINT_ID_PATTERN };
  const op = INTEGRATION_OPERATIONS;
  return [
    { route: route(op.list, "GET", [...base]), handler: list },
    { route: route(op.create, "POST", [...base]), handler: create },
    {
      route: route(op.requeue, "POST", [
        ...base,
        "deliveries",
        { param: "deliveryId", pattern: DELIVERY_ID_PATTERN },
        "requeue",
      ]),
      handler: requeue,
    },
    { route: route(op.update, "PATCH", [...base, id]), handler: update },
    { route: route(op.remove, "DELETE", [...base, id]), handler: remove },
    { route: route(op.rotate, "POST", [...base, id, "rotate-secret"]), handler: rotate },
    { route: route(op.test, "POST", [...base, id, "test"]), handler: test },
    { route: route(op.deliveries, "GET", [...base, id, "deliveries"]), handler: deliveries },
  ];
}
