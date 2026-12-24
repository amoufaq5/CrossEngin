import { z } from "zod";

/*
 * The accepted subscription model as data (ADR-0524): billing per company, by module and user band.
 *
 * A company holds one Stripe subscription with one line (subscription item) per module it buys, and
 * each line's price names the module, the user band and the interval. This module is the one place
 * that knows the shape: which modules exist, which bands each has and how many users each band
 * admits, what each costs, and how a Stripe price is recognised as one of them. The webhook reads a
 * subscription's lines through it, the band reconciler asks it which band a user count needs, and
 * the Stripe set-up command creates the products and prices it describes — three readers of one
 * declaration, so a band's cap and its price cannot be stated twice and disagree.
 *
 * Nothing here talks to Stripe and nothing here is a default for a deployment's behaviour: it
 * answers questions about prices, and it is consulted only where module billing is configured.
 */

export const BILLING_MODULE_IDS = ["erp_core", "erp_industry_pack", "crm_pharma"] as const;
export type BillingModuleId = (typeof BILLING_MODULE_IDS)[number];

export const BILLING_INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

/**
 * The user bands, smallest first. `quoted` is the band past the largest capped one: it has no list
 * price and no fixed cap, and a company there is on a price written for it.
 */
export const USER_BAND_IDS = ["u10", "u25", "u50", "u100", "u200", "quoted"] as const;
export type UserBandId = (typeof USER_BAND_IDS)[number];

/** Which product counts a module's users. The ERP counts its own memberships; the CRM counts its own. */
export const MODULE_USER_COUNTERS = ["erp", "crm"] as const;
export type ModuleUserCounter = (typeof MODULE_USER_COUNTERS)[number];

/** An annual price is this many months of the monthly one (ten months' price for twelve). */
export const ANNUAL_PRICE_MONTHS = 10;

/** AI use past a company's allowance is billed at cost plus this fraction. */
export const AI_OVERAGE_MARKUP = 0.2;

/** The Stripe Billing Meter the AI overage is reported to; its value is cents of charge. */
export const AI_OVERAGE_METER_EVENT_NAME = "crossengin_ai_overage";

/** The prefix every catalogued Stripe lookup key, product id and coupon id carries. */
export const STRIPE_CATALOG_PREFIX = "crossengin";

/**
 * The subscription-item metadata key on an `erp_industry_pack` line naming the pack it sells, by its
 * `--pack` alias (`crossengin_pack: erp-retail`; ADR-0527). On the line and not on its price: the
 * prices are per band and shared by every pack, and a line's metadata survives the band reconciler
 * changing its price, so the pack's name lives on the one record of the sale and nowhere else.
 */
export const INDUSTRY_PACK_ITEM_METADATA_KEY = "crossengin_pack";

/** The longest pack name a line may carry; a longer value is recorded as naming no pack. */
export const INDUSTRY_PACK_NAME_MAX_LENGTH = 100;

/** The pack an industry-pack line's own metadata names, or null when it names none readable. */
export function industryPackNamedBy(
  itemMetadata: Readonly<Record<string, string>> | undefined,
): string | null {
  const raw = itemMetadata?.[INDUSTRY_PACK_ITEM_METADATA_KEY];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 || trimmed.length > INDUSTRY_PACK_NAME_MAX_LENGTH ? null : trimmed;
}

export const UserBandSchema = z
  .object({
    id: z.enum(USER_BAND_IDS),
    /** The most users the band admits; null only for `quoted`, whose cap is the quote's. */
    maxUsers: z.number().int().positive().nullable(),
    /** The list price per month in whole US dollars; null only for `quoted`. */
    monthlyUsd: z.number().int().positive().nullable(),
  })
  .strict()
  .superRefine((b, ctx) => {
    const quoted = b.id === "quoted";
    if (quoted !== (b.maxUsers === null) || quoted !== (b.monthlyUsd === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "only the quoted band has no cap and no list price, and it has neither",
        path: ["id"],
      });
    }
  });
