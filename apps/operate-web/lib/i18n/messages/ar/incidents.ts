import type { TranslationOf } from "../../index";
import type { incidents as en } from "../en/incidents";

export const incidents: TranslationOf<typeof en> = {
  "incidents.changeCouldNotRecordedSo":
    "تعذّر تسجيل التغيير، فرُفض بدلًا من تنفيذه دون تدقيق. يمكن إعادة المحاولة.",
  "incidents.credentialNamesNoPersonEvery":
    "بيانات الدخول هذه لا تحدد شخصًا، وكل تغيير على الحادثة يُنسب إلى شخص. سجّل الدخول كمستخدم.",
  "incidents.externalCommunicationAlreadyAttestedInci":
    "سبق توثيق التواصل الخارجي لهذه الحادثة، فسجّل أي تحديث لاحق كملاحظة «أُرسل التواصل».",
  "incidents.publishPostmortemTwoReviewersNeither":
    "{detail}. انشر مراجعة ما بعد الحادثة (بمراجعَين اثنين ليس أيٌّ منهما كاتبها) قبل الإغلاق.",
  "incidents.somebodyChangedIncidentSinceYou":
    "غيّر أحدهم هذه الحادثة منذ أن حمّلتها. أعد التحميل وتحقق مما تغيّر ثم حاول مجددًا.",
  "incidents.youWrotePostmortemSoYou":
    "أنت كاتب مراجعة ما بعد الحادثة هذه، فلا يمكنك مراجعتها؛ يجب أن يراجعها شخصان آخران.",
};
