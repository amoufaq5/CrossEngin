// The login page's half of single sign-on (ADR-0490): which outcome a return to `/login` reports,
// and its sentence. Separate from `lib/oidc.ts` because the login page is a client component and
// that module imports `node:crypto`.

import { LOGIN_PATH } from "@/lib/session";

/** Why a sign-in came back to the login page. One word each; the page owns the sentences. */
export const SSO_OUTCOMES = ["refused", "unavailable", "cancelled", "expired"] as const;
export type SsoOutcome = (typeof SSO_OUTCOMES)[number];

export const SSO_PARAM = "sso";

const SSO_NOTICE: Readonly<Record<SsoOutcome, string>> = {
  refused:
    "Single sign-on did not admit you to this workspace. Your identity provider account must use an " +
    "address the workspace allows, and an administrator must have given that address access.",
  unavailable: "Single sign-on could not be completed right now. Try again shortly.",
  cancelled: "Single sign-on was cancelled at the identity provider.",
  expired: "That sign-in took too long or was started in another browser. Start it again.",
};

export function ssoReturnPath(outcome: SsoOutcome): string {
  return `${LOGIN_PATH}?${SSO_PARAM}=${outcome}`;
}

/** The notice the login page shows for a `location.search`, or `null`. */
export function ssoNotice(search: string): string | null {
  const v = new URLSearchParams(search).get(SSO_PARAM);
  return v !== null && (SSO_OUTCOMES as readonly string[]).includes(v) ? SSO_NOTICE[v as SsoOutcome] : null;
}

