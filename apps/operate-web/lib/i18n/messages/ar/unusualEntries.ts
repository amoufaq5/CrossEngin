import type { TranslationOf } from "../../index";
import type { unusualEntries as en } from "../en/unusualEntries";

export const unusualEntries: TranslationOf<typeof en> = {
  "unusualEntries.aiCallCouldNotRecorded":
    "تعذّر تسجيل طلب الذكاء الاصطناعي في سجل التدقيق، فلم يُعرض ملخصه. حاول مجددًا لاحقًا.",
  "unusualEntries.billsPaidMoreThanDue": "فواتير موردين مدفوعة بأكثر من المستحق",
  "unusualEntries.checkedRecordS": "فُحص {v0} سجل؛ {v1}.",
  "unusualEntries.fieldNeeds": "حقلًا تحتاجه",
  "unusualEntries.fieldS": " حقول {v0}",
  "unusualEntries.invoicesCreditedMoreThanTheir":
    "فواتير أُصدرت لها إشعارات دائنة بأكثر من إجماليها",
  "unusualEntries.invoicesPaidMoreThanDue": "فواتير مدفوعة بأكثر من المستحق",
  "unusualEntries.likelyDuplicateBills": "فواتير موردين يُحتمل أنها مكررة",
  "unusualEntries.manualJournalsLargeRoundAmounts": "قيود يدوية بمبالغ كبيرة مقرّبة",
  "unusualEntries.manualJournalsPostedOutHours": "قيود يدوية رُحّلت خارج ساعات العمل",
  "unusualEntries.noAiProviderConfiguredDeployment":
    "لم يُضبط مزوّد ذكاء اصطناعي في هذا النشر، فلا يمكن كتابة ملخص.",
  "unusualEntries.notApplicableWorkspaceHasNo": "غير منطبق: لا يوجد في مساحة العمل هذه {v0}{v1}.",
  "unusualEntries.nothingFlagged": "لم يُعلَّم شيء",
  "unusualEntries.notRunCouldNotRead":
    "لم يُشغّل: تعذّرت قراءة {v0}. السبب في سجل الخادم تحت هذا الطلب.",
  "unusualEntries.notRunWorkspaceSettingsCould":
    "لم يُشغّل: تعذّرت قراءة إعدادات مساحة العمل، فلا يمكن تحديد المنطقة الزمنية لساعات الترحيل.",
  "unusualEntries.notRunWorkspaceTimezoneSettings":
    "لم يُشغّل: المنطقة الزمنية لمساحة العمل في الإعدادات غير معروفة للخادم، فلا يمكن قراءة ساعات الترحيل.",
  "unusualEntries.notRunYourRole": "لم يُشغّل لدورك.",
  "unusualEntries.notRunYourRoleCannot":
    "لم يُشغّل: دورك لا يستطيع عرض {v0}، فلم تُشغّل هذه القاعدة نيابة عنك.",
  "unusualEntries.notRunYourRoleCannot2": "لم يُشغّل: دورك لا يستطيع قراءة {v0}.",
  "unusualEntries.recordSet": "مجموعة سجلات",
  "unusualEntries.recordsReads": "السجلات التي تقرؤها",
  "unusualEntries.thereTooManyFindingsSummarise":
    "الملاحظات أكثر من أن تُلخَّص ضمن حد تكلفة الذكاء الاصطناعي لطلب واحد.",
  "unusualEntries.workspaceSDataResidencyProfile":
    "ملف إقامة البيانات لمساحة العمل هذه لا يسمح بمزوّد الذكاء الاصطناعي المضبوط.",
  "unusualEntries.workspaceSMonthlyAiBudget":
    "استُنفدت ميزانية الذكاء الاصطناعي الشهرية لمساحة العمل هذه.",
  "unusualEntries.recordsWord": "سجلات",
  "unusualEntries.nFlagged": "{count} مُعلَّمة",
};
