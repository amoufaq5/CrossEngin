export const notificationSettings = {
  "notificationSettings.title": "Notification settings",
  "notificationSettings.subtitle": "How this workspace tells you about things",
  "notificationSettings.intro":
    "Choose, for each kind of notice, whether it reaches you in the app, by email, by text message and, once you turn push on in a browser, as a push notification. Your choices apply to you alone.",
  "notificationSettings.loading": "Loading your settings…",
  "notificationSettings.loadFailed": "Could not load your notification settings.",
  "notificationSettings.notMounted":
    "This server does not offer notification settings yet, so every notice follows the defaults below. An operator turns them on with `--preference-routes`.",
  "notificationSettings.categorySecurityAlert": "Security alerts",
  "notificationSettings.categorySecurityAlertHint":
    "Sign-ins, password changes and other events about the safety of your account.",
  "notificationSettings.categoryTransactional": "About something you did",
  "notificationSettings.categoryTransactionalHint":
    "Confirmations of actions you took, such as a request you submitted.",
  "notificationSettings.categorySystemNotice": "Notices that need you",
  "notificationSettings.categorySystemNoticeHint":
    "Reminders, due dates, review decisions and things waiting for your attention.",
  "notificationSettings.categoryOperationalDigest": "Summaries",
  "notificationSettings.categoryOperationalDigestHint":
    "Periodic digests that gather several notices into one.",
  "notificationSettings.categoryMarketing": "News and offers",
  "notificationSettings.categoryMarketingHint": "Product news. Off unless you turn it on.",
  "notificationSettings.channelInApp": "In the app",
  "notificationSettings.channelEmail": "Email",
  "notificationSettings.channelSms": "Text message",
  "notificationSettings.channelPush": "Push notification",
  "notificationSettings.toggleLabel": "{category}: {channel}",
  "notificationSettings.locked":
    "Always sent. Security alerts and messages about something you did cannot be switched off, by you or by anyone else.",
  "notificationSettings.isDefault": "Default",
  "notificationSettings.isYourChoice": "Your choice",
  "notificationSettings.useDefault": "Use the default",
  "notificationSettings.saving": "Saving…",
  "notificationSettings.saved": "Saved.",
  "notificationSettings.resetDone": "Back to the default.",
  "notificationSettings.changedElsewhere":
    "This setting was changed in another window, so yours was not saved. The page now shows the current value; change it again if you still want to.",
  "notificationSettings.channelNotConfigured":
    "{channel} is not set up on this server yet. Your choice is kept and applies once it is.",
  "notificationSettings.channelsUnknown":
    "This server did not say which channels it can send on, so email and text messages may not be set up yet.",
  "notificationSettings.smsNeedsPhone":
    "Text messages need a phone number. Add one below, or they cannot reach you.",
  "notificationSettings.phoneTitle": "Phone number for text messages",
  "notificationSettings.phoneIntro":
    "Text messages, security alerts among them, go to this number. Write it in international form: + then the country code and the number, for example +971 50 123 4567.",
  "notificationSettings.phoneNone": "No number on record.",
  "notificationSettings.phoneCurrent": "On record: {phone}",
  "notificationSettings.phoneLabel": "Phone number",
  "notificationSettings.phoneSave": "Save number",
  "notificationSettings.phoneRemove": "Remove number",
  "notificationSettings.phoneSaved": "Number saved.",
  "notificationSettings.phoneRemoved": "Number removed. No text message will be sent to you.",
  "notificationSettings.phoneUnchanged": "That number is already on record.",
  "notificationSettings.phoneChangedElsewhere":
    "Your number was changed in another window, so this change was not saved. The page now shows the number on record.",
  "notificationSettings.phoneUnverified":
    "A change of number, and its confirmation, is recorded in the audit trail without the number itself.",
  "notificationSettings.phoneLoadFailed": "Your phone number could not be read just now.",
  "notificationSettings.languageTitle": "Language of your emails and texts",
  "notificationSettings.languageIntro":
    "Emails and text messages about this workspace are written in this language. Changing the console's language sets it too.",
  "notificationSettings.languageLabel": "Language",
  "notificationSettings.languageWorkspace": "The workspace's language",
  "notificationSettings.languageSaved": "Saved. Your next emails and texts use this language.",
  "notificationSettings.languageLoadFailed": "Your language could not be read just now.",
  "notificationSettings.phoneConfirmed": "Confirmed. Text messages go to this number.",
  "notificationSettings.phoneNotConfirmed":
    "Not confirmed yet. Nothing is texted to this number until you type in the code sent to it.",
  "notificationSettings.phoneCodeSent":
    "A six-digit code was sent to this number. It is valid until {time}.",
  "notificationSettings.phoneCodeWaiting":
    "A code was sent and is valid until {time}; {attempts} tries left.",
  "notificationSettings.phoneCodeLabel": "Code from the text message or call",
  "notificationSettings.phoneCodeConfirm": "Confirm",
  "notificationSettings.phoneCodeResend": "Send a new code",
  "notificationSettings.phoneCodeResent": "A new code was sent.",
  "notificationSettings.phoneConfirmedNow": "Number confirmed. Text messages now go to it.",
  "notificationSettings.phoneVerificationUnavailable":
    "This server cannot confirm phone numbers, so nothing is texted to any number. The number is kept.",
  "notificationSettings.phoneCodeNotSentYet":
    "The number was saved, but the code could not be sent just now. Ask for a new one in a minute.",
  "notificationSettings.phoneCodeRateLimited":
    "The number was saved. A code was sent recently, so wait before asking for another.",
  "notificationSettings.unsubscribeTitle": "Stop these emails",
  "notificationSettings.unsubscribeIntro":
    "This turns off, for your account, the kind of notice the email you came from was about, by email. Other notices, and the same notices in the app, do not change.",
  "notificationSettings.unsubscribeConfirm": "Unsubscribe",
  "notificationSettings.unsubscribeWorking": "Unsubscribing…",
  "notificationSettings.unsubscribeDone":
    "Done. You will not receive these emails any more. You can turn them back on under Account, Notification settings.",
  "notificationSettings.unsubscribeFailed":
    "Your request could not be taken just now. Try again later, or change your notification settings in the console.",
  "notificationSettings.unsubscribeMissing":
    "This link is incomplete. Open it again from the email it came in.",
  "notificationSettings.unsubscribeSettings": "Notification settings",
  "notificationSettings.phoneNoSender":
    "This server cannot send text messages or place calls yet, so the number cannot be confirmed. It is kept, and nothing is sent to it.",
  "notificationSettings.phoneSavedCallOffered":
    "Number saved. This server cannot text it a code, but it can call it: choose “Call me with the code” and we will read it out to you.",
  "notificationSettings.phoneCallPlaced":
    "Calling your number now. Answer it to hear your six-digit code, read out twice.",
  "notificationSettings.phoneCallInstead": "Call me instead",
  "notificationSettings.phoneCallMe": "Call me with the code",
  "notificationSettings.phoneCallHint":
    "For a landline or a phone that cannot receive texts: we call the number and read the code out twice. Texts and calls share one limit: one code a minute, five a day.",
} as const;
