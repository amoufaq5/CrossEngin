export const webPush = {
  "webPush.title": "Notifications on this device",
  "webPush.intro":
    "Get a push notification here when something needs you. It only ever says \u201cYou have a new notification\u201d \u2014 never what it is about \u2014 so nothing from your work shows on a lock screen. Tap it to open the notice.",
  "webPush.loading": "Checking this device\u2026",
  "webPush.loadFailed": "Could not read the push notification settings.",
  "webPush.notMounted":
    "This server does not offer device notifications yet. An operator turns them on with `--preference-routes`.",
  "webPush.notConfigured":
    "Push notifications are not set up on this server yet. An operator sets WEB_PUSH_VAPID_PRIVATE_KEY and WEB_PUSH_VAPID_SUBJECT to turn them on.",
  "webPush.unsupported":
    "This browser cannot receive push notifications. Recent Chrome, Edge, Firefox and Safari on a computer can, and so can Chrome and Firefox on Android.",
  "webPush.needsInstall":
    "On an iPhone or iPad, push notifications work only once the console is installed: tap Share, then Add to Home Screen, open it from there and come back to this page. This needs iOS or iPadOS 16.4 or later.",
  "webPush.blocked":
    "Notifications are blocked for this site in your browser settings. Allow them there, then turn them on here.",
  "webPush.on": "On for this device.",
  "webPush.off": "Off for this device.",
  "webPush.otherDevices": {
    one: "{count} device of yours receives push notifications in this workspace.",
    other: "{count} devices of yours receive push notifications in this workspace.",
  },
  "webPush.turnOn": "Turn on for this device",
  "webPush.turnOff": "Turn off for this device",
  "webPush.working": "Working\u2026",
  "webPush.turnedOn": "Push notifications are on for this device.",
  "webPush.turnedOff": "Push notifications are off for this device.",
  "webPush.evicted": {
    one: "Your oldest subscribed device was removed to stay within the limit.",
    other: "Your {count} oldest subscribed devices were removed to stay within the limit.",
  },
  "webPush.browserFailed":
    "This browser could not register with its push service ({reason}). Try again; if it keeps failing, use another browser or check that the browser may reach the internet.",
  "webPush.denied": "You did not allow notifications, so nothing was turned on.",
  "webPush.sendTest": "Send a test notification",
  "webPush.testSent": { one: "Sent to {count} device.", other: "Sent to {count} devices." },
  "webPush.testNoneDelivered":
    "No device took the test notification. A device that was switched off or uninstalled is removed from your list.",
  "webPush.testNoDevices": "No device of yours is subscribed, so there was nothing to send to.",
  "webPush.keyChanged":
    "This device was set up under an older server key. Turn notifications off and on again to keep receiving them.",
  "webPush.categories":
    "Which notices are pushed: decisions on your designs, mentions in chat, stopped background jobs, rejected e-invoices, reporting deadlines, batch-balance differences and activities due. Summaries, billing notices and new job applications are not pushed.",
} as const;
