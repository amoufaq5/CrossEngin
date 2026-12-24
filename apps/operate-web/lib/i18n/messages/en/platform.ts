export const platform = {
  "platform.accountsPlaceFinanceSettingsCould":
    "{inPlace} accounts are in place; the finance settings could not be written ({v0}).",
  "platform.accountsPlaceWorkspaceSStored":
    "{inPlace} accounts are in place; this workspace's stored settings are unreadable — its admin replaces them in Settings, signed in to the workspace, then Create starter chart of accounts is run again.",
  "platform.accountsWereCreatedThenNo":
    "{length} accounts were created, then no finance setting was written",
  "platform.accountWasRemovedWhileChart":
    "the account {code} was removed while the chart was being created",
  "platform.active": "Active",
  "platform.archived": "Archived",
  "platform.chartOnlyPartlyPlaceAccounts":
    "The chart is only partly in place ({inPlace} accounts).",
  "platform.couldNotLoadTenants": "Could not load tenants: {error}",
  "platform.createdAlreadyPresentRefusedFinance":
    "{length} created · {length2} already present · {length3} refused · {length4} finance settings filled",
  "platform.existingAccountArchived": "the existing account {code} is archived",
  "platform.existingAccountDifferentTypeThan":
    "the existing account {code} is of a different type than the chart's",
  "platform.existingAccountNotPostable": "the existing account {code} is not postable",
  "platform.ledgerAccountsPlaceFinanceSettings":
    "{inPlace} ledger accounts in place, finance settings set.",
  "platform.ledgerAccountsPlaceSomeFinance":
    "{inPlace} ledger accounts in place; some finance settings need a choice.",
  "platform.ledgerAccountsPlaceWhetherEvery":
    "{inPlace} ledger accounts in place; whether every finance setting names an existing account could not be checked.",
  "platform.moreThan1000Accounts":
    "{v0}: more than 1,000 accounts carry the chart's codes — duplicates; remove them first.",
  "platform.moreThanOneAccountCarries": "more than one account carries code {code}",
  "platform.namesAccountWhichDoesNot": "{key} names account {code}, which does not exist.",
  "platform.noAccountWasCreatedEvery":
    "No account was created: every account in the chart was refused.",
  "platform.noTenants": "No tenants{v0}.",
  "platform.nothingWasCreatedDeploymentDoes":
    "Nothing was created: this deployment does not serve ledger accounts.",
  "platform.nothingWasWritten": "Nothing was written",
  "platform.refused": "Refused: {v0}.",
  "platform.roleDeploymentWritesChartJob":
    "The role this deployment writes the chart as (--job-actor-role) may not create LedgerAccount; an operator fixes that flag.",
  "platform.status": ' with status "{status}"',
  "platform.suspended": "Suspended",
  "platform.taxRemittancePostingNotAvailable":
    "Tax remittance posting is not available on this deployment.",
  "platform.taxRemittancePostingWasAlready":
    "Tax remittance posting was already chosen and was left as it is.",
  "platform.taxRemittancePostingWasLeft":
    "Tax remittance posting was left unchanged: this is not a new workspace, so its admin chooses it in Settings.",
  "platform.taxRemittancePostingWasLeft2":
    "Tax remittance posting was left unchanged: a return is already filed or paid outside a posting, so its remittance may have been journalled by hand.",
  "platform.taxRemittancePostingWasLeft3":
    "Tax remittance posting was left unchanged: the workspace has no default currency.",
  "platform.taxReturnsNowPostTheir": "Tax returns now post their remittance when marked paid.",
  "platform.tenantManagementSuperAdmin": "Tenant management · super-admin",
  "platform.totalTenants": "Total tenants",
  "platform.untilThenSecondRunGives":
    "{forbiddenCause} Until then a second run gives the same answer.",
  "platform.whetherEveryFinanceSettingNames":
    "Whether every finance setting names an existing account could not be checked.",
} as const;
