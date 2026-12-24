/**
 * The boot line that says which source gates a tenant's entity routes on its subscription, and what
 * that gate refuses (ADR-0418 Q6, ADR-0482).
 *
 * The subscription gate is opt-in: `--license` with `--license-key` mounts a
 * `LicenseEntitlementResolver`, and `--stripe-entitlement-gate` on a Postgres store mounts a
 * `PostgresEntitlementResolver` over `meta.billing_subscriptions`. `evaluateEntitlement` answers
 * **402 `no_subscription` for a null entitlement on reads as well as writes**, so a tenant with no
 * subscription row cannot read its own data once the Stripe gate is on. Until ADR-0485 the Stripe
 * gate was armed by the webhook secret itself — the same variable that mounts the route writing the
 * rows — so no setup order avoided a window in which every tenant without a row was refused. The
 * secret now mounts the webhook alone, and `surveySubscriptionCoverage` counts the tenants the gate
 * would refuse, so an operator can turn it on once that count reads zero.
 *
 * Read off the **live resolver** rather than re-derived from the flags (ADR-0361's rule): the
 * license resolver wins over the Stripe one when both are configured, and a second spelling of that
 * precedence here is exactly what would come to disagree with `node.ts`.
 */
import {
  probeSessionPolicyVisibility,
  sessionWouldBeConfined,
  type PgConnection,
} from "@crossengin/kernel-pg";
import type { EntitlementResolver } from "@crossengin/operate-runtime";
import { LicenseEntitlementResolver } from "@crossengin/operate-runtime";
import {
  PostgresEntitlementResolver,
  setTenantContextWithin,
} from "@crossengin/operate-runtime-pg";
import { blocksReads } from "@crossengin/tenant-lifecycle";

import { TENANT_STATUSES } from "./platform-tenants.js";

export const ENTITLEMENT_GATE_SOURCES = ["none", "license", "stripe_snapshots", "custom"] as const;
export type EntitlementGateSource = (typeof ENTITLEMENT_GATE_SOURCES)[number];

/**
 * Which source a resolver is. `custom` is an embedder-supplied resolver this binary does not
 * construct: it is reported as gating, because it does, and as of unknown policy, because this
 * module cannot see what it answers.
 */
export function entitlementGateSourceOf(
  resolver: EntitlementResolver | undefined,
): EntitlementGateSource {
  if (resolver === undefined) return "none";
  if (resolver instanceof LicenseEntitlementResolver) return "license";
  if (resolver instanceof PostgresEntitlementResolver) return "stripe_snapshots";
  return "custom";
}

export interface EntitlementSurveyInput {
  readonly source: EntitlementGateSource;
  /** Whether the Stripe webhook route is mounted, so snapshots are being written either way. */
  readonly stripeWebhookMounted: boolean;
  /**
   * How many tenants have no `meta.billing_subscriptions` row, or `null` when it was not surveyed
   * (no webhook is mounted, so there are no snapshots to count). Required, so a caller states which.
   */
  readonly coverage: SubscriptionCoverage | null;
}

/**
 * Whether the source refuses entity requests for some tenant. A total map, so a fifth source is a
 * compile error here rather than a sentence nobody wrote.
 */
export const ENTITLEMENT_SOURCE_GATES: Readonly<Record<EntitlementGateSource, boolean>> =
  Object.freeze({
    none: false,
    license: true,
    stripe_snapshots: true,
    custom: true,
  });

const SOURCE_SENTENCE: Readonly<Record<EntitlementGateSource, string>> = Object.freeze({
  none:
    "subscription gate: off — no --license and no --stripe-entitlement-gate, so entity routes are not" +
    " gated on a subscription",
  license:
    "subscription gate: ON from the license file — only the tenant the license names is admitted;" +
    " every other tenant's entity requests, reads included, answer 402 no_subscription, and an" +
    " expired or invalid license refuses that tenant too",
  stripe_snapshots:
    "subscription gate: ON from Stripe snapshots in meta.billing_subscriptions — a tenant with no row" +
    " there is refused every entity request, reads included (402 no_subscription), and past_due," +
    " canceled or unpaid keeps reads and refuses writes for 14 days from the lapse the webhook" +
    " recorded, then refuses both (--stripe-entitlement-gate; drop the flag to disarm it — the" +
    " webhook keeps writing rows)",
  custom:
    "subscription gate: ON from a resolver this binary did not construct — its policy is not visible" +
    " here; a null answer is 402 no_subscription for reads and writes",
});

/** The `[entitlement]` boot line. Names sources and codes, never a key or a tenant id. */
export function formatEntitlementSurvey(input: EntitlementSurveyInput): string {
  const head = SOURCE_SENTENCE[input.source];
  const tail =
    input.coverage === null ? "" : `. ${formatSubscriptionCoverage(input.coverage, input.source)}`;
  if (input.source === "license" && input.stripeWebhookMounted) {
    return (
      `${head}. The Stripe webhook is mounted too and still writes snapshots, but they do not gate` +
      ` while a license does${tail}`
    );
  }
  if (input.source === "none" && input.stripeWebhookMounted) {
    return `${head}. The Stripe webhook is mounted and writes snapshots to meta.billing_subscriptions${tail}`;
  }
  return `${head}${tail}`;
}

