/**
 * Module billing (ADR-0524, ADR-0525, ADR-0526): a company billed per module and user band through
 * Stripe, as the ERP half of the accepted subscription model.
 *
 * Four pieces live here, each behind an injectable Stripe client so a test needs no network:
 *
 *  - **the band reconciler** compares a company's active memberships with the cap of each ERP-counted
 *    line (ERP Core, the industry pack). Over a band, it moves the line up at once with proration and
 *    tells the company's administrators; under a band, the move waits for renewal. It never refuses a
 *    membership — the membership has already been written when it runs — and with no Stripe API key
 *    it calls nothing and reports what it would have done;
 *  - **the trial starter** creates the Stripe customer and a 30-day trial subscription when a sign-up
 *    is approved. Approval never waits on it: the step is recorded in `meta.billing_trial_starts`
 *    and retried until Stripe answers;
 *  - **the AI overage reporter** bills a company's AI use past its band's allowance, at cost plus
 *    20%, as a metered Stripe line, and the **ceiling resolver** turns the allowance into the hard
 *    monthly ceiling the AI budget enforces, so a runaway agent is stopped rather than billed without
 *    limit;
 *  - **the billing summary route** shows all of it on the console's billing page.
 *
 * Nothing in this module is reached unless `--module-billing` is passed.
 */
import type {
  AddSubscriptionItemInput,
  CreateCustomerInput,
  CreateMeterEventInput,
  CreateModuleSubscriptionInput,
  StripeCustomer,
  StripePriceSummary,
  StripeSubscription,
  UpdateSubscriptionItemPriceInput,
} from "@crossengin/billing-stripe";
import type { PathSegment, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { PgConnection, UnreadableRowReporter } from "@crossengin/kernel-pg";
import {
  AI_OVERAGE_MARKUP,
  AI_OVERAGE_METER_EVENT_NAME,
  entitlementAccess,
  graceEndsAt,
  type BillingModuleId,
  type ExtraGatewayRoute,
  type ModuleCatalog,
  type OpenApiRouteRefusal,
  type SubscriptionLine,
  type UserBandId,
} from "@crossengin/operate-runtime";
import {
  subscriptionLinesOf,
  subscriptionRowFromSubscription,
  type BillingSnapshot,
  type SubscriptionUpsertRow,
  type TrialStartRecord,
} from "@crossengin/operate-runtime-pg";

import {
  buildBillingBandDispatch,
  type BillingBandNoticeEvent,
  type NoticeRecorder,
} from "./automation-notices.js";
import type { IntervalHandle, IntervalScheduler } from "./jwks.js";
import type { TenantSource } from "./scheduler.js";

// ── The seams ─────────────────────────────────────────────────────────────────────────────────────

/** The slice of `StripeClient` module billing calls. Structural, so a test fake needs no network. */
export interface ModuleBillingStripe {
  listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]>;
  updateSubscriptionItemPrice(input: UpdateSubscriptionItemPriceInput): Promise<void>;
  retrieveSubscriptionWithPrices(id: string): Promise<StripeSubscription>;
  createCustomer(input: CreateCustomerInput): Promise<StripeCustomer>;
  searchCustomersByMetadata(key: string, value: string): Promise<readonly StripeCustomer[]>;
  createModuleSubscription(input: CreateModuleSubscriptionInput): Promise<StripeSubscription>;
  createMeterEvent(input: CreateMeterEventInput): Promise<void>;
  /** The trial joins a subscription the CRM made first (ADR-0527). */
  listSubscriptionsForCustomer(customerId: string): Promise<readonly StripeSubscription[]>;
  addSubscriptionItem(input: AddSubscriptionItemInput): Promise<void>;
  updateSubscriptionMetadata(
    id: string,
    metadata: Readonly<Record<string, string>>,
    idempotencyKey?: string,
  ): Promise<void>;
}

export interface BillingSnapshotSource {
  snapshot(tenantId: string): Promise<BillingSnapshot | null>;
}

export interface MembershipCounter {
  activeMemberships(tenantId: string): Promise<number>;
}

export interface SnapshotWriter {
  insert(row: SubscriptionUpsertRow): Promise<boolean>;
}

/** The Stripe customer metadata key naming the ERP tenant; the CRM will add its own beside it. */
export const ERP_TENANT_METADATA_KEY = "erp_tenant_id";

/**
 * The Pharma CRM's own key for the company on the customer and the subscription. Every CRM tenant id
 * is the ERP tenant id, so a customer the CRM made is found by it (ADR-0527).
 */
export const CRM_TENANT_METADATA_KEY = "crm_tenant_id";

/**
 * The subscription metadata keys that may name the company, in the order the trial checks them. A
 * subscription naming another company under any of them is not this company's.
 */
const SUBSCRIPTION_TENANT_KEYS = [
  "tenant_id",
  ERP_TENANT_METADATA_KEY,
  CRM_TENANT_METADATA_KEY,
] as const;

/** Statuses of a subscription the trial adds its lines to rather than creating a second one. */
export const JOINABLE_SUBSCRIPTION_STATUSES: readonly StripeSubscription["status"][] = [
  "trialing",
  "active",
  "past_due",
];

/** How long before renewal a band move down is made: it then changes only the next period's price. */
export const DOWNGRADE_LEAD_MS = 24 * 60 * 60 * 1000;

/** How often the reconciler, the trial retry and the overage reporter run. */
export const MODULE_BILLING_TICK_MS = 60 * 60 * 1000;

/** The trial retry looks for due steps this often; each step's own backoff decides when it is due. */
export const TRIAL_RETRY_TICK_MS = 60 * 1000;

/** A failed trial step waits this long, doubling per attempt up to `TRIAL_RETRY_MAX_MS`. */
export const TRIAL_RETRY_BASE_MS = 60 * 1000;
export const TRIAL_RETRY_MAX_MS = 60 * 60 * 1000;

/**
 * The default hard ceiling on a company's monthly AI use **past** its allowance, in US dollars
 * (ADR-0526). Equal to the largest band's allowance, so a runaway agent can at most double the
 * largest company's included AI and cannot run past this figure for anyone: on the smallest band it
 * is $210 a month in all, about 1.4 times that company's ERP Core price. A deployment changes it with
 * `--ai-overage-ceiling-usd`.
 */