export type UserBand = z.infer<typeof UserBandSchema>;

export const BillingModuleSchema = z
  .object({
    id: z.enum(BILLING_MODULE_IDS),
    name: z.string().min(1),
    counts: z.enum(MODULE_USER_COUNTERS),
    /** The module a company must also hold (an add-on's base), or null. */
    requires: z.enum(BILLING_MODULE_IDS).nullable(),
    /** Feature flags a line of this module grants, merged into the entitlement. */
    features: z.array(z.string().min(1)).default([]),
    bands: z.array(UserBandSchema).min(1),
  })
  .strict();
export type BillingModule = z.infer<typeof BillingModuleSchema>;

/** The coupon durations Stripe offers; the catalog's coupons use its words. */
export const CATALOG_COUPON_DURATIONS = ["once", "repeating", "forever"] as const;
export type CatalogCouponDuration = (typeof CATALOG_COUPON_DURATIONS)[number];

/**
 * A coupon the set-up command creates (ADR-0536), beside the non-profit one. `appliesToModules`
 * limits the discount to those modules' products, which the catalog resolves through its own
 * `productId` so a coupon names a module and never a Stripe id the command did not choose; absent,
 * the coupon discounts every line. Name and metadata within Stripe's own limits (40 characters for a
 * coupon name; 50 metadata keys of at most 40 characters with values of at most 500), so a catalog
 * that would be refused by Stripe at `--apply` is refused here instead.
 */
export const CatalogCouponSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    name: z.string().min(1).max(40),
    percentOff: z.number().positive().max(100),
    duration: z.enum(CATALOG_COUPON_DURATIONS),
    durationInMonths: z.number().int().positive().max(1200).optional(),
    appliesToModules: z.array(z.enum(BILLING_MODULE_IDS)).min(1).optional(),
    metadata: z
      .record(z.string().min(1).max(40), z.string().max(500))
      .refine((m) => Object.keys(m).length <= 50, {
        message: "a coupon carries at most 50 metadata keys",
      })
      .default({}),
  })
  .strict()
  .superRefine((c, ctx) => {
    if ((c.duration === "repeating") !== (c.durationInMonths !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "durationInMonths is given exactly when the duration is repeating",
        path: ["durationInMonths"],
      });
    }
  });
export type CatalogCoupon = z.infer<typeof CatalogCouponSchema>;

/**
 * The marketplace plan tiers a paid ERP Core band can grant (ADR-0601). The marketplace's own
 * `PLAN_TIERS` also names `trial` and `non_profit`: `trial` is read from a trialing subscription and
 * never from a band, and `non_profit` is never granted, because it is a coupon a company of any size
 * holds and the marketplace ranks it below `base`. Spelled here rather than imported, because this
 * package does not depend on `@crossengin/marketplace`; the server holds the two equal by test.
 */
export const MARKETPLACE_PAID_PLAN_TIERS = ["base", "professional", "enterprise"] as const;
export type MarketplacePaidPlanTier = (typeof MARKETPLACE_PAID_PLAN_TIERS)[number];

/**
 * Which marketplace plan tier each ERP Core band grants, one entry per band and none optional, so a
 * catalog that states the mapping states it for every band it sells.
 */
const MarketplacePaidPlanTierSchema = z.enum(MARKETPLACE_PAID_PLAN_TIERS);
export const MarketplacePlanTierByBandSchema = z
  .object({
    u10: MarketplacePaidPlanTierSchema,
    u25: MarketplacePaidPlanTierSchema,
    u50: MarketplacePaidPlanTierSchema,
    u100: MarketplacePaidPlanTierSchema,
    u200: MarketplacePaidPlanTierSchema,
    quoted: MarketplacePaidPlanTierSchema,
  } satisfies Record<UserBandId, typeof MarketplacePaidPlanTierSchema>)
  .strict();

