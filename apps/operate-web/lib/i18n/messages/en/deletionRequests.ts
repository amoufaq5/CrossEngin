export const deletionRequests = {
  "deletionRequests.acceptNeverCommitted":
    "I have looked at this request and accept that the deletion never ran, so it may be marked rejected.",
  "deletionRequests.actOnRequest": "Act on this request",
  "deletionRequests.allStandings": "Every deadline standing",
  "deletionRequests.auditClean": "Every completed request still has a proof that stands up.",
  "deletionRequests.auditFinding": "Request {id}: its proof {proof} no longer stands up.",
  "deletionRequests.auditHelp":
    "Checks every completed request against its stored proof of deletion. A finding is recorded and raised as an incident; running the audit again does not raise a second one.",
  "deletionRequests.auditTitle": "Audit of completed requests",
  "deletionRequests.chooseWorkspace": "Choose a workspace…",
  "deletionRequests.deadline": "Deadline {at}",
  "deletionRequests.extend": "Extend the deadline",
  "deletionRequests.extendHelp":
    "Article 12(3) allows one extension, of up to two further months, when a request is complex. The data subject must be told why.",
  "deletionRequests.extendTitle": "Extend",
  "deletionRequests.extendedNotice": "The deadline of request {id} is now {at}.",
  "deletionRequests.extendedOnce": "Already extended once",
  "deletionRequests.extending": "Extending…",
  "deletionRequests.extensionReason": "Why it needs longer",
  "deletionRequests.fourEyesVerify":
    "You submitted this request, so a different person must verify it.",
  "deletionRequests.hideActions": "Hide",
  "deletionRequests.lastAttemptRefused": "Last attempt refused",
  "deletionRequests.latestAllowed": "The latest day the law allows: {day}",
  "deletionRequests.loadStranded": "Load stranded requests",
  "deletionRequests.lookupHelp":
    "A request that is no longer waiting (completed or rejected) is not in the list above; open it by its id.",
  "deletionRequests.lookupPlaceholder": "dreq_…",
  "deletionRequests.lookupTitle": "Open a request by its id",
  "deletionRequests.newDeadline": "New deadline",
  "deletionRequests.noId": "(no id)",
  "deletionRequests.noMovesFromStatus":
    "Nothing can be done to a request in this status from here.",
  "deletionRequests.noPending": "No request is waiting.",
  "deletionRequests.noStranded": "No request is stranded.",
  "deletionRequests.notes": "How the request arrived (optional)",
  "deletionRequests.notesHelp":
    "You are recorded as the submitter. Say here how the data subject asked, for example by email to the privacy address.",
  "deletionRequests.open": "Open",
  "deletionRequests.pendingHelp":
    "Every request still waiting for an answer, nearest deadline first. A deadline within {days} days is shown as approaching.",
  "deletionRequests.pendingIncomplete":
    "The list was cut at its limit; more requests are waiting than are shown.",
  "deletionRequests.pendingTitle": "Waiting for an answer",
  "deletionRequests.proof": "Proof of deletion",
  "deletionRequests.reason": "Reason",
  "deletionRequests.reconcile": "Reconcile",
  "deletionRequests.reconcileNeedsOperator":
    "Request {id} was assessed as “{verdict}” and nothing was changed; it needs a decision.",
  "deletionRequests.reconciledNotice": "Request {id} was resolved as “{verdict}”.",
  "deletionRequests.refresh": "Refresh",
  "deletionRequests.refusalWithheld":
    "The stored reason is not in the expected form, so it is not shown.",
  "deletionRequests.reject": "Reject",
  "deletionRequests.rejectHelp":
    "Rejecting ends the request; if the workspace was made read-only for it, it is restored.",
  "deletionRequests.rejectTitle": "Reject",
  "deletionRequests.rejectedNotice": "Request {id} was rejected.",
  "deletionRequests.rejecting": "Rejecting…",
  "deletionRequests.releasedTimes": { one: "handed back once", other: "handed back {count} times" },
  "deletionRequests.retryNotBefore": "Next attempt no earlier than",
  "deletionRequests.runAudit": "Run the audit",
  "deletionRequests.runsNoEarlierThan": "Runs no earlier than",
  "deletionRequests.standing": "Deadline standing",
  "deletionRequests.strandedHelp":
    "Requests a failed run left in progress, each with what the evidence says. Reconciling applies a conclusive verdict; a request whose deletion left no evidence is marked rejected only when you accept that.",
  "deletionRequests.strandedTitle": "Stranded requests",
  "deletionRequests.subject": "Data subject",
  "deletionRequests.subjectHelp": "Who the request is about, as they identified themselves.",
  "deletionRequests.submit": "Submit the request",
  "deletionRequests.submitHelp":
    "Records a request to erase a workspace's data under Article 17. Nothing is deleted until a different person verifies it and the waiting period has passed.",
  "deletionRequests.submitTitle": "Submit a deletion request",
  "deletionRequests.submitted": "Submitted",
  "deletionRequests.submittedNotice": "Request {id} was submitted. Its deadline is {at}.",
  "deletionRequests.submitting": "Submitting…",
  "deletionRequests.subtitle": "Requests to erase a workspace's data under GDPR Article 17",
  "deletionRequests.tenantNotReadOnly":
    "The workspace could not be made read-only; it can still change data that is about to be deleted.",
  "deletionRequests.tenantNotRestored":
    "The workspace could not be restored; tell a platform operator.",
  "deletionRequests.unreadableRows": {
    one: "{count} request could not be read: {ids}. It was not dropped from the count.",
    other: "{count} requests could not be read: {ids}. They were not dropped from the count.",
  },
  "deletionRequests.verdict": "Evidence: {verdict}",
  "deletionRequests.verificationMethod": "How the data subject's identity was checked",
  "deletionRequests.verified": "Verified",
  "deletionRequests.verifiedNotice":
    "Request {id} was verified. It will run once the waiting period has passed.",
  "deletionRequests.verify": "Verify",
  "deletionRequests.verifyHelp":
    "Verifying attests that the data subject's identity was checked. The person who submitted the request cannot verify it.",
  "deletionRequests.verifyTitle": "Verify",
  "deletionRequests.verifying": "Verifying…",
  "deletionRequests.workspace": "Workspace",
  "deletionRequests.workspaceIdPlaceholder": "The workspace's id",
  "deletionRequests.youSubmittedThis":
    "You submitted this request; somebody else has to verify it.",
} as const;
