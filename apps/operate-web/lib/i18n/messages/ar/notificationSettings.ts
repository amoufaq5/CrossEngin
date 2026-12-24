import type { TranslationOf } from "../../index";
import type { notificationSettings as en } from "../en/notificationSettings";

export const notificationSettings: TranslationOf<typeof en> = {
  "notificationSettings.title": "إعدادات الإشعارات",
  "notificationSettings.subtitle": "كيف تُبلغك مساحة العمل هذه بما يخصك",
  "notificationSettings.intro":
    "اختر لكل نوع من الإشعارات أن يصلك داخل التطبيق أو بالبريد الإلكتروني أو برسالة نصية، أو كإشعار فوري بعد أن تفعّله في أحد المتصفحات. اختياراتك تخصك وحدك.",
  "notificationSettings.loading": "جارٍ تحميل إعداداتك…",
  "notificationSettings.loadFailed": "تعذّر تحميل إعدادات إشعاراتك.",
  "notificationSettings.notMounted":
    "لا يقدّم هذا الخادم إعدادات الإشعارات بعد، فتتبع كل الإشعارات القيم الافتراضية أدناه. يفعّلها المشغّل بالخيار `--preference-routes`.",
  "notificationSettings.categorySecurityAlert": "تنبيهات الأمان",
  "notificationSettings.categorySecurityAlertHint":
    "تسجيلات الدخول وتغيير كلمة المرور وغيرها مما يخص أمان حسابك.",
  "notificationSettings.categoryTransactional": "عن إجراء قمت به",
  "notificationSettings.categoryTransactionalHint": "تأكيد الإجراءات التي قمت بها، مثل طلب أرسلته.",
  "notificationSettings.categorySystemNotice": "إشعارات تحتاج إليك",
  "notificationSettings.categorySystemNoticeHint":
    "التذكيرات والمواعيد المستحقة وقرارات المراجعة وما ينتظر انتباهك.",
  "notificationSettings.categoryOperationalDigest": "الملخصات",
  "notificationSettings.categoryOperationalDigestHint":
    "ملخصات دورية تجمع عدة إشعارات في إشعار واحد.",
  "notificationSettings.categoryMarketing": "الأخبار والعروض",
  "notificationSettings.categoryMarketingHint": "أخبار المنتج. متوقفة ما لم تفعّلها بنفسك.",
  "notificationSettings.channelInApp": "داخل التطبيق",
  "notificationSettings.channelEmail": "البريد الإلكتروني",
  "notificationSettings.channelSms": "رسالة نصية",
  "notificationSettings.channelPush": "إشعار فوري",
  "notificationSettings.toggleLabel": "{category}: {channel}",
  "notificationSettings.locked":
    "تُرسل دائمًا. لا يمكن لأحد، لا أنت ولا غيرك، إيقاف تنبيهات الأمان والرسائل المتعلقة بإجراء قمت به.",
  "notificationSettings.isDefault": "افتراضي",
  "notificationSettings.isYourChoice": "اختيارك",
  "notificationSettings.useDefault": "العودة إلى الافتراضي",
  "notificationSettings.saving": "جارٍ الحفظ…",
  "notificationSettings.saved": "تم الحفظ.",
  "notificationSettings.resetDone": "عاد الإعداد إلى قيمته الافتراضية.",
  "notificationSettings.changedElsewhere":
    "تغيّر هذا الإعداد في نافذة أخرى، فلم يُحفظ تغييرك. تعرض الصفحة الآن القيمة الحالية؛ غيّرها مجددًا إن كنت لا تزال تريد ذلك.",
  "notificationSettings.channelNotConfigured":
    "لم تُهيّأ قناة {channel} على هذا الخادم بعد. يُحفظ اختيارك ويُطبّق حين تُهيّأ.",
  "notificationSettings.channelsUnknown":
    "لم يحدد هذا الخادم القنوات التي يرسل عبرها، فقد لا تكون الرسائل البريدية والنصية مهيأة بعد.",
  "notificationSettings.smsNeedsPhone":
    "تحتاج الرسائل النصية إلى رقم هاتف. أضف رقمًا أدناه، وإلا فلن تصلك.",
  "notificationSettings.phoneTitle": "رقم الهاتف للرسائل النصية",
  "notificationSettings.phoneIntro":
    "تُرسل الرسائل النصية، ومنها تنبيهات الأمان، إلى هذا الرقم. اكتبه بالصيغة الدولية: علامة + ثم رمز الدولة والرقم، مثل ‎+971 50 123 4567.",
  "notificationSettings.phoneNone": "لا يوجد رقم مسجّل.",
  "notificationSettings.phoneCurrent": "الرقم المسجّل: {phone}",
  "notificationSettings.phoneLabel": "رقم الهاتف",
  "notificationSettings.phoneSave": "حفظ الرقم",
  "notificationSettings.phoneRemove": "إزالة الرقم",
  "notificationSettings.phoneSaved": "تم حفظ الرقم.",
  "notificationSettings.phoneRemoved": "أُزيل الرقم. لن تُرسل إليك أي رسالة نصية.",
  "notificationSettings.phoneUnchanged": "هذا الرقم مسجّل بالفعل.",
  "notificationSettings.phoneChangedElsewhere":
    "تغيّر رقمك في نافذة أخرى، فلم يُحفظ هذا التغيير. تعرض الصفحة الآن الرقم المسجّل.",
  "notificationSettings.phoneUnverified":
    "يُسجَّل تغيير الرقم وتأكيده في سجل التدقيق دون الرقم نفسه.",
  "notificationSettings.phoneLoadFailed": "تعذّرت قراءة رقم هاتفك الآن.",
  "notificationSettings.languageTitle": "لغة رسائلك البريدية والنصية",
  "notificationSettings.languageIntro":
    "تُكتب الرسائل البريدية والنصية الخاصة بمساحة العمل هذه بهذه اللغة. وتغيير لغة وحدة التحكم يضبطها أيضًا.",
  "notificationSettings.languageLabel": "اللغة",
  "notificationSettings.languageWorkspace": "لغة مساحة العمل",
  "notificationSettings.languageSaved":
    "تم الحفظ. ستصلك رسائلك البريدية والنصية التالية بهذه اللغة.",
  "notificationSettings.languageLoadFailed": "تعذّرت قراءة لغتك الآن.",
  "notificationSettings.phoneConfirmed": "مؤكَّد. تُرسل الرسائل النصية إلى هذا الرقم.",
  "notificationSettings.phoneNotConfirmed":
    "لم يُؤكَّد بعد. لا يُرسل أي شيء إلى هذا الرقم حتى تُدخل الرمز المُرسل إليه.",
  "notificationSettings.phoneCodeSent":
    "أُرسل رمز من ستة أرقام إلى هذا الرقم. وهو صالح حتى {time}.",
  "notificationSettings.phoneCodeWaiting":
    "أُرسل رمز صالح حتى {time}؛ المحاولات المتبقية: {attempts}.",
  "notificationSettings.phoneCodeLabel": "الرمز الوارد في الرسالة النصية أو المكالمة",
  "notificationSettings.phoneCodeConfirm": "تأكيد",
  "notificationSettings.phoneCodeResend": "إرسال رمز جديد",
  "notificationSettings.phoneCodeResent": "أُرسل رمز جديد.",
  "notificationSettings.phoneConfirmedNow": "تم تأكيد الرقم. تُرسل الرسائل النصية إليه الآن.",
  "notificationSettings.phoneVerificationUnavailable":
    "لا يستطيع هذا الخادم تأكيد أرقام الهواتف، فلا يُرسل شيء إلى أي رقم. يُحفظ الرقم.",
  "notificationSettings.phoneCodeNotSentYet":
    "حُفظ الرقم، لكن تعذّر إرسال الرمز الآن. اطلب رمزًا جديدًا بعد دقيقة.",
  "notificationSettings.phoneCodeRateLimited":
    "حُفظ الرقم. أُرسل رمز قبل قليل، فانتظر قبل طلب رمز آخر.",
  "notificationSettings.unsubscribeTitle": "إيقاف هذه الرسائل",
  "notificationSettings.unsubscribeIntro":
    "يوقف هذا لحسابك، عبر البريد الإلكتروني، نوع الإشعار الذي كانت الرسالة التي جئت منها تتعلق به. لا تتغيّر الإشعارات الأخرى، ولا الإشعارات نفسها داخل التطبيق.",
  "notificationSettings.unsubscribeConfirm": "إلغاء الاشتراك",
  "notificationSettings.unsubscribeWorking": "جارٍ إلغاء الاشتراك…",
  "notificationSettings.unsubscribeDone":
    "تم. لن تصلك هذه الرسائل بعد الآن. يمكنك إعادة تفعيلها من الحساب، إعدادات الإشعارات.",
  "notificationSettings.unsubscribeFailed":
    "تعذّر تنفيذ طلبك الآن. حاول لاحقًا، أو غيّر إعدادات إشعاراتك في وحدة التحكم.",
  "notificationSettings.unsubscribeMissing":
    "هذا الرابط غير مكتمل. افتحه مجددًا من الرسالة التي ورد فيها.",
  "notificationSettings.unsubscribeSettings": "إعدادات الإشعارات",
  "notificationSettings.phoneNoSender":
    "لا يستطيع هذا الخادم إرسال رسائل نصية أو إجراء مكالمات بعد، فلا يمكن تأكيد الرقم. يُحفظ الرقم ولا يُرسل إليه شيء.",
  "notificationSettings.phoneSavedCallOffered":
    "حُفظ الرقم. لا يستطيع هذا الخادم إرسال الرمز برسالة نصية، لكنه يستطيع الاتصال بالرقم: اختر «اتصل بي لقراءة الرمز» وسنقرؤه لك.",
  "notificationSettings.phoneCallPlaced":
    "نتصل برقمك الآن. أجب لتسمع رمزك المكوّن من ستة أرقام، يُقرأ مرتين.",
  "notificationSettings.phoneCallInstead": "اتصل بي بدلًا من ذلك",
  "notificationSettings.phoneCallMe": "اتصل بي لقراءة الرمز",
  "notificationSettings.phoneCallHint":
    "للهاتف الأرضي أو لهاتف لا يستقبل الرسائل النصية: نتصل بالرقم ونقرأ الرمز مرتين. تتشارك الرسائل والمكالمات حدًّا واحدًا: رمز واحد في الدقيقة وخمسة في اليوم.",
};
