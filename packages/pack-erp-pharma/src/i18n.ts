import { derivedEnglishLabel, type Manifest } from "@crossengin/kernel/manifest";

import { ERP_PHARMA_ROLES } from "./roles.js";

/**
 * The pharma pack's labels in Arabic, under the keys `@crossengin/kernel`'s `manifest/labels.ts`
 * defines, written in the vocabulary a Gulf or Egyptian distributor's QA and regulatory staff use:
 * a batch is a تشغيلة, a recall is سحب, the qualified person is الشخص المؤهل, quarantine is الحجر,
 * release is إفراج, the marketing authorisation holder is حامل الترخيص التسويقي, and the regulators
 * are named as their own websites name them in Arabic.
 *
 * The bundle carries only what ERP Core does not. The pack inherits core's bundle through
 * `meta.extends`, and an overlay's key replaces a base key in the merge, so a generic key here
 * (`field.status`) would relabel that field on every core entity too. Where core's generic word is
 * wrong for a pharma entity — core's `field.registration_number` is a company's commercial
 * registration, its `field.return_number` is a tax return's, its `transition.release` releases a
 * work order to the floor — the label is given on the pharma entity alone
 * (`entity.ProductRegistration.field.registration_number`), which the lookup reads first. The test
 * holds both rules: every key the pack declares is covered by this bundle or core's, and no generic
 * key here is one core already defines.
 */