/**
 * The product default (ADR-0601), by band size: up to 25 users is `base`, 50 and 100 users are
 * `professional`, and 200 users or a quoted plan is `enterprise`. A band measures head count and not
 * features, so this is a product decision stated once rather than something derived; a deployment
 * whose packs need a different line states its own `marketplacePlanTierByErpCoreBand`.
 */
export const DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND: Readonly<
  Record<UserBandId, MarketplacePaidPlanTier>
> = Object.freeze({
  u10: "base",
  u25: "base",
  u50: "professional",
  u100: "professional",
  u200: "enterprise",
  quoted: "enterprise",
});

export const ModuleCatalogDocumentSchema = z
  .object({
    modules: z.array(BillingModuleSchema).min(1),
    /**
     * The marketplace plan tier each ERP Core band grants (ADR-0601). Optional so a catalog document
     * written before it still loads; absent, the product default applies.
     */
    marketplacePlanTierByErpCoreBand: MarketplacePlanTierByBandSchema.optional(),
    /** The monthly AI allowance in US dollars, by the company's ERP Core band. */
    aiAllowanceUsdByBand: z.record(z.enum(USER_BAND_IDS), z.number().nonnegative()),
    trial: z
      .object({
        days: z.number().int().positive().max(730),
        module: z.enum(BILLING_MODULE_IDS),
        band: z.enum(USER_BAND_IDS),
      })
      .strict(),
    nonProfitCoupon: z
      .object({ id: z.string().min(1).max(100), percentOff: z.number().positive().max(100) })
      .strict(),
    /** Coupons beyond the non-profit one, created by the set-up command (ADR-0536). */
    coupons: z.array(CatalogCouponSchema).default([]),
    /**
     * Stripe price ids this deployment already has, mapped to `<module>:<band>:<interval>`. Optional:
     * the prices `operate-server stripe-catalog` creates are recognised by their lookup key, so a
     * deployment that used it names none here.
     */
    priceIds: z
      .record(z.string().min(1), z.string().regex(/^[a-z_]+:[a-z0-9]+:(month|year)$/))
      .default({}),
  })
  .strict();
export type ModuleCatalogDocument = z.input<typeof ModuleCatalogDocumentSchema>;

/** What a Stripe price on a subscription line is, as far as this catalog can tell. */
export type ResolvedPriceLine =
  | {
      readonly kind: "module";
      readonly module: BillingModuleId;
      readonly band: UserBandId;
      readonly interval: BillingInterval;
      /** The band's cap; for `quoted`, the price's own `crossengin_max_users` metadata or null. */
      readonly maxUsers: number | null;
    }
  | { readonly kind: "ai_overage"; readonly interval: BillingInterval }
  | { readonly kind: "unknown" };

/** The facts about a Stripe price a subscription line carries, as the catalog reads them. */
export interface StripePriceFacts {
  readonly priceId: string | null;
  readonly lookupKey: string | null;
  /** `price.recurring.interval`, when present: the authority on the line's interval. */
  readonly recurringInterval: string | null;
  readonly metadata: Readonly<Record<string, string>>;
}

function isInterval(v: string | null | undefined): v is BillingInterval {
  return v === "month" || v === "year";
}

function isModule(v: string | null | undefined): v is BillingModuleId {
  return (BILLING_MODULE_IDS as readonly (string | null | undefined)[]).includes(v);
}

function isBand(v: string | null | undefined): v is UserBandId {
  return (USER_BAND_IDS as readonly (string | null | undefined)[]).includes(v);
}

function positiveInt(v: string | undefined): number | null {
  if (v === undefined || !/^[1-9][0-9]{0,6}$/.test(v)) return null;
  return Number(v);
}

