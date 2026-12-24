import type { TranslationOf } from "../../index";
import type { pharmacovigilance as en } from "../en/pharmacovigilance";

export const pharmacovigilance: TranslationOf<typeof en> = {
  "pharmacovigilance.title": "اليقظة الدوائية",
  "pharmacovigilance.subtitle": "الأحداث الضائرة وشكاوى الجودة ومهل الإبلاغ عنها",
  "pharmacovigilance.tabCases": "الحالات المفتوحة",
  "pharmacovigilance.tabSubmissions": "الإرسالات المستحقة",
  "pharmacovigilance.packNotHeld":
    "لا تملك مساحة العمل هذه سجلات اليقظة الدوائية في حزمة توزيع الأدوية.",
  "pharmacovigilance.noAccess":
    "ليست لديك صلاحية الوصول إلى حالات السلامة. اطلب من المسؤول دور مسؤول اليقظة الدوائية أو الشخص المؤهل.",
  "pharmacovigilance.partial":
    "توقفت هذه الصفحة عن القراءة بعد أول {count} سجل من كل نوع؛ والقوائم أدناه تشملها وحدها.",
  "pharmacovigilance.summary":
    "متأخرة: {overdue}. مستحقة خلال يومين: {dueSoon}. بلا إرسال مخطط: {unplanned}.",
  "pharmacovigilance.intro":
    "اليوم صفر هو أول يوم وصلت فيه المعلومة إلى أي شخص في شركتك، ومنهم مندوبو المبيعات. وتُحسب المهل بالأيام التقويمية منه.",
  "pharmacovigilance.allCases": "كل الحالات",
  "pharmacovigilance.noOpenCase": "لا توجد حالة سلامة مفتوحة.",
  "pharmacovigilance.case": "الحالة",
  "pharmacovigilance.kind": "النوع",
  "pharmacovigilance.dayZero": "اليوم صفر",
  "pharmacovigilance.serious": "خطيرة",
  "pharmacovigilance.yes": "نعم",
  "pharmacovigilance.no": "لا",
  "pharmacovigilance.state": "الحالة الراهنة",
  "pharmacovigilance.nextDeadline": "المهلة التالية",
  "pharmacovigilance.nothingPlanned": "لا يوجد إرسال مخطط",
  "pharmacovigilance.standingOverdue": "متأخرة",
  "pharmacovigilance.standingDueSoon": "مستحقة قريبًا",
  "pharmacovigilance.standingPending": "في الموعد",
  "pharmacovigilance.kindAdverseEvent": "حدث ضائر",
  "pharmacovigilance.kindAdverseEventQuality": "حدث ضائر مع عيب في الجودة",
  "pharmacovigilance.kindQualityComplaint": "شكوى جودة",
  "pharmacovigilance.kindLackOfEfficacy": "عدم الفعالية",
  "pharmacovigilance.actionTriage": "فرز",
  "pharmacovigilance.actionApprove": "اعتماد",
  "pharmacovigilance.actionRecordSubmission": "تحديد أنه أُبلغ عنها",
  "pharmacovigilance.fourEyes": "يعتمد الحالةَ شخصٌ غير من سجّلها أو فرزها أو كان آخر من عدّلها.",
  "pharmacovigilance.noDueSubmission": "لا يوجد إرسال مستحق.",
  "pharmacovigilance.recipient": "المستلم",
  "pharmacovigilance.dueOn": "الاستحقاق",
  "pharmacovigilance.basis": "أساس المهلة",
  "pharmacovigilance.export": "ملف XML وفق E2B(R3)",
  "pharmacovigilance.markSubmitted": "تحديد أنه أُرسل",
  "pharmacovigilance.submitHint":
    "حدّد يوم الإرسال في سجل الإرسال (وسبب التأخير إن تأخر) قبل تحديد أنه أُرسل.",
  "pharmacovigilance.mah": "حامل ترخيص التسويق",
  "pharmacovigilance.highlighted": "تُعرض الحالة المذكورة في الإشعار.",
};
