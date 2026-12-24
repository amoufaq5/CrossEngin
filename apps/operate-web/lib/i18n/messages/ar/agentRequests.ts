import type { TranslationOf } from "../../index";
import type { agentRequests as en } from "../en/agentRequests";

export const agentRequests: TranslationOf<typeof en> = {
  "agentRequests.agent": "وكيل",
  "agentRequests.agentFilesRequestWhenServer":
    "يقدّم الوكيل طلبًا حين لا يسمح له الخادم بالتصرف وحده. الاعتماد ينفّذ الطلب باسمك مع كل الفحوص التي يمر بها طلبك أنت، ويُسجَّل باسمك. ترى الطلبات التي تسمح لك أدوارك بتنفيذها.",
  "agentRequests.agentRequests": "طلبات الوكلاء",
  "agentRequests.approvedButDidNotGo": "اعتُمد لكنه لم يُنفَّذ: {v0}.",
  "agentRequests.asked": "طُلب {v0}{v1}{v2}{v3}",
  "agentRequests.create": "إنشاء {label}",
  "agentRequests.decided": "تم البتّ",
  "agentRequests.decided2": " · بُتّ فيه {v0}",
  "agentRequests.expires": " · ينتهي {v0}",
  "agentRequests.noDecidedRequestsYet": "لا توجد طلبات تم البتّ فيها بعد.",
  "agentRequests.noteOptional": "ملاحظة (اختيارية)",
  "agentRequests.nothingWaitingYou": "لا شيء بانتظارك.",
  "agentRequests.open": "فتح {label}",
  "agentRequests.requestWasRefused": "رُفض الطلب",
  "agentRequests.waiting": "بالانتظار",
  "agentRequests.wants": "يريد {v0} أن {v1}",
  "agentRequests.wasApprovedThenRefused": "اعتُمد ثم رُفض: {resultError}.",
  "agentRequests.whatAgentsAskedPersonDo": "ما طلبه الوكلاء من شخص أن ينفّذه",
  "agentRequests.why": "السبب: ",
  "agentRequests.withheldYourRoleMayNot": "محجوب، فدورك لا يسمح بقراءته",
  "agentRequests.yourRolesDoNotAllow": "أدوارك لا تسمح بهذا الإجراء، فيمكنك رفضه دون اعتماده.",
  "agentRequests.change": "يعدّل {label} {id}",
  "agentRequests.delete": "يحذف {label} {id}",
};