export const ERP_PHARMA_ARABIC_LABELS: Readonly<Record<string, string>> = {
  // ---- entities: plural, then singular ------------------------------------------------------
  "entity.PharmaProduct": "المستحضرات الصيدلانية",
  "entity.PharmaProduct.singular": "مستحضر صيدلاني",
  "entity.ProductRegistration": "تسجيلات المستحضرات",
  "entity.ProductRegistration.singular": "تسجيل مستحضر",
  "entity.PharmaLot": "التشغيلات",
  "entity.PharmaLot.singular": "تشغيلة",
  "entity.PharmaCustomer": "العملاء الصيدلانيون",
  "entity.PharmaCustomer.singular": "عميل صيدلاني",
  "entity.CustomerLicence": "تراخيص العملاء",
  "entity.CustomerLicence.singular": "ترخيص عميل",
  "entity.PharmaStorageProfile": "مواصفات التخزين الدوائي",
  "entity.PharmaStorageProfile.singular": "مواصفات تخزين دوائي",
  "entity.ShipmentLot": "تشغيلات الشحنات",
  "entity.ShipmentLot.singular": "تشغيلة شحنة",
  "entity.ReceiptLot": "تشغيلات الاستلام",
  "entity.ReceiptLot.singular": "تشغيلة استلام",
  "entity.ControlledDrugApproval": "موافقات الأدوية الخاضعة للرقابة",
  "entity.ControlledDrugApproval.singular": "موافقة دواء خاضع للرقابة",
  "entity.PriceException": "استثناءات الأسعار",
  "entity.PriceException.singular": "استثناء سعر",
  "entity.Recall": "عمليات السحب",
  "entity.Recall.singular": "عملية سحب",
  "entity.RecallLot": "التشغيلات المسحوبة",
  "entity.RecallLot.singular": "تشغيلة مسحوبة",
  "entity.RecallImpact": "العملاء المتأثرون بالسحب",
  "entity.RecallImpact.singular": "عميل متأثر بالسحب",
  "entity.PharmaReturn": "المرتجعات الدوائية",
  "entity.PharmaReturn.singular": "مرتجع دوائي",
  "entity.TemperatureExcursion": "الانحرافات الحرارية",
  "entity.TemperatureExcursion.singular": "انحراف حراري",
  "entity.ExcursionLot": "التشغيلات المتأثرة بالانحراف الحراري",
  "entity.ExcursionLot.singular": "تشغيلة متأثرة بانحراف حراري",
  "entity.PharmaLotBalance": "أرصدة التشغيلات",
  "entity.PharmaLotBalance.singular": "رصيد تشغيلة",
  "field.quantity_allocated": "الكمية المخصصة",
  "entity.PackSerial": "العبوات المسلسلة",
  "entity.PackSerial.singular": "عبوة مسلسلة",
  "entity.TrackTraceLocation": "مواقع التتبع",
  "entity.TrackTraceLocation.singular": "موقع تتبع",
  "entity.TrackTraceParty": "أطراف التتبع",
  "entity.TrackTraceParty.singular": "طرف تتبع",
  "field.decommission_reason": "سبب الإخراج من التداول",
  "field.gln": "رقم الموقع العالمي (GLN)",
  "field.gs1_company_prefix_length": "طول بادئة الشركة في GS1",
  "field.last_event_ref": "مرجع آخر حدث",
  "field.pharma_return_id": "المرتجع الدوائي",
  "field.receipt_lot_id": "تشغيلة الاستلام",
  "field.serial_number": "الرقم التسلسلي",
  "field.serialisation_required": "يشترط تسلسل العبوات",
  "field.shipment_lot_id": "تشغيلة الشحنة",
  "value.decommissioned": "مُخرجة من التداول",
  "value.expected": "متوقعة",
  "value.in_stock": "في المخزون",
  "value.issued": "مصروفة",
  "value.sample": "عينة",

  // ---- department ---------------------------------------------------------------------------
  "module.pharma-distribution": "توزيع الأدوية",

  // ---- fields, by their generic key ---------------------------------------------------------
  "field.assessment_note": "ملاحظة التقييم",
  "field.authorises_narcotics": "يجيز المخدرات",
  "field.authorises_precursors": "يجيز السلائف الكيميائية",
  "field.authorises_psychotropics": "يجيز المؤثرات العقلية",
  "field.authority": "الجهة التنظيمية",
  "field.authority_reference": "مرجع الجهة التنظيمية",
  "field.controlled_drug_vault": "خزنة الأدوية الخاضعة للرقابة",
  "field.controlled_schedule": "جدول الرقابة",
  "field.customer_type": "نوع العميل",
  "field.decision_note": "ملاحظة القرار",
  "field.depth": "مستوى السحب",
  "field.disposition": "قرار التصرف",
  "field.dosage_form": "الشكل الصيدلاني",
  "field.ended_at": "وقت الانتهاء",
  "field.excursion_id": "الانحراف الحراري",
  "field.expires_on": "تاريخ الانتهاء",
  "field.generic_name": "الاسم العلمي",
  "field.goods_receipt_id": "إيصال استلام البضائع",
  "field.gtin": "رمز المنتج العالمي (GTIN)",
  "field.is_quarantine": "منطقة حجر",
  "field.justification": "المبرر",
  "field.licence_number": "رقم الترخيص",
  "field.licence_type": "نوع الترخيص",
  "field.manufactured_on": "تاريخ التصنيع",
  "field.manufacturer": "الشركة المصنّعة",
  "field.market": "السوق",
  "field.marketing_authorisation_holder": "حامل الترخيص التسويقي",
  "field.max_recorded_c": "أعلى درجة حرارة مسجّلة (°م)",
  "field.max_unit_price": "الحد الأعلى لسعر الوحدة",
  "field.min_recorded_c": "أدنى درجة حرارة مسجّلة (°م)",
  "field.minimum_shelf_life_days": "الحد الأدنى للصلاحية المتبقية (بالأيام)",
  "field.pack_size": "حجم العبوة",
  "field.pharma_lot_id": "التشغيلة",
  "field.pharma_product_id": "المستحضر الصيدلاني",
  "field.prescription_status": "فئة الصرف",
  "field.public_price": "سعر الجمهور",
  "field.qa_note": "ملاحظة ضمان الجودة",
  "field.qa_status": "حالة ضمان الجودة",
  "field.quarantine_warehouse_id": "مستودع الحجر",
  "field.reason_detail": "تفاصيل السبب",
  "field.recall_class": "فئة السحب",
  "field.recall_id": "عملية السحب",
  "field.recall_number": "رقم عملية السحب",
  "field.registered_on": "تاريخ التسجيل",
  "field.sales_order_line_id": "بند أمر البيع",
  "field.shipment_id": "الشحنة",
  "field.started_at": "وقت البدء",
  "field.storage_class": "ظروف التخزين",
  "field.strength": "التركيز",
  "field.supplier_id": "المورد",
  "field.supports_ambient": "يتيح التخزين في درجة حرارة الغرفة",
  "field.supports_cold_chain": "يتيح سلسلة التبريد",
  "field.supports_controlled_room": "يتيح درجة حرارة الغرفة المضبوطة",
  "field.supports_frozen": "يتيح التخزين المجمّد",
  "field.tracking_level": "مستوى التتبع",
  "field.wholesale_price": "سعر الجملة",

  // ---- enum values, by their generic key ----------------------------------------------------
  "value.ambient": "درجة حرارة الغرفة",
  "value.assessed": "مُقيَّم",
  "value.class_i": "الفئة الأولى",
  "value.class_ii": "الفئة الثانية",
  "value.class_iii": "الفئة الثالثة",
  "value.clinic": "عيادة",
  "value.cold_chain": "سلسلة التبريد (2–8°م)",
  "value.controlled_room": "درجة حرارة الغرفة المضبوطة",
  "value.controlled_substances": "مواد خاضعة للرقابة",
  "value.damaged": "تالف",
  "value.data_logger_import": "استيراد من مسجّل البيانات",
  "value.destroyed": "مُتلَف",
  "value.dha": "هيئة الصحة بدبي",
  "value.doh_abu_dhabi": "دائرة الصحة – أبوظبي",
  "value.eda": "هيئة الدواء المصرية",
  "value.excess_stock": "فائض مخزون",
  "value.government": "جهة حكومية",
  "value.hospital": "مستشفى",
  "value.hospital_only": "للاستخدام في المستشفيات فقط",
  "value.initiated": "قيد التنفيذ",
  "value.lots_destroyed": "إتلاف التشغيلات",
  "value.lots_quarantined": "حجر التشغيلات",
  "value.lots_rejected": "رفض التشغيلات",
  "value.mohap": "وزارة الصحة ووقاية المجتمع",
  "value.narcotic": "مخدرات",
  "value.no_impact": "لا أثر على الجودة",
  "value.otc": "دون وصفة طبية",
  "value.patient": "المريض",
  "value.pharmacy": "صيدلية",
  "value.precursor": "سلائف كيميائية",
  "value.prescription_only": "بوصفة طبية فقط",
  "value.psychotropic": "مؤثرات عقلية",
  "value.quarantine": "في الحجر",
  "value.quarantined": "في الحجر",
  "value.recalled": "مسحوبة",
  "value.restocked": "أُعيد إلى المخزون",
  "value.returned": "مُرتجع",
  "value.returned_to_supplier": "أُرجع إلى المورد",
  "value.revoked": "مسحوب",
  "value.sfda": "الهيئة العامة للغذاء والدواء",
  "value.short_dated": "قصير الصلاحية",
  "value.temperature_excursion": "انحراف حراري",
  "value.wholesale": "جملة",
  "value.wholesaler": "موزّع جملة",
  "value.withdrawn": "مسحوب من مقدّمه",
  "value.wrong_item": "صنف خاطئ",

  // ---- transitions, by their generic key ----------------------------------------------------
  "transition.assess": "تقييم",
  "transition.destroy": "إتلاف",
  "transition.initiate": "بدء السحب",
  "transition.recall": "سحب",
  "transition.restock": "إعادة إلى المخزون",
  "transition.return_to_supplier": "إرجاع إلى المورد",
  "transition.withdraw": "سحب الطلب",

  // ---- where core's generic word is wrong for a pharma entity -------------------------------
  // A batch is released by QA (إفراج), not released to the floor as core's work order is; and its
  // status values agree with تشغيلة, which is feminine.
  "entity.PharmaLot.transition.release": "إفراج",
  "entity.PharmaLot.transition.hold": "إعادة إلى الحجر",
  "entity.PharmaLot.transition.expire": "تسجيل انتهاء الصلاحية",
  "entity.PharmaLot.field.qa_status.value.released": "مُفرج عنها",
  "entity.PharmaLot.field.qa_status.value.rejected": "مرفوضة",
  "entity.PharmaLot.field.qa_status.value.expired": "منتهية الصلاحية",
  "entity.PharmaLot.field.expires_on": "تاريخ انتهاء الصلاحية",
  // Core's is a company's commercial registration (السجل التجاري); this is a product's marketing
  // authorisation number with the regulator.
  "entity.ProductRegistration.field.registration_number": "رقم تسجيل المستحضر",
  // Core's `return_number` belongs to a tax return (إقرار).
  "entity.PharmaReturn.field.return_number": "رقم المرتجع",
  "entity.PharmaReturn.field.reason.value.recalled": "بسبب سحب المستحضر",
  "entity.PharmaReturn.field.reason.value.expired": "منتهي الصلاحية",
  "entity.Recall.field.depth.value.wholesale": "مستوى الجملة",
  "entity.Recall.field.depth.value.retail": "مستوى التجزئة",
  "entity.Recall.field.depth.value.patient": "مستوى المريض",
  "entity.PharmaProduct.field.controlled_schedule.value.none": "غير خاضع للرقابة",
  "entity.PharmaProduct.field.tracking_level.value.lot": "على مستوى التشغيلة",
  "entity.PharmaProduct.field.tracking_level.value.serial": "على مستوى العبوة (رقم تسلسلي)",
  // انحراف and أثر are masculine; core's `value.open` agrees with a feminine noun (فرصة).
  "entity.RecallImpact.field.status.value.open": "مفتوح",
  "entity.TemperatureExcursion.field.state.value.open": "مفتوح",

  // ---- role descriptions (a role's name is its own `label.ar`) --------------------------------
  "role.qualified_person.description":
    "الصيدلي المسؤول لدى الموزّع: يُفرج عن التشغيلات ويرفضها ويعيدها إلى الحجر، ويبدأ عمليات السحب، ويبتّ في المرتجعات والانحرافات الحرارية، ويعتمد طلبات الأدوية الخاضعة للرقابة واستثناءات الأسعار. ولا يكون أبدًا الشخص الذي استلم التشغيلة أو قدّم الطلب.",
  "role.regulatory_affairs.description":
    "يدير تسجيلات المستحضرات والأسعار المسجّلة وتراخيص العملاء، ويسجّل مرجع الجهة التنظيمية في عملية السحب.",
};

