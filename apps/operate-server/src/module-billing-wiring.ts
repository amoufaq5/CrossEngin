/**
 * The Postgres and Stripe wiring of module billing (ADR-0524 – ADR-0526), in one place so `node.ts`
 * holds one call rather than a dozen constructors. Everything here is built only under
 * `--module-billing` over a Postgres store; a deployment without it builds none of it.
 */
import { StripeClient } from "@crossengin/billing-stripe";
import { PostgresOverageLedger, monthlyPeriodKey } from "@crossengin/ai-architect-runtime-pg";
import type { PgConnection } from "@crossengin/kernel-pg";
import type { ExtraGatewayRoute, ModuleCatalog } from "@crossengin/operate-runtime";
import {
  PostgresActiveMembershipCounter,
  PostgresBillingTrialStore,
  PostgresEntitlementResolver,
  PostgresSubscriptionStore,
} from "@crossengin/operate-runtime-pg";
import type { NoticeRecorder } from "./automation-notices.js";
import {
  AiCeilingResolver,
  AiOverageReporter,
  BAND_OUTCOME_NEEDS_OPERATOR,
  BandReconciler,
  buildBillingSummaryRoute,
  catalogLookupKeys,
  formatBandResult,
  formatModuleBillingSurvey,
  ModuleBillingScheduler,
  PostgresTrialIdentitySource,
  StripePriceDirectory,
  TrialStarter,
  type BandReconcileResult,
  type OverageReport,
  type TrialStartAnswer,
} from "./module-billing.js";
import type { TenantSource } from "./scheduler.js";

export interface ModuleBillingWiringInput {
  readonly conn: PgConnection;
  readonly schema: string | null;
  readonly catalog: ModuleCatalog;
  /** The Stripe secret key from the environment, or null: then nothing is called and every step is reported. */
  readonly stripeApiKey: string | null;
  /** `STRIPE_API_BASE_URL`, already validated; null means Stripe's own API. */
  readonly stripeBaseUrl: string | null;
  readonly webhookMounted: boolean;
  readonly overageCeilingUsd: number;
  readonly tenants: TenantSource;
  readonly notices: NoticeRecorder | null;
  /** The industry-pack seam (ADR-0527), read late because it is built after module billing. */
  readonly packs?: () => { reconcile(tenantId: string): Promise<unknown> } | null;
}

export interface ModuleBillingWiring {
  readonly catalog: ModuleCatalog;
  /** The stored subscription snapshots, which the industry-pack seam reads (ADR-0527). */
  readonly snapshots: PostgresEntitlementResolver;
  readonly reconciler: BandReconciler;
  readonly trials: TrialStarter;
  readonly ceilings: AiCeilingResolver;
  readonly summaryRoute: ExtraGatewayRoute;
  readonly scheduler: ModuleBillingScheduler;
  /** Re-read a company after a webhook or a membership change: forget its cached ceiling, recount its band. */
  readonly onCompanyChanged: (tenantId: string) => void;
  /** The `[billing]` boot line, with the count of approved companies still without a trial. */
  readonly survey: () => Promise<{ readonly level: "info" | "warn"; readonly line: string }>;
}

function logBand(result: BandReconcileResult): void {
  const line = formatBandResult(result);
  if (line === null) return;
  const needsOperator =
    result.kind === "reconciled" &&
    result.lines.some((l) => BAND_OUTCOME_NEEDS_OPERATOR[l.outcome]);
  if (needsOperator) console.warn(`[billing] ${line}`);
  else console.info(`[billing] ${line}`);
}

function logTrial(event: {
  readonly tenantId: string;
  readonly outcome: TrialStartAnswer["outcome"];
  readonly detail: string | null;
}): void {
  const line = `[billing] trial for tenant ${event.tenantId}: ${event.outcome}${event.detail !== null ? ` (${event.detail})` : ""}`;
  if (event.outcome === "started" || event.outcome === "not_configured") console.info(line);
  else console.warn(line);
}

