export const einvoicePanel = {
  "einvoicePanel.title": "E-invoice",
  "einvoicePanel.authoritySa": "ZATCA (Saudi Arabia)",
  "einvoicePanel.authorityAe": "UAE (PINT AE)",
  "einvoicePanel.authorityEg": "ETA (Egypt)",
  "einvoicePanel.unitLine": "{authority} · unit {unit} · {environment}",
  "einvoicePanel.issueAndSend": "Issue e-invoice and send",
  "einvoicePanel.issue": "Issue e-invoice",
  "einvoicePanel.retry": "Retry",
  "einvoicePanel.notYetSa":
    "Not e-invoiced yet. A buyer with a VAT number gets a standard invoice, cleared by ZATCA before it is sent; one without gets a simplified invoice, reported within 24 hours.",
  "einvoicePanel.notYetAe":
    "Not e-invoiced yet. The invoice is sent to your accredited service provider for delivery over Peppol.",
  "einvoicePanel.earlierRejected": {
    one: "Earlier rejected issues ({count})",
    other: "Earlier rejected issues ({count})",
  },
  "einvoicePanel.uuid": "UUID",
  "einvoicePanel.counter": "Counter (ICV)",
  "einvoicePanel.invoiceHash": "Invoice hash",
  "einvoicePanel.reportBy": "Report by",
  "einvoicePanel.attempts": "Attempts",
  "einvoicePanel.downloadSubmitted": "Download submitted XML",
  "einvoicePanel.downloadCleared": "Download cleared XML",
  "einvoicePanel.qrLabel": "ZATCA QR code",
  "einvoicePanel.notYetEg":
    "Not e-invoiced yet. The document is signed with your e-seal and submitted to ETA; the invoice is sent once ETA reports it valid.",
  "einvoicePanel.etaUuid": "ETA UUID",
  "einvoicePanel.etaLongId": "ETA long ID",
  "einvoicePanel.openOnPortal": "Open on ETA's portal",
  "einvoicePanel.downloadSubmittedJson": "Download submitted document (JSON)",
  "einvoicePanel.cancelAtEta": "Cancel at ETA",
  "einvoicePanel.cancelReason": "Reason for cancelling",
  "einvoicePanel.cancelReasonPlaceholder": "For example: Wrong buyer details",
  "einvoicePanel.cancelConfirm": "Cancel the document and void the invoice",
  "einvoicePanel.cancelKeep": "Keep it",
  "einvoicePanel.cancelledNotVoided":
    "Cancelled at ETA, but the invoice was not voided ({refusal}). Void it, or issue it again.",
} as const;
