import type { TranslationOf } from "../../index";
import type { platform as en } from "../en/platform";

export const platform: TranslationOf<typeof en> = {
  "platform.accountsPlaceFinanceSettingsCould":
    "{inPlace} حسابات موجودة؛ تعذّرت كتابة الإعدادات المالية ({v0}).",
  "platform.accountsPlaceWorkspaceSStored":
    "{inPlace} حسابات موجودة؛ الإعدادات المحفوظة لمساحة العمل هذه غير مقروءة، فيستبدلها مسؤولها من الإعدادات بعد تسجيل الدخول إلى مساحة العمل، ثم يُشغَّل «إنشاء دليل حسابات مبدئي» مرة أخرى.",
  "platform.accountsWereCreatedThenNo": "أُنشئ {length} حساب، ثم لم يُكتب أي إعداد مالي",
  "platform.accountWasRemovedWhileChart": "حُذف الحساب {code} أثناء إنشاء الدليل",
  "platform.active": "فعّال",
  "platform.archived": "مؤرشف",
  "platform.chartOnlyPartlyPlaceAccounts": "الدليل موجود جزئيًا فقط ({inPlace} حسابات).",
  "platform.couldNotLoadTenants": "تعذّر تحميل المستأجرين: {error}",
  "platform.createdAlreadyPresentRefusedFinance":
    "أُنشئ {length} · موجود مسبقًا {length2} · رُفض {length3} · عُبّئ {length4} من الإعدادات المالية",
  "platform.existingAccountArchived": "الحساب الموجود {code} مؤرشف",
  "platform.existingAccountDifferentTypeThan":
    "الحساب الموجود {code} من نوع يختلف عن نوعه في الدليل",
  "platform.existingAccountNotPostable": "الحساب الموجود {code} لا يقبل الترحيل",
  "platform.ledgerAccountsPlaceFinanceSettings":
    "{inPlace} حسابات أستاذ موجودة، والإعدادات المالية مضبوطة.",
  "platform.ledgerAccountsPlaceSomeFinance":
    "{inPlace} حسابات أستاذ موجودة؛ بعض الإعدادات المالية تحتاج إلى اختيار.",
  "platform.ledgerAccountsPlaceWhetherEvery":
    "{inPlace} حسابات أستاذ موجودة؛ تعذّر التحقق من أن كل إعداد مالي يشير إلى حساب موجود.",
  "platform.moreThan1000Accounts":
    "{v0}: أكثر من 1,000 حساب تحمل رموز الدليل، وهي مكررة؛ احذفها أولًا.",
  "platform.moreThanOneAccountCarries": "أكثر من حساب واحد يحمل الرمز {code}",
  "platform.namesAccountWhichDoesNot": "{key} يشير إلى الحساب {code} وهو غير موجود.",
  "platform.noAccountWasCreatedEvery": "لم يُنشأ أي حساب: رُفض كل حساب في الدليل.",
  "platform.noTenants": "لا يوجد مستأجرون{v0}.",
  "platform.nothingWasCreatedDeploymentDoes": "لم يُنشأ شيء: هذا النشر لا يقدّم حسابات الأستاذ.",
  "platform.nothingWasWritten": "لم يُكتب شيء",
  "platform.refused": "مرفوض: {v0}.",
  "platform.roleDeploymentWritesChartJob":
    "الدور الذي يكتب به هذا النشر الدليل (--job-actor-role) لا يملك صلاحية إنشاء LedgerAccount؛ يصحح المشغّل هذا الخيار.",
  "platform.status": " بالحالة «{status}»",
  "platform.suspended": "موقوف",
  "platform.taxRemittancePostingNotAvailable": "ترحيل سداد الضريبة غير متاح في هذا النشر.",
  "platform.taxRemittancePostingWasAlready": "سبق اختيار طريقة ترحيل سداد الضريبة فتُركت كما هي.",
  "platform.taxRemittancePostingWasLeft":
    "تُرك ترحيل سداد الضريبة دون تغيير: هذه ليست مساحة عمل جديدة، فيختاره مسؤولها من الإعدادات.",
  "platform.taxRemittancePostingWasLeft2":
    "تُرك ترحيل سداد الضريبة دون تغيير: يوجد إقرار مُقدَّم أو مسدد خارج الترحيل، فقد يكون سداده قُيّد يدويًا.",
  "platform.taxRemittancePostingWasLeft3":
    "تُرك ترحيل سداد الضريبة دون تغيير: لا توجد عملة افتراضية لمساحة العمل.",
  "platform.taxReturnsNowPostTheir": "أصبحت الإقرارات الضريبية ترحّل سدادها عند تعليمها كمسددة.",
  "platform.tenantManagementSuperAdmin": "إدارة المستأجرين · المسؤول الأعلى",
  "platform.totalTenants": "إجمالي المستأجرين",
  "platform.untilThenSecondRunGives":
    "{forbiddenCause} وحتى ذلك الحين يعطي التشغيل الثاني النتيجة نفسها.",
  "platform.whetherEveryFinanceSettingNames":
    "تعذّر التحقق من أن كل إعداد مالي يشير إلى حساب موجود.",
};
