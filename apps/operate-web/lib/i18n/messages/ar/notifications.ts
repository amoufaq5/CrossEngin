import type { TranslationOf } from "../../index";
import type { notifications as en } from "../en/notifications";

export const notifications: TranslationOf<typeof en> = {
  "notifications.alreadyRead": "مقروء مسبقًا{v0}.",
  "notifications.couldNotLoadYourNotifications": "تعذّر تحميل إشعاراتك: {error}",
  "notifications.deploymentDoesNotServeNotification":
    "هذا النشر لا يقدّم حالة قراءة الإشعارات، فلا شيء يستطيع تسجيل أنك اطّلعت على إشعار. تُفعَّل بالخيار `--read-state-routes` في operate-server.",
  "notifications.everythingDeploymentHasDeliveredYou": "كل ما سلّمه هذا النشر إليك داخل التطبيق",
  "notifications.grouped": "{v0} مجمّعة",
  "notifications.listPerRecipientWhatWas":
    "هذه القائمة خاصة بكل مستلم: فيها ما سُلّم إليك أنت، وليس كل إشعار لدى المستأجر. بيانات الدخول التي لا تحدد شخصًا لا تُنسب لأحد وترى قائمة فارغة؛ يحتاج تعريف مفتاح API إلى حقله الرابع ليظهر فيه شيء في الصندوق.",
  "notifications.markAllRead": "تعليم الكل كمقروء",
  "notifications.markedEverythingRead": "عُلّم الكل كمقروء.",
  "notifications.markedEverythingUpServerS":
    "عُلّم كل شيء كمقروء حتى وقت الخادم؛ الموضع المرسل كان في المستقبل فقُيّد.",
  "notifications.markedRead": "عُلّم كمقروء.",
  "notifications.marking": "جارٍ التعليم…",
  "notifications.markRead": "تعليم كمقروء",
  "notifications.nothingHasBeenDeliveredYou": "لم يُسلّم إليك شيء داخل التطبيق بعد.",
  "notifications.notice": "الإشعار",
  "notifications.notifications": "الإشعارات",
  "notifications.read": "مقروء",
  "notifications.readStateCouldNotRead": "تعذّرت قراءة حالة القراءة.",
  "notifications.readStateNotGrantedYou": "حالة القراءة غير ممنوحة لك.",
  "notifications.readStateNotServedHere": "حالة القراءة غير متاحة هنا.",
  "notifications.readStateUnknownNoticeArrived":
    "حالة القراءة غير معروفة لهذا الإشعار: وصل بعد أن قرأت هذه الصفحة تلك الإجابة، أو لم تشمله إجابة حالة القراءة بعد. حدّث الصفحة لإعادة السؤال.",
  "notifications.readStateUnknownNoticeDeployment":
    "حالة القراءة غير معروفة لهذا الإشعار: هذا النشر لا يقدّم حالة قراءة الإشعارات (`--read-state-routes`)، فلا شيء لديه إجابة ولن يأتي التحديث بإجابة.",
  "notifications.readStateUnknownNoticeRead":
    "حالة القراءة غير معروفة لهذا الإشعار: حالة القراءة غير ممنوحة لدورك (`--read-state-role`)، فلن يجيب شيء نيابة عنك ولن يغيّر التحديث ذلك.",
  "notifications.readStateUnknownNoticeServer":
    "حالة القراءة غير معروفة لهذا الإشعار: تعذّر على الخادم الإجابة الآن. قد يكون ذلك مؤقتًا، فقد يأتي التحديث بإجابة.",
  "notifications.surfaceGovernedReadStateRoutes":
    "{v0} تتحكم في هذه الواجهة `--read-state-routes` التي تفعّلها، و`--read-state-role` التي تمنحها لكل دور.",
  "notifications.unknown": "غير معروف",
  "notifications.unread": "غير مقروء",
  "notifications.youHaveNotOpenedNotice": "لم تفتح هذا الإشعار",
  "notifications.youHaveOpenedNotice": "فتحت هذا الإشعار",
  "notifications.yourNoticesListedBelowNothing":
    "{span} {detail} إشعاراتك مدرجة أدناه ولا شيء مخفي؛ ما ينقص هو السجل الذي يثبت أنك اطّلعت على أي منها، لذا يعدّ مؤشر الشريط الجانبي إشعارات الأيام السبعة الأخيرة بدل غير المقروءة.",
  "notifications.nNotices": {
    one: "إشعار واحد",
    two: "إشعاران",
    few: "{count} إشعارات",
    other: "{count} إشعار",
    many: "{count} إشعارًا",
  },
  "notifications.nUnread": "{count} غير مقروء",
  "notifications.nUnreadAtLeast": "+{count} غير مقروء",
};