export const DEFAULT_AI_OVERAGE_CEILING_USD = 200;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Lookup key → Stripe price id, read from Stripe once and kept for an hour. A miss re-reads, so a
 * price created after boot is found on its first use rather than an hour later.
 */
export class StripePriceDirectory {
  private cache: { readonly at: number; readonly byKey: ReadonlyMap<string, string> } | null = null;

  constructor(
    private readonly stripe: Pick<ModuleBillingStripe, "listPricesByLookupKeys">,
    private readonly keys: readonly string[],
    private readonly now: () => Date = () => new Date(),
    private readonly ttlMs = 60 * 60 * 1000,
  ) {}

  async priceIdFor(lookupKey: string): Promise<string | null> {
    const fresh = this.cache !== null && this.now().getTime() - this.cache.at < this.ttlMs;
    if (fresh && this.cache?.byKey.has(lookupKey) === true)
      return this.cache.byKey.get(lookupKey) ?? null;
    const all = [...new Set([...this.keys, lookupKey])];
    const prices = await this.stripe.listPricesByLookupKeys(all);
    const byKey = new Map<string, string>();
    for (const p of prices) if (p.lookupKey !== null && p.active) byKey.set(p.lookupKey, p.id);
    this.cache = { at: this.now().getTime(), byKey };
    return byKey.get(lookupKey) ?? null;
  }
}

/** Every lookup key the catalog's listed prices carry, for one read of Stripe. */
export function catalogLookupKeys(catalog: ModuleCatalog): readonly string[] {
  const keys: string[] = [];
  for (const m of catalog.modules) {
    for (const b of m.bands) {
      if (b.monthlyUsd === null) continue;
      keys.push(catalog.lookupKey(m.id, b.id, "month"), catalog.lookupKey(m.id, b.id, "year"));
    }
  }
  keys.push(catalog.aiOverageLookupKey("month"), catalog.aiOverageLookupKey("year"));
  return keys;
}

// ── The band reconciler ───────────────────────────────────────────────────────────────────────────

export const BAND_LINE_OUTCOMES = [
  "within_band",
  "moved_up",
  "move_up_not_configured",
  "move_up_failed",
  "needs_quote",
  "over_trial_cap",
  "lapsed_not_moved",
  "price_missing",
  "downgrade_waits",
  "moved_down",
  "move_down_failed",
] as const;
export type BandLineOutcome = (typeof BAND_LINE_OUTCOMES)[number];

export interface BandLineResult {
  readonly module: BillingModuleId;
  readonly itemId: string;
  readonly users: number;
  readonly band: UserBandId;
  /** The band the user count needs. */
  readonly target: UserBandId;
  readonly outcome: BandLineOutcome;
  readonly detail: string | null;
}

export type BandReconcileResult =
  | { readonly kind: "no_subscription"; readonly tenantId: string }
  | { readonly kind: "not_module_priced"; readonly tenantId: string }
  | {
      readonly kind: "reconciled";
      readonly tenantId: string;
      readonly users: number;
      readonly lines: readonly BandLineResult[];
    };

export interface BandReconcilerOptions {
  readonly catalog: ModuleCatalog;
  readonly snapshots: BillingSnapshotSource;
  readonly counter: MembershipCounter;
  /** Null when no Stripe API key is configured: nothing is called, and every move is reported. */
  readonly stripe: ModuleBillingStripe | null;
  readonly prices: StripePriceDirectory | null;
  readonly writer: SnapshotWriter;
  /** Null when no notification ledger exists: the administrators are not told, and the log says so. */
  readonly notices: NoticeRecorder | null;
  readonly now?: () => Date;
  readonly downgradeLeadMs?: number;
  /** Required: every line's outcome is reported, so a move nothing made is never silent. */
  readonly onResult: (result: BandReconcileResult) => void;
}

/** The statuses a band move is made in. A trial moves at conversion; a lapsed subscription owes money first. */
const MOVES_IN_STATUS = new Set(["active"]);

export class BandReconciler {
  private readonly inFlight = new Map<string, Promise<BandReconcileResult>>();
  private readonly rerun = new Set<string>();

  constructor(private readonly opts: BandReconcilerOptions) {}

  /**
   * Reconciles one company. Concurrent calls for the same company coalesce: a call arriving while one
   * runs schedules exactly one more pass after it, so an eleventh membership activated during a pass
   * is still counted.
   */
  async reconcile(tenantId: string): Promise<BandReconcileResult> {
    const running = this.inFlight.get(tenantId);
    if (running !== undefined) {
      this.rerun.add(tenantId);
      return running;
    }
    const pass = (async (): Promise<BandReconcileResult> => {
      try {
        let result = await this.pass(tenantId);
        while (this.rerun.delete(tenantId)) result = await this.pass(tenantId);
        return result;
      } finally {
        this.inFlight.delete(tenantId);
      }
    })();
    this.inFlight.set(tenantId, pass);
    return pass;
  }

  /** Fire-and-forget form for a membership write: never throws into the caller, reports instead. */
  trigger(tenantId: string, onError: (err: unknown) => void): void {
    this.reconcile(tenantId).catch(onError);
  }

  private now(): Date {
    return (this.opts.now ?? ((): Date => new Date()))();
  }

  private async pass(tenantId: string): Promise<BandReconcileResult> {
    const snap = await this.opts.snapshots.snapshot(tenantId);
    if (snap === null) {
      const r = { kind: "no_subscription", tenantId } as const;
      this.opts.onResult(r);
      return r;
    }
    const lines = (snap.entitlement.lines ?? []).filter(
      (l): l is SubscriptionLine & { module: BillingModuleId; band: UserBandId } =>
        l.kind === "module" &&
        l.module !== null &&
        l.band !== null &&
        this.opts.catalog.module(l.module)?.counts === "erp",
    );
    if (lines.length === 0) {
      const r = { kind: "not_module_priced", tenantId } as const;
      this.opts.onResult(r);
      return r;
    }
    const users = await this.opts.counter.activeMemberships(tenantId);
    const results: BandLineResult[] = [];
    let moved = false;
    for (const line of lines) {
      const result = await this.reconcileLine(tenantId, snap, line, users);
      if (result.outcome === "moved_up" || result.outcome === "moved_down") moved = true;
      results.push(result);
    }
    if (moved) await this.refreshSnapshot(snap);
    const r = { kind: "reconciled", tenantId, users, lines: results } as const;
    this.opts.onResult(r);
    return r;
  }

