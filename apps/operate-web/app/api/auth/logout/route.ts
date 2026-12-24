import { NextResponse, type NextRequest } from "next/server";

import { CROSS_SITE_REFUSAL_DETAIL, crossSiteRefusal, provenanceOf } from "@/lib/proxy-guard";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS } from "@/lib/session";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// Ends the session on the API, then drops the cookie.
//
// Clearing the cookie alone used to be the whole of sign-out, on the stated ground that the API's
// tokens are stateless so there was nothing server-side to end. That made a copied token valid
// until it expired whatever its holder did here. The API now keeps a per-person session generation
// that `POST /v1/account/logout` advances, which ends **every** session that person holds — the
// cost of a counter over a token denylist, said rather than hidden.
//
// The upstream call is best-effort with a short bound and the cookie is cleared whatever it
// answers: a sign-out the browser cannot complete because the API is down would leave the user
// signed in on the one device they are trying to leave, which is the worse of the two failures.
// `ended` in the body says which happened, and the shell's sign-out button reads it, so a failed
// upstream call tells the user their other sessions may still be live (ADR-0478).
//
// SAML single logout (ADR-0581): it first asks `POST /v1/account/saml-logout`. Where the person's
// workspace signs in through a SAML identity provider with a logout URL and service-provider keys,
// that route ends the sessions itself and answers a signed LogoutRequest URL, returned here as
// `identityProviderUrl` for the shell to navigate to. Anywhere else it ends nothing and says so, and
// the ordinary sign-out runs as before.

export const dynamic = "force-dynamic";

const LOGOUT_UPSTREAM_TIMEOUT_MS = 5_000;

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Refused cross-site for the proxy's reason: a sibling subdomain is same-site, and a page there
  // could otherwise sign every visitor out of the console.
  const refusal = crossSiteRefusal(provenanceOf(req));
  if (refusal !== null) {
    return NextResponse.json({ ok: false, error: CROSS_SITE_REFUSAL_DETAIL }, { status: 403 });
  }
  const token = (req.cookies.get(SESSION_COOKIE)?.value ?? "").trim();
  const saml = token === "" ? null : await samlLogout(token);
  const ended = saml !== null ? true : token === "" ? false : await endUpstreamSessions(token);
  const res = NextResponse.json({
    ok: true,
    ended,
    ...(saml !== null ? { identityProviderUrl: saml } : {}),
  });
  // Cleared by overwriting with an empty value under the *same* attributes rather than by
  // name alone: a browser matches a deletion to the cookie it is clearing on name, path and
  // domain, so a clear issued with a different path leaves the original in place.
  res.cookies.set(SESSION_COOKIE, "", { ...SESSION_COOKIE_OPTIONS, maxAge: 0 });
  return res;
}

// Declared after the handler so the cross-site refusal is the first thing in this file that can
// act, which `app/api/guards.test.ts`' M-07 fence reads by position.
/**
 * The identity provider's logout URL when SAML single logout ended this person's sessions, else
 * `null` — not mounted, not applicable, or unreachable, all of which leave the ordinary sign-out to run.
 */
async function samlLogout(token: string): Promise<string | null> {
  try {
    const res = await fetch(`${UPSTREAM_BASE_URL}/v1/account/saml-logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(LOGOUT_UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { redirectUrl?: unknown } | null;
    const url = body?.redirectUrl;
    return typeof url === "string" && isNavigableUrl(url) ? url : null;
  } catch {
    return null;
  }
}

function isNavigableUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

async function endUpstreamSessions(token: string): Promise<boolean> {
  try {
    const res = await fetch(`${UPSTREAM_BASE_URL}/v1/account/logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(LOGOUT_UPSTREAM_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
