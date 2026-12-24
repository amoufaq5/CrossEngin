import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { PgConnection } from "@crossengin/kernel-pg";
import {
  evaluateEntitlement,
  LicenseEntitlementResolver,
  type EntitlementResolver,
} from "@crossengin/operate-runtime";
import { PostgresEntitlementResolver } from "@crossengin/operate-runtime-pg";
import { describe, expect, it } from "vitest";

import {
  ENTITLEMENT_GATE_SOURCES,
  ENTITLEMENT_SOURCE_GATES,
  entitlementGateSourceOf,
  formatEntitlementSurvey,
  formatSubscriptionCoverage,
  SUBSCRIPTION_GATE_REACHES_STATUSES,
  subscriptionCoverageWarrantsWarning,
  surveySubscriptionCoverage,
  type SubscriptionCoverage,
} from "./entitlement-survey.js";

const here = dirname(fileURLToPath(import.meta.url));

/** A connection no test here may use: constructing a resolver issues no SQL, and a query is a bug. */
const unusedConn: PgConnection = {
  query: () => {
    throw new Error("the survey must not query");
  },
  transaction: () => {
    throw new Error("the survey must not open a transaction");
  },
  close: async () => undefined,
} as unknown as PgConnection;

describe("entitlementGateSourceOf", () => {
  it("names the absence when no resolver is built", () => {
    expect(entitlementGateSourceOf(undefined)).toBe("none");
  });

  it("names the license resolver", () => {
    expect(entitlementGateSourceOf(new LicenseEntitlementResolver("x.y", "AAAA"))).toBe("license");
  });

  it("names the Stripe snapshot resolver", () => {
    expect(entitlementGateSourceOf(new PostgresEntitlementResolver(unusedConn))).toBe(
      "stripe_snapshots",
    );
  });

  it("calls an embedder's resolver custom rather than guessing which it imitates", () => {
    const custom: EntitlementResolver = { resolve: async () => ({ status: "active" }) };
    expect(entitlementGateSourceOf(custom)).toBe("custom");
  });
});

describe("formatEntitlementSurvey", () => {
  it("says the gate is off when nothing gates", () => {
    const line = formatEntitlementSurvey({
      source: "none",
      stripeWebhookMounted: false,
      coverage: null,
    });
    expect(line).toMatch(/^subscription gate: off/);
    expect(line).not.toContain("402");
  });

  it("says, under Stripe, that a tenant with no row is refused reads as well as writes", () => {
    const line = formatEntitlementSurvey({
      source: "stripe_snapshots",
      stripeWebhookMounted: true,
      coverage: null,
    });
    expect(line).toMatch(/^subscription gate: ON/);
    expect(line).toContain("meta.billing_subscriptions");
    expect(line).toContain("402 no_subscription");
    expect(line).toContain("reads included");
    expect(line).toContain("--stripe-entitlement-gate");
    // ADR-0485: the secret no longer arms the gate, so the line must not tell an operator to unset it.
    expect(line).not.toContain("STRIPE_WEBHOOK_SECRET");
  });

  it("states the read refusal because that is what the policy does, not only writes", () => {
    // The brief that opened this module said "refused writes"; the policy says otherwise, and a
    // boot line repeating the brief would have been the falsely-reassuring sentence this exists to
    // replace. Pinned against the policy itself so a change there reds here.
    expect(evaluateEntitlement(null, "read")).toEqual({
      allowed: false,
      reason: "no_subscription",
    });
    expect(evaluateEntitlement(null, "write")).toEqual({
      allowed: false,
      reason: "no_subscription",
    });
    expect(evaluateEntitlement({ status: "past_due" }, "read").allowed).toBe(true);
    expect(evaluateEntitlement({ status: "past_due" }, "write").allowed).toBe(false);
  });

  it("says under a license that the Stripe snapshots do not gate when both are configured", () => {
    const both = formatEntitlementSurvey({
      source: "license",
      stripeWebhookMounted: true,
      coverage: null,
    });
    expect(both).toContain("only the tenant the license names is admitted");
    expect(both).toContain("do not gate while a license does");
    const alone = formatEntitlementSurvey({
      source: "license",
      stripeWebhookMounted: false,
      coverage: null,
    });
    expect(alone).not.toContain("Stripe");
  });

  it("has a sentence for every source, and every gating source names the 402", () => {
    for (const source of ENTITLEMENT_GATE_SOURCES) {
      const line = formatEntitlementSurvey({ source, stripeWebhookMounted: false, coverage: null });
      expect(line.length).toBeGreaterThan(40);
      expect(line.includes("402")).toBe(ENTITLEMENT_SOURCE_GATES[source]);
    }
  });

  it("prints no key material for any source", () => {
    for (const source of ENTITLEMENT_GATE_SOURCES) {
      const line = formatEntitlementSurvey({ source, stripeWebhookMounted: true, coverage: null });
      expect(line).not.toMatch(/whsec_|sk_live|sk_test|[A-Za-z0-9+/]{40,}={0,2}/);
    }
  });
});