  private async reconcileLine(
    tenantId: string,
    snap: BillingSnapshot,
    line: SubscriptionLine & { module: BillingModuleId; band: UserBandId },
    users: number,
  ): Promise<BandLineResult> {
    const target = this.opts.catalog.bandForUsers(line.module, users);
    const base = { module: line.module, itemId: line.itemId, users, band: line.band, target };
    const result = (outcome: BandLineOutcome, detail: string | null = null): BandLineResult => ({
      ...base,
      outcome,
      detail,
    });
    // A quoted line is the quote's: nothing here can move a company onto or off one.
    if (line.band === "quoted") return result("within_band");
    const cap = line.maxUsers;
    const over = cap !== null && users > cap;
    const status = snap.entitlement.status;

    if (over) {
      if (target === "quoted") {
        await this.notify(tenantId, { event: "needs_quote", line, toBand: "quoted", users });
        return result("needs_quote");
      }
      if (status === "trialing") {
        await this.notify(tenantId, { event: "over_trial_cap", line, toBand: target, users });
        return result("over_trial_cap");
      }
      if (!MOVES_IN_STATUS.has(status)) return result("lapsed_not_moved", `status ${status}`);
      if (this.opts.stripe === null || this.opts.prices === null)
        return result("move_up_not_configured");
      const interval = line.interval ?? "month";
      const priceId = await this.opts.prices.priceIdFor(
        this.opts.catalog.lookupKey(line.module, target, interval),
      );
      if (priceId === null)
        return result("price_missing", this.opts.catalog.lookupKey(line.module, target, interval));
      try {
        // `always_invoice`: the move takes effect now and the prorated difference is invoiced now —
        // on an annual line, `create_prorations` would leave it to the next renewal, a year away.
        await this.opts.stripe.updateSubscriptionItemPrice({
          itemId: line.itemId,
          priceId,
          prorationBehavior: "always_invoice",
          idempotencyKey: `crossengin-band-up-${line.itemId}-${target}`,
        });
      } catch (err) {
        return result("move_up_failed", errText(err));
      }
      await this.notify(tenantId, { event: "moved_up", line, toBand: target, users });
      return result("moved_up");
    }

    if (this.opts.catalog.bandIsAbove(line.band, target)) {
      // Under the band: the move waits for renewal, because the period has been paid at this band.
      // Made in the last day before renewal with no proration, so it changes only the next period.
      const periodEnd = line.currentPeriodEnd ?? snap.entitlement.currentPeriodEnd ?? null;
      const lead = this.opts.downgradeLeadMs ?? DOWNGRADE_LEAD_MS;
      const due =
        periodEnd !== null &&
        Date.parse(periodEnd) - this.now().getTime() <= lead &&
        MOVES_IN_STATUS.has(status);
      if (!due || this.opts.stripe === null || this.opts.prices === null) {
        return result("downgrade_waits", periodEnd === null ? null : `renewal ${periodEnd}`);
      }
      const interval = line.interval ?? "month";
      const priceId = await this.opts.prices.priceIdFor(
        this.opts.catalog.lookupKey(line.module, target, interval),
      );
      if (priceId === null)
        return result("price_missing", this.opts.catalog.lookupKey(line.module, target, interval));
      try {
        await this.opts.stripe.updateSubscriptionItemPrice({
          itemId: line.itemId,
          priceId,
          prorationBehavior: "none",
          idempotencyKey: `crossengin-band-down-${line.itemId}-${target}-${periodEnd ?? "none"}`,
        });
      } catch (err) {
        return result("move_down_failed", errText(err));
      }
      return result("moved_down");
    }
    return result("within_band");
  }

  /** Reads the subscription back after a move, so the next reconciliation counts against the new band. */
  private async refreshSnapshot(snap: BillingSnapshot): Promise<void> {
    if (this.opts.stripe === null || snap.stripeSubscriptionId === null) return;
    const sub = await this.opts.stripe.retrieveSubscriptionWithPrices(snap.stripeSubscriptionId);
    const row = subscriptionRowFromSubscription(sub, this.now(), {
      moduleCatalog: this.opts.catalog,
    });
    if (row !== null) await this.opts.writer.insert(row);
  }

  private async notify(
    tenantId: string,
    n: {
      readonly event: BillingBandNoticeEvent;
      readonly line: SubscriptionLine & { module: BillingModuleId; band: UserBandId };
      readonly toBand: UserBandId;
      readonly users: number;
    },
  ): Promise<void> {
    if (this.opts.notices === null) return;
    await this.opts.notices.record(
      buildBillingBandDispatch(
        tenantId,
        {
          event: n.event,
          module: n.line.module,
          itemId: n.line.itemId,
          fromBand: n.line.band,
          toBand: n.toBand,
          users: n.users,
        },
        this.now().toISOString(),
      ),
    );
  }
}

/** One log line per reconciled company that is not simply within its band. Null when there is nothing to say. */
export function formatBandResult(r: BandReconcileResult): string | null {
  if (r.kind !== "reconciled") return null;
  const notable = r.lines.filter((l) => l.outcome !== "within_band");
  if (notable.length === 0) return null;
  const parts = notable.map(
    (l) =>
      `${l.module} ${l.band}→${l.target}: ${l.outcome}` +
      (l.detail !== null ? ` (${l.detail})` : ""),
  );
  return `tenant ${r.tenantId}, ${r.users.toString()} active user(s): ${parts.join("; ")}`;
}

/** The outcomes an operator must act on; logged at warning rather than info. */
export const BAND_OUTCOME_NEEDS_OPERATOR: Readonly<Record<BandLineOutcome, boolean>> =
  Object.freeze({
    within_band: false,
    moved_up: false,
    move_up_not_configured: true,
    move_up_failed: true,
    needs_quote: true,
    over_trial_cap: false,
    lapsed_not_moved: false,
    price_missing: true,
    downgrade_waits: false,
    moved_down: false,
    move_down_failed: true,
  });

