import { NextResponse, type NextRequest } from "next/server";

import {
  CROSS_SITE_REFUSAL_DETAIL,
  crossSiteRefusal,
  isUpstreamTimeout,
  provenanceOf,
  proxyLimitsFromEnv,
  readCappedBody,
} from "@/lib/proxy-guard";
import { UPSTREAM_BASE_URL } from "@/lib/upstream";

// The public careers page's reads and its application (ADR-0564). Like the access-request handler
// this carries no credential: the server's careers intake is served in front of its gateway, and a
// visitor's session cookie for some workspace has nothing to do with applying for a job. The path is
// rebuilt from segments this handler checks, so nothing but the four careers addresses is reachable:
// the listing, a job, an application, and a consent withdrawal (ADR-0570).

export const dynamic = "force-dynamic";

/**
 * The server's own cap with a CV (`CAREERS_MAX_BODY_BYTES_WITH_CV`, a 2 MiB file in base64 beside
 * the form), rounded up. Refused here first so an anonymous caller costs this process no more.
 */
const CAREERS_BODY_MAX_BYTES = 3 * 1024 * 1024;

const CAREERS_UPSTREAM_TIMEOUT_MS = proxyLimitsFromEnv(process.env).upstreamTimeoutMs;

/** A withdrawal carries a record id and a token; nothing near this size is one. */
const WITHDRAWAL_BODY_MAX_BYTES = 4 * 1024;

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

/** The path of a consent withdrawal, the one POST that is not an application. */
const WITHDRAWAL_SEGMENT = "consent-withdrawals";

/**
 * `slug`, `slug/jobs/id`, `slug/jobs/id/applications` or `slug/consent-withdrawals`, or null for
 * anything else.
 */
function careersPath(segments: readonly string[]): string | null {
  if (!segments.every((s) => SEGMENT.test(s))) return null;
  if (segments.length === 1) return segments[0] ?? null;
  if (segments.length === 2 && segments[1] === WITHDRAWAL_SEGMENT) return segments.join("/");
  if (segments.length === 3 && segments[1] === "jobs") return segments.join("/");
  if (segments.length === 4 && segments[1] === "jobs" && segments[3] === "applications")
    return segments.join("/");
  return null;
}

function answer(status: number, body: unknown, retryAfter: string | null = null): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("cache-control", "no-store");
  if (retryAfter !== null && /^\d{1,6}$/.test(retryAfter.trim()))
    res.headers.set("retry-after", retryAfter.trim());
  return res;
}

interface Ctx {
  params: Promise<{ path: string[] }>;
}

export async function GET(_req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const path = careersPath((await params).path);
  if (path === null || path.endsWith("/applications") || path.endsWith(`/${WITHDRAWAL_SEGMENT}`)) {
    return answer(404, { error: "careers_not_found" });
  }
  return forward("GET", path, null);
}

export async function POST(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  // A page elsewhere posting here would apply in a visitor's name; refused before anything is read.
  const refusal = crossSiteRefusal(provenanceOf(req));
  if (refusal !== null)
    return answer(403, {
      error: "cross_site_request",
      detail: CROSS_SITE_REFUSAL_DETAIL,
      fields: [],
    });
  const path = careersPath((await params).path);
  if (path === null) return answer(404, { error: "careers_not_found" });
  const withdrawal = path.endsWith(`/${WITHDRAWAL_SEGMENT}`);
  if (!withdrawal && !path.endsWith("/applications"))
    return answer(404, { error: "careers_not_found" });
  const read = await readCappedBody(
    req,
    withdrawal ? WITHDRAWAL_BODY_MAX_BYTES : CAREERS_BODY_MAX_BYTES,
  );
  if (!read.ok) return answer(413, { error: "careers_application_too_large", fields: [] });
  return forward("POST", path, read.bytes);
}

async function forward(
  method: "GET" | "POST",
  path: string,
  body: Uint8Array<ArrayBuffer> | null,
): Promise<NextResponse> {
  let upstream: Response;
  let doc: unknown = null;
  try {
    upstream = await fetch(`${UPSTREAM_BASE_URL}/v1/public/careers/${path}`, {
      method,
      headers: {
        accept: "application/json",
        ...(body !== null ? { "content-type": "application/json" } : {}),
      },
      ...(body !== null ? { body } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(CAREERS_UPSTREAM_TIMEOUT_MS),
    });
    try {
      doc = await upstream.json();
    } catch (err) {
      if (isUpstreamTimeout(err)) throw err;
      doc = null;
    }
  } catch (err) {
    if (isUpstreamTimeout(err)) return answer(504, { error: "upstream_timeout" });
    // The error is not included: it can name internal hosts and ports.
    return answer(502, { error: "upstream_unreachable" });
  }
  if (method === "GET") {
    // The listing and a job are public by design: forwarded as the server wrote them.
    return answer(upstream.status, doc ?? {});
  }
  // An application's answer is a code and the fields to fix, and never the server's own wording.
  const o = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>) : {};
  const fields = Array.isArray(o["fields"])
    ? (o["fields"] as unknown[]).filter((f): f is string => typeof f === "string" && f.length <= 80)
    : [];
  return answer(
    upstream.status,
    upstream.status === 202
      ? { status: "received" }
      : { error: typeof o["error"] === "string" ? o["error"] : "unknown", fields },
    upstream.headers.get("retry-after"),
  );
}
