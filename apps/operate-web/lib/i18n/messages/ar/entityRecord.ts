import type { TranslationOf } from "../../index";
import type { entityRecord as en } from "../en/entityRecord";

export const entityRecord: TranslationOf<typeof en> = {
  "entityRecord.addFurtherCharge": "إنشاء فاتورة رسوم إضافية",
  "entityRecord.delete": "حذف {singular} هذا؟",
  "entityRecord.delete2": "حذف",
  "entityRecord.linked": "مرتبط",
  "entityRecord.no": "لا",
  "entityRecord.noLinksYet": "لا توجد روابط بعد.",
  "entityRecord.raiseWhtCertificate": "إصدار شهادة استقطاع",
  "entityRecord.recordWasChangedSomeoneElse":
    "غيّر شخص آخر هذا السجل. أُعيد تحميل أحدث نسخة، فأعد تطبيق تعديلاتك.",
  "entityRecord.showing": "عرض {length} من {total}.",
  "entityRecord.transitionApplied": "طُبّق الإجراء «{name}».",
  "entityRecord.via": "عبر {label}",
  "entityRecord.viewAll": "عرض الكل ←",
  "entityRecord.yes": "نعم",
};