// ── The trial starter ─────────────────────────────────────────────────────────────────────────────

export interface TrialStore {
  enqueue(input: {
    readonly erpTenantId: string;
    readonly contactUserId: string;
  }): Promise<boolean>;
  get(erpTenantId: string): Promise<TrialStartRecord | null>;
  due(
    now: Date,
    limit: number,
    onUnreadable: UnreadableRowReporter,
  ): Promise<readonly TrialStartRecord[]>;
  unstartedCount(): Promise<number>;
  markCustomerCreated(erpTenantId: string, stripeCustomerId: string): Promise<void>;
  markStarted(
    erpTenantId: string,
    stripeCustomerId: string,
    stripeSubscriptionId: string,
  ): Promise<void>;
  markFailed(erpTenantId: string, error: string, nextAttemptAt: Date): Promise<void>;
}

/** The company's name and its first administrator's address, read when a step runs rather than stored. */
export interface TrialIdentitySource {
  identity(
    erpTenantId: string,
    contactUserId: string,
  ): Promise<{ readonly companyName: string; readonly email: string } | null>;
}

export type TrialStartAnswer =
  /** Stripe is not configured: nothing was recorded or called. */
  | { readonly outcome: "not_configured" }
  | {
      readonly outcome: "started";
      readonly trialEnd: string | null;
      /**
       * True when ERP Core was added to a live subscription the company already had (the CRM's, made
       * first) rather than a new trial subscription being created (ADR-0527).
       */
      readonly joined?: boolean;
    }
  /** Recorded and not yet started; the retry carries it on. */
  | { readonly outcome: "pending"; readonly reason: string; readonly nextAttemptAt: string }
  /** The record itself could not be written: the approval stands and the trial must be started by hand. */
  | { readonly outcome: "unrecorded"; readonly reason: string };

export interface TrialStarterOptions {
  readonly catalog: ModuleCatalog;
  readonly stripe: ModuleBillingStripe | null;
  readonly prices: StripePriceDirectory | null;
  readonly trials: TrialStore;
  readonly identities: TrialIdentitySource;
  readonly writer: SnapshotWriter;
  readonly now?: () => Date;
  /** Required: a trial step that failed is said every time, so a company left with no trial is visible. */
  readonly onStep: (event: {
    readonly tenantId: string;
    readonly outcome: TrialStartAnswer["outcome"];
    readonly detail: string | null;
  }) => void;
  readonly onUnreadable: UnreadableRowReporter;
}

export function trialBackoffMs(attemptsSoFar: number): number {
  return Math.min(TRIAL_RETRY_MAX_MS, TRIAL_RETRY_BASE_MS * 2 ** Math.min(attemptsSoFar, 16));
}

export class TrialStarter {
  private readonly busy = new Set<string>();

  constructor(private readonly opts: TrialStarterOptions) {}

  private now(): Date {
    return (this.opts.now ?? ((): Date => new Date()))();
  }

  /**
   * Called once a sign-up's approval has committed. Never throws: the approval has happened whatever
   * Stripe does, and an answer here only says how far the trial got.
   */
  async start(input: {
    readonly tenantId: string;
    readonly userId: string;
  }): Promise<TrialStartAnswer> {
    if (this.opts.stripe === null || this.opts.prices === null) {
      const a = { outcome: "not_configured" } as const;
      this.opts.onStep({ tenantId: input.tenantId, outcome: a.outcome, detail: null });
      return a;
    }
    try {
      await this.opts.trials.enqueue({ erpTenantId: input.tenantId, contactUserId: input.userId });
    } catch (err) {
      const a = { outcome: "unrecorded", reason: errText(err) } as const;
      this.opts.onStep({ tenantId: input.tenantId, outcome: a.outcome, detail: a.reason });
      return a;
    }
    let record: TrialStartRecord | null;
    try {
      record = await this.opts.trials.get(input.tenantId);
    } catch (err) {
      return { outcome: "pending", reason: errText(err), nextAttemptAt: this.now().toISOString() };
    }
    if (record === null)
      return {
        outcome: "pending",
        reason: "the trial record could not be read back",
        nextAttemptAt: this.now().toISOString(),
      };
    return this.attempt(record);
  }

  /** One pass of the retry over every due step. */
  async retryDue(limit = 50): Promise<readonly TrialStartAnswer[]> {
    if (this.opts.stripe === null) return [];
    const due = await this.opts.trials.due(this.now(), limit, this.opts.onUnreadable);
    const out: TrialStartAnswer[] = [];
    for (const record of due) out.push(await this.attempt(record));
    return out;
  }

  private async attempt(record: TrialStartRecord): Promise<TrialStartAnswer> {
    const tenantId = record.erpTenantId;
    if (record.status === "started") return { outcome: "started", trialEnd: null };
    if (this.busy.has(tenantId)) {
      return {
        outcome: "pending",
        reason: "a start for this company is already in flight",
        nextAttemptAt: record.nextAttemptAt,
      };
    }
    this.busy.add(tenantId);
    try {
      const answer = await this.run(record);
      this.opts.onStep({
        tenantId,
        outcome: answer.outcome,
        detail:
          answer.outcome === "pending"
            ? answer.reason
            : answer.outcome === "started"
              ? answer.trialEnd
              : null,
      });
      return answer;
    } finally {
      this.busy.delete(tenantId);
    }
  }

