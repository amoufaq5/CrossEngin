import type { TranslationOf } from "../../index";
import type { einvoicePanel as en } from "../en/einvoicePanel";

export const einvoicePanel: TranslationOf<typeof en> = {
  "einvoicePanel.title": "الفاتورة الإلكترونية",
  "einvoicePanel.authoritySa": "زاتكا (السعودية)",
  "einvoicePanel.authorityAe": "الإمارات (PINT AE)",
  "einvoicePanel.authorityEg": "مصلحة الضرائب (مصر)",
  "einvoicePanel.unitLine": "{authority} · الوحدة {unit} · {environment}",
  "einvoicePanel.issueAndSend": "إصدار الفاتورة الإلكترونية والإرسال",
  "einvoicePanel.issue": "إصدار الفاتورة الإلكترونية",
  "einvoicePanel.retry": "إعادة المحاولة",
  "einvoicePanel.notYetSa":
    "لم تصدر إلكترونيًا بعد. المشتري الذي لديه رقم ضريبي يحصل على فاتورة قياسية تعتمدها زاتكا قبل إرسالها، ومن ليس لديه رقم يحصل على فاتورة مبسطة يُبلَّغ عنها خلال 24 ساعة.",
  "einvoicePanel.notYetAe":
    "لم تصدر إلكترونيًا بعد. تُرسل الفاتورة إلى مزوّد الخدمة المعتمد لديكم لتسليمها عبر شبكة Peppol.",
  "einvoicePanel.earlierRejected": {
    one: "إصدارات سابقة مرفوضة ({count})",
    two: "إصداران سابقان مرفوضان ({count})",
    few: "إصدارات سابقة مرفوضة ({count})",
    many: "إصدارات سابقة مرفوضة ({count})",
    other: "إصدارات سابقة مرفوضة ({count})",
  },
  "einvoicePanel.uuid": "المعرّف الفريد (UUID)",
  "einvoicePanel.counter": "العدّاد (ICV)",
  "einvoicePanel.invoiceHash": "بصمة الفاتورة",
  "einvoicePanel.reportBy": "الإبلاغ قبل",
  "einvoicePanel.attempts": "المحاولات",
  "einvoicePanel.downloadSubmitted": "تنزيل ملف XML المُرسَل",
  "einvoicePanel.downloadCleared": "تنزيل ملف XML المعتمد",
  "einvoicePanel.qrLabel": "رمز الاستجابة السريعة لزاتكا",
  "einvoicePanel.notYetEg":
    "لم تصدر إلكترونيًا بعد. يُوقّع المستند بختمكم الإلكتروني ويُقدَّم إلى مصلحة الضرائب، وتُرسل الفاتورة بعد أن تعلن المصلحة صلاحيته.",
  "einvoicePanel.etaUuid": "معرّف مصلحة الضرائب (UUID)",
  "einvoicePanel.etaLongId": "المعرّف الطويل لدى مصلحة الضرائب",
  "einvoicePanel.openOnPortal": "فتحه على بوابة مصلحة الضرائب",
  "einvoicePanel.downloadSubmittedJson": "تنزيل المستند المُقدَّم (JSON)",
  "einvoicePanel.cancelAtEta": "إلغاء لدى مصلحة الضرائب",
  "einvoicePanel.cancelReason": "سبب الإلغاء",
  "einvoicePanel.cancelReasonPlaceholder": "مثلًا: بيانات المشتري غير صحيحة",
  "einvoicePanel.cancelConfirm": "إلغاء المستند وإلغاء الفاتورة",
  "einvoicePanel.cancelKeep": "الإبقاء عليه",
  "einvoicePanel.cancelledNotVoided":
    "أُلغي المستند لدى مصلحة الضرائب، لكن الفاتورة لم تُلغَ ({refusal}). ألغِها، أو أصدرها مجددًا.",
};
