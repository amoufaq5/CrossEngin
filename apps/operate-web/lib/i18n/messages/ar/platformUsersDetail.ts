import type { TranslationOf } from "../../index";
import type { platformUsersDetail as en } from "../en/platformUsersDetail";

export const platformUsersDetail: TranslationOf<typeof en> = {
  "platformUsersDetail.account": "/account",
  "platformUsersDetail.anyFailedAttemptLockAccount":
    " ورُفع أي قفل على هذا الحساب بسبب محاولات فاشلة.",
  "platformUsersDetail.anyPassphraseUpCharacters": "أي عبارة مرور حتى {MAX_PASSWORD_LENGTH} حرفًا",
  "platformUsersDetail.boundedLengthNoStrengthFloor":
    "محدودة الطول ودون حد أدنى للقوة. سلّمها عبر قناة منفصلة، فلن تُعرض هنا مجددًا.",
  "platformUsersDetail.cannotUserWhoseStatusReload":
    "لا يمكن {action} مستخدم حالته {v0}؛ أعد التحميل لترى وضعه الحالي.",
  "platformUsersDetail.confirmUserId": "تأكيد معرّف المستخدم",
  "platformUsersDetail.deploymentServesNoCredentialRoute":
    "هذا النشر لا يقدّم مسار بيانات الدخول: لم تُمنح --credential-admin-role، فالمسار غير مفعّل أصلًا وليس مفعّلًا ويرفض. امنحها لاستخدام هذه اللوحة؛ وحتى ذلك الحين فالطريق هو `operate-server set-credential` من سطر الأوامر في حاوية الواجهة البرمجية.",
  "platformUsersDetail.deploymentServesNoPlatformUser":
    "هذا النشر لا يقدّم مسارات مستخدمي المنصة: لم يُمرَّر --platform-user-routes، فالقراءة التي تحتاجها هذه الصفحة غير مفعّلة أصلًا وليست مفعّلة وترفض. لا شيء هنا يخص هذا المعرّف حتى تُفعَّل.",
  "platformUsersDetail.membershipsGrantedMovedFromTenant":
    "تُمنح العضويات وتُنقل من المستأجر الذي تنتمي إليه، لأن العضوية محصورة في مستأجر ولا توجد قراءة تعرض عضويات مستخدم واحد عبر جميع المستأجرين؛ {link} وأدر أعضاءه هناك.",
  "platformUsersDetail.noStatusChangeAvailableFrom":
    "لا يتوفر تغيير حالة من هنا. ولا شيء يحذف الصف في الحالتين، إذ تشير 97 عمودًا مفهرسًا إلى meta.users، فالإيقاف النهائي هو طريقة التعبير عن هوية مستنفدة.",
  "platformUsersDetail.nothingWasWrittenCredentialMay":
    "لم يُكتب شيء، فلا يجوز تغيير بيانات الدخول ما دام التغيير لا يمكن تسجيله، لذا تستحق إعادة المحاولة.",
  "platformUsersDetail.nothingWasWrittenLineAbove":
    "لم يُكتب شيء. السطر أعلاه يوضح ما يجب انتظاره: حد معدّل أمام هذا المسار، أو قفل على الحساب بسبب محاولات دخول فاشلة يرتفع من تلقاء نفسه. لا يحتاج أي منهما إلى تغيير هنا، فأعد المحاولة بعد لحظة.",
  "platformUsersDetail.nothingWasWrittenThreeRefusals":
    "لم يُكتب شيء. ثلاثة أسباب رفض تشترك في هذه الحالة: الجلسة لا تحمل أي دور في --credential-admin-role؛ أو المعرّف هو الحساب الذي سجّلت الدخول به، وهذا يغيّر كلمة مروره من /account لأن ذلك المسار يثبت الحيازة؛ أو حالة هذا المستخدم لم تعد تسمح بذلك، فأعد التحميل لترى وضعه. السطر أعلاه يوضح أيها.",
  "platformUsersDetail.noUserFoundId": "لم يُعثر على مستخدم بهذا المعرّف.",
  "platformUsersDetail.openTenant": "افتح المستأجر",
  "platformUsersDetail.passwordSet": "عُيّنت كلمة المرور لـ {email}.{v0}",
  "platformUsersDetail.passwordSetLoggingStillRefused":
    "عُيّنت كلمة المرور لـ {email}، وما زال تسجيل الدخول مرفوضًا.{v0}",
  "platformUsersDetail.recordedBeforeLandsWhoWhom":
    "يُسجَّل قبل تطبيقه، مع هوية المنفّذ والمستهدف ودون القيمة أبدًا.",
  "platformUsersDetail.refusedSessionHoldsNoRole":
    "مرفوض: هذه الجلسة لا تحمل أي دور في --platform-user-role، وهي الصلاحية التي تحتاجها إجراءات الحالة هذه.",
  "platformUsersDetail.retire": "إيقاف نهائي",
  "platformUsersDetail.retireIdentityRetiredTerminalNothing":
    "إيقاف هذه الهوية نهائيًا؟\n\nالإيقاف النهائي حالة لا رجعة منها.\n\nلا يحذف هذا الصف: تشير 97 عمودًا مفهرسًا إلى meta.users، فلا يمكن إزالة مستخدم قام بإجراءات دون إتلاف سجل ما قام به. الإيقاف النهائي هو طريقة التعبير عن هوية مستنفدة.",
  "platformUsersDetail.retiring": "جارٍ الإيقاف النهائي…",
  "platformUsersDetail.setPassword": "تعيين كلمة المرور",
  "platformUsersDetail.setsUserSPasswordNot":
    "يعيّن هذا كلمة مرور {span} المستخدم وليس كلمة مرورك. لا يطلب كلمة مروره الحالية، لذا لا يمكن توجيهه إلى الحساب الذي سجّلت الدخول به؛ غيّر كلمة مرورك من {link}، الذي يثبت الحيازة بدلًا من ذلك.",
  "platformUsersDetail.setting": "جارٍ التعيين…",
  "platformUsersDetail.thereNoMetaUsersRow":
    "لا يوجد صف في meta.users بهذا المعرّف، وهذا ليس كالإيقاف النهائي، فالهوية الموقوفة نهائيًا تحتفظ بصفها. حمّلت الصفحة صفًا ثم زال في الأثناء. أعد التحميل لترى الوضع.",
  "platformUsersDetail.this": "هذا",
  "platformUsersDetail.typedNotCopiedYouNaming":
    "يُكتب يدويًا ولا يُنسخ لك: تحديد المستخدم الخطأ يقفل حساب شخص حقيقي ويسلّم حسابه لمن اختار كلمة المرور.",
  "platformUsersDetail.typeUserIdShownAbove": "اكتب معرّف المستخدم المعروض أعلاه",
  "platformUsersDetail.user": "المستخدم {done}.",
  "platformUsersDetail.user2": "المستخدم",
  "platformUsersDetail.userNoLongerExists": "هذا المستخدم لم يعد موجودًا.",
  "platformUsersDetail.userRetiredRetiredTerminalNothing":
    "هذا المستخدم موقوف نهائيًا، وهي حالة لا رجعة منها، فكلمة المرور المعيّنة الآن لن يستخدمها أحد أبدًا. يرفضها الخادم لهذا السبب، ولذا لا يوجد نموذج هنا. جهّز هوية جديدة بدلًا من ذلك.",
  "platformUsersDetail.users": "→ المستخدمون",
  "platformUsersDetail.userSStatusWhichConsole":
    "حالة هذا المستخدم «{status}»، ولا توجد لهذه اللوحة قاعدة لها، فقد كتبها خادم أحدث. لا يُعرض هنا شيء بدل نموذج لا يمكن بيان نتيجته.",
  "platformUsersDetail.userSuspendedPasswordWillSet":
    "هذا المستخدم موقوف. ستُعيَّن كلمة المرور ويبقى تسجيل الدخول مرفوضًا حتى يُعاد تفعيله، فهذا يجهّز بيانات دخول ولا يعيد الوصول. أعد التفعيل من الإجراءات أعلاه حين تريد ذلك.",
  "platformUsersDetail.writeSawUserRowStood":
    "رأت عملية الكتابة هذا المستخدم بحالة {span}، أي الصف كما كان في تلك اللحظة لا كما حمّلته هذه الصفحة. أعد التفعيل من الإجراءات أعلاه قبل أن تفيد كلمة المرور.",
};
