import type { TranslationOf } from "../../index";
import type { deletionRequests as en } from "../en/deletionRequests";

export const deletionRequests: TranslationOf<typeof en> = {
  "deletionRequests.acceptNeverCommitted":
    "اطلعت على هذا الطلب وأقبل أن الحذف لم يُنفَّذ قط، فيجوز وسمه بالرفض.",
  "deletionRequests.actOnRequest": "اتخاذ إجراء على هذا الطلب",
  "deletionRequests.allStandings": "كل حالات الموعد النهائي",
  "deletionRequests.auditClean": "لكل طلب مكتمل ما زال إثبات صالح.",
  "deletionRequests.auditFinding": "الطلب {id}: لم يعد إثباته {proof} صالحًا.",
  "deletionRequests.auditHelp":
    "يفحص كل طلب مكتمل مقابل إثبات الحذف المخزَّن له. تُسجَّل كل نتيجة وتُرفع حادثةً، ولا يرفع تكرار التدقيق حادثة ثانية.",
  "deletionRequests.auditTitle": "تدقيق الطلبات المكتملة",
  "deletionRequests.chooseWorkspace": "اختر مساحة عمل…",
  "deletionRequests.deadline": "الموعد النهائي {at}",
  "deletionRequests.extend": "تمديد الموعد النهائي",
  "deletionRequests.extendHelp":
    "تسمح المادة 12(3) بتمديد واحد لمدة تصل إلى شهرين إضافيين إذا كان الطلب معقدًا، ويجب إبلاغ صاحب البيانات بالسبب.",
  "deletionRequests.extendTitle": "تمديد",
  "deletionRequests.extendedNotice": "أصبح الموعد النهائي للطلب {id} هو {at}.",
  "deletionRequests.extendedOnce": "مُدِّد مرة من قبل",
  "deletionRequests.extending": "جارٍ التمديد…",
  "deletionRequests.extensionReason": "سبب الحاجة إلى وقت أطول",
  "deletionRequests.fourEyesVerify": "أنت من قدّم هذا الطلب، فيجب أن يتحقق منه شخص آخر.",
  "deletionRequests.hideActions": "إخفاء",
  "deletionRequests.lastAttemptRefused": "رُفضت المحاولة الأخيرة",
  "deletionRequests.latestAllowed": "آخر يوم يسمح به القانون: {day}",
  "deletionRequests.loadStranded": "تحميل الطلبات العالقة",
  "deletionRequests.lookupHelp":
    "الطلب الذي لم يعد منتظرًا (مكتمل أو مرفوض) لا يظهر في القائمة أعلاه؛ افتحه بمعرّفه.",
  "deletionRequests.lookupPlaceholder": "dreq_…",
  "deletionRequests.lookupTitle": "فتح طلب بمعرّفه",
  "deletionRequests.newDeadline": "الموعد النهائي الجديد",
  "deletionRequests.noId": "(بلا معرّف)",
  "deletionRequests.noMovesFromStatus": "لا يمكن اتخاذ أي إجراء من هنا على طلب في هذه الحالة.",
  "deletionRequests.noPending": "لا يوجد طلب منتظر.",
  "deletionRequests.noStranded": "لا يوجد طلب عالق.",
  "deletionRequests.notes": "كيف وصل الطلب (اختياري)",
  "deletionRequests.notesHelp":
    "تُسجَّل أنت مقدّمًا للطلب. اذكر هنا كيف طلب صاحب البيانات، مثلًا بالبريد الإلكتروني إلى عنوان الخصوصية.",
  "deletionRequests.open": "فتح",
  "deletionRequests.pendingHelp":
    "كل طلب ما زال ينتظر ردًّا، الأقرب موعدًا أولًا. يظهر الموعد الذي يحلّ خلال {days} يومًا على أنه قريب.",
  "deletionRequests.pendingIncomplete":
    "قُطعت القائمة عند حدّها؛ عدد الطلبات المنتظرة أكبر مما يظهر.",
  "deletionRequests.pendingTitle": "بانتظار الرد",
  "deletionRequests.proof": "إثبات الحذف",
  "deletionRequests.reason": "السبب",
  "deletionRequests.reconcile": "تسوية",
  "deletionRequests.reconcileNeedsOperator":
    "قُيّم الطلب {id} بأنه «{verdict}» ولم يُغيَّر شيء؛ يحتاج إلى قرار.",
  "deletionRequests.reconciledNotice": "سُوّي الطلب {id} بأنه «{verdict}».",
  "deletionRequests.refresh": "تحديث",
  "deletionRequests.refusalWithheld": "السبب المخزَّن ليس بالصيغة المتوقعة، فلا يُعرض.",
  "deletionRequests.reject": "رفض",
  "deletionRequests.rejectHelp":
    "الرفض يُنهي الطلب؛ وإن جُعلت مساحة العمل للقراءة فقط بسببه فإنها تُعاد.",
  "deletionRequests.rejectTitle": "رفض",
  "deletionRequests.rejectedNotice": "رُفض الطلب {id}.",
  "deletionRequests.rejecting": "جارٍ الرفض…",
  "deletionRequests.releasedTimes": {
    one: "أُعيد مرة واحدة",
    two: "أُعيد مرتين",
    few: "أُعيد {count} مرات",
    many: "أُعيد {count} مرة",
    other: "أُعيد {count} مرة",
  },
  "deletionRequests.retryNotBefore": "المحاولة التالية ليس قبل",
  "deletionRequests.runAudit": "تشغيل التدقيق",
  "deletionRequests.runsNoEarlierThan": "يُنفَّذ ليس قبل",
  "deletionRequests.standing": "حالة الموعد النهائي",
  "deletionRequests.strandedHelp":
    "طلبات تركتها عملية فاشلة قيد التنفيذ، مع ما يقوله الدليل عن كل منها. التسوية تطبّق الحكم القاطع؛ والطلب الذي لم يترك حذفه أي دليل لا يُوسَم بالرفض إلا إذا قبلت ذلك.",
  "deletionRequests.strandedTitle": "الطلبات العالقة",
  "deletionRequests.subject": "صاحب البيانات",
  "deletionRequests.subjectHelp": "الشخص الذي يخصّه الطلب، كما عرّف بنفسه.",
  "deletionRequests.submit": "تقديم الطلب",
  "deletionRequests.submitHelp":
    "يسجّل طلبًا بمحو بيانات مساحة عمل بموجب المادة 17. لا يُحذف شيء حتى يتحقق منه شخص آخر وتنقضي فترة الانتظار.",
  "deletionRequests.submitTitle": "تقديم طلب حذف",
  "deletionRequests.submitted": "قُدّم",
  "deletionRequests.submittedNotice": "قُدّم الطلب {id}. موعده النهائي {at}.",
  "deletionRequests.submitting": "جارٍ التقديم…",
  "deletionRequests.subtitle":
    "طلبات محو بيانات مساحة عمل بموجب المادة 17 من اللائحة العامة لحماية البيانات",
  "deletionRequests.tenantNotReadOnly":
    "تعذّر جعل مساحة العمل للقراءة فقط؛ ما زال بإمكانها تغيير بيانات توشك أن تُحذف.",
  "deletionRequests.tenantNotRestored": "تعذّرت إعادة مساحة العمل؛ أبلغ مشغّل المنصة.",
  "deletionRequests.unreadableRows": {
    one: "تعذّرت قراءة طلب واحد: {ids}. لم يُسقَط من العدّ.",
    two: "تعذّرت قراءة طلبين: {ids}. لم يُسقَطا من العدّ.",
    few: "تعذّرت قراءة {count} طلبات: {ids}. لم تُسقَط من العدّ.",
    many: "تعذّرت قراءة {count} طلبًا: {ids}. لم تُسقَط من العدّ.",
    other: "تعذّرت قراءة {count} طلب: {ids}. لم تُسقَط من العدّ.",
  },
  "deletionRequests.verdict": "الدليل: {verdict}",
  "deletionRequests.verificationMethod": "كيف جرى التحقق من هوية صاحب البيانات",
  "deletionRequests.verified": "جرى التحقق",
  "deletionRequests.verifiedNotice": "جرى التحقق من الطلب {id}. سيُنفَّذ بعد انقضاء فترة الانتظار.",
  "deletionRequests.verify": "تحقق",
  "deletionRequests.verifyHelp":
    "التحقق شهادة بأن هوية صاحب البيانات فُحصت. لا يجوز لمن قدّم الطلب أن يتحقق منه.",
  "deletionRequests.verifyTitle": "التحقق",
  "deletionRequests.verifying": "جارٍ التحقق…",
  "deletionRequests.workspace": "مساحة العمل",
  "deletionRequests.workspaceIdPlaceholder": "معرّف مساحة العمل",
  "deletionRequests.youSubmittedThis": "أنت من قدّم هذا الطلب؛ يجب أن يتحقق منه شخص آخر.",
};
