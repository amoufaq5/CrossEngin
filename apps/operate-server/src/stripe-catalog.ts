/**
 * `operate-server stripe-catalog` — creates the Stripe objects the module catalog describes (ADR-0526):
 * one product per module and one for AI overage, the thirty listed module × band × interval prices,
 * the two metered AI overage prices and their Billing Meter, and the catalog's coupons — the
 * non-profit one and, since ADR-0536, the product-limited ones such as the Pharma CRM's first month
 * free.
 *
 * Idempotent by construction rather than by care: a product and a coupon carry an id this command
 * chooses, a price carries a lookup key, and each is read before it is created, so a second run
 * finds everything and creates nothing. A price that exists with a different amount is **reported and
 * left alone** — a Stripe price's amount cannot be changed, and moving its lookup key to a new price
 * moves every future band move onto it, which is a pricing decision for a person rather than a
 * re-run. Without `--apply` the command reads Stripe and says what it would create.
 *
 * Quoted bands are written per company and are not created here; `deploy/README.md` says how a
 * quoted price names its module and cap so the webhook can read it.
 */
import {
  StripeClient,
  type CreateCouponInput,
  type FetchLike,
  type StripeCouponSummary,
  type StripeMeterSummary,
  type StripePriceSummary,
} from "@crossengin/billing-stripe";
import {
  ACCEPTED_MODULE_CATALOG,
  AI_OVERAGE_METER_EVENT_NAME,
  BILLING_INTERVALS,
  buildPlanCatalog,
  type BillingInterval,
  type CatalogCoupon,
  type ModuleCatalog,
} from "@crossengin/operate-runtime";

import { CliUsageError } from "./cli.js";
import { readFlagJsonFile } from "./flag-json-file.js";

export interface StripeCatalogClient {
  retrieveProduct(
    id: string,
  ): Promise<{ readonly id: string; readonly name: string | null } | null>;
  createProduct(input: {
    readonly id: string;
    readonly name: string;
    readonly metadata?: Readonly<Record<string, string>>;
  }): Promise<void>;
  listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]>;
  createPrice(input: {
    readonly productId: string;
    readonly currency: string;
    readonly lookupKey: string;
    readonly interval: "month" | "year";
    readonly unitAmount: number;
    readonly meterId?: string;
    readonly nickname?: string;
    readonly metadata?: Readonly<Record<string, string>>;
  }): Promise<StripePriceSummary>;
  retrieveCoupon(id: string): Promise<StripeCouponSummary | null>;
  createCoupon(input: CreateCouponInput): Promise<void>;
  listMeters(): Promise<readonly StripeMeterSummary[]>;
  createMeter(input: {
    readonly displayName: string;
    readonly eventName: string;
  }): Promise<StripeMeterSummary>;
}

export const CATALOG_ACTION_STATES = ["exists", "created", "would_create", "mismatch"] as const;
export type CatalogActionState = (typeof CATALOG_ACTION_STATES)[number];

export interface CatalogAction {
  readonly kind: "product" | "meter" | "price" | "coupon";
  /** The product or coupon id, the meter's event name, or the price's lookup key. */
  readonly key: string;
  readonly state: CatalogActionState;
  readonly detail: string | null;
}

export interface CatalogSetupReport {
  readonly applied: boolean;
  readonly actions: readonly CatalogAction[];
  /** False when any object exists in a shape that differs from the catalog. */
  readonly ok: boolean;
}

/** The AI overage price bills one cent per unit; the meter's value is cents of charge (cost plus 20%). */
export const AI_OVERAGE_UNIT_AMOUNT_CENTS = 1;

export const STRIPE_CATALOG_CURRENCY = "usd";

