"use client";

import Link from "next/link";
import { useState } from "react";

import { DisplayPreferences } from "@/components/DisplayPreferences";
import { PhoneDevicesPanel } from "@/components/PhoneDevicesPanel";
import { Topbar } from "@/components/Topbar";
import { detailNamesNoRoute } from "@/lib/request-failure";
import { roleLabel, useSchema, viewerIsPerson, viewerName, viewerRoles } from "@/lib/schema";
import { redirectToLogin } from "@/lib/unauthorized";
import type { PasswordChangeResult } from "@/lib/users";
import { tr, trn } from "@/lib/i18n";

/**
 * The server enforces this and owns it (`MAX_PASSWORD_LENGTH` in `credential-routes.ts`); this app
 * has no import path to that constant, so the number is restated — `platform/users/[id]` holds the
 * other copy for the same reason. The input is bounded here only to spare a round trip, and there
 * is deliberately **no strength floor** on either side.
 */
const MAX_PASSWORD_LENGTH = 1024;

type ChangeOutcome =
  | { readonly kind: "changed"; readonly result: PasswordChangeResult }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly code: string | null;
      readonly detail: string;
    };

/**
 * Narrowed rather than cast, and the reason is one field: the panel below renders *two opposite
 * sentences* off `sessionsRevoked`, and a body that omits it reads as `false` — "your other
 * sessions are still valid" — which is the right sentence today and silently the wrong one for a
 * deployment that ever starts revoking. A cast would make that a claim about the server on no
 * evidence; the predicate makes the absence an error instead. The rest of this app reads a body
 * through `postJson<T>`, whose type parameter *is* such a cast — tolerable where a missing field
 * renders as a blank, and not here.
 */
function isPasswordChangeResult(value: object): value is PasswordChangeResult {
  const doc = value as Record<string, unknown>;
  return (
    typeof doc.credentialChanged === "boolean" &&
    typeof doc.sessionsRevoked === "boolean" &&
    typeof doc.detail === "string"
  );
}

/**
 * `POST /v1/account/password`, read for its `error` code rather than for its status.
 *
 * This deliberately does not go through `lib/users.ts`'s `changeOwnPassword`, and the reason is the
 * one refusal this page exists to show: **401 is three different facts on this path.** The
 * middleware and the `/api` proxy answer `{error: "unauthenticated"}` when there is no session
 * cookie; the route answers `{error: "current_password_wrong"}` when the session is perfectly good
 * and a *second* authentication failed — which is the distinction `credential-routes.ts` draws in
 * its own words ("what failed is a second authentication and not an authorisation").
 * `throwProblem` reacts to the status alone and keeps `detail` over `error`, so through it a
 * mistyped current password starts a full document load to `/login`, which `middleware.ts` bounces
 * straight back here because the cookie is still valid: a page flash, three cleared inputs, and
 * nothing said. The code is the discriminator and `throwProblem` is the one reader that discards it.
 *
 * A genuine 401 still reaches the shared `redirectToLogin`, so this is a second reader of the body
 * and not a second copy of the reaction.
 */
async function postPasswordChange(
  currentPassword: string,
  newPassword: string,
): Promise<ChangeOutcome> {
  const res = await fetch("/api/v1/account/password", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Left null: a non-JSON body falls to the status-derived sentence below.
  }

  if (res.ok) {
    if (parsed === null || typeof parsed !== "object" || !isPasswordChangeResult(parsed)) {
      throw new Error(tr("account.serverAnsweredBodyPageCould", { status: res.status }));
    }
    return { kind: "changed", result: parsed };
  }

  const doc = (parsed !== null && typeof parsed === "object" ? parsed : {}) as {
    error?: unknown;
    detail?: unknown;
  };
  const code = typeof doc.error === "string" ? doc.error : null;
  const detail =
    typeof doc.detail === "string" && doc.detail.trim() !== ""
      ? doc.detail
      : text.trim() !== ""
        ? text
        : tr("account.requestFailed", { status: res.status });

  if (res.status === 401 && code !== "current_password_wrong") {
    redirectToLogin();
  }
  return { kind: "refused", status: res.status, code, detail };
}

/**
 * The sentence a refusal gets where this page can say something the server's `detail` cannot: the
 * remedy, and who holds it. Anything unnamed falls back to that `detail`, which is already a
 * sentence — so this is the set for which a remedy exists rather than a translation of the enum.
 */
