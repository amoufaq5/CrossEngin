import type { TranslationOf } from "../../index";
import type { fileUpload as en } from "../en/fileUpload";

export const fileUpload: TranslationOf<typeof en> = {
  "fileUpload.choose": "اختر ملفًا…",
  "fileUpload.clear": "إزالة",
  "fileUpload.download": "تنزيل",
  "fileUpload.noFile": "لا يوجد ملف مرفق.",
  "fileUpload.notAnUpload": "هذه القيمة لا تشير إلى ملف مرفوع.",
  "fileUpload.notYetAvailable": "لم يكتمل رفع هذا الملف؛ استبدله.",
  "fileUpload.preparingDownload": "جارٍ التحضير…",
  "fileUpload.replace": "استبدال…",
  "fileUpload.savedWithRecord": "يسري تغيير الملف عند الحفظ.",
  "fileUpload.sizeBytes": "{n} بايت",
  "fileUpload.sizeGib": "{n} غيبيبايت",
  "fileUpload.sizeKib": "{n} كيبيبايت",
  "fileUpload.sizeMib": "{n} ميبيبايت",
  "fileUpload.stageCompleting": "جارٍ التحقق من الرفع…",
  "fileUpload.stageHashing": "جارٍ قراءة الملف…",
  "fileUpload.stageRequesting": "جارٍ تحضير الرفع…",
  "fileUpload.stageSending": "جارٍ الرفع…",
  "fileUpload.storageFix":
    "حاول مرة أخرى. إن تكرر ذلك فأبلغ مشغّل المنصة: يجب أن يسمح تخزين الملفات بالرفع من عنوان هذه الوحدة.",
  "fileUpload.storageNotServed": "لا يتوفر في هذا النشر تخزين للملفات، فلا يمكن إرفاق ملف هنا.",
  "fileUpload.storageRefused": "رفض تخزين الملفات عملية الرفع (HTTP {status}).",
  "fileUpload.storageUnreachable": "لم يصل الملف إلى تخزين الملفات.",
};
