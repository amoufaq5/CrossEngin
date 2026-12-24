import type { TranslationOf } from "../../index";
import type { diffView as en } from "../en/diffView";

export const diffView: TranslationOf<typeof en> = {
  "diffView.abacObligations": "شروط الصلاحية بالسمات (ABAC)",
  "diffView.added": "مُضاف",
  "diffView.additiveChangesOnlyNothingLive":
    "تغييرات إضافية فقط: لا يُحذف شيء من النظام الفعّال ولا يُعاد تفسيره.",
  "diffView.breakingChangesActivatingWillAlter":
    "تغييرات جوهرية: تفعيل هذا سيغيّر أجزاء من النظام الفعّال أو يحذفها.",
  "diffView.changed": "تغيّر",
  "diffView.changedEntriesBecomeItsMembers":
    "تغيّر {section}: يصبح {v0} من العناصر {v1}، وعناصره لا تحمل أسماء تُدرج.",
  "diffView.comparedAgainstDeploymentSOwn":
    "قورن بالنظام الخاص بالنشر، وهو ما يُخدم به هذا المستأجر اليوم. أي حذف أدناه هو شيء يملكه المستأجر الآن وسيفقده.",
  "diffView.declaredWhereActiveSystemDeclares":
    "{section} معرّف حيث لا يعرّف النظام الفعّال شيئًا ({v0} عناصر).",
  "diffView.deploymentSOwnManifestCould": "تعذّرت مقارنة البيان الخاص بالنشر بهذا المقترح.",
  "diffView.entity": "الكيان",
  "diffView.firstActivationTenant": "أول تفعيل لهذا المستأجر",
  "diffView.firstSystemTenant": "هذا أول نظام لهذا المستأجر",
  "diffView.from": "من",
  "diffView.granted": "مُنح",
  "diffView.inherits": "يرث",
  "diffView.labelCollisionRow": "{entity} ({locale}): «{label}» على {fields}",
  "diffView.labelCollisions": "حقول تحمل التسمية نفسها",
  "diffView.labelCollisionsExplain":
    "تحمل هذه الحقول من نوع السجل نفسه التسمية ذاتها في لغة واحدة، فلا يستطيع من يملأ النموذج التمييز بينها. يظل الاعتماد ممكنًا؛ اطلب مراجعة إن كان ينبغي التمييز بينها.",
  "diffView.lifecycle": "دورة الحياة",
  "diffView.liveSystemCouldNotCompared": "تعذّرت مقارنة النظام الفعّال",
  "diffView.liveSystemCouldNotRead": "تعذّرت قراءة النظام الفعّال",
  "diffView.manifestSections": "أقسام البيان",
  "diffView.modified": "معدّل",
  "diffView.noChanges": "لا تغييرات",
  "diffView.noComparisonAgainstDeploymentS": "لا مقارنة بنظام النشر",
  "diffView.noComparisonAvailable": "لا تتوفر مقارنة",
  "diffView.noLonger": "لم يعد",
  "diffView.noLongerDeclaredEntriesGo": "{section} لم يعد معرّفًا (يزول {v0} من العناصر).",
  "diffView.noneGrantBecomesUnconditional": "لا شيء: تصبح الصلاحية غير مشروطة",
  "diffView.noRoleChanges": "لا تغييرات في الأدوار.",
  "diffView.proposalMatchesCurrentlyActiveSystem": "هذا المقترح مطابق للنظام الفعّال حاليًا.",
  "diffView.removed": "محذوف",
  "diffView.revoked": "سُحب",
  "diffView.roleInheritance": "وراثة الأدوار",
  "diffView.serverSentNoComparisonProposal": "لم يرسل الخادم مقارنة لهذا المقترح.",
  "diffView.tenantMayAlreadyServingSystem":
    "قد يكون هذا المستأجر يُخدم بنظام بالفعل. لا شيء أدناه مقارَن به، فلا تقرأ هذا كأول تفعيل.",
  "diffView.tenantServesSystemWhoseManifest":
    "يُخدم هذا المستأجر بنظام تعذّر تحليل بيانه أو بيان هذا المقترح للمقارنة.",
  "diffView.thereNothingCompareAgainstEverything":
    "لا يوجد ما يُقارن به. كل ما في المخطط أدناه جديد.",
  "diffView.to": "إلى",
  "diffView.warnings": "التحذيرات",
};
