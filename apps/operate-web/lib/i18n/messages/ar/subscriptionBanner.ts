import type { TranslationOf } from "../../index";
import type { subscriptionBanner as en } from "../en/subscriptionBanner";

export const subscriptionBanner: TranslationOf<typeof en> = {
  "subscriptionBanner.workspaceRequiresActiveSubscriptionUpdat":
    "تتطلب مساحة العمل هذه اشتراكًا فعّالًا. حدّث بيانات الفوترة لاستعادة الوصول.",
  "subscriptionBanner.yourSubscriptionHasLapsedUpdate":
    "انتهى اشتراكك. حدّث بيانات الفوترة لاستعادة الوصول إلى مساحة العمل هذه.",
  "subscriptionBanner.yourSubscriptionPaymentPastDue":
    "دفعة اشتراكك متأخرة. الوصول للقراءة فقط خلال فترة السماح، فحدّث بيانات الفوترة لاستعادة الوصول الكامل.",
};
