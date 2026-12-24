import type { TranslationOf } from "../../index";
import type { industryPackPanel as en } from "../en/industryPackPanel";

export const industryPackPanel: TranslationOf<typeof en> = {
  "industryPackPanel.apiDoesNotAssignIndustry":
    "هذه الواجهة البرمجية لا تسند الحزم القطاعية، فهي تحتاج تشغيل operate-server مع --industry-packs.",
  "industryPackPanel.assign": "إسناد…",
  "industryPackPanel.assignCompany": "إسناد {choice} إلى هذه الشركة؟",
  "industryPackPanel.changingCompanySIndustryPack":
    "يتطلب تغيير الحزمة القطاعية للشركة صلاحية مسؤول المنصة، ودورك لا يملكها.",
  "industryPackPanel.choosePack": "اختر حزمة…",
  "industryPackPanel.industryPack": "الحزمة القطاعية",
  "industryPackPanel.industryPackCouldNotRead": "تعذّرت قراءة الحزمة القطاعية: {v0}",
  "industryPackPanel.reason": "السبب: {reason}",
  "industryPackPanel.reasonRecordedAuditLog": "السبب (يُسجَّل في سجل التدقيق){input}",
  "industryPackPanel.remove": "إزالة…",
  "industryPackPanel.remove2": "إزالة {v0}؟",
};
