import { NextResponse, type NextRequest } from "next/server";

import { proxyLimitsFromEnv, readCappedBody } from "@/lib/proxy-guard";
import {
  SAML_ACS_MAX_BYTES,
  SAML_BINDING_COOKIE,
  SAML_BINDING_COOKIE_OPTIONS,
  SAML_RELAY_STATE_RE,
  continuePage,
  decodeBindingCookie,
  isTenantIdSegment,
  ssoReturnPath,
  type SsoOutcome,
} from "@/lib/saml";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS, sessionMaxAgeSeconds } from "@/lib/session";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// The assertion consumer service (ADR-0576): where a tenant's identity provider posts the SAML
// response, by the HTTP-POST binding. `/api/auth/saml/acs/<tenantId>` is the URL each tenant's
// identity provider is configured with, derived by the API from `--saml-sp-base-url`.
//
// A cross-site form POST by design, so the provenance rule cannot apply; the binding cookie is what
// ties the post to the browser that started the sign-in. The response, the relay state and the
// binding go to the API, which verifies everything; only a session token comes back, into the same
// httpOnly cookie the password login sets, and the success page navigates on same-site (the
// session cookie is SameSite=Strict, so a redirect continuing this cross-site POST would not carry it).

export const dynamic = "force-dynamic";

const ACS_UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;

function back(req: NextRequest, outcome: SsoOutcome): NextResponse {
  const res = NextResponse.redirect(new URL(ssoReturnPath(outcome), req.url), 303);
  res.cookies.set(SAML_BINDING_COOKIE, "", { ...SAML_BINDING_COOKIE_OPTIONS, maxAge: 0 });
  return res;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ tenant: string }> },
): Promise<NextResponse> {
  const { tenant } = await context.params;
  if (!isTenantIdSegment(tenant)) return back(req, "refused");
  const binding = decodeBindingCookie(req.cookies.get(SAML_BINDING_COOKIE)?.value);
  if (binding === null) return back(req, "expired");
  const read = await readCappedBody(req, SAML_ACS_MAX_BYTES);
  if (!read.ok) return back(req, "refused");
  const form = new URLSearchParams(new TextDecoder().decode(read.bytes));
  const samlResponse = form.get("SAMLResponse");
  const relayState = form.get("RelayState");
  if (
    samlResponse === null ||
    samlResponse === "" ||
    relayState === null ||
    !SAML_RELAY_STATE_RE.test(relayState)
  ) {
    return back(req, "refused");
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM_BASE_URL}/v1/auth/saml/acs`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        tenantId: tenant,
        samlResponse,
        relayState,
        binding: binding.binding,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(ACS_UPSTREAM_TIMEOUT_MS),
    });
  } catch {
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
  res.cookies.set(SAML_BINDING_COOKIE, "", { ...SAML_BINDING_COOKIE_OPTIONS, maxAge: 0 });
  return res;
}
