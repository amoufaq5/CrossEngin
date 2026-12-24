import type { TranslationOf } from "../../index";
import type { platformUsers as en } from "../en/platformUsers";

export const platformUsers: TranslationOf<typeof en> = {
  "platformUsers.adaLovelace": "سارة العتيبي",
  "platformUsers.apiKey": "--api-key",
  "platformUsers.apiKeyKeyRoleTenant": "--api-key key:role:tenant:principal",
  "platformUsers.createsRowAccessInsideTenant":
    "ينشئ صفًا في {span}. الوصول داخل المستأجر صلاحية منفصلة تُمنح من صفحة ذلك المستأجر. وتُعيَّن كلمة المرور لاحقًا من صفحة هذا المستخدم.",
  "platformUsers.doesNotLookLikeEmail": "لا يبدو هذا عنوان بريد إلكتروني",
  "platformUsers.e164Then715": "صيغة E.164: علامة + ثم من 7 إلى 15 رقمًا",
  "platformUsers.emailAddressRequired": "عنوان البريد الإلكتروني مطلوب",
  "platformUsers.emailFilterAppliedRegistryNot":
    "يطبّق السجل تصفية البريد الإلكتروني وليس على الصفوف المعروضة، فتشمل كل المستخدمين لا المحمّلين فقط. وهي تطابق {span}، لأن المساواة هي ما يخدمه {span2}: البحث بالبادئة أو بجزء من النص لا يستطيع استخدام ذلك الفهرس وسيكون مسحًا للجدول بمقارنة لكل صف. تصفّح الصفحات للاستعراض، أو الصق عنوانًا للوصول إليه مباشرة.",
  "platformUsers.exactEmailAddress": "عنوان البريد الإلكتروني كاملًا",
  "platformUsers.filterEmailAddress": "تصفية حسب البريد الإلكتروني",
  "platformUsers.find": "بحث",
  "platformUsers.identityFoldedLowerCaseBefore": "الهوية. تُحوَّل إلى أحرف صغيرة قبل حفظها.",
  "platformUsers.idSpecNamesIdPassword":
    "هذا هو المعرّف الذي يحدده تعريف {span} {span2}، وهو ما تُعيَّن كلمة المرور مقابله، وما يطلبه «منح العضوية» في صفحة المستأجر. يُعرض مجددًا حيثما احتيج إليه، في صفحة هذا المستخدم تحت {span3} وفي جدول أعضاء المستأجر، فهو هنا لتوفير خطوة لا لنسخه.",
  "platformUsers.keyRoleTenantPrincipal": "key:role:tenant:principal",
  "platformUsers.matchWholeAddressNotPrefix":
    "المطابقة على العنوان كاملًا لا على بادئته، فالعنوان الجزئي أو الخاطئ لا يجد شيئًا بدل أن يضيّق النتائج. حالة الأحرف لا تهم: تُحوَّل العناوين إلى أحرف صغيرة قبل المقارنة.",
  "platformUsers.metaUsers": "meta.users",
  "platformUsers.noUserHolds": "لا يوجد مستخدم يحمل {span}{v0}.",
  "platformUsers.noUsersStatus": "لا يوجد مستخدمون بالحالة «{status}».",
  "platformUsers.noUsersYet": "لا يوجد مستخدمون بعد.",
  "platformUsers.optionalE164SoLeading": "اختياري. بصيغة E.164، أي يبدأ بعلامة +.",
  "platformUsers.platformIdentityRegistrySuperAdmin": "سجل هويات المنصة · المسؤول الأعلى",
  "platformUsers.principalId": "معرّف الجهة {span}",
  "platformUsers.provision": "تجهيز",
  "platformUsers.provisioned": "جُهّز {email}.",
  "platformUsers.provisioning": "جارٍ التجهيز…",
  "platformUsers.provisioningCouldNotRecordedSo":
    "تعذّر تسجيل التجهيز، فرُفض بدلًا من تنفيذه دون تدقيق. يمكن إعادة المحاولة.",
  "platformUsers.provisioningOneHowPrincipalId":
    "تجهيز مستخدم هو ما يمنح معرّف الجهة في تعريف {span} صفًا. وإلى أن يكون له صف، تُرفض عمليات الكتابة التي تشير إليه، مثل فتح إشعار أو نشر تعريف سير عمل أو إجراء مراجعة صلاحيات، بسبب مفتاح خارجي.",
  "platformUsers.provisionUser": "تجهيز مستخدم",
  "platformUsers.registryRejectedTheseDetailsCheck":
    "رفض السجل هذه البيانات. تحقق من البريد الإلكتروني، ومن أن رقم الهاتف بصيغة E.164: علامة + ثم من 7 إلى 15 رقمًا.",
  "platformUsers.status": " بالحالة «{status}»",
  "platformUsers.statusMarkedHasNoTransition":
    "الحالة الموسومة {span} لا يوجد انتقال منها: لا شيء يعيد تفعيل تلك الهوية، ولأن كلمة المرور المعيّنة لها لا يمكن استخدامها لتسجيل الدخول أبدًا، يُرفض تعيينها. يبقى الصف في الحالتين، إذ تشير 97 عمودًا مفهرسًا إلى {span2}، فالإيقاف النهائي هو طريقة التعبير عن هوية مستنفدة بدل الحذف.",
  "platformUsers.terminal": "نهائية",
  "platformUsers.totalUsers": "إجمالي المستخدمين",
  "platformUsers.userAlreadyHoldsEmailAddress":
    "يوجد مستخدم يحمل هذا البريد الإلكتروني. تُحوَّل العناوين إلى أحرف صغيرة، فالعنوان الذي يختلف في حالة الأحرف فقط هو الهوية نفسها.",
  "platformUsers.usersEmailKey": "users_email_key",
  "platformUsers.wholeAddress": "العنوان كاملًا",
  "platformUsers.yourRoleDoesNotGrant":
    "دورك لا يمنح الوصول إلى سجل المستخدمين. وهو منفصل عن إدارة المستأجرين، فمسؤول المنصة ليس تلقائيًا مسؤولًا عن السجل (--platform-user-role).",
  "platformUsers.yourRoleDoesNotGrant2": "دورك لا يمنح صلاحية التجهيز (--platform-user-role).",
};
