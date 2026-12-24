import type { TranslationOf } from "../../index";
import type { adminAgents as en } from "../en/adminAgents";

export const adminAgents: TranslationOf<typeof en> = {
  "adminAgents.agent": "الوكيل",
  "adminAgents.agentSignsItsOwnToken":
    "يسجّل الوكيل الدخول برمزه الخاص ولا يستخدم إلا أدوارًا تملكها أنت. يقرأ ما تسمح به أدواره. إنشاء سجل أو تحديثه يتطلب شخصًا ما لم تسمح بنوع السجل أدناه. الحذف والاعتماد والترحيل والإرسال والدفع تتطلب شخصًا دائمًا، وكل جزء آخر من النظام مغلق أمام الوكلاء. كل ما يفعله الوكيل يُسجَّل باسمه.",
  "adminAgents.automatedWorkersEachItsOwn": "عمّال آليون، لكل منهم هويته وحدوده",
  "adminAgents.checkNumbersTheyOutsideLimits": "راجع الأرقام: فهي خارج الحدود المذكورة أعلاه.",
  "adminAgents.chosenRolesCannotCreateUpdate":
    "الأدوار المختارة لا تستطيع إنشاء أو تحديث أي نوع من السجلات.",
  "adminAgents.copyTokenNowShownOnly": "انسخ هذا الرمز الآن، فهو يُعرض مرة واحدة فقط",
  "adminAgents.createAgent": "إنشاء وكيل",
  "adminAgents.deploymentDoesNotRunAgents":
    " هذا النشر لا يشغّل الوكلاء وفق جدول، فيُحفظ الجدول لكن لا يبدأ التشغيل إلا بزر «تشغيل الآن».",
  "adminAgents.everyMinutes": "كل (دقيقة)",
  "adminAgents.exampleLookBillsDraftAdd":
    "مثال: راجع فواتير الموردين في حالة المسودة وأضف تواريخ الاستحقاق الناقصة من شروط الدفع لدى المورد.",
  "adminAgents.giveAutomatedWorkerHeaderCannot":
    "أعطه للعامل الآلي في الترويسة {code}. لا يمكن قراءته لاحقًا؛ وإن فُقد فأصدر رمزًا جديدًا.",
  "adminAgents.hideTask": "إخفاء المهمة",
  "adminAgents.iHaveStored": "حفظته",
  "adminAgents.mainRole": "الدور الرئيسي",
  "adminAgents.mayDoWithoutPersonS": "يمكنه فعله دون اعتماد شخص",
  "adminAgents.monthlyAiBudgetUsd": "ميزانية الذكاء الاصطناعي الشهرية (دولار أمريكي)",
  "adminAgents.newAgent": "وكيل جديد",
  "adminAgents.newToken": "رمز جديد",
  "adminAgents.noAgentsYet": "لا يوجد وكلاء بعد.",
  "adminAgents.noneEveryWriteNeedsPerson": "لا شيء: كل عملية كتابة تتطلب شخصًا",
  "adminAgents.noRunsYet": "لا توجد عمليات تشغيل بعد.",
  "adminAgents.onlyWhenRun": "عند التشغيل فقط",
  "adminAgents.operationsItsOwnNeedPerson": "{automatic} عمليات بمفرده، و{approval} تتطلب شخصًا",
  "adminAgents.readsAlwaysAllowedAnythingYou":
    "القراءة مسموحة دائمًا. وكل ما تتركه دون تحديد يتطلب شخصًا. الحذف والاعتماد والترحيل والإرسال والدفع تتطلب شخصًا دائمًا، ولا يغيّر ذلك أي إعداد.",
  "adminAgents.recentRuns": "عمليات التشغيل الأخيرة",
  "adminAgents.recordType": "نوع السجل",
  "adminAgents.reviewRequests": "مراجعة الطلبات",
  "adminAgents.revokeCannotUndone": "إلغاء {name}؟ لا يمكن التراجع عن ذلك.",
  "adminAgents.runNow": "تشغيل الآن",
  "adminAgents.scheduled": "مجدول",
  "adminAgents.shortestScheduleEveryMinutesLeave":
    "أقصر جدول هو كل {min} دقيقة؛ اتركه فارغًا ليعمل فقط حين تضغط «تشغيل الآن». عدد الخطوات من {min2} إلى {max}. تحتسب الميزانية طلبات هذا الوكيل للنموذج خلال الشهر الميلادي، ويتوقف التشغيل قبل أي خطوة قد تتجاوزها.{v0}",
  "adminAgents.stepsPerRun": "الخطوات لكل تشغيل",
  "adminAgents.stepsWrittenSentApproval":
    "{v0} · {v1} · {steps} خطوات · {writes} كتابة · {proposals} أُرسلت للاعتماد · ${v2}",
  "adminAgents.taskRuns": "المهمة وعمليات التشغيل",
  "adminAgents.update": "تحديث",
  "adminAgents.whatMayDo": "ما يمكنه فعله",
  "adminAgents.whatOptional": "الغرض منه (اختياري)",
  "adminAgents.whatShouldDo": "ما ينبغي أن يفعله",
  "adminAgents.withoutApproval": "دون اعتماد",
  "adminAgents.xApiKey": "x-api-key",
  "adminAgents.youHoldNoRoleWorkspace":
    "لا تملك أي دور معرّف في مساحة العمل هذه، فلا يمكنك منح الوكيل أي دور.",
};
