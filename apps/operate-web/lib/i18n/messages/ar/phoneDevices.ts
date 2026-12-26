import type { TranslationOf } from "../../index";
import type { phoneDevices as en } from "../en/phoneDevices";

export const phoneDevices: TranslationOf<typeof en> = {
  "phoneDevices.title": "الهواتف التي تتلقى إشعاراتك",
  "phoneDevices.intro":
    "تطبيقات الهاتف المسجَّل الدخول إليها باسمك والتي تتلقى الإشعارات الفورية في مساحة العمل هذه. يسجّل الهاتف نفسه عندما تفعّل الإشعارات في التطبيق؛ أزله من هنا إن فُقد أو صار لشخص آخر.",
  "phoneDevices.loading": "جارٍ قراءة هواتفك\u2026",
  "phoneDevices.loadFailed": "تعذّرت قراءة الهواتف المسجّلة باسمك.",
  "phoneDevices.notConfigured":
    "لا يرسل هذا الخادم إشعارات إلى تطبيقات الهاتف، فلا يمكن تسجيل أي هاتف. يفعّلها المشغّل بضبط NOTIFICATION_PUSH_PROVIDER على APNs أو Expo أو FCM.",
  "phoneDevices.none": "لا يتلقى أي هاتف إشعاراتك في مساحة العمل هذه.",
  "phoneDevices.unnamed": "هاتف بلا اسم",
  "phoneDevices.deviceLine":
    "{provider} \u00B7 رمز ينتهي بـ {ending} \u00B7 سُجّل في {registered} \u00B7 آخر تسجيل دخول في {refreshed}",
  "phoneDevices.providerApns": "آبل",
  "phoneDevices.providerExpo": "إكسبو",
  "phoneDevices.providerFcm": "أندرويد (فايربيس)",
  "phoneDevices.remove": "إزالة",
  "phoneDevices.removing": "جارٍ الإزالة\u2026",
  "phoneDevices.removed": "أُزيل الهاتف، ولم يعد يتلقى إشعاراتك.",
  "phoneDevices.alreadyGone": "كان ذلك الهاتف قد أُزيل من قبل.",
  "phoneDevices.footnote":
    "إن سجّل شخص آخر في مساحة العمل هذه الدخول على أحد هذه الهواتف، انتقل إليه وأُبلغت بذلك في إشعاراتك.",
};
