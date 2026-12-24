import type { TranslationOf } from "../../index";
import type { boundedRead as en } from "../en/boundedRead";

export const boundedRead: TranslationOf<typeof en> = {
  "boundedRead.oneMoreReads": "قراءة واحدة أو أكثر",
  "boundedRead.theseFiguresCoverOnlyPart":
    "هذه الأرقام تغطي جزءًا فقط من {unit}: بلغت {names} الحد الأقصى للقراءة في هذا النشر، لذا فكل إجمالي أدناه محسوب على الصفوف التي قُرئت وليس عليها جميعًا.",
};
