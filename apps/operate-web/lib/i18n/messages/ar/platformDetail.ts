import type { TranslationOf } from "../../index";
import type { platformDetail as en } from "../en/platformDetail";

export const platformDetail: TranslationOf<typeof en> = {
  "platformDetail.apiDoesNotServeStarter":
    "هذه الواجهة البرمجية لا تقدّم مسار الدليل المبدئي؛ يلزم إصدار من operate-server يتضمنه.",
  "platformDetail.archiveTenantItsWorkspaceBecomes":
    "أرشفة هذا المستأجر؟ تصبح مساحة عمله غير متاحة حتى يُعاد تفعيلها.",
  "platformDetail.archiving": "جارٍ الأرشفة…",
  "platformDetail.cannotTenantItsCurrentState": "لا يمكن {action} مستأجر في حالته الحالية.",
  "platformDetail.changeCouldNotRecordedSo":
    "تعذّر تسجيل التغيير، فرُفض بدل تطبيقه دون تدقيق. لم يُكتب شيء، ويمكن إعادة المحاولة.",
  "platformDetail.chartAccounts": "دليل الحسابات",
  "platformDetail.chartVersion": "إصدار الدليل {version}.",
  "platformDetail.chartWasNotCreated": "لم يُنشأ الدليل: {v0}",
  "platformDetail.chartWasNotCreated2": "لم يُنشأ الدليل: {message}",
  "platformDetail.chartWasNotCreatedBecause":
    "لم يُنشأ الدليل لتعذّر تسجيل العملية. حاول مجددًا حين يصبح سجل التدقيق متاحًا.",
  "platformDetail.chartWasNotFinished": "لم يكتمل الدليل ({message}).",
  "platformDetail.chooseWhetherGrantsAccessNow":
    "اختر ما إذا كان هذا يمنح الوصول الآن أم يكتفي بالدعوة",
  "platformDetail.creates21StarterLedgerAccounts":
    "ينشئ حسابات الأستاذ المبدئية التي تنقص مساحة العمل هذه، ويوجّه إليها الإعدادات المالية غير المضبوطة، كي تتمكن الفاتورة أو فاتورة المورد أو الدفعة من الترحيل. تُترك الحسابات الموجودة والإعدادات المختارة كما هي، فإعادة التشغيل لا تغيّر شيئًا قائمًا. لا يُوجَّه إعداد إلى حساب كان لدى مساحة العمل إلا إذا كان من نوع الدليل وفعّالًا ويقبل الترحيل؛ وإلا يُدرج ليختاره مسؤول مساحة العمل.",
  "platformDetail.createStarterChartAccounts": "إنشاء دليل حسابات مبدئي",
  "platformDetail.creatingChartAccountsNeedsPlatform":
    "يتطلب إنشاء دليل الحسابات صلاحية مسؤول المنصة، ودورك لا يملكها.",
  "platformDetail.deploymentServesNoTenantRegistry":
    "هذا النشر لا يقدّم سجل المستأجرين، فلا يوجد ما يُعرض هنا. يتوفر مع {span} و{span2} في الواجهة البرمجية، وهو خيار في النشر لا أمر يخص هذا المعرّف.",
  "platformDetail.grant": "منح",
  "platformDetail.grantCouldNotRecordedSo":
    "تعذّر تسجيل المنح، فرُفض بدل تنفيذه دون تدقيق. لم يُكتب شيء، ويمكن إعادة المحاولة.",
  "platformDetail.granted": "مُنح الدور {primaryRole} للمستخدم {userId} بالحالة {status}.",
  "platformDetail.granting": "جارٍ المنح…",
  "platformDetail.grantMembership": "منح العضوية",
  "platformDetail.hrManagerErpViewer": "hr_manager, erp_viewer",
  "platformDetail.invited": "مدعو",
  "platformDetail.members": "الأعضاء",
  "platformDetail.membership": "العضوية {done}.",
  "platformDetail.membershipNoLongerExistsRefresh":
    "هذه العضوية لم تعد موجودة. حدّث قائمة الأعضاء.",
  "platformDetail.membershipNoLongerStateShown":
    "هذه العضوية لم تعد في الحالة المعروضة هنا، فرُفض التغيير بدل تطبيقه من حالة لا يجوز منها ({message}). حدّث قائمة الأعضاء.",
  "platformDetail.mustNameRoleTenantS":
    "يجب أن يكون دورًا يعرّفه بيان هذا المستأجر. نص حر، لأن المسار الذي يقدّم القائمة يجيب عن {em} مستأجر لا عن هذا المستأجر تحديدًا، لكن المنح يُفحص مقابل البيان الصحيح، والدور غير المعرّف يُذكر أدناه مع الأدوار المعرّفة. يُقبل الدور غير المعرّف ويُحفظ، لكنه لا يمنح شيئًا عند الخدمة.",
  "platformDetail.nobodyHoldsMembershipTenant": "لا يحمل أحد عضوية في هذا المستأجر.",
  "platformDetail.noTenantFoundId": "لم يُعثر على مستأجر بهذا المعرّف.",
  "platformDetail.nothingPreselectedPromisesAccessGrants":
    "لا شيء محدد مسبقًا. {span} يعد بالوصول و{span2} يمنحه، ولا تُعد إلا العضوية الفعّالة مستلمًا للإشعارات.",
  "platformDetail.notUuidCopyIdFrom": "هذا ليس معرّف UUID؛ انسخ المعرّف من /platform/users",
  "platformDetail.onlyActiveWorkspaceCanGiven":
    "لا يمكن إعطاء دليل إلا لمساحة عمل فعّالة؛ وهذه حالتها {status}.",
  "platformDetail.openRegistry": "افتح السجل",
  "platformDetail.optionalCommaSeparatedSameRule":
    "اختياري، مفصولة بفواصل. تنطبق القاعدة نفسها على كل دور، وكل منها إضافي: تحمل الجلسة كل دور تمنحه العضوية.",
  "platformDetail.pasteFromPlatformUsers": "الصق من /platform/users",
  "platformDetail.platformAdmin": "--platform-admin",
  "platformDetail.platformAdminRole": "--platform-admin-role",
  "platformDetail.primaryRole": "الدور الأساسي {span}",
  "platformDetail.primaryRoleRequired": "الدور الأساسي مطلوب",
  "platformDetail.principalIdExistingUserFind":
    "معرّف الجهة لمستخدم موجود. {link} للعثور على مستخدم أو تجهيزه.",
  "platformDetail.reasonChange": "سبب هذا التغيير",
  "platformDetail.reasonRequiredRecordedPermanently": "السبب (إلزامي، ويُسجَّل نهائيًا)",
  "platformDetail.refusedSessionHoldsNoRole":
    "مرفوض: هذه الجلسة لا تحمل أي دور في --platform-user-role، وهي الصلاحية التي يحتاجها {action}.",
  "platformDetail.registryHasNeverHeardId":
    "لم يسجّل السجل هذا المعرّف قط. العضوية هي الربط بين مستخدم ومستأجر، فهذا يعني أنه لا يوجد صف في meta.users يحمل المعرّف الذي لصقته (أو أن صف هذا المستأجر قد زال). جهّز المستخدم أولًا من /platform/users.",
  "platformDetail.registryRejectedTheseDetailsUser":
    "رفض السجل هذه البيانات. يجب أن يكون معرّف المستخدم UUID، وألا يكون الدور فارغًا أو يحتوي مسافة؛ فنطاق الجلسة مفصول بمسافات، واسم الدور الذي فيه مسافة سيُقرأ كدورين.",
  "platformDetail.revoking": "جارٍ الإلغاء…",
  "platformDetail.revokingNotEndMembershipThere":
    "الإلغاء ليس نهاية العضوية: يوجد صف واحد لكل مستخدم في كل مستأجر، فالعضوية الملغاة تُستعاد بالتفعيل بدل منحها من جديد، ومنح عضوية موجودة يُرفض كتعارض.",
  "platformDetail.roleNameCannotContainSpace":
    "لا يمكن أن يحتوي اسم الدور على مسافة، فنطاق الجلسة مفصول بمسافات",
  "platformDetail.schemaName": "اسم المخطط",
  "platformDetail.searchLocale": "لغة البحث",
  "platformDetail.secondaryRoleCannotContainSpace": "لا يمكن أن يحتوي الدور الثانوي {v0} على مسافة",
  "platformDetail.secondaryRoles": "الأدوار الثانوية",
  "platformDetail.status": "الحالة {span}",
  "platformDetail.tenantCanProvisionedServedNo":
    "يمكن تجهيز المستأجر وخدمته دون أعضاء، فبيانات الدخول التي تصل إليه منفصلة، لكن حتى يُمنح أحد عضوية لن يتمكن أي شخص من تسجيل الدخول إليه ولن يُحدَّد جمهور لأي إشعار هنا.",
  "platformDetail.tenantId": "معرّف المستأجر",
  "platformDetail.tenantNoLongerExists": "هذا المستأجر لم يعد موجودًا.",
  "platformDetail.userAlreadyHoldsMembershipTenant":
    "يحمل هذا المستخدم عضوية في هذا المستأجر مسبقًا؛ يوجد صف واحد لكل مستخدم في كل مستأجر، فالمنح الثاني تعارض وليس دورًا ثانيًا. غيّر الصف الموجود بدلًا من ذلك، والعضوية الملغاة تُستعاد بالتفعيل.",
  "platformDetail.userId": "معرّف المستخدم {span}",
  "platformDetail.userIdRequired": "معرّف المستخدم مطلوب",
  "platformDetail.whoHoldsAccessInsideTenant":
    "من يملك الوصول داخل هذا المستأجر، وبأي دور. يُوصل إلى العضويات من المستأجر لأنه النطاق الذي تنتمي إليه، ولا توجد قراءة تعرض عضويات مستخدم واحد عبر المستأجرين.",
  "platformDetail.your": "الخاص بك",
  "platformDetail.yourRoleDoesNotGrant":
    "دورك لا يمنح الوصول إلى سجل المستخدمين. وهو منفصل عن إدارة المستأجرين، فالصلاحية التي أتاحت لك فتح هذا المستأجر لا تصل إلى أعضائه (--platform-user-role).",
  "platformDetail.yourRoleDoesNotGrant2":
    "دورك لا يمنح صلاحية إدارة العضويات (--platform-user-role).",
  "platformDetail.tenantSuspended": "أُوقف المستأجر.",
  "platformDetail.tenantArchived": "أُرشف المستأجر.",
  "platformDetail.tenantReactivated": "أُعيد تفعيل المستأجر.",
};
