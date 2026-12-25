import { randomUUID } from "node:crypto";

import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import { PAYMENT_GATEWAY_PROVIDERS, type PaymentGatewayProvider } from "./payment-gateway.js";
import type {
  PaymentGatewayConnection,
  PostgresPaymentGatewayStore,
} from "./payment-gateway-store.js";

/**
 * Settings → Payment gateway (ADR-0622): what a company has connected, and **re-sync**, which moves
 * the sync's watermark back so `erp-core-payment-gateway-sync` reads a window again, and enqueues a
 * run of it now. Before this a person had only `operate-server payment-gateway connect --since`, a
 * shell command, and a charge naming an invoice that did not exist yet was passed after one run.
 *
 * Re-reading is safe because every payment the sync records carries its gateway reference and a
 * re-read one is found and counted, never recorded twice (ADR-0604); and a refund re-read is applied by
 * state, so it never refunds more than the gateway did. A re-sync only ever moves the watermark
 * **back** — moving it forward would skip charges nobody recorded — and is refused otherwise.
 *
 * Who may: a person holding an `--admin-role` role, the grant that governs the company's settings; an
 * api-key or an agent names no person and is refused, because the act is recorded against a person.
 * The record is written **before** the watermark moves, and a re-sync that cannot be recorded is
 * refused (503), ADR-0313's rule for a privileged act.
 *
 * The connection itself — the key — is still connected from the command line, where it is read from
 * the environment and never passes through a browser (ADR-0301).
 */

export const PAYMENT_GATEWAY_OPERATIONS = {
  list: "paymentGateways.list",
  resync: "paymentGateways.resync",
} as const;

/** How far back a re-sync may reach: a year of charges is already near the read's 10,000 ceiling. */
export const PAYMENT_GATEWAY_RESYNC_MAX_DAYS = 366;

/** What the record of a re-sync carries: who, which provider, and from where to where. No key. */
export interface PaymentGatewayResyncEvent {
  readonly tenantId: string;
  readonly personId: string;
  readonly provider: PaymentGatewayProvider;
  readonly requestId: string;
  readonly at: string;
  readonly from: { readonly syncedThrough: string | null; readonly settledBatchThrough: number | null };
  readonly to: { readonly since: string } | { readonly fromBatch: number };
}

export type ResyncRunOutcome =
  | { readonly kind: "enqueued"; readonly runId: string }
  /** The job does not run for this company, or the deployment mounts no worker; said, not refused. */
  | { readonly kind: "not_enqueued"; readonly reason: string };

export interface PaymentGatewayRoutesContext {
  readonly store: Pick<PostgresPaymentGatewayStore, "list" | "get" | "rewind">;
  readonly adminRoles: ReadonlySet<string>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Records the re-sync; throws when it cannot, and the re-sync is then refused. */
  readonly audit: (event: PaymentGatewayResyncEvent) => Promise<void>;
  /** Enqueues a run of the sync now; null where the deployment cannot (the next tick reads the window). */
  readonly enqueueRun: ((tenantId: string, requestId: string) => Promise<ResyncRunOutcome>) | null;
  readonly now?: () => Date;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: "[a-z]{1,16}" },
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

