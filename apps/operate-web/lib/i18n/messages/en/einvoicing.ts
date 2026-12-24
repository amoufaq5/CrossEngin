export const einvoicing = {
  "einvoicing.kindZatcaStandard": "ZATCA standard tax invoice (cleared)",
  "einvoicing.kindZatcaSimplified": "ZATCA simplified tax invoice (reported)",
  "einvoicing.kindPintAe": "UAE PINT AE e-invoice (via ASP)",
  "einvoicing.kindEta": "Egyptian e-document (ETA)",
  "einvoicing.status_pending": "pending",
  "einvoicing.status_cleared": "cleared",
  "einvoicing.status_reported": "reported",
  "einvoicing.status_accepted": "accepted",
  "einvoicing.status_rejected": "rejected",
  "einvoicing.status_submitted": "submitted",
  "einvoicing.status_valid": "valid",
  "einvoicing.status_cancelled": "cancelled",
  "einvoicing.clearedSentence":
    "ZATCA cleared this invoice. Give the buyer the cleared document (download below).",
  "einvoicing.reportedSentence": "Reported to ZATCA.",
  "einvoicing.acceptedSentence":
    "Accepted by the accredited service provider for delivery to the buyer.",
  "einvoicing.rejectedSentence":
    "Rejected by the tax authority. Read the messages, correct the invoice and issue it again; if it was already sent, issue a credit note and a new invoice.",
  "einvoicing.notClearedYet":
    "Not cleared yet: the invoice cannot be sent until ZATCA clears it. Issue again to retry.",
  "einvoicing.notClearedYetWithFailure":
    "Not cleared yet ({failure}): the invoice cannot be sent until ZATCA clears it. Issue again to retry.",
  "einvoicing.waitingAsp":
    "Waiting to be sent to the service provider; the scheduled job retries it.",
  "einvoicing.waitingAspWithFailure":
    "Waiting to be sent to the service provider (last attempt: {failure}); the scheduled job retries it.",
  "einvoicing.waitingZatca": "Waiting to be reported to ZATCA; the scheduled job retries it.",
  "einvoicing.waitingZatcaWithFailure":
    "Waiting to be reported to ZATCA (last attempt: {failure}); the scheduled job retries it.",
  "einvoicing.waitingEta": "Signed, waiting to be submitted to ETA; the scheduled job retries it.",
  "einvoicing.waitingEtaWithFailure":
    "Signed, waiting to be submitted to ETA (last attempt: {failure}); the scheduled job retries it.",
  "einvoicing.etaValidating":
    "Submitted to ETA, which is validating it. The invoice is sent once ETA reports it valid; the scheduled job checks.",
  "einvoicing.etaValidatingWithFailure":
    "Submitted to ETA, which is validating it (last check: {failure}). The scheduled job checks again.",
  "einvoicing.etaValidSentence":
    "ETA validated this document. The buyer can open it on ETA's portal with the link below.",
  "einvoicing.etaCancelledSentence":
    "Cancelled at ETA. The invoice can be issued again, or was voided.",
} as const;