  private async run(record: TrialStartRecord): Promise<TrialStartAnswer> {
    const stripe = this.opts.stripe;
    const prices = this.opts.prices;
    if (stripe === null || prices === null) return { outcome: "not_configured" };
    const tenantId = record.erpTenantId;
    try {
      let customerId = record.stripeCustomerId;
      if (customerId === null) {
        // Look before creating, on every attempt (ADR-0527): an earlier attempt may have created the
        // customer and lost the answer, and the Pharma CRM may have made the company's customer first.
        // The CRM writes `crm_tenant_id` (and `erp_tenant_id`) on it; every CRM tenant id is the ERP's.
        customerId = await this.findCustomer(stripe, tenantId);
        if (customerId === null) {
          const who = await this.opts.identities.identity(tenantId, record.contactUserId);
          if (who === null)
            throw new Error("the company or its first administrator could not be read");
          const customer = await stripe.createCustomer({
            email: who.email,
            name: who.companyName,
            metadata: { [ERP_TENANT_METADATA_KEY]: tenantId },
            idempotencyKey: `crossengin-trial-customer-${tenantId}`,
          });
          customerId = customer.id;
        }
        await this.opts.trials.markCustomerCreated(tenantId, customerId);
      }
      // One subscription per company: a live one (the CRM's trial, say) gets the ERP's lines added.
      const live = await this.liveSubscription(stripe, customerId, tenantId);
      if (live !== null) return await this.join(stripe, prices, record, customerId, live);
      const { trial } = this.opts.catalog;
      const corePrice = await prices.priceIdFor(
        this.opts.catalog.lookupKey(trial.module, trial.band, "month"),
      );
      if (corePrice === null) {
        throw new Error(
          `no active Stripe price carries ${this.opts.catalog.lookupKey(trial.module, trial.band, "month")}; run 'operate-server stripe-catalog'`,
        );
      }
      const aiPrice = await prices.priceIdFor(this.opts.catalog.aiOverageLookupKey("month"));
      const sub = await stripe.createModuleSubscription({
        customerId,
        lines: [
          { priceId: corePrice },
          ...(aiPrice !== null ? [{ priceId: aiPrice, metered: true }] : []),
        ],
        trialPeriodDays: trial.days,
        // No card is asked for, so a trial that ends with none is canceled — which starts the
        // read-only grace rather than leaving an unpaid invoice open.
        trialEndWithoutPaymentMethod: "cancel",
        metadata: { tenant_id: tenantId, [ERP_TENANT_METADATA_KEY]: tenantId },
        idempotencyKey: `crossengin-trial-subscription-${tenantId}`,
      });
      const row = subscriptionRowFromSubscription(sub, this.now(), {
        moduleCatalog: this.opts.catalog,
      });
      if (row !== null) await this.opts.writer.insert(row);
      await this.opts.trials.markStarted(tenantId, customerId, sub.id);
      return { outcome: "started", trialEnd: row?.trialEnd ?? null };
    } catch (err) {
      const reason = errText(err);
      const next = new Date(this.now().getTime() + trialBackoffMs(record.attempts));
      try {
        await this.opts.trials.markFailed(tenantId, reason, next);
      } catch (writeErr) {
        return {
          outcome: "pending",
          reason: `${reason}; and the failure could not be recorded: ${errText(writeErr)}`,
          nextAttemptAt: next.toISOString(),
        };
      }
      return { outcome: "pending", reason, nextAttemptAt: next.toISOString() };
    }
  }

  /** The company's customer by `erp_tenant_id`, then by the CRM's `crm_tenant_id`; null when neither finds one. */
  private async findCustomer(
    stripe: ModuleBillingStripe,
    tenantId: string,
  ): Promise<string | null> {
    for (const key of [ERP_TENANT_METADATA_KEY, CRM_TENANT_METADATA_KEY]) {
      const found = await stripe.searchCustomersByMetadata(key, tenantId);
      if (found[0] !== undefined) return found[0].id;
    }
    return null;
  }

  /**
   * The customer's live subscription to join, preferring one whose metadata names this company. One
   * naming **another** company under any key is never joined: it is that company's.
   */
  private async liveSubscription(
    stripe: ModuleBillingStripe,
    customerId: string,
    tenantId: string,
  ): Promise<StripeSubscription | null> {
    const subs = (await stripe.listSubscriptionsForCustomer(customerId)).filter(
      (s) =>
        JOINABLE_SUBSCRIPTION_STATUSES.includes(s.status) &&
        SUBSCRIPTION_TENANT_KEYS.every(
          (k) => s.metadata[k] === undefined || s.metadata[k] === tenantId,
        ),
    );
    const named = subs.find((s) =>
      SUBSCRIPTION_TENANT_KEYS.some((k) => s.metadata[k] === tenantId),
    );
    return named ?? subs[0] ?? null;
  }

  /**
   * Adds the trial's lines (ERP Core at the trial band, and the AI metered line) to a live subscription
   * that lacks them, at the subscription's own interval, since Stripe refuses mixing intervals. Stripe
   * cannot trial one item of an existing subscription, so the line is added with no proration on a
   * trialing or monthly one — free until that subscription's own renewal — and prorated now on an annual
   * active one. Idempotent: a line already there is not added again, and each add carries a key.
   */
  private async join(
    stripe: ModuleBillingStripe,
    prices: StripePriceDirectory,
    record: TrialStartRecord,
    customerId: string,
    sub: StripeSubscription,
  ): Promise<TrialStartAnswer> {
    const tenantId = record.erpTenantId;
    const { trial } = this.opts.catalog;
    const lines = subscriptionLinesOf(sub, this.opts.catalog);
    const interval =
      sub.items.map((i) => i.recurringInterval).find((v) => v === "month" || v === "year") ??
      "month";
    const proration = sub.status === "trialing" || interval === "month" ? "none" : "always_invoice";
    if (!lines.some((l) => l.kind === "module" && l.module === trial.module)) {
      const key = this.opts.catalog.lookupKey(trial.module, trial.band, interval);
      const corePrice = await prices.priceIdFor(key);
      if (corePrice === null)
        throw new Error(
          `no active Stripe price carries ${key}; run 'operate-server stripe-catalog'`,
        );
      await stripe.addSubscriptionItem({
        subscriptionId: sub.id,
        priceId: corePrice,
        prorationBehavior: proration,
        idempotencyKey: `crossengin-trial-item-${tenantId}-${trial.module}`,
      });
    }
    if (!lines.some((l) => l.kind === "ai_overage")) {
      const aiPrice = await prices.priceIdFor(this.opts.catalog.aiOverageLookupKey(interval));
      if (aiPrice !== null) {
        await stripe.addSubscriptionItem({
          subscriptionId: sub.id,
          priceId: aiPrice,
          metered: true,
          prorationBehavior: "none",
          idempotencyKey: `crossengin-trial-item-${tenantId}-ai_overage`,
        });
      }
    }
    // The ERP's webhook attributes by these keys; set only the ones missing, never one naming another.
    const missing = (["tenant_id", ERP_TENANT_METADATA_KEY] as const).filter(
      (k) => sub.metadata[k] === undefined,
    );
    if (missing.length > 0) {
      await stripe.updateSubscriptionMetadata(
        sub.id,
        Object.fromEntries(missing.map((k) => [k, tenantId])),
        `crossengin-trial-metadata-${tenantId}`,
      );
    }
    const after = await stripe.retrieveSubscriptionWithPrices(sub.id);
    const row = subscriptionRowFromSubscription(after, this.now(), {
      moduleCatalog: this.opts.catalog,
    });
    if (row !== null) await this.opts.writer.insert(row);
    await this.opts.trials.markStarted(tenantId, customerId, sub.id);
    return { outcome: "started", trialEnd: row?.trialEnd ?? null, joined: true };
  }
}

