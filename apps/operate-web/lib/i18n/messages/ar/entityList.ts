import type { TranslationOf } from "../../index";
import type { entityList as en } from "../en/entityList";

export const entityList: TranslationOf<typeof en> = {
  "entityList.applied": "طُبّق «{name}» على {length}{v0}.",
  "entityList.applyEligibleSelectedRecords": "تطبيق «{label}» على السجلات المحددة المؤهلة",
  "entityList.applying": "جارٍ التطبيق…",
  "entityList.closeReader": "إغلاق القارئ",
  "entityList.delete": "حذف {size}",
  "entityList.deleteCannotUndone": "حذف {length} {v0}؟ لا يمكن التراجع عن ذلك.",
  "entityList.deleting": "جارٍ الحذف…",
  "entityList.export": "تصدير {size}",
  "entityList.exportCsv": "تصدير CSV",
  "entityList.exporting": "جارٍ التصدير…",
  "entityList.fields": {
    one: "{module} · حقل واحد",
    two: "{module} · حقلان",
    few: "{module} · {count} حقول",
    other: "{module} · {count} حقل",
    many: "{module} · {count} حقلًا",
  },
  "entityList.filter": "تصفية…",
  "entityList.filtered": "مُصفّى حسب:",
  "entityList.holdsFirstRowsMoreMatch":
    "يحتوي {span} على أول {rows} صفًا، وهناك المزيد من {v0} يطابق هذا التصفية، والتصدير يتوقف عند {CSV_EXPORT_MAX}. ضيّق التصفية أو حدد الصفوف التي تحتاجها للحصول على البقية.",
  "entityList.loaded": " (من {length} محمّلة)",
  "entityList.new": "{singular} جديد",
  "entityList.noRecords": "لا توجد سجلات.",
  "entityList.noSelectedRecordsStateWhere": "لا توجد سجلات محددة في حالة ينطبق عليها «{name}».",
  "entityList.removeFilter": "إزالة التصفية {k}",
  "entityList.required": "{label} مطلوب",
  "entityList.select": "تحديد {id}",
  "entityList.selectAllLoadedRows": "تحديد كل الصفوف المحمّلة",
  "entityList.shown": "{length} معروضة{v0}{v1}",
  "entityList.skippedNotValidState": " (تُخطي {skipped} لأنها ليست في حالة صالحة)",
  "entityList.fieldAll": "{label}: الكل",
};
