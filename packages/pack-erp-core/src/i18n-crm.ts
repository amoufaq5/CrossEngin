/**
 * Arabic labels for the sales activities and lead conversion (ADR-0565), kept beside ERP Core's
 * bundle rather than inside it so the CRM additions read as one block. Merged into
 * `ERP_CORE_ARABIC_LABELS`; English is derived from each key there, as for every other label.
 */
export const ERP_CORE_CRM_ARABIC_LABELS: Readonly<Record<string, string>> = {
  "entity.Activity": "الأنشطة",
  "entity.Activity.singular": "نشاط",
  "field.subject": "الموضوع",
  "field.due_at": "موعد الاستحقاق",
  "field.outcome": "النتيجة",
  "field.owner_user_id": "صاحب النشاط",
  "field.lead_id": "العميل المحتمل",
  "field.contact_id": "جهة الاتصال",
  "field.converted_account_id": "حساب العميل الناتج عن التحويل",
  "field.converted_contact_id": "جهة الاتصال الناتجة عن التحويل",
  "field.converted_opportunity_id": "الفرصة البيعية الناتجة عن التحويل",
  "value.call": "مكالمة",
  "value.meeting": "اجتماع",
  "value.email": "بريد إلكتروني",
  "value.task": "مهمة",
  "value.note": "ملاحظة",
  // An activity (نشاط) is masculine, where the generic labels agree with a feminine noun.
  "entity.Activity.field.state.value.open": "مفتوح",
  "entity.Activity.field.state.value.done": "منجز",
  "entity.Activity.field.state.value.cancelled": "ملغى",
  "entity.Activity.field.kind": "نوع النشاط",
};
