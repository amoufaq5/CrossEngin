import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_CONSTRUCTION_ROLES } from "./roles.js";

/**
 * The construction pack's labels in Arabic (ADR-0551), under the keys `@crossengin/kernel`'s
 * `manifest/labels.ts` defines, in the words a Gulf or Egyptian contractor uses: a subcontractor is
 * a مقاول باطن, a site is a موقع, a bid stage is المناقصة, and the trades are named as a site
 * engineer names them (كهرباء، سباكة، خرسانة، تكييف وتهوية).
 *
 * The bundle carries only what ERP Core's does not, because a generic key here would replace core's
 * in the merge and relabel core's entities too — with one deliberate exception: this pack redefines
 * core's `project_manager` role, so the role's description key here is the description of the role
 * this pack actually serves. Without it a construction deployment showed core's services-delivery
 * description, in English as well as Arabic, beside a role that does something else.
 */
export const ERP_CONSTRUCTION_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.Subcontractor": "مقاولو الباطن",
  "entity.Subcontractor.singular": "مقاول باطن",

  // ---- department ----------------------------------------------------------------------------
  "module.procurement-vendors": "المشتريات والموردون",

  // ---- fields --------------------------------------------------------------------------------
  "field.budget_amount": "مبلغ الميزانية",
  "field.company_name": "اسم الشركة",
  "field.cost_estimate": "التكلفة التقديرية",
  "field.site_address": "عنوان الموقع",
  "field.subcontractor_id": "مقاول الباطن",
  "field.target_completion_date": "تاريخ الإنجاز المستهدف",
  "field.trade": "التخصص",

  // ---- enum values ---------------------------------------------------------------------------
  "value.bidding": "في مرحلة المناقصة",
  "value.electrical": "كهرباء",
  "value.plumbing": "سباكة",
  "value.framing": "هياكل إنشائية",
  "value.concrete": "خرسانة",
  "value.hvac": "تكييف وتهوية",
  "value.roofing": "أسقف",
  "value.masonry": "أعمال البناء بالطوب",

  // ---- transitions ---------------------------------------------------------------------------
  "transition.start_work": "بدء الأعمال",

  // ---- where core's generic word is wrong for a construction entity -------------------------
  // Core's `field.account_id` reads "customer account"; a subcontractor's account is the one it is paid through.
  "entity.Subcontractor.field.account_id": "الحساب المرتبط",
  // تخصص is masculine; core's `value.other` (أخرى) agrees with a feminine category.
  "entity.Subcontractor.field.trade.value.other": "آخر",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.construction_admin.description":
    "صلاحيات كاملة على المشاريع ومقاولي الباطن وأوامر العمل، بما في ذلك الميزانيات والتكاليف.",
  "role.project_manager.description":
    "يدير دورة حياة المشروع وأوامر العمل، ويطّلع على الميزانيات والتكاليف التقديرية.",
  "role.foreman.description":
    "يجدول أوامر العمل في الموقع ويحدّثها، ويطّلع على المشاريع دون ميزانياتها.",
  "role.cost_analyst.description": "اطلاع فقط على المشاريع وأوامر العمل والتكاليف لأغراض التقارير.",
};

/** The English name of the department key, which a key alone cannot derive. */
const MODULE_ENGLISH: Readonly<Record<string, string>> = {
  "module.procurement-vendors": "Procurement & Vendors",
};

/** The English twin of every Arabic key: what the console showed before, so English is unchanged. */
function englishFor(key: string): string {
  const derived = derivedEnglishLabel(key);
  if (derived !== null) return derived;
  const module = MODULE_ENGLISH[key];
  if (module !== undefined) return module;
  const role = /^role\.([a-z0-9_]+)\.description$/.exec(key)?.[1];
  const description =
    role === undefined
      ? undefined
      : Object.values(ERP_CONSTRUCTION_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-construction i18n: no English for '${key}'`);
}

/**
 * The construction pack's `i18n` section: an English and an Arabic bundle with the same keys, merged
 * over core's by `resolveManifest`.
 */
export function buildErpConstructionI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_CONSTRUCTION_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_CONSTRUCTION_ARABIC_LABELS } },
  };
}
