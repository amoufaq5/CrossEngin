export const phoneDevices = {
  "phoneDevices.title": "Phones that receive your notifications",
  "phoneDevices.intro":
    "The phone apps signed in as you that receive push notifications in this workspace. A phone registers itself when you turn notifications on in the app; remove one here if it is lost or now belongs to someone else.",
  "phoneDevices.loading": "Reading your phones\u2026",
  "phoneDevices.loadFailed": "Could not read the phones registered to you.",
  "phoneDevices.notConfigured":
    "This server does not send notifications to phone apps, so no phone can be registered. An operator sets NOTIFICATION_PUSH_PROVIDER to APNs, Expo or FCM to turn them on.",
  "phoneDevices.none": "No phone receives your notifications in this workspace.",
  "phoneDevices.unnamed": "Unnamed phone",
  "phoneDevices.deviceLine":
    "{provider} \u00B7 token ending {ending} \u00B7 registered {registered} \u00B7 last signed in {refreshed}",
  "phoneDevices.providerApns": "Apple",
  "phoneDevices.providerExpo": "Expo",
  "phoneDevices.providerFcm": "Android (Firebase)",
  "phoneDevices.remove": "Remove",
  "phoneDevices.removing": "Removing\u2026",
  "phoneDevices.removed": "The phone was removed. It no longer receives your notifications.",
  "phoneDevices.alreadyGone": "That phone was already removed.",
  "phoneDevices.footnote":
    "If someone else in this workspace signs in on one of these phones, it moves to them and you are told in your notifications.",
} as const;