export class ModuleCatalog {
  readonly modules: readonly BillingModule[];
  readonly trial: {
    readonly days: number;
    readonly module: BillingModuleId;
    readonly band: UserBandId;
  };
  readonly nonProfitCoupon: { readonly id: string; readonly percentOff: number };
  /**
   * Every coupon the set-up command creates: the non-profit one (30% off every line, for ever, as it
   * has always been created) first, then the document's own `coupons`.
   */
  readonly coupons: readonly CatalogCoupon[];
  private readonly byId: ReadonlyMap<BillingModuleId, BillingModule>;
  private readonly allowance: Readonly<Partial<Record<UserBandId, number>>>;
  private readonly planTiers: Readonly<Record<UserBandId, MarketplacePaidPlanTier>>;
  private readonly priceIds: Readonly<Record<string, string>>;

  constructor(doc: ModuleCatalogDocument) {
    const parsed = ModuleCatalogDocumentSchema.parse(doc);
    const byId = new Map<BillingModuleId, BillingModule>();
    for (const m of parsed.modules) {
      if (byId.has(m.id)) throw new Error(`module catalog: module ${m.id} is declared twice`);
      const seen = new Set<string>();
      let lastCap = 0;
      for (const b of m.bands) {
        if (seen.has(b.id)) throw new Error(`module catalog: ${m.id} declares band ${b.id} twice`);
        seen.add(b.id);
        if (b.maxUsers !== null) {
          if (b.maxUsers <= lastCap) {
            throw new Error(`module catalog: ${m.id}'s bands must be listed smallest cap first`);
          }
          lastCap = b.maxUsers;
        }
      }
      byId.set(m.id, m);
    }
    for (const m of parsed.modules) {
      if (m.requires !== null && !byId.has(m.requires)) {
        throw new Error(
          `module catalog: ${m.id} requires ${m.requires}, which the catalog does not declare`,
        );
      }
    }
    const trialModule = byId.get(parsed.trial.module);
    if (
      trialModule === undefined ||
      !trialModule.bands.some((b) => b.id === parsed.trial.band && b.maxUsers !== null)
    ) {
      throw new Error(
        "module catalog: the trial must name a declared module and one of its capped bands",
      );
    }
    this.modules = parsed.modules;
    this.byId = byId;
    this.trial = parsed.trial;
    this.nonProfitCoupon = parsed.nonProfitCoupon;
    const coupons: CatalogCoupon[] = [
      {
        id: parsed.nonProfitCoupon.id,
        name: `Non-profit ${parsed.nonProfitCoupon.percentOff.toString()}% off`,
        percentOff: parsed.nonProfitCoupon.percentOff,
        duration: "forever",
        metadata: {},
      },
      ...parsed.coupons,
    ];
    const couponIds = new Set<string>();
    for (const c of coupons) {
      if (couponIds.has(c.id)) throw new Error(`module catalog: coupon ${c.id} is declared twice`);
      couponIds.add(c.id);
      for (const m of c.appliesToModules ?? []) {
        if (!byId.has(m))
          throw new Error(
            `module catalog: coupon ${c.id} applies to ${m}, which the catalog does not declare`,
          );
      }
    }
    this.coupons = coupons;
    this.allowance = parsed.aiAllowanceUsdByBand;
    this.planTiers =
      parsed.marketplacePlanTierByErpCoreBand ?? DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND;
    this.priceIds = parsed.priceIds;
  }

  module(id: BillingModuleId): BillingModule | undefined {
    return this.byId.get(id);
  }

  band(module: BillingModuleId, band: UserBandId): UserBand | undefined {
    return this.byId.get(module)?.bands.find((b) => b.id === band);
  }

  /** The Stripe lookup key the catalogued price for this line carries. */
  lookupKey(module: BillingModuleId, band: UserBandId, interval: BillingInterval): string {
    return `${STRIPE_CATALOG_PREFIX}_${module}_${band}_${interval}`;
  }

