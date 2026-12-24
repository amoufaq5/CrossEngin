import type { TranslationOf } from "../../index";
import type { oidcNotice as en } from "../en/oidcNotice";

export const oidcNotice: TranslationOf<typeof en> = {
  "oidcNotice.signTookTooLongWas":
    "استغرق تسجيل الدخول هذا وقتًا طويلًا أو بدأ في متصفح آخر. ابدأه من جديد.",
  "oidcNotice.singleSignCouldNotCompleted":
    "تعذّر إكمال الدخول الموحّد الآن. حاول مجددًا بعد قليل.",
  "oidcNotice.singleSignDidNotAdmit":
    "لم يمنحك الدخول الموحّد الوصول إلى مساحة العمل هذه. يجب أن يستخدم حسابك لدى مزوّد الهوية عنوانًا تسمح به مساحة العمل، وأن يكون المسؤول قد منح هذا العنوان صلاحية الوصول.",
  "oidcNotice.singleSignWasCancelledIdentity": "أُلغي الدخول الموحّد لدى مزوّد الهوية.",
  "oidcNotice.signedOut": "سُجّل خروجك هنا ولدى مزوّد الهوية.",
  "oidcNotice.logoutUnconfirmed":
    "سُجّل خروجك هنا. ولم يؤكد مزوّد الهوية تسجيل خروجك لديه، فأغلق المتصفح إن كان الجهاز مشتركًا.",
};
