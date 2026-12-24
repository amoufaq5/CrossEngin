export const unusualEntries = {
  "unusualEntries.aiCallCouldNotRecorded":
    "The AI call could not be recorded in the audit log, so its summary was not shown. Try again later.",
  "unusualEntries.billsPaidMoreThanDue": "Bills paid more than is due",
  "unusualEntries.checkedRecordS": "Checked {v0} record(s); {v1}.",
  "unusualEntries.fieldNeeds": "a field it needs",
  "unusualEntries.fieldS": " field(s) {v0}",
  "unusualEntries.invoicesCreditedMoreThanTheir": "Invoices credited more than their total",
  "unusualEntries.invoicesPaidMoreThanDue": "Invoices paid more than is due",
  "unusualEntries.likelyDuplicateBills": "Likely duplicate bills",
  "unusualEntries.manualJournalsLargeRoundAmounts": "Manual journals with large round amounts",
  "unusualEntries.manualJournalsPostedOutHours": "Manual journals posted out of hours",
  "unusualEntries.noAiProviderConfiguredDeployment":
    "No AI provider is configured on this deployment, so no summary can be written.",
  "unusualEntries.notApplicableWorkspaceHasNo": "Not applicable: this workspace has no {v0}{v1}.",
  "unusualEntries.nothingFlagged": "nothing flagged",
  "unusualEntries.notRunCouldNotRead":
    "Not run: {v0} could not be read. The cause is in the server log under this request.",
  "unusualEntries.notRunWorkspaceSettingsCould":
    "Not run: the workspace settings could not be read, so posting hours cannot be placed in a timezone.",
  "unusualEntries.notRunWorkspaceTimezoneSettings":
    "Not run: the workspace timezone in Settings is not one the server recognises, so posting hours cannot be read.",
  "unusualEntries.notRunYourRole": "Not run for your role.",
  "unusualEntries.notRunYourRoleCannot":
    "Not run: your role cannot list {v0}, so this rule was not run on your behalf.",
  "unusualEntries.notRunYourRoleCannot2": "Not run: your role cannot read {v0}.",
  "unusualEntries.recordSet": "a record set",
  "unusualEntries.recordsReads": "the records it reads",
  "unusualEntries.thereTooManyFindingsSummarise":
    "There are too many findings to summarise within the AI cost limit for one request.",
  "unusualEntries.workspaceSDataResidencyProfile":
    "This workspace's data-residency profile does not allow the configured AI provider.",
  "unusualEntries.workspaceSMonthlyAiBudget": "This workspace's monthly AI budget is spent.",
  "unusualEntries.recordsWord": "records",
  "unusualEntries.nFlagged": "{count} flagged",
} as const;
