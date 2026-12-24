import type { TranslationOf } from "../../index";
import type { adminBilling as en } from "../en/adminBilling";

export const adminBilling: TranslationOf<typeof en> = {
  "adminBilling.billingPlan": "الفوترة والخطة",
  "adminBilling.couldNotLoadYourSubscription": "تعذّر تحميل اشتراكك: {error}",
  "adminBilling.couldNotOpenBillingPortal": "تعذّر فتح بوابة الفوترة. حاول مجددًا بعد قليل.",
  "adminBilling.deploymentHasNoSubscriptionSource":
    "لم يُضبط مصدر اشتراكات في هذا النشر، فلا تنطبق أي خطة على مساحة العمل هذه ولا يُقيَّد شيء بها. لا توجد خطة أو استخدام لعرضه.",
  "adminBilling.features": "المزايا",
  "adminBilling.loadingSubscription": "جارٍ تحميل الاشتراك…",
  "adminBilling.noBillingAccountLinkedWorkspace": "لا يوجد حساب فوترة مرتبط بمساحة العمل هذه.",
  "adminBilling.noEntitiesReport": "لا توجد كيانات للإبلاغ عنها.",
  "adminBilling.noPlanFeaturesListed": "لا توجد مزايا مدرجة في الخطة.",
  "adminBilling.noSubscription": "لا يوجد اشتراك",
  "adminBilling.opening": "جارٍ الفتح…",
  "adminBilling.plan": "الخطة",
  "adminBilling.recordsPerEntity": "السجلات لكل كيان",
  "adminBilling.unlimited": "غير محدود",
  "adminBilling.usage": "الاستخدام",
  "adminBilling.workspaceSSubscriptionInactiveContact":
    "اشتراك مساحة العمل هذه غير فعّال. تواصل مع المسؤول لاستعادة الوصول.",
  "adminBilling.yourWorkspaceSubscription": "اشتراك مساحة عملك",
  "adminBilling.usedRecords": "{used} سجل",
  "adminBilling.usedOfCap": "{used} من {cap}",
  "adminBilling.modules": "الوحدات",
  "adminBilling.noModuleOnSubscription": "لا توجد وحدة في اشتراك مساحة العمل هذه بعد.",
  "adminBilling.renewsOn": " · يتجدد في {date}",
  "adminBilling.trialEnds": "تنتهي الفترة التجريبية",
  "adminBilling.activeErpUsers": "مستخدمو ERP النشطون",
  "adminBilling.ai": "الذكاء الاصطناعي",
  "adminBilling.couldNotLoadModuleSubscription": "تعذّر تحميل اشتراك الوحدات: {error}",
};
