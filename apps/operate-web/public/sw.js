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
