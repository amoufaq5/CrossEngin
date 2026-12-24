import type { TranslationOf } from "../../index";
import type { login as en } from "../en/login";

export const login: TranslationOf<typeof en> = {
  "login.apiNotReachableTryAgain": "تعذّر الوصول إلى الواجهة البرمجية. حاول مجددًا بعد قليل.",
  "login.enterWorkspaceFirstThenChoose": "أدخل مساحة العمل أولًا، ثم اختر الدخول الموحّد.",
  "login.noWorkspaceYet": "ليست لديك مساحة عمل بعد؟ {link}",
  "login.password": "كلمة المرور {span}",
  "login.redirecting": "جارٍ التحويل…",
  "login.signSaml": "الدخول عبر SAML",
  "login.signing": "جارٍ تسجيل الدخول…",
  "login.signSingleSign": "الدخول بالدخول الموحّد",
  "login.singleSignCouldNotStarted": "تعذّر بدء الدخول الموحّد.",
  "login.thoseCredentialsWereNotAccepted":
    "لم تُقبل بيانات الدخول هذه. تحقق من مساحة العمل والبريد الإلكتروني وكلمة المرور.",
  "login.usesOnlyWorkspaceAbove": "يستخدم مساحة العمل المحددة أعلاه فقط.",
  "login.useYourWorkspaceCredentials": "استخدم بيانات الدخول الخاصة بمساحة عملك.",
  "login.workspace": "مساحة العمل {span}",
  "login.workspaceSlugItsId": "الاسم المختصر لمساحة العمل، أو معرّفها.",
};