export async function setUpStripeCatalog(
  client: StripeCatalogClient,
  catalog: ModuleCatalog,
  opts: { readonly apply: boolean },
): Promise<CatalogSetupReport> {
  const actions: CatalogAction[] = [];
  const add = (a: CatalogAction): void => {
    actions.push(a);
  };

  const products: { id: string; name: string; metadata: Record<string, string> }[] =
    catalog.modules.map((m) => ({
      id: catalog.productId(m.id),
      name: m.name,
      metadata: { crossengin_module: m.id },
    }));
  products.push({
    id: catalog.aiOverageProductId(),
    name: "AI use past the allowance",
    metadata: { crossengin_kind: "ai_overage" },
  });
  for (const p of products) {
    if ((await client.retrieveProduct(p.id)) !== null) {
      add({ kind: "product", key: p.id, state: "exists", detail: null });
    } else if (opts.apply) {
      await client.createProduct(p);
      add({ kind: "product", key: p.id, state: "created", detail: p.name });
    } else {
      add({ kind: "product", key: p.id, state: "would_create", detail: p.name });
    }
  }

  const meters = await client.listMeters();
  let meterId: string | null =
    meters.find((m) => m.eventName === AI_OVERAGE_METER_EVENT_NAME)?.id ?? null;
  if (meterId !== null) {
    add({ kind: "meter", key: AI_OVERAGE_METER_EVENT_NAME, state: "exists", detail: meterId });
  } else if (opts.apply) {
    meterId = (
      await client.createMeter({
        displayName: "AI use past the allowance (cents)",
        eventName: AI_OVERAGE_METER_EVENT_NAME,
      })
    ).id;
    add({ kind: "meter", key: AI_OVERAGE_METER_EVENT_NAME, state: "created", detail: meterId });
  } else {
    add({ kind: "meter", key: AI_OVERAGE_METER_EVENT_NAME, state: "would_create", detail: null });
  }

  interface WantedPrice {
    readonly productId: string;
    readonly lookupKey: string;
    readonly interval: BillingInterval;
    readonly unitAmount: number;
    readonly metered: boolean;
    readonly nickname: string;
    readonly metadata: Record<string, string>;
  }
  const wanted: WantedPrice[] = [];
  for (const m of catalog.modules) {
    for (const b of m.bands) {
      for (const interval of BILLING_INTERVALS) {
        const unitAmount = catalog.unitAmountCents(m.id, b.id, interval);
        if (unitAmount === null || b.maxUsers === null) continue;
        wanted.push({
          productId: catalog.productId(m.id),
          lookupKey: catalog.lookupKey(m.id, b.id, interval),
          interval,
          unitAmount,
          metered: false,
          nickname: `${m.name}, up to ${b.maxUsers.toString()} users, per ${interval}`,
          metadata: {
            crossengin_module: m.id,
            crossengin_band: b.id,
            crossengin_max_users: b.maxUsers.toString(),
          },
        });
      }
    }
  }
  for (const interval of BILLING_INTERVALS) {
    wanted.push({
      productId: catalog.aiOverageProductId(),
      lookupKey: catalog.aiOverageLookupKey(interval),
      interval,
      unitAmount: AI_OVERAGE_UNIT_AMOUNT_CENTS,
      metered: true,
      nickname: `AI use past the allowance, billed per ${interval}`,
      metadata: { crossengin_kind: "ai_overage" },
    });
  }

  const existing = new Map<string, StripePriceSummary>();
  for (const p of await client.listPricesByLookupKeys(wanted.map((w) => w.lookupKey))) {
    if (p.lookupKey !== null) existing.set(p.lookupKey, p);
  }
  for (const w of wanted) {
    const found = existing.get(w.lookupKey);
    if (found !== undefined) {
      const differences: string[] = [];
      if (found.unitAmount !== w.unitAmount)
        differences.push(`amount ${String(found.unitAmount)} ≠ ${w.unitAmount.toString()}`);
      if (found.currency !== STRIPE_CATALOG_CURRENCY)
        differences.push(`currency ${String(found.currency)}`);
      if (found.recurringInterval !== w.interval)
        differences.push(`interval ${String(found.recurringInterval)}`);
      if ((found.usageType === "metered") !== w.metered)
        differences.push(`usage ${String(found.usageType)}`);
      add(
        differences.length === 0
          ? { kind: "price", key: w.lookupKey, state: "exists", detail: found.id }
          : {
              kind: "price",
              key: w.lookupKey,
              state: "mismatch",
              detail: `${found.id}: ${differences.join(", ")}`,
            },
      );
      continue;
    }
    if (!opts.apply || (w.metered && meterId === null)) {
      add({
        kind: "price",
        key: w.lookupKey,
        state: "would_create",
        detail: `${w.unitAmount.toString()} cents per ${w.interval}`,
      });
      continue;
    }
    const created = await client.createPrice({
      productId: w.productId,
      currency: STRIPE_CATALOG_CURRENCY,
      lookupKey: w.lookupKey,
      interval: w.interval,
      unitAmount: w.unitAmount,
      ...(w.metered && meterId !== null ? { meterId } : {}),
      nickname: w.nickname,
      metadata: w.metadata,
    });
    add({ kind: "price", key: w.lookupKey, state: "created", detail: created.id });
  }

  for (const coupon of catalog.coupons) {
    const products = catalog.couponProductIds(coupon);
    const found = await client.retrieveCoupon(coupon.id);
    if (found !== null) {
      const differences = couponDifferences(found, coupon, products);
      add(
        differences.length === 0
          ? { kind: "coupon", key: coupon.id, state: "exists", detail: null }
          : { kind: "coupon", key: coupon.id, state: "mismatch", detail: differences.join(", ") },
      );
    } else if (opts.apply) {
      await client.createCoupon({
        id: coupon.id,
        name: coupon.name,
        percentOff: coupon.percentOff,
        duration: coupon.duration,
        ...(coupon.durationInMonths !== undefined
          ? { durationInMonths: coupon.durationInMonths }
          : {}),
        ...(products !== null ? { appliesToProducts: products } : {}),
        ...(Object.keys(coupon.metadata).length > 0 ? { metadata: coupon.metadata } : {}),
      });
      add({ kind: "coupon", key: coupon.id, state: "created", detail: null });
    } else {
      add({
        kind: "coupon",
        key: coupon.id,
        state: "would_create",
        detail: describeCoupon(coupon, products),
      });
    }
  }

  return { applied: opts.apply, actions, ok: actions.every((a) => a.state !== "mismatch") };
}

