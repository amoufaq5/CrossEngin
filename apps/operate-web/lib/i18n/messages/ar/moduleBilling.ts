import type { TranslationOf } from "../../index";
import type { moduleBilling as en } from "../en/moduleBilling";

export const moduleBilling: TranslationOf<typeof en> = {
  "moduleBilling.countedWithErpCore":
    "يُحتسب على مستخدمي نظام ERP الأساسي أنفسهم، فينتقل بين الشرائح معه.",
  "moduleBilling.lineNamesNoPack":
    "لا يذكر هذا البند حزمة قطاعية بعد، فلم تُفعَّل أي حزمة؛ اطلب من مزوّدك تحديد واحدة. {band}",
  "moduleBilling.switchesOnPack": "يفعّل الحزمة القطاعية {pack} لمساحة العمل هذه. {band}",
  "moduleBilling.noBand": "بلا شريحة",
  "moduleBilling.quotedPlan": "خطة بعرض سعر",
  "moduleBilling.upToUsers": {
    one: "حتى مستخدم واحد",
    two: "حتى مستخدمَين",
    few: "حتى {count} مستخدمين",
    many: "حتى {count} مستخدمًا",
    other: "حتى {count} مستخدم",
  },
  "moduleBilling.billedYearly": "فوترة سنوية",
  "moduleBilling.billedMonthly": "فوترة شهرية",
  "moduleBilling.usersCountedElsewhere": "المستخدمون يُحتسبون في ذلك المنتج",
  "moduleBilling.activeUsers": {
    one: "مستخدم نشط واحد",
    two: "مستخدمان نشطان",
    few: "{count} مستخدمين نشطين",
    many: "{count} مستخدمًا نشطًا",
    other: "{count} مستخدم نشط",
  },
  "moduleBilling.usersOfCap": "{count} من {cap} مستخدم",
  "moduleBilling.overTrialCap":
    "عدد المستخدمين أكبر مما تغطيه الفترة التجريبية. لا يُرفض أحد؛ وينتقل البند إلى الشريحة المناسبة عند تحويل الاشتراك إلى مدفوع.",
  "moduleBilling.overLargestBand":
    "عدد المستخدمين أكبر من أكبر شريحة مدرجة. لا يُرفض أحد؛ اطلب خطة بعرض سعر.",
  "moduleBilling.overBand":
    "عدد المستخدمين أكبر مما تغطيه هذه الشريحة. ينتقل البند إلى الشريحة الأعلى فورًا وتُصدر فاتورة بالفرق؛ ولا يُرفض أحد.",
  "moduleBilling.notActive": "غير نشط",
  "moduleBilling.readOnlyUntil":
    "حالة الاشتراك: {status}. مساحة العمل للقراءة فقط حتى {until}، وبعدها تُغلق حتى يُستعاد الاشتراك.",
  "moduleBilling.readOnlyEnded":
    "حالة الاشتراك: {status}، وانتهت فترة القراءة فقط. استعد الاشتراك لتفتح مساحة العمل مجددًا.",
  "moduleBilling.aiByok":
    "تستخدم مساحة العمل هذه مفتاحها الخاص لمزوّد الذكاء الاصطناعي، فلا توجد حصة ولا رسوم ذكاء اصطناعي.",
  "moduleBilling.aiUsed": "استُخدم {used} من الحصة الشهرية البالغة {allowance}",
  "moduleBilling.aiTrialStops":
    "{used}. خلال الفترة التجريبية يتوقف الذكاء الاصطناعي عند بلوغ الحصة.",
  "moduleBilling.aiUsedSentence": "{used}.",
  "moduleBilling.aiOverage":
    "{used}. يُفوتر الاستخدام الزائد على الحصة بالتكلفة مضافًا إليها {pct}%{ceiling}.{billed}",
  "moduleBilling.aiCeiling": "، بحد أقصى {ceiling} إجمالًا هذا الشهر",
  "moduleBilling.aiBilledSoFar": " فُوتر حتى الآن مبلغ {billed}.",
  "moduleBilling.nextTry": " المحاولة التالية: {at}.",
  "moduleBilling.trialNotStarted": {
    one: "لم تبدأ الفترة التجريبية بعد؛ تعذّر الوصول إلى مزوّد الفوترة (محاولة واحدة).{when}",
    two: "لم تبدأ الفترة التجريبية بعد؛ تعذّر الوصول إلى مزوّد الفوترة (محاولتان).{when}",
    few: "لم تبدأ الفترة التجريبية بعد؛ تعذّر الوصول إلى مزوّد الفوترة ({count} محاولات).{when}",
    many: "لم تبدأ الفترة التجريبية بعد؛ تعذّر الوصول إلى مزوّد الفوترة ({count} محاولة).{when}",
    other: "لم تبدأ الفترة التجريبية بعد؛ تعذّر الوصول إلى مزوّد الفوترة ({count} محاولة).{when}",
  },
};
