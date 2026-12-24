import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";

import { isModulePriced, type SubscriptionLine } from "./module-catalog.js";
import type { EntityStore } from "./store.js";

/**
 * Subscription status a tenant can be in. Mirrors `@crossengin/billing`'s
 * `SubscriptionStatus` structurally, so a deployment maps its billing record to this
 * without operate-runtime depending on the billing package (same pattern as the
 * manifest-derived redaction registry).
 */
export type EntitlementStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "paused"
  | "canceled"
  | "unpaid"
  | "incomplete";

export interface Entitlement {
  readonly status: EntitlementStatus;
  /** The plan the tenant is on (for messaging / future limit lookups). */
  readonly planId?: string;
  /** Plan feature flags (reserved for feature-gating; not enforced by status policy). */
  readonly features?: readonly string[];
  /** Per-entity record cap (reserved for quota enforcement; not enforced here yet). */
  readonly maxRecordsPerEntity?: number;
  /**
   * The subscription's lines, as the Stripe webhook recorded them (ADR-0524). Absent on an
   * entitlement that does not come from a module-priced snapshot (a licence, a row written before
   * lines were recorded), which keeps the single-plan policy below unchanged for it.
   */
  readonly lines?: readonly SubscriptionLine[];
  /**
   * When access first stopped being full (ISO 8601): the moment the subscription left `trialing` /
   * `active`. Present only where the webhook recorded it; it is what starts the read-only grace.
   */
  readonly lapsedAt?: string;
  readonly trialEnd?: string;
  readonly currentPeriodEnd?: string;
  /** The company brings its own AI key: no allowance and no AI charges. */
  readonly aiByok?: boolean;
}

/**
 * How long a lapsed subscription keeps read access, counted from `lapsedAt` (ADR-0524). Past it the
 * workspace is blocked. A lapsed entitlement with no `lapsedAt` keeps the single-plan policy, which
 * has no clock: `past_due` reads indefinitely, the rest are blocked.
 */
export const LAPSED_READ_ONLY_GRACE_DAYS = 14;

/** The statuses that keep read access for the grace period once they carry a `lapsedAt`. */
export const GRACE_ELIGIBLE_STATUSES: readonly EntitlementStatus[] = [
  "past_due",
  "canceled",
  "unpaid",
];

/** Where the read-only grace ends for this entitlement, or null when it has none. */
export function graceEndsAt(entitlement: Entitlement): string | null {
  if (!GRACE_ELIGIBLE_STATUSES.includes(entitlement.status) || entitlement.lapsedAt === undefined)
    return null;
  const start = Date.parse(entitlement.lapsedAt);
  if (Number.isNaN(start)) return null;
  return new Date(start + LAPSED_READ_ONLY_GRACE_DAYS * 86_400_000).toISOString();
}

export type EntitlementAccess = "full" | "read_only" | "blocked";

/** What the policy grants, as one word for a billing screen. */
export function entitlementAccess(
  entitlement: Entitlement | null,
  now: Date = new Date(),
): EntitlementAccess {
  if (evaluateEntitlement(entitlement, "write", now).allowed) return "full";
  if (evaluateEntitlement(entitlement, "read", now).allowed) return "read_only";
  return "blocked";
}

/** Whether an operation reads or mutates — drives the read-vs-write grace policy. */
export type OperationKind = "read" | "write";

/** Resolves a tenant's current entitlement (e.g. from a billing store). */
export interface EntitlementResolver {
  resolve(tenantId: string): Promise<Entitlement | null>;
}

export interface EntitlementDecision {
  readonly allowed: boolean;
  /** The status evaluated, absent when the tenant had no entitlement at all. */
  readonly status?: EntitlementStatus;
  /** Machine-readable denial reason, e.g. `subscription_past_due`, `no_subscription`. */
  readonly reason?: string;
}

/**
 * Pure entitlement policy. `active` / `trialing` allow everything. A null entitlement (no
 * subscription for the tenant) blocks everything.
 *
 * A lapsed status depends on whether the snapshot recorded when access stopped (ADR-0524). With a
 * `lapsedAt`, `past_due`, `canceled` and `unpaid` are read-only for `LAPSED_READ_ONLY_GRACE_DAYS`
 * from it and blocked after (`subscription_grace_expired`). Without one — a licence, or a row
 * written before the webhook recorded it — the single-plan policy holds: `past_due` is read-only
 * with no end, and the rest block everything. `paused` and `incomplete` block everything either way.
 *
 * A module-priced subscription (one whose lines name catalogued modules) admits the ERP only when
 * one of its lines is ERP Core: a company that bought only the CRM has no ERP to open.
 */
export function evaluateEntitlement(
  entitlement: Entitlement | null,
  op: OperationKind,
  now: Date = new Date(),
): EntitlementDecision {
  if (entitlement === null) return { allowed: false, reason: "no_subscription" };
  const status = entitlement.status;
  if (
    isModulePriced(entitlement.lines) &&
    !(entitlement.lines ?? []).some((l) => l.module === "erp_core")
  ) {
    return { allowed: false, status, reason: "erp_module_not_subscribed" };
  }
  const graceEnd = graceEndsAt(entitlement);
  if (graceEnd !== null) {
    if (now.getTime() >= Date.parse(graceEnd))
      return { allowed: false, status, reason: "subscription_grace_expired" };
    // `past_due` keeps the code it always had; a lapsed status that used to block everything now
    // reads for the grace period, and its write refusal says so rather than reusing a code that
    // meant "blocked" before (ADR-0524).
    const writeReason =
      status === "past_due" ? "subscription_past_due" : "subscription_lapsed_read_only";
    return op === "read"
      ? { allowed: true, status }
      : { allowed: false, status, reason: writeReason };
  }
  switch (status) {
    case "active":
    case "trialing":
      return { allowed: true, status };
    case "past_due":
      return op === "read"
        ? { allowed: true, status }
        : { allowed: false, status, reason: "subscription_past_due" };
    default:
      return { allowed: false, status, reason: `subscription_${status}` };
  }
}

