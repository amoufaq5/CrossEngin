import type { TranslationOf } from "../../index";
import type { setup as en } from "../en/setup";

export const setup: TranslationOf<typeof en> = {
  "setup.acmeOperations": "عمليات الريادة",
  "setup.activateSystem": "تفعيل هذا النظام",
  "setup.addDueDateRentalsLet":
    "أضف تاريخ استحقاق لعقود التأجير، واسمح للموظفين بتسجيل مبلغ التأمين المدفوع.",
  "setup.anthropicApiKey": "ANTHROPIC_API_KEY",
  "setup.approved": "{span}معتمد",
  "setup.archived": "مؤرشف",
  "setup.askYourAdministratorRaiseAi":
    "اطلب من المسؤول رفع ميزانية الذكاء الاصطناعي، أو حاول مجددًا بعد تجديدها.",
  "setup.askYourAdministratorSetOperate":
    "اطلب من المسؤول ضبط مفاتيح بيئة الذكاء الاصطناعي في operate-server (مثل {code} أو {code2}) وإعادة تشغيله، ثم حاول مجددًا.",
  "setup.assemblingProposalReview": "جارٍ تجميع المقترح للمراجعة.",
  "setup.attempt": "المحاولة {attempt} من {maxAttempts}",
  "setup.buildOperateServerHasAi":
    "هذا الإصدار من operate-server يملك مزوّد ذكاء اصطناعي لكن دون قائمة انتظار لمهام التصميم. اطلب من المسؤول تفعيل التصميم غير المتزامن، ثم حاول مجددًا.",
  "setup.cancellingStopsWatchingHereDesign":
    "الإلغاء يوقف المتابعة هنا فقط، فالتصميم يستمر على الخادم وسيظهر تحت «المقترحات السابقة».",
  "setup.changeRemovesRenamesSomething": "هذا التغيير يحذف شيئًا أو يعيد تسميته. {span}",
  "setup.charactersGenerated": "حرفًا مُولّدًا",
  "setup.checkingDesign": "جارٍ فحص التصميم…",
  "setup.couldNotLoadProposals": "تعذّر تحميل المقترحات: {listError}",
  "setup.couldNotLoadReviewDecisions": "تعذّر تحميل قرارات المراجعة: {decisionsError}",
  "setup.couldNotProposalItsStatus":
    "تعذّر {action} ذلك المقترح، فقد تغيّرت حالته. حُدّثت القائمة.",
  "setup.crossCheckingEveryReferencePermission":
    "جارٍ التحقق المتقاطع من كل مرجع وصلاحية وانتقال في سير العمل.",
  "setup.describe": "الوصف",
  "setup.describeYourBusinessAiDesigns": "صِف عملك، ويصمّم الذكاء الاصطناعي نظامك",
  "setup.describeYourCompanyAiBuilds": "صِف شركتك، ويبني الذكاء الاصطناعي نظامك",
  "setup.designAnotherSystem": "تصميم نظام آخر",
  "setup.designCouldNotCompleted": "تعذّر إكمال التصميم.",
  "setup.designFinishedButServerReturned": "انتهى التصميم لكن الخادم لم يُرجع مقترحًا.",
  "setup.designingYourSystem": "جارٍ تصميم نظامك…",
  "setup.draft": "مسودة",
  "setup.draft2": "هذه المسودة",
  "setup.exactlyWhatActivatingSystemWill":
    "ما سينشئه تفعيل هذا النظام بالضبط: كل حقل وصلاحية وحالة في سير العمل.",
  "setup.explainWhatYourBusinessDoes":
    "اشرح طبيعة عملك وما تحتاج إلى إدارته. يصمّم المهندس الذكي الكيانات والأدوار والصلاحيات وسير العمل، ويبني فوق نظامك الحالي بدل أن يستبدله. تراجع التصميم قبل تفعيله، وقد يحتاج مشغّل المنصة إلى اعتماده أولًا.",
  "setup.finishingUp": "جارٍ الإنهاء…",
  "setup.firstDraftDidNotValidate":
    "لم تجتز المسودة الأولى التحقق بنجاح، والذكاء الاصطناعي يصحّحها.",
  "setup.fixingValidation": {
    one: "جارٍ إصلاح مشكلة تحقق واحدة",
    two: "جارٍ إصلاح مشكلتي تحقق",
    few: "جارٍ إصلاح {count} مشكلات تحقق",
    other: "جارٍ إصلاح {count} مشكلة تحقق",
  },
  "setup.generateSystem": "إنشاء النظام",
  "setup.goLive": "التشغيل الفعلي",
  "setup.grouped": "{itemCount} مجمّعة",
  "setup.keyframesCeStripeFromBackground":
    "@keyframes ce-stripe{from{background-position:0 0}to{background-position:1.4142rem 0}}",
  "setup.leaveUntickedRevisionDropsEntity":
    "إن تركته دون تحديد، فأي تعديل يحذف كيانًا أو حقلًا أو دورًا أو سير عمل أو عرضًا يُرفض بدل أن يُحفظ.",
  "setup.loadingDecisions": "جارٍ تحميل القرارات…",
  "setup.monthlyAiBudgetExhausted": "استُنفدت ميزانية الذكاء الاصطناعي الشهرية.",
  "setup.moreBeingCorrected": "+{v0} أخرى قيد التصحيح",
  "setup.noProposalsYetDescribeYour": "لا توجد مقترحات بعد، فصِف شركتك أعلاه.",
  "setup.noticesGroupedIntoOneMessage":
    "جُمعت الإشعارات في رسالة واحدة بسبب إعدادات ساعات الهدوء لديك.",
  "setup.nowActiveItsSchemaServed":
    "أصبح {span} فعّالًا ومخططه متاحًا فورًا، فكل شاشة وجدول وسير عمل جاهز للاستخدام.",
  "setup.openaiApiKey": "OPENAI_API_KEY",
  "setup.openDashboard": "فتح لوحة القيادة",
  "setup.previousProposals": "المقترحات السابقة",
  "setup.proposalCanNoLongerActivated":
    "لم يعد بالإمكان تفعيل هذا المقترح، فقد تغيّرت حالته. راجع قائمة المقترحات أدناه.",
  "setup.queued": "في الانتظار…",
  "setup.readyActivateFindUnderPrevious": "جاهز للتفعيل، تجده تحت «المقترحات السابقة» ↓",
  "setup.refineYourDescriptionRetry": "حسّن وصفك وأعد المحاولة.",
  "setup.refiningAttempt": "جارٍ التحسين (المحاولة {attempt} من {maxAttempts})…",
  "setup.refiningDesign": "جارٍ تحسين التصميم…",
  "setup.rejected": "{span}مرفوض",
  "setup.reviewDecisions": "قرارات المراجعة",
  "setup.reviewWhatAiDesignedNothing":
    "راجع ما صمّمه الذكاء الاصطناعي. لا شيء يصبح فعّالًا حتى تفعّله.",
  "setup.revise": "تعديل {name}",
  "setup.revise2": "تعديل",
  "setup.reviseDesign": "تعديل التصميم",
  "setup.revision": "تعديل",
  "setup.sayWhatChangeAiRewrites":
    "اذكر ما يجب تغييره. يعيد الذكاء الاصطناعي كتابة هذا التصميم بتغييرك ويحفظ النتيجة كمسودة جديدة، ولا يتغير {v0}. تراجع المسودة الجديدة قبل تفعيلها، كأي تصميم.",
  "setup.somethingWentWrong": "حدث خطأ: {message}",
  "setup.somethingWentWrong2": "حدث خطأ…",
  "setup.starting": "جارٍ البدء…",
  "setup.startOver": "البدء من جديد",
  "setup.stoppedAfter": {
    one: "توقف بعد محاولة واحدة.",
    two: "توقف بعد محاولتين.",
    few: "توقف بعد {count} محاولات.",
    other: "توقف بعد {count} محاولة.",
  },
  "setup.summaries": "الملخصات",
  "setup.systemName": "اسم النظام {span}",
  "setup.unknownProposal": "مقترح غير معروف",
  "setup.usedMonthAskYourAdministrator":
    "استُخدم {span} من {span2} هذا الشهر. اطلب من المسؤول رفع ميزانية الذكاء الاصطناعي، أو حاول مجددًا بعد تجديدها.",
  "setup.usuallyTakes3060Seconds": "يستغرق هذا عادةً من 30 إلى 60 ثانية، ويمكنك متابعة العمل.",
  "setup.usuallyTakes3060Seconds2": "يستغرق هذا عادةً من 30 إلى 60 ثانية.",
  "setup.via": "عبر {providerLabel}",
  "setup.waitingDesignWorkerPickUp": "بانتظار أن يتولى عامل تصميم هذه المهمة.",
  "setup.weWholesaleCoffeeDistributorWe":
    "نحن موزّع قهوة بالجملة: نُدير الموردين وأوامر الشراء ودفعات التحميص والتوصيل. يستلم موظفو المستودع الشحنات، ويتولى مديرو الحسابات طلبات العملاء، وتعتمد الإدارة المالية الفواتير…",
  "setup.whatActivatingSystemWillDo": "ما سيفعله تفعيل هذا النظام بنظامك الفعّال.",
  "setup.whatDoesYourCompanyDo": "ما طبيعة عمل شركتك؟",
  "setup.whatPlatformReviewersDecidedAbout": "ما قرره مراجعو المنصة بشأن الأنظمة التي قدّمتها.",
  "setup.whatShouldChange": "ما الذي يجب تغييره؟",
  "setup.workflows": "سير العمل",
  "setup.writingYourEntitiesFieldsRoles":
    "جارٍ كتابة الكيانات والحقول والأدوار والعلاقات وسير العمل.",
  "setup.yourLiveSystem": "نظامك الفعّال",
  "setup.yourSystemLive": "نظامك يعمل الآن",
};
