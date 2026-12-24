import type { TranslationOf } from "../../index";
import type { displayPreferences as en } from "../en/displayPreferences";

export const displayPreferences: TranslationOf<typeof en> = {
  "displayPreferences.title": "اللغة والأرقام",
  "displayPreferences.storedInBrowser":
    "يُحفظ هذا الاختيار في هذا المتصفح، فيمكنك تحديده قبل تسجيل الدخول واختيار غيره على جهاز آخر.",
  "displayPreferences.language": "اللغة",
  "displayPreferences.digits": "الأرقام",
  "displayPreferences.digitsLatin": "غربية ({sample})",
  "displayPreferences.digitsArabicIndic": "هندية عربية ({sample})",
};