/** What a coupon gives, as the plan prints it: `100% off, once, on crossengin_crm_pharma`. */
function describeCoupon(coupon: CatalogCoupon, products: readonly string[] | null): string {
  const duration =
    coupon.duration === "repeating"
      ? `for ${String(coupon.durationInMonths)} months`
      : coupon.duration;
  return `${coupon.percentOff.toString()}% off, ${duration}${products === null ? "" : `, on ${products.join(" ")}`}`;
}

/**
 * How a coupon Stripe holds differs from the catalog's, or `[]` (ADR-0536). Every term that decides
 * what a customer is charged is compared — the percentage, the duration and its months, and the
 * products it is limited to (as a set; null and a list are different answers, because an unrestricted
 * coupon discounts the ERP lines on a subscription too) — and so is every metadata key the catalog
 * declares. A difference is **reported and never repaired**: Stripe cannot change a coupon's terms,
 * and the only remedy for wrong terms is a new id, which is a pricing decision. Name and metadata keys
 * the catalog does not declare are not compared, because both are editable in the Stripe dashboard and
 * an annotation there is not a wrong coupon.
 */
export function couponDifferences(
  found: StripeCouponSummary,
  coupon: CatalogCoupon,
  products: readonly string[] | null,
): readonly string[] {
  const differences: string[] = [];
  if (found.percentOff !== coupon.percentOff) {
    differences.push(`percent off ${String(found.percentOff)} ≠ ${coupon.percentOff.toString()}`);
  }
  if (found.duration !== coupon.duration)
    differences.push(`duration ${String(found.duration)} ≠ ${coupon.duration}`);
  const months = coupon.durationInMonths ?? null;
  if (found.durationInMonths !== months) {
    differences.push(`duration in months ${String(found.durationInMonths)} ≠ ${String(months)}`);
  }
  const sameProducts =
    found.appliesToProducts === null || products === null
      ? found.appliesToProducts === products
      : found.appliesToProducts.length === products.length &&
        [...found.appliesToProducts].sort().join(" ") === [...products].sort().join(" ");
  if (!sameProducts) {
    const shown = (p: readonly string[] | null): string =>
      p === null ? "every product" : p.join(" ");
    differences.push(`applies to ${shown(found.appliesToProducts)} ≠ ${shown(products)}`);
  }
  for (const [key, value] of Object.entries(coupon.metadata)) {
    if (found.metadata[key] !== value) {
      differences.push(
        `metadata ${key} ${JSON.stringify(found.metadata[key] ?? null)} ≠ ${JSON.stringify(value)}`,
      );
    }
  }
  return differences;
}

export function formatCatalogSetupReport(report: CatalogSetupReport): string {
  const counts = new Map<CatalogActionState, number>();
  for (const a of report.actions) counts.set(a.state, (counts.get(a.state) ?? 0) + 1);
  const lines = report.actions
    .filter((a) => a.state !== "exists")
    .map(
      (a) =>
        `  ${a.state.padEnd(12)} ${a.kind.padEnd(7)} ${a.key}${a.detail !== null ? `  (${a.detail})` : ""}`,
    );
  const summary = CATALOG_ACTION_STATES.map((s) => `${(counts.get(s) ?? 0).toString()} ${s}`).join(
    ", ",
  );
  const head = report.applied
    ? "stripe-catalog --apply"
    : "stripe-catalog (plan only; pass --apply to create)";
  const tail = report.ok
    ? ""
    : "\nA mismatched object was left alone: a Stripe price's amount and a coupon's terms cannot be changed. Archive the price and run again, delete the coupon or give the catalog's coupon a new id, or keep it deliberately.";
  return `${head}: ${summary}\n${lines.join("\n")}${tail}\n`;
}

export interface StripeCatalogCommandOptions {
  readonly help: boolean;
  readonly apply: boolean;
  readonly planCatalogFile: string | null;
  readonly format: "human" | "json";
}

