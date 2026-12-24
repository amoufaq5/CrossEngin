import type { TranslationOf } from "../../index";
import type { platformIncidents as en } from "../en/platformIncidents";

export const platformIncidents: TranslationOf<typeof en> = {
  "platformIncidents.allSeverities": "كل درجات الخطورة",
  "platformIncidents.allStatuses": "كل الحالات",
  "platformIncidents.category": "الفئة",
  "platformIncidents.communicated": "جرى التواصل",
  "platformIncidents.couldNotLoadIncidents": "تعذّر تحميل الحوادث: {v0}",
  "platformIncidents.couldNotLoadMore": "تعذّر تحميل المزيد: {v0}",
  "platformIncidents.declare": "إعلان",
  "platformIncidents.declared": "أُعلنت",
  "platformIncidents.declaredIncidentsAcrossEveryTenant": "الحوادث المعلنة لدى جميع المستأجرين",
  "platformIncidents.declareIncident": "إعلان حادثة",
  "platformIncidents.declareIncident2": "إعلان حادثة",
  "platformIncidents.declaring": "جارٍ الإعلان…",
  "platformIncidents.incidentRecordSCouldNot":
    "تعذّرت قراءة {length} من سجلات الحوادث: {v0}. كل منها صف عُدّل إلى حالة يمنعها عقد الحادثة.",
  "platformIncidents.noId": "(بلا معرّف)",
  "platformIncidents.noIncidentsMatch": "لا توجد حوادث مطابقة.",
  "platformIncidents.whatHappening": "ما الذي يحدث",
  "platformIncidents.youRecordedItsDeclarerEscalator":
    "ستُسجَّل أنت معلنًا لها. يعلن نظام التصعيد حوادثه بنفسه، وهذا لحادثة لاحظها شخص.",
};
