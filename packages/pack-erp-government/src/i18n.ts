import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_GOVERNMENT_ROLES } from "./roles.js";

/**
 * The government pack's labels in Arabic (ADR-0551), under the keys `@crossengin/kernel`'s
 * `manifest/labels.ts` defines, in the words a Gulf or Egyptian government service centre uses: a
 * citizen's case is a معاملة, a permit is a تصريح, the service-level deadline is الموعد المستهدف
 * للإنجاز, and constituent services are خدمات المواطنين.
 *
 * The bundle carries only what ERP Core's does not, because a generic key here would replace core's
 * in the merge and relabel core's entities too. Where core's generic word is wrong for a government
 * entity — core's `field.fee_amount` is a bank's charge, a case (معاملة) is feminine where core's
 * status words agree with a masculine noun, and core's `value.building` and `value.vehicle` are
 * plural asset categories rather than a permit's kind — the label is given on the government entity
 * alone, which the lookup reads first.
 */
export const ERP_GOVERNMENT_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.Citizen": "المواطنون",
  "entity.Citizen.singular": "مواطن",
  "entity.Case": "المعاملات",
  "entity.Case.singular": "معاملة",
  "entity.Permit": "التصاريح",
  "entity.Permit.singular": "تصريح",

  // ---- departments ---------------------------------------------------------------------------
  "module.constituent-services": "خدمات المواطنين",
  "module.case-management": "إدارة المعاملات",
  "module.licensing-permits": "التراخيص والتصاريح",

  // ---- fields --------------------------------------------------------------------------------
  "field.mailing_address": "العنوان البريدي",
  "field.citizen_id": "المواطن",
  "field.case_number": "رقم المعاملة",
  "field.summary": "الملخص",
  "field.opened_at": "تاريخ فتح المعاملة",
  "field.sla_due_at": "الموعد المستهدف للإنجاز",
  "field.permit_number": "رقم التصريح",
  "field.permit_type": "نوع التصريح",
  "field.issued_at": "تاريخ الإصدار",
  "field.expires_at": "تاريخ الانتهاء",

  // ---- enum values ---------------------------------------------------------------------------
  "value.benefits": "إعانات اجتماعية",
  "value.licensing": "تراخيص",
  "value.housing": "إسكان",
  "value.intake": "قيد الاستلام",
  "value.under_review": "قيد المراجعة",
  "value.denied": "مرفوضة",
  "value.business": "نشاط تجاري",
  "value.issued": "صادر",
  "value.revoked": "مسحوب",

  // ---- transitions ---------------------------------------------------------------------------
  "transition.submit_for_review": "إحالة للمراجعة",
  "transition.deny": "رفض",

  // ---- where core's generic word is wrong for a government entity ---------------------------
  // معاملة is feminine; core's `value.approved` and `value.closed` are masculine.
  "entity.Case.field.state.value.approved": "معتمدة",
  "entity.Case.field.state.value.closed": "مغلقة",
  // A case category names a subject (الضرائب), where core's `value.tax` is an adjective (ضريبي).
  "entity.Case.field.category.value.tax": "ضرائب",
  // Core's `field.fee_amount` is a bank's charge on a payment (الرسوم البنكية).
  "entity.Permit.field.fee_amount": "رسوم التصريح",
  // A permit's kind: a building permit, a vehicle permit — core's plural asset categories read wrong.
  "entity.Permit.field.permit_type.value.building": "بناء",
  "entity.Permit.field.permit_type.value.vehicle": "مركبة",
  "entity.Permit.field.status.value.expired": "منتهي الصلاحية",
  "entity.Permit.field.permit_type.value.other": "آخر",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.gov_admin.description":
    "صلاحيات كاملة على المواطنين والمعاملات والتصاريح، بما في ذلك المعرّفات الخاضعة للتنظيم.",
  "role.case_worker.description": "يفتح معاملات المواطنين ويتابعها عبر مراحل مراجعتها.",
  "role.permit_officer.description":
    "يُصدر التصاريح ويديرها، ويطّلع على بيانات المواطنين دون رقم الهوية الوطنية.",
  "role.gov_auditor.description":
    "رقابة باطلاع فقط على المواطنين والمعاملات والتصاريح لأغراض الامتثال.",
};

/** The English name of each department key, which a key alone cannot derive. */
const MODULE_ENGLISH: Readonly<Record<string, string>> = {
  "module.constituent-services": "Constituent Services",
  "module.case-management": "Case Management",
  "module.licensing-permits": "Licensing & Permits",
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
      : Object.values(ERP_GOVERNMENT_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-government i18n: no English for '${key}'`);
}

/**
 * The government pack's `i18n` section: an English and an Arabic bundle with the same keys, merged
 * over core's by `resolveManifest`.
 */
export function buildErpGovernmentI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_GOVERNMENT_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_GOVERNMENT_ARABIC_LABELS } },
  };
}
