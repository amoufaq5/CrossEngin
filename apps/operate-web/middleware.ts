import { NextResponse, type NextRequest } from "next/server";

import { LOGIN_PATH, NEXT_PARAM, SESSION_COOKIE, safeNextPath } from "@/lib/session";

import {
  BANK_FEED_SDKS_ENV,
  type BankFeedSdk,
  FILE_STORAGE_ORIGIN_ENV,
  contentSecurityPolicy,
  parseBankFeedSdks,
  parseFileStorageOrigins,
} from "./security-headers.mjs";

/**
 * The page CSP with the file-storage origin added to `connect-src`, or null when none is configured
 * (ADR-0584). `next.config.mjs`'s `headers()` is evaluated at **build** time and baked into the
 * routes manifest, so a bucket named only at start-up could never reach it; this runs per request
 * and replaces that header on the pages behind the session gate, which are the only pages that
 * upload. A malformed value is refused at start-up by `instrumentation.ts`; here it falls back to no
 * extra origin, the closed direction.
 */
function storageAwarePolicy(): string | null {
  let origins: string[];
  let bankFeedSdks: BankFeedSdk[];
  try {
    origins = parseFileStorageOrigins(process.env[FILE_STORAGE_ORIGIN_ENV]);
  } catch {
    origins = [];
  }
  // The bank-feed widgets' sources (ADR-0616), on the same per-request header for the same reason.
  try {
    bankFeedSdks = parseBankFeedSdks(process.env[BANK_FEED_SDKS_ENV]);
  } catch {
    bankFeedSdks = [];
  }
  if (origins.length === 0 && bankFeedSdks.length === 0) return null;
  return contentSecurityPolicy({ development: process.env.NODE_ENV !== "production", fileStorageOrigins: origins, bankFeedSdks });
}

const STORAGE_AWARE_POLICY = storageAwarePolicy();

/** `NextResponse.next()`, carrying the storage-aware CSP when one is configured. */
function next(): NextResponse {
  const res = NextResponse.next();
  if (STORAGE_AWARE_POLICY !== null) res.headers.set("Content-Security-Policy", STORAGE_AWARE_POLICY);
  return res;
}

/**
 * The gate in front of every page and in front of the `/api` proxy.
 *
 * It checks only that the session cookie is PRESENT and non-empty, and deliberately does not
 * verify the JWT. Middleware runs on the edge runtime with no access to the signing key, and
 * the API verifies every token on every request anyway — so a check here would be a second,
 * weaker copy of a decision already made authoritatively one hop away, and the weaker copy is
 * the one a reader would start trusting.
 *
 * So the cookie's presence is a hint and never an authorization: a cookie holding an expired
 * or forged token passes here and is refused by the API, which `handleUnauthorized` turns back
 * into a redirect. What this exists for is that redirect's other half — without it an
 * unauthenticated browser renders the whole app shell and fires authenticated requests that
 * each come back 401.
 */
export function middleware(req: NextRequest): NextResponse {
  const authenticated = (req.cookies.get(SESSION_COOKIE)?.value ?? "").trim() !== "";
  const { pathname } = req.nextUrl;

  // `/login` is inside the matcher rather than excluded from it, so that both arms of the
  // login decision live in this one function: an unauthenticated request renders the form,
  // and an authenticated one is sent on rather than left sitting on a form it does not need.
  // Excluding the path would make the second arm unreachable from here; the loop the
  // exclusion would prevent is closed by this branch returning before the redirect below.
  if (pathname === LOGIN_PATH) {
    if (!authenticated) return next();
    return NextResponse.redirect(new URL(safeNextPath(req.nextUrl.searchParams.get(NEXT_PARAM)), req.url));
  }

  if (authenticated) return next();

  if (pathname.startsWith("/api/")) {
    // A JSON 401 and not a redirect. Every caller here is a `fetch`, which follows a redirect
    // by default — so a redirect would hand the client a 200 carrying the login page's HTML,
    // and `res.ok` would be true while `res.json()` threw a parse error on markup. The 401 is
    // the status the client already knows how to act on.
    return NextResponse.json(
      { error: "unauthenticated", detail: "No session cookie on this request." },
      { status: 401 },
    );
  }

  const url = new URL(LOGIN_PATH, req.url);
  // The attempted path, so login can return there. `search` is carried but the fragment is
  // not — a fragment never leaves the browser, so there is nothing here to preserve it from.
  url.searchParams.set(NEXT_PARAM, `${pathname}${req.nextUrl.search}`);
  return NextResponse.redirect(url);
}

export const config = {
  // Everything except the paths that must be reachable with no session by definition, and Next's
  // own build output:
  //
  // - `api/auth/` — the login and logout handlers.
  // - `request-access` and `api/request-access` — the public access-request page and its two
  //   handlers (ADR-0464), which a prospective customer reaches before any workspace exists for
  //   them. `api/request-access` has no trailing slash because the submit handler is that exact
  //   path and the terms handler sits under it. Both are prefixes, so `/request-accessX` is
  //   excluded too; nothing is served there, and the `/api` proxy refuses a request with no cookie
  //   on its own, so the overreach admits nothing.
  // - `careers/` and `api/careers/` — a workspace's public careers page and its handler (ADR-0564),
  //   which an applicant reaches with no account. Both are prefixes with a slash, so `/careersX` is
  //   still behind the gate.
  // - `unsubscribe` and `api/unsubscribe` — the page and handler an email's one-click unsubscribe
  //   link names (ADR-0572), reached by a mailbox provider or a person with no session. The handler
  //   has no trailing slash because it is that exact path; `/unsubscribeX` is excluded too and
  //   serves nothing.
  //
  // - `manifest.webmanifest`, `sw.js`, `offline.html` and `icons/` — what a browser fetches to
  //   install the console as an app, before anybody has signed in (ADR-0552). All are the same for
  //   every visitor. `PUBLIC_APP_PATHS` in `lib/pwa/app-manifest.ts` lists them and its test
  //   checks this matcher excludes each one.
  //
  // `/login` is handled above rather than excluded here. Any other file added under `public/` needs
  // its path adding to this list, or the browser's request for it is answered with a redirect to
  // the login form.
  matcher: [
    "/((?!api/auth/|api/request-access|request-access|api/careers/|careers/|api/unsubscribe|unsubscribe|_next/|favicon.ico|robots.txt|manifest.webmanifest|sw.js|offline.html|icons/).*)",
  ],
};
