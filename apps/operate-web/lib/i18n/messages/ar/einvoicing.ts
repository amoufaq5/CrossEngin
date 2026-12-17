import type { TranslationOf } from "../../index";
import type { einvoicing as en } from "../en/einvoicing";

export const einvoicing: TranslationOf<typeof en> = {
  "einvoicing.kindZatcaStandard": "فاتورة ضريبية قياسية لدى زاتكا (معتمدة)",
  "einvoicing.kindZatcaSimplified": "فاتورة ضريبية مبسطة لدى زاتكا (مُبلَّغ عنها)",
  "einvoicing.kindPintAe": "فاتورة إلكترونية إماراتية بصيغة PINT AE (عبر مزوّد الخدمة المعتمد)",
  "einvoicing.status_pending": "قيد الانتظار",
  "einvoicing.status_cleared": "معتمدة",
  "einvoicing.status_reported": "مُبلَّغ عنها",
  "einvoicing.status_accepted": "مقبولة",
  "einvoicing.status_rejected": "مرفوضة",
  "einvoicing.clearedSentence": "اعتمدت زاتكا هذه الفاتورة. سلّم المشتري المستند المعتمد (نزّله أدناه).",
  "einvoicing.reportedSentence": "أُبلغت زاتكا بها.",
  "einvoicing.acceptedSentence": "قبلها مزوّد الخدمة المعتمد لتسليمها إلى المشتري.",
  "einvoicing.rejectedSentence": "رفضتها الجهة الضريبية. اقرأ الرسائل، وصحّح الفاتورة، ثم أصدرها مجددًا؛ وإن كانت قد أُرسلت فأصدر إشعارًا دائنًا وفاتورة جديدة.",
  "einvoicing.notClearedYet": "لم تُعتمد بعد: لا يمكن إرسال الفاتورة حتى تعتمدها زاتكا. أصدرها مجددًا لإعادة المحاولة.",
  "einvoicing.notClearedYetWithFailure": "لم تُعتمد بعد ({failure}): لا يمكن إرسال الفاتورة حتى تعتمدها زاتكا. أصدرها مجددًا لإعادة المحاولة.",
  "einvoicing.waitingAsp": "بانتظار إرسالها إلى مزوّد الخدمة؛ والمهمة المجدولة تعيد المحاولة.",
  "einvoicing.waitingAspWithFailure": "بانتظار إرسالها إلى مزوّد الخدمة (آخر محاولة: {failure})؛ والمهمة المجدولة تعيد المحاولة.",
  "einvoicing.waitingZatca": "بانتظار الإبلاغ عنها لدى زاتكا؛ والمهمة المجدولة تعيد المحاولة.",
  "einvoicing.waitingZatcaWithFailure": "بانتظار الإبلاغ عنها لدى زاتكا (آخر محاولة: {failure})؛ والمهمة المجدولة تعيد المحاولة.",
};
