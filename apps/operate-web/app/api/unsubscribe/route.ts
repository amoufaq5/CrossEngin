import { NextResponse, type NextRequest } from "next/server";

import { isUpstreamTimeout, proxyLimitsFromEnv, readCappedBody } from "@/lib/proxy-guard";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// RFC 8058 one-click unsubscribe (ADR-0572). A notice email's `List-Unsubscribe` names this address,
// because the console's origin is the one a deployment configures for links; the server's endpoint
// is served in front of its gateway, with no account.
//
// POST is the one-click: a mailbox provider sends `List-Unsubscribe=One-Click` from its own servers,
// with no cookie and no `Origin`, so the cross-site check every other POST here makes is not made —
// the token *is* the authority, and what it allows (turning one kind of notice off for one person)
// is what that person may do anyway. GET never acts: RFC 8058 forbids it, because a link scanner
// opening every URL in a message would otherwise unsubscribe everybody. A person who opens the link
// in a browser is sent to a page that asks before acting.

export const dynamic = "force-dynamic";

const TOKEN = /^[1-9][0-9]{0,5}\.[A-Za-z0-9_-]{40,400}$/;
const BODY_MAX_BYTES = 4 * 1024;
const UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;

function answer(status: number, body: unknown): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("cache-control", "no-store");
  return res;
}

export function GET(req: NextRequest): NextResponse {
  const token = req.nextUrl.searchParams.get("t") ?? "";
  const page = new URL("/unsubscribe", req.url);
  if (TOKEN.test(token)) page.searchParams.set("t", token);
  return NextResponse.redirect(page, 303);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const token = req.nextUrl.searchParams.get("t") ?? "";
  // A malformed token answers what a forged one does upstream: the same 200, so the shape of a
  // rejection says nothing about what a valid link looks like.
  if (!TOKEN.test(token)) return answer(200, { status: "unsubscribed" });
  const read = await readCappedBody(req, BODY_MAX_BYTES);
  if (!read.ok) return answer(413, { error: "invalid_request" });
  let upstream: Response;
  try {
    upstream = await fetch(
      `${UPSTREAM_BASE_URL}/v1/public/notifications/unsubscribe?t=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: read.bytes,
        cache: "no-store",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    );
  } catch (err) {
    if (isUpstreamTimeout(err)) return answer(504, { error: "upstream_timeout" });
    // The error is not included: it can name internal hosts and ports.
    return answer(502, { error: "upstream_unreachable" });
  }
  let doc: unknown = null;
  try {
    doc = await upstream.json();
  } catch {
    doc = null;
  }
  const o = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>) : {};
  // The server's answer is forwarded as a code, never its wording.
  return answer(
    upstream.status,
    upstream.status === 200
      ? { status: "unsubscribed" }
      : { error: typeof o["error"] === "string" ? o["error"] : "unknown" },
  );
}