const PROBLEM_TYPE = "https://crossengin.dev/problems/subscription-required";

function detailFor(decision: EntitlementDecision): string {
  switch (decision.reason) {
    case "no_subscription":
      return "This workspace has no active subscription.";
    case "subscription_past_due":
      return "This workspace's subscription is past due; reads are allowed but changes are blocked until payment is settled.";
    case "subscription_lapsed_read_only":
      return `This workspace's subscription is ${decision.status ?? "lapsed"}; for ${LAPSED_READ_ONLY_GRACE_DAYS.toString()} days from when it lapsed, reads are allowed and changes are blocked.`;
    case "subscription_grace_expired":
      return `This workspace's subscription lapsed more than ${LAPSED_READ_ONLY_GRACE_DAYS.toString()} days ago, so it is blocked until the subscription is restored.`;
    case "erp_module_not_subscribed":
      return "This workspace's subscription has no ERP Core line, so the ERP is not part of it.";
    default:
      return `This workspace's subscription is ${decision.status ?? "inactive"}.`;
  }
}

/** Builds the RFC 9457 Payment Required (402) problem output for a denied request. */
export function entitlementProblem(decision: EntitlementDecision): HandlerOutput {
  return {
    kind: "json",
    status: 402,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: PROBLEM_TYPE,
      title: "Subscription required",
      status: 402,
      detail: detailFor(decision),
      subscriptionStatus: decision.status ?? null,
      reason: decision.reason ?? "not_entitled",
    },
  };
}

/**
 * Wraps a handler with a subscription entitlement pre-check: resolves the caller tenant's
 * entitlement and, when the policy denies the operation, returns a 402 problem instead of
 * dispatching (the gateway maps the 4xx to a `deny` and halts). An unauthenticated request
 * (no tenant) is passed through untouched — auth/RBAC own that case.
 */
export function withEntitlement(
  handler: Handler,
  op: OperationKind,
  resolver: EntitlementResolver,
): Handler {
  return async (input) => {
    const tenantId = input.principal?.tenantId ?? null;
    if (tenantId === null) return handler(input);
    const entitlement = await resolver.resolve(tenantId);
    const decision = evaluateEntitlement(entitlement, op);
    if (!decision.allowed) return entitlementProblem(decision);
    return handler(input);
  };
}

const LIMIT_PROBLEM_TYPE = "https://crossengin.dev/problems/plan-limit-reached";

/** Builds the 402 problem output for a plan record-cap breach on create. */
export function recordLimitProblem(entity: string, limit: number): HandlerOutput {
  return {
    kind: "json",
    status: 402,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: LIMIT_PROBLEM_TYPE,
      title: "Plan limit reached",
      status: 402,
      detail: `Your plan allows at most ${limit} ${entity} record${limit === 1 ? "" : "s"}. Upgrade to add more.`,
      reason: "record_limit_reached",
      entity,
      limit,
    },
  };
}

export interface RecordLimitConfig {
  readonly resolver: EntitlementResolver;
  /** Only `listPage` is used — to count existing records under the cap. */
  readonly store: Pick<EntityStore, "listPage">;
  readonly entity: string;
}

/**
 * Wraps a **create** handler with the full entitlement check: resolves the tenant's
 * entitlement once, applies the write-status policy (so a lapsed/past-due tenant is denied
 * before any count), then — when the plan sets `maxRecordsPerEntity` — bounded-counts the
 * entity's existing records and returns a 402 `record_limit_reached` if the cap is already
 * met. An unauthenticated request passes through (auth/RBAC own that case).
 */
export function withRecordLimit(handler: Handler, config: RecordLimitConfig): Handler {
  return async (input) => {
    const tenantId = input.principal?.tenantId ?? null;
    if (tenantId === null) return handler(input);
    const entitlement = await config.resolver.resolve(tenantId);
    const decision = evaluateEntitlement(entitlement, "write");
    if (!decision.allowed) return entitlementProblem(decision);
    const cap = entitlement?.maxRecordsPerEntity;
    if (entitlement !== null && typeof cap === "number" && cap >= 0) {
      // Read at most cap+1 rows: length >= cap ⟺ the tenant is already at/over the cap.
      const page = await config.store.listPage(tenantId, config.entity, {
        limit: cap + 1,
        cursor: null,
        sort: [],
        filters: [],
      });
      if (page.records.length >= cap) return recordLimitProblem(config.entity, cap);
    }
    return handler(input);
  };
}

/** In-memory `EntitlementResolver` over a tenant → entitlement map (tests / demos / dev). */
export class InMemoryEntitlementResolver implements EntitlementResolver {
  private readonly byTenant: Map<string, Entitlement>;

  constructor(entries?: Iterable<readonly [string, Entitlement]>) {
    this.byTenant = new Map(entries);
  }

  set(tenantId: string, entitlement: Entitlement): this {
    this.byTenant.set(tenantId, entitlement);
    return this;
  }

  async resolve(tenantId: string): Promise<Entitlement | null> {
    return this.byTenant.get(tenantId) ?? null;
  }
}
