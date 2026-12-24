import type { TranslationOf } from "../../index";
import type { changeSummary as en } from "../en/changeSummary";

export const changeSummary: TranslationOf<typeof en> = {
  "changeSummary.aiAnsweredNoText": "ردّ الذكاء الاصطناعي دون نص",
  "changeSummary.aiParagraphsWrittenOnlySigned":
    "لا تُكتب فقرات الذكاء الاصطناعي إلا لشخص مسجّل الدخول",
  "changeSummary.aiProviderDidNotAnswer": "لم يستجب مزوّد الذكاء الاصطناعي",
  "changeSummary.aiProviderPublishesNoPrice":
    "مزوّد الذكاء الاصطناعي لا ينشر سعرًا، فتعذّر فرض حد للتكلفة",
  "changeSummary.aiSAnswerRanPast": "تجاوزت إجابة الذكاء الاصطناعي حد التكلفة فاستُبعدت",
  "changeSummary.aiSAnswerWasToo": "كانت إجابة الذكاء الاصطناعي طويلة جدًا فاستُبعدت",
  "changeSummary.callCouldNotRecordedSo": "تعذّر تسجيل الطلب فلم تُعرض إجابته؛ حاول مجددًا",
  "changeSummary.deploymentCannotRecordAiCalls":
    "هذا النشر لا يستطيع تسجيل طلبات الذكاء الاصطناعي، فلا يجري أيًّا منها",
  "changeSummary.deploymentHasNoAiProvider": "لم يُضبط مزوّد ذكاء اصطناعي في هذا النشر",
  "changeSummary.noAiParagraph": "لا توجد فقرة ذكاء اصطناعي: {words}.",
  "changeSummary.noAiParagraph2": "لا توجد فقرة ذكاء اصطناعي: {v0}.",
  "changeSummary.workspaceSMonthlyAiBudget":
    "استُنفدت ميزانية الذكاء الاصطناعي الشهرية لمساحة العمل هذه",
  "changeSummary.wouldCostMoreThanLimit": "ستتجاوز التكلفة الحد المسموح لملخص واحد",
};
