import type { TranslationOf } from "../../index";
import type { revisionNotice as en } from "../en/revisionNotice";

export const revisionNotice: TranslationOf<typeof en> = {
  "revisionNotice.revisesProposalNoLongerAvailable":
    "يعدّل مقترحًا لم يعد متاحًا، لذا لا يمكن عرض ما غيّره.",
  "revisionNotice.revisesRemovesNothingFrom": "يعدّل {span} ولا يحذف منه شيئًا.",
  "revisionNotice.revisesRemovesRenamesDeclares": {
    one: "يعدّل {baseName}، ويحذف أو يعيد تسمية عنصر واحد مما يعرّفه:",
    two: "يعدّل {baseName}، ويحذف أو يعيد تسمية عنصرين مما يعرّفه:",
    few: "يعدّل {baseName}، ويحذف أو يعيد تسمية {count} عناصر مما يعرّفه:",
    other: "يعدّل {baseName}، ويحذف أو يعيد تسمية {count} عنصر مما يعرّفه:",
  },
  "revisionNotice.revisesTwoCouldNotCompared":
    "يعدّل {span}. تعذّرت مقارنة الاثنين، فلا يُعرف إن كان قد حُذف شيء.",
};
