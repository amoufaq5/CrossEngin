# ADR-0552: The console can be installed as an app

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0358, ADR-0447, ADR-0532 |

## Context

The owner chose two apps for now: the pharma CRM ships to the app stores in its own Capacitor
shell, and the ERP console is offered as an installable web app. The console had none of what a
browser needs to offer an install: no web app manifest, no icons, no service worker, and no
`public/` directory at all. It is a Next.js app whose pages need its server (the session cookie,
the `/api` proxy and the middleware gate), so it cannot be bundled into an offline shell the way
the CRM is, and a store app that only wraps the website risks Apple's minimum-functionality rule.

Two facts constrain what the installable app may do. The middleware sends every request without a
session cookie to the login form, and a browser fetches the manifest, the icons and the service
worker before anybody has signed in. And one phone or shared computer can be signed in by two
people in turn, so anything a service worker keeps from a signed-in page would be shown to the next
person.

## Decision

The console serves what an install needs, and nothing it serves to a signed-in person is kept on
the device.

- `app/manifest.ts` serves `/manifest.webmanifest`, built by `appManifest(locale)` in
  `lib/pwa/app-manifest.ts`: standalone, scope and start `/`, a 192 and a 512 icon and a maskable
  512, the product name, and the description in the reader's language and direction (from the same
  `ce_locale` cookie and `Accept-Language` the layout reads).
- The icons are rendered from the brand master (`public/icons/mark.svg`, a copy of the website's
  `brand/master/mark.svg`) as PNGs on white, the maskable one with the mark inside the central 50%.
  `apple-touch-icon.png` and a 32-pixel favicon sit beside them; the layout names them, sets
  `appleWebApp` and a white theme colour matching the shell bar.
- `public/sw.js` precaches only `/offline.html`, the mark and one icon, all public and identical for
  every visitor. It answers only page navigations, and only when the network cannot be reached, with
  the offline page; every other request, the `/api` proxy included, is left to the browser. It
  deletes any older cache of its own on activation.
- `public/offline.html` is static, says the same thing in English and Arabic, and says that nothing
  the person looked at is stored on the device.
- `ServiceWorkerRegistration` registers the worker in production only; a refused registration is
  ignored, since the console works the same without it.
- The middleware matcher excludes `manifest.webmanifest`, `sw.js`, `offline.html` and `icons/`.
  `PUBLIC_APP_PATHS` lists them, and a test checks the matcher lets each through, still gates the
  pages and the proxy, and lets through every file the worker precaches.

The Content-Security-Policy is unchanged: `worker-src` falls back to `script-src 'self'` and
`manifest-src` to `default-src 'self'`, both measured below.

## Alternatives considered

- **A store app wrapping the hosted console (Capacitor with `server.url`).**
  - **Pros:** in the App Store and Play Store.
  - **Cons:** Apple often rejects an app that only wraps a website; it needs store accounts, signing
    and review for no capability the browser does not already give.
  - **Why not:** the owner chose the installable web app for now; the combined store app is the
    later route, once the ERP and the CRM share a sign-in.
- **Cache pages and API answers for offline reading.**
  - **Pros:** some use with no connection.
  - **Cons:** a cached page outlives a sign-out and is shown to the next person on the device; ERP
    figures shown from a cache are stale without saying so.
  - **Why not:** the console's value is the current record, and the CRM is the offline app.
- **`app/icon.png` and `app/apple-icon.png` (Next's file conventions).**
  - **Why not:** they are served at hashed paths the middleware would have to match by pattern; one
    `icons/` prefix is simpler to exclude and to test.

## Consequences

- Android, desktop Chrome and Edge offer to install the console; iPhone and iPad install it from
  Safari's Share menu.
- The installed app is the same website in its own window: no offline use beyond the offline page.
- Push notifications to an installed console are not built. The notification stack can send through
  Firebase but has nowhere to record a device's push token.
- An installed app keeps the manifest it was installed with, so its description stays in the
  language chosen at install time.

## Verification

- Offline: 9 new tests (manifest shape and Arabic, icons exist at their stated sizes read from the
  PNG header, the gate lets every install file and every precached file through and still gates
  `/`, `/e/accounts`, `/api/v1/accounts`, `/swx`, `/iconsx`, and the worker's install, activate and
  fetch behaviour against a fake worker global). Removing `icons/` from the matcher fails two of
  them. All 3574 web tests pass; `tsc` and `next build` are clean.
- Live, on the production build with no session: `/manifest.webmanifest` 200
  `application/manifest+json` (Arabic description and `rtl` with `ce_locale=ar`), `/sw.js`,
  `/offline.html` and `/icons/icon-192.png` 200, and `/` still 307 to `/login`. In headless
  Chromium at phone size: the worker registered with scope `/`, `Page.getInstallabilityErrors`
  returned none, navigating to `/e/accounts` offline showed the English and Arabic offline page,
  and the worker's cache held exactly `/offline.html`, `/icons/mark.svg` and `/icons/icon-192.png`.
- Not verified: installing on a real phone, iOS Safari's Add to Home Screen.

## Open questions

- Push notifications to an installed console (a device-token store and a subscribe route).
- An install hint in the console for iPhone users, who get no prompt.
