export const moduleBilling = {
  "moduleBilling.countedWithErpCore":
    "It is counted on the same users as ERP Core, so it moves band with ERP Core.",
  "moduleBilling.lineNamesNoPack":
    "This line names no industry pack yet, so no pack is switched on; ask your provider to name one. {band}",
  "moduleBilling.switchesOnPack": "Switches on the {pack} industry pack for this workspace. {band}",
  "moduleBilling.noBand": "No band",
  "moduleBilling.quotedPlan": "Quoted plan",
  "moduleBilling.upToUsers": { one: "Up to {count} user", other: "Up to {count} users" },
  "moduleBilling.billedYearly": "Billed yearly",
  "moduleBilling.billedMonthly": "Billed monthly",
  "moduleBilling.usersCountedElsewhere": "Users counted by that product",
  "moduleBilling.activeUsers": { one: "{count} active user", other: "{count} active users" },
  "moduleBilling.usersOfCap": "{count} of {cap} users",
  "moduleBilling.overTrialCap":
    "More users than the trial covers. Nobody is refused; the line moves to the right band when the trial converts.",
  "moduleBilling.overLargestBand":
    "More users than the largest listed band. Nobody is refused; ask for a quoted plan.",
  "moduleBilling.overBand":
    "More users than this band covers. The line moves up at once and the difference is invoiced; nobody is refused.",
  "moduleBilling.notActive": "not active",
  "moduleBilling.readOnlyUntil":
    "The subscription is {status}. The workspace is read-only until {until}; after that it is closed until the subscription is restored.",
  "moduleBilling.readOnlyEnded":
    "The subscription is {status} and the read-only period has ended. Restore the subscription to open the workspace again.",
  "moduleBilling.aiByok":
    "This workspace uses its own AI provider key, so there is no allowance and no AI charge.",
  "moduleBilling.aiUsed": "{used} of the {allowance} monthly allowance used",
  "moduleBilling.aiTrialStops": "{used}. During the trial AI stops at the allowance.",
  "moduleBilling.aiUsedSentence": "{used}.",
  "moduleBilling.aiOverage":
    "{used}. Use past the allowance is billed at cost plus {pct}%{ceiling}.{billed}",
  "moduleBilling.aiCeiling": ", up to {ceiling} in total this month",
  "moduleBilling.aiBilledSoFar": " {billed} has been billed so far.",
  "moduleBilling.nextTry": " Next try: {at}.",
  "moduleBilling.trialNotStarted": {
    one: "The trial has not started yet; the billing provider could not be reached ({count} attempt).{when}",
    other:
      "The trial has not started yet; the billing provider could not be reached ({count} attempts).{when}",
  },
} as const;
