// The login page's half of single sign-on (ADR-0490): which outcome a return to `/login` reports,
// and its sentence. Separate from `lib/oidc.ts` because the login page is a client component and
// that module imports `node:crypto`.

import { LOGIN_PATH } from "@/lib/session";
import { tr } from "@/lib/i18n";

/**
 * Why a sign-in — or, since ADR-0581, a SAML single logout — came back to the login page. One word
 * each; the page owns the sentences. `signed_out` and `logout_unconfirmed` both follow a sign-out whose
 * sessions have already ended here; the second says the identity provider did not confirm its own.
 */
export const SSO_OUTCOMES = [
  "refused",
  "unavailable",
  "cancelled",
  "expired",
  "signed_out",
  "logout_unconfirmed",
] as const;
export type SsoOutcome = (typeof SSO_OUTCOMES)[number];

export const SSO_PARAM = "sso";

const SSO_NOTICE: Readonly<Record<SsoOutcome, string>> = {
  refused: tr("oidcNotice.singleSignDidNotAdmit"),
  unavailable: tr("oidcNotice.singleSignCouldNotCompleted"),
  cancelled: tr("oidcNotice.singleSignWasCancelledIdentity"),
  expired: tr("oidcNotice.signTookTooLongWas"),
  signed_out: tr("oidcNotice.signedOut"),
  logout_unconfirmed: tr("oidcNotice.logoutUnconfirmed"),
};

export function ssoReturnPath(outcome: SsoOutcome): string {
  return `${LOGIN_PATH}?${SSO_PARAM}=${outcome}`;
}

/** The notice the login page shows for a `location.search`, or `null`. */
export function ssoNotice(search: string): string | null {
  const v = new URLSearchParams(search).get(SSO_PARAM);
  return v !== null && (SSO_OUTCOMES as readonly string[]).includes(v)
    ? SSO_NOTICE[v as SsoOutcome]
    : null;
}
