// The refusal catalog in Arabic (ADR-0544): the same codes as `refusal-catalog.ts`, each with what
// happened and what the person can do, written for a reader in the Gulf.
//
// `refusal-catalog.test.ts` holds the two to the same key set, so a code added to the English
// catalog (which the workspace rule `refusal-codes.ts` already forces whenever the server gains a
// refusal) fails the console's tests until it is written here too. An entry that reads a body's
// structured fields reads the same ones its English twin does.

import { referenceTarget, str, type RefusalEntry, type RefusalFields, type RefusalText } from "./refusal-catalog";

type Text = RefusalText;

const ADMIN = "مسؤول مساحة العمل";
const OPERATOR = "مشغّل المنصة";
const SETTINGS_FINANCE = "الإدارة ← الإعدادات ← المالية والضرائب";
const RETRY = "انتظر لحظة ثم حاول مجددًا. وإن تكرر ذلك فأبلغ مشغّل المنصة.";
const RELOAD = "أعد تحميل الصفحة لترى النسخة الحالية، ثم أعد إجراء تغييرك.";
const REPAIR = `أبلغ ${OPERATOR}: البيانات المخزنة تحتاج إلى إصلاح، وإعادة المحاولة لن تفيد.`;
const FIX_INPUT = "راجع ما أدخلته مقابل الرسالة أدناه ثم أرسله مجددًا.";
const ASK_ROLE = `اطلب من ${ADMIN} دورًا يسمح بذلك.`;
const DEPLOYMENT = `يتحدد هذا بإعدادات النشر، فأبلغ ${OPERATOR}.`;
const SIGN_IN = "سجّل الدخول مجددًا ثم أعد المحاولة.";
const SIGN_IN_SELF = "سجّل الدخول بحسابك أنت ثم أعد المحاولة.";
const TRY_LATER = "انتظر قليلًا ثم حاول مجددًا.";
const AI_REGION = `اسأل ${OPERATOR} عن خدمة ذكاء اصطناعي في منطقة مسموح بها.`;
const AI_DECLARE = `اطلب من ${OPERATOR} تحديد مكان تشغيل خدمة الذكاء الاصطناعي.`;
const AI_BUDGET = `انتظر الشهر القادم، أو اطلب من ${OPERATOR} رفع الميزانية.`;

/** The `shortfall` a `stock_insufficient` body carries (ADR-0522), worded in Arabic. */
function shortfall(
  fields: RefusalFields,
): { item: string; warehouse: string; available: string; requested: string; lot: string | null } | null {
  const s = fields["shortfall"];
  if (typeof s !== "object" || s === null) return null;
  const f = s as RefusalFields;
  const available = str(f, "available");
  const requested = str(f, "requested");
  if (available === null || requested === null) return null;
  const sku = str(f, "sku");
  const code = str(f, "warehouseCode");
  return {
    item: sku !== null ? `الصنف ${sku}` : "هذا الصنف",
    warehouse: code !== null ? `المستودع ${code}` : "ذلك المستودع",
    available,
    requested,
    lot: str(f, "lotNumber"),
  };
}

function fieldName(fields: RefusalFields, fallback = "حقل"): string {
  const f = str(fields, "field");
  return f === null ? fallback : `«${f}»`;
}

function e(what: Text, fix: Text): RefusalEntry {
  return { what, fix };
}

const unreadable = (thing: string): RefusalEntry =>
  e(`تعذّرت قراءة ${thing} مخزّن، فلم يُعرض شيء بدل إجابة ناقصة.`, REPAIR);
const unavailable = (thing: string): RefusalEntry => e(`تعذّر الوصول إلى ${thing} الآن، ولم يتغير شيء.`, RETRY);
const notFound = (thing: string): RefusalEntry =>
  e(`${thing} غير موجود، أو غير متاح لك.`, "تحقق من الرابط، ثم عد إلى القائمة وافتحه منها.");
const unrecorded = (act: string): RefusalEntry =>
  e(`تعذّر تسجيل ${act} في سجل التدقيق، فلم يُنفَّذ؛ إذ يجب أن يترك كل إجراء كهذا أثرًا.`, RETRY);
const locked = (noun: string, correction: string): RefusalEntry =>
  e(`لم يعد بالإمكان تعديل ${noun} أو حذفه: فقد قُيّد في الدفاتر بالفعل.`, correction);
const lockedLines = (noun: string, correction: string): RefusalEntry =>
  e(`لم يعد بالإمكان إضافة أسطر ${noun} أو تغييرها أو حذفها: فقد قُيّد بالفعل.`, correction);
const operatorOnly = (what: string, fix = `أبلغ ${OPERATOR}.`): RefusalEntry => e(what, fix);
const notServed = (what: string): RefusalEntry => e(what, DEPLOYMENT);
const conflict = (what: string): RefusalEntry => e(what, RELOAD);
const fourEyes = (what: string): RefusalEntry =>
  e(what, "يجب أن ينفّذ هذه الخطوة شخص ثانٍ. اطلب من زميل لديه الدور نفسه أن ينفّذها.");
const badInput = (what: string): RefusalEntry => e(what, FIX_INPUT);
const askAgain = (what: string): RefusalEntry =>
  e(`${what} لم يُجلب شيء.`, "اسأل مجددًا بصياغة أخرى، أو صفِّ القائمة بنفسك باستخدام عوامل تصفية الأعمدة.");
const CONFIG_FAULT = "تعذّر بناء وصف الواجهة البرمجية بسبب خلل في الإعدادات.";

