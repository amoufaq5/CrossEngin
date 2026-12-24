import { NextResponse, type NextRequest } from "next/server";

import {
  OIDC_BINDING_COOKIE,
  OIDC_BINDING_COOKIE_OPTIONS,
  OIDC_BINDING_MAX_AGE_SECONDS,
  bindingHash,
  encodeBindingCookie,
  isNavigableAuthorizationUrl,
  newBinding,
} from "@/lib/oidc";
import {
  CROSS_SITE_REFUSAL_DETAIL,
  crossSiteRefusal,
  isUpstreamTimeout,
  provenanceOf,
  proxyLimitsFromEnv,
  readCappedBody,
} from "@/lib/proxy-guard";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// Starts a single sign-on (ADR-0490): asks the API for the workspace's authorization URL, and keeps
// the browser binding in a cookie on the browser that asked. The page then navigates to the URL.
//
// A POST from the login page rather than a link, so the provenance check applies: a page elsewhere
// starting sign-ins in a visitor's browser would set this cookie for a flow the visitor never began.

export const dynamic = "force-dynamic";

const START_BODY_MAX_BYTES = 4 * 1024;
const START_UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;

const fail = (status: number, error: string): NextResponse =>
  NextResponse.json({ ok: false, error }, { status });

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (crossSiteRefusal(provenanceOf(req)) !== null) return fail(403, CROSS_SITE_REFUSAL_DETAIL);
  const read = await readCappedBody(req, START_BODY_MAX_BYTES);
  if (!read.ok) return fail(400, "Enter the workspace to sign in to.");
  let tenant = "";
  let next = "/";
  try {
    const body = JSON.parse(new TextDecoder().decode(read.bytes)) as Record<string, unknown>;
    if (typeof body["tenant"] === "string") tenant = body["tenant"].trim();
    if (typeof body["next"] === "string") next = body["next"];
  } catch {
    return fail(400, "Enter the workspace to sign in to.");
  }
  if (tenant === "" || tenant.length > 200) return fail(400, "Enter the workspace to sign in to.");

  const binding = newBinding();
  const query = new URLSearchParams({ tenant, binding_hash: bindingHash(binding) });
  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM_BASE_URL}/v1/auth/oidc/start?${query.toString()}`, {
      method: "GET",
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(START_UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    return fail(
      isUpstreamTimeout(err) ? 504 : 502,
      "The API could not be reached. Try again shortly.",
    );
  }
  if (upstream.status === 404) return fail(404, "This workspace does not offer single sign-on.");
  if (!upstream.ok)
    return fail(
      upstream.status === 503 ? 503 : 502,
      "Single sign-on could not be started. Try again shortly.",
    );
  let answered: unknown;
  try {
    answered = await upstream.json();
  } catch {
    return fail(502, "Single sign-on could not be started. Try again shortly.");
  }
  const url = (answered as Record<string, unknown> | null)?.["authorizationUrl"];
  if (!isNavigableAuthorizationUrl(url))
    return fail(502, "Single sign-on could not be started. Try again shortly.");

  const res = NextResponse.json({ ok: true, authorizationUrl: url });
  res.cookies.set(OIDC_BINDING_COOKIE, encodeBindingCookie(binding, next), {
    ...OIDC_BINDING_COOKIE_OPTIONS,
    maxAge: OIDC_BINDING_MAX_AGE_SECONDS,
  });
  return res;
}
