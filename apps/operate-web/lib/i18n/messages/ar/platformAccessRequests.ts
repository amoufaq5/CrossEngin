import type { TranslationOf } from "../../index";
import type { platformAccessRequests as en } from "../en/platformAccessRequests";

export const platformAccessRequests: TranslationOf<typeof en> = {
  "platformAccessRequests.adminEmail": "بريد المسؤول {span}",
  "platformAccessRequests.approvalCouldNotRecordedSo":
    "تعذّر تسجيل الاعتماد، فرُفض بدل تنفيذه دون تدقيق. يمكن إعادة المحاولة.",
  "platformAccessRequests.approvalFailed": "فشل الاعتماد: {v0}",
  "platformAccessRequests.approveCreateWorkspace": "اعتماد وإنشاء مساحة العمل",
  "platformAccessRequests.approvingCreatesWorkspaceItsFirst":
    "الاعتماد ينشئ مساحة العمل ومسؤولها الأول وعضويته وكلمة مروره والإعدادات الافتراضية لمساحة العمل في معاملة واحدة، فإما أن يوجد كل ذلك بعدها أو لا يوجد شيء منه. لا يُرسل أي بريد: سلّم كلمة المرور للعميل بنفسك. الطلب المعلّق الذي لا يبتّ فيه أحد تنتهي صلاحيته، والطلبات المبتوت فيها تُحذف بعد فترة الاحتفاظ المحددة في النشر.",
  "platformAccessRequests.approvingNeedsThreeGrantsOnce":
    "يتطلب الاعتماد ثلاث صلاحيات معًا: مسؤول المنصة ومستخدمي المنصة ومسؤول بيانات الدخول، لأنه ينشئ مستأجرًا ويجهّز مستخدمًا ويعيّن كلمة مرور.",
  "platformAccessRequests.attachApprove": "إرفاق واعتماد",
  "platformAccessRequests.attaching": "جارٍ الإرفاق…",
  "platformAccessRequests.attachingExistingUserNeedsYour":
    "إرفاق مستخدم موجود يحتاج إلى تأكيدك أن الحساب يخص صاحب الطلب. حدّد المربع وحاول مجددًا.",
  "platformAccessRequests.blankUsesDeploymentSDefault":
    "الفراغ يستخدم الافتراضي في النشر (erp_admin ما لم يُضبط غيره).",
  "platformAccessRequests.cannotAttachedAccountOnlyActive":
    "لا يمكن إرفاقه: حالة الحساب {status}، ولا يُعطى مساحة عمل إلا مستخدم فعّال. أعد تفعيله من «المستخدمون» أولًا، أو غيّر البريد الإلكتروني.",
  "platformAccessRequests.changeEmailInstead": "غيّر البريد الإلكتروني بدلًا من ذلك",
  "platformAccessRequests.chartAccounts": "دليل الحسابات: {headline}",
  "platformAccessRequests.chartAccountsNotFinishedWorkspace":
    "لم يكتمل دليل الحسابات ({error}). اعتُمدت مساحة العمل، وتبقى الحسابات المنشأة، ويكمله «إنشاء دليل حسابات مبدئي» في صفحة مساحة العمل بعد إصلاح السبب.",
  "platformAccessRequests.chartAccountsServerDidNot":
    "دليل الحسابات: لم يذكر الخادم ما إذا كان قد أُنشئ.",
  "platformAccessRequests.confirmExistingAccountBelongsRequester":
    "أكّد أن الحساب الموجود يخص صاحب الطلب قبل إرفاقه.",
  "platformAccessRequests.copied": "نُسخ",
  "platformAccessRequests.copy": "نسخ",
  "platformAccessRequests.couldNotLoadAccessRequests": "تعذّر تحميل طلبات الوصول: {v0}",
  "platformAccessRequests.createdWorkspace": "أُنشئت مساحة العمل {span} لـ {span2}{v0}.",
  "platformAccessRequests.createStarterChartAccounts": "إنشاء دليل حسابات مبدئي{span}",
  "platformAccessRequests.currencyThreeLettersSuchUsd": "العملة ثلاثة أحرف، مثل AED.",
  "platformAccessRequests.currencyThreeUpperCaseLetters":
    "العملة ثلاثة أحرف لاتينية كبيرة، مثل AED.",
  "platformAccessRequests.customerNamedNoWorkspaceSlug":
    "لم يحدد العميل اسمًا مختصرًا لمساحة العمل. أدخل واحدًا.",
  "platformAccessRequests.customerSignsWorkspace":
    "يسجّل العميل الدخول بمساحة العمل {span}. {link}",
  "platformAccessRequests.decided": "بُتّ فيه {v0}{v1}{v2}",
  "platformAccessRequests.defaultCurrency": "العملة الافتراضية",
  "platformAccessRequests.deploymentDoesNotServeAccess":
    "هذا النشر لا يقدّم قائمة طلبات الوصول (--access-request-routes).",
  "platformAccessRequests.doesNotLookLikeEmail": "لا يبدو هذا عنوان بريد إلكتروني.",
  "platformAccessRequests.emailAlreadyHasUserStatus":
    "يوجد مستخدم بهذا البريد الإلكتروني (الحالة {status}). هل تريد إرفاقه بمساحة العمل الجديدة بدلًا من ذلك؟ يحتفظ بكلمة مروره، ولا تُعيَّن كلمة مرور.",
  "platformAccessRequests.emailBelongsUserWhoNot":
    "هذا البريد الإلكتروني يخص مستخدمًا غير فعّال. أعد تفعيله من «المستخدمون» أولًا، أو استخدم بريدًا آخر.",
  "platformAccessRequests.enterWorkspaceName": "أدخل اسم مساحة العمل.",
  "platformAccessRequests.enterWorkspaceSlug": "أدخل اسمًا مختصرًا لمساحة العمل.",
  "platformAccessRequests.existingUserKeepsTheirOwn":
    "يحتفظ المستخدم الموجود بكلمة مروره؛ والاعتماد لا يستبدلها أبدًا.",
  "platformAccessRequests.existingUserWhoKeepsTheir": " (مستخدم موجود، يحتفظ بكلمة مروره)",
  "platformAccessRequests.expired": " · منتهي",
  "platformAccessRequests.expires": " · ينتهي خلال {v0}",
  "platformAccessRequests.firstPassword": "كلمة المرور الأولى {span}",
  "platformAccessRequests.generate": "توليد",
  "platformAccessRequests.generateEnterFirstPassword": "ولّد كلمة مرور أولى أو أدخلها.",
  "platformAccessRequests.iHaveConfirmedExistingAccount":
    "تأكدتُ أن هذا الحساب الموجود يخص الشخص الذي أرسل هذا الطلب.",
  "platformAccessRequests.iUnderstandEveryPendingRequest": "{input}أفهم أن كل طلب معلّق سيُرفض.",
  "platformAccessRequests.lastCount": " ({v0} في آخر إحصاء)",
  "platformAccessRequests.n27LedgerAccountsWorkspaceS":
    "حسابات الأستاذ المبدئية، مع توجيه الإعدادات المالية لمساحة العمل إليها، كي تتمكن أول فاتورة من الترحيل. ألغِ التحديد لشركة تأتي بدليلها الخاص.",
  "platformAccessRequests.noChartAccountsRequestedWorkspace":
    "لم يُطلب دليل حسابات؛ تبدأ مساحة العمل دونه.",
  "platformAccessRequests.noneRequested": "— لم يُطلب شيء",
  "platformAccessRequests.noRequests": "لا توجد طلبات {status}.",
  "platformAccessRequests.onlyAttachIfYouHave":
    "لا ترفقه إلا إن تأكدت، خارج هذا الطلب، أن الحساب الموجود يخص صاحب الطلب. يستطيع أي شخص تقديم طلب ببريد شخص آخر.",
  "platformAccessRequests.openWorkspace": "افتح مساحة العمل",
  "platformAccessRequests.openWorkspace2": "فتح مساحة العمل ←",
  "platformAccessRequests.optionalThreeLetters": "اختياري. ثلاثة أحرف.",
  "platformAccessRequests.password": "كلمة المرور: {span} {copybutton}",
  "platformAccessRequests.passwordShownOnceSendCustomer":
    "تُعرض كلمة المرور هذه مرة واحدة. أرسلها إلى العميل عبر قناة غير البريد المذكور في الطلب، واطلب منه تغييرها من /account.",
  "platformAccessRequests.passwordWasRefused": "رُفضت كلمة المرور: {message}.",
  "platformAccessRequests.paymentTermsWholeNumberDays":
    "شروط الدفع عدد صحيح من الأيام، من 0 إلى 365.",
  "platformAccessRequests.reason": "السبب {span}",
  "platformAccessRequests.reason2": " · السبب: {decisionReason}",
  "platformAccessRequests.reasonRequiredRecordedDecision": "السبب مطلوب، ويُسجَّل مع القرار.",
  "platformAccessRequests.reasonRequiredRecordedEveryDecision": "السبب مطلوب، ويُسجَّل مع كل قرار.",
  "platformAccessRequests.recordedDecisionCustomerNotNotified":
    "يُسجَّل مع القرار. ولا يُبلَّغ العميل.",
  "platformAccessRequests.rejectAllPending": "رفض كل الطلبات المعلّقة",
  "platformAccessRequests.rejectedPendingRequest": {
    one: "رُفض طلب معلّق واحد.",
    two: "رُفض طلبان معلّقان.",
    few: "رُفضت {count} طلبات معلّقة.",
    other: "رُفض {count} طلب معلّق.",
    many: "رُفض {count} طلبًا معلّقًا.",
  },
  "platformAccessRequests.rejectedRequestFrom": "رُفض الطلب المقدَّم من {companyName}.",
  "platformAccessRequests.rejectionCouldNotRecordedSo":
    "تعذّر تسجيل الرفض، فلم يُنفَّذ. يمكن إعادة المحاولة.",
  "platformAccessRequests.rejectionCouldNotRecordedSo2":
    "تعذّر تسجيل الرفض، فلم يُرفض شيء. يمكن إعادة المحاولة.",
  "platformAccessRequests.rejectionFailed": "فشل الرفض: {v0}",
  "platformAccessRequests.rejectRequest": "رفض الطلب",
  "platformAccessRequests.rejectsEveryPendingRequestOnce":
    "يرفض كل الطلبات المعلّقة دفعة واحدة{v0}، بما فيها أي طلب يصل قبل أن ترسل. استخدمه لإزالة سيل من الطلبات، لا للبتّ في طلبات منفردة.",
  "platformAccessRequests.requestHasExpiredCanNo":
    "انتهت صلاحية هذا الطلب ولم يعد بالإمكان اعتماده. ارفضه، أو اطلب من العميل إرسال طلب جديد.",
  "platformAccessRequests.requestNoLongerExistsMay":
    "هذا الطلب لم يعد موجودًا. ربما بُتّ فيه ثم حُذف؛ حدّث القائمة.",
  "platformAccessRequests.requestWasAlreadyDecided": "سبق البتّ في هذا الطلب.",
  "platformAccessRequests.requestWasDecidedSomeoneElse":
    "بتّ شخص آخر في هذا الطلب أثناء اعتمادك له. لم يُنشأ شيء.",
  "platformAccessRequests.roleNameHasNoSpaces": "اسم الدور لا يحتوي مسافات.",
  "platformAccessRequests.roleNotOneDeploymentS":
    "هذا الدور غير معرّف في بيان هذا النشر، فلن يستطيع المسؤول فعل شيء. الأدوار المعرّفة: {v0}.",
  "platformAccessRequests.roleNotOneDeploymentS2":
    "هذا الدور غير معرّف في بيان هذا النشر، فلن يستطيع المسؤول فعل شيء.",
  "platformAccessRequests.serverBusyDerivingPasswordsTry":
    "الخادم مشغول باشتقاق كلمات المرور. حاول مجددًا بعد لحظة.",
  "platformAccessRequests.slugLowerCaseLettersDigits":
    "الاسم المختصر أحرف لاتينية صغيرة وأرقام وشرطات، ويبدأ بحرف (من 2 إلى 49 حرفًا).",
  "platformAccessRequests.slugReservedChooseAnother": "هذا الاسم المختصر محجوز. اختر غيره.",
  "platformAccessRequests.slugTermsVAsked":
    "الاسم المختصر: {span} · الشروط الإصدار {termsVersion} · طُلب {v0}{v1}",
  "platformAccessRequests.tickConfirmationFirst": "حدّد مربع التأكيد أولًا.",
  "platformAccessRequests.underMinute": "أقل من دقيقة",
  "platformAccessRequests.userAlreadyMemberNewWorkspace":
    "هذا المستخدم عضو في مساحة العمل الجديدة مسبقًا. لم يُنشأ شيء.",
  "platformAccessRequests.userEmailWasCreatedWhile":
    "أُنشئ مستخدم بهذا البريد الإلكتروني أثناء اعتمادك. اعتمد مرة أخرى ليُعرض عليك إرفاقه.",
  "platformAccessRequests.workspaceName": "اسم مساحة العمل {span}",
  "platformAccessRequests.workspacesCustomersHaveAskedSuper":
    "مساحات العمل التي طلبها العملاء · المسؤول الأعلى",
  "platformAccessRequests.workspaceSlug": "الاسم المختصر لمساحة العمل {span}",
  "platformAccessRequests.workspaceSlugAlreadyExistsChoose":
    "توجد مساحة عمل بهذا الاسم المختصر. اختر اسمًا آخر. لم يُنشأ شيء.",
  "platformAccessRequests.yourRoleDoesNotGrant":
    "دورك لا يمنح الوصول إلى قائمة طلبات الوصول (--platform-admin-role).",
  "platformAccessRequests.ago": "منذ {age}",
};
