import { NextResponse, type NextRequest } from "next/server";

import {
  OIDC_BINDING_COOKIE,
  OIDC_BINDING_COOKIE_OPTIONS,
  continuePage,
  decodeBindingCookie,
  ssoReturnPath,
  type SsoOutcome,
} from "@/lib/oidc";
import { proxyLimitsFromEnv } from "@/lib/proxy-guard";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS, sessionMaxAgeSeconds } from "@/lib/session";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// Where the identity provider sends the browser back (ADR-0490). This URL is the one registered at
// every tenant's IdP and passed to the API as `--oidc-redirect-uri`.
//
// A cross-site top-level GET by design, so the proxy's provenance rule cannot apply; the binding
// cookie is what ties the request to the browser that started the flow. The code, the state and the
// binding go to the API in a POST body, and only a session token comes back, into the same httpOnly
// cookie the password login sets. Nothing from the API's refusal reaches the browser but which of
// four outcomes it was.

export const dynamic = "force-dynamic";

const CALLBACK_UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;

function back(req: NextRequest, outcome: SsoOutcome): NextResponse {
  const res = NextResponse.redirect(new URL(ssoReturnPath(outcome), req.url), 303);
  res.cookies.set(OIDC_BINDING_COOKIE, "", { ...OIDC_BINDING_COOKIE_OPTIONS, maxAge: 0 });
  return res;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const params = req.nextUrl.searchParams;
  // `access_denied` is the person declining at the IdP (RFC 6749 §4.1.2.1); every other error is
  // the IdP refusing the request, which the person cannot fix by retrying.
  const idpError = params.get("error");
  if (idpError !== null) return back(req, idpError === "access_denied" ? "cancelled" : "refused");
  const binding = decodeBindingCookie(req.cookies.get(OIDC_BINDING_COOKIE)?.value);
  if (binding === null) return back(req, "expired");
  const code = params.get("code");
  const state = params.get("state");
  if (code === null || code === "" || state === null || state === "") return back(req, "refused");

  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM_BASE_URL}/v1/auth/oidc/callback`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code, state, binding: binding.binding }),
      cache: "no-store",
      signal: AbortSignal.timeout(CALLBACK_UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    // A timeout and a refused connection are one outcome to the person: the API, not their
    // identity, is the problem, and both are worth retrying.
    return back(req, "unavailable");
  }
  if (upstream.status === 400 || upstream.status === 401) return back(req, "refused");
  if (!upstream.ok) return back(req, "unavailable");

  let issued: Record<string, unknown>;
  try {
    issued = (await upstream.json()) as Record<string, unknown>;
  } catch {
    return back(req, "unavailable");
  }
  const token = issued["token"];
  const expiresAt = issued["expiresAt"];
  const maxAge = typeof expiresAt === "string" ? sessionMaxAgeSeconds(expiresAt) : null;
  if (typeof token !== "string" || token === "" || maxAge === null) return back(req, "unavailable");

  const res = new NextResponse(continuePage(binding.next), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
  res.cookies.set(SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge });
  res.cookies.set(OIDC_BINDING_COOKIE, "", { ...OIDC_BINDING_COOKIE_OPTIONS, maxAge: 0 });
  return res;
}
