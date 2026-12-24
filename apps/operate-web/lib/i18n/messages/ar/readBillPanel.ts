import type { TranslationOf } from "../../index";
import type { readBillPanel as en } from "../en/readBillPanel";

export const readBillPanel: TranslationOf<typeof en> = {
  "readBillPanel.choosePngJpegPdf": "اختر ملف PNG أو JPEG أو PDF.",
  "readBillPanel.couldNotReadDocument": "تعذّرت قراءة المستند: {v0}",
  "readBillPanel.documentSFiguresDisagreeCheck": "أرقام المستند غير متطابقة، فراجعها قبل الإرسال:",
  "readBillPanel.line": "السطر {v0}",
  "readBillPanel.line2": " (السطر {v0})",
  "readBillPanel.linesReadAddEachOnce":
    "الأسطر المقروءة ({v0})، أضف كلًّا منها بعد إنشاء الفاتورة:",
  "readBillPanel.notFilledBecauseValueRead":
    "لم تُعبّأ، لأن القيمة المقروءة ليست مما يقبله الحقل: {v0}",
  "readBillPanel.notFilledBecauseYouMay": "لم تُعبّأ، لأنه لا يحق لك تعيينها: {v0}",
  "readBillPanel.read": "قرأه {provider}.",
  "readBillPanel.stillFill": "ما زال يلزم تعبئة: {v0}",
  "readBillPanel.supplierSDocumentNumber": "رقم مستند المورد: {documentReference}",
  "readBillPanel.uploadSupplierBillReceiptAi":
    "حمّل فاتورة مورد أو إيصالًا. يقرؤه الذكاء الاصطناعي إلى النموذج أدناه، فراجع كل حقل وأرسله بنفسك. لا يُنشأ شيء حتى تفعل ذلك.",
};
