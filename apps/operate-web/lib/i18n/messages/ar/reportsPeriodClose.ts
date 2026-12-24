import type { TranslationOf } from "../../index";
import type { reportsPeriodClose as en } from "../en/reportsPeriodClose";

export const reportsPeriodClose: TranslationOf<typeof en> = {
  "reportsPeriodClose.action": "الإجراء",
  "reportsPeriodClose.balanced": "✓ متوازن",
  "reportsPeriodClose.balanceNotDetermined": "التوازن غير محدد",
  "reportsPeriodClose.closeFiscalPeriodReviewIts":
    "أقفل فترة مالية وراجع قيد إعادة تقييم العملات الخاص بها",
  "reportsPeriodClose.closePeriod": "إقفال الفترة",
  "reportsPeriodClose.closePostsUnrealizedFxRevaluation":
    "إقفال {name}؟ يرحّل هذا قيد إعادة تقييم فروق العملة غير المحققة، ولا يمكن التراجع عنه من هنا.",
  "reportsPeriodClose.couldNotClose": "تعذّر إقفال {name}: {v0}",
  "reportsPeriodClose.couldNotLoadFiscalPeriods": "تعذّر تحميل الفترات المالية: {v0}",
  "reportsPeriodClose.credit": "دائن",
  "reportsPeriodClose.debit": "مدين",
  "reportsPeriodClose.entryHasMoreLinesThan":
    "يحتوي هذا القيد على أسطر أكثر مما تقرؤه هذه الشاشة. الإجماليات أدناه على {length} سطرًا معروضة ولا تقول شيئًا عن البقية، لذا لا يُستنتج منها التوازن؛ افتح القيد في دفتر اليومية لرؤيته كاملًا.",
  "reportsPeriodClose.fiscalPeriods": "الفترات المالية",
  "reportsPeriodClose.fxRevaluation": "إعادة تقييم العملات: {name}",
  "reportsPeriodClose.loadingEntry": "جارٍ تحميل القيد…",
  "reportsPeriodClose.loadingPeriods": "جارٍ تحميل الفترات…",
  "reportsPeriodClose.noFiscalPeriodsDefined": "لا توجد فترات مالية معرّفة.",
  "reportsPeriodClose.noFxRevaluationWasPosted":
    "لم يُرحّل قيد إعادة تقييم عملات لهذه الفترة (لا توجد أرصدة مفتوحة بعملات أجنبية عند الإقفال).",
  "reportsPeriodClose.period": "الفترة",
  "reportsPeriodClose.periodSFxRevaluationEntry":
    "تعذّرت قراءة قيد إعادة تقييم العملات لهذه الفترة، فلا يُعرض عنه شيء: {error}",
  "reportsPeriodClose.range": "المدى",
  "reportsPeriodClose.revalues": "يعيد تقييم {currency}",
  "reportsPeriodClose.selectPeriodViewItsFx": "اختر فترة لعرض قيد إعادة تقييم العملات الخاص بها.",
  "reportsPeriodClose.tenantHasMoreFiscalPeriods":
    "لدى هذا المستأجر فترات مالية أكثر مما تقرؤه هذه الشاشة (قُرئت {length})، لذا بعض الفترات غير موجودة في القائمة أدناه.",
  "reportsPeriodClose.totals": "الإجماليات {v0}",
  "reportsPeriodClose.unbalanced": "⚠ غير متوازن",
  "reportsPeriodClose.viewEntry": "عرض القيد",
  "reportsPeriodClose.youDonTHaveAccess":
    "ليس لديك وصول إلى التقويم المالي. تواصل مع المسؤول إن كنت تحتاجه.",
};
