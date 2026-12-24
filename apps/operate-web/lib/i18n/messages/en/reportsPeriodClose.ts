export const reportsPeriodClose = {
  "reportsPeriodClose.action": "Action",
  "reportsPeriodClose.balanced": "✓ balanced",
  "reportsPeriodClose.balanceNotDetermined": "balance not determined",
  "reportsPeriodClose.closeFiscalPeriodReviewIts":
    "Close a fiscal period and review its FX revaluation entry",
  "reportsPeriodClose.closePeriod": "Close period",
  "reportsPeriodClose.closePostsUnrealizedFxRevaluation":
    "Close {name}? This posts the unrealized FX revaluation entry and cannot be undone here.",
  "reportsPeriodClose.couldNotClose": "Could not close {name}: {v0}",
  "reportsPeriodClose.couldNotLoadFiscalPeriods": "Could not load the fiscal periods: {v0}",
  "reportsPeriodClose.credit": "Credit",
  "reportsPeriodClose.debit": "Debit",
  "reportsPeriodClose.entryHasMoreLinesThan":
    "This entry has more lines than this screen reads. The totals below are over the {length} lines shown and say nothing about the rest, so the balance is not asserted from them — open the entry in the journal to see it whole.",
  "reportsPeriodClose.fiscalPeriods": "Fiscal periods",
  "reportsPeriodClose.fxRevaluation": "FX revaluation — {name}",
  "reportsPeriodClose.loadingEntry": "Loading entry…",
  "reportsPeriodClose.loadingPeriods": "Loading periods…",
  "reportsPeriodClose.noFiscalPeriodsDefined": "No fiscal periods defined.",
  "reportsPeriodClose.noFxRevaluationWasPosted":
    "No FX revaluation was posted for this period (no open foreign-currency exposure at close).",
  "reportsPeriodClose.period": "Period",
  "reportsPeriodClose.periodSFxRevaluationEntry":
    "This period's FX revaluation entry could not be read, so nothing is shown about it: {error}",
  "reportsPeriodClose.range": "Range",
  "reportsPeriodClose.revalues": "revalues {currency}",
  "reportsPeriodClose.selectPeriodViewItsFx": "Select a period to view its FX revaluation entry.",
  "reportsPeriodClose.tenantHasMoreFiscalPeriods":
    "This tenant has more fiscal periods than this screen reads ({length} were read), so some periods are missing from the list below.",
  "reportsPeriodClose.totals": "Totals {v0}",
  "reportsPeriodClose.unbalanced": "⚠ unbalanced",
  "reportsPeriodClose.viewEntry": "View entry",
  "reportsPeriodClose.youDonTHaveAccess":
    "You don't have access to the fiscal calendar. Contact an administrator if you need it.",
} as const;