describe("the boot wiring", () => {
  const node = readFileSync(resolve(here, "./node.ts"), "utf8");

  it("prints the line off the live resolver after the Stripe resolver may have been built", () => {
    // Text fence (no type can ask it): the call must read `entitlementResolver` after the block
    // that may assign it, or a Stripe-armed gate would be reported off.
    const call = node.indexOf("formatEntitlementSurvey(");
    expect(call, "node.ts no longer prints the entitlement survey").toBeGreaterThan(0);
    const assignment = node.indexOf("entitlementResolver = new PostgresEntitlementResolver(");
    expect(assignment).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(assignment);
    const source = node.lastIndexOf("entitlementGateSourceOf(entitlementResolver)", call);
    expect(source).toBeGreaterThan(assignment);
  });

  it("arms the Stripe gate on the flag alone and never inside the webhook block (ADR-0485)", () => {
    const assignments =
      node.split("entitlementResolver = new PostgresEntitlementResolver(").length - 1;
    expect(assignments, "one place builds the Stripe resolver").toBe(1);
    const assignment = node.indexOf("entitlementResolver = new PostgresEntitlementResolver(");
    // The guard on the line above the assignment is the flag; the webhook secret is not in it.
    const guard = node.slice(node.lastIndexOf("\n  if (", assignment), assignment);
    expect(guard).toContain("options.stripeEntitlementGate");
    expect(guard).not.toContain("stripeWebhookSecret");
    // The webhook block is the one that mounts the route, and it builds no resolver.
    const webhook = node.indexOf(
      "if (stripeWebhookSecret !== null && conn !== undefined && subscriptionStore",
    );
    const route = node.indexOf("webhookRoute = {", webhook);
    expect(webhook).toBeGreaterThan(0);
    expect(node.slice(webhook, route)).not.toContain("PostgresEntitlementResolver");
  });

  it("forwards the flag to the boot-time requirement check, which is where the secret is visible", () => {
    const block = node.slice(
      node.indexOf("const stripeRequirement = {"),
      node.indexOf("const stripeRefusal"),
    );
    expect(block).toContain("entitlementGate: options.stripeEntitlementGate");
  });

  it("surveys coverage whenever the webhook is mounted, gate or not", () => {
    const survey = node.indexOf("surveySubscriptionCoverage(conn");
    expect(survey).toBeGreaterThan(0);
    const condition = node.slice(node.lastIndexOf("const coverage =", survey), survey);
    expect(condition).toContain("webhookRoute !== undefined");
    expect(condition).not.toContain("stripeEntitlementGate");
  });
});

// ---------------------------------------------------------------------------------------------

interface FakeOptions {
  readonly subscriptionsConfined: boolean;
  readonly tenantsConfined?: boolean;
  /** Tenants in a gate-reachable status, in id order, with whether each has a subscription row. */
  readonly tenants: readonly { readonly id: string; readonly subscribed: boolean }[];
  readonly canSelect?: boolean;
  readonly failOn?: RegExp;
}

