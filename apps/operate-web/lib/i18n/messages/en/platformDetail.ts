export const platformDetail = {
  "platformDetail.apiDoesNotServeStarter":
    "This API does not serve the starter chart route; it needs an operate-server that includes it.",
  "platformDetail.archiveTenantItsWorkspaceBecomes":
    "Archive this tenant? Its workspace becomes inaccessible until reactivated.",
  "platformDetail.archiving": "Archiving…",
  "platformDetail.cannotTenantItsCurrentState": "Cannot {action} a tenant in its current state.",
  "platformDetail.changeCouldNotRecordedSo":
    "The change could not be recorded, so it was refused rather than applied unaudited. Nothing was written, and this is retryable.",
  "platformDetail.chartAccounts": "Chart of accounts",
  "platformDetail.chartVersion": "Chart version {version}.",
  "platformDetail.chartWasNotCreated": "The chart was not created: {v0}",
  "platformDetail.chartWasNotCreated2": "The chart was not created: {message}",
  "platformDetail.chartWasNotCreatedBecause":
    "The chart was not created, because the act could not be recorded. Try again once the audit log is reachable.",
  "platformDetail.chartWasNotFinished": "The chart was not finished ({message}).",
  "platformDetail.chooseWhetherGrantsAccessNow":
    "Choose whether this grants access now or only invites",
  "platformDetail.creates21StarterLedgerAccounts":
    "Creates the starter ledger accounts this workspace lacks and points its unset finance account settings at them, so an invoice, bill or payment can post. Accounts that already exist and settings already chosen are left as they are, so running it again changes nothing that is already in place. A setting is pointed at an account the workspace already had only if that account has the chart's type and is active and postable; otherwise it is listed for the workspace's admin to choose.",
  "platformDetail.createStarterChartAccounts": "Create starter chart of accounts",
  "platformDetail.creatingChartAccountsNeedsPlatform":
    "Creating a chart of accounts needs the platform-admin grant, which your role does not hold.",
  "platformDetail.deploymentServesNoTenantRegistry":
    "This deployment serves no tenant registry, so there is nothing to show here. It arrives with {span} and {span2} on the API — a deployment flag rather than anything about this id.",
  "platformDetail.grant": "Grant",
  "platformDetail.grantCouldNotRecordedSo":
    "The grant could not be recorded, so it was refused rather than performed unaudited. Nothing was written, and this is retryable.",
  "platformDetail.granted": "Granted {primaryRole} to {userId} as {status}.",
  "platformDetail.granting": "Granting…",
  "platformDetail.grantMembership": "Grant membership",
  "platformDetail.hrManagerErpViewer": "hr_manager, erp_viewer",
  "platformDetail.invited": "Invited",
  "platformDetail.members": "Members",
  "platformDetail.membership": "Membership {done}.",
  "platformDetail.membershipNoLongerExistsRefresh":
    "This membership no longer exists. Refresh the members list.",
  "platformDetail.membershipNoLongerStateShown":
    "This membership is no longer in the state shown here, so the change was refused rather than applied from a state it is not legal from ({message}). Refresh the members list.",
  "platformDetail.mustNameRoleTenantS":
    "Must name a role this tenant’s manifest declares. Free text, because the route that serves the list answers for {em} tenant rather than this one — but the grant is checked against the right manifest, and a role that is not declared comes back named below, with the ones that are. An undeclared role is still accepted and stored; it grants nothing at serve time.",
  "platformDetail.nobodyHoldsMembershipTenant": "Nobody holds a membership in this tenant.",
  "platformDetail.noTenantFoundId": "No tenant found for this id.",
  "platformDetail.nothingPreselectedPromisesAccessGrants":
    "Nothing is preselected. {span} promises access and {span2} grants it, and only an active membership resolves as a notification recipient.",
  "platformDetail.notUuidCopyIdFrom": "That is not a uuid — copy the id from /platform/users",
  "platformDetail.onlyActiveWorkspaceCanGiven":
    "Only an active workspace can be given a chart; this one is {status}.",
  "platformDetail.openRegistry": "Open the registry",
  "platformDetail.optionalCommaSeparatedSameRule":
    "Optional, comma separated. The same rule applies to each, and each is additive: a session carries every role its membership grants.",
  "platformDetail.pasteFromPlatformUsers": "Paste from /platform/users",
  "platformDetail.platformAdmin": "--platform-admin",
  "platformDetail.platformAdminRole": "--platform-admin-role",
  "platformDetail.primaryRole": "Primary role {span}",
  "platformDetail.primaryRoleRequired": "A primary role is required",
  "platformDetail.principalIdExistingUserFind":
    "The principal id of an existing user. {link} to find or provision one.",
  "platformDetail.reasonChange": "Reason for this change",
  "platformDetail.reasonRequiredRecordedPermanently": "Reason (required, recorded permanently)",
  "platformDetail.refusedSessionHoldsNoRole":
    "Refused: this session holds no role in --platform-user-role, which is the grant {action} needs.",
  "platformDetail.registryHasNeverHeardId":
    "The registry has never heard of that id. A membership is the join between a user and a tenant, so this means no meta.users row holds the id you pasted (or this tenant's own row has gone away). Provision the user first, from /platform/users.",
  "platformDetail.registryRejectedTheseDetailsUser":
    "The registry rejected these details. The user id must be a uuid, and a role must not be empty or contain a space — the session's scope claim is space-delimited, so a role name with a space in it would be read back as two roles.",
  "platformDetail.revoking": "Revoking…",
  "platformDetail.revokingNotEndMembershipThere":
    "Revoking is not the end of a membership: there is one row per user per tenant, so a revoked membership is restored with Activate rather than granted again — and granting one that already exists is refused as a conflict.",
  "platformDetail.roleNameCannotContainSpace":
    "A role name cannot contain a space — the session's scope claim is space-delimited",
  "platformDetail.schemaName": "Schema name",
  "platformDetail.searchLocale": "Search locale",
  "platformDetail.secondaryRoleCannotContainSpace": "Secondary role {v0} cannot contain a space",
  "platformDetail.secondaryRoles": "Secondary roles",
  "platformDetail.status": "Status {span}",
  "platformDetail.tenantCanProvisionedServedNo":
    "A tenant can be provisioned and served with no members — the credentials that reach it are separate — but until someone is granted one, no person can sign in to it and no notification resolves an audience here.",
  "platformDetail.tenantId": "Tenant ID",
  "platformDetail.tenantNoLongerExists": "This tenant no longer exists.",
  "platformDetail.userAlreadyHoldsMembershipTenant":
    "This user already holds a membership in this tenant — there is one row per user per tenant, so a second grant is a conflict rather than a second role. Change the existing row instead; a revoked membership is restored with Activate.",
  "platformDetail.userId": "User ID {span}",
  "platformDetail.userIdRequired": "A user id is required",
  "platformDetail.whoHoldsAccessInsideTenant":
    "Who holds access inside this tenant, and with which role. Memberships are reached from the tenant because that is the scope they belong to — there is no read that lists one user’s memberships across tenants.",
  "platformDetail.your": "your",
  "platformDetail.yourRoleDoesNotGrant":
    "Your role does not grant the user registry. It is gated separately from tenant administration, so the grant that let you open this tenant does not reach its members (--platform-user-role).",
  "platformDetail.yourRoleDoesNotGrant2":
    "Your role does not grant membership administration (--platform-user-role).",
  "platformDetail.tenantSuspended": "Tenant suspended.",
  "platformDetail.tenantArchived": "Tenant archived.",
  "platformDetail.tenantReactivated": "Tenant reactivated.",
} as const;
