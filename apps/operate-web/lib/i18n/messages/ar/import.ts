import type { TranslationOf } from "../../index";
import type { importPage as en } from "../en/import";

export const importPage: TranslationOf<typeof en> = {
  "import.aiModelWasAskedAbout":
    "سُئل نموذج الذكاء الاصطناعي عن {v0} عمود واقترح {v1} ربط؛ راجعها أعلاه.",
  "import.aiSuggestion": "اقتراح الذكاء الاصطناعي",
  "import.askingAiModelAboutUnmapped": "جارٍ سؤال نموذج الذكاء الاصطناعي عن الأعمدة غير المربوطة…",
  "import.blankRowsSkipped": "تُخطي {v0} صف فارغ",
  "import.checkingEveryRow": "جارٍ فحص كل صف…",
  "import.column": "العمود",
  "import.couldNotGetSuggestion": "تعذّر الحصول على اقتراح: {v0}",
  "import.couldNotPreview": "تعذّرت المعاينة: {v0}",
  "import.couldNotReadFile": "تعذّرت قراءة الملف: {v0}",
  "import.createdAlreadyImportedFromFile":
    "أُنشئ {v0}، واستُورد {v1} من هذا الملف سابقًا، ورُفض {v2}{v3}.",
  "import.createRecordS": "إنشاء {v0} سجل",
  "import.deploymentDoesNotServeImport":
    "هذا النشر لا يقدّم الاستيراد (تحتاج الواجهة البرمجية --record-import).",
  "import.doNotImport": "لا تستورد",
  "import.downloadErrorReport": "تنزيل تقرير الأخطاء",
  "import.file": "الملف",
  "import.ignoredProposalSNamedNo":
    "تُجوهل {v0} اقتراح لم يحدد حقلًا يمكنك استيراده أو حدد عمودًا لم يُسأل عنه.",
  "import.iHaveCheckedMappingPreview": "{input}راجعتُ الربط والمعاينة",
  "import.importing": "جارٍ الاستيراد…",
  "import.mapColumnsFields": "ربط الأعمدة بالحقول",
  "import.matched": "طوبق حسب",
  "import.of": "{v0} من {v1}",
  "import.problem": "المشكلة",
  "import.problems": "{v0} بها مشكلات",
  "import.readFile": "قراءة الملف",
  "import.readingFile": "جارٍ قراءة الملف…",
  "import.ready": "{v0} جاهز",
  "import.records": "السجلات",
  "import.required": " (إلزامي)",
  "import.row": "الصف",
  "import.rows": "{v0} صف",
  "import.rowsProblemsSkippedFixThem":
    "تُتخطى الصفوف التي بها مشكلات؛ أصلحها واستورد الملف مرة أخرى.",
  "import.sensitive": " · حسّاس",
  "import.showingFirst200RowsProblems": "تُعرض أول 200 صف بها مشكلات؛ والتقرير يتضمنها جميعًا.",
  "import.stop": "إيقاف",
  "import.stoppedRowsAlreadyCreatedStay": " — توقف؛ وتبقى الصفوف التي أُنشئت",
  "import.suggestRestAi": "اقترح البقية بالذكاء الاصطناعي",
  "import.valuesColumnSWereNot":
    "لم تُرسل قيم {v0} عمود إلى النموذج، بل عناوينها فقط، لأنها قد تحتوي بيانات حساسة والنموذج غير مستضاف على هذا النشر.",
  "import.valueShape": "شكل القيمة",
  "import.valuesLookLike": "القيم تبدو مثل",
  "import.chooseWhatYouImporting":
    "اختر ما تستورده وملفًا: CSV (مفصولًا بفواصل وفيه صف عناوين)، أو JSON Lines (كائن واحد في كل سطر، ومفاتيحه هي الأعمدة)، أو مصنف Excel (‎.xlsx، والصف الأول من الورقة هو صف العناوين؛ وتُقرأ الصيغ بالقيم التي حسبها البرنامج آخر مرة). لا يُنشأ شيء حتى تطّلع على المعاينة وتعتمدها، ثم تُنشئ أنت كل سجل تمامًا كما لو أدخلته يدويًا.",
  "import.loadRecordsFromFile": "تحميل السجلات من ملف CSV أو JSON Lines أو Excel",
  "import.fileKindNotRead":
    "لا يُقرأ هذا النوع من الملفات: اختر ملف ‎.csv أو ‎.jsonl أو ‎.xlsx (ويجب حفظ مصنف ‎.xls القديم بصيغة ‎.xlsx أولًا).",
  "import.fileSummary": "{fileName}: {v0} بايت",
  "import.sheet": "الورقة",
  "import.sheetHidden": "{v0} (مخفية)",
  "import.readingSheet": "جارٍ قراءة الورقة…",
};
