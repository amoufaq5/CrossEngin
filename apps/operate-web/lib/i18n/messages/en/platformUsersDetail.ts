export const platformUsersDetail = {
  "platformUsersDetail.account": "/account",
  "platformUsersDetail.anyFailedAttemptLockAccount":
    " Any failed-attempt lock on this account was cleared.",
  "platformUsersDetail.anyPassphraseUpCharacters":
    "Any passphrase, up to {MAX_PASSWORD_LENGTH} characters",
  "platformUsersDetail.boundedLengthNoStrengthFloor":
    "Bounded in length and with no strength floor. Hand it over out of band; it is never shown again here.",
  "platformUsersDetail.cannotUserWhoseStatusReload":
    "Cannot {action} a user whose status is {v0}; reload to see where it stands now.",
  "platformUsersDetail.confirmUserId": "Confirm User ID",
  "platformUsersDetail.deploymentServesNoCredentialRoute":
    "This deployment serves no credential route: --credential-admin-role was not granted, so the route is not mounted at all rather than mounted and refusing. Grant it to use this panel; until then `operate-server set-credential` from a shell on the API container is the path.",
  "platformUsersDetail.deploymentServesNoPlatformUser":
    "This deployment serves no platform user routes: --platform-user-routes was not passed, so the read this page needs is not mounted at all rather than mounted and refusing. Nothing here is about this id until it is.",
  "platformUsersDetail.membershipsGrantedMovedFromTenant":
    "Memberships are granted and moved from the tenant they belong to, because a membership is scoped to a tenant and there is no read that could list one user’s across all of them — {link} and manage its members there.",
  "platformUsersDetail.noStatusChangeAvailableFrom":
    "No status change is available from here. Nothing deletes the row either way — 97 catalogued columns reference meta.users, so retiring is how a spent identity is said.",
  "platformUsersDetail.nothingWasWrittenCredentialMay":
    "Nothing was written — a credential may not change while the change cannot be recorded, so this is worth retrying.",
  "platformUsersDetail.nothingWasWrittenLineAbove":
    "Nothing was written. The line above says what to wait for: a rate limit in front of this route, or a lock on the account from failed sign-in attempts, which lapses on its own. Neither needs a change here — retry in a moment.",
  "platformUsersDetail.nothingWasWrittenThreeRefusals":
    "Nothing was written. Three refusals share this status: the session holds no role in --credential-admin-role; the id names the account you are signed in as, which changes its own password at /account because that route proves possession; or this user's status no longer admits one — reload to see where it stands. The line above says which.",
  "platformUsersDetail.noUserFoundId": "No user found for this id.",
  "platformUsersDetail.openTenant": "open the tenant",
  "platformUsersDetail.passwordSet": "Password set for {email}.{v0}",
  "platformUsersDetail.passwordSetLoggingStillRefused":
    "Password set for {email}, and logging in is still refused.{v0}",
  "platformUsersDetail.recordedBeforeLandsWhoWhom":
    "Recorded before it lands, with who and whom and never the value.",
  "platformUsersDetail.refusedSessionHoldsNoRole":
    "Refused: this session holds no role in --platform-user-role, which is the grant these status actions need.",
  "platformUsersDetail.retire": "Retire",
  "platformUsersDetail.retireIdentityRetiredTerminalNothing":
    "Retire this identity?\n\nRetired is terminal — nothing moves out of it.\n\nThis does not delete the row: 97 catalogued columns reference meta.users, so a user who has acted cannot be removed without destroying the record of what they did. Retiring is how a spent identity is said.",
  "platformUsersDetail.retiring": "Retiring…",
  "platformUsersDetail.setPassword": "Set password",
  "platformUsersDetail.setsUserSPasswordNot":
    "This sets {span} user’s password, not yours. It does not ask for their current one, so it cannot be aimed at the account you are signed in as — change your own at {link}, which proves possession instead.",
  "platformUsersDetail.setting": "Setting…",
  "platformUsersDetail.thereNoMetaUsersRow":
    "There is no meta.users row with this id — which is not the same as retired, since a retired identity keeps its row. The page loaded one, so it went away in between. Reload to see where it stands.",
  "platformUsersDetail.this": "this",
  "platformUsersDetail.typedNotCopiedYouNaming":
    "Typed, not copied in for you: naming the wrong user locks a real person out and hands their account to whoever chose the password.",
  "platformUsersDetail.typeUserIdShownAbove": "Type the User ID shown above",
  "platformUsersDetail.user": "User {done}.",
  "platformUsersDetail.user2": "User",
  "platformUsersDetail.userNoLongerExists": "This user no longer exists.",
  "platformUsersDetail.userRetiredRetiredTerminalNothing":
    "This user is retired, and retired is terminal — nothing moves out of it, so a password set now could never be used by anybody. The server refuses it for that reason, which is why there is no form here. Provision a new identity instead.",
  "platformUsersDetail.users": "← Users",
  "platformUsersDetail.userSStatusWhichConsole":
    'This user\'s status is "{status}", which this console has no rule for — a newer server wrote it. Nothing is offered here rather than a form whose outcome cannot be stated.',
  "platformUsersDetail.userSuspendedPasswordWillSet":
    "This user is suspended. The password will be set and logging in stays refused until they are reactivated — so this prepares a credential rather than restoring access. Reactivate from the actions above when that is what you want.",
  "platformUsersDetail.writeSawUserRowStood":
    "The write saw this user as {span} — the row as it stood at that moment, and not as this page loaded it. Reactivate from the actions above before the password is any use.",
} as const;