  aiOverageLookupKey(interval: BillingInterval): string {
    return `${STRIPE_CATALOG_PREFIX}_ai_overage_${interval}`;
  }

  /** The Stripe product id the set-up command creates for a module (Stripe permits a chosen id). */
  productId(module: BillingModuleId): string {
    return `${STRIPE_CATALOG_PREFIX}_${module}`;
  }

  /** The Stripe products a coupon is limited to, from its modules; null when it discounts every line. */
  couponProductIds(coupon: CatalogCoupon): readonly string[] | null {
    return coupon.appliesToModules === undefined
      ? null
      : coupon.appliesToModules.map((m) => this.productId(m));
  }

  aiOverageProductId(): string {
    return `${STRIPE_CATALOG_PREFIX}_ai_overage`;
  }

  /**
   * The line's price in US cents for the interval: the monthly price, or `ANNUAL_PRICE_MONTHS` of it
   * for a year. Null for the quoted band, which has no list price.
   */
  unitAmountCents(
    module: BillingModuleId,
    band: UserBandId,
    interval: BillingInterval,
  ): number | null {
    const b = this.band(module, band);
    if (b === undefined || b.monthlyUsd === null) return null;
    return b.monthlyUsd * 100 * (interval === "year" ? ANNUAL_PRICE_MONTHS : 1);
  }

  /**
   * The smallest band whose cap admits `users`, or `quoted` when none does. `users` below one is the
   * smallest band: a company with nobody active still holds the band it bought.
   */
  bandForUsers(module: BillingModuleId, users: number): UserBandId {
    const m = this.byId.get(module);
    if (m === undefined) throw new Error(`module catalog: no module ${module}`);
    for (const b of m.bands) {
      if (b.maxUsers !== null && users <= b.maxUsers) return b.id;
    }
    return "quoted";
  }

  /** Whether `a` is a larger band than `b` (the order of `USER_BAND_IDS`). */
  bandIsAbove(a: UserBandId, b: UserBandId): boolean {
    return USER_BAND_IDS.indexOf(a) > USER_BAND_IDS.indexOf(b);
  }

  /** The marketplace plan tier an ERP Core band grants (ADR-0601). */
  marketplacePlanTier(band: UserBandId): MarketplacePaidPlanTier {
    return this.planTiers[band];
  }

  /** The monthly AI allowance in US dollars for an ERP Core band; the largest declared for `quoted` when it has none. */
  aiAllowanceUsd(band: UserBandId): number {
    const own = this.allowance[band];
    if (own !== undefined) return own;
    const values = Object.values(this.allowance).filter((v): v is number => typeof v === "number");
    return values.length === 0 ? 0 : Math.max(...values);
  }

  /**
   * What a Stripe price is. Three routes, in order: this deployment's explicit `priceIds`, the
   * catalogued lookup key, and the price's own `crossengin_*` metadata (how a quoted price, which has
   * no lookup key, names its module and cap). Every route is operator-controlled: a Stripe price is
   * written by whoever holds the secret key, and the webhook that carries it is signature-verified.
   * A price's `recurring.interval` is the authority on the interval, so a lookup key naming `month`
   * on a yearly price is not believed.
   */
  resolvePrice(price: StripePriceFacts): ResolvedPriceLine {
    const interval = isInterval(price.recurringInterval) ? price.recurringInterval : null;
    const explicit = price.priceId !== null ? this.priceIds[price.priceId] : undefined;
    if (explicit !== undefined) {
      const [module, band, int] = explicit.split(":");
      if (
        isModule(module) &&
        isBand(band) &&
        isInterval(int) &&
        (interval === null || interval === int)
      ) {
        return this.moduleLine(module, band, int, price.metadata);
      }
    }
    if (price.lookupKey !== null) {
      if (
        price.lookupKey === this.aiOverageLookupKey("month") ||
        price.lookupKey === this.aiOverageLookupKey("year")
      ) {
        const keyed = price.lookupKey.endsWith("_year") ? "year" : "month";
        if (interval === null || interval === keyed) return { kind: "ai_overage", interval: keyed };
      }
      for (const m of this.modules) {
        for (const b of m.bands) {
          for (const int of BILLING_INTERVALS) {
            if (
              price.lookupKey === this.lookupKey(m.id, b.id, int) &&
              (interval === null || interval === int)
            ) {
              return this.moduleLine(m.id, b.id, int, price.metadata);
            }
          }
        }
      }
    }
    const md = price.metadata;
    if (md["crossengin_kind"] === "ai_overage" && interval !== null)
      return { kind: "ai_overage", interval };
    const module = md["crossengin_module"];
    const band = md["crossengin_band"];
    if (isModule(module) && isBand(band) && interval !== null && this.byId.has(module)) {
      return this.moduleLine(module, band, interval, md);
    }
    return { kind: "unknown" };
  }

