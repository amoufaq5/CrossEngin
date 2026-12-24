import type { TranslationOf } from "../../index";
import type { requestAccess as en } from "../en/requestAccess";

export const requestAccess: TranslationOf<typeof en> = {
  "requestAccess.acceptTermsSendRequest": "وافق على الشروط لإرسال الطلب.",
  "requestAccess.afterDecision": {
    one: "بعد يوم واحد من ذلك القرار",
    two: "بعد يومين من ذلك القرار",
    few: "بعد {count} أيام من ذلك القرار",
    other: "بعد {count} يوم من ذلك القرار",
    many: "بعد {count} يومًا من ذلك القرار",
  },
  "requestAccess.afterLimitedTime": "بعد مدة محدودة",
  "requestAccess.alreadyHaveWorkspace": "لديك مساحة عمل بالفعل؟ {link}",
  "requestAccess.anythingWeShouldKnow": "أي شيء ينبغي أن نعرفه",
  "requestAccess.company": "الشركة {span}",
  "requestAccess.howWeUseTheseDetails": "كيف نستخدم هذه البيانات",
  "requestAccess.iAcceptTermsVersion": "أوافق على الشروط (الإصدار {version}).",
  "requestAccess.leaveFieldEmpty": "اترك هذا الحقل فارغًا",
  "requestAccess.limitedTimeAfterDecision": "بعد مدة محدودة من ذلك القرار",
  "requestAccess.optionalLowerCaseLettersDigits":
    "اختياري. أحرف لاتينية صغيرة وأرقام وشرطات، ويبدأ بحرف. تسجّل الدخول به.",
  "requestAccess.privacyNotice": "إشعار الخصوصية",
  "requestAccess.read": "اقرأ {a} و{a2}.",
  "requestAccess.requestNobodyDecidesDeletedOne":
    "يُحذف الطلب الذي لا يبتّ فيه أحد {undecided}. ويُحذف الطلب المعتمد أو المرفوض {decided}، وإن اعتُمد فإن اسمك وبريدك الإلكتروني يُستخدمان لحسابك في مساحة العمل.",
  "requestAccess.retryAboutS": "{text} (أعد المحاولة بعد نحو {retry} ث)",
  "requestAccess.sending": "جارٍ الإرسال…",
  "requestAccess.serverCouldNotReachedTry": "تعذّر الوصول إلى الخادم. حاول مجددًا بعد قليل.",
  "requestAccess.signUpNotOpenDeployment": "التسجيل غير متاح في هذا النشر.",
  "requestAccess.tellUsWhoYouWe":
    "عرّفنا بنفسك وسنجهّز لك مساحة عمل. لا يُنشأ شيء حتى يراجع شخص الطلب.",
  "requestAccess.terms": "الشروط",
  "requestAccess.tryAgain": "حاول مجددًا",
  "requestAccess.weCollectYourCompanyName":
    "نجمع اسم شركتك واسمك وبريدك الإلكتروني، واسم مساحة العمل والرسالة إن قدّمتهما. ولا نستخدمها إلا لمراجعة هذا الطلب وتجهيز مساحة عملك.",
  "requestAccess.workEmail": "البريد الإلكتروني للعمل {span}",
  "requestAccess.workspaceName": "اسم مساحة العمل",
  "requestAccess.yourName": "اسمك {span}",
  "requestAccess.yourRequestCouldNotSubmitted": "تعذّر إرسال طلبك.",
  "requestAccess.afterHours": {
    one: "بعد ساعة واحدة",
    two: "بعد ساعتين",
    few: "بعد {count} ساعات",
    other: "بعد {count} ساعة",
  },
};
