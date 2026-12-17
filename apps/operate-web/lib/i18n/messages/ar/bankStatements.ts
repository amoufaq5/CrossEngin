import type { TranslationOf } from "../../index";
import type { bankStatements as en } from "../en/bankStatements";

export const bankStatements: TranslationOf<typeof en> = {
  "bankStatements.camt053Iso20022Xml": "CAMT.053 (ISO 20022 XML)",
  "bankStatements.csvDateAmountDescription": "CSV (التاريخ، المبلغ، الوصف…)",
  "bankStatements.mt940SwiftText": "MT940 (نص SWIFT)",
  "bankStatements.netBankFee": "صافٍ بعد رسوم البنك",
  "bankStatements.partPayment": "دفعة جزئية",
  "bankStatements.split": "تجزئة",
};
