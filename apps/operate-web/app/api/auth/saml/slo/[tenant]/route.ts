import { NextResponse, type NextRequest } from "next/server";

import { proxyLimitsFromEnv } from "@/lib/proxy-guard";
import { isTenantIdSegment, ssoReturnPath, type SsoOutcome } from "@/lib/saml";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS } from "@/lib/session";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// A tenant's SAML SingleLogoutService (ADR-0581), by the HTTP-Redirect binding:
// `/api/auth/saml/slo/<tenantId>` is the URL the API publishes in the tenant's metadata.
//
// Two messages arrive here. An identity provider's signed LogoutRequest: the API verifies it, ends
// the named person's sessions, and answers a signed LogoutResponse URL, which this route sends the
// browser to. And the identity provider's LogoutResponse to a sign-out this app started: the
// sessions ended before the browser left, so this only tells the person whether the identity
// provider confirmed its own.
//
// The query is relayed as received, byte for byte, because the Redirect binding signs the URL-encoded
// octets: re-encoding it here would break a valid signature. The API verifies everything.
//
// A refused message changes nothing here, and deliberately does not clear the cookie: this is a GET
// any page can link to, so clearing on a message nobody could verify would hand every site a way to
// sign this app's visitors out.

export const dynamic = "force-dynamic";

const SLO_UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;
/** A Redirect-binding query is a deflated message and a signature; anything longer is not one. */
const SLO_MAX_QUERY_BYTES = 16 * 1024;

function toLogin(req: NextRequest, outcome: SsoOutcome, clearSession: boolean): NextResponse {
  const res = NextResponse.redirect(new URL(ssoReturnPath(outcome), req.url), 303);
  if (clearSession) res.cookies.set(SESSION_COOKIE, "", { ...SESSION_COOKIE_OPTIONS, maxAge: 0 });
  return res;
}

function isNavigableUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ tenant: string }> },
): Promise<NextResponse> {
  const { tenant } = await context.params;
  if (!isTenantIdSegment(tenant)) return new NextResponse("Not found", { status: 404 });
  const raw = req.url;
  const query = raw.includes("?") ? (raw.slice(raw.indexOf("?") + 1).split("#")[0] ?? "") : "";
  if (query === "" || query.length > SLO_MAX_QUERY_BYTES) return toLogin(req, "unavailable", false);

  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM_BASE_URL}/v1/auth/saml/slo/${tenant}?${query}`, {
      method: "GET",
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(SLO_UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return toLogin(req, "unavailable", false);
  }
  if (!upstream.ok) return toLogin(req, "unavailable", false);
  let body: Record<string, unknown>;
  try {
    body = (await upstream.json()) as Record<string, unknown>;
  } catch {
    return toLogin(req, "unavailable", false);
  }

  if (body["kind"] === "logout_request") {
    const url = body["redirectUrl"];
    // The person's sessions ended on the API; this browser's cookie goes with them.
    if (typeof url !== "string" || !isNavigableUrl(url)) return toLogin(req, "signed_out", true);
    const res = NextResponse.redirect(url, 303);
    res.cookies.set(SESSION_COOKIE, "", { ...SESSION_COOKIE_OPTIONS, maxAge: 0 });
    return res;
  }
  if (body["kind"] === "logout_response") {
    return toLogin(req, body["completed"] === true ? "signed_out" : "logout_unconfirmed", true);
  }
  return toLogin(req, "unavailable", false);
}
