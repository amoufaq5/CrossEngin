import type { TranslationOf } from "../../index";
import type { billExtraction as en } from "../en/billExtraction";

export const billExtraction: TranslationOf<typeof en> = {
  "billExtraction.choosePngJpegPdfFile": "اختر ملف PNG أو JPEG أو PDF (هذا الملف {v0}).",
  "billExtraction.fileLargerThanMbScan": "هذا الملف أكبر من {v0} ميغابايت، فامسحه ضوئيًا بدقة أقل.",
  "billExtraction.lineQuantityUnitPriceDocument":
    "السطر {v0}: الكمية × سعر الوحدة يساوي {computed}، والمستند يذكر {stated}.",
  "billExtraction.linesAddUpDocumentS":
    "مجموع الأسطر {computed}، والمجموع الفرعي في المستند {stated}.",
  "billExtraction.matchedVendor": "طوبق المورد {v0} حسب {v1}.",
  "billExtraction.newVendorNotFoundAdd":
    "مورد جديد: {v0}{v1}، غير موجود{scope}. أضف المورد أولًا؛ لم يُنشأ شيء.",
  "billExtraction.noNamePrinted": "(لا يوجد اسم مطبوع)",
  "billExtraction.subtotalPlusTaxDocumentS":
    "المجموع الفرعي مع الضريبة {computed}، والإجمالي في المستند {stated}.",
  "billExtraction.taxId": "الرقم الضريبي",
  "billExtraction.taxId2": "، الرقم الضريبي {taxId}",
  "billExtraction.unknownType": "من نوع غير معروف",
  "billExtraction.vendorNotSearched": "لم يُبحث عن المورد: {reason}.",
  "billExtraction.vendorsMatchPickOne": "{v0} موردين يطابقون حسب {v1}{scope}؛ اختر واحدًا.",
  "billExtraction.nameWord": "الاسم",
};