function logOverage(report: OverageReport): void {
  switch (report.outcome) {
    case "reported":
      console.info(
        `[billing] AI overage for tenant ${report.tenantId}: reported ${report.deltaCents.toString()} cent(s), ${report.billedCents.toString()} this month`,
      );
      return;
    case "not_configured":
      console.warn(
        `[billing] AI overage for tenant ${report.tenantId}: ${report.owedCents.toString()} cent(s) owed and not reported — no Stripe API key`,
      );
      return;
    case "failed":
      console.warn(
        `[billing] AI overage for tenant ${report.tenantId}: not reported (${report.reason}); retried next hour`,
      );
      return;
    default:
      return;
  }
}

export function wireModuleBilling(input: ModuleBillingWiringInput): ModuleBillingWiring {
  const schemaOpt = input.schema !== null ? { schema: input.schema } : {};
  const snapshots = new PostgresEntitlementResolver(input.conn, schemaOpt);
  const writer = new PostgresSubscriptionStore(input.conn, schemaOpt);
  const counter = new PostgresActiveMembershipCounter(input.conn, schemaOpt);
  const trialStore = new PostgresBillingTrialStore(input.conn, schemaOpt);
  const ledger = new PostgresOverageLedger(input.conn, schemaOpt);
  const stripe =
    input.stripeApiKey === null
      ? null
      : new StripeClient({
          apiKey: input.stripeApiKey,
          ...(input.stripeBaseUrl !== null ? { baseUrl: input.stripeBaseUrl } : {}),
        });
  const prices =
    stripe === null ? null : new StripePriceDirectory(stripe, catalogLookupKeys(input.catalog));
  const ceilings = new AiCeilingResolver(input.catalog, snapshots, input.overageCeilingUsd);
  const reconciler = new BandReconciler({
    catalog: input.catalog,
    snapshots,
    counter,
    stripe,
    prices,
    writer,
    notices: input.notices,
    onResult: (result) => {
      ceilings.forget(result.tenantId);
      logBand(result);
    },
  });
  const trials = new TrialStarter({
    catalog: input.catalog,
    stripe,
    prices,
    trials: trialStore,
    identities: new PostgresTrialIdentitySource(input.conn, schemaOpt),
    writer,
    onStep: (event) => {
      ceilings.forget(event.tenantId);
      logTrial(event);
    },
    onUnreadable: (row) => {
      console.warn(
        `[billing] a trial row could not be read (${row.identity ?? "unidentified"}: ${row.detail}); skipped`,
      );
    },
  });
  const overage = new AiOverageReporter({
    catalog: input.catalog,
    snapshots,
    ledger,
    stripe,
    overageCeilingUsd: input.overageCeilingUsd,
    periodKeyFor: monthlyPeriodKey,
  });
  const scheduler = new ModuleBillingScheduler({
    tenants: input.tenants,
    reconciler,
    overage,
    trials,
    onOverage: logOverage,
    ...(input.packs !== undefined ? { packs: input.packs } : {}),
    onError: (err, where) => {
      console.error(`[billing] ${where}: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  const summaryRoute = buildBillingSummaryRoute({
    catalog: input.catalog,
    snapshots,
    counter,
    ledger,
    trials: trialStore,
    overageCeilingUsd: input.overageCeilingUsd,
    periodKeyFor: monthlyPeriodKey,
    onError: (err, tenantId) => {
      console.error(
        `[billing] summary for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    },
  });
  return {
    catalog: input.catalog,
    snapshots,
    reconciler,
    trials,
    ceilings,
    summaryRoute,
    scheduler,
    onCompanyChanged: (tenantId) => {
      ceilings.forget(tenantId);
      reconciler.trigger(tenantId, (err) => {
        console.error(
          `[billing] band check for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    },
    survey: async () => {
      let unstarted: number | null;
      try {
        unstarted = await trialStore.unstartedCount();
      } catch {
        unstarted = null;
      }
      return formatModuleBillingSurvey({
        enabled: true,
        stripeApiKey: input.stripeApiKey !== null,
        webhook: input.webhookMounted,
        notices: input.notices !== null,
        overageCeilingUsd: input.overageCeilingUsd,
        unstartedTrials: unstarted,
      });
    },
  };
}