/** The English name of the department key, which a key alone cannot derive. */
const MODULE_ENGLISH: Readonly<Record<string, string>> = {
  "module.pharma-distribution": "Pharma Distribution",
};

/** The English twin of every Arabic key: what the console showed before, so English is unchanged. */
function englishFor(key: string): string {
  const derived = derivedEnglishLabel(key);
  if (derived !== null) return derived;
  const module = MODULE_ENGLISH[key];
  if (module !== undefined) return module;
  const role = /^role\.([a-z0-9_]+)\.description$/.exec(key)?.[1];
  const description = role === undefined ? undefined : Object.values(ERP_PHARMA_ROLES).find((r) => r.name === role)?.description;
  if (description !== undefined) return description;
  throw new Error(`erp-pharma i18n: no English for '${key}'`);
}

/**
 * The pharma pack's `i18n` section: an English and an Arabic bundle with the same keys, merged over
 * core's by `resolveManifest` (`mergeI18nBundles`), so a resolved pharma manifest carries both packs'
 * labels. The settings beside the bundles repeat core's, because the overlay's value wins the merge.
 */
export function buildErpPharmaI18n(): NonNullable<Manifest["i18n"]> {
  const en: Record<string, string> = {};
  for (const key of Object.keys(ERP_PHARMA_ARABIC_LABELS)) en[key] = englishFor(key);
  return {
    defaultLocale: "en",
    supportedLocales: ["en", "ar"],
    rtlLocales: ["ar"],
    currency: "USD",
    alternativeCurrencies: [],
    timezone: "UTC",
    firstDayOfWeek: 1,
    weekendDays: [0, 6],
    translations: { en, ar: { ...ERP_PHARMA_ARABIC_LABELS } },
  };
}
