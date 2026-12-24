export const account = {
  "account.accountHasNoPasswordYet":
    "This account has no password yet, so there is none to change — an operator has to set the first one before you can change it yourself.",
  "account.accountNotActiveSoIts":
    "This account is not active, so its password cannot be changed here. An operator can set one for a suspended account, and reactivating it is what restores sign-in.",
  "account.anyPassphraseUpCharactersThere":
    "Any passphrase, up to {MAX_PASSWORD_LENGTH} characters. There is no strength floor.",
  "account.changeCouldNotRecordedSo":
    "The change could not be recorded, so it was not made: a password change has to be auditable before it lands. Nothing changed — try again.",
  "account.changePassword": "Change password",
  "account.changesPasswordCurrentOneWhat":
    "This changes {span} password, and the current one is what authorises it — so it needs no grant and names no user. An operator setting someone else’s uses the other route, which cannot be aimed at the caller.",
  "account.changing": "Changing…",
  "account.currentPassword": "Current password",
  "account.currentPasswordDidNotMatch": "The current password did not match. Nothing was changed.",
  "account.dashboard": "← Dashboard",
  "account.deploymentServesNoPasswordChange":
    "This deployment serves no password-change route, so there is nothing to change here. It arrives with --credential-login on the API.",
  "account.deploymentSSchemaCarriesNo":
    "This deployment’s schema carries no viewer, so the role you signed in with cannot be named here.",
  "account.everySessionAccountHasEnded":
    "Every session for this account has ended, including this one — sign in again with the new password.",
  "account.existingSessionsWereNotRevoked":
    "Existing sessions were not revoked — including any you have open elsewhere. Each stays valid until it expires.",
  "account.newPasswordAgain": "New password again",
  "account.operateServerSetCredential": "operate-server set-credential",
  "account.passwordChanged": "Password changed.",
  "account.recordedBeforeLandsWhoNever": "Recorded before it lands, with who and never the value.",
  "account.requestFailed": "Request failed ({status}).",
  "account.serverAnsweredBodyPageCould":
    "The server answered {status} with a body this page could not read.",
  "account.serverRejectedRequestCheckBoth":
    "The server rejected the request. Check both passwords and try again.",
  "account.serviceCredentialApiKeyRather":
    "This is a service credential (an API key) rather than a person, so it has no password to change. A key is replaced by the deployment that issued it.",
  "account.thereNoForgotPasswordHere":
    "There is no “forgot password” here, because this deployment has no mail channel to send a reset through. If you cannot sign in, an operator sets a new one from the {link} or with {span} on the API host.",
  "account.tooManyFailedAttemptsSo":
    "Too many failed attempts, so this account is locked for a while. Nothing was changed. The lock lapses on its own — wait and try again, or ask an operator to set a new password, which clears it immediately.",
  "account.twoNewPasswordsDoNot": "The two new passwords do not match.",
  "account.userConsole": "user console",
  "account.yourNameEmailCouldNot":
    "Your name and email could not be resolved — this deployment's user directory did not answer. The roles above come from your session and are correct either way.",
  "account.yourOwn": "your own",
  "account.youSignedMachineCredentialApi":
    "You are signed in with a machine credential (an API key), which names no person, so there is no name or email to show. The roles above are the ones that credential carries.",
  "account.notificationSettings": "Notification settings",
  "account.notificationSettingsHint":
    "Choose which notices reach you in the app, by email and by text message, and give the number text messages go to.",
} as const;
