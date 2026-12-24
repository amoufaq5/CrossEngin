import { NextResponse, type NextRequest } from "next/server";

import { proxyLimitsFromEnv } from "@/lib/proxy-guard";
import { isTenantIdSegment } from "@/lib/saml";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// A tenant's SAML service-provider metadata (ADR-0576), at the URL that is also its entity ID, so an
// identity provider can import the service provider by URL. Public: it carries the entity ID and the
// ACS URL and nothing else. The API builds it; this only relays it.

export const dynamic = "force-dynamic";

const UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ tenant: string }> },
): Promise<NextResponse> {
  const { tenant } = await context.params;
  if (!isTenantIdSegment(tenant)) return new NextResponse("Not found", { status: 404 });
  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM_BASE_URL}/v1/auth/saml/metadata/${tenant}`, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return new NextResponse("The API could not be reached.", { status: 502 });
  }
  if (!upstream.ok)
    return new NextResponse("Not found", { status: upstream.status === 404 ? 404 : 502 });
  return new NextResponse(await upstream.text(), {
    status: 200,
    headers: {
      "content-type": "application/samlmetadata+xml; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}