/** A connection as the console sees it: never the sealed key. */
export function paymentGatewayView(c: PaymentGatewayConnection): Record<string, unknown> {
  return {
    provider: c.provider,
    environment: c.environment,
    keyHint: c.keyHint,
    status: c.status,
    syncedThrough: c.syncedThrough,
    refundsSyncedThrough: c.refundsSyncedThrough ?? c.syncedThrough,
    settledBatchThrough: c.settledBatchThrough,
    lastSyncedAt: c.lastSyncedAt,
    lastSyncError: c.lastSyncError,
  };
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

const ResyncBody = z
  .object({
    since: z.string().max(40).optional(),
    fromBatch: z.number().int().min(1).max(2_000_000_000).optional(),
  })
  .strict();

export function buildPaymentGatewayRoutes(
  ctx: PaymentGatewayRoutesContext,
): readonly ExtraGatewayRoute[] {
  const now = ctx.now ?? (() => new Date());
  const admit = (
    principal: ResolvedPrincipal | null,
  ): { tenantId: string; personId: string } | HandlerOutput => {
    const tenantId = principal?.tenantId ?? null;
    if (principal === null || tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const personId = principalUserId(principal);
    if (personId === null)
      return json(403, {
        error: "principal_names_no_person",
        detail: "only a person may manage the payment gateway, because the act is recorded against them",
      });
    const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
    if (![primaryRole, ...(secondaryRoles ?? [])].some((r) => ctx.adminRoles.has(r)))
      return json(403, {
        error: "forbidden",
        detail: "managing the payment gateway needs an --admin-role role",
      });
    return { tenantId, personId };
  };

  const list: Handler = async (input) => {
    const who = admit(input.principal);
    if ("kind" in who) return who;
    const connections = await ctx.store.list(who.tenantId);
    return json(200, {
      providers: PAYMENT_GATEWAY_PROVIDERS,
      connections: connections.map(paymentGatewayView),
    });
  };

  const resync: Handler = async (input) => {
    const who = admit(input.principal);
    if ("kind" in who) return who;
    const provider = input.params["provider"] ?? "";
    if (provider !== "stripe" && provider !== "adyen")
      return json(404, {
        error: "payment_gateway_not_connected",
        detail: "this workspace has no connection to that payment gateway",
      });
    const body = ResyncBody.safeParse(input.parsedBody ?? {});
    if (!body.success)
      return json(400, {
        error: "invalid_request",
        detail: body.error.issues[0]?.message ?? "invalid body",
      });
    const c = await ctx.store.get(who.tenantId, provider);
    if (c === null)
      return json(404, {
        error: "payment_gateway_not_connected",
        detail: "this workspace has no connection to that payment gateway",
      });
    if (c.status !== "active")
      return json(409, {
        error: "payment_gateway_disabled",
        detail: "the connection is disabled; connect it again before re-syncing",
      });
    const at = now();
    let to: PaymentGatewayResyncEvent["to"];
    if (provider === "stripe") {
      const since = body.data.since;
      if (since === undefined || body.data.fromBatch !== undefined || !ISO_INSTANT.test(since))
        return json(400, {
          error: "invalid_request",
          detail: "a Stripe re-sync takes since: an ISO instant with an offset, e.g. 2026-12-01T00:00:00Z",
        });
      const ms = Date.parse(since);
      if (!Number.isFinite(ms))
        return json(400, { error: "invalid_request", detail: "since is not a real instant" });
      const current = c.syncedThrough === null ? at.getTime() : Date.parse(c.syncedThrough);
      if (ms > current || ms > at.getTime())
        return json(422, {
          error: "payment_gateway_resync_forward",
          detail: "a re-sync reads a window again, so it starts at or before where the sync stands",
        });
      if (at.getTime() - ms > PAYMENT_GATEWAY_RESYNC_MAX_DAYS * 86_400_000)
        return json(422, {
          error: "payment_gateway_resync_too_old",
          detail: `a re-sync reaches back at most ${PAYMENT_GATEWAY_RESYNC_MAX_DAYS.toString()} days`,
        });
      to = { since: new Date(ms).toISOString() };
    } else {
      const fromBatch = body.data.fromBatch;
      if (fromBatch === undefined || body.data.since !== undefined)
        return json(400, {
          error: "invalid_request",
          detail: "an Adyen re-sync takes fromBatch: the settlement batch to read from",
        });
      if (fromBatch > (c.settledBatchThrough ?? 0) + 1)
        return json(422, {
          error: "payment_gateway_resync_forward",
          detail: "a re-sync reads a window again, so it starts at or before where the sync stands",
        });
      to = { fromBatch };
    }
    const requestId = randomUUID();
    try {
      await ctx.audit({
        tenantId: who.tenantId,
        personId: who.personId,
        provider,
        requestId,
        at: at.toISOString(),
        from: { syncedThrough: c.syncedThrough, settledBatchThrough: c.settledBatchThrough },
        to,
      });
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail: "the re-sync could not be recorded, so it was not made",
      });
    }
    const after = await ctx.store.rewind(who.tenantId, provider, to);
    if (after === null)
      return json(404, {
        error: "payment_gateway_not_connected",
        detail: "this workspace has no connection to that payment gateway",
      });
    const run: ResyncRunOutcome =
      ctx.enqueueRun === null
        ? {
            kind: "not_enqueued",
            reason: "this server enqueues no run on request; the next scheduled run reads the window",
          }
        : await ctx.enqueueRun(who.tenantId, requestId);
    return json(200, { connection: paymentGatewayView(after), run });
  };

  const O = PAYMENT_GATEWAY_OPERATIONS;
  return [
    { route: route(O.list, "GET", ["v1", "admin", "payment-gateways"]), handler: list },
    {
      route: route(O.resync, "POST", [
        "v1",
        "admin",
        "payment-gateways",
        { param: "provider" },
        "resync",
      ]),
      handler: resync,
    },
  ];
}

/** The audit operation a re-sync is recorded under (ADR-0622). */
export const PAYMENT_GATEWAY_RESYNC_OPERATION = "finance.payment_gateway.resync_requested";
