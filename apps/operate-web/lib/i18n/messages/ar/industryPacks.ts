import type { TranslationOf } from "../../index";
import type { industryPacks as en } from "../en/industryPacks";

export const industryPacks: TranslationOf<typeof en> = {
  "industryPacks.assigned": "أُسندت {v0}.",
  "industryPacks.assigned2": "{pack} ({slug})، أسندها {v0}.",
  "industryPacks.assignedButDeploymentDoesNot": "{pack} مسندة لكن هذا النشر لا يقدّمها.",
  "industryPacks.companyAlreadyHasPackNothing": "لدى الشركة هذه الحزمة مسبقًا. لم يتغير شيء.",
  "industryPacks.companyHasNoPackNothing": "ليس لدى الشركة حزمة. لم يتغير شيء.",
  "industryPacks.ifCompanyHoldsNoRecords":
    "إن لم تكن لدى الشركة سجلات في كيانات الحزمة الخاصة ولم يمتد منها أي تصميم فعّال، تُزال الحزمة وتُخدم الشركة بنظام ERP الأساسي.",
  "industryPacks.itsEntities": "كياناتها",
  "industryPacks.noIndustryPackServedErp": "لا توجد حزمة قطاعية: تُخدم بنظام ERP الأساسي.",
  "industryPacks.operator": "مشغّل",
  "industryPacks.otherwisePackStaysReadableLapses":
    "وإلا تبقى الحزمة قابلة للقراءة وتنتهي: تُحفظ السجلات في كياناتها، وتُرفض الكتابة إليها حتى تُسند الحزمة من جديد. لا يُحذف شيء في الحالتين.",
  "industryPacks.packHasAlreadyLapsedNothing": "انتهت الحزمة مسبقًا. لم يتغير شيء.",
  "industryPacks.packLapsedRatherThanBeing":
    "انتهت الحزمة بدل أن تُزال، لأن لدى الشركة سجلات فيها{v0}. تبقى قابلة للقراءة، وتُرفض الكتابة إليها.",
  "industryPacks.reactivatedItsEntitiesAcceptWrites":
    "أُعيد تفعيل {v0}، وعادت كياناتها تقبل الكتابة.",
  "industryPacks.removedCompanyServedErpCore": "أُزيلت. تُخدم الشركة بنظام ERP الأساسي.",
  "industryPacks.billingWord": "الفوترة",
  "industryPacks.packLapsed":
    "انتهت {pack}: تبقى سجلاتها قابلة للقراءة وتُرفض الكتابة إلى {entities}.",
  "industryPacks.adoptedGovernedBySubscriptionLine": "أصبح {v0} يتبع بند اشتراك الشركة.",
};
