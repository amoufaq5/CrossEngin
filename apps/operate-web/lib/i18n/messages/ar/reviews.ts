import type { TranslationOf } from "../../index";
import type { reviews as en } from "../en/reviews";

export const reviews: TranslationOf<typeof en> = {
  "reviews.notRecorded": "غير مسجّل",
  "reviews.proposalHasAlreadyBeenReviewed":
    "تمت مراجعة هذا المقترح مسبقًا، والقرار الحالي معروض أدناه.",
  "reviews.proposalNoLongerExists": "هذا المقترح لم يعد موجودًا.",
};
