import type { TranslationOf } from "../../index";
import type { recordQuery as en } from "../en/recordQuery";

export const recordQuery: TranslationOf<typeof en> = {
  "recordQuery.noneRecordsYouCanList": "لا يجيب أي من السجلات التي يمكنك عرضها عن هذا السؤال.",
  "recordQuery.not": "ليس",
  "recordQuery.one": "أحد",
  "recordQuery.questionCouldNotRecordedSo":
    "تعذّر تسجيل السؤال، لذا حُجبت إجابته. حاول مجددًا بعد قليل.",
  "recordQuery.questionsAskedSignedPersonSession":
    "تُطرح الأسئلة بصفة شخص مسجّل الدخول، وهذه الجلسة ليست كذلك.",
  "recordQuery.workspaceHasNoAiModel": "لم يُضبط نموذج ذكاء اصطناعي لمساحة العمل هذه.",
  "recordQuery.workspaceHasUsedItsAi":
    "استهلكت مساحة العمل هذه ميزانية الذكاء الاصطناعي لهذا الشهر.",
  "recordQuery.yourRoleDoesNotLet": "دورك لا يتيح لك عرض أي سجلات، فلا يوجد ما تسأل عنه.",
};
