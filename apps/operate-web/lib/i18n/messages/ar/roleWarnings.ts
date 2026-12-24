import type { TranslationOf } from "../../index";
import type { roleWarnings as en } from "../en/roleWarnings";

export const roleWarnings: TranslationOf<typeof en> = {
  "roleWarnings.deploymentDidNotSayWhether":
    "لم يذكر هذا النشر ما إذا كانت الأدوار معرّفة. لا مشكلة في عملية الكتابة، بل تعذّرت قراءة هذه الإجابة، فالأدوار غير مفحوصة وليست مفحوصة وسليمة.",
  "roleWarnings.oneRoleCouldNotChecked": "تعذّر فحص دور واحد.",
  "roleWarnings.oneRoleNotDeclaredTenant": "دور واحد غير معرّف في بيان هذا المستأجر.",
  "roleWarnings.primaryRoleManifestDoesNot":
    "الدور الأساسي غير المعرّف في البيان لا يمنح أي صلاحية، فما لم يحمل دور ثانوي معرّف صلاحيةً، يستطيع هذا الشخص تسجيل الدخول ثم يُرفض كل طلب.",
  "roleWarnings.primaryRoleManifestDoesNot2":
    "الدور الأساسي غير المعرّف في البيان لا يمنح شيئًا: يستطيع هذا الشخص تسجيل الدخول ثم يُرفض كل طلب. بيان هذا المستأجر لا يعرّف أي أدوار إطلاقًا، فلم يكن أي اسم ليجعل هذه العضوية تمنح صلاحية.",
  "roleWarnings.reGrantBothNamesBelow": "أعد منح كليهما بأسماء من الأسفل.",
  "roleWarnings.reGrantOneNamesBelow": "أعد المنح بأحد الأسماء أدناه.",
  "roleWarnings.rolesCouldNotChecked": "تعذّر فحص {length} من الأدوار.",
  "roleWarnings.rolesNotDeclaredTenantS": "{length} من الأدوار غير معرّفة في بيان هذا المستأجر.",
  "roleWarnings.secondaryRoleManifestDoesNot":
    "الدور الثانوي غير المعرّف في البيان لا يضيف شيئًا إلى دور أساسي يعمل، فهذه العضوية أضيق مما تبدو.",
  "roleWarnings.statementAboutDeploymentNotAbout":
    "هذه ملاحظة عن النشر وليست عن الدور: تعذّرت قراءة البيان الذي يُخدم به هذا المستأجر، فقد يكون الاسم صحيحًا. وقد تم المنح في الحالتين.",
};
