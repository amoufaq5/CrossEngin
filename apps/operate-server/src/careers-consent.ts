import { createHmac, timingSafeEqual } from "node:crypto";

import {
  CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO,
  deriveCareersConsentWithdrawalKey,
  type PepperRing,
} from "@crossengin/crypto";

/*
 * The signed link an applicant follows, with no account, to take back their talent-pool consent and
 * have their details anonymised (ADR-0570).
 *
 * The token is HMAC-SHA256 over the purpose, the tenant id and the candidate id, under a key derived
 * per tenant from the credential pepper (`deriveCareersConsentWithdrawalKey`). It names the pepper
 * version it was signed under, so a pepper rotation that keeps the old version retired (ADR-0482)
 * does not break a link an applicant was sent before it. It carries no expiry: a withdrawal must be
 * possible for as long as the data it withdraws is kept, which is the tenant's talent-pool months
 * (36 at most), and once the candidate is anonymised the link has nothing left to act on.
 *
 * What the link lets its holder do is anonymise one candidate in one company — which is what the
 * applicant may ask for anyway. A forwarded link is therefore a person's right exercised by someone
 * they gave the link to, never access to anything: the route answers the same for every token and
 * shows nothing about the candidate.
 */

const TOKEN = /^([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{43})$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function mac(pepper: string, tenantId: string, candidateId: string): Buffer {
  const key = deriveCareersConsentWithdrawalKey(new TextEncoder().encode(pepper), tenantId);
  // Canonical JSON of an array, never a delimiter join: a candidate id is a record id and a tenant id a
  // uuid today, and the signature must not rest on what characters either can never contain.
  const message = JSON.stringify([
    CAREERS_CONSENT_WITHDRAWAL_DERIVATION_INFO,
    tenantId,
    candidateId,
  ]);
  return createHmac("sha256", key).update(message, "utf8").digest();
}

/** `<pepper version>.<base64url HMAC>` for one tenant's candidate, under the ring's current pepper. */
export function signConsentWithdrawalToken(
  ring: PepperRing,
  tenantId: string,
  candidateId: string,
): string {
  if (!RECORD_ID.test(candidateId))
    throw new Error("a withdrawal link needs the candidate's record id");
  return `${ring.version.toString()}.${mac(ring.pepper, tenantId, candidateId).toString("base64url")}`;
}

/**
 * Whether the token was signed for exactly this tenant and candidate under the ring's current pepper
 * or one it keeps as retired. Constant-time on the MAC; never throws, so a malformed token is just
 * `false` and the route's answer does not change.
 */
export function verifyConsentWithdrawalToken(
  ring: PepperRing,
  tenantId: string,
  candidateId: string,
  token: string,
): boolean {
  const m = TOKEN.exec(token);
  if (m === null || !RECORD_ID.test(candidateId) || tenantId === "") return false;
  const version = Number(m[1]);
  const pepper = version === ring.version ? ring.pepper : (ring.retired.get(version) ?? null);
  if (pepper === null) return false;
  const presented = Buffer.from(m[2] ?? "", "base64url");
  let expected: Buffer;
  try {
    expected = mac(pepper, tenantId, candidateId);
  } catch {
    return false;
  }
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * The console path the link opens: the careers app's withdrawal page for one company, with the
 * candidate and the token in the URL's **fragment** (ADR-0573). A browser never sends a fragment to a
 * server — not in the request line, not in a `Referer` — so neither part reaches an edge proxy's
 * access log, a CDN's log or the console's own; the page reads them in the browser and posts them in a
 * body. ADR-0570's links put both in the query, and those are in emails already sent: the page still
 * reads `?c=&t=`, so they keep working, and only new links use the fragment.
 */
export function careersWithdrawalPath(slug: string, candidateId: string, token: string): string {
  if (!SLUG.test(slug)) throw new Error("a withdrawal link needs the workspace's slug");
  return `/careers/${slug}/withdraw#c=${encodeURIComponent(candidateId)}&t=${encodeURIComponent(token)}`;
}

/**
 * The absolute link to send an applicant: `origin` is the console's public origin (the deployment's
 * `--console-url`, or the request's own), with no trailing slash.
 */
export function careersWithdrawalLink(input: {
  readonly origin: string;
  readonly slug: string;
  readonly tenantId: string;
  readonly candidateId: string;
  readonly ring: PepperRing;
}): string {
  const origin = input.origin.replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#\s]+$/.test(origin))
    throw new Error("a withdrawal link needs an http(s) origin with no path");
  const token = signConsentWithdrawalToken(input.ring, input.tenantId, input.candidateId);
  return `${origin}${careersWithdrawalPath(input.slug, input.candidateId, token)}`;
}
