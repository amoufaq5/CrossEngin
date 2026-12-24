export const platformAccessRequests = {
  "platformAccessRequests.adminEmail": "Admin email {span}",
  "platformAccessRequests.approvalCouldNotRecordedSo":
    "The approval could not be recorded, so it was refused rather than performed unaudited. This is retryable.",
  "platformAccessRequests.approvalFailed": "Approval failed: {v0}",
  "platformAccessRequests.approveCreateWorkspace": "Approve and create workspace",
  "platformAccessRequests.approvingCreatesWorkspaceItsFirst":
    "Approving creates the workspace, its first admin, that admin's membership and password, and the workspace's default settings in one transaction, so either all of it exists afterwards or none of it does. Nothing is emailed: hand the password to the customer yourself. A pending request that nobody decides expires, and decided requests are deleted after the deployment's retention period.",
  "platformAccessRequests.approvingNeedsThreeGrantsOnce":
    "Approving needs three grants at once — platform-admin, platform-user and credential-admin — because it creates a tenant, provisions a user and sets a password.",
  "platformAccessRequests.attachApprove": "Attach and approve",
  "platformAccessRequests.attaching": "Attaching…",
  "platformAccessRequests.attachingExistingUserNeedsYour":
    "Attaching an existing user needs your confirmation that the account belongs to this requester. Tick the box and try again.",
  "platformAccessRequests.blankUsesDeploymentSDefault":
    "Blank uses the deployment's default (erp_admin unless configured).",
  "platformAccessRequests.cannotAttachedAccountOnlyActive":
    "It cannot be attached: the account is {status}, and only an active user can be given a workspace. Reactivate them from Users first, or change the email.",
  "platformAccessRequests.changeEmailInstead": "Change the email instead",
  "platformAccessRequests.chartAccounts": "Chart of accounts: {headline}",
  "platformAccessRequests.chartAccountsNotFinishedWorkspace":
    "Chart of accounts not finished ({error}). The workspace is approved; accounts already created are kept, and Create starter chart of accounts on the workspace's page finishes it once the cause is fixed.",
  "platformAccessRequests.chartAccountsServerDidNot":
    "Chart of accounts: the server did not say whether one was created.",
  "platformAccessRequests.confirmExistingAccountBelongsRequester":
    "Confirm that the existing account belongs to this requester before attaching it.",
  "platformAccessRequests.copied": "Copied",
  "platformAccessRequests.copy": "Copy",
  "platformAccessRequests.couldNotLoadAccessRequests": "Could not load access requests: {v0}",
  "platformAccessRequests.createdWorkspace": "Created workspace {span} for {span2}{v0}.",
  "platformAccessRequests.createStarterChartAccounts": "Create a starter chart of accounts{span}",
  "platformAccessRequests.currencyThreeLettersSuchUsd": "A currency is three letters, such as USD.",
  "platformAccessRequests.currencyThreeUpperCaseLetters":
    "A currency is three upper-case letters, such as USD.",
  "platformAccessRequests.customerNamedNoWorkspaceSlug":
    "The customer named no workspace slug. Enter one.",
  "platformAccessRequests.customerSignsWorkspace":
    "The customer signs in with workspace {span}. {link}",
  "platformAccessRequests.decided": "Decided {v0}{v1}{v2}",
  "platformAccessRequests.defaultCurrency": "Default currency",
  "platformAccessRequests.deploymentDoesNotServeAccess":
    "This deployment does not serve the access-request queue (--access-request-routes).",
  "platformAccessRequests.doesNotLookLikeEmail": "That does not look like an email address.",
  "platformAccessRequests.emailAlreadyHasUserStatus":
    "This email already has a user (status {status}). Attach that user to the new workspace instead? They keep their own password, and none is set.",
  "platformAccessRequests.emailBelongsUserWhoNot":
    "That email belongs to a user who is not active. Reactivate them from Users first, or use another email.",
  "platformAccessRequests.enterWorkspaceName": "Enter the workspace name.",
  "platformAccessRequests.enterWorkspaceSlug": "Enter a workspace slug.",
  "platformAccessRequests.existingUserKeepsTheirOwn":
    "An existing user keeps their own password; an approval never replaces it.",
  "platformAccessRequests.existingUserWhoKeepsTheir":
    " (an existing user, who keeps their own password)",
  "platformAccessRequests.expired": " · expired",
  "platformAccessRequests.expires": " · expires in {v0}",
  "platformAccessRequests.firstPassword": "First password {span}",
  "platformAccessRequests.generate": "Generate",
  "platformAccessRequests.generateEnterFirstPassword": "Generate or enter a first password.",
  "platformAccessRequests.iHaveConfirmedExistingAccount":
    "I have confirmed that this existing account belongs to the person who sent this request.",
  "platformAccessRequests.iUnderstandEveryPendingRequest":
    "{input}I understand every pending request will be rejected.",
  "platformAccessRequests.lastCount": " ({v0} at the last count)",
  "platformAccessRequests.n27LedgerAccountsWorkspaceS":
    "The starter ledger accounts, with the workspace's finance account settings pointed at them, so its first invoice can post. Untick for a company bringing its own chart.",
  "platformAccessRequests.noChartAccountsRequestedWorkspace":
    "No chart of accounts requested; the workspace starts with none.",
  "platformAccessRequests.noneRequested": "— none requested",
  "platformAccessRequests.noRequests": "No {status} requests.",
  "platformAccessRequests.onlyAttachIfYouHave":
    "Only attach if you have confirmed, outside this request, that the existing account belongs to this requester. Anyone can submit a request under someone else's email.",
  "platformAccessRequests.openWorkspace": "Open the workspace",
  "platformAccessRequests.openWorkspace2": "Open workspace →",
  "platformAccessRequests.optionalThreeLetters": "Optional. Three letters.",
  "platformAccessRequests.password": "Password: {span} {copybutton}",
  "platformAccessRequests.passwordShownOnceSendCustomer":
    "This password is shown once. Send it to the customer over a channel other than the email address on the request, and ask them to change it at /account.",
  "platformAccessRequests.passwordWasRefused": "The password was refused: {message}.",
  "platformAccessRequests.paymentTermsWholeNumberDays":
    "Payment terms are a whole number of days, 0 to 365.",
  "platformAccessRequests.reason": "Reason {span}",
  "platformAccessRequests.reason2": " · reason: {decisionReason}",
  "platformAccessRequests.reasonRequiredRecordedDecision":
    "A reason is required. It is recorded with the decision.",
  "platformAccessRequests.reasonRequiredRecordedEveryDecision":
    "A reason is required. It is recorded with every decision.",
  "platformAccessRequests.recordedDecisionCustomerNotNotified":
    "Recorded with the decision. The customer is not notified.",
  "platformAccessRequests.rejectAllPending": "Reject all pending",
  "platformAccessRequests.rejectedPendingRequest": {
    one: "Rejected {count} pending request.",
    other: "Rejected {count} pending requests.",
  },
  "platformAccessRequests.rejectedRequestFrom": "Rejected the request from {companyName}.",
  "platformAccessRequests.rejectionCouldNotRecordedSo":
    "The rejection could not be recorded, so it was not performed. This is retryable.",
  "platformAccessRequests.rejectionCouldNotRecordedSo2":
    "The rejection could not be recorded, so nothing was rejected. This is retryable.",
  "platformAccessRequests.rejectionFailed": "Rejection failed: {v0}",
  "platformAccessRequests.rejectRequest": "Reject request",
  "platformAccessRequests.rejectsEveryPendingRequestOnce":
    "Rejects every pending request at once{v0} — including any that arrive before you submit. Use it to clear a flood, not to decide individual requests.",
  "platformAccessRequests.requestHasExpiredCanNo":
    "This request has expired and can no longer be approved. Reject it, or ask the customer to send a new one.",
  "platformAccessRequests.requestNoLongerExistsMay":
    "This request no longer exists. It may have been decided and swept; refresh the list.",
  "platformAccessRequests.requestWasAlreadyDecided": "This request was already decided.",
  "platformAccessRequests.requestWasDecidedSomeoneElse":
    "This request was decided by someone else while you were approving it. Nothing was created.",
  "platformAccessRequests.roleNameHasNoSpaces": "A role name has no spaces.",
  "platformAccessRequests.roleNotOneDeploymentS":
    "That role is not one this deployment's manifest declares, so the admin could do nothing. Declared roles: {v0}.",
  "platformAccessRequests.roleNotOneDeploymentS2":
    "That role is not one this deployment's manifest declares, so the admin could do nothing.",
  "platformAccessRequests.serverBusyDerivingPasswordsTry":
    "The server is busy deriving passwords. Try again in a moment.",
  "platformAccessRequests.slugLowerCaseLettersDigits":
    "A slug is lower-case letters, digits and hyphens, starting with a letter (2–49 characters).",
  "platformAccessRequests.slugReservedChooseAnother": "That slug is reserved. Choose another.",
  "platformAccessRequests.slugTermsVAsked": "Slug: {span} · terms v{termsVersion} · asked {v0}{v1}",
  "platformAccessRequests.tickConfirmationFirst": "Tick the confirmation first.",
  "platformAccessRequests.underMinute": "under a minute",
  "platformAccessRequests.userAlreadyMemberNewWorkspace":
    "That user is already a member of the new workspace. Nothing was created.",
  "platformAccessRequests.userEmailWasCreatedWhile":
    "A user with that email was created while you were approving. Approve again to be offered to attach them.",
  "platformAccessRequests.workspaceName": "Workspace name {span}",
  "platformAccessRequests.workspacesCustomersHaveAskedSuper":
    "Workspaces customers have asked for · super-admin",
  "platformAccessRequests.workspaceSlug": "Workspace slug {span}",
  "platformAccessRequests.workspaceSlugAlreadyExistsChoose":
    "A workspace with that slug already exists. Choose another slug. Nothing was created.",
  "platformAccessRequests.yourRoleDoesNotGrant":
    "Your role does not grant the access-request queue (--platform-admin-role).",
  "platformAccessRequests.ago": "{age} ago",
} as const;