  private moduleLine(
    module: BillingModuleId,
    band: UserBandId,
    interval: BillingInterval,
    metadata: Readonly<Record<string, string>>,
  ): ResolvedPriceLine {
    const declared = this.band(module, band);
    if (!this.byId.has(module)) return { kind: "unknown" };
    // A quoted line's cap is its own: the quote says how many users it was written for. Absent, the
    // line is uncapped here — nothing can move a company above a quoted band, so the cap is only read.
    const maxUsers =
      band === "quoted"
        ? positiveInt(metadata["crossengin_max_users"])
        : (declared?.maxUsers ?? null);
    return { kind: "module", module, band, interval, maxUsers };
  }
}

/**
 * One line of a company's subscription as the webhook recorded it (ADR-0524). `kind` is what the
 * catalog made of the line's price at the time; `module`, `band` and `interval` are set exactly when
 * it is a module line. Stored as given, so a later catalog change does not rewrite what was billed.
 */
export interface SubscriptionLine {
  readonly itemId: string;
  readonly priceId: string | null;
  readonly lookupKey: string | null;
  readonly kind: "module" | "ai_overage" | "unknown";
  readonly module: BillingModuleId | null;
  readonly band: UserBandId | null;
  readonly interval: BillingInterval | null;
  readonly quantity: number | null;
  /** The band's cap when the line was recorded; null for an uncapped quoted line and for non-module lines. */
  readonly maxUsers: number | null;
  /** ISO 8601, or null when Stripe gave none for the line. */
  readonly currentPeriodEnd: string | null;
  /**
   * The pack an `erp_industry_pack` line sells, from its item metadata (ADR-0527); null when the line
   * names none. Present only on such lines, and absent on every line recorded before ADR-0527.
   * Recorded as given: whether this deployment sells the pack is the industry-pack service's question.
   */
  readonly pack?: string | null;
}

export const SubscriptionLineSchema = z
  .object({
    itemId: z.string().min(1),
    priceId: z.string().min(1).nullable(),
    lookupKey: z.string().min(1).nullable(),
    kind: z.enum(["module", "ai_overage", "unknown"]),
    module: z.enum(BILLING_MODULE_IDS).nullable(),
    band: z.enum(USER_BAND_IDS).nullable(),
    interval: z.enum(BILLING_INTERVALS).nullable(),
    quantity: z.number().int().nonnegative().nullable(),
    maxUsers: z.number().int().positive().nullable(),
    currentPeriodEnd: z.string().datetime({ offset: true }).nullable(),
    pack: z.string().min(1).max(INDUSTRY_PACK_NAME_MAX_LENGTH).nullable().optional(),
  })
  .strict()
  .superRefine((l, ctx) => {
    const moduleFields = l.module !== null && l.band !== null && l.interval !== null;
    if ((l.kind === "module") !== moduleFields) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a module line carries module, band and interval, and only it does",
        path: ["kind"],
      });
    }
    if (l.pack !== undefined && l.module !== "erp_industry_pack") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "only an industry-pack line names a pack",
        path: ["pack"],
      });
    }
  });

