import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_EDUCATION_ROLES } from "./roles.js";

/**
 * The education pack's labels in Arabic (ADR-0551), under the keys `@crossengin/kernel`'s
 * `manifest/labels.ts` defines, in the words a Gulf or Egyptian university's registry uses: a course
 * is a مقرر دراسي, credits are الساعات المعتمدة, the registrar's office is القبول والتسجيل, a term
 * is a فصل دراسي, and a student who fails a course is راسب.
 *
 * The bundle carries only what ERP Core's does not, because a generic key here would replace core's
 * in the merge and relabel core's entities too. Where core's generic word is wrong for an education
 * entity — core's `field.title` is an employee's job title, its `value.failed` and
 * `transition.fail` speak of a failed process rather than a failed course — the label is given on
 * the education entity alone, which the lookup reads first.
 */
export const ERP_EDUCATION_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.Student": "الطلاب",
  "entity.Student.singular": "طالب",
  "entity.Course": "المقررات الدراسية",
  "entity.Course.singular": "مقرر دراسي",
  "entity.Enrollment": "التسجيلات في المقررات",
  "entity.Enrollment.singular": "تسجيل في مقرر",

  // ---- departments ---------------------------------------------------------------------------
  "module.student-information": "شؤون الطلاب",
  "module.academics": "الشؤون الأكاديمية",

  // ---- fields --------------------------------------------------------------------------------
  "field.student_number": "الرقم الجامعي",
  "field.student_email": "البريد الإلكتروني للطالب",
  "field.enrollment_year": "سنة الالتحاق",
  "field.course_code": "رمز المقرر",
  "field.credits": "الساعات المعتمدة",
  "field.department": "القسم الأكاديمي",
  "field.student_id": "الطالب",
  "field.course_id": "المقرر",
  "field.enrollment_number": "رقم التسجيل",
  "field.term": "الفصل الدراسي",
  "field.grade": "الدرجة",
  "field.enrolled_at": "تاريخ التسجيل",

  // ---- enum values ---------------------------------------------------------------------------
  "value.graduated": "متخرج",
  "value.withdrawn": "منسحب",
  "value.arts": "الفنون",
  "value.sciences": "العلوم",
  "value.engineering": "الهندسة",
  "value.business": "إدارة الأعمال",
  "value.humanities": "العلوم الإنسانية",
  "value.fall": "الخريف",
  "value.spring": "الربيع",
  "value.summer": "الصيف",
  "value.winter": "الشتاء",
  "value.enrolled": "مسجَّل",

  // ---- transitions ---------------------------------------------------------------------------
  "transition.withdraw": "انسحاب",

  // ---- where core's generic word is wrong for an education entity ---------------------------
  // Core's `field.title` is an employee's job title (المسمى الوظيفي).
  "entity.Course.field.title": "عنوان المقرر",
  // A student fails a course (راسب), not a process; and an active enrollment is one under study.
  "entity.Enrollment.field.status.value.failed": "راسب",
  "entity.Enrollment.field.status.value.active": "قيد الدراسة",
  "entity.Enrollment.transition.fail": "تسجيل الرسوب",
  "entity.Enrollment.transition.complete": "إتمام المقرر",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.edu_admin.description":
    "صلاحيات كاملة على الطلاب والمقررات والتسجيلات، بما في ذلك الدرجات.",
  "role.registrar.description": "يدير سجلات الطلاب ودليل المقررات والتسجيلات، ويرصد الدرجات.",
  "role.instructor.description":
    "يدير التسجيلات في مقرراته ويرصد الدرجات، ويطّلع على بيانات دليل الطلاب.",
  "role.ferpa_auditor.description":
    "اطلاع فقط على الطلاب والمقررات والتسجيلات لأغراض مراجعة الامتثال.",
};

/** The English name of each department key, which a key alone cannot derive. */
const MODULE_ENGLISH: Readonly<Record<string, string>> = {
  "module.student-information": "Student Information",
  "module.academics": "Academics",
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
      : Object.values(ERP_EDUCATION_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-education i18n: no English for '${key}'`);
}

/**
 * The education pack's `i18n` section: an English and an Arabic bundle with the same keys, merged
 * over core's by `resolveManifest`.
 */
export function buildErpEducationI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_EDUCATION_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_EDUCATION_ARABIC_LABELS } },
  };
}
