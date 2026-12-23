"use client";

import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { tr, uiIntlTag } from "@/lib/i18n";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { issueScimToken, readScimSettings, revokeScimToken, saveScimRole, type ScimSettings } from "@/lib/scim";

// Settings → SCIM (ADR-0575). A workspace administrator chooses the role a provisioned person is
// granted and issues the token their identity provider presents. Which roles may be chosen, and
// every refusal, are the server's answers.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(uiIntlTag());
}

function TokenNotice({ token, onDone }: { token: string; onDone: () => void }) {
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <div className="text-sm font-semibold text-amber-900">{tr("adminScim.copyTokenNow")}</div>
      <p className="mt-1 text-sm text-amber-900">{tr("adminScim.tokenExplained")}</p>
      <code dir="ltr" className="mt-3 block break-all rounded-lg bg-white p-3 font-mono text-xs text-ink">{token}</code>
      <button type="button" className="mt-3 text-sm font-medium text-amber-900 underline" onClick={onDone}>
        {tr("adminScim.iHaveStored")}
      </button>
    </div>
  );
}

export default function ScimPage() {
  const [settings, setSettings] = useState<ScimSettings | null>(null);
  const [role, setRole] = useState("");
  const [notServed, setNotServed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const accept = (s: ScimSettings): void => {
    setSettings(s);
    setRole(s.defaultRole ?? s.assignableRoles?.[0] ?? "");
    setError(null);
  };

  const load = useCallback(() => {
    readScimSettings()
      .then(accept)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setNotServed(true);
        else setError(sentence(e));
      });
  }, []);
  useEffect(load, [load]);

  const act = (p: Promise<ScimSettings & { readonly token?: string }>, done: string | null): void => {
    setBusy(true);
    setMessage(null);
    setError(null);
    p.then((s) => {
      accept(s);
      if (s.token !== undefined) setToken(s.token);
      if (done !== null) setMessage(done);
    })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const roles = settings?.assignableRoles ?? [];

  return (
    <div>
      <Topbar title={tr("adminScim.title")} subtitle={tr("adminScim.subtitle")} />
      <div className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
        {notServed && <p className="text-sm text-ink-muted">{tr("adminScim.notServed")}</p>}
        {error !== null && <p className="text-sm text-red-700">{error}</p>}
        {token !== null && <TokenNotice token={token} onDone={() => setToken(null)} />}
        {settings === null && !notServed && error === null && <p className="text-sm text-ink-muted">{tr("adminScim.loading")}</p>}
        {settings !== null && (
          <>
            <p className="text-sm text-ink-muted">{tr("adminScim.intro")}</p>

            <div className="space-y-2 rounded-xl border border-line bg-white p-4">
              <div className="text-sm font-semibold text-ink">{tr("adminScim.endpointLabel")}</div>
              <code dir="ltr" className="block font-mono text-sm text-ink">{settings.endpointPath}</code>
              <p className="text-xs text-ink-muted">{tr("adminScim.endpointHint", { path: settings.endpointPath })}</p>
            </div>

            <div className="space-y-2 rounded-xl border border-line bg-white p-4">
              <label htmlFor="scim-role" className="block text-sm font-semibold text-ink">{tr("adminScim.roleLabel")}</label>
              {roles.length === 0 ? (
                <p className="text-sm text-ink-muted">{tr("adminScim.noRoles")}</p>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    id="scim-role"
                    className="rounded-lg border border-line px-3 py-1.5 text-sm"
                    value={role}
                    onChange={(ev) => setRole(ev.target.value)}
                  >
                    {roles.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || role === "" || role === settings.defaultRole}
                    className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                    onClick={() => act(saveScimRole(role), tr("adminScim.saved"))}
                  >
                    {busy ? tr("adminScim.saving") : tr("adminScim.save")}
                  </button>
                </div>
              )}
              <p className="text-xs text-ink-muted">{tr("adminScim.roleHint")}</p>
            </div>

            <div className="space-y-2 rounded-xl border border-line bg-white p-4">
              <div className="text-sm font-semibold text-ink">{tr("adminScim.tokenTitle")}</div>
              <p className="text-sm text-ink-muted">
                {settings.tokenActive && settings.tokenIssuedAt !== null
                  ? tr("adminScim.tokenActive", { when: when(settings.tokenIssuedAt) })
                  : settings.configured
                    ? tr("adminScim.tokenNone")
                    : tr("adminScim.tokenNeedsRole")}
              </p>
              <p className="text-xs text-ink-muted">
                {settings.lastUsedAt !== null ? tr("adminScim.lastUsed", { when: when(settings.lastUsedAt) }) : tr("adminScim.neverUsed")}
              </p>
              <p className="text-xs text-ink-muted">{tr("adminScim.linked", { count: settings.linkedMembers })}</p>
              <div className="flex flex-wrap gap-3 text-sm">
                <button
                  type="button"
                  disabled={busy || !settings.configured}
                  className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                  onClick={() => {
                    if (!settings.tokenActive || window.confirm(tr("adminScim.confirmRotate"))) act(issueScimToken(), null);
                  }}
                >
                  {settings.tokenActive ? tr("adminScim.rotate") : tr("adminScim.issue")}
                </button>
                {settings.tokenActive && (
                  <button
                    type="button"
                    disabled={busy}
                    className="text-red-700 underline disabled:opacity-50"
                    onClick={() => {
                      if (window.confirm(tr("adminScim.confirmRevoke"))) act(revokeScimToken(), null);
                    }}
                  >
                    {tr("adminScim.revoke")}
                  </button>
                )}
              </div>
            </div>

            <p className="text-xs text-ink-muted">{tr("adminScim.groups")}</p>
            {message !== null && <p className="text-sm text-ink-muted">{message}</p>}
          </>
        )}
      </div>
    </div>
  );
}
