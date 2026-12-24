export const notifications = {
  "notifications.alreadyRead": "Already read{v0}.",
  "notifications.couldNotLoadYourNotifications": "Could not load your notifications: {error}",
  "notifications.deploymentDoesNotServeNotification":
    "This deployment does not serve notification read state, so nothing can record that you have seen a notice. It is mounted with `--read-state-routes` on operate-server.",
  "notifications.everythingDeploymentHasDeliveredYou":
    "Everything this deployment has delivered to you in the app",
  "notifications.grouped": "{v0} grouped",
  "notifications.listPerRecipientWhatWas":
    "This list is per recipient: it is what was delivered to you, not every notice in the tenant. A credential that names no person resolves to nobody and sees an empty list — an api-key spec needs its fourth field for the inbox to have anything in it.",
  "notifications.markAllRead": "Mark all read",
  "notifications.markedEverythingRead": "Marked everything read.",
  "notifications.markedEverythingUpServerS":
    "Marked everything up to the server's clock read — the position sent was in the future and was clamped.",
  "notifications.markedRead": "Marked read.",
  "notifications.marking": "Marking…",
  "notifications.markRead": "Mark read",
  "notifications.nothingHasBeenDeliveredYou": "Nothing has been delivered to you in the app yet.",
  "notifications.notice": "Notice",
  "notifications.notifications": "Notifications",
  "notifications.read": "Read",
  "notifications.readStateCouldNotRead": "Read state could not be read.",
  "notifications.readStateNotGrantedYou": "Read state is not granted to you.",
  "notifications.readStateNotServedHere": "Read state is not served here.",
  "notifications.readStateUnknownNoticeArrived":
    "Read state unknown for this notice: it arrived after this page read that answer, or the read-state answer has not reached it yet. Refresh to re-ask.",
  "notifications.readStateUnknownNoticeDeployment":
    "Read state unknown for this notice: this deployment does not serve notification read state (`--read-state-routes`), so nothing has an answer and refreshing cannot produce one.",
  "notifications.readStateUnknownNoticeRead":
    "Read state unknown for this notice: read state is not granted to your role (`--read-state-role`), so nothing will answer for you and refreshing cannot change it.",
  "notifications.readStateUnknownNoticeServer":
    "Read state unknown for this notice: the server could not answer just now. That may be transient, so a refresh may get an answer.",
  "notifications.surfaceGovernedReadStateRoutes":
    "{v0} This surface is governed by `--read-state-routes`, which mounts it, and `--read-state-role`, which grants it per role.",
  "notifications.unknown": "Unknown",
  "notifications.unread": "Unread",
  "notifications.youHaveNotOpenedNotice": "You have not opened this notice",
  "notifications.youHaveOpenedNotice": "You have opened this notice",
  "notifications.yourNoticesListedBelowNothing":
    "{span} {detail} Your notices are listed below and nothing is hidden; what is missing is the record that you have seen one, so the sidebar badge falls back to counting notices from the last seven days instead of counting unread ones.",
  "notifications.nNotices": { one: "{count} notice", other: "{count} notices" },
  "notifications.nUnread": "{count} unread",
  "notifications.nUnreadAtLeast": "{count}+ unread",
} as const;
