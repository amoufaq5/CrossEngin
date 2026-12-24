import type { TranslationOf } from "../../index";
import type { inbox as en } from "../en/inbox";

export const inbox: TranslationOf<typeof en> = {
  "inbox.ageUnknown": "العمر غير معروف",
  "inbox.applied": "{singular} «{label}»: طُبّق {transition}.",
  "inbox.itemPending": {
    one: "عنصر واحد معلّق",
    two: "عنصران معلّقان",
    few: "{count} عناصر معلّقة",
    other: "{count} عنصر معلّق",
    many: "{count} عنصرًا معلّقًا",
  },
  "inbox.itemsAwaitingActionAcrossAll": "عناصر بانتظار إجراء {v0} في جميع الإدارات",
  "inbox.itemsAwaitingYourActionAcross": "عناصر بانتظار إجرائك في جميع الإدارات",
  "inbox.myInbox": "صندوقي",
  "inbox.youReAllCaughtUp": "🎉 لا شيء بانتظارك الآن، أنجزت كل شيء.",
};
