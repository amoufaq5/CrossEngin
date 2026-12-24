"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent, type ReactElement } from "react";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import { ssoNotice } from "@/lib/oidc-notice";
import { NEXT_PARAM, REQUEST_ACCESS_PATH, safeNextPath, signOutNotice } from "@/lib/session";
import { tr, trn } from "@/lib/i18n";

/**
 * One generic failure. The API refuses to distinguish an unknown email from a wrong password
 * and `/api/auth/login` refuses to echo its `detail`, so there is one message here too — a
 * third layer narrowing it would be the only one that leaked.
 */
const REFUSED = tr("login.thoseCredentialsWereNotAccepted");

export default function LoginPage(): ReactElement {
  const [tenant, setTenant] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read after mount, from `window.location`, for the same static-prerender reason as `next` below.
  const [signedOutNotice, setSignedOutNotice] = useState<string | null>(null);
  const [ssoBusy, setSsoBusy] = useState<"oidc" | "saml" | null>(null);
  useEffect(() => {
    setSignedOutNotice(signOutNotice(window.location.search) ?? ssoNotice(window.location.search));
  }, []);

  // Single sign-on (ADR-0490). Needs only the workspace: the API answers that workspace's identity
  // provider, and this page then hands the whole browser to it. A deployment that does not serve
  // SSO answers "not available" here, which is the one round trip a person pays to learn it.
  // SAML (ADR-0576) starts the same way at its own route, which answers the same `authorizationUrl`.
  async function startSso(kind: "oidc" | "saml"): Promise<void> {
    if (ssoBusy !== null || busy) return;
    if (tenant.trim() === "") {
      setError(tr("login.enterWorkspaceFirstThenChoose"));
      return;
    }
    setSsoBusy(kind);
    setError(null);
    try {
      const params = new URLSearchParams(window.location.search);
      const res = await fetch(`/api/auth/${kind}/start`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ tenant, next: safeNextPath(params.get(NEXT_PARAM)) }),
      });
      const body = (await res.json().catch(() => null)) as {
        authorizationUrl?: unknown;
        error?: unknown;
      } | null;
      if (res.ok && typeof body?.authorizationUrl === "string") {
        window.location.href = body.authorizationUrl;
        return;
      }
      setError(
        typeof body?.error === "string" ? body.error : tr("login.singleSignCouldNotStarted"),
      );
    } catch {
      setError(tr("common.couldNotReachServerCheck"));
    }
    setSsoBusy(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);

    let res: Response;
    try {
      res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        // A POST body, so the password never reaches a URL, a referrer or an access log.
        body: JSON.stringify({ tenant, email, password }),
      });
    } catch {
      setError(tr("common.couldNotReachServerCheck"));
      setBusy(false);
      return;
    }

    if (!res.ok) {
      const detail =
        res.status === 502 || res.status === 504 ? tr("login.apiNotReachableTryAgain") : REFUSED;
      setError(detail);
      setPassword("");
      setBusy(false);
      return;
    }

    // A FULL DOCUMENT LOAD, not `router.push`. `lib/schema.ts`, `lib/reference-cache.ts` and
    // `lib/subscription.ts` each hold a module-level cache with no invalidation, so a
    // client-side navigation would carry the *previous* principal's entity list, role label,
    // resolved reference labels and subscription banner into the new session — the one
    // browser state a login must not inherit. Reading the destination from
    // `window.location` rather than `useSearchParams()` needs no Suspense boundary, and costs
    // nothing because the value is needed once, here.
    const params = new URLSearchParams(window.location.search);
    window.location.href = safeNextPath(params.get(NEXT_PARAM));
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-sm font-black text-white shadow-tile">
            {tr("common.ce")}
          </span>
          <span className="text-[15px] font-extrabold tracking-tight text-ink">
            {trn("common.crossengin", {
              span: <span className="font-semibold text-ink-muted">{tr("common.operate")}</span>,
            })}
          </span>
          <LanguageSwitch className="ms-auto" />
        </div>

        <form onSubmit={(e) => void submit(e)} className="card p-6">
          <h1 className="text-lg font-bold text-ink">{tr("common.sign")}</h1>
          <p className="mt-1 text-xs text-ink-faint">{tr("login.useYourWorkspaceCredentials")}</p>

          {signedOutNotice !== null && (
            <p className="mt-4 rounded-md bg-amber-50 p-3 text-xs text-amber-800" role="status">
              {signedOutNotice}
            </p>
          )}

          <div className="mt-5 space-y-5">
            <div>
              <label htmlFor="login-tenant" className="label">
                {trn("login.workspace", { span: <span className="text-brand-600">*</span> })}
              </label>
              <input
                id="login-tenant"
                name="tenant"
                className="field"
                placeholder="acme-corp"
                autoComplete="organization"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={tenant}
                onChange={(e) => setTenant(e.target.value)}
              />
              <p className="mt-1 text-xs text-ink-faint">{tr("login.workspaceSlugItsId")}</p>
            </div>

            <div>
              <label htmlFor="login-email" className="label">
                {trn("common.email2", { span: <span className="text-brand-600">*</span> })}
              </label>
              <input
                id="login-email"
                name="email"
                type="email"
                className="field"
                placeholder="you@example.com"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="login-password" className="label">
                {trn("login.password", { span: <span className="text-brand-600">*</span> })}
              </label>
              <input
                id="login-password"
                name="password"
                type="password"
                className="field"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>

          {error !== null && (
            <p className="mt-4 text-sm text-red-600" role="alert">
              {error}
            </p>
          )}

          <button type="submit" disabled={busy} className="btn-primary mt-6 w-full">
            {busy ? tr("login.signing") : tr("common.sign")}
          </button>
          <button
            type="button"
            disabled={busy || ssoBusy !== null}
            onClick={() => void startSso("oidc")}
            className="btn-ghost mt-3 w-full"
          >
            {ssoBusy === "oidc" ? tr("login.redirecting") : tr("login.signSingleSign")}
          </button>
          <button
            type="button"
            disabled={busy || ssoBusy !== null}
            onClick={() => void startSso("saml")}
            className="btn-ghost mt-2 w-full"
          >
            {ssoBusy === "saml" ? tr("login.redirecting") : tr("login.signSaml")}
          </button>
          <p className="mt-1 text-center text-xs text-ink-faint">
            {tr("login.usesOnlyWorkspaceAbove")}
          </p>
        </form>

        {/* Offered whether or not this deployment takes requests: the page itself asks the API and
            says "not open" when it does not, which is one round trip a visitor pays to learn it. */}
        <p className="mt-4 text-center text-xs text-ink-faint">
          {trn("login.noWorkspaceYet", {
            link: (
              <Link
                href={REQUEST_ACCESS_PATH}
                className="font-medium text-brand-600 hover:text-brand-700"
              >
                {tr("common.requestAccess")}
              </Link>
            ),
          })}
        </p>
      </div>
    </div>
  );
}
