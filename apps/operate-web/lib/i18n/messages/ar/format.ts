import type { TranslationOf } from "../../index";
import type { format as en } from "../en/format";

export const format: TranslationOf<typeof en> = {
  "format.justNow": "الآن",
  "format.ageMinutes": "{count} د",
  "format.ageHours": "{count} س",
  "format.ageDays": "{count} ي",
  "format.ageWeeks": "{count} أ",
};
