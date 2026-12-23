// The console's service worker (ADR-0552). It exists so the console can be installed as an app,
// and it deliberately caches nothing that belongs to anybody.
//
// What it keeps: the offline page and the icons, all public files that are the same for every
// visitor. What it never keeps: a page, an API answer or anything else served behind a session,
// because one phone or shared computer can be signed in by two people in turn, and a cached page
// would show the second the first one's records. So every request goes to the network exactly as
// it would with no service worker, and the only thing added is that a page navigation that cannot
// reach the network at all gets the offline page instead of the browser's error screen.

const CACHE = "crossengin-shell-v1";
const OFFLINE_PAGE = "/offline.html";
const PRECACHE = [OFFLINE_PAGE, "/icons/mark.svg", "/icons/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  // Only a page navigation is touched. Everything else, the `/api` proxy included, is left to the
  // browser by not calling respondWith at all.
  if (request.mode !== "navigate" || request.method !== "GET") return;
  event.respondWith(
    fetch(request).catch(() =>
      caches.match(OFFLINE_PAGE).then((cached) => cached || Response.error()),
    ),
  );
});

// ── Push notifications (ADR-0579) ─────────────────────────────────────────────────────────────────
//
// A push arrives encrypted to this browser's key and is opened by the browser before this handler
// sees it. What is shown is decided here, not by the payload: the same two lines every time, in the
// language the payload names, so even a server that put something else in a payload could not put it
// on a lock screen (ADR-0310's rule, held at both ends). The payload's one other use is the console
// path the notification opens, which is checked to be a path in this console before it is used. A
// push that cannot be read still shows the fixed line, because a browser revokes push permission from
// a site whose pushes show nothing.

const PUSH_NOTICE = {
  en: { title: "CrossEngin", body: "You have a new notification in CrossEngin." },
  ar: { title: "CrossEngin", body: "لديك إشعار جديد في CrossEngin." },
};
const PUSH_DEFAULT_PATH = "/notifications";
const PUSH_TAG = "crossengin-notice";
const CONSOLE_PATH = /^\/(?![/\\])[A-Za-z0-9/_\-?=&.%~]*$/;

function consolePath(value) {
  return typeof value === "string" && value.length <= 512 && CONSOLE_PATH.test(value) ? value : PUSH_DEFAULT_PATH;
}

self.addEventListener("push", (event) => {
  let data = null;
  try {
    data = event.data ? event.data.json() : null;
  } catch {
    data = null;
  }
  const lang = data && data.lang === "ar" ? "ar" : "en";
  const notice = PUSH_NOTICE[lang];
  event.waitUntil(
    self.registration.showNotification(notice.title, {
      body: notice.body,
      icon: "/icons/icon-192.png",
      tag: PUSH_TAG,
      renotify: true,
      lang,
      dir: lang === "ar" ? "rtl" : "ltr",
      data: { path: consolePath(data && data.path) },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(consolePath(event.notification.data && event.notification.data.path), self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open === undefined) return self.clients.openWindow(target);
      return open
        .focus()
        .then((w) => (w && typeof w.navigate === "function" ? w.navigate(target) : w))
        .catch(() => self.clients.openWindow(target));
    }),
  );
});

// A browser may replace a subscription on its own (a key rotation at the push service). The new one
// is handed to the server under the same signed-in session; the old endpoint answers 410 to the next
// push and the server removes it then.
self.addEventListener("pushsubscriptionchange", (event) => {
  const old = event.oldSubscription;
  const key = old && old.options ? old.options.applicationServerKey : null;
  if (!key) return;
  event.waitUntil(
    self.registration.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: key })
      .then((sub) => {
        const json = sub.toJSON();
        return fetch("/api/v1/account/push/subscription", {
          method: "PUT",
          credentials: "same-origin",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
        });
      })
      .catch(() => undefined),
  );
});
