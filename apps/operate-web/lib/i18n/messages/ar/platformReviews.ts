import type { TranslationOf } from "../../index";
import type { platformReviews as en } from "../en/platformReviews";

export const platformReviews: TranslationOf<typeof en> = {
  "platformReviews.aiGeneratedSystemsAwaitingPlatform":
    "أنظمة صمّمها الذكاء الاصطناعي بانتظار اعتماد المنصة",
  "platformReviews.approved": "معتمد",
  "platformReviews.automatedCheckRaisedNoFindings": "لم يُظهر الفحص الآلي أي ملاحظات.",
  "platformReviews.by": "بواسطة {v0}{v1}{v2}",
  "platformReviews.couldNotLoadDesignReviews": "تعذّر تحميل مراجعات التصميم: {error}",
  "platformReviews.designed": "صمّمه {v0}",
  "platformReviews.designed2": " · صمّمه {v0}",
  "platformReviews.filterTenantId": "تصفية حسب معرّف المستأجر…",
  "platformReviews.findings": "الملاحظات",
  "platformReviews.high": "مرتفعة",
  "platformReviews.highRiskView": {
    one: "مقترح واحد عالي الخطورة معروض",
    two: "مقترحان عاليا الخطورة معروضان",
    few: "{count} مقترحات عالية الخطورة معروضة",
    other: "{count} مقترح عالي الخطورة معروض",
    many: "{count} مقترحًا عالي الخطورة معروضًا",
  },
  "platformReviews.highRiskWorkThroughEvery": "خطورة مرتفعة: عالج كل ملاحظة قبل الاعتماد.",
  "platformReviews.loadingRiskReport": "جارٍ تحميل تقرير المخاطر…",
  "platformReviews.low": "منخفضة",
  "platformReviews.lowRiskNoBlockingIssues": "خطورة منخفضة: لم تُكتشف مشكلات مانعة.",
  "platformReviews.medium": "متوسطة",
  "platformReviews.mediumRiskCheckFindingsBelow": "خطورة متوسطة: راجع الملاحظات أدناه.",
  "platformReviews.nothingAwaitingReview": "لا شيء بانتظار المراجعة.",
  "platformReviews.pending": "معلّق",
  "platformReviews.proposal": "المقترح",
  "platformReviews.rejected": "مرفوض",
  "platformReviews.reviewNotes": "ملاحظات المراجعة",
  "platformReviews.revision": "التعديل",
  "platformReviews.risk": "الخطورة",
  "platformReviews.risk2": "خطورة {v0}{span}",
  "platformReviews.tenantId": "معرّف المستأجر",
  "platformReviews.total": "الإجمالي",
  "platformReviews.whatApprovingProposalWillDo":
    "ما سيفعله اعتماد هذا المقترح بالنظام الفعّال حاليًا لدى المستأجر.",
  "platformReviews.whyDecisionRecordedReview": "لماذا هذا القرار؟ يُسجَّل مع المراجعة.",
  "platformReviews.noFindings": "لا ملاحظات",
  "platformReviews.nFindings": {
    one: "ملاحظة واحدة",
    two: "ملاحظتان",
    few: "{count} ملاحظات",
    other: "{count} ملاحظة",
  },
};
