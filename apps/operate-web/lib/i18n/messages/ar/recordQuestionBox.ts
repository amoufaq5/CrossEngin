import type { TranslationOf } from "../../index";
import type { recordQuestionBox as en } from "../en/recordQuestionBox";

export const recordQuestionBox: TranslationOf<typeof en> = {
  "recordQuestionBox.ask": "اسأل",
  "recordQuestionBox.askAboutYourRecords": "اسأل عن سجلاتك…",
  "recordQuestionBox.askAboutYourRecords2": "اسأل عن سجلاتك",
  "recordQuestionBox.couldNotAsk": "تعذّر السؤال: {v0}",
  "recordQuestionBox.listFetchedYourOwnAccess":
    "تُجلب القائمة بصلاحياتك أنت، فلا تعرض إلا السجلات التي يحق لك رؤيتها.",
  "recordQuestionBox.notAppliedListMayInclude":
    "لم يُطبّق، وقد تتضمن القائمة سجلات كانت هذه الأجزاء ستستبعدها:",
  "recordQuestionBox.openList": "فتح القائمة",
  "recordQuestionBox.questionCouldNotTurnedInto":
    "تعذّر تحويل السؤال إلى استعلام قائمة تقدّمه هذه الواجهة البرمجية ({detail}). جرّب صياغته بطريقة أخرى.",
  "recordQuestionBox.willOpen": "سيُفتح:",
};
