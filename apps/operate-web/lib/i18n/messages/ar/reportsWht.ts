import type { TranslationOf } from "../../index";
import type { reportsWht as en } from "../en/reportsWht";

export const reportsWht: TranslationOf<typeof en> = {
  "reportsWht.allTime": "كل الفترات",
  "reportsWht.certified": "مُصدَّق بشهادة",
  "reportsWht.couldNotLoadReport": "تعذّر تحميل التقرير: {error}",
  "reportsWht.currency": "حسب العملة",
  "reportsWht.currency2": "العملة",
  "reportsWht.from": "من{input}",
  "reportsWht.gap": "الفرق",
  "reportsWht.invoice": "الفاتورة",
  "reportsWht.loadingReconciliation": "جارٍ تحميل المطابقة…",
  "reportsWht.noWithholdingRecorded": "لا يوجد استقطاع مسجّل.",
  "reportsWht.to": "إلى{input}",
  "reportsWht.uncertified": "غير مُصدَّق",
  "reportsWht.withheld": "المستقطَع",
  "reportsWht.withheldVsCertifiedUncertifiedExposure":
    "المستقطَع مقابل المُصدَّق: المبالغ غير المغطاة بشهادات",
  "reportsWht.withholdingHistory": "سجل الاستقطاع",
  "reportsWht.withholdingRecordedCurrenciesTotalsPer":
    "الاستقطاع مسجّل بعدد {length} من العملات، والإجماليات أدناه لكل عملة على حدة.",
  "reportsWht.withholdingTax": "ضريبة الاستقطاع",
};
