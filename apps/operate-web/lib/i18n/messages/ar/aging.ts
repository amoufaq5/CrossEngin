import type { TranslationOf } from "../../index";
import type { aging as en } from "../en/aging";

export const aging: TranslationOf<typeof en> = {
  "aging.notDateServerCanRead":
    "هذا ليس تاريخًا يستطيع الخادم قراءته. اختر تاريخًا من المنتقي أو «اليوم».",
  "aging.reportAgesTodaySOpen":
    "يحسب هذا التقرير أعمار المستندات المفتوحة اليوم مقابل كل الدفعات حتى تاريخه، لذا لا يستطيع بيان ما كان مفتوحًا في تاريخ سابق. اختر اليوم أو تاريخًا لاحقًا (بتاريخ الخادم بالتوقيت العالمي).",
};
