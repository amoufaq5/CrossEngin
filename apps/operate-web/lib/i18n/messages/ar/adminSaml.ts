import type { TranslationOf } from "../../index";
import type { adminSaml as en } from "../en/adminSaml";

export const adminSaml: TranslationOf<typeof en> = {
  "adminSaml.title": "الدخول عبر SAML",
  "adminSaml.subtitle": "اسمح لأفراد مساحة العمل هذه بتسجيل الدخول عبر مزوّد الهوية الخاص بك",
  "adminSaml.notServed":
    "الدخول عبر SAML غير مفعّل في هذا النشر، أو أن دورك لا يسمح بإعداده. أبلغ مشغّل المنصة.",
  "adminSaml.intro":
    "يشهد مزوّد الهوية بهوية الشخص؛ ولا يُنشأ أي حساب عند تسجيل الدخول. يجب أن يكون الشخص عضوًا في مساحة العمل هذه بالفعل، وأن يكون عنوانه ضمن أحد النطاقات التي تسمح بها. ومن يتحكم في مزوّد الهوية الذي تعدّه يستطيع الدخول باسم أي عضو يشهد له.",
  "adminSaml.spHeading": "أعطِ هذه القيم لمزوّد الهوية",
  "adminSaml.spEntityId": "معرّف كيان مزوّد الخدمة",
  "adminSaml.spAcsUrl": "عنوان خدمة استهلاك التأكيدات (ACS)، بطريقة HTTP-POST",
  "adminSaml.spMetadataUrl": "عنوان البيانات الوصفية لمزوّد الخدمة",
  "adminSaml.spNote":
    "اطلب من مزوّد الهوية توقيع التأكيد بخوارزمية RSA-SHA256 وإرسال NameID دائم أو بريد إلكتروني. وبعد أن تصبح لمساحة العمل هذه مفاتيح مزوّد الخدمة، يمكن لمزوّد الهوية تشفير التأكيد بشهادة التشفير الموجودة في البيانات الوصفية، وإرسال رسائل تسجيل الخروج إلى عنوان تسجيل الخروج؛ استورد البيانات الوصفية من جديد بعد إنشاء المفاتيح أو تدويرها.",
  "adminSaml.spSloUrl": "عنوان خدمة تسجيل الخروج الموحّد (SLO)، بطريقة HTTP-Redirect",
  "adminSaml.idpSloUrl": "عنوان تسجيل الخروج لدى مزوّد الهوية (HTTP-Redirect)",
  "adminSaml.sloUrlHint":
    "اختياري. اتركه فارغًا لاستخدام العنوان الموجود في البيانات الوصفية. لا يصل تسجيل الخروج إلى مزوّد الهوية إلا إذا عُيّن هذا العنوان وكانت لمساحة العمل مفاتيح.",
  "adminSaml.encryptionRequired": "التأكيدات المشفّرة مطلوبة",
  "adminSaml.encryptionOptional": "التأكيدات المشفّرة مقبولة وغير مطلوبة",
  "adminSaml.requireEncryptionCheckbox": "رفض أي تأكيد غير مشفّر",
  "adminSaml.requireEncryptionNeedsKeys": "أنشئ مفاتيح مزوّد الخدمة أولًا.",
  "adminSaml.keysHeading": "مفاتيح مزوّد الخدمة",
  "adminSaml.keysIntro":
    "مفتاح توقيع لرسائل تسجيل الخروج، ومفتاح تشفير يشفّر به مزوّد الهوية التأكيدات. يُنشآن ويُحفظان مختومين على الخادم، ولا تُعرض ولا تُنشر في البيانات الوصفية إلا شهادتاهما.",
  "adminSaml.keysNone":
    "لا توجد مفاتيح بعد. ومن دونها لا يمكن تشفير التأكيدات، ويبقى تسجيل الخروج داخل هذا التطبيق.",
  "adminSaml.keySigning": "التوقيع",
  "adminSaml.keyEncryption": "التشفير",
  "adminSaml.keyPreviousEncryption": "التشفير السابق",
  "adminSaml.previousNote":
    "ما زال مفتاح التشفير السابق يفك تشفير التأكيدات، فيستمر مزوّد الهوية في العمل حتى يستورد البيانات الوصفية الجديدة. أوقفه بعد ذلك.",
  "adminSaml.generateKeys": "إنشاء المفاتيح",
  "adminSaml.rotateKeys": "تدوير المفاتيح",
  "adminSaml.rotateConfirm":
    "هل تريد تدوير المفاتيح؟ يجب أن يستورد مزوّد الهوية البيانات الوصفية الجديدة. يبقى مفتاح التشفير القديم صالحًا حتى توقفه، أما مفتاح التوقيع القديم فيتوقف فورًا.",
  "adminSaml.retirePrevious": "إيقاف مفتاح التشفير السابق",
  "adminSaml.retireConfirm": "هل تريد إيقاف مفتاح التشفير السابق؟ ستُرفض التأكيدات المشفّرة به.",
  "adminSaml.keysGenerated": "أُنشئت المفاتيح. أعطِ مزوّد الهوية البيانات الوصفية من جديد.",
  "adminSaml.keysRotated": "دُوّرت المفاتيح. أعطِ مزوّد الهوية البيانات الوصفية من جديد.",
  "adminSaml.previousRetired": "أُوقف مفتاح التشفير السابق.",
  "adminSaml.currentHeading": "مزوّد الهوية الحالي",
  "adminSaml.none": "لم يُعدّ أي مزوّد هوية بعد.",
  "adminSaml.idpEntityId": "معرّف كيان مزوّد الهوية",
  "adminSaml.ssoUrl": "عنوان الدخول الموحّد (HTTP-Redirect)",
  "adminSaml.certificates": "شهادات التوقيع",
  "adminSaml.certificateLine": "SHA-256 {fingerprint}، صالحة حتى {until}",
  "adminSaml.certificateUnusable": "غير صالحة للاستخدام: {reason}",
  "adminSaml.allowedDomains": "نطاقات البريد الإلكتروني المسموح بها",
  "adminSaml.enabled": "تسجيل الدخول مفعّل",
  "adminSaml.disabled": "تسجيل الدخول معطّل",
  "adminSaml.updated": "آخر تغيير {when}",
  "adminSaml.formHeading": "الإعداد",
  "adminSaml.useMetadata": "الصق البيانات الوصفية لمزوّد الهوية",
  "adminSaml.useManual": "أدخل التفاصيل يدويًا",
  "adminSaml.metadataXml": "البيانات الوصفية لمزوّد الهوية (XML)",
  "adminSaml.certificatePem": "شهادة التوقيع (PEM أو base64)",
  "adminSaml.domainsHint": "مفصولة بفواصل، بأحرف صغيرة، مثل example.com, example.org",
  "adminSaml.enableCheckbox": "السماح بتسجيل الدخول عبر مزوّد الهوية هذا",
  "adminSaml.save": "حفظ",
  "adminSaml.saving": "جارٍ الحفظ…",
  "adminSaml.saved": "تم الحفظ.",
  "adminSaml.remove": "إزالة مزوّد الهوية",
  "adminSaml.removeConfirm":
    "هل تريد إزالة مزوّد الهوية؟ لن يتمكن الأشخاص بعد ذلك من تسجيل الدخول عبره.",
  "adminSaml.removed": "تمت الإزالة.",
};
