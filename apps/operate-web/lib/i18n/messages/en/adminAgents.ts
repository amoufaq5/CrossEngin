export const adminAgents = {
  "adminAgents.agent": "Agent",
  "adminAgents.agentSignsItsOwnToken":
    "An agent signs in with its own token and can only use roles you hold. It reads what its roles allow. Creating or updating a record needs a person unless you allow that record type below. Deleting, approving, posting, sending and paying always need a person, and every other part of the system is closed to agents. Everything an agent does is recorded under its name.",
  "adminAgents.automatedWorkersEachItsOwn":
    "Automated workers, each with its own identity and limits",
  "adminAgents.checkNumbersTheyOutsideLimits":
    "Check the numbers: they are outside the limits above.",
  "adminAgents.chosenRolesCannotCreateUpdate":
    "The chosen roles cannot create or update any record type.",
  "adminAgents.copyTokenNowShownOnly": "Copy this token now — it is shown only once",
  "adminAgents.createAgent": "Create agent",
  "adminAgents.deploymentDoesNotRunAgents":
    " This deployment does not run agents on a schedule, so a schedule is saved but only Run now starts a run.",
  "adminAgents.everyMinutes": "Every (minutes)",
  "adminAgents.exampleLookBillsDraftAdd":
    "For example: look at bills in draft and add the missing due dates from the vendor's payment terms.",
  "adminAgents.giveAutomatedWorkerHeaderCannot":
    "Give it to the automated worker as the {code} header. It cannot be read back; if it is lost, rotate it.",
  "adminAgents.hideTask": "Hide task",
  "adminAgents.iHaveStored": "I have stored it",
  "adminAgents.mainRole": "Main role",
  "adminAgents.mayDoWithoutPersonS": "May do without a person's approval",
  "adminAgents.monthlyAiBudgetUsd": "Monthly AI budget (USD)",
  "adminAgents.newAgent": "New agent",
  "adminAgents.newToken": "New token",
  "adminAgents.noAgentsYet": "No agents yet.",
  "adminAgents.noneEveryWriteNeedsPerson": "None — every write needs a person",
  "adminAgents.noRunsYet": "No runs yet.",
  "adminAgents.onlyWhenRun": "Only when run",
  "adminAgents.operationsItsOwnNeedPerson":
    "{automatic} operations on its own, {approval} need a person",
  "adminAgents.readsAlwaysAllowedAnythingYou":
    "Reads are always allowed. Anything you leave unticked needs a person. Deleting, approving, posting, sending and paying always need a person, and no setting changes that.",
  "adminAgents.recentRuns": "Recent runs",
  "adminAgents.recordType": "Record type",
  "adminAgents.reviewRequests": "Review requests",
  "adminAgents.revokeCannotUndone": "Revoke {name}? This cannot be undone.",
  "adminAgents.runNow": "Run now",
  "adminAgents.scheduled": "Scheduled",
  "adminAgents.shortestScheduleEveryMinutesLeave":
    "The shortest schedule is every {min} minutes; leave it empty to run only when you press Run now. Steps are {min2} to {max}. The budget counts this agent's own model calls in the calendar month, and a run stops before a step that could pass it.{v0}",
  "adminAgents.stepsPerRun": "Steps per run",
  "adminAgents.stepsWrittenSentApproval":
    "{v0} · {v1} · {steps} steps · {writes} written · {proposals} sent for approval · ${v2}",
  "adminAgents.taskRuns": "Task and runs",
  "adminAgents.update": "Update",
  "adminAgents.whatMayDo": "What it may do",
  "adminAgents.whatOptional": "What it is for (optional)",
  "adminAgents.whatShouldDo": "What it should do",
  "adminAgents.withoutApproval": "Without approval",
  "adminAgents.xApiKey": "x-api-key",
  "adminAgents.youHoldNoRoleWorkspace":
    "You hold no role this workspace declares, so you cannot give an agent any role.",
} as const;
