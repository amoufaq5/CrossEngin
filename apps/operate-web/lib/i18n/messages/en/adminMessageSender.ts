export const adminMessageSender = {
  "adminMessageSender.title": "Email and SMS sender",
  "adminMessageSender.subtitle":
    "Send this workspace's notices from your own email domain and phone number",
  "adminMessageSender.notServed":
    "Your own sender is not switched on for this deployment. Tell a platform operator.",
  "adminMessageSender.loading": "Loading…",
  "adminMessageSender.emailTitle": "Email",
  "adminMessageSender.emailPlatformNotConfigured":
    "This platform does not send email, so there is nothing to choose here.",
  "adminMessageSender.emailCurrent": "Notices are sent from: {sender}",
  "adminMessageSender.emailFromPlatform": "the platform's address",
  "adminMessageSender.emailFromOwn": "{address} (your domain)",
  "adminMessageSender.domainLabel": "Your domain",
  "adminMessageSender.fromAddressLabel": "From address",
  "adminMessageSender.fromNameLabel": "Display name (optional)",
  "adminMessageSender.replyToLabel": "Reply-to address (optional)",
  "adminMessageSender.claim": "Add domain",
  "adminMessageSender.updateFrom": "Save address",
  "adminMessageSender.working": "Working…",
  "adminMessageSender.statusLabel": "Verification",
  "adminMessageSender.status.pending": "Waiting for the DNS records",
  "adminMessageSender.status.verified": "Verified",
  "adminMessageSender.status.failed": "Failed: the records were not found",
  "adminMessageSender.status.temporary_failure":
    "Temporarily failing: the records could not be read",
  "adminMessageSender.status.not_started": "Not started",
  "adminMessageSender.status.unknown": "Not checked yet",
  "adminMessageSender.dnsIntro":
    "Add these three records at your DNS provider. Verification usually finishes within an hour and can take up to three days.",
  "adminMessageSender.dnsType": "Type",
  "adminMessageSender.dnsName": "Name",
  "adminMessageSender.dnsValue": "Value",
  "adminMessageSender.checkedAt": "Last checked {when}.",
  "adminMessageSender.check": "Check now",
  "adminMessageSender.useOwn": "Send from this domain",
  "adminMessageSender.usePlatform": "Send from the platform's address",
  "adminMessageSender.release": "Remove domain",
  "adminMessageSender.confirmRelease":
    "Remove the domain? Notices go back to the platform's address, and adding it again means adding new DNS records.",
  "adminMessageSender.ownNeedsVerified": "You can switch to your domain once it is verified.",
  "adminMessageSender.noFallback":
    "While you send from your own domain, nothing is sent from the platform's address instead: if the domain stops being verified, notices wait and are not sent until it is fixed.",
  "adminMessageSender.smsTitle": "Text messages",
  "adminMessageSender.smsPlatformNotConfigured":
    "This platform does not send text messages, so there is nothing to choose here.",
  "adminMessageSender.smsCurrent": "Text messages are sent from: {sender}",
  "adminMessageSender.smsFromPlatform": "the platform's number",
  "adminMessageSender.smsFromAssigned": "{number} (assigned to you)",
  "adminMessageSender.smsFromSubaccount": "{number} (your Twilio account)",
  "adminMessageSender.assignedNumber": "Number the platform assigned to you: {number}",
  "adminMessageSender.noAssignedNumber":
    "The platform has not assigned you a number. A platform operator can assign one.",
  "adminMessageSender.useAssigned": "Send from the assigned number",
  "adminMessageSender.subaccountTitle": "Your own Twilio account",
  "adminMessageSender.subaccountConfigured": "Account {sid}, sending from {number}.",
  "adminMessageSender.subaccountSecretUnset":
    "This platform cannot store a Twilio token safely yet (the operator has not set MESSAGE_SENDER_SECRET), so your own account cannot be added.",
  "adminMessageSender.accountSidLabel": "Account SID",
  "adminMessageSender.authTokenLabel": "Auth token",
  "adminMessageSender.authTokenHint":
    "Stored encrypted and never shown again. Saving a new one replaces it.",
  "adminMessageSender.fromNumberLabel": "Phone number the account owns",
  "adminMessageSender.saveSubaccount": "Save account",
  "adminMessageSender.useSubaccount": "Send from your Twilio account",
  "adminMessageSender.removeSubaccount": "Remove account",
  "adminMessageSender.confirmRemoveSubaccount":
    "Remove your Twilio account? Text messages go back to the platform's number.",
  "adminMessageSender.useSmsPlatform": "Send from the platform's number",
  "adminMessageSender.voiceNote": "Voice calls always come from the platform's number.",
  "adminMessageSender.saved": "Saved.",
} as const;