/** Reads the company's name and the contact's address from the platform-wide tables. */
export class PostgresTrialIdentitySource implements TrialIdentitySource {
  private readonly schema: string;

  // An options object rather than a parameter default: the workspace SQL scanner resolves
  // `options.schema ?? "meta"` and cannot resolve a default, which would leave both reads below
  // compared against nothing (CLAUDE.md, ADR-0358).
  constructor(
    private readonly conn: PgConnection,
    options: { readonly schema?: string } = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!/^[a-z_][a-z0-9_]*$/.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.schema = schema;
  }

  async identity(
    erpTenantId: string,
    contactUserId: string,
  ): Promise<{ readonly companyName: string; readonly email: string } | null> {
    const tenant = await this.conn.query<{ name: unknown }>(
      `SELECT name FROM ${this.schema}.tenants WHERE id = $1::uuid`,
      [erpTenantId],
    );
    const user = await this.conn.query<{ email: unknown }>(
      `SELECT email FROM ${this.schema}.users WHERE id = $1::uuid`,
      [contactUserId],
    );
    const name = tenant.rows[0]?.name;
    const email = user.rows[0]?.email;
    return typeof name === "string" && typeof email === "string"
      ? { companyName: name, email }
      : null;
  }
}

// ── AI allowance, ceiling and overage ─────────────────────────────────────────────────────────────

export interface AiBillingTerms {
  /** The month's included AI in US dollars; 0 for a bring-your-own-key company. */
  readonly allowanceUsd: number;
  /** The hard ceiling the AI budget enforces, or null to leave the deployment's own in place. */
  readonly ceilingUsd: number | null;
  /** Whether use past the allowance is billed. */
  readonly billsOverage: boolean;
  readonly reason: "module_billed" | "trial" | "byok" | "no_erp_line" | "no_subscription";
}

/**
 * What a company's AI is: its allowance by ERP Core band, the ceiling, and whether overage is billed.
 * A trial has no card, so it gets its allowance and no overage; a bring-your-own-key company gets no
 * allowance and pays no AI charges, and the deployment's own ceiling bounds it (ADR-0526).
 */
export function aiBillingTerms(
  catalog: ModuleCatalog,
  snapshot: BillingSnapshot | null,
  overageCeilingUsd: number,
): AiBillingTerms {
  if (snapshot === null)
    return { allowanceUsd: 0, ceilingUsd: null, billsOverage: false, reason: "no_subscription" };
  const ent = snapshot.entitlement;
  if (ent.aiByok === true)
    return { allowanceUsd: 0, ceilingUsd: null, billsOverage: false, reason: "byok" };
  const core = (ent.lines ?? []).find((l) => l.kind === "module" && l.module === "erp_core");
  if (core === undefined || core.band === null) {
    return { allowanceUsd: 0, ceilingUsd: null, billsOverage: false, reason: "no_erp_line" };
  }
  const allowanceUsd = catalog.aiAllowanceUsd(core.band);
  if (ent.status === "trialing")
    return { allowanceUsd, ceilingUsd: allowanceUsd, billsOverage: false, reason: "trial" };
  return {
    allowanceUsd,
    ceilingUsd: allowanceUsd + overageCeilingUsd,
    billsOverage: true,
    reason: "module_billed",
  };
}

/** Cents of charge for a month's use past the allowance: cost plus 20%, rounded down. */
export function aiOverageCents(usedUsd: number, allowanceUsd: number): number {
  const over = Math.max(0, usedUsd - allowanceUsd);
  // Integer micro-cents first, so 0.1 + 0.2 style drift cannot round a whole cent up.
  return Math.floor((Math.round(over * 1_000_000) * (1 + AI_OVERAGE_MARKUP)) / 10_000);
}

/** Per-tenant ceiling lookups for the AI budget, cached briefly because the budget asks on every call. */
export class AiCeilingResolver {
  private readonly cache = new Map<
    string,
    { readonly at: number; readonly value: number | null }
  >();

  constructor(
    private readonly catalog: ModuleCatalog,
    private readonly snapshots: BillingSnapshotSource,
    private readonly overageCeilingUsd: number,
    private readonly ttlMs = 30_000,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async limitFor(tenantId: string): Promise<number | null> {
    const hit = this.cache.get(tenantId);
    const t = this.now().getTime();
    if (hit !== undefined && t - hit.at < this.ttlMs) return hit.value;
    const terms = aiBillingTerms(
      this.catalog,
      await this.snapshots.snapshot(tenantId),
      this.overageCeilingUsd,
    );
    this.cache.set(tenantId, { at: t, value: terms.ceilingUsd });
    return terms.ceilingUsd;
  }

  forget(tenantId: string): void {
    this.cache.delete(tenantId);
  }
}

export interface OverageLedger {
  state(
    tenantId: string,
    periodKey: string,
  ): Promise<{ readonly dollarsUsed: number; readonly overageBilledCents: number }>;
  recordBilled(tenantId: string, periodKey: string, cents: number): Promise<void>;
}

export type OverageReport =
  | {
      readonly tenantId: string;
      readonly outcome: "not_billed";
      readonly reason: AiBillingTerms["reason"];
    }
  | {
      readonly tenantId: string;
      readonly outcome: "within_allowance";
      readonly usedUsd: number;
      readonly allowanceUsd: number;
    }
  | {
      readonly tenantId: string;
      readonly outcome: "already_reported";
      readonly billedCents: number;
    }
  | { readonly tenantId: string; readonly outcome: "not_configured"; readonly owedCents: number }
  | {
      readonly tenantId: string;
      readonly outcome: "reported";
      readonly deltaCents: number;
      readonly billedCents: number;
    }
  | { readonly tenantId: string; readonly outcome: "failed"; readonly reason: string };

export interface AiOverageReporterOptions {
  readonly catalog: ModuleCatalog;
  readonly snapshots: BillingSnapshotSource;
  readonly ledger: OverageLedger;
  readonly stripe: Pick<ModuleBillingStripe, "createMeterEvent"> | null;
  readonly overageCeilingUsd: number;
  readonly periodKeyFor: (date: Date) => string;
  readonly now?: () => Date;
}

/**
 * Reports a company's AI use past its allowance to Stripe as metered usage, in cents of charge. Only
 * the difference since the last report is sent, and the meter event's identifier is the month's new
 * total, so a retry after Stripe accepted a report this process did not hear back about is counted
 * once by Stripe and moves the ledger's figure forward only (`GREATEST`).
 */
export class AiOverageReporter {
  constructor(private readonly opts: AiOverageReporterOptions) {}

