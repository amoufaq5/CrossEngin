import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_RETAIL_ROLES } from "./roles.js";

/**
 * The retail pack's labels in Arabic (ADR-0551), under the keys `@crossengin/kernel`'s
 * `manifest/labels.ts` defines, in the words a Gulf or Egyptian retailer's staff use: a product is
 * منتج, a store is متجر, a basket is سلة التسوق, a cashier is أمين الصندوق.
 *
 * The bundle carries only what ERP Core's does not. The pack inherits core's bundle through
 * `meta.extends`, and an overlay's key replaces a base key in the merge, so a generic key here
 * (`value.open`) would relabel that value on every core entity too. Where core's generic word is
 * wrong for a retail entity, the label is given on the retail entity alone, which the lookup reads
 * first.
 */
export const ERP_RETAIL_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.Product": "المنتجات",
  "entity.Product.singular": "منتج",
  "entity.Store": "المتاجر",
  "entity.Store.singular": "متجر",
  "entity.OrderLine": "بنود الطلبات",
  "entity.OrderLine.singular": "بند طلب",

  // ---- fields --------------------------------------------------------------------------------
  "field.channel": "قناة البيع",
  "field.customer_email": "البريد الإلكتروني للعميل",
  "field.order_number": "رقم الطلب",
  "field.placed_at": "تاريخ تقديم الطلب",
  "field.product_id": "المنتج",
  "field.store_id": "المتجر",
  "field.unit_cost": "تكلفة الوحدة",

  // ---- enum values ---------------------------------------------------------------------------
  "value.apparel": "ملابس",
  "value.grocery": "مواد غذائية",
  "value.electronics": "إلكترونيات",
  "value.home": "مستلزمات منزلية",
  "value.temporarily_closed": "مغلق مؤقتًا",
  "value.cart": "في سلة التسوق",
  "value.placed": "مُقدَّم",
  "value.returned": "مُرتجَع",
  "value.in_store": "داخل المتجر",
  "value.online": "عبر الإنترنت",
  "value.phone": "عبر الهاتف",

  // ---- transitions ---------------------------------------------------------------------------
  "transition.place": "تقديم الطلب",
  "transition.mark_returned": "تسجيل الإرجاع",

  // ---- where core's generic word is wrong for a retail entity -------------------------------
  // Core's `value.open` agrees with a feminine noun (فرصة); متجر is masculine.
  "entity.Store.field.status.value.open": "مفتوح",
  // Core's `field.account_id` reads "customer account"; a store's account is the one it bills under.
  "entity.Store.field.account_id": "الحساب المرتبط",
  // A sales line's product is a retail product, not a core inventory item (صنف).
  "entity.Product.field.sku": "رمز المنتج",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.retail_admin.description":
    "صلاحيات كاملة على المنتجات والمتاجر وأوامر البيع، بما في ذلك التكاليف.",
  "role.store_manager.description": "يدير طلبات المتجر ومنتجاته، ويطّلع على تكاليف الشراء بالجملة.",
  "role.cashier.description":
    "يسجّل أوامر البيع عند نقطة البيع، ويطّلع على المنتجات دون تكلفة شرائها بالجملة.",
  "role.retail_analyst.description": "اطلاع فقط على المنتجات والمتاجر والطلبات لأغراض التقارير.",
};

/** The English twin of every Arabic key: what the console showed before, so English is unchanged. */
function englishFor(key: string): string {
  const derived = derivedEnglishLabel(key);
  if (derived !== null) return derived;
  const role = /^role\.([a-z0-9_]+)\.description$/.exec(key)?.[1];
  const description =
    role === undefined
      ? undefined
      : Object.values(ERP_RETAIL_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-retail i18n: no English for '${key}'`);
}

/**
 * The retail pack's `i18n` section: an English and an Arabic bundle with the same keys, merged over
 * core's by `resolveManifest`. The settings beside the bundles repeat core's, because the overlay's
 * value wins the merge.
 */
export function buildErpRetailI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_RETAIL_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_RETAIL_ARABIC_LABELS } },
  };
}
