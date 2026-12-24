export const platformUsers = {
  "platformUsers.adaLovelace": "Ada Lovelace",
  "platformUsers.apiKey": "--api-key",
  "platformUsers.apiKeyKeyRoleTenant": "--api-key key:role:tenant:principal",
  "platformUsers.createsRowAccessInsideTenant":
    "Creates a {span} row. Access inside a tenant is a separate grant, made from that tenant's page. A password is set afterwards, from this user's own page.",
  "platformUsers.doesNotLookLikeEmail": "That does not look like an email address",
  "platformUsers.e164Then715": "E.164: a + then 7 to 15 digits",
  "platformUsers.emailAddressRequired": "An email address is required",
  "platformUsers.emailFilterAppliedRegistryNot":
    "The email filter is applied by the registry and not to the rows on screen, so it reaches every user rather than only the loaded ones. It matches a {span}, because equality is what {span2} serves: a prefix or substring search could not use that index and would be a scan of the table with a comparison per row. Page through to browse, or paste an address to go straight to one.",
  "platformUsers.exactEmailAddress": "Exact email address",
  "platformUsers.filterEmailAddress": "Filter by email address",
  "platformUsers.find": "Find",
  "platformUsers.identityFoldedLowerCaseBefore":
    "The identity. Folded to lower case before it is stored.",
  "platformUsers.idSpecNamesIdPassword":
    "This is the id an {span} {span2} spec names, the id a password is set against, and the id Grant membership asks for on a tenant's page. It is shown again whenever it is needed — on this user's own page under {span3}, and in a tenant's members table — so it is here to save a hop, not to be copied down.",
  "platformUsers.keyRoleTenantPrincipal": "key:role:tenant:principal",
  "platformUsers.matchWholeAddressNotPrefix":
    "The match is on the whole address, not a prefix — so a partial or mistyped one finds nothing rather than narrowing. Case does not matter: addresses are folded to lower case before they are compared.",
  "platformUsers.metaUsers": "meta.users",
  "platformUsers.noUserHolds": "No user holds {span}{v0}.",
  "platformUsers.noUsersStatus": "No users with status “{status}”.",
  "platformUsers.noUsersYet": "No users yet.",
  "platformUsers.optionalE164SoLeading": "Optional. E.164, so a leading +.",
  "platformUsers.platformIdentityRegistrySuperAdmin": "Platform identity registry · super-admin",
  "platformUsers.principalId": "Principal id {span}",
  "platformUsers.provision": "Provision",
  "platformUsers.provisioned": "Provisioned {email}.",
  "platformUsers.provisioning": "Provisioning…",
  "platformUsers.provisioningCouldNotRecordedSo":
    "Provisioning could not be recorded, so it was refused rather than performed unaudited. This is retryable.",
  "platformUsers.provisioningOneHowPrincipalId":
    "Provisioning one is how the principal id in an {span} spec gets a row. Until it has one, the writes that reference it — opening a notification, publishing a workflow definition, running an access review — are refused by a foreign key.",
  "platformUsers.provisionUser": "Provision a user",
  "platformUsers.registryRejectedTheseDetailsCheck":
    "The registry rejected these details. Check the email address, and that a phone number is E.164 — a + then 7 to 15 digits.",
  "platformUsers.status": " with status “{status}”",
  "platformUsers.statusMarkedHasNoTransition":
    "A status marked {span} has no transition out of it: nothing reactivates that identity, and because a password set for it could never be used to log in, setting one is refused. The row stays either way — 97 catalogued columns reference {span2}, so retiring is how a spent identity is said rather than a deletion.",
  "platformUsers.terminal": "terminal",
  "platformUsers.totalUsers": "Total users",
  "platformUsers.userAlreadyHoldsEmailAddress":
    "A user already holds that email address. Addresses are folded to lower case, so one differing only in case is the same identity.",
  "platformUsers.usersEmailKey": "users_email_key",
  "platformUsers.wholeAddress": "whole address",
  "platformUsers.yourRoleDoesNotGrant":
    "Your role does not grant the user registry. It is gated separately from tenant administration, so a platform admin is not automatically a registry admin (--platform-user-role).",
  "platformUsers.yourRoleDoesNotGrant2":
    "Your role does not grant provisioning (--platform-user-role).",
} as const;