interface Recorded {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * Answers exactly the statements the survey issues and throws on anything else, so a statement whose
 * shape changes cannot be answered by an empty fallback (ADR-0350's rule for fakes).
 */
function fakeConn(opts: FakeOptions): { conn: PgConnection; calls: Recorded[] } {
  const calls: Recorded[] = [];
  let context: string | null = null;
  const query = async (
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ rows: unknown[]; rowCount: number }> => {
    calls.push({ sql, params });
    const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length });
    if (opts.failOn !== undefined && opts.failOn.test(sql)) throw new Error("connection reset");
    if (sql.includes("set_config('app.current_tenant_id'")) {
      context = String(params[0]);
      return rows([{ set_config: context }]);
    }
    if (sql.includes("row_security_active")) {
      const table = String(params[1]);
      const confined =
        table === "tenants" ? opts.tenantsConfined === true : opts.subscriptionsConfined;
      return rows([
        {
          role: "crossengin_app",
          policies_active: confined,
          bypasses_rls: false,
          is_owner: false,
          rls_enabled: table !== "tenants",
          rls_forced: false,
        },
      ]);
    }
    if (sql.includes("to_regclass")) {
      const ok = opts.canSelect !== false;
      return rows([
        {
          tenants_exists: true,
          subscriptions_exists: true,
          can_select_tenants: ok,
          can_select_subscriptions: ok,
        },
      ]);
    }
    if (sql.includes("FILTER (")) {
      expect(params[0]).toEqual([...SUBSCRIPTION_GATE_REACHES_STATUSES]);
      return rows([
        {
          tenants: String(opts.tenants.length),
          without_subscription: String(opts.tenants.filter((t) => !t.subscribed).length),
        },
      ]);
    }
    if (/^\s*SELECT id FROM/.test(sql)) {
      const limit = Number(params[1]);
      return rows(opts.tenants.slice(0, limit).map((t) => ({ id: t.id })));
    }
    if (/^\s*SELECT count\(\*\) AS n/.test(sql)) return rows([{ n: String(opts.tenants.length) }]);
    if (sql.includes("SELECT EXISTS")) {
      // The confined read answers only under the asked tenant's own context, as RLS does.
      const asked = String(params[0]);
      const tenant = opts.tenants.find((t) => t.id === asked);
      return rows([{ present: context === asked && tenant?.subscribed === true }]);
    }
    throw new Error(`fake: unexpected statement ${sql}`);
  };
  const conn = {
    query,
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => {
      try {
        return await fn(conn);
      } finally {
        context = null;
      }
    },
    close: async () => undefined,
  } as unknown as PgConnection;
  return { conn, calls };
}

const T1 = "00000000-0000-4000-8000-000000000001";
const T2 = "00000000-0000-4000-8000-000000000002";
const T3 = "00000000-0000-4000-8000-000000000003";

