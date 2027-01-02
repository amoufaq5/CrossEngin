import type { TranslationOf } from "../../index";
import type { recordSearch as en } from "../en/recordSearch";

export const recordSearch: TranslationOf<typeof en> = {
  "recordSearch.placeholder": "ابحث في السجلات…",
  "recordSearch.ariaLabel": "ابحث في سجلاتك",
  "recordSearch.shortcutHint": "ابحث في سجلاتك (Ctrl+K أو /)",
  "recordSearch.search": "بحث",
  "recordSearch.searching": "جارٍ البحث…",
  "recordSearch.tooShort": "اكتب {min} أحرف على الأقل للبحث.",
  "recordSearch.noHits": "لا توجد سجلات يحق لك رؤيتها تطابق «{term}».",
  "recordSearch.found": {
    zero: "لم يُعثر على أي سجل",
    one: "عُثر على سجل واحد",
    two: "عُثر على سجلين",
    few: "عُثر على {count} سجلات",
    many: "عُثر على {count} سجلًا",
    other: "عُثر على {count} سجل",
  },
  "recordSearch.moreInList": "مطابقات أخرى، افتح القائمة",
  "recordSearch.cutByTotal":
    "لا يعرض هذا البحث أكثر من {max} سجلًا إجمالًا؛ افتح القائمة لترى الباقي.",
  "recordSearch.matchedIn": "في {field}: {text}",
  "recordSearch.narrowed": "لم يُبحث في: {fields}",
  "recordSearch.withYourAccess":
    "يُبحث في كل نوع من السجلات بصلاحياتك أنت، فلا يُعرض إلا ما يحق لك رؤيته.",
  "recordSearch.notSearchable": "غير قابلة للبحث: {entities}",
  "recordSearch.skipNotListable": "{entity}: لا يسمح لك دورك بعرض قائمتها.",
  "recordSearch.skipRefused": "{entity}: رُفض البحث، {reason}",
  "recordSearch.skipNotServed": "{entity}: لا يستطيع هذا الخادم البحث فيها.",
  "recordSearch.skipFailed": "{entity}: تعذّر البحث فيها الآن؛ والسبب مسجّل في سجل الخادم.",
  "recordSearch.leftOutHeading": "لم يُبحث فيها هذه المرة",
  "recordSearch.leftOutCap": "{entities} (أنواع سجلات أكثر مما يشمله بحث واحد)",
  "recordSearch.leftOutTime": "{entities} (انتهى الوقت المخصص للبحث)",
  "recordSearch.searchThese": "ابحث فيها أيضًا",
  "recordSearch.notServed": "البحث غير مفعّل لمساحة العمل هذه.",
  "recordSearch.failed": "تعذّر البحث: {reason}",
  "recordSearch.openSearch": "ابحث في السجلات",
  "recordSearch.close": "أغلق البحث",
  "recordSearch.dialogTitle": "البحث في السجلات",
  "recordSearch.matchReadable": "طابِق الحقول التي أراها فقط",
  "recordSearch.matchReadableHint": "يُستبعد السجل الذي لا يطابق إلا في حقل مخفي عنك.",
  "recordSearch.bestFirst": "الأكثر مطابقة أولًا.",
  "recordSearch.unmatched": "لم يُبحث فيها: {fields}",
  "recordSearch.matchedAsWritten": "طوبقت كما كُتبت، مع مقارنة التشكيل والعلامات حرفيًا: {fields}",
  "recordSearch.matchedFolded":
    "طوبقت هنا مع تجاهل العلامات التي تتجاهلها قاعدة البيانات أيضًا: {fields}",
  "recordSearch.rankingPartial":
    "رُتّبت من أوائل المطابقات فقط؛ قد تكون مطابقة أفضل أبعد في القائمة.",
  "recordSearch.skipNoReadableMatch":
    "{entity}: لا يمكن البحث بأي من الحقول التي تراها دون الحقول المخفية، فلم يُبحث فيها.",
  "recordSearch.searchNext": {
    zero: "ابحث في أنواع سجلات أخرى",
    one: "ابحث في نوع سجلات آخر",
    two: "ابحث في نوعين آخرين من السجلات",
    few: "ابحث في {count} أنواع أخرى من السجلات",
    many: "ابحث في {count} نوعًا آخر من السجلات",
    other: "ابحث في {count} نوع آخر من السجلات",
  },
  "recordSearch.rateLimited": "بحثت مرات كثيرة في وقت قصير. حاول مجددًا بعد {seconds} ثانية.",
};