  async report(tenantId: string): Promise<OverageReport> {
    const now = (this.opts.now ?? ((): Date => new Date()))();
    try {
      const snap = await this.opts.snapshots.snapshot(tenantId);
      const terms = aiBillingTerms(this.opts.catalog, snap, this.opts.overageCeilingUsd);
      if (!terms.billsOverage || snap === null)
        return { tenantId, outcome: "not_billed", reason: terms.reason };
      const period = this.opts.periodKeyFor(now);
      const state = await this.opts.ledger.state(tenantId, period);
      const owed = aiOverageCents(state.dollarsUsed, terms.allowanceUsd);
      if (owed === 0)
        return {
          tenantId,
          outcome: "within_allowance",
          usedUsd: state.dollarsUsed,
          allowanceUsd: terms.allowanceUsd,
        };
      const delta = owed - state.overageBilledCents;
      if (delta <= 0)
        return { tenantId, outcome: "already_reported", billedCents: state.overageBilledCents };
      if (this.opts.stripe === null || snap.stripeCustomerId === null)
        return { tenantId, outcome: "not_configured", owedCents: delta };
      await this.opts.stripe.createMeterEvent({
        eventName: AI_OVERAGE_METER_EVENT_NAME,
        customerId: snap.stripeCustomerId,
        value: delta,
        identifier: `crossengin-ai-overage-${tenantId}-${period}-${owed.toString()}`,
        timestamp: Math.floor(now.getTime() / 1000),
      });
      await this.opts.ledger.recordBilled(tenantId, period, owed);
      return { tenantId, outcome: "reported", deltaCents: delta, billedCents: owed };
    } catch (err) {
      return { tenantId, outcome: "failed", reason: errText(err) };
    }
  }
}

// ── The periodic pass ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_SCHEDULER: IntervalScheduler = {
  setInterval(handler, ms) {
    const h = setInterval(handler, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

export interface ModuleBillingSchedulerOptions {
  readonly tenants: TenantSource;
  readonly reconciler: BandReconciler;
  readonly overage: AiOverageReporter;
  readonly trials: TrialStarter;
  readonly scheduler?: IntervalScheduler;
  readonly tickMs?: number;
  readonly trialTickMs?: number;
  readonly onOverage: (report: OverageReport) => void;
  readonly onError: (err: unknown, where: string) => void;
  /**
   * The company's industry pack, reconciled with its stored subscription on the same hourly pass
   * (ADR-0527): a cancellation's grace ends with no event to say so, and a pack change refused or
   * raced at webhook time is retried here. Read late, because the pack seam is built after module
   * billing; `null` where packs are not sold per company.
   */
  readonly packs?: () => { reconcile(tenantId: string): Promise<unknown> } | null;
}

/**
 * The hourly reconciliation (bands and AI overage, every company) and the minute-by-minute trial
 * retry. Run once at start, so a deployment that switched module billing on reconciles at boot.
 */
export class ModuleBillingScheduler {
  private handles: IntervalHandle[] = [];
  private running = false;

  constructor(private readonly opts: ModuleBillingSchedulerOptions) {}

  start(): void {
    if (this.handles.length > 0) return;
    const s = this.opts.scheduler ?? DEFAULT_SCHEDULER;
    void this.tick();
    void this.retryTrials();
    this.handles.push(
      s.setInterval(() => void this.tick(), this.opts.tickMs ?? MODULE_BILLING_TICK_MS),
    );
    this.handles.push(
      s.setInterval(() => void this.retryTrials(), this.opts.trialTickMs ?? TRIAL_RETRY_TICK_MS),
    );
  }

  stop(): void {
    const s = this.opts.scheduler ?? DEFAULT_SCHEDULER;
    for (const h of this.handles) s.clearInterval(h);
    this.handles = [];
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let tenantIds: readonly string[];
      try {
        tenantIds = await this.opts.tenants.activeTenantIds();
      } catch (err) {
        this.opts.onError(err, "tenants");
        return;
      }
      for (const tenantId of tenantIds) {
        try {
          await this.opts.reconciler.reconcile(tenantId);
        } catch (err) {
          this.opts.onError(err, `bands for tenant ${tenantId}`);
        }
        this.opts.onOverage(await this.opts.overage.report(tenantId));
        const packs = this.opts.packs?.() ?? null;
        if (packs !== null) {
          try {
            await packs.reconcile(tenantId);
          } catch (err) {
            this.opts.onError(err, `industry pack for tenant ${tenantId}`);
          }
        }
      }
    } finally {
      this.running = false;
    }
  }

  async retryTrials(): Promise<void> {
    try {
      await this.opts.trials.retryDue();
    } catch (err) {
      this.opts.onError(err, "trial retry");
    }
  }
}

// ── The boot line ─────────────────────────────────────────────────────────────────────────────────

export interface ModuleBillingSurveyInput {
  readonly enabled: boolean;
  readonly stripeApiKey: boolean;
  readonly webhook: boolean;
  readonly notices: boolean;
  readonly overageCeilingUsd: number;
  /** Companies whose trial has not started yet, or null when not counted. */
  readonly unstartedTrials: number | null;
}

/** The `[billing]` line, said either way. Names no secret and no tenant. */
export function formatModuleBillingSurvey(input: ModuleBillingSurveyInput): {
  readonly level: "info" | "warn";
  readonly line: string;
} {
  if (!input.enabled) {
    return {
      level: "info",
      line:
        "[billing] module billing: off (no --module-billing) — no band is counted or moved, no trial is started on" +
        " approval, and AI use is bounded by --ai-max-usd-per-month alone",
    };
  }
  const parts: string[] = ["[billing] module billing: ON"];
  if (input.stripeApiKey) {
    parts.push(
      "an 11th active membership over a band moves the line up at once, prorated, and a move down waits for renewal;" +
        " an approved sign-up starts a 30-day ERP Core trial",
    );
  } else {
    parts.push(
      "no Stripe API key (STRIPE_API_KEY), so no band is moved and no trial is started: each is reported here instead",
    );
  }
  parts.push(
    input.webhook
      ? "the Stripe webhook records every module line"
      : "no Stripe webhook secret, so changes made in Stripe never reach this deployment",
  );
  parts.push(
    `AI past a band's allowance is billed at cost plus 20%, up to $${input.overageCeilingUsd.toString()} a month past it (--ai-overage-ceiling-usd)`,
  );
  if (!input.notices)
    parts.push("no notification ledger, so administrators are not told of a band move");
  if (input.unstartedTrials !== null && input.unstartedTrials > 0) {
    parts.push(
      `${input.unstartedTrials.toString()} approved compan(ies) still have no trial; the retry carries them on`,
    );
  }
  const level =
    !input.stripeApiKey || !input.webhook || (input.unstartedTrials ?? 0) > 0 ? "warn" : "info";
  return { level, line: parts.join("; ") };
}

// ── The billing summary route ─────────────────────────────────────────────────────────────────────

export const BILLING_SUMMARY_OPERATION = "meta.billing.summary";

export const BILLING_SUMMARY_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "503",
    code: "billing_unavailable",
    sentence:
      "The workspace's subscription or user count could not be read; nothing is shown rather than a guess.",
  },
];

