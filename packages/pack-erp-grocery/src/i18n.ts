import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_GROCERY_ROLES } from "./roles.js";

/**
 * The grocery pack's labels in Arabic (ADR-0551), under the keys `@crossengin/kernel`'s
 * `manifest/labels.ts` defines: a perishable lot is a دفعة سريعة التلف, putting it out is وضع على
 * الرف, and the supplier of fresh goods is a مورد أغذية — named apart from core's `Vendor` (مورد)
 * so the two lists do not read the same in one console.
 *
 * Grocery extends retail, which extends core, so the bundle carries only what neither ancestor's
 * does: a generic key here would replace theirs in the merge and relabel their entities too. Where
 * an ancestor's generic word is wrong for a grocery entity — a lot (دفعة) is feminine, where core's
 * `value.received` and `value.expired` agree with a masculine noun — the label is given on the
 * grocery entity alone.
 */
export const ERP_GROCERY_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.Supplier": "موردو الأغذية",
  "entity.Supplier.singular": "مورد أغذية",
  "entity.PerishableLot": "الدفعات سريعة التلف",
  "entity.PerishableLot.singular": "دفعة سريعة التلف",

  // ---- fields --------------------------------------------------------------------------------
  "field.cost_per_unit": "التكلفة لكل وحدة",
  "field.expiration_date": "تاريخ انتهاء الصلاحية",
  "field.lot_code": "رمز الدفعة",
  "field.payment_terms_days": "مدة السداد (بالأيام)",
  "field.received_at": "تاريخ الاستلام",
  "field.supplier_id": "مورد الأغذية",

  // ---- enum values ---------------------------------------------------------------------------
  "value.on_shelf": "على الرف",
  "value.depleted": "نافدة",

  // ---- transitions ---------------------------------------------------------------------------
  "transition.shelve": "وضع على الرف",
  "transition.deplete": "تسجيل النفاد",

  // ---- where an ancestor's generic word is wrong for a grocery entity ----------------------
  // دفعة is feminine; core's values agree with a masculine noun.
  "entity.PerishableLot.field.state.value.received": "مستلَمة",
  "entity.PerishableLot.field.state.value.expired": "منتهية الصلاحية",
  // Core's `transition.expire` ends a contract's validity; here a lot is recorded as expired.
  "entity.PerishableLot.transition.expire": "تسجيل انتهاء الصلاحية",
  // Core's `field.account_id` reads "customer account"; a supplier's account is the one it is paid through.
  "entity.Supplier.field.account_id": "الحساب المرتبط",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.grocery_admin.description":
    "صلاحيات كاملة على موردي الأغذية والدفعات سريعة التلف، بما في ذلك تكلفة الدفعة.",
  "role.receiving_clerk.description":
    "يستلم الدفعات سريعة التلف ويضعها على الرف، ويطّلع على الموردين دون تكلفة الدفعة.",
};

/** The English twin of every Arabic key: what the console showed before, so English is unchanged. */
function englishFor(key: string): string {
  const derived = derivedEnglishLabel(key);
  if (derived !== null) return derived;
  const role = /^role\.([a-z0-9_]+)\.description$/.exec(key)?.[1];
  const description =
    role === undefined
      ? undefined
      : Object.values(ERP_GROCERY_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-grocery i18n: no English for '${key}'`);
}

/**
 * The grocery pack's `i18n` section: an English and an Arabic bundle with the same keys, merged over
 * retail's and core's by `resolveManifest`.
 */
export function buildErpGroceryI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_GROCERY_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_GROCERY_ARABIC_LABELS } },
  };
}