const REFUSAL_SENTENCE: Readonly<Record<string, string>> = Object.freeze({
  current_password_wrong: tr("account.currentPasswordDidNotMatch"),
  // 429, and the one refusal here whose remedy is to stop: the same lock the sign-in page enforces,
  // advanced by the same counter, because a wrong current password on this form is a failed
  // possession proof exactly as a wrong password at the login is. Named rather than left to the
  // server's detail because that detail cannot say *how long*, and neither can this page — the
  // window is the deployment's `--login-lockout-seconds`, which the browser never sees. So the one
  // honest instruction is to wait, and to say the lock clears itself rather than needing anybody.
  account_locked: tr("account.tooManyFailedAttemptsSo"),
  // 403, and the one that is not about the password at all: the API refuses a suspended person's
  // session per request, but only once its short cache has turned over, so inside that window this
  // form is reachable by someone who can no longer sign in.
  user_not_active: tr("account.accountNotActiveSoIts"),
  no_current_credential: tr("account.accountHasNoPasswordYet"),
  not_a_person: tr("account.serviceCredentialApiKeyRather"),
  unrecordable: tr("account.changeCouldNotRecordedSo"),
  invalid_request: tr("account.serverRejectedRequestCheckBoth"),
});

function refusalMessage(status: number, code: string | null, detail: string): string {
  const named = code === null ? undefined : REFUSAL_SENTENCE[code];
  if (named !== undefined) return named;
  // A 404 from the gateway's matcher rather than from the route: without `--credential-login` (or
  // on `--store memory`, which that flag refuses) the route is not mounted at all, and the remedy
  // is a deployment flag rather than anything the viewer can do. The users console separates the
  // two 404s the same way.
  if (status === 404 && detailNamesNoRoute(detail)) {
    return tr("account.deploymentServesNoPasswordChange");
  }
  return detail;
}