/**
 * Whether the count is one an operator should act on before arming the gate, or one that says the
 * gate is refusing somebody now. Exported so `node.ts` picks the log level from the same answer.
 */
export function subscriptionCoverageWarrantsWarning(
  coverage: SubscriptionCoverage | null,
  source: EntitlementGateSource,
): boolean {
  if (coverage === null || source !== "stripe_snapshots") return false;
  return coverage.kind === "unknown" || coverage.withoutSubscription > 0 || coverage.unexamined > 0;
}

// ---------------------------------------------------------------------------------------------
// How many tenants the Stripe gate would refuse (ADR-0485).

/**
 * The tenant statuses whose entity requests the gate can reach: every status that does not already
 * refuse reads. Derived from `blocksReads` rather than listed, so a sixth status is covered by
 * arriving. `suspended`, `archived` and `pending_deletion` are read-only but still read, and the
 * gate's 402 lands on a read.
 */
export const SUBSCRIPTION_GATE_REACHES_STATUSES: readonly string[] = Object.freeze(
  TENANT_STATUSES.filter((status) => !blocksReads(status)),
);

/**
 * How many tenants the confined route reads, one round trip pair each inside one read-only
 * transaction. ADR-0455 measured that shape at ~0.35 ms per tenant on loopback, so 10,000 is a few
 * seconds at boot; beyond it the count is a lower bound and says so.
 */
export const SUBSCRIPTION_SURVEY_CEILING = 10_000;

export type SubscriptionCoverage =
  | {
      readonly kind: "counted";
      /**
       * `unconfined`: one statement, because this session sees every tenant's rows. `per_tenant`:
       * the table's isolation policy confines this session (the shipped `crossengin_app`), so each
       * tenant is asked under its own context — the read the gate itself makes per request.
       */
      readonly route: "unconfined" | "per_tenant";
      /** Tenants examined, in the statuses the gate can reach. */
      readonly tenants: number;
      readonly withoutSubscription: number;
      /** Tenants past the confined route's ceiling, not examined. 0 on the unconfined route. */
      readonly unexamined: number;
    }
  | { readonly kind: "unknown"; readonly reason: string };

interface CatalogRow {
  readonly tenants_exists: unknown;
  readonly subscriptions_exists: unknown;
  readonly can_select_tenants: unknown;
  readonly can_select_subscriptions: unknown;
}