/** Whether any line is a catalogued module line: such a subscription is priced by module and band. */
export function isModulePriced(lines: readonly SubscriptionLine[] | undefined): boolean {
  return lines !== undefined && lines.some((l) => l.kind === "module");
}

export function buildModuleCatalog(doc: unknown): ModuleCatalog {
  return new ModuleCatalog(ModuleCatalogDocumentSchema.parse(doc));
}

/**
 * The accepted model (ADR-0524): prices per company per month in US dollars, annual at ten months'
 * price, a 30-day trial of ERP Core at the 10-user band, 30% off for non-profits, and an AI allowance
 * by ERP Core band. ATS is not sold and is not declared.
 */
export const ACCEPTED_MODULE_CATALOG_DOCUMENT: ModuleCatalogDocument = Object.freeze({
  modules: [
    {
      id: "erp_core",
      name: "ERP Core",
      counts: "erp",
      requires: null,
      features: ["erp_core"],
      bands: [
        { id: "u10", maxUsers: 10, monthlyUsd: 149 },
        { id: "u25", maxUsers: 25, monthlyUsd: 299 },
        { id: "u50", maxUsers: 50, monthlyUsd: 499 },
        { id: "u100", maxUsers: 100, monthlyUsd: 899 },
        { id: "u200", maxUsers: 200, monthlyUsd: 1490 },
        { id: "quoted", maxUsers: null, monthlyUsd: null },
      ],
    },
    {
      id: "erp_industry_pack",
      name: "Industry pack add-on",
      counts: "erp",
      requires: "erp_core",
      features: ["erp_industry_pack"],
      bands: [
        { id: "u10", maxUsers: 10, monthlyUsd: 99 },
        { id: "u25", maxUsers: 25, monthlyUsd: 179 },
        { id: "u50", maxUsers: 50, monthlyUsd: 249 },
        { id: "u100", maxUsers: 100, monthlyUsd: 399 },
        { id: "u200", maxUsers: 200, monthlyUsd: 590 },
        { id: "quoted", maxUsers: null, monthlyUsd: null },
      ],
    },
    {
      id: "crm_pharma",
      name: "Pharma CRM",
      counts: "crm",
      requires: null,
      features: ["crm_pharma"],
      bands: [
        { id: "u10", maxUsers: 10, monthlyUsd: 199 },
        { id: "u25", maxUsers: 25, monthlyUsd: 399 },
        { id: "u50", maxUsers: 50, monthlyUsd: 699 },
        { id: "u100", maxUsers: 100, monthlyUsd: 1199 },
        { id: "u200", maxUsers: 200, monthlyUsd: 1990 },
        { id: "quoted", maxUsers: null, monthlyUsd: null },
      ],
    },
  ],
  aiAllowanceUsdByBand: { u10: 10, u25: 25, u50: 50, u100: 100, u200: 200 },
  marketplacePlanTierByErpCoreBand: { ...DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND },
  trial: { days: 30, module: "erp_core", band: "u10" },
  nonProfitCoupon: { id: "crossengin_nonprofit_30", percentOff: 30 },
  coupons: [
    // The Pharma CRM's first month free (ADR-0536): the whole first invoice of a CRM line, and
    // nothing on an ERP line beside it on the same subscription — hence the product restriction.
    {
      id: "crossengin_crm_pharma_first_month_free",
      name: "Pharma CRM: first month free",
      percentOff: 100,
      duration: "once",
      appliesToModules: ["crm_pharma"],
      metadata: { crossengin_module: "crm_pharma", crossengin_offer: "first_month_free" },
    },
  ],
  priceIds: {},
});

export const ACCEPTED_MODULE_CATALOG = new ModuleCatalog(ACCEPTED_MODULE_CATALOG_DOCUMENT);