export function parseStripeCatalogArgs(argv: readonly string[]): StripeCatalogCommandOptions {
  let help = false;
  let apply = false;
  let planCatalogFile: string | null = null;
  let format: "human" | "json" = "human";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--apply") apply = true;
    else if (arg === "--plan-catalog") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--"))
        throw new CliUsageError("--plan-catalog requires a file");
      planCatalogFile = v;
      i += 1;
    } else if (arg === "--format") {
      const v = argv[i + 1];
      if (v !== "human" && v !== "json") throw new CliUsageError("--format must be human or json");
      format = v;
      i += 1;
    } else {
      throw new CliUsageError(`stripe-catalog: unknown argument '${String(arg)}'`);
    }
  }
  return { help, apply, planCatalogFile, format };
}

export const stripeCatalogHelpText = `operate-server stripe-catalog — create the Stripe products and prices module billing reads

Usage:
  operate-server stripe-catalog [--apply] [--plan-catalog <file.json>] [--format human|json]

Reads the Stripe secret key from STRIPE_API_KEY (or STRIPE_SECRET_KEY; if both are set they must
agree), never from argv. Without --apply it reads Stripe and says what it would create. With it, it
creates the three module products, the AI overage product, the thirty listed module x band x
interval prices (annual at ten months' price), the two metered AI overage prices and their Billing
Meter, and the catalog's coupons (the non-profit one and the Pharma CRM's first month free, which is
limited to the CRM product). A second run creates nothing. A price that exists with another amount,
or a coupon with other terms, products or declared metadata, is reported and left alone. --plan-catalog reads a document's modules section instead of the
built-in accepted catalog. STRIPE_API_BASE_URL points the command at another Stripe-compatible API
(https, or http on loopback only). Exit 0 when everything matches, 1 on a mismatch or a failure.
`;

/** Which variable holds the key; refuses two that differ, so a run cannot silently use the wrong account. */
export function resolveStripeCatalogKey(env: Readonly<Record<string, string | undefined>>): string {
  const a = env["STRIPE_API_KEY"]?.trim() ?? "";
  const b = env["STRIPE_SECRET_KEY"]?.trim() ?? "";
  if (a !== "" && b !== "" && a !== b) {
    throw new CliUsageError(
      "STRIPE_API_KEY and STRIPE_SECRET_KEY are both set and differ; set one",
    );
  }
  const key = a !== "" ? a : b;
  if (key === "")
    throw new CliUsageError(
      "stripe-catalog needs STRIPE_API_KEY (or STRIPE_SECRET_KEY) in the environment",
    );
  return key;
}

/**
 * The Stripe API base, or Stripe's own when unset. Https, or plain http on a loopback host only: a
 * Stripe secret key must not cross a network in the clear, and a local fake or stripe-mock is the one
 * legitimate reason to change it.
 */
export function resolveStripeApiBaseUrl(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`STRIPE_API_BASE_URL is not a URL: ${raw}`);
  }
  const loopback =
    url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("STRIPE_API_BASE_URL must be https, or http on a loopback host");
  }
  return url.toString().replace(/\/$/, "");
}

export interface StripeCatalogCommandIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** For tests: the transport the Stripe client uses. Production uses the global fetch. */
  readonly fetchImpl?: FetchLike;
}

/**
 * The whole subcommand: parse, resolve the key and the API base from the environment, read the
 * catalog, set up. Exit 0 when every object matches, 1 on a mismatch or a Stripe failure, 2 on a
 * usage error. The key is never printed.
 */
export async function runStripeCatalogCommand(
  argv: readonly string[],
  io: StripeCatalogCommandIo,
): Promise<number> {
  let options: StripeCatalogCommandOptions;
  let apiKey: string;
  let baseUrl: string | null;
  try {
    options = parseStripeCatalogArgs(argv);
    if (options.help) {
      io.stdout(stripeCatalogHelpText);
      return 0;
    }
    apiKey = resolveStripeCatalogKey(io.env);
    baseUrl = resolveStripeApiBaseUrl(io.env["STRIPE_API_BASE_URL"]);
  } catch (err) {
    if (err instanceof CliUsageError || err instanceof Error) {
      io.stderr(`error: ${err.message}\n\n${stripeCatalogHelpText}`);
      return 2;
    }
    throw err;
  }
  const catalog =
    options.planCatalogFile !== null
      ? (buildPlanCatalog(await readFlagJsonFile("--plan-catalog", options.planCatalogFile))
          .modules ?? ACCEPTED_MODULE_CATALOG)
      : ACCEPTED_MODULE_CATALOG;
  const client = new StripeClient({
    apiKey,
    ...(baseUrl !== null ? { baseUrl } : {}),
    ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
  });
  let report: CatalogSetupReport;
  try {
    report = await setUpStripeCatalog(client, catalog, { apply: options.apply });
  } catch (err) {
    io.stderr(`stripe-catalog: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  io.stdout(
    options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatCatalogSetupReport(report),
  );
  return report.ok ? 0 : 1;
}
