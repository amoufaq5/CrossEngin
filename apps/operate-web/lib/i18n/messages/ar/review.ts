import type { TranslationOf } from "../../index";
import type { review as en } from "../en/review";

export const review: TranslationOf<typeof en> = {
  "review.aiWrittenSummaryCheckAgainst":
    "ملخص كتبه الذكاء الاصطناعي · {provider}، فتحقق منه مقابل القائمة أدناه، وهي ما وجدته القواعد",
  "review.checked": "فُحص {v0}{v1}{v2}",
  "review.checkingYourRecords": "جارٍ فحص سجلاتك…",
  "review.checkRunsSignedPersonNot":
    "يجري هذا الفحص بصفة شخص مسجّل الدخول وليس بمفتاح مشترك. سجّل الدخول بحسابك أنت.",
  "review.couldNotCheckUnusualEntries": "تعذّر فحص القيود غير المعتادة: {error}",
  "review.flagged": "مُعلَّم {span}",
  "review.leadsReviewFoundFixedRules":
    "مؤشرات للمراجعة وجدتها قواعد ثابتة. لا شيء هنا يغيّر أي سجل.",
  "review.mostRecordsPerKind": " · بحد أقصى {v0} سجل لكل نوع",
  "review.notChecked": "لم يُفحص",
  "review.nothingFlaggedRulesYouCan": "لم تعلّم القواعد التي يمكنك تشغيلها أي شيء.",
  "review.nothingWasFlaggedSoThere": "لم يُعلَّم شيء، فلا يوجد ما يُلخَّص.",
  "review.noWorkspaceTimezoneSet": " (لم تُحدد منطقة زمنية لمساحة العمل)",
  "review.partialCheck": "فحص جزئي. ",
  "review.postingHoursRead": " · ساعات الترحيل مقروءة بتوقيت {zone}{v0}",
  "review.rules": "القواعد",
  "review.writeSummaryAi": "اكتب ملخصًا (ذكاء اصطناعي)",
  "review.writingSummary": "جارٍ كتابة الملخص…",
  "review.yourRoleNotOneDeployment":
    "دورك ليس من الأدوار التي يسمح لها هذا النشر بمراجعة القيود غير المعتادة. اطلب ذلك من المسؤول.",
};
