import type { TranslationOf } from "../../index";
import type { reportsAging as en } from "../en/reportsAging";

export const reportsAging: TranslationOf<typeof en> = {
  "reportsAging.accountsPayable": "الذمم الدائنة",
  "reportsAging.accountsReceivable": "الذمم المدينة",
  "reportsAging.asOf": "حتى تاريخ{input}",
  "reportsAging.bucket": "الفئة العمرية",
  "reportsAging.bucketCurrent": "غير مستحقة بعد",
  "reportsAging.bucketDays": "{from}–{to} يومًا",
  "reportsAging.bucketOver": "أكثر من {days} يومًا",
  "reportsAging.couldNotLoadAgingReport": "تعذّر تحميل تقرير أعمار الذمم: {error}",
  "reportsAging.daysOverdue": "أيام التأخير",
  "reportsAging.dueDate": "تاريخ الاستحقاق",
  "reportsAging.loadingAgingReport": "جارٍ تحميل تقرير أعمار الذمم…",
  "reportsAging.nothingOutstanding": "لا توجد مبالغ مستحقة.",
  "reportsAging.receivablesPayables": "الذمم المدينة والدائنة حتى {v0}",
  "reportsAging.receivablesPayablesAging": "أعمار الذمم المدينة والدائنة",
  "reportsAging.theseDocumentsMoreThanOne":
    "هذه المستندات بأكثر من عملة، ولا يجمعها هذا الخادم لكل عملة على حدة، لذا تجمع الأرقام أدناه مبالغ بعملات مختلفة معًا.",
  "reportsAging.today": "اليوم",
  "reportsAging.todayLaterDateReportAges":
    "اليوم أو تاريخ لاحق: يحسب التقرير أعمار المستندات المفتوحة اليوم، لذا لا يستطيع بيان ما كان مفتوحًا في تاريخ سابق.",
  "reportsAging.totalOpen": "إجمالي المفتوح",
  "reportsAging.totalOpen2": "إجمالي المفتوح · {currency}",
};