export const REFUSAL_CATALOG_AR: Readonly<Record<string, RefusalEntry>> = {
  // ---- records: reading, writing, lifecycle --------------------------------------------------
  "not_found": notFound("السجل"),
  "conflict": conflict("غيّر شخص آخر هذا السجل بعد أن فتحته، فلم يُحفظ تغييرك."),
  "state_changed": conflict("نقل شخص آخر هذا السجل إلى حالة مختلفة أثناء حفظك له، فلم يُحفظ شيء."),
  "transition_conflict": conflict("نقل شخص آخر هذا السجل إلى مرحلة تالية أثناء تنفيذ إجرائك، فلم يُحفظ شيء."),
  "invalid_transition": e(
    (f) => {
      const from = Array.isArray(f["allowedFrom"]) ? (f["allowedFrom"] as unknown[]).filter((s) => typeof s === "string") : [];
      return from.length > 0
        ? `هذا الإجراء غير متاح من الحالة الحالية للسجل. يمكن تنفيذه من: ${from.join("، ")}.`
        : "هذا الإجراء غير متاح من الحالة الحالية للسجل.";
    },
    "أعد تحميل السجل لترى حالته الحالية والإجراءات المتاحة له الآن.",
  ),
  "missing_transition_spec": operatorOnly("هذا الإجراء معرّف لكن الخادم لا يملك تعريفًا له؛ وهذا خلل في الإعدادات."),
  "lifecycle_state_not_initial": e(
    "يبدأ السجل الجديد دائمًا بحالته الأولى؛ ولا يمكنك إنشاؤه مباشرة في حالة لاحقة.",
    "أنشئ السجل دون اختيار حالة، ثم استخدم إجراءاته (مثل الإرسال أو الاعتماد) لنقله إلى المرحلة التالية.",
  ),
  "lifecycle_state_not_writable": e(
    "لا يمكن تعديل حالة السجل مباشرة؛ فهي تنتقل فقط عبر إجراءاته التي تطبّق الفحوص والقيود المرتبطة بكل خطوة.",
    "استخدم أزرار الإجراءات في السجل (مثل الإرسال أو الاعتماد أو الإلغاء) بدل تعديل الحالة.",
  ),
  "validation_failed": e(
    "بعض الحقول ناقصة أو ليست بالشكل المتوقع، فلم يُحفظ شيء.",
    "صحّح الحقول المميزة ثم احفظ مجددًا.",
  ),
  "field_not_declared": e(
    (f) => `${fieldName(f)} ليس حقلًا في هذا النوع من السجلات، فرُفض التغيير.`,
    "احذف ذلك الحقل مما تحفظه. وإن كان يجب أن يوجد، فعلى مصمّم مساحة العمل إضافته إلى النظام.",
  ),
  "field_server_owned": e(
    (f) => `${fieldName(f)} يعبّئه النظام ولا يمكن تعيينه يدويًا.`,
    "اترك ذلك الحقل؛ فهو يُعيَّن تلقائيًا عند حفظ السجل أو انتقاله.",
  ),
  "id_conflict": e(
    "يوجد سجل بهذا المعرّف مسبقًا، ولا يمكن لإنشاء سجل جديد أن يحل محله.",
    "اترك المعرّف فارغًا ليُعيَّن تلقائيًا، أو افتح السجل الموجود وعدّله.",
  ),
  "record_id_malformed": badInput(
    "معرّف السجل الذي أدخلته ليس بالشكل المسموح (من 1 إلى 200 حرف لاتيني أو رقم أو '_' أو '-').",
  ),
  "unique_violation": e(
    (f) => `يجب أن تكون قيمة ${fieldName(f, "هذا الحقل")} فريدة، وهناك سجل آخر يستخدم القيمة نفسها.`,
    (f) => `اختر قيمة مختلفة لـ ${fieldName(f, "ذلك الحقل")}، أو افتح السجل الذي يستخدمها.`,
  ),
  "reference_not_found": e(
    (f) => `${fieldName(f)} يشير إلى سجل غير موجود في مساحة العمل هذه.`,
    "اختر سجلًا موجودًا لذلك الحقل، أو أنشئ أولًا السجل الذي يجب أن يشير إليه.",
  ),
  "server_reference_unresolved": e(
    (f) => {
      const target = referenceTarget(f);
      return target === "LedgerAccount"
        ? "يرحّل هذا الإجراء إلى الأستاذ العام، وأحد حسابات الأستاذ التي يحتاجها غير مضبوط في إعداداتك، أو يشير إلى حساب غير موجود."
        : `ينشئ هذا الإجراء سجلًا يجب أن يشير إلى ${target ?? "سجل"} موجود، ولم يُعثر عليه؛ فلم يُحفظ شيء.`;
    },
    (f) =>
      referenceTarget(f) === "LedgerAccount"
        ? `اطلب من ${ADMIN} ضبط رموز الحسابات في ${SETTINGS_FINANCE} على حسابات من دليل حساباتك. ويمكن لمساحة عمل بلا دليل أن تطلب من ${OPERATOR} دليل الحسابات المبدئي.`
        : `اطلب من ${ADMIN} مراجعة الإعدادات المرتبطة، أو أنشئ ${referenceTarget(f) ?? "السجل الناقص"} أولًا.`,
  ),
  "record_referenced": e(
    (f) => {
      const by = str(f, "referencedBy");
      return `لا يمكن حذف هذا السجل لأن ${by === null ? "سجلات أخرى" : `سجلات ${by}`} ما زالت تشير إليه.`;
    },
    "احذف تلك السجلات أو غيّرها أولًا، ثم احذف هذا السجل.",
  ),
  "write_failed": e("تعذّر حفظ التغيير بسبب خطأ في الخادم، فلم يُحفظ شيء.", RETRY),
  "page_unreadable": unreadable("سجل في هذه الصفحة"),
  "read_ceiling_exceeded": e(
    "يحتاج هذا الإجراء إلى قراءة سجلات أكثر مما يقرؤه النظام دفعة واحدة، فرُفض بدل أن يُحسب من جزء منها.",
    `أبلغ ${OPERATOR}؛ فلا يمكن إكمال الإجراء لمجموعة بهذا الحجم بعد.`,
  ),
  "method_not_allowed": operatorOnly("هذا النوع من الطلبات غير مقبول هنا."),
  "operation_not_served": notServed("هذا النشر لا يقدّم ذلك الإجراء."),
  "not_implemented": notServed("هذا الإجراء مدرج لكنه غير مُنفّذ في هذا النشر."),
  "associations_unsupported": notServed("تخزين هذا النشر لا يدعم السجلات المرتبطة."),
  "credential_required": e("يلزم تسجيل الدخول لتنفيذ هذا.", SIGN_IN),
  "tenant_required": e("لم يُقدَّم هذا الطلب نيابة عن مساحة عمل.", SIGN_IN),
  "forbidden": e("دورك لا يسمح بهذا الإجراء.", ASK_ROLE),
  "authentication_required": e("يلزم تسجيل الدخول لتنفيذ هذا.", SIGN_IN),
  "unauthenticated": e("انتهت جلستك.", "سجّل الدخول مجددًا."),
  "unauthorized": e("لم يحمل الطلب بيانات دخول صالحة.", SIGN_IN),
  "invalid_signature": e("لم يجتز توقيع الطلب التحقق.", SIGN_IN),
  "timestamp_outside_tolerance": e("وُقّع الطلب منذ مدة أطول من أن يُقبل.", "تحقق من ساعة النظام المرسِل ثم أعد المحاولة."),
  "maker_cannot_approve": fourEyes("أنت من أعدّ هذا السجل أو آخر من غيّره، فلا يمكنك اعتماده أيضًا."),
  "maker_checker_unverifiable": e(
    "تعذّر تحديد من أعدّ هذا السجل، فلا يمكن إثبات أن المعتمِد شخص مختلف.",
    "سجّل الدخول بصفة شخص (لا بمفتاح مشترك) ثم أعد المحاولة، أو اطلب من زميل اعتماده.",
  ),

  // ---- list queries ---------------------------------------------------------------------------
  "filter_not_served": e(
    (f) => `لا يمكن تصفية هذه القائمة حسب ${fieldName(f, "ذلك الحقل")}.`,
    "أزل عامل التصفية هذا، أو اطلب من مصمّم مساحة العمل جعل الحقل قابلًا للتصفية.",
  ),
  "filter_operator_not_served": badInput("نوع المقارنة هذا في التصفية غير مدعوم."),
  "filter_not_served_by_store": notServed("تخزين هذا النشر لا يستطيع التصفية حسب ذلك الحقل، فرُفضت التصفية بدل تجاهلها."),
  "search_not_served": e(
    "لا تحتوي هذه القائمة على حقول نصية للبحث فيها.",
    "استخدم التصفية حسب حقل محدد بدل مربع البحث.",
  ),
  "search_not_served_by_store": notServed("تخزين هذا النشر لا يستطيع البحث في ذلك الحقل، فرُفض البحث بدل تجاهله."),
  "query_not_served": notServed("تخزين هذا النشر لا يستطيع الإجابة عن هذا الاستعلام."),
  "filter_addresses_withheld_field": e(
    (f) => `لا يمكنك التصفية حسب ${fieldName(f, "ذلك الحقل")} لأن بعض صفوف هذه القائمة محجوبة عنك، والتصفية ستكشف محتواها.`,
    "أزل عامل التصفية هذا.",
  ),
  "search_addresses_withheld_field": e(
    "البحث في هذه القائمة سيكشف محتوى صفوف محجوبة عنك، فالبحث غير متاح هنا.",
    "استخدم التصفية حسب حقل يمكنك قراءته بدلًا من ذلك.",
  ),
  "sort_addresses_withheld_field": e(
    (f) => `لا يمكنك الترتيب حسب ${fieldName(f, "ذلك الحقل")} لأن بعض صفوف هذه القائمة محجوبة عنك.`,
    "رتّب حسب عمود آخر.",
  ),
  "cursor_not_for_this_request": e(
    "موضع الصفحة في القائمة لم يعد يطابق القائمة التي تعرضها.",
    "عد إلى الصفحة الأولى من القائمة.",
  ),
  "cursor_unreadable": e("تعذّرت قراءة موضع الصفحة في القائمة.", "عد إلى الصفحة الأولى من القائمة."),
  "limit_not_an_integer": badInput("يجب أن يكون حجم الصفحة عددًا صحيحًا."),
  "status_not_a_declared_value": badInput("عامل تصفية الحالة هذا ليس من القيم المسموحة."),
  "severity_not_a_declared_value": badInput("عامل تصفية الخطورة هذا ليس من القيم المسموحة."),
  "invalid_query": badInput("خيارات التصفية في القائمة غير صالحة."),

  // ---- money and the general ledger ------------------------------------------------------------
  "period_locked": e(
    "يقع تاريخ هذا القيد في فترة محاسبية مقفلة أو مغلقة، فلا يمكن الترحيل إليها.",
    "استخدم تاريخًا في فترة مفتوحة، أو اطلب من المسؤول المالي إعادة فتح الفترة (التقارير ← إقفال الفترة).",
  ),
  "period_unresolvable": e(
    "تغطي هذا التاريخ فترات محاسبية أكثر مما استطاع النظام فحصه، فتعذّر معرفة ما إذا كانت الفترة مفتوحة.",
    "اطلب من المسؤول المالي مراجعة الفترات المالية بحثًا عن تداخل (التقارير ← إقفال الفترة).",
  ),
  "exchange_rate_unresolved": e(
    "هذا المستند بعملة أجنبية، ولا يوجد سعر صرف إلى عملتك الأساسية بتاريخه أو قبله.",
    "أضف سعر صرف لزوج العملات هذا (قائمة أسعار الصرف) بتاريخ المستند أو قبله، ثم أعد المحاولة.",
  ),
  "currency_invalid": badInput("يجب أن تكون العملة رمزًا من ثلاثة أحرف مثل AED أو SAR."),
  "currency_precision_unsupported": e(
    "تستخدم هذه العملة منازل عشرية أكثر مما يستوعبه دفتر الأستاذ.",
    "العملات ذات أكثر من منزلتين عشريتين غير مدعومة بعد؛ استخدم عملة مدعومة.",
  ),
  "functional_amount_mismatch": badInput("مبلغ السطر بالعملة الأساسية لا يطابق مبلغه بسعر صرفه."),
  "functional_currency_undeclared": e(
    "العملة الأساسية لمساحة عملك غير مضبوطة.",
    `اطلب من ${ADMIN} ضبطها في ${SETTINGS_FINANCE}.`,
  ),
  "unbalanced_journal_entry": e("مجموع المدين والدائن في قيد اليومية هذا غير متساوٍ.", "صحّح مبالغ الأسطر ليتوازن القيد، ثم رحّله."),
  "empty_journal_entry": e("يحتاج قيد اليومية إلى سطرين على الأقل قبل ترحيله.", "أضف الأسطر ثم رحّله."),
  "single_line_journal_entry": e("يحتاج قيد اليومية إلى سطرين على الأقل قبل ترحيله.", "أضف السطر المقابل ثم رحّله."),
  "unverifiable_journal_entry": e(
    "يحتوي قيد اليومية هذا على أسطر أكثر مما يستطيع النظام فحصه دفعة واحدة، فتعذّر التأكد من توازنه.",
    "قسّمه إلى قيود أصغر.",
  ),
  "entry_number_reserved": badInput("نمط رقم القيد هذا محجوز للقيود التي ينشئها النظام."),
  "posted_entry_immutable": locked("قيد اليومية هذا", "لتصحيحه، اعكسه ثم رحّل قيدًا جديدًا."),
  "posted_entry_locked_lines": lockedLines("قيد اليومية هذا", "لتصحيحه، اعكسه ثم رحّل قيدًا جديدًا."),
  "reversal_source_already_reversed": e(
    "القيد الذي يعكسه هذا القيد سبق عكسه.",
    "لا يوجد ما يُتراجع عنه؛ وإن ظلت الأرقام خاطئة فرحّل قيدًا تصحيحيًا.",
  ),
  "invoice_locked": locked("هذه الفاتورة", "لتصحيحها، ألغِها أو أصدر إشعارًا دائنًا."),
  "invoice_locked_lines": lockedLines("هذه الفاتورة", "لتصحيحها، ألغِها أو أصدر إشعارًا دائنًا."),
  "bill_locked": locked("فاتورة المورد هذه", "لتصحيحها، ألغِها، فيُعكس قيدها."),
  "bill_locked_lines": lockedLines("فاتورة المورد هذه", "لتصحيحها، ألغِها، فيُعكس قيدها."),
  "payment_locked": locked("هذه الدفعة", "إن أُعيد المبلغ، فسجّل استرداد الدفعة، فتُعكس تسويتها."),
  "tax_return_locked": locked("هذا الإقرار الضريبي", "عدّله بإقرار معدّل بدلًا من ذلك، أو اعكس سداده."),
  "sales_order_locked": locked("أمر البيع هذا", "ألغِه بدلًا من ذلك."),
  "sales_order_locked_lines": lockedLines("أمر البيع هذا", "ألغِه بدلًا من ذلك وأنشئ أمرًا جديدًا."),
  "purchase_order_locked": locked("أمر الشراء هذا", "ألغِه بدلًا من ذلك وأصدر أمرًا جديدًا."),
  "purchase_order_locked_lines": lockedLines("أمر الشراء هذا", "ألغِه بدلًا من ذلك وأصدر أمرًا جديدًا."),
  "goods_receipt_locked": locked("سند الاستلام هذا", "ألغِه بدلًا من ذلك، فيُسترد ما استلمه."),
  "wht_certificate_locked": locked("شهادة ضريبة الاستقطاع هذه", "ألغِها بدلًا من ذلك، فتُعكس تصفيتها."),
  "fiscal_period_locked": e("هذه الفترة المحاسبية مقفلة أو مغلقة، فلا يمكن تعديلها.", "أعد فتحها أولًا إن كان التغيير ضروريًا حقًا."),
  "document_locked": locked("هذا المستند", "استخدم إجراءاته (مثل الإلغاء) لتصحيحه."),
  "document_locked_lines": lockedLines("هذا المستند", "استخدم إجراءاته (مثل الإلغاء) لتصحيحه."),
  "document_partly_settled": e(
    "طُبّقت دفعات على هذا المستند بالفعل، فلا يمكن إرجاعه دون التراجع عنها.",
    "استرد الدفعات أولًا ثم أعد المحاولة.",
  ),
  "credit_note_issued_by_void": e(
    "أُنشئ هذا الإشعار الدائن بإلغاء فاتورة، وإلغاؤه سيترك تلك الفاتورة في حالة مستحيلة.",
    "أصدر فاتورة جديدة بالمبلغ بدلًا من ذلك.",
  ),
  "uncovered_settlement": e(
    "لا يمكن تعليم هذا المستند كمسدد ما دام جزء منه مستحقًا.",
    "سجّل الدفعة المتبقية، أو أصدر إشعارًا دائنًا أو شطبًا للرصيد.",
  ),
  "settlement_coverage_unverifiable": e(
    "إجمالي هذا المستند ليس رقمًا مقروءًا، فتعذّر حساب المستحق عليه.",
    "صحّح إجمالي المستند ثم أعد المحاولة.",
  ),
  "posting_ambiguous": e(
    "أكثر من إقرار ضريبي يذكر قيد اليومية هذا كسداد له، فلا يستطيع النظام تحديد الإقرار الذي يسدده.",
    "صحّح الإقرارات الضريبية ليذكره إقرار واحد فقط.",
  ),
  "payment_names_several_documents": e(
    "يمكن للدفعة أن تسوّي فاتورة واحدة أو فاتورة مورد واحدة، لا كلتيهما.",
    "سجّل دفعة منفصلة لكل مستند.",
  ),
  "payment_direction_mismatch": e(
    "اتجاه هذه الدفعة لا يناسب المستند: المبالغ المقبوضة تسوّي فاتورة، والمبالغ المدفوعة تسوّي فاتورة مورد.",
    "غيّر اتجاه الدفعة، أو اربطها بالنوع الصحيح من المستندات.",
  ),
  "payment_amount_negative": badInput("لا يمكن أن يكون مبلغ الدفعة سالبًا؛ سجّل استرداد دفعة لإعادة المال."),
  "payment_currency_mismatch": e(
    "هذه الدفعة بعملة تختلف عن عملة المستند الذي تسوّيه.",
    "سجّل الدفعة بعملة المستند.",
  ),
  "withholding_unrecorded": notServed("يحمل هذا المستند ضريبة استقطاع، لكن النظام لا يملك مكانًا لتسجيلها على المستند."),
  "tax_total_disagrees": e(
    "إجمالي المستند لا يساوي صافي أسطره مضافًا إليه الضريبة المحسوبة عليها.",
    "صحّح الإجمالي، أو الأسطر أو رموز الضريبة، لتتطابق.",
  ),
  "tax_code_not_applicable": e(
    "أحد رموز الضريبة في هذا المستند ليس له قاعدة في ولايتك الضريبية بتاريخ المستند.",
    `اختر رمز ضريبة آخر، أو اطلب من ${ADMIN} إضافة قاعدة ضريبية له.`,
  ),
  "tax_jurisdiction_unresolved": e(
    "ولايتك الضريبية الافتراضية لا تطابق ولاية فعّالة واحدة بالضبط، فتعذّر حساب الضريبة.",
    `اطلب من ${ADMIN} تصحيح الولاية الضريبية الافتراضية في ${SETTINGS_FINANCE}.`,
  ),
  "tax_rule_ambiguous": e(
    "أحد الأسطر لا يحدد رمز ضريبة، وأكثر من قاعدة ضريبية قياسية قد تنطبق عليه.",
    "اختر رمز ضريبة لكل سطر.",
  ),
  "tax_rule_reverse_charge_withholding": e(
    "رمز ضريبة استقطاع مضبوط على أنه احتساب عكسي، وهذا مزيج غير صالح.",
    `اطلب من ${ADMIN} تصحيح تلك القاعدة الضريبية.`,
  ),
  "tax_rule_unreadable": e(
    "بعض القواعد الضريبية لولايتك غير مكتملة، وقد تكون إحداها القاعدة المنطبقة.",
    `اطلب من ${ADMIN} إكمال تلك القواعد أو حذفها.`,
  ),
  "tax_reverse_charge_unposted": e(
    "أحد الأسطر يحمل ضريبة احتساب عكسي ولا يوجد حساب لترحيلها إليه.",
    `اطلب من ${ADMIN} ضبط حسابات الضريبة في ${SETTINGS_FINANCE}.`,
  ),
  "tax_ledger_unconverted": e(
    "جزء من رصيد حساب الضريبة بعملة أخرى ولم يُحوَّل قط، فتعذّر حساب مبلغ السداد.",
    "اطلب من المسؤول المالي مراجعة قيود حساب الضريبة.",
  ),
  "tax_remittance_account_unresolved": e(
    "أحد حسابات الضريبة التي يسدد منها هذا الإقرار غير مضبوط.",
    `اطلب من ${ADMIN} ضبط حسابات الضريبة والنقدية في ${SETTINGS_FINANCE}.`,
  ),
  "tax_remittance_already_reversed": e("سبق عكس سداد هذه الضريبة.", "لا يوجد ما يُتراجع عنه."),
  "tax_remittance_exceeds_ledger": e(
    "يسدد هذا الإقرار الضريبي أكثر مما يحمله حساب الضريبة.",
    "راجع أرقام الإقرار مقابل حساب الضريبة.",
  ),
  "tax_remittance_number_taken": e("رقم القيد لسداد هذه الضريبة مستخدم بالفعل.", "اطلب من المسؤول المالي التحقق من وجود قيد مكرر."),
  "tax_remittance_paid_outside_posting": e(
    "عُلّم هذا الإقرار الضريبي كمسدد دون ترحيل السداد، فلا يوجد قيد لعكسه.",
    "سجّل التصحيح بقيد يومية يدوي.",
  ),
  "tax_remittance_reinstate_via_return": e("يُعاد سداد الضريبة من إقرارها الضريبي، لا من قيد اليومية.", "افتح الإقرار الضريبي واستخدم إجراءاته."),
  "tax_remittance_reverse_via_return": e("يُعكس سداد الضريبة من إقرارها الضريبي، لا من قيد اليومية.", "افتح الإقرار الضريبي واستخدم «عكس السداد»."),
  "tax_remittance_routing_unsupported": e(
    "لا يمكن سداد هذا النوع من الضرائب عبر الترحيل التلقائي.",
    "سجّل السداد بقيد يومية يدوي.",
  ),
  "tax_return_credit_disposition_required": e(
    "ينتهي هذا الإقرار الضريبي برصيد دائن، فيجب تحديد ما إذا كان سيُسترد أو يُرحّل إلى الفترة التالية.",
    "اختر طريقة معالجة الرصيد الدائن في الإقرار.",
  ),
  "tax_return_credit_disposition_unexpected": e(
    "حُدد خيار للرصيد الدائن في إقرار لا ينتهي برصيد دائن.",
    "امسح خيار الرصيد الدائن في الإقرار.",
  ),
  "tax_return_currency_not_functional": e("يُقدَّم الإقرار الضريبي بعملتك الأساسية.", "غيّر عملة الإقرار إلى عملتك الأساسية."),
  "tax_return_figures_disagree": e("أرقام الإقرار الضريبي غير متطابقة.", "صحّح أرقام الإقرار لتتطابق الإجماليات."),
  "tax_return_figures_invalid": e("بعض أرقام الإقرار الضريبي ناقصة أو ليست أرقامًا.", "عبّئ كل الأرقام في الإقرار."),
  "tax_return_period_invalid": e("فترة الإقرار الضريبي غير صالحة (نهايتها قبل بدايتها، أو أحد التاريخين ناقص).", "صحّح تواريخ الفترة."),
  "tax_return_period_overlaps": e("إقرار ضريبي آخر من النوع نفسه يغطي جزءًا من هذه الفترة.", "صحّح الفترة لكي لا تتداخل الإقرارات."),
  "tax_return_type_unsupported": e("لا يمكن سداد هذا النوع من الإقرارات الضريبية عبر الترحيل التلقائي.", "سجّل السداد بقيد يومية يدوي."),
  "tax_return_withholding_negative": e("لا يمكن أن تكون ضريبة الاستقطاع في الإقرار سالبة.", "صحّح رقم الاستقطاع."),

  // ---- inventory and purchasing -------------------------------------------------------------------
  "stock_insufficient": e(
    (f) => {
      const s = shortfall(f);
      if (s === null) return "لا يوجد مخزون كافٍ في ذلك المستودع لشحن هذه الكمية أو صرفها.";
      const lot = s.lot !== null ? ` (الدفعة ${s.lot})` : "";
      return `المتوفر من ${s.item}${lot} في ${s.warehouse} هو ${s.available}، وهذا يحتاج ${s.requested}.`;
    },
    "استلم أو حوّل مخزونًا إضافيًا إلى ذلك المستودع أولًا، أو انقل كمية أقل.",
  ),
  "stock_lot_required": badInput("يُتتبع هذا الصنف بالدفعات، فكل حركة مخزون له تذكر الدفعة."),
  "stock_expiry_required": badInput("يُتتبع تاريخ انتهاء هذا الصنف، فكل حركة مخزون له تذكر تاريخ الانتهاء."),
  "stock_tracking_not_declared": e(
    (f) => `هذا الصنف لا يتتبع ${fieldName(f, "هذه البيانات")}، فلا يمكن لحركته تسجيلها.`,
    `اتركه فارغًا، أو اطلب من ${ADMIN} تغيير طريقة تتبع الصنف أولًا.`,
  ),
  "stock_serials_required": badInput("يُتتبع هذا الصنف بالأرقام التسلسلية، فالحركة تذكر رقمًا تسلسليًا لكل وحدة."),
  "stock_serials_count_mismatch": badInput(
    "الحركة المتتبعة بالأرقام التسلسلية تذكر رقمًا تسلسليًا واحدًا لكل وحدة، فيجب أن تكون الكمية عددًا صحيحًا يساوي عدد الأرقام المذكورة.",
  ),
  "stock_serials_duplicated": badInput("الرقم التسلسلي نفسه مذكور أكثر من مرة."),
  "stock_serials_too_many": e(
    "يمكن للحركة الواحدة أن تذكر 10,000 رقم تسلسلي كحد أقصى.",
    "سجّل البقية في حركة أو أكثر إضافية.",
  ),
  "stock_lot_expiry_conflict": e(
    (f) => {
      const lot = str(f, "lotNumber");
      const exp = str(f, "recordedExpiry");
      return lot !== null && exp !== null
        ? `الدفعة ${lot} من هذا الصنف مسجّلة مسبقًا بتاريخ انتهاء ${exp}؛ وللدفعة الواحدة تاريخ انتهاء واحد.`
        : "هذه الدفعة من الصنف مسجّلة مسبقًا بتاريخ انتهاء مختلف؛ وللدفعة الواحدة تاريخ انتهاء واحد.";
    },
    "تحقق من تاريخ الانتهاء المطبوع على العبوات. وإن كان السجل السابق خاطئًا فصحّحه بتسوية.",
  ),
  "stock_movement_field_not_applicable": e(
    (f) => `${fieldName(f)} لا ينطبق على هذا النوع من حركات المخزون.`,
    "اترك ذلك الحقل فارغًا، أو اختر نوع الحركة الذي ينتمي إليه.",
  ),
  "stock_movement_field_required": e(
    (f) => `يحتاج هذا النوع من حركات المخزون إلى ${fieldName(f)}.`,
    "عبّئه ثم احفظ مجددًا.",
  ),
  "stock_movement_person_not_active": e(
    (f) => `الموظف المذكور في ${fieldName(f)} غير فعّال.`,
    "اذكر موظفًا فعّالًا.",
  ),
  "stock_destruction_witness_is_responsible": fourEyes(
    "يجب أن يشهد على الإتلاف شخص غير الموظف المسؤول عنه.",
  ),
  "stock_transfer_pair_mismatch": e(
    (f) => {
      const what = str(f, "mismatch");
      return what !== null
        ? `هذا التحويل الوارد لا يطابق التحويل الصادر الذي يذكره: يختلفان في ${what}.`
        : "هذا التحويل الوارد لا يطابق التحويل الصادر الذي يذكره.";
    },
    "استلم ما أُرسل تمامًا، أي الصنف والكمية والدفعة وتاريخ الانتهاء والأرقام التسلسلية نفسها، في مستودع آخر.",
  ),
  "stock_transfer_already_received": e(
    "سبق استلام هذا التحويل الصادر.",
    "افتح التحويل الوارد الموجود بدل تسجيل تحويل آخر.",
  ),
  "warehouse_custodian_required": badInput("موقع العهدة الميدانية يخص شخصًا، فيذكر أمين العهدة."),
  "warehouse_custodian_not_custody": badInput("موقع العهدة الميدانية وحده له أمين عهدة."),
  "warehouse_custodian_not_active": e(
    "يجب أن يكون أمين عهدة الموقع موظفًا فعّالًا.",
    "اختر موظفًا فعّالًا، أو أغلق الموقع.",
  ),
  "custody_location_exists": e(
    "لدى هذا الموظف موقع عهدة فعّال بالفعل.",
    "أغلق ذلك الموقع أو عطّله أولًا، أو استمر في استخدامه.",
  ),
  "stock_item_missing": e("أحد الأسطر يذكر صنفًا غير موجود.", "اختر صنفًا موجودًا في كل سطر."),
  "stock_level_ambiguous": e(
    "يوجد أكثر من رصيد مخزون لهذا الصنف في هذا المستودع، فلا يمكن تحديث المخزون بأمان.",
    `أبلغ ${ADMIN}: أرصدة المخزون المكررة تحتاج إلى دمج.`,
  ),
  "stock_level_contended": e("استمرت تغييرات أخرى على مخزون هذا الصنف في الوصول أثناء حفظ هذا التغيير.", "حاول مجددًا."),
  "stock_level_exists": e(
    "لهذا الصنف رصيد مخزون في هذا المستودع بالفعل.",
    "افتح ذلك الرصيد وعدّله بدل إنشاء رصيد آخر.",
  ),
  "stock_level_key_immutable": e(
    "لا يمكن تغيير الصنف والمستودع لرصيد المخزون بعد إنشائه.",
    "سجّل تحويل مخزون أو تسوية بدلًا من ذلك.",
  ),
  "stock_movement_immutable": e(
    "لا يمكن تعديل حركة مخزون مسجّلة أو حذفها.",
    "سجّل تسوية معاكسة بدلًا من ذلك.",
  ),
  "stock_movement_quantity_invalid": badInput(
    "الاستلام والصرف والتحويل والإرجاع تحتاج كمية موجبة؛ ولا يجوز أن تكون سالبة إلا في التسوية.",
  ),
  "inventory_state_changed": e("تغيّر أحد الأسطر أثناء تنفيذ هذا الإجراء.", "حاول مجددًا."),
  "order_line_unpriced": e("سطر أمر الشراء الذي يُستلم ليس له سعر وحدة.", "حدد سعر الوحدة للسطر ثم استلمه."),
  "standard_cost_unset": e("الصنف المخزّن الذي يُستلم ليست له تكلفة معيارية.", "حدد التكلفة المعيارية للصنف ثم أعد المحاولة."),
  "receipt_currency_mismatch": e(
    "التكلفة المعيارية للصنف المخزّن بعملة تختلف عن عملة أمر الشراء.",
    "حدد التكلفة المعيارية للصنف بعملة الأمر، أو اطلب بعملة الصنف.",
  ),
  "shipment_warehouse_unset": e("يجب أن تذكر شحنة الأصناف المخزّنة المستودع الذي تُشحن منه.", "اختر مستودعًا في الشحنة."),
  "goods_receipt_order_not_open": e(
    "لا يمكن استلام البضائع إلا مقابل أمر شراء معتمد أو قيد الاستلام.",
    "اعتمد أمر الشراء أولًا.",
  ),
  "goods_receipt_billed": e(
    "سطر استلمه هذا السند قد فُوتر بالفعل، فلا يمكن تخفيض السند.",
    "ألغِ فاتورة المورد أولًا.",
  ),
  "match_order_line_unset": e(
    "أحد أسطر فاتورة المورد يفوتر بضائع مستلمة لكنه لا يذكر سطر أمر الشراء الذي يسدده.",
    "اختر سطر أمر الشراء في كل سطر من أسطر الفاتورة.",
  ),
  "match_order_line_missing": e("أحد أسطر فاتورة المورد يذكر سطر أمر شراء غير موجود.", "اختر سطر أمر شراء موجودًا."),
  "match_order_mismatch": e(
    "أحد أسطر فاتورة المورد يذكر سطرًا من أمر شراء غير أمر الفاتورة.",
    "اختر سطرًا من أمر الشراء الخاص بالفاتورة.",
  ),
  "match_currency_mismatch": e("أحد أسطر فاتورة المورد مطابَق مع أمر شراء بعملة أخرى.", "أصدر الفاتورة بعملة الأمر."),
  "match_item_mismatch": e("أحد أسطر فاتورة المورد يذكر صنفًا غير صنف سطر أمر الشراء.", "صحّح الصنف في سطر الفاتورة."),
  "match_price_variance": e(
    "يختلف سعر الوحدة في أحد أسطر فاتورة المورد عن سعر أمر الشراء بأكثر من نسبة التسامح المسموحة.",
    "صحّح السعر، أو اطلب من المسؤول المالي اعتماد الفرق.",
  ),
  "match_quantity_exceeds_received": e(
    "تطالب فاتورة المورد هذه بأكثر مما استُلم حتى الآن.",
    "استلم البضائع أولًا، أو فوتر كمية أقل.",
  ),
  "match_quantity_exceeds_ordered": e("تطالب فاتورة المورد هذه بكمية من الخدمة أكثر مما طُلب.", "فوتر كمية أقل، أو عدّل الأمر."),

  // ---- reports and settings ---------------------------------------------------------------------
  "as_of_malformed": badInput("يجب أن يكون تاريخ التقرير بصيغة YYYY-MM-DD."),
  "as_of_not_served": e(
    "يعرض هذا التقرير اليوم أو ما بعده فقط؛ ولا يستطيع إعادة بناء ما كان مفتوحًا في تاريخ سابق.",
    "امسح التاريخ لعرض تقرير اليوم.",
  ),
  "invalid_settings": badInput("بعض الإعدادات غير صالحة، فلم يُحفظ أي منها."),
  "invalid_request": badInput("لم يكن الطلب بالشكل المتوقع."),
  "billing_portal_unavailable": unavailable("مزوّد الفوترة"),
  "no_billing_customer": e("ليس لمساحة العمل هذه حساب فوترة بعد.", `اطلب من ${OPERATOR} إعداد الفوترة.`),

  // ---- files ----------------------------------------------------------------------------------------
  "file_storage_unavailable": notServed("لا يوجد تخزين ملفات في هذا النشر، فلا يمكن إرفاق ملفات."),
  "file_reference_invalid": e(
    "حقل الملف لا يقبل إلا ملفًا رُفع إلى هذا الحقل في هذا السجل واكتمل رفعه.",
    "ارفع الملف مجددًا من هذا الحقل.",
  ),
  "file_referenced": e("ما زال أحد السجلات يستخدم هذا الملف.", "امسح حقل الملف في ذلك السجل أولًا، ثم احذف الملف."),
  "file_too_large": e("هذا الملف أكبر مما يقبله هذا النشر.", "ارفع ملفًا أصغر."),
  "file_classification_unsupported": e(
    "يحتوي هذا الحقل بيانات حساسة مشفرة، ولا يمكن تشفير الملفات المرفوعة بالطريقة نفسها، فهو لا يقبل الرفع.",
    "خزّن المعلومات في حقول السجل بدلًا من ذلك.",
  ),
  "content_type_not_allowed": e("هذا النشر لا يقبل ملفات من هذا النوع.", "ارفع ملفًا بصيغة مقبولة."),
  "not_a_file_field": badInput("هذا الحقل لا يحتوي ملفات."),
  "not_available": e("الملف غير متاح بعد، أو حُذف.", "انتظر اكتمال الرفع، أو ارفعه مجددًا."),
  "not_uploading": e("اكتمل هذا الرفع بالفعل أو تُرك.", "ابدأ رفعًا جديدًا."),
  "object_missing": e("لم يصل الملف المرفوع إلى التخزين.", "ارفع الملف مجددًا."),
  "object_store_unavailable": unavailable("تخزين الملفات"),
  "size_mismatch": e("حجم الملف المرفوع لا يطابق الحجم المعلن.", "ارفع الملف مجددًا."),
  "checksum_mismatch": e("تغيّر الملف المرفوع أو تلف في الطريق.", "ارفع الملف مجددًا."),
  "reference_scan_incomplete": e(
    "السجلات أكثر من أن يُفحص ما إذا كان هذا الملف ما زال مستخدمًا، فلم يُحذف.",
    `أبلغ ${OPERATOR}.`,
  ),
  "unrecordable": unrecorded("هذا الإجراء"),

  // ---- jobs ------------------------------------------------------------------------------------------
  "no_job_for_action": notServed("لا توجد مهمة خلفية تعمل لهذا الإجراء."),
  "job_not_served": notServed("هذه المهمة الخلفية معرّفة لكن لا شيء في هذا النشر يشغّلها، فلم تبدأ."),
  "job_queue_unavailable": unavailable("قائمة المهام الخلفية"),

  // ---- audit, deletion, erasure, integrity -------------------------------------------------------
  "audit_unavailable": e(
    "تعذّر تسجيل التغيير في سجل التدقيق، فلم يُنفَّذ.",
    RETRY,
  ),
  "audit_unrecordable": unrecorded("هذه القراءة"),
  "audit_entry_not_found": notFound("قيد التدقيق"),
  "audit_entry_unreadable": unreadable("قيد تدقيق"),
  "audit_page_unreadable": unreadable("قيد تدقيق في هذه الصفحة"),
  "verdict_not_found": notFound("حكم السلامة"),
  "stored_verdict_invalid": unreadable("حكم سلامة"),
  "evidence_unreadable": unreadable("سجل دليل حذف"),
  "deletion_request_not_found": notFound("طلب الحذف"),
  "deletion_request_for_another_tenant": badInput("طلب الحذف هذا يخص مساحة عمل أخرى."),
  "deletion_request_not_verified": e("لا يُنفَّذ إلا طلب الحذف الذي جرى التحقق منه.", "تحقق من الطلب أولًا."),
  "deletion_request_unreadable": unreadable("طلب حذف"),
  "request_unreadable": unreadable("طلب حذف"),
  "requests_unreadable": unreadable("طلب حذف"),
  "tombstones_unreadable": unreadable("سجل حذف"),
  "deletion_refused": e("رُفض الحذف ولم يُحذف شيء.", `أبلغ ${OPERATOR}؛ الأسباب مدرجة أدناه.`),
  "deletion_rolled_back": e("رُفض الحذف وتم التراجع عنه؛ ومساحة العمل لم تتغير.", `أبلغ ${OPERATOR}؛ الأسباب مدرجة أدناه.`),
  "deletion_outcome_unknown": operatorOnly(
    "فشل الحذف ولا يُعرف ما إذا كان قد نُفّذ.",
    `لا تعد المحاولة. أبلغ ${OPERATOR} ليطابق الوضع.`,
  ),
  "concurrent_modification": conflict("تغيّر طلب الحذف أثناء التنفيذ، فلم يُحذف شيء."),
  "four_eyes_required": fourEyes("أنت من تحقق من هذا الطلب، فيجب أن ينفّذه شخص ثانٍ."),
  "approver_is_the_verifier": badInput("يُسجَّل المعتمِد تلقائيًا على أنه الشخص الذي تحقق من الطلب."),
  "submitter_is_the_credential": badInput("يُسجَّل مقدّم الطلب تلقائيًا على أنه أنت؛ صِف كيف وصل الطلب في الملاحظات."),
  "invalid_verification_method": badInput("طريقة التحقق هذه ليست من الخيارات المسموحة."),
  "grace_period_running": e(
    "فترة الانتظار بعد التحقق لم تنته بعد.",
    "انتظر حتى تنتهي الفترة، أو ارفض الطلب لإلغائه.",
  ),
  "extension_refused": e("رُفض تمديد الموعد النهائي.", "انظر السبب أدناه."),
  "illegal_transition": e("تغيير الحالة هذا غير مسموح من الحالة الحالية.", "أعد التحميل لترى الحالة الحالية والانتقالات المسموحة منها."),
  "pending_list_unavailable": notServed("هذا النشر لا يستطيع عرض طلبات الحذف المعلّقة."),
  "reconciliation_unavailable": notServed("هذا النشر لا يستطيع مطابقة طلبات الحذف."),
  "erasure_failed": e("لم تُمحَ بيانات مساحة العمل؛ ولم يتغير شيء.", RETRY),
  "erasure_refused": e("رُفض المحو؛ ولم يتغير شيء.", `أبلغ ${OPERATOR}؛ الأسباب مدرجة أدناه.`),
  "erasure_unrecorded": operatorOnly(
    "مُحيت البيانات لكن تعذّر تسجيل عملية المحو.",
    `أبلغ ${OPERATOR}، ولا تُصدر شهادة حذف استنادًا إلى هذه الاستجابة.`,
  ),
  "schema_not_droppable": notServed("حساب الحذف لا يستطيع إزالة جداول مساحة العمل هذه."),
  "survey_unavailable": unavailable("مسح بيانات مساحة العمل"),

  // ---- people, access and sessions ---------------------------------------------------------------
  "user_not_found": notFound("المستخدم"),
  "user_unknown": notFound("المستخدم"),
  "user_exists": e("يوجد مستخدم بهذا البريد الإلكتروني مسبقًا.", "استخدم المستخدم الموجود، أو عنوانًا مختلفًا."),
  "user_not_active": e("هذا المستخدم موقوف أو موقوف نهائيًا.", "أعد تفعيل المستخدم أولًا."),
  "user_page_unreadable": unreadable("مستخدم في هذه الصفحة"),
  "membership_exists": e("هذا المستخدم ينتمي إلى مساحة العمل هذه بالفعل.", "عدّل عضويته الحالية بدلًا من ذلك."),
  "membership_not_found": notFound("العضوية"),
  "membership_page_unreadable": unreadable("عضوية في هذه الصفحة"),
  "not_a_person": badInput("تُعيَّن كلمات المرور للأشخاص، لا لبيانات دخول الخدمات المشتركة."),
  "self_not_permitted": e("لا يمكنك إعادة تعيين كلمة مرورك من صفحة الإدارة.", "استخدم الحساب ← تغيير كلمة المرور بدلًا من ذلك."),
  "confirm_mismatch": badInput("التأكيد لا يطابق المستخدم الذي تغيّره."),
  "current_password_wrong": e("كلمة مرورك الحالية غير صحيحة.", "أدخل كلمة مرورك الحالية مجددًا."),
  "no_current_credential": e("لم تُعيَّن لك كلمة مرور بعد.", `اطلب من ${ADMIN} تعيين كلمة مرورك الأولى.`),
  "account_locked": e("هذا الحساب مقفل مؤقتًا بعد إدخال كلمات مرور خاطئة كثيرة.", "انتظر بضع دقائق ثم حاول مجددًا."),
  "account_busy": e("محاولات تسجيل دخول كثيرة لهذا الحساب تجري في الوقت نفسه.", "انتظر لحظة ثم حاول مجددًا."),
  "saturated": unavailable("تسجيل الدخول"),
  "password_too_short": badInput("كلمة المرور هذه قصيرة جدًا."),
  "password_invalid": badInput("كلمة المرور الأولى للمستخدم الجديد مطلوبة ويجب أن تكون ضمن الطول المسموح."),
  "password_not_applicable": badInput("لا يستبدل الاعتماد كلمة مرور مستخدم موجود أبدًا."),
  "password_work_unavailable": e("يجري الآن فحص كلمات مرور كثيرة.", "انتظر لحظة ثم حاول مجددًا."),
  "role_escalation": e(
    "لا يمكنك منح دور منصة لا تملكه أنت.",
    `اطلب من ${OPERATOR} الذي يملك ذلك الدور تنفيذ ذلك.`,
  ),
  "role_not_declared": badInput("هذا الدور غير معرّف في نظام مساحة العمل هذه."),
  "subject_roles_unresolved": unavailable("الأدوار الحالية لذلك المستخدم"),
  "principal_required": e("يتطلب هذا شخصًا مسجّل الدخول، لا مفتاحًا مشتركًا.", SIGN_IN_SELF),
  "principal_names_no_person": e("يتطلب هذا شخصًا مسجّل الدخول، لا مفتاحًا مشتركًا.", SIGN_IN_SELF),
  "principal_not_recordable": e("تسجيل دخولك لا يحدد شخصًا يمكن تسجيل هذا الإجراء باسمه.", SIGN_IN_SELF),
  "principal_directory_unavailable": unavailable("معرفة ما إذا كان حسابك مخوّلًا بالتصرف"),
  "context_from_credential": badInput("هذه القيمة مأخوذة من تسجيل دخولك ولا يمكن تقديمها."),
  "unknown_principal": notFound("المستخدم"),

  // ---- access requests --------------------------------------------------------------------------
  "access_request_not_found": notFound("طلب الوصول"),
  "not_pending": e("سبق البتّ في طلب الوصول هذا.", "أعد تحميل القائمة."),
  "expired": e("انتهت صلاحية طلب الوصول هذا.", "اطلب من مقدّم الطلب إرسال طلب جديد."),
  "existing_owner_unconfirmed": e(
    "إرفاق مستخدم موجود يتطلب تأكيدك أن مقدّم الطلب يتحكم في ذلك الحساب.",
    "تأكد من ذلك مع مقدّم الطلب، وحدّد مربع التأكيد، ثم اعتمد مجددًا.",
  ),
  "slug_required": badInput("تحتاج مساحة العمل إلى اسم مختصر."),
  "slug_reserved": badInput("هذا الاسم المختصر محجوز؛ اختر غيره."),
  "tenant_exists": e("توجد مساحة عمل بهذا الاسم المختصر مسبقًا.", "اختر اسمًا مختصرًا مختلفًا."),
  "intake_closed": notServed("لا تُقبل طلبات الوصول في هذا النشر."),
  "intake_unavailable": unavailable("نموذج طلب الوصول"),
  "queue_full": e("طلبات وصول كثيرة بانتظار المراجعة.", "حاول مجددًا لاحقًا."),
  "terms_changed": e("تغيّرت الشروط أثناء تعبئتك للنموذج.", "أعد تحميل الصفحة، واقرأ الشروط الحالية، ثم أرسل مجددًا."),
  "too_many_requests": e("أُرسلت طلبات كثيرة في وقت قصير.", TRY_LATER),
  "starter_chart_failed": e(
    "أُنشئ دليل الحسابات المبدئي جزئيًا فقط.",
    "شغّله مجددًا بعد إصلاح السبب؛ وتبقى الحسابات التي أُنشئت.",
  ),
  "tenant_not_active": e("مساحة العمل هذه غير فعّالة.", "أعد تفعيلها أولًا."),
  "tenant_not_found": notFound("مساحة العمل"),
  "tenant_page_unreadable": unreadable("مساحة عمل في هذه الصفحة"),
  "tenant_unknown": notFound("مساحة العمل"),
  "concurrent_transition": conflict("تغيّرت حالة مساحة العمل أثناء التنفيذ، فلم يتغير شيء."),
  "status_changed": conflict("بتّ شخص آخر في هذه المراجعة أثناء اطلاعك عليها."),

  // ---- the platform console: design reviews, AI, marketplace, flags, incidents -------------------
  "proposal_not_found": notFound("مقترح التصميم"),
  "review_not_found": notFound("مراجعة التصميم"),
  "review_required": e("يجب أن يعتمد مراجع هذا التصميم قبل تفعيله.", "انتظر المراجعة، أو اطلبها من مراجع."),
  "designer_cannot_approve": fourEyes("أنت من أنشأ هذا التصميم، فلا يمكنك اعتماده أيضًا."),
  "four_eyes_unverifiable": e(
    "تعذّر تحديد من أنشأ هذا التصميم، فلا يمكن إثبات أنك شخص مختلف.",
    "اطلب من مراجع يسجّل الدخول بحسابه أن يبتّ فيه.",
  ),
  "manifest_active": e("هذا التصميم فعّال بالفعل، فلا يمكن رفضه.", "فعّل تصميمًا آخر بدلًا من ذلك."),
  "manifest_page_unreadable": unreadable("مقترح تصميم في هذه الصفحة"),
  "design_review_page_unreadable": unreadable("مراجعة تصميم في هذه الصفحة"),
  "activation_unservable": e(
    "لا يستطيع هذا النشر تقديم هذا التصميم، فلم يُفعَّل.",
    "اطلب من المصمّم تعديله؛ الأسباب مدرجة أدناه.",
  ),
  "activation_check_unavailable": unavailable("فحص قابلية تقديم التصميم"),
  "design_failed": e("لم يتمكن الذكاء الاصطناعي من إنتاج تصميم صالح.", "أعد صياغة الوصف وحاول مجددًا."),
  "job_not_found": notFound("مهمة التصميم"),
  "async_unavailable": notServed("مهام التصميم في الخلفية غير متاحة في هذا النشر."),
  "ai_unavailable": notServed("لم تُضبط خدمة ذكاء اصطناعي في هذا النشر."),
  "ai_budget_exceeded": e("استُنفدت ميزانية الذكاء الاصطناعي الشهرية لمساحة العمل هذه.", AI_BUDGET),
  "ai_budget_unavailable": unavailable("سجل ميزانية الذكاء الاصطناعي"),
  "ai_provider_residency_forbidden": e(
    "قواعد إقامة البيانات لمساحة عملك لا تسمح بأن تتلقى خدمة الذكاء الاصطناعي هذه بياناتك.",
    AI_REGION,
  ),
  "ai_provider_residency_undeclared": e(
    "مكان تشغيل خدمة الذكاء الاصطناعي هذه غير معلن، فلا يمكن لقواعد إقامة البيانات السماح بها.",
    AI_DECLARE,
  ),
  "ai_residency_unresolved": unavailable("قواعد إقامة البيانات لمساحة عملك"),
  "residency_refused": e(
    "قواعد إقامة البيانات لمساحة عملك لا تسمح بأن تتلقى خدمة الذكاء الاصطناعي هذه بياناتك.",
    AI_REGION,
  ),
  "provider_unpriced": notServed("خدمة الذكاء الاصطناعي ليس لها سعر منشور، فلا يمكن فرض حد للإنفاق، فلم تُستخدم."),
  "request_cost_ceiling": e("سيكلّف طلب الذكاء الاصطناعي هذا أكثر من الحد المسموح للطلب الواحد.", "اختصر ما تسأل عنه."),
  "monthly_budget_exhausted": e("استُنفدت ميزانية الذكاء الاصطناعي الشهرية لمساحة العمل هذه.", AI_BUDGET),
  "provider_error": unavailable("خدمة الذكاء الاصطناعي"),
  "explanation_unusable": e("لم تُرجع خدمة الذكاء الاصطناعي شيئًا يمكن عرضه.", "حاول مجددًا، أو اعرض رمز الخطأ على المسؤول."),
  "response_too_long": e("كانت إجابة الذكاء الاصطناعي طويلة جدًا فاستُبعدت.", "حاول مجددًا."),
  "response_cost_ceiling": e("أُوقفت إجابة الذكاء الاصطناعي لأنها تجاوزت حد التكلفة للطلب الواحد.", "حاول مجددًا بطلب أقصر."),
  "pack_not_found": notFound("حزمة الإضافات"),
  "installation_not_found": notFound("التثبيت"),
  "version_not_found": notFound("إصدار الحزمة"),
  "submission_rejected": e("رُفض تقديم الحزمة.", "انظر السبب أدناه."),
  "transition_rejected": e("تعذّر نقل الحزمة إلى تلك الحالة.", "انظر السبب أدناه."),
  "flag_not_found": notFound("مفتاح الميزة"),
  "flag_unreadable": unreadable("مفتاح ميزة"),
  "flags_unavailable": unavailable("مفاتيح الميزات"),
  "flag_archived": e("لا يمكن تعديل مفتاح ميزة مؤرشف.", "أنشئ مفتاحًا جديدًا بدلًا من ذلك."),
  "flag_conflict": conflict("غيّر شخص آخر مفتاح الميزة."),
  "flag_key_taken": badInput("يوجد مفتاح ميزة بهذا الاسم مسبقًا."),
  "invalid_flag": badInput("إعدادات مفتاح الميزة غير صالحة."),
  "four_eyes_ratchet": e("بعد أن يتطلب تبديل المفتاح شخصين، لا يمكن إلغاء هذا الشرط.", "أنشئ مفتاحًا جديدًا إن لزم تغيير القاعدة."),
  "four_eyes_same_principal": fourEyes("أنت من جهّز مفتاح الإيقاف هذا، فلا يمكنك تأكيده أيضًا."),
  "transition_not_allowed": e("لا يمكن نقل المفتاح إلى تلك الحالة من حالته الحالية.", "أعد التحميل لترى الانتقالات المسموحة."),
  "condition_unevaluable": notServed("هذا النوع من شروط الاستهداف لا يمكن تقييمه في هذا النشر."),
  "rule_not_attached": notFound("قاعدة الاستهداف على هذا المفتاح"),
  "invalid_kill_switch": badInput("إعدادات مفتاح الإيقاف غير صالحة."),
  "kill_switch_not_found": notFound("مفتاح الإيقاف"),
  "kill_switch_not_armed": e("مفتاح الإيقاف غير مجهّز.", "جهّزه أولًا."),
  "kill_switch_not_active": e("مفتاح الإيقاف غير فعّال.", "لا يوجد ما يُحرَّر."),
  "incident_not_found": notFound("الحادثة"),
  "incident_unreadable": unreadable("حادثة"),
  "revision_conflict": conflict("غيّر شخص آخر الحادثة."),
  "transition_blocked": e("لا يمكن نقل الحادثة إلى تلك الحالة بعد.", "أزل كل عائق مدرج، ثم أعد المحاولة."),
  "role_not_assigned": e("دور الحادثة هذا غير مسند.", "أسند الدور أولًا."),
  "already_attested": e("سبق توثيق التواصل مع العملاء لهذه الحادثة.", "أضف ملاحظة للتحديثات اللاحقة بدلًا من ذلك."),
  "contract_refused": badInput("سيترك التغيير الحادثة في حالة غير صالحة."),
  "postmortem_not_found": notFound("مراجعة ما بعد الحادثة"),
  "postmortem_not_drafting": e("مراجعة ما بعد الحادثة هذه ليست مسودة، فلا يمكن تعديلها.", "أعدها إلى حالة الصياغة أولًا."),
  "postmortem_not_in_review": e("مراجعة ما بعد الحادثة هذه ليست قيد المراجعة.", "قدّمها للمراجعة أولًا."),
  "postmortem_of_another_incident": badInput("مراجعة ما بعد الحادثة هذه تخص حادثة أخرى."),
  "postmortem_unpublished": e("لا يمكن إغلاق هذه الحادثة إلا بعد نشر مراجعة ما بعد الحادثة.", "انشر المراجعة أولًا."),
  "author_cannot_review": fourEyes("أنت كاتب مراجعة ما بعد الحادثة هذه، فلا يمكنك مراجعتها أيضًا."),
  "already_reviewed": e("سبق أن راجعت مراجعة ما بعد الحادثة هذه.", "لا يوجد ما تفعله."),
  "openapi_declared_refusal_conflict": operatorOnly(CONFIG_FAULT),
  "openapi_method_not_describable": operatorOnly(CONFIG_FAULT),
  "openapi_path_collision": operatorOnly(CONFIG_FAULT),
  "openapi_wildcard_path": operatorOnly(CONFIG_FAULT),
  "openapi_write_surface_absent": operatorOnly(CONFIG_FAULT),

  // ---- notifications ----------------------------------------------------------------------------
  "inbox_unavailable": unavailable("إشعاراتك"),
  "inbox_page_unreadable": unreadable("إشعار في هذه الصفحة"),
  "read_state_unavailable": unavailable("حفظ أن الإشعار قُرئ"),
  "self_scope_unavailable": notServed("لا يمكن عرض إشعاراتك في هذا النشر."),
  "preferences_unavailable": unavailable("تفضيلات إشعاراتك"),
  "preferences_unreadable": unreadable("تفضيل إشعار"),
  "template_not_found": notFound("قالب الإشعار"),
  "template_page_unreadable": unreadable("قالب إشعار في هذه الصفحة"),
  "template_version_exists": badInput("إصدار القالب هذا موجود مسبقًا."),
  "template_content_rejected": badInput("رُفض محتوى القالب؛ انظر الأسباب أدناه."),
  "template_changed": conflict("غيّر شخص آخر القالب."),
  "four_eyes_violation": fourEyes("أنت من كتب هذا القالب، فلا يمكنك اعتماده أيضًا."),
  "body_unparseable": operatorOnly("تعذّرت قراءة رسالة من مزوّد التسليم."),
  "payload_unrecognized": operatorOnly("لم تُعرف رسالة من مزوّد التسليم."),
  "signature_malformed": operatorOnly("حملت رسالة من مزوّد التسليم توقيعًا مشوّهًا."),
  "signature_invalid": operatorOnly("حملت رسالة من مزوّد التسليم توقيعًا لم يجتز التحقق."),
  "event_not_suppressible": operatorOnly("أبلغ مزوّد التسليم عن حدث لا يوقف التسليم."),
  "recipient_missing": operatorOnly("لم تذكر رسالة مزوّد التسليم أي مستلم."),
  "invalid_suppression": operatorOnly("تعذّر تحويل رسالة مزوّد التسليم إلى حظر تسليم."),
  "fax_observation_write_failed": unavailable("تسجيل نتيجة التسليم"),
  "suppression_write_conflict": unavailable("تسجيل حظر التسليم"),
  "suppression_write_failed": unavailable("تسجيل حظر التسليم"),

  // ---- data subject access, workflow, single sign-on --------------------------------------------
  "subject_access_role_required": e("يتطلب تصدير بيانات شخص دورًا مخصصًا.", `اطلب من ${OPERATOR} دور الوصول إلى بيانات الأشخاص.`),
  "subject_access_request_invalid": badInput("طلب التصدير غير صالح."),
  "subject_identifier_unknown": badInput("هذا الحقل ليس جزءًا من نظام مساحة العمل هذه."),
  "field_not_a_subject_identifier": badInput("هذا الحقل غير موسوم كحقل يحدد شخصًا، فلا يمكن استخدامه للعثور على بياناته."),
  "subject_access_grant_insufficient": e(
    "سيتضمن التصدير سجلات أو حقولًا لا تستطيع أدوارك قراءتها، والتصدير لا يخفي أجزاءً أبدًا.",
    ASK_ROLE,
  ),
  "subject_access_unrecordable": unrecorded("التصدير"),
  "cancellation_unavailable": unavailable("سير العمل"),
  "cancellation_incomplete": operatorOnly(
    "قد يكون الإلغاء طُبّق جزئيًا فقط.",
    `لا تعد المحاولة؛ أبلغ ${OPERATOR} ليراجع سجل سير العمل.`,
  ),
  "provider_absent": notFound("مزوّد تسجيل الدخول لمساحة العمل هذه"),
  "issuer_not_acceptable": badInput("عنوان مزوّد تسجيل الدخول هذا غير مقبول (يجب أن يكون عنوان https)."),
  "discovery_failed": badInput("تعذّر جلب إعدادات مزوّد تسجيل الدخول من ذلك العنوان."),
  "client_secret_required": badInput("تغيير المزوّد أو العميل يتطلب إدخال سر العميل مجددًا."),

  // ---- the console's own proxy ----------------------------------------------------------------
  "upstream_unreachable": unavailable("الخادم"),
  "upstream_timeout": e("استغرق الخادم وقتًا طويلًا للرد.", RETRY),
  "request_body_too_large": e("ما ترسله كبير جدًا.", "أرسل كمية أقل في المرة الواحدة."),
  "cross_site_request": e("لم يأت الطلب من هذا الموقع، فرُفض.", "أعد تحميل الصفحة وحاول مجددًا منها."),
  "origin_absent": e("لم يذكر الطلب الموقع الذي جاء منه، فرُفض.", "أعد تحميل الصفحة وحاول مجددًا منها."),
  "origin_mismatch": e("جاء الطلب من موقع مختلف، فرُفض.", "أعد تحميل الصفحة وحاول مجددًا منها."),

  // ---- gateway problems with no code of their own, by type ----------------------------------------
  "https://crossengin.io/errors/authentication-required": e("يلزم تسجيل الدخول لتنفيذ هذا.", SIGN_IN),
  "https://crossengin.io/errors/insufficient-scope": e("تسجيل دخولك لا يشمل هذا الإجراء.", ASK_ROLE),
  "https://crossengin.io/errors/forbidden": e("دورك لا يسمح بهذا الإجراء.", ASK_ROLE),
  "https://crossengin.io/errors/not-found": e("هذه الصفحة أو السجل غير موجود هنا.", "تحقق من الرابط."),
  "https://crossengin.io/errors/method-not-allowed": operatorOnly("هذا النوع من الطلبات غير مقبول هنا."),
  "https://crossengin.io/errors/idempotency-mismatch": conflict("هذا الطلب يكرر طلبًا سابقًا ما زال قيد التنفيذ أو كان مختلفًا."),
  "https://crossengin.io/errors/unsupported-media-type": operatorOnly("أُرسل الطلب بصيغة لا يقبلها هذا الخادم."),
  "https://crossengin.io/errors/unprocessable-entity": badInput("تعذّرت معالجة الطلب كما أُرسل."),
  "https://crossengin.io/errors/too-many-requests": e("أُرسلت طلبات كثيرة في وقت قصير.", TRY_LATER),
  "https://crossengin.io/errors/quota-exceeded": e("استهلكت مساحة العمل هذه حصتها لهذا الإجراء.", `اسأل ${ADMIN} عن حدود الخطة.`),
  "https://crossengin.io/errors/internal-server-error": e("فشل الخادم أثناء معالجة هذا الطلب.", RETRY),
  "https://crossengin.io/errors/service-unavailable": unavailable("الخدمة"),
  "https://crossengin.io/errors/gateway-timeout": e("استغرق الخادم وقتًا طويلًا للرد.", RETRY),
  "https://crossengin.io/errors/sunset-endpoint": operatorOnly("أُوقف هذا الجزء من الواجهة البرمجية."),
  "https://crossengin.io/errors/weak-tls-rejected": operatorOnly("استخدم الاتصال إعداد تشفير ضعيفًا جدًا."),
  "https://crossengin.io/errors/residency-misdirected": e(
    "تُخدم مساحة عملك من منطقة غير منطقة هذا العنوان.",
    "استخدم العنوان الخاص بمساحة عملك.",
  ),
  "https://crossengin.io/errors/residency-violation": e("قواعد إقامة البيانات لمساحة عملك لا تسمح بخدمتها من هنا.", `أبلغ ${OPERATOR}.`),
  "https://crossengin.io/errors/residency-unresolved": unavailable("قواعد إقامة البيانات لمساحة عملك"),
  "https://crossengin.io/errors/ai-provider-residency-forbidden": e(
    "قواعد إقامة البيانات لمساحة عملك لا تسمح بأن تتلقى خدمة الذكاء الاصطناعي هذه بياناتك.",
    AI_REGION,
  ),
  "https://crossengin.io/errors/ai-provider-residency-undeclared": e(
    "مكان تشغيل خدمة الذكاء الاصطناعي هذه غير معلن، فلا يمكن لقواعد إقامة البيانات السماح بها.",
    AI_DECLARE,
  ),
  "https://crossengin.io/errors/ai-provider-residency-unresolved": unavailable("قواعد إقامة البيانات لمساحة عملك"),
  "https://crossengin.io/errors/invalid-credentials": e("البريد الإلكتروني أو كلمة المرور غير صحيحة.", "تحقق منهما وسجّل الدخول مجددًا."),
  "https://crossengin.io/errors/login-unavailable": unavailable("تسجيل الدخول"),
  "https://crossengin.io/errors/too-many-sign-ins": e("جرت محاولات تسجيل دخول كثيرة.", "انتظر بضع دقائق ثم حاول مجددًا."),
  "https://crossengin.io/errors/malformed-request": badInput("لم يكن طلب تسجيل الدخول بالشكل المتوقع."),
  "https://crossengin.io/errors/sso-unavailable": unavailable("الدخول الموحّد"),
  "https://crossengin.io/errors/sso-busy": e("محاولات دخول موحّد كثيرة تجري الآن.", "انتظر لحظة ثم حاول مجددًا."),
  "https://crossengin.io/errors/sso-refused": e("لم يُقبل تسجيل الدخول من مزوّد هويتك.", `اطلب من ${ADMIN} التحقق من أن حسابك عضو في مساحة العمل هذه.`),
  "https://crossengin.io/errors/sso-not-available": notServed("الدخول الموحّد غير مُعدّ لمساحة العمل هذه."),
  "https://crossengin.io/problems/handler-error": e("فشل الخادم أثناء معالجة هذا الطلب.", RETRY),
  "https://crossengin.io/problems/pre-auth-rate-limited": e("أُرسلت طلبات كثيرة قبل تسجيل الدخول.", TRY_LATER),
  "https://crossengin.io/problems/tenant-gateway-unavailable": e(
    "تعذّر تحميل النظام الخاص بمساحة عملك، فلم يُقدَّم شيء.",
    `أبلغ ${OPERATOR}؛ فقد يحتاج تصميم مساحة العمل إلى تصحيح.`,
  ),
  "https://crossengin.dev/problems/tenant-lifecycle-state": e(
    "مساحة العمل هذه موقوفة أو مؤرشفة أو قيد الحذف، فلا يمكن تغييرها (وقد لا يمكن قراءتها).",
    `اسأل ${OPERATOR} عن حالة مساحة العمل.`,
  ),
  "https://crossengin.dev/problems/tenant-status-unavailable": unavailable("حالة مساحة العمل"),
  "https://crossengin.dev/problems/subscription-required": e("اشتراك مساحة العمل هذه غير فعّال.", "افتح الإدارة ← الفوترة لتجديده."),
  "https://crossengin.dev/problems/plan-limit-reached": e("بلغت مساحة العمل هذه حد خطتها لهذا الأمر.", "افتح الإدارة ← الفوترة لتغيير الخطة."),
  // ---- record questions (ADR-0496) ------------------------------------------------------------
  "question_invalid": e("السؤال فارغ أو أطول من أن يُقرأ.", "اكتب سؤالًا أقصر واسأل مجددًا."),
  "no_listable_entity": e(
    "لا يمكنك عرض أي نوع من السجلات في مساحة العمل هذه، فلا يوجد ما يمكن لسؤال أن يبحث فيه.",
    ASK_ROLE,
  ),
  "answer_malformed": askAgain("إجابة الذكاء الاصطناعي عن سؤالك لم تكن مما يستطيع النظام قراءته."),
  "question_not_expressible": askAgain("سؤالك يطلب شيئًا لا يستطيع عامل تصفية القائمة التعبير عنه."),
  "entity_not_offered": askAgain("حاول الذكاء الاصطناعي البحث في نوع من السجلات لا يمكنك عرضه."),
  "too_many_params": askAgain("تضمّن فهم الذكاء الاصطناعي لسؤالك شروطًا أكثر مما تقبله القائمة."),
  "param_not_allowed": askAgain("حاول فهم الذكاء الاصطناعي لسؤالك تعيين شيء لا يجوز للسؤال تعيينه."),
  "field_unknown": askAgain("ذكر فهم الذكاء الاصطناعي لسؤالك حقلًا غير موجود."),
  "operator_not_for_field": askAgain("قارن الذكاء الاصطناعي حقلًا بطريقة لا يدعمها ذلك الحقل."),
  "value_invalid": askAgain("استخدم فهم الذكاء الاصطناعي لسؤالك قيمة لا يقبلها الحقل."),
  "value_not_in_question": askAgain("استخدم الذكاء الاصطناعي معرّف سجل لم تذكره، فلم يُوثق بفهمه."),
  "sort_not_served": askAgain("طلب الذكاء الاصطناعي الترتيب حسب حقل لا يمكن ترتيب هذه القائمة به."),
  "order_invalid": askAgain("طلب الذكاء الاصطناعي اتجاه ترتيب غير موجود."),
  "parse_disagreement": askAgain("لم يجتز فهم الذكاء الاصطناعي لسؤالك فحص القائمة نفسها، فلم يُستخدم."),
  "settings_unavailable": unavailable("إعدادات مساحة العمل هذه"),
  "tenant_manifest_unavailable": e(
    "تعذّر تحميل النظام الخاص بمساحة العمل هذه، فتعذّرت الإجابة عن السؤال.",
    `أبلغ ${OPERATOR}؛ فقد يحتاج تصميم مساحة العمل إلى تصحيح.`,
  ),
  // ---- unusual entries (ADR-0499) -------------------------------------------------------------
  "unusual_entries_role_required": e("مراجعة القيود غير المعتادة تتطلب دورًا يمنحه هذا النشر لذلك.", ASK_ROLE),
  "unusual_entries_needs_person": e(
    "لا يراجع القيود غير المعتادة إلا شخص مسجّل الدخول، لا مفتاح API مشترك.",
    "سجّل الدخول بحسابك وافتح الصفحة مجددًا.",
  ),
  "unusual_entries_request_invalid": e("لم يكن طلب القيود غير المعتادة بالشكل المتوقع.", FIX_INPUT),
  "unusual_entries_ai_unavailable": notServed("لم تُضبط خدمة ذكاء اصطناعي في هذا النشر، فلا يمكن كتابة ملخص."),
  "unusual_entries_narrative_unrecordable": e(
    "تعذّر تسجيل ملخص الذكاء الاصطناعي في سجل التدقيق، فلم يُعرض.",
    RETRY,
  ),
  // ---- design revision (ADR-0493) -------------------------------------------------------------
  "revision_base_archived": e("أُرشف هذا التصميم، فلا يمكن تعديله.", "عدّل التصميم الفعّال أو مسودة بدلًا من ذلك."),
  "revision_base_unreadable": e(
    "هذا التصميم مخزّن بصيغة لم يعد هذا الإصدار من النظام يستطيع قراءتها، فلا يمكن تعديله.",
    `ابدأ تصميمًا جديدًا من وصف بدلًا من ذلك، أو أبلغ ${OPERATOR}.`,
  ),

  // ---- spreadsheet import (ADR-0497) -----------------------------------------------------------
  "import_request_invalid": e("لم يكن طلب الاستيراد بالشكل المتوقع.", FIX_INPUT),
  "csv_unreadable": e(
    "تعذّرت قراءة الملف بصيغة CSV (قد يكون ملف جدول بيانات، أو كبيرًا جدًا، أو به صفوف كثيرة جدًا).",
    "صدّر الورقة بصيغة CSV (مفصولة بفواصل، أقل من 1 ميغابايت و2,000 صف) وارفعها.",
  ),
  "import_entity_unknown": e("هذا النوع من السجلات غير موجود في مساحة العمل هذه، أو لا يمكنك إنشاؤه.", ASK_ROLE),
  "import_mapping_invalid": e("ربط الأعمدة يذكر عمودًا أو حقلًا غير موجود.", "أعد تحميل صفحة الاستيراد واربط الأعمدة مجددًا."),
  "import_mapping_empty": e("لم يُربط أي عمود بحقل، فلا يوجد ما يُستورد.", "اربط عمودًا واحدًا على الأقل بحقل، ثم عاين مجددًا."),
  "field_not_importable": e(
    (f) => `${fieldName(f)} يعبّئه النظام أو ليس من حقك تعيينه، فلا يمكن للملف تقديمه.`,
    "اترك ذلك العمود دون ربط.",
  ),
  "field_mapped_twice": e(
    (f) => `عمودان مربوطان بـ ${fieldName(f)}.`,
    "اربط ذلك الحقل من عمود واحد فقط.",
  ),
  "import_suggestion_unusable": e(
    "تعذّرت قراءة الربط الذي اقترحه الذكاء الاصطناعي، فلم يُقترح شيء.",
    "اربط الأعمدة المتبقية بنفسك؛ وتبقى الأعمدة المطابقة بالاسم.",
  ),
  "ai_action_unrecorded": e("تعذّر تسجيل إجابة الذكاء الاصطناعي في سجل التدقيق، فلم تُعرض.", RETRY),

  // ---- reading a supplier bill (ADR-0498) ------------------------------------------------------
  "bill_extraction_request_invalid": e("لم يكن طلب قراءة فاتورة المورد بالشكل المتوقع.", FIX_INPUT),
  "document_type_unsupported": e(
    "لا يمكن قراءة هذا النوع من الملفات هنا.",
    "ارفع صورة أو مسحًا ضوئيًا للفاتورة بصيغة PNG أو JPEG.",
  ),
  "document_too_large": e("الملف أكبر مما تقبله القراءة الواحدة.", "ارفع صورة أصغر للفاتورة (أقل من 3 ميغابايت)."),
  "document_invalid": e(
    "محتوى الملف لا يطابق نوعه، فلم يُقرأ.",
    "احفظ الفاتورة مجددًا كصورة PNG أو JPEG وارفعها.",
  ),
  "attachment_unsupported": notServed("نموذج الذكاء الاصطناعي الذي يستخدمه هذا النشر لا يستطيع قراءة هذا النوع من الملفات."),
  "document_extraction_vendor_not_acknowledged": notServed(
    "قراءة المستندات بخدمة ذكاء اصطناعي خارجية معطّلة هنا، لأن المستند كاملًا سيُرسل إليها.",
  ),
  "extraction_unreadable": e(
    "تعذّر فهم قراءة الذكاء الاصطناعي للفاتورة، فلم يُعبّأ شيء.",
    "جرّب صورة أوضح للفاتورة، أو أدخلها يدويًا.",
  ),

  // ---- design summary (ADR-0494) ----------------------------------------------------------------
  "ai_audit_unavailable": notServed("هذا النشر لا يحتفظ بسجل تدقيق، فلا تُجرى طلبات الذكاء الاصطناعي التي يجب تسجيلها."),
  "narrative_empty": e(
    "لم يُرجع الذكاء الاصطناعي أي فقرة، فلا تُعرض إلا الحقائق بلغة مبسطة.",
    "الحقائق أعلاه مكتملة دونها؛ اسأل مجددًا لاحقًا إن أردت الفقرة.",
  ),

  // ---- agents and the autonomy rule (ADR-0501) -------------------------------------------------
  "agent_approval_required": e(
    "طلب وكيل تنفيذ شيء يحتاج إلى اعتماد شخص، فلم يُنفَّذ.",
    "يستطيع الوكيل تقديمه ضمن «طلبات الوكلاء» ليعتمده شخص، أو يمكنك منح هذا الوكيل صلاحية تلك الكتابة من الإعدادات ← الوكلاء.",
  ),
  "proposal_not_needed": e(
    "يستطيع هذا الوكيل فعل ذلك بمفرده بالفعل، فلا يوجد ما يُعتمد.",
    "على الوكيل تنفيذ الطلب مباشرة.",
  ),
  "proposal_not_permitted": e(
    "أدوار هذا الوكيل لا تسمح بذلك الإجراء، فلا يجوز له أن يطلب من شخص تنفيذه أيضًا.",
    "امنح الوكيل دورًا يسمح بذلك من الإعدادات ← الوكلاء، أو دع شخصًا ينفّذه.",
  ),
  "proposal_operation_unknown": e(
    "الإجراء الذي طلبه الوكيل غير موجود في هذا النشر.",
    "تحقق من اسم العملية مقابل وصف الواجهة البرمجية في ‎/v1/meta/openapi.",
  ),
  "proposal_params_mismatch": e(
    "يذكر الطلب معاملات سجل خاطئة لذلك الإجراء.",
    "أرسل معاملات المسار التي يأخذها الإجراء بالضبط، مثل معرّف السجل.",
  ),
  // Bank statements (ADR-0504).
  "bank_statements_unavailable": e(
    "كشوف الحساب البنكية غير متاحة على هذا الخادم الآن.",
    "حاول مجددًا بعد دقيقة؛ وإن استمر ذلك فاسأل المسؤول.",
  ),
  "bank_statement_unreadable": e(
    "تعذّرت قراءة ملف الكشف، فلم يُستورد شيء.",
    "تحقق من الصيغة التي اخترتها. في CSV يجب أن تكون التواريخ بصيغة YYYY-MM-DD وأن تستخدم المبالغ النقطة للكسور العشرية.",
  ),
  "bank_account_unknown": e("هذا الحساب البنكي غير موجود أو لا يمكنك رؤيته.", "اختر حسابًا بنكيًا من القائمة."),
  "bank_account_mismatch": e(
    "الكشف يخص حسابًا بنكيًا غير الذي اخترته.",
    "اختر الحساب الذي ينتمي إليه الكشف.",
  ),
  "bank_statement_currency_mismatch": e(
    "في الكشف أسطر بعملة تختلف عن عملة الحساب البنكي.",
    "استورده إلى الحساب المحتفظ به بتلك العملة.",
  ),
  "bank_line_not_found": e("سطر كشف الحساب هذا غير موجود أو لا يمكنك رؤيته.", "أعد تحميل الصفحة البنكية."),
  "bank_line_already_matched": e(
    "هذا السطر البنكي مسجّل بدفعة بالفعل.",
    "افتح تلك الدفعة إن كانت خاطئة؛ واستردها للتراجع عن المطابقة.",
  ),
  "bank_match_document_unknown": e("هذه الفاتورة أو فاتورة المورد غير موجودة أو لا يمكنك رؤيتها.", "اختر أحد الاقتراحات."),
  "bank_match_amount_differs": e(
    "المستند لا يستحق عليه بالضبط ما تبقى من هذا السطر بعملته، أو أن اتجاه السطر لا يناسبه.",
    "اختر أحد الاقتراحات، أو قسّم السطر يدويًا.",
  ),
  "bank_line_mismatch": e(
    "الدفعة التي تسجّل سطرًا بنكيًا يجب أن تكون بعملة السطر واتجاهه، وأن تنقل مبلغًا نقديًا.",
    "صحّح الدفعة لتناسب السطر البنكي، أو أزل السطر منها.",
  ),
  "bank_line_overallocated": e(
    "مجموع النقد في الدفعات التي تسجّل هذا السطر البنكي سيتجاوز مبلغ السطر.",
    "خفّض مبلغ هذه الدفعة، أو سجّل رسومها، ليكون مجموع دفعات السطر لا يتجاوز السطر.",
  ),
  "bank_allocation_invalid": e(
    "لا يمكن تسجيل التقسيم كما هو: أحد المستندات من نوع خاطئ، أو مكرر، أو خُصص له أكثر مما يستحق.",
    "راجع كل مستند ومبلغ، واجعل الرسوم أقل من أكبر مبلغ في المقبوضات.",
  ),
  "bank_allocation_exceeds_line": e(
    "يسجّل التقسيم نقدًا أكثر مما تبقى من السطر البنكي.",
    "خفّض المبالغ، أو أضف رسوم البنك إن وصل التحويل ناقصًا.",
  ),
  "settlement_cash_unidentified": e(
    "قيد تسوية الدفعة لا يحتوي على سطر نقدية واحد بالضبط، فتعذّر نقل نقدها إلى حساب الأستاذ الخاص بالحساب البنكي.",
    "راجع قيد تسوية الدفعة؛ وإن عُدّل أو رُحّل يدويًا فصحّحه، ثم اربط الدفعة مجددًا.",
  ),
  "payment_bank_line_invalid": e(
    "لا يمكن تسجيل هذه الحصة من الدفعة كما هي.",
    "الحصة تذكر دفعة مسودة أو معلّقة أو مكتملة، وسطرًا بنكيًا غير الذي تذكره الدفعة نفسها، ومبلغًا موجبًا.",
  ),
  "payment_bank_line_fixed": e(
    "الدفعة مكتملة أو مستردة، فلا يمكن تغيير الأسطر البنكية التي تسجّلها أو حذفها.",
    "إن أُعيد المبلغ فاسترد الدفعة، وإلا فسجّل بقيتها على سطر آخر.",
  ),
  "payment_bank_lines_exceed_payment": e(
    "مجموع النقد في الأسطر البنكية التي تسجّل هذه الدفعة سيتجاوز ما نقلته الدفعة.",
    "سجّل حصة أصغر على هذا السطر، أو صحّح مبلغ الدفعة أو رسومها أولًا.",
  ),
  "bank_shares_not_served": e(
    "هذه الدفعة لا تناسب السطر كاملة، ولا تملك مساحة العمل هذه طريقة لتسجيل جزء من دفعة على سطر.",
    "اطلب من المسؤول تحديث تصميم مساحة العمل، أو سجّل الدفعة على سطر تناسبه.",
  ),
  "bank_link_payment_unknown": e(
    "لا توجد دفعة بهذا المعرّف متاحة لك.",
    "اختر دفعة من القائمة المقترحة لهذا السطر البنكي، أو تحقق من أنك تستطيع قراءة الدفعات.",
  ),
  "bank_payment_already_linked": e(
    "هذه الدفعة تسجّل هذا السطر بالفعل، أو أن كل نقدها مسجّل على أسطر أخرى.",
    "اختر دفعة لها نقد لم يُسجَّل على سطر بعد. وإن كانت دفعة مسودة أو معلّقة على السطر الخطأ فأزل تلك الحصة أو امسح السطر من الدفعة أولًا؛ أما أسطر الدفعة المكتملة فلا يمكن تغييرها.",
  ),
  "bank_spread_invalid": e(
    "لا يمكن تسجيل هذا التوزيع كما هو.",
    "اذكر كل سطر مرة واحدة، وكلٌّ بعملة الدفعة واتجاهها (مقبوضات لدفعة مستلمة، ومدفوعات لدفعة مرسلة)، وبمبلغ موجب.",
  ),
  "bank_spread_exceeds_payment": e(
    "مجموع الأسطر في التوزيع يتجاوز نقد الدفعة الذي لم يُسجَّل على سطر بعد.",
    "سجّل مبالغ أصغر، أو استبعد سطرًا وطابقه على حدة.",
  ),
  "bank_combine_invalid": e(
    "لا يمكن تسجيل هذه الدفعات معًا على هذا السطر كما هي.",
    "اذكر كل دفعة مرة واحدة، وكلٌّ بعملة السطر واتجاهه (دفعات مستلمة للمقبوضات، ومرسلة للمدفوعات).",
  ),
  "bank_link_payment_released": e(
    "فشلت هذه الدفعة أو استُردت، فلم ينتقل مال يسجّله سطر بنكي.",
    "اربط دفعة مسودة أو معلّقة أو مكتملة، أو سجّل دفعة جديدة من هذا السطر.",
  ),
  "bank_account_ledger_unusable": e(
    "يذهب نقد هذا الحساب البنكي إلى حساب أستاذ خاص به، وذلك الحساب لا يقبل النقد: يجب أن يكون حساب أصول فعّالًا يقبل الترحيل.",
    "وجّه الحساب البنكي إلى حساب أصول آخر، أو أعد تفعيل الحساب الذي يذكره؛ ومسحه يرحّل النقد إلى حساب النقدية الافتراضي.",
  ),
  "payment_fee_invalid": e(
    "يجب أن تكون رسوم البنك على الدفعة صفرًا أو أكثر، وأقل من المبلغ في المقبوضات.",
    "صحّح الرسوم.",
  ),
  "bank_line_unknown": e("السطر البنكي الذي تذكره هذه الدفعة غير موجود.", "اختر السطر مجددًا من الصفحة البنكية."),
  "bank_line_fixed": e(
    "تاريخ السطر المستورد ومبلغه وعملته ومعرّفه البنكي هي ما أبلغ به البنك ولا يمكن تعديلها.",
    "احذف السطر واستورد الكشف مجددًا إن كان الاستيراد خاطئًا.",
  ),
  "proposal_queue_full": e(
    "لدى هذا الوكيل الحد الأقصى من الطلبات بانتظار شخص.",
    "اعتمد بعض طلباته المنتظرة أو ارفضها أو اسحبها من «طلبات الوكلاء».",
  ),
  "agent_proposal_not_found": e("طلب الوكيل هذا لم يعد موجودًا.", "أعد تحميل «طلبات الوكلاء»."),
  "proposal_already_decided": e(
    "سبق أن بتّ أحدهم في هذا الطلب، أو انتهت صلاحيته.",
    "أعد تحميل «طلبات الوكلاء» لترى نتيجته.",
  ),
  "proposal_agent_inactive": e(
    "الوكيل الذي طلب هذا موقوف أو ملغى، فلا يُنفَّذ طلبه.",
    "ارفضه، أو نفّذ العمل بنفسك إن كان ما زال مطلوبًا.",
  ),
  "proposal_operation_not_served": e(
    "لم يعد هذا النشر يقدّم الإجراء الذي طلبه الوكيل.",
    "ارفض الطلب.",
  ),
  "proposal_not_yours": e(
    "لا يجوز للوكيل سحب إلا طلباته.",
    "استخدم الوكيل الذي قدّمه، أو دع شخصًا يرفضه.",
  ),
  "proposals_unavailable": e(
    "طلبات الوكلاء غير جاهزة على هذا الخادم بعد.",
    "حاول مجددًا بعد لحظة.",
  ),
  "agent_has_no_task": e(
    "ليس لهذا الوكيل مهمة يشغّلها الخادم.",
    "اكتب مهمته من الإعدادات ← الوكلاء أولًا.",
  ),
  "agent_runs_unavailable": e(
    "لم يُضبط نموذج ذكاء اصطناعي في هذا النشر، فلا يمكن تشغيل مهمة الوكيل.",
    "يجب أن يضبط المشغّل مزوّد ذكاء اصطناعي للخادم.",
  ),
  "agent_run_in_progress": e("هذا الوكيل قيد التشغيل بالفعل.", "انتظر انتهاء التشغيل الحالي."),
  "agent_run_daily_limit": e(
    "بلغ هذا الوكيل حد عمليات التشغيل لآخر يوم.",
    "انتظر، أو أطِل فترة جدوله.",
  ),
  "agent_budget_exhausted": e(
    "استنفد هذا الوكيل ميزانيته الشهرية للذكاء الاصطناعي.",
    "ارفع ميزانيته الشهرية من الإعدادات ← الوكلاء، أو انتظر الشهر القادم.",
  ),
  "agent_person_only": e(
    "طلب وكيل تنفيذ شيء لا يجوز إلا لشخص، فلم يُنفَّذ.",
    "يجب أن ينفّذه شخص؛ ولا يوجد إعداد يتيح للوكيل ذلك.",
  ),
  "agent_inactive": e("هذا الوكيل موقوف أو ملغى أو لم يعد موجودًا.", "أعد تفعيله من الإعدادات ← الوكلاء، أو استخدم وكيلًا آخر."),
  "not_an_agent": e("هذا العنوان لا يجيب إلا عن رمز الوكيل نفسه.", "استدعه برمز الوكيل، لا بجلسة شخص."),
  "agent_not_found": notFound("الوكيل"),
  "agent_name_taken": badInput("يوجد وكيل آخر في مساحة العمل هذه بهذا الاسم."),
  "agent_revoked": conflict("أُلغي هذا الوكيل، فلم يعد بالإمكان تغييره."),
  "agent_status_conflict": conflict("تغيّرت حالة هذا الوكيل، أو لا يمكن نقله إلى الحالة التي اخترتها."),
  "agent_role_escalation": e(
    "لا يمكنك منح وكيل دورًا لا تملكه أنت.",
    "اختر أدوارًا تملكها، أو اطلب من شخص يملك ذلك الدور إعداد الوكيل.",
  ),
  "automatic_write_invalid": badInput("إحدى عمليات الكتابة ليست إنشاءً أو تحديثًا على نوع سجل موجود في مساحة العمل هذه."),
  "automatic_write_not_permitted": badInput(
    "أدوار الوكيل لا تسمح بإحدى عمليات الكتابة التي منحتها، فلن تنطبق تلك الصلاحية أبدًا.",
  ),

  // ---- industry packs (ADR-0523) -----------------------------------------------------------------
  "industry_pack_lapsed": e(
    (f) =>
      `${str(f, "entity") ?? "هذا النوع من السجلات"} ينتمي إلى الحزمة ${str(f, "pack") ?? "القطاعية"}، التي لم تعد لدى مساحة العمل هذه. سجلاته محفوظة ويمكن قراءتها، لكن لا يمكن تغييرها.`,
    `اطلب من ${OPERATOR} إسناد الحزمة مجددًا، فتصبح هذه السجلات قابلة للتعديل.`,
  ),
  "industry_pack_unknown": e(
    "هذا النشر لا يبيع حزمة قطاعية بهذا الاسم.",
    "اختر إحدى الحزم المدرجة في هذه الصفحة.",
  ),
  "industry_pack_not_assignable": e(
    "هذه الحزمة القطاعية لا تُبنى على ما يقدّمه هذا النشر، فمساحة العمل التي تُعطاها ستفقد مزايا تملكها.",
    "اختر حزمة مدرجة كمتاحة هنا.",
  ),
  "tenant_not_assignable": conflict("مساحة العمل هذه قيد الحذف أو حُذفت، فلا يمكن تغيير حزمتها."),
  "industry_pack_already_assigned": conflict("لدى مساحة العمل هذه حزمة قطاعية مختلفة بالفعل."),
  "active_design_extends_other_parent": e(
    "التصميم المفعّل لمساحة العمل هذه مبني على أساس مختلف، وسيتوقف عن العمل مع هذه الحزمة.",
    "فعّل تصميمًا مبنيًا على هذه الحزمة، أو أرشف التصميم الحالي، ثم أسند الحزمة.",
  ),
  "industry_pack_replaces_held_records": e(
    "تستبدل هذه الحزمة أنواع سجلات لدى مساحة العمل سجلات منها بالفعل، ولن تتلاءم تلك السجلات بعدها.",
    "احذف تلك السجلات أو صدّرها أولًا، أو أبقِ مساحة العمل دون هذه الحزمة.",
  ),
  "industry_pack_records_not_relocatable": e(
    "تعذّر نقل سجلات مساحة العمل هذه مع التغيير، فلم يتغير شيء.",
    `أبلغ ${OPERATOR}: سجل الخادم يذكر الجداول المعنية.`,
  ),
  "industry_pack_storage_unavailable": unavailable("تجهيز سجلات مساحة العمل لهذه الحزمة"),
  "concurrent_change": conflict("غيّر شخص آخر حزمة مساحة العمل هذه أثناء إجرائك للتغيير."),
};