export interface BillingSummaryContext {
  readonly catalog: ModuleCatalog;
  readonly snapshots: BillingSnapshotSource;
  readonly counter: MembershipCounter;
  readonly ledger: OverageLedger;
  readonly trials: Pick<TrialStore, "get"> | null;
  readonly overageCeilingUsd: number;
  readonly periodKeyFor: (date: Date) => string;
  readonly now?: () => Date;
  readonly onError: (err: unknown, tenantId: string) => void;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/**
 * `GET /v1/meta/billing` — the caller's own company: its module lines with each band's cap, the ERP
 * user count against them, the status, the access the read-only grace leaves, the trial's end and
 * the month's AI use against the allowance. Any principal of the workspace may read it, as the
 * entitlement route; it is not gated on the subscription, so a lapsed company can still see why.
 */
export function buildBillingSummaryHandler(ctx: BillingSummaryContext): Handler {
  return async ({ principal }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "the credential names no workspace" });
    const now = (ctx.now ?? ((): Date => new Date()))();
    try {
      const snap = await ctx.snapshots.snapshot(tenantId);
      const users = await ctx.counter.activeMemberships(tenantId);
      const terms = aiBillingTerms(ctx.catalog, snap, ctx.overageCeilingUsd);
      const ai = await ctx.ledger.state(tenantId, ctx.periodKeyFor(now));
      const trial = ctx.trials === null ? null : await ctx.trials.get(tenantId);
      const ent = snap?.entitlement ?? null;
      const modules = (ent?.lines ?? [])
        .filter((l) => l.kind === "module" && l.module !== null)
        .map((l) => {
          const m = ctx.catalog.module(l.module as BillingModuleId);
          return {
            module: l.module,
            name: m?.name ?? l.module,
            band: l.band,
            interval: l.interval,
            maxUsers: l.maxUsers,
            countedHere: m?.counts === "erp",
            users: m?.counts === "erp" ? users : null,
            overBand: m?.counts === "erp" && l.maxUsers !== null && users > l.maxUsers,
            currentPeriodEnd: l.currentPeriodEnd,
            // The pack an industry-pack line sells (ADR-0527); null on every other line.
            pack: l.module === "erp_industry_pack" ? (l.pack ?? null) : null,
          };
        });
      return json(200, {
        status: ent?.status ?? null,
        access: entitlementAccess(ent, now),
        lapsedAt: ent?.lapsedAt ?? null,
        graceEndsAt: ent === null ? null : graceEndsAt(ent),
        trialEnd: ent?.trialEnd ?? null,
        currentPeriodEnd: ent?.currentPeriodEnd ?? null,
        modulePriced: modules.length > 0,
        modules,
        activeUsers: users,
        ai: {
          byok: ent?.aiByok === true,
          allowanceUsd: terms.allowanceUsd,
          usedUsd: Math.round(ai.dollarsUsed * 100) / 100,
          overageBilledUsd: ai.overageBilledCents / 100,
          ceilingUsd: terms.ceilingUsd,
          billsOverage: terms.billsOverage,
          markup: AI_OVERAGE_MARKUP,
        },
        trialStart:
          trial === null
            ? null
            : {
                status: trial.status,
                attempts: trial.attempts,
                lastError: trial.lastError,
                nextAttemptAt: trial.nextAttemptAt,
              },
      });
    } catch (err) {
      ctx.onError(err, tenantId);
      return json(503, {
        error: "billing_unavailable",
        detail: "the subscription or the user count could not be read",
      });
    }
  };
}

const BILLING_SUMMARY_SEGMENTS: PathSegment[] = [
  { kind: "literal", value: "v1" },
  { kind: "literal", value: "meta" },
  { kind: "literal", value: "billing" },
];

const BILLING_SUMMARY_ROUTE: RouteDefinition = {
  id: "rt_meta_billing_summary",
  operationId: BILLING_SUMMARY_OPERATION,
  method: "GET",
  pathSegments: BILLING_SUMMARY_SEGMENTS,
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

export function buildBillingSummaryRoute(ctx: BillingSummaryContext): ExtraGatewayRoute {
  return {
    route: BILLING_SUMMARY_ROUTE,
    handler: buildBillingSummaryHandler(ctx),
    refusals: BILLING_SUMMARY_REFUSALS,
  };
}