function asCount(value: unknown): number {
  // node-postgres returns count(*) (BIGINT) as a string.
  const n =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(n) || n < 0) throw new Error(`unreadable count ${JSON.stringify(value)}`);
  return n;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Counts the tenants with no `meta.billing_subscriptions` row. Never throws: a failed read is
 * `unknown`, never a zero.
 *
 * The confinement is **asked** (`row_security_active`, ADR-0362) rather than inferred, because the
 * count is exactly the figure RLS falsifies: a confined session sees no subscription rows, so the
 * one-statement form would answer "every tenant is missing one" — and a form counting rows would
 * answer zero (ADR-0333's silent zero). A confined session therefore asks each tenant under that
 * tenant's own context, which is the read `PostgresEntitlementResolver.resolve` makes per request.
 */
export async function surveySubscriptionCoverage(
  conn: PgConnection,
  opts: { readonly schema?: string; readonly ceiling?: number } = {},
): Promise<SubscriptionCoverage> {
  const schema = opts.schema ?? "meta";
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    return { kind: "unknown", reason: `invalid schema identifier ${JSON.stringify(schema)}` };
  }
  const ceiling = opts.ceiling ?? SUBSCRIPTION_SURVEY_CEILING;
  const tenants = `${schema}.tenants`;
  const subscriptions = `${schema}.billing_subscriptions`;
  const statuses = [...SUBSCRIPTION_GATE_REACHES_STATUSES];
  try {
    const catalog = await conn.query<CatalogRow>(
      `SELECT to_regclass($1) IS NOT NULL AS tenants_exists,
              to_regclass($2) IS NOT NULL AS subscriptions_exists,
              COALESCE(has_table_privilege(current_user, to_regclass($1), 'SELECT'), false) AS can_select_tenants,
              COALESCE(has_table_privilege(current_user, to_regclass($2), 'SELECT'), false) AS can_select_subscriptions`,
      [tenants, subscriptions],
    );
    const row = catalog.rows[0];
    if (row === undefined || row.tenants_exists !== true || row.subscriptions_exists !== true) {
      return { kind: "unknown", reason: `${tenants} or ${subscriptions} does not exist` };
    }
    if (row.can_select_tenants !== true || row.can_select_subscriptions !== true) {
      return {
        kind: "unknown",
        reason: `this role may not SELECT ${tenants} and ${subscriptions}`,
      };
    }
    // The tenant list must be complete for either route to mean anything, so a confined read of it
    // is `unknown` rather than a count over the tenants this session happens to see.
    const tenantVisibility = await probeSessionPolicyVisibility(conn, schema, "tenants");
    const subscriptionVisibility = await probeSessionPolicyVisibility(
      conn,
      schema,
      "billing_subscriptions",
    );
    if (tenantVisibility === null || subscriptionVisibility === null) {
      return { kind: "unknown", reason: "a table vanished between two catalog reads" };
    }
    if (sessionWouldBeConfined(tenantVisibility)) {
      return {
        kind: "unknown",
        reason: `row-level security confines this session's read of ${tenants}`,
      };
    }
    if (!sessionWouldBeConfined(subscriptionVisibility)) {
      const counted = await conn.query<{ tenants: unknown; without_subscription: unknown }>(
        `SELECT count(*) AS tenants,
                count(*) FILTER (
                  WHERE NOT EXISTS (SELECT 1 FROM ${subscriptions} s WHERE s.tenant_id = t.id)
                ) AS without_subscription
           FROM ${tenants} t
          WHERE t.status = ANY($1::text[])`,
        [statuses],
      );
      const c = counted.rows[0];
      return {
        kind: "counted",
        route: "unconfined",
        tenants: asCount(c?.tenants),
        withoutSubscription: asCount(c?.without_subscription),
        unexamined: 0,
      };
    }
    // One past the ceiling, so "exactly at it" and "more than it" are told apart without a second
    // count unless there is more.
    const idRows = await conn.query<{ id: unknown }>(
      `SELECT id FROM ${tenants} WHERE status = ANY($1::text[]) ORDER BY id LIMIT $2`,
      [statuses, ceiling + 1],
    );
    const ids = idRows.rows.map((r) => String(r.id));
    const examined = ids.slice(0, ceiling);
    let unexamined = 0;
    if (ids.length > ceiling) {
      const total = await conn.query<{ n: unknown }>(
        `SELECT count(*) AS n FROM ${tenants} WHERE status = ANY($1::text[])`,
        [statuses],
      );
      unexamined = asCount(total.rows[0]?.n) - ceiling;
    }
    let without = 0;
    await conn.transaction(async (tx) => {
      for (const tenantId of examined) {
        await setTenantContextWithin(tx, tenantId);
        const present = await tx.query<{ present: unknown }>(
          `SELECT EXISTS (SELECT 1 FROM ${subscriptions} WHERE tenant_id = $1::uuid) AS present`,
          [tenantId],
        );
        const answer = present.rows[0]?.present;
        if (typeof answer !== "boolean")
          throw new Error(`unreadable EXISTS answer ${JSON.stringify(answer)}`);
        if (!answer) without += 1;
      }
    });
    return {
      kind: "counted",
      route: "per_tenant",
      tenants: examined.length,
      withoutSubscription: without,
      unexamined,
    };
  } catch (err) {
    return { kind: "unknown", reason: message(err) };
  }
}

/**
 * The coverage clause of the `[entitlement]` line. The figure is said **either way, including
 * zero**: zero is the condition for arming the gate, and a line that went quiet at zero could not be
 * told from one that never ran.
 */
export function formatSubscriptionCoverage(
  coverage: SubscriptionCoverage,
  source: EntitlementGateSource,
): string {
  if (coverage.kind === "unknown") {
    return (
      "Tenants without a subscription row: UNKNOWN — the count could not be read" +
      ` (${coverage.reason}); this is not zero, so do not read it as safe to arm the gate`
    );
  }
  const n = coverage.withoutSubscription;
  const bound = coverage.unexamined > 0 ? "at least " : "";
  const scope =
    coverage.unexamined > 0
      ? ` of the first ${coverage.tenants.toString()} examined (${coverage.unexamined.toString()} more` +
        ` not read: the confined survey stops at ${SUBSCRIPTION_SURVEY_CEILING.toString()} tenants)`
      : ` of ${coverage.tenants.toString()}`;
  const head = `Tenants without a subscription row: ${bound}${n.toString()}${scope}`;
  if (source === "stripe_snapshots") {
    return n === 0 && coverage.unexamined === 0
      ? `${head} — the gate refuses no tenant for a missing row`
      : `${head} — each is answering 402 no_subscription on every entity request until Stripe sends` +
          " it a subscription event";
  }
  if (source === "none") {
    return n === 0 && coverage.unexamined === 0
      ? `${head} — --stripe-entitlement-gate would refuse no tenant for a missing row`
      : `${head} — --stripe-entitlement-gate would refuse each with 402 no_subscription; arm it once` +
          " this reads 0";
  }
  // A license or an embedder's resolver decides, and the parser refuses the Stripe gate beside a
  // license, so advising to arm it would be a remedy that cannot be taken (ADR-0334).
  return head;
}
