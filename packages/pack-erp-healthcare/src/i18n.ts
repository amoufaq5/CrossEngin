import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_HEALTHCARE_ROLES } from "./roles.js";

/**
 * The healthcare pack's labels in Arabic (ADR-0551), under the keys `@crossengin/kernel`'s
 * `manifest/labels.ts` defines, in the words a Gulf or Egyptian clinic's staff use: an encounter is
 * a زيارة, the medical record number is رقم الملف الطبي, inpatient is تنويم, and a clinical
 * observation is a ملاحظة سريرية.
 *
 * The bundle carries only what ERP Core's does not, because a generic key here would replace core's
 * in the merge and relabel core's entities too. Where core's generic word is wrong for a clinical
 * entity — a visit (زيارة) and an observation (ملاحظة) are feminine, and core's status words agree
 * with a masculine noun — the label is given on the clinical entity alone, which the lookup reads
 * first.
 */
export const ERP_HEALTHCARE_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.Patient": "المرضى",
  "entity.Patient.singular": "مريض",
  "entity.Encounter": "الزيارات",
  "entity.Encounter.singular": "زيارة",
  "entity.Observation": "الملاحظات السريرية",
  "entity.Observation.singular": "ملاحظة سريرية",

  // ---- department ----------------------------------------------------------------------------
  "module.clinical": "الرعاية السريرية",

  // ---- fields --------------------------------------------------------------------------------
  "field.mrn": "رقم الملف الطبي",
  "field.sex": "الجنس",
  "field.patient_id": "المريض",
  "field.encounter_id": "الزيارة",
  "field.encounter_number": "رقم الزيارة",
  "field.encounter_type": "نوع الزيارة",
  "field.scheduled_at": "موعد الزيارة",
  "field.started_at": "وقت البدء",
  "field.ended_at": "وقت الانتهاء",
  "field.provider_name": "اسم مقدّم الرعاية",
  "field.chief_complaint": "الشكوى الرئيسية",
  "field.display": "الوصف المعروض",
  "field.value_quantity": "القيمة الرقمية",
  "field.value_unit": "وحدة القياس",
  "field.value_text": "القيمة النصية",
  "field.effective_at": "وقت الرصد",

  // ---- enum values ---------------------------------------------------------------------------
  "value.female": "أنثى",
  "value.male": "ذكر",
  "value.unknown": "غير معروف",
  "value.deceased": "متوفى",
  "value.no_show": "لم يحضر المريض",
  "value.office_visit": "زيارة عيادة",
  "value.telehealth": "رعاية صحية عن بُعد",
  "value.inpatient": "تنويم",
  "value.emergency": "طوارئ",
  "value.vital_signs": "العلامات الحيوية",
  "value.laboratory": "مختبر",
  "value.imaging": "أشعة",
  "value.exam": "فحص سريري",
  "value.registered": "مسجَّلة",
  "value.preliminary": "أولية",
  "value.final": "نهائية",

  // ---- transitions ---------------------------------------------------------------------------
  "transition.check_in": "تسجيل الوصول",
  "transition.mark_no_show": "تسجيل عدم الحضور",

  // ---- where core's generic word is wrong for a clinical entity -----------------------------
  // جنس is masculine; core's `value.other` (أخرى) agrees with a feminine category.
  "entity.Patient.field.sex.value.other": "آخر",
  // زيارة is feminine.
  "entity.Encounter.field.state.value.scheduled": "مجدولة",
  "entity.Encounter.field.state.value.in_progress": "جارية",
  "entity.Encounter.field.state.value.completed": "مكتملة",
  "entity.Encounter.field.state.value.cancelled": "ملغاة",
  "entity.Encounter.transition.complete": "إتمام الزيارة",
  "entity.Encounter.transition.cancel": "إلغاء الزيارة",
  // ملاحظة is feminine; core's `value.amended` is masculine.
  "entity.Observation.field.status.value.amended": "معدَّلة",
  // A clinical code (LOINC and the like), not core's general-purpose code.
  "entity.Observation.field.code": "الرمز السريري",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.clinical_admin.description": "صلاحيات كاملة على المرضى والزيارات والملاحظات السريرية.",
  "role.clinician.description":
    "يطّلع على بيانات المرضى، ويُجري الزيارات، ويسجّل الملاحظات السريرية (معلومات صحية محمية).",
  "role.front_desk.description": "يحجز مواعيد الزيارات ويدير البيانات الديموغرافية للمرضى.",
  "role.hipaa_auditor.description": "اطلاع فقط على السجلات السريرية لأغراض مراجعة الامتثال.",
};

/** The English name of the department key, which a key alone cannot derive. */
const MODULE_ENGLISH: Readonly<Record<string, string>> = {
  "module.clinical": "Clinical",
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
      : Object.values(ERP_HEALTHCARE_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-healthcare i18n: no English for '${key}'`);
}

/**
 * The healthcare pack's `i18n` section: an English and an Arabic bundle with the same keys, merged
 * over core's by `resolveManifest`.
 */
export function buildErpHealthcareI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_HEALTHCARE_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_HEALTHCARE_ARABIC_LABELS } },
  };
}
