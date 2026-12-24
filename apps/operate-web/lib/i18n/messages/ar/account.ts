import type { TranslationOf } from "../../index";
import type { account as en } from "../en/account";

export const account: TranslationOf<typeof en> = {
  "account.accountHasNoPasswordYet":
    "ليست لهذا الحساب كلمة مرور بعد، فلا يوجد ما يُغيَّر؛ يجب أن يعيّن المشغّل أول كلمة مرور قبل أن تتمكن من تغييرها بنفسك.",
  "account.accountNotActiveSoIts":
    "هذا الحساب غير فعّال، فلا يمكن تغيير كلمة مروره من هنا. يمكن للمشغّل تعيين كلمة مرور لحساب موقوف، وإعادة تفعيله هي ما يعيد إمكانية تسجيل الدخول.",
  "account.anyPassphraseUpCharactersThere":
    "أي عبارة مرور حتى {MAX_PASSWORD_LENGTH} حرفًا. لا يوجد حد أدنى للقوة.",
  "account.changeCouldNotRecordedSo":
    "تعذّر تسجيل التغيير، فلم يُنفَّذ: يجب أن يكون تغيير كلمة المرور قابلًا للتدقيق قبل تطبيقه. لم يتغير شيء، فحاول مجددًا.",
  "account.changePassword": "تغيير كلمة المرور",
  "account.changesPasswordCurrentOneWhat":
    "يغيّر هذا كلمة مرور {span}، والكلمة الحالية هي ما يخوّل ذلك، لذا لا يحتاج إلى صلاحية ولا يحدد مستخدمًا. المشغّل الذي يعيّن كلمة مرور شخص آخر يستخدم المسار الآخر، الذي لا يمكن توجيهه إلى صاحب الطلب نفسه.",
  "account.changing": "جارٍ التغيير…",
  "account.currentPassword": "كلمة المرور الحالية",
  "account.currentPasswordDidNotMatch": "كلمة المرور الحالية غير مطابقة. لم يتغير شيء.",
  "account.dashboard": "→ لوحة القيادة",
  "account.deploymentServesNoPasswordChange":
    "هذا النشر لا يقدّم مسارًا لتغيير كلمة المرور، فلا يوجد ما يُغيَّر هنا. يتوفر مع --credential-login في الواجهة البرمجية.",
  "account.deploymentSSchemaCarriesNo":
    "مخطط هذا النشر لا يتضمن بيانات المستخدم الحالي، فلا يمكن تسمية الدور الذي سجّلت الدخول به هنا.",
  "account.everySessionAccountHasEnded":
    "انتهت كل جلسات هذا الحساب، بما فيها هذه الجلسة؛ سجّل الدخول مجددًا بكلمة المرور الجديدة.",
  "account.existingSessionsWereNotRevoked":
    "لم تُلغَ الجلسات القائمة، بما فيها أي جلسات مفتوحة لك في مكان آخر. تبقى كل منها صالحة حتى تنتهي.",
  "account.newPasswordAgain": "كلمة المرور الجديدة مرة أخرى",
  "account.operateServerSetCredential": "operate-server set-credential",
  "account.passwordChanged": "تم تغيير كلمة المرور.",
  "account.recordedBeforeLandsWhoNever": "يُسجَّل قبل تطبيقه، مع هوية من نفّذه ودون القيمة أبدًا.",
  "account.requestFailed": "فشل الطلب ({status}).",
  "account.serverAnsweredBodyPageCould":
    "أجاب الخادم بالرمز {status} بمحتوى لم تستطع هذه الصفحة قراءته.",
  "account.serverRejectedRequestCheckBoth": "رفض الخادم الطلب. تحقق من كلمتي المرور وحاول مجددًا.",
  "account.serviceCredentialApiKeyRather":
    "هذه بيانات دخول خدمة (مفتاح API) وليست شخصًا، فلا توجد كلمة مرور لتغييرها. يُستبدل المفتاح من النشر الذي أصدره.",
  "account.thereNoForgotPasswordHere":
    "لا يوجد خيار «نسيت كلمة المرور» هنا، لأن هذا النشر لا يملك قناة بريد لإرسال رابط إعادة التعيين. إن تعذّر عليك تسجيل الدخول، يعيّن المشغّل كلمة مرور جديدة من {link} أو باستخدام {span} على خادم الواجهة البرمجية.",
  "account.tooManyFailedAttemptsSo":
    "محاولات فاشلة كثيرة، فقُفل هذا الحساب لفترة. لم يتغير شيء. يرتفع القفل من تلقاء نفسه، فانتظر وحاول مجددًا، أو اطلب من مشغّل تعيين كلمة مرور جديدة، فذلك يرفع القفل فورًا.",
  "account.twoNewPasswordsDoNot": "كلمتا المرور الجديدتان غير متطابقتين.",
  "account.userConsole": "لوحة المستخدمين",
  "account.yourNameEmailCouldNot":
    "تعذّر تحديد اسمك وبريدك الإلكتروني، فدليل المستخدمين في هذا النشر لم يستجب. الأدوار أعلاه مأخوذة من جلستك وهي صحيحة في الحالتين.",
  "account.yourOwn": "حسابك",
  "account.youSignedMachineCredentialApi":
    "سجّلت الدخول ببيانات دخول آلية (مفتاح API) لا تحدد شخصًا، فلا يوجد اسم أو بريد إلكتروني لعرضه. الأدوار أعلاه هي ما تحمله بيانات الدخول هذه.",
  "account.notificationSettings": "إعدادات الإشعارات",
  "account.notificationSettingsHint":
    "اختر الإشعارات التي تصلك داخل التطبيق وبالبريد الإلكتروني وبالرسائل النصية، وأضف الرقم الذي تُرسل إليه الرسائل النصية.",
};
