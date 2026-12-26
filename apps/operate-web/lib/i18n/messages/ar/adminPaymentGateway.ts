import type { TranslationOf } from "../../index";
import type { adminPaymentGateway as en } from "../en/adminPaymentGateway";

export const adminPaymentGateway: TranslationOf<typeof en> = {
  "adminPaymentGateway.title": "بوابة الدفع",
  "adminPaymentGateway.subtitle": "المدفوعات التي سوّتها بوابة البطاقات، مسجّلة على فواتيرك",
  "adminPaymentGateway.notServed":
    "مزامنة بوابة الدفع غير مفعّلة في هذا النشر. أبلغ مشغّل المنصة.",
  "adminPaymentGateway.loading": "جارٍ التحميل…",
  "adminPaymentGateway.none":
    "لا توجد بوابة دفع مرتبطة بهذه المساحة. يربطها مشغّل المنصة من سطر الأوامر.",
  "adminPaymentGateway.provider.stripe": "سترايب",
  "adminPaymentGateway.provider.adyen": "أدين",
  "adminPaymentGateway.environment.live": "مباشر",
  "adminPaymentGateway.environment.test": "تجريبي",
  "adminPaymentGateway.heading": "{provider} ({environment})، مفتاح ينتهي بـ {hint}",
  "adminPaymentGateway.disabled": "هذا الاتصال متوقف.",
  "adminPaymentGateway.syncedThrough": "قُرئت المدفوعات حتى {when}.",
  "adminPaymentGateway.refundsThrough": "قُرئت المبالغ المستردة حتى {when}.",
  "adminPaymentGateway.batchThrough": "قُرئت دفعات التسوية حتى الرقم {batch}.",
  "adminPaymentGateway.neverSynced": "لم تُقرأ بعد.",
  "adminPaymentGateway.lastSynced": "آخر تشغيل {when}.",
  "adminPaymentGateway.lastError": "قال آخر تشغيل: {error}",
  "adminPaymentGateway.resyncIntro":
    "إعادة المزامنة تقرأ فترة من جديد، مثلًا بعد إدخال فاتورة ذكرتها دفعة. الدفعة المسجّلة لا تُسجَّل مرتين أبدًا.",
  "adminPaymentGateway.sinceLabel": "اقرأ من جديد ابتداءً من (تاريخ)",
  "adminPaymentGateway.batchLabel": "اقرأ من جديد ابتداءً من دفعة التسوية",
  "adminPaymentGateway.resync": "إعادة المزامنة",
  "adminPaymentGateway.working": "جارٍ العمل…",
  "adminPaymentGateway.enqueued": "بدأت إعادة المزامنة. سيقرأ التشغيل الفترة قريبًا.",
  "adminPaymentGateway.enqueuedUnconfirmed":
    "بدأت إعادة المزامنة، لكن الخادم لم يستطع التأكد من أن منفّذ مهام سيلتقط التشغيل. إن لم يتغيّر شيء خلال ساعة فاطلب من المسؤول.",
  "adminPaymentGateway.notEnqueued": "سُجّلت إعادة المزامنة. {reason}",
};