export default function AccountPage() {
  const { schema, loading, error: schemaError } = useSchema();
  const viewer = schema?.viewer;
  const roles = viewerRoles(schema);
  const secondaryRoles = viewer === undefined ? [] : roles.filter((r) => r !== viewer.primaryRole);

  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [changing, setChanging] = useState(false);
  const [result, setResult] = useState<PasswordChangeResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filled = current !== "" && next !== "" && confirm !== "";

  async function submit(): Promise<void> {
    setError(null);
    setResult(null);
    // The server takes two fields, so the third is ours alone to check.
    //
    // An earlier version of this comment claimed the check "keeps a typo in the confirmation from
    // spending a failed attempt against the lockout", and that was wrong twice: at the time there
    // was no counter on this route at all, and even now the attempt is spent on a wrong *current*
    // password, which a mistyped confirmation does not change. What it actually prevents is setting
    // a password you mistyped and then cannot log in with — the one failure mode a server given two
    // fields cannot see, since both of its fields were well-formed.
    if (next !== confirm) {
      setError(tr("account.twoNewPasswordsDoNot"));
      return;
    }
    setChanging(true);
    try {
      const outcome = await postPasswordChange(current, next);
      if (outcome.kind === "refused") {
        setError(refusalMessage(outcome.status, outcome.code, outcome.detail));
        return;
      }
      setResult(outcome.result);
      setCurrent("");
      setNext("");
      setConfirm("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChanging(false);
    }
  }

  return (
    <>
      <Topbar
        title={tr("common.yourAccount")}
        subtitle={viewer === undefined ? undefined : roleLabel(schema, viewer.primaryRole)}
      />
      <div className="px-8 py-6">
        <div className="mb-4 flex items-center gap-3">
          <Link href="/" className="text-sm text-ink-muted hover:text-ink">
            {tr("account.dashboard")}
          </Link>
        </div>

        <DisplayPreferences />

        {/* ADR-0569: which notices reach this person and on which channel, and the number an SMS
            goes to. A credential naming nobody has no settings of its own, so the link is a person's. */}
        {viewerIsPerson(schema) && (
          <Link
            href="/account/notifications"
            className="mb-4 block rounded-xl border border-line bg-white p-5 transition hover:border-brand-200"
          >
            <span className="text-sm font-bold tracking-tight text-ink">
              {tr("account.notificationSettings")}
            </span>
            <span className="mt-1 block text-sm text-ink-muted">
              {tr("account.notificationSettingsHint")}
            </span>
          </Link>
        )}

        {/* ADR-0633: the phone apps registered to this person, removable from here. */}
        {viewerIsPerson(schema) && <PhoneDevicesPanel />}

        <div className="rounded-xl border border-line bg-white p-6">
          <h2 className="text-sm font-bold tracking-tight text-ink">{tr("common.signed")}</h2>
          {loading ? (
            <p className="mt-2 text-sm text-ink-muted">{tr("common.loading")}</p>
          ) : viewer === undefined ? (
            <p className="mt-2 text-sm text-ink-muted">
              {schemaError ?? tr("account.deploymentSSchemaCarriesNo")}
            </p>
          ) : (
            <>
              <dl className="mt-4 grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
                {/* Rendered exactly when the server resolved the person (`viewerName` answers, which
                    needs at least the email, and `meta.users.email` is NOT NULL). A null name is
                    the row carrying none, so it reads as a dash rather than as the role. */}
                {viewerName(schema) !== null && (
                  <>
                    <div>
                      <dt className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
                        {tr("common.name")}
                      </dt>
                      <dd className="text-ink">
                        {typeof viewer.displayName === "string" ? (
                          viewer.displayName
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
                        {tr("common.email")}
                      </dt>
                      <dd className="text-ink">
                        {viewer.email ?? <span className="text-ink-muted">—</span>}
                      </dd>
                    </div>
                  </>
                )}
                <div>
                  <dt className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
                    {tr("common.primaryRole")}
                  </dt>
                  <dd>
                    <span className="text-ink">{roleLabel(schema, viewer.primaryRole)}</span>{" "}
                    <span className="font-mono text-sm text-ink-muted">{viewer.primaryRole}</span>
                  </dd>
                </div>
                <div>
                  <dt className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">
                    {tr("common.otherRoles")}
                  </dt>
                  <dd>
                    {secondaryRoles.length === 0 ? (
                      <span className="text-ink-muted">—</span>
                    ) : (
                      <span className="flex flex-wrap gap-1">
                        {secondaryRoles.map((r) => (
                          <span key={r} className="chip">
                            {roleLabel(schema, r)}
                          </span>
                        ))}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
              {viewerName(schema) === null && (
                <p className="mt-5 text-xs text-ink-faint">
                  {viewerIsPerson(schema)
                    ? tr("account.yourNameEmailCouldNot")
                    : tr("account.youSignedMachineCredentialApi")}
                </p>
              )}
            </>
          )}
        </div>

        <div className="mt-5 rounded-xl border border-line bg-white p-6">
          <h2 className="text-sm font-bold tracking-tight text-ink">
            {tr("account.changePassword")}
          </h2>
          <p className="mt-1 text-sm text-ink-muted">
            {trn("account.changesPasswordCurrentOneWhat", {
              span: <span className="font-medium text-ink">{tr("account.yourOwn")}</span>,
            })}
          </p>

          {result && (
            <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
              <p className="font-medium">{tr("account.passwordChanged")}</p>
              {/* The server's own sentence, verbatim, and the line below reads the field rather than
                  restating it: a server that ends sessions on a password change (every one since
                  the session generation) says so, and an older one that does not says that. */}
              <p className="mt-1 text-xs">{result.detail}</p>
              <p className="mt-1 text-xs">
                {result.sessionsRevoked
                  ? tr("account.everySessionAccountHasEnded")
                  : tr("account.existingSessionsWereNotRevoked")}
              </p>
            </div>
          )}
          {error && (
            <div className="mt-4 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-700">
              {error}
            </div>
          )}

          <div className="mt-4 max-w-md space-y-4">
            <div>
              <label className="label" htmlFor="current-password">
                {tr("account.currentPassword")}
              </label>
              <input
                id="current-password"
                type="password"
                autoComplete="current-password"
                className="field"
                maxLength={MAX_PASSWORD_LENGTH}
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                disabled={changing}
              />
            </div>
            <div>
              <label className="label" htmlFor="new-password">
                {tr("common.newPassword")}
              </label>
              <input
                id="new-password"
                type="password"
                autoComplete="new-password"
                className="field"
                maxLength={MAX_PASSWORD_LENGTH}
                value={next}
                onChange={(e) => setNext(e.target.value)}
                disabled={changing}
              />
              <p className="mt-1 text-xs text-ink-faint">
                {trn("account.anyPassphraseUpCharactersThere", { MAX_PASSWORD_LENGTH })}
              </p>
            </div>
            <div>
              <label className="label" htmlFor="confirm-password">
                {tr("account.newPasswordAgain")}
              </label>
              <input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                className="field"
                maxLength={MAX_PASSWORD_LENGTH}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                disabled={changing}
              />
            </div>
          </div>

          <div className="mt-4 flex items-center gap-3">
            <button
              onClick={() => void submit()}
              disabled={changing || !filled}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
            >
              {changing ? tr("account.changing") : tr("account.changePassword")}
            </button>
            <span className="text-xs text-ink-faint">
              {tr("account.recordedBeforeLandsWhoNever")}
            </span>
          </div>
        </div>

        <div className="mt-5 rounded-xl border border-line bg-surface-soft p-4 text-sm text-ink-muted">
          {trn("account.thereNoForgotPasswordHere", {
            link: (
              <Link href="/platform/users" className="font-medium text-ink hover:underline">
                {tr("account.userConsole")}
              </Link>
            ),
            span: (
              <span className="font-mono text-xs">{tr("account.operateServerSetCredential")}</span>
            ),
          })}
        </div>
      </div>
    </>
  );
}