describe("surveySubscriptionCoverage", () => {
  it("counts in one statement when the session sees every tenant's rows", async () => {
    const { conn, calls } = fakeConn({
      subscriptionsConfined: false,
      tenants: [
        { id: T1, subscribed: true },
        { id: T2, subscribed: false },
      ],
    });
    expect(await surveySubscriptionCoverage(conn)).toEqual({
      kind: "counted",
      route: "unconfined",
      tenants: 2,
      withoutSubscription: 1,
      unexamined: 0,
    });
    expect(calls.some((c) => c.sql.includes("set_config"))).toBe(false);
  });

  it("asks each tenant under its own context when the isolation policy confines the session", async () => {
    // The confined one-statement form would see no subscription rows and call every tenant missing
    // one; this route is the read the gate itself makes per request.
    const { conn, calls } = fakeConn({
      subscriptionsConfined: true,
      tenants: [
        { id: T1, subscribed: true },
        { id: T2, subscribed: false },
        { id: T3, subscribed: true },
      ],
    });
    expect(await surveySubscriptionCoverage(conn)).toEqual({
      kind: "counted",
      route: "per_tenant",
      tenants: 3,
      withoutSubscription: 1,
      unexamined: 0,
    });
    expect(calls.filter((c) => c.sql.includes("set_config"))).toHaveLength(3);
    expect(calls.some((c) => c.sql.includes("FILTER ("))).toBe(false);
  });

  it("reads zero as zero on both routes, which is the figure that says the gate may be armed", async () => {
    for (const confined of [false, true]) {
      const { conn } = fakeConn({
        subscriptionsConfined: confined,
        tenants: [{ id: T1, subscribed: true }],
      });
      const coverage = await surveySubscriptionCoverage(conn);
      expect(coverage.kind === "counted" && coverage.withoutSubscription).toBe(0);
    }
  });

  it("stops at the ceiling and counts what it did not read", async () => {
    const { conn } = fakeConn({
      subscriptionsConfined: true,
      tenants: [
        { id: T1, subscribed: false },
        { id: T2, subscribed: false },
        { id: T3, subscribed: false },
      ],
    });
    expect(await surveySubscriptionCoverage(conn, { ceiling: 2 })).toEqual({
      kind: "counted",
      route: "per_tenant",
      tenants: 2,
      withoutSubscription: 2,
      unexamined: 1,
    });
  });

  it("answers unknown, never zero, when it cannot read", async () => {
    const failing = fakeConn({ subscriptionsConfined: false, tenants: [], failOn: /FILTER \(/ });
    expect((await surveySubscriptionCoverage(failing.conn)).kind).toBe("unknown");
    const denied = fakeConn({ subscriptionsConfined: false, tenants: [], canSelect: false });
    expect(await surveySubscriptionCoverage(denied.conn)).toMatchObject({ kind: "unknown" });
    const confinedTenants = fakeConn({
      subscriptionsConfined: true,
      tenantsConfined: true,
      tenants: [],
    });
    expect(await surveySubscriptionCoverage(confinedTenants.conn)).toMatchObject({
      kind: "unknown",
    });
    expect(await surveySubscriptionCoverage(denied.conn, { schema: "Bad;" })).toMatchObject({
      kind: "unknown",
    });
  });

  it("counts every status that still reads, and not deleted", () => {
    expect([...SUBSCRIPTION_GATE_REACHES_STATUSES].sort()).toEqual(
      ["active", "archived", "pending_deletion", "suspended"].sort(),
    );
  });
});

describe("formatSubscriptionCoverage", () => {
  const counted = (without: number, unexamined = 0): SubscriptionCoverage => ({
    kind: "counted",
    route: "per_tenant",
    tenants: 5,
    withoutSubscription: without,
    unexamined,
  });

  it("says zero out loud, and says the gate may be armed", () => {
    const line = formatSubscriptionCoverage(counted(0), "none");
    expect(line).toContain("Tenants without a subscription row: 0 of 5");
    expect(line).toContain("would refuse no tenant");
  });

  it("tells an operator with the gate off to arm it once the figure is zero", () => {
    expect(formatSubscriptionCoverage(counted(2), "none")).toContain("arm it once this reads 0");
  });

  it("tells an operator with the gate on that the counted tenants are being refused now", () => {
    expect(formatSubscriptionCoverage(counted(2), "stripe_snapshots")).toContain(
      "is answering 402 no_subscription",
    );
  });

  it("calls a ceiling-stopped count a lower bound", () => {
    expect(formatSubscriptionCoverage(counted(0, 7), "none")).toContain(
      "at least 0 of the first 5 examined",
    );
  });

  it("calls an unread count unknown and not zero", () => {
    const line = formatSubscriptionCoverage({ kind: "unknown", reason: "x" }, "stripe_snapshots");
    expect(line).toContain("UNKNOWN");
    expect(line).toContain("this is not zero");
  });

  it("warns only when the gate is armed and refusing, or when it cannot tell", () => {
    expect(subscriptionCoverageWarrantsWarning(counted(0), "stripe_snapshots")).toBe(false);
    expect(subscriptionCoverageWarrantsWarning(counted(1), "stripe_snapshots")).toBe(true);
    expect(
      subscriptionCoverageWarrantsWarning({ kind: "unknown", reason: "x" }, "stripe_snapshots"),
    ).toBe(true);
    expect(subscriptionCoverageWarrantsWarning(counted(3), "none")).toBe(false);
    expect(subscriptionCoverageWarrantsWarning(null, "stripe_snapshots")).toBe(false);
  });

  it("rides on the boot line for each webhook-mounted source", () => {
    const off = formatEntitlementSurvey({
      source: "none",
      stripeWebhookMounted: true,
      coverage: counted(1),
    });
    expect(off).toMatch(/^subscription gate: off/);
    expect(off).toContain("The Stripe webhook is mounted");
    expect(off).toContain("Tenants without a subscription row: 1 of 5");
    const license = formatEntitlementSurvey({
      source: "license",
      stripeWebhookMounted: true,
      coverage: counted(1),
    });
    expect(license).toContain("do not gate while a license does. Tenants without");
    // The parser refuses the Stripe gate beside a license, so the line may not advise arming it.
    expect(license).not.toContain("--stripe-entitlement-gate");
  });
});
