"use client";

import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { tr, uiIntlTag } from "@/lib/i18n";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import {
  issueScimToken,
  mapScimGroup,
  readScimGroups,
  readScimSettings,
  revokeScimToken,
  saveScimRole,
  unmapScimGroup,
  type ScimGroupMatch,
  type ScimGroupsView,
  type ScimSettings,
} from "@/lib/scim";

// Settings → SCIM (ADR-0575). A workspace administrator chooses the role a provisioned person is
// granted and issues the token their identity provider presents. Which roles may be chosen, and
// every refusal, are the server's answers. ADR-0580 adds group mappings: a group the provider pushes
// grants one role once mapped here, and the server decides which roles may be mapped.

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
      <code
        dir="ltr"
        className="mt-3 block break-all rounded-lg bg-white p-3 font-mono text-xs text-ink"
      >
        {token}
      </code>
      <button
        type="button"
        className="mt-3 text-sm font-medium text-amber-900 underline"
        onClick={onDone}
      >
        {tr("adminScim.iHaveStored")}
      </button>
    </div>
  );
}

function groupLine(view: ScimGroupsView["groups"][number]): string {
  if (view.role === null) return tr("adminScim.groupGrantsNothing");
  if (view.roleGrantable === false) return tr("adminScim.groupRoleGone", { role: view.role });
  return tr("adminScim.groupGrants", { role: view.role });
}

function GroupMappings({ configured }: { configured: boolean }) {
  const [view, setView] = useState<ScimGroupsView | null>(null);
  const [match, setMatch] = useState<ScimGroupMatch>("external_id");
  const [value, setValue] = useState("");
  const [role, setRole] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  // A change's answer carries the first page again (ADR-0602): the list starts over from it.
  const accept = (v: ScimGroupsView): void => {
    setView(v);
    setRole((current) =>
      current !== "" && (v.assignableRoles ?? []).includes(current)
        ? current
        : (v.assignableRoles?.[0] ?? ""),
    );
  };

  useEffect(() => {
    readScimGroups()
      .then(accept)
      .catch((e: unknown) => setError(sentence(e)));
  }, [configured]);

  const act = (
    p: Promise<ScimGroupsView>,
    done: (count: number) => string,
    after?: () => void,
  ): void => {
    setBusy(true);
    setMessage(null);
    setError(null);
    p.then((v) => {
      accept(v);
      setMessage(
        (v.batches ?? 0) > 1
          ? tr("adminScim.unmappedInSteps", { batches: v.batches ?? 0, count: v.rolesChanged ?? 0 })
          : done(v.rolesChanged ?? 0),
      );
      after?.();
    })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const roles = view?.assignableRoles ?? [];

  // The next page of groups, appended; mappings and roles come from the first page and do not move.
  const loadMore = (): void => {
    const cursor = view?.nextCursor;
    if (cursor === undefined || cursor === null) return;
    setLoadingMore(true);
    readScimGroups(cursor)
      .then((next) =>
        setView((current) =>
          current === null
            ? next
            : {
                ...current,
                groups: [...current.groups, ...next.groups],
                nextCursor: next.nextCursor ?? null,
              },
        ),
      )
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setLoadingMore(false));
  };

  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="text-sm font-semibold text-ink">{tr("adminScim.groupsTitle")}</div>
      <p className="text-sm text-ink-muted">{tr("adminScim.groupsIntro")}</p>
      {error !== null && <p className="text-sm text-red-700">{error}</p>}
      {view === null && error === null && (
        <p className="text-sm text-ink-muted">{tr("adminScim.groupsLoading")}</p>
      )}
      {view !== null && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block text-sm">
              <span className="block font-medium text-ink">{tr("adminScim.matchLabel")}</span>
              <select
                className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                value={match}
                onChange={(ev) =>
                  setMatch(ev.target.value === "display_name" ? "display_name" : "external_id")
                }
              >
                <option value="external_id">{tr("adminScim.matchExternalId")}</option>
                <option value="display_name">{tr("adminScim.matchDisplayName")}</option>
              </select>
            </label>
            <label className="block text-sm">
              <span className="block font-medium text-ink">{tr("adminScim.valueLabel")}</span>
              <input
                dir="ltr"
                className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                value={value}
                maxLength={512}
                onChange={(ev) => setValue(ev.target.value)}
              />
            </label>
            <label className="block text-sm">
              <span className="block font-medium text-ink">{tr("adminScim.mapRoleLabel")}</span>
              <select
                className="mt-1 w-full rounded-lg border border-line px-3 py-1.5 text-sm"
                value={role}
                onChange={(ev) => setRole(ev.target.value)}
              >
                {roles.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {roles.length === 0 && (
            <p className="text-sm text-ink-muted">{tr("adminScim.noRoles")}</p>
          )}
          <button
            type="button"
            disabled={busy || !configured || value.trim() === "" || role === ""}
            className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
            onClick={() =>
              act(
                mapScimGroup(match, value.trim(), role),
                (count) => tr("adminScim.mapped", { count }),
                () => setValue(""),
              )
            }
          >
            {busy ? tr("adminScim.mapping") : tr("adminScim.map")}
          </button>
          {match === "display_name" && (
            <p className="text-xs text-ink-muted">{tr("adminScim.nameMatchIgnoresCase")}</p>
          )}
          {!configured && (
            <p className="text-xs text-ink-muted">{tr("adminScim.tokenNeedsRole")}</p>
          )}
          {message !== null && <p className="text-sm text-ink-muted">{message}</p>}

          <div className="space-y-2">
            <div className="text-sm font-semibold text-ink">{tr("adminScim.mappingsTitle")}</div>
            <p className="text-xs text-ink-muted">
              {tr("adminScim.mappingLimit", {
                count: view.mappings.length,
                limit: view.mappingLimit,
              })}
            </p>
            {view.mappings.length === 0 ? (
              <p className="text-sm text-ink-muted">{tr("adminScim.noMappings")}</p>
            ) : (
              <ul className="divide-y divide-line rounded-lg border border-line">
                {view.mappings.map((m) => (
                  <li
                    key={`${m.match}:${m.value}`}
                    className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm"
                  >
                    <div>
                      <div className="text-ink">
                        {tr("adminScim.mappingRow", {
                          kind:
                            m.match === "external_id"
                              ? tr("adminScim.mappingKindExternalId")
                              : tr("adminScim.mappingKindDisplayName"),
                          value: m.value,
                          role: m.role,
                        })}
                      </div>
                      <div className="text-xs text-ink-muted">
                        {tr("adminScim.mappingMatches", { count: m.matchedGroups })}
                      </div>
                      {!m.grantable && (
                        <div className="text-xs text-red-700">
                          {tr("adminScim.mappingNotGrantable")}
                        </div>
                      )}
                      {m.removing === true && (
                        <div className="text-xs text-amber-800">
                          {tr("adminScim.mappingRemoving")}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      className="text-red-700 underline disabled:opacity-50"
                      onClick={() => {
                        if (window.confirm(tr("adminScim.confirmUnmap"))) {
                          act(unmapScimGroup(m.match, m.value), (count) =>
                            tr("adminScim.unmapped", { count }),
                          );
                        }
                      }}
                    >
                      {tr("adminScim.unmap")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-2">
            <div className="text-sm font-semibold text-ink">
              {tr("adminScim.providerGroupsTitle")}
            </div>
            {view.groups.length === 0 ? (
              <p className="text-sm text-ink-muted">{tr("adminScim.noProviderGroups")}</p>
            ) : (
              <ul className="divide-y divide-line rounded-lg border border-line">
                {view.groups.map((g) => (
                  <li
                    key={g.id}
                    className="flex flex-wrap items-start justify-between gap-2 p-3 text-sm"
                  >
                    <div>
                      <div dir="auto" className="font-medium text-ink">
                        {g.displayName}
                      </div>
                      {g.externalId !== null && (
                        <code dir="ltr" className="block font-mono text-xs text-ink-muted">
                          {g.externalId}
                        </code>
                      )}
                      <div className="text-xs text-ink-muted">
                        {tr("adminScim.groupMembers", { count: g.memberCount })} · {groupLine(g)}
                      </div>
                      {(g.childGroupIds?.length ?? 0) > 0 && (
                        <div className="text-xs text-ink-muted">
                          {tr("adminScim.groupContains", { count: g.childGroupIds?.length ?? 0 })}
                        </div>
                      )}
                      {(g.inheritedRoles?.length ?? 0) > 0 && (
                        <div className="text-xs text-ink-muted">
                          {tr("adminScim.groupInherits", {
                            roles: (g.inheritedRoles ?? []).join(", "),
                          })}
                        </div>
                      )}
                    </div>
                    {g.role === null && (
                      <button
                        type="button"
                        className="text-brand underline"
                        onClick={() => {
                          if (g.externalId !== null) {
                            setMatch("external_id");
                            setValue(g.externalId);
                          } else {
                            setMatch("display_name");
                            setValue(g.displayName);
                          }
                        }}
                      >
                        {tr("adminScim.useGroup")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {view.nextCursor !== undefined && view.nextCursor !== null && (
              <button
                type="button"
                disabled={loadingMore}
                className="text-sm text-brand underline disabled:opacity-50"
                onClick={loadMore}
              >
                {loadingMore ? tr("adminScim.loadingMoreGroups") : tr("adminScim.loadMoreGroups")}
              </button>
            )}
          </div>
        </>
      )}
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

  const act = (
    p: Promise<ScimSettings & { readonly token?: string }>,
    done: string | null,
  ): void => {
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
        {settings === null && !notServed && error === null && (
          <p className="text-sm text-ink-muted">{tr("adminScim.loading")}</p>
        )}
        {settings !== null && (
          <>
            <p className="text-sm text-ink-muted">{tr("adminScim.intro")}</p>

            <div className="space-y-2 rounded-xl border border-line bg-white p-4">
              <div className="text-sm font-semibold text-ink">{tr("adminScim.endpointLabel")}</div>
              <code dir="ltr" className="block font-mono text-sm text-ink">
                {settings.endpointPath}
              </code>
              <p className="text-xs text-ink-muted">
                {tr("adminScim.endpointHint", { path: settings.endpointPath })}
              </p>
            </div>

            <div className="space-y-2 rounded-xl border border-line bg-white p-4">
              <label htmlFor="scim-role" className="block text-sm font-semibold text-ink">
                {tr("adminScim.roleLabel")}
              </label>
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
                {settings.lastUsedAt !== null
                  ? tr("adminScim.lastUsed", { when: when(settings.lastUsedAt) })
                  : tr("adminScim.neverUsed")}
              </p>
              <p className="text-xs text-ink-muted">
                {tr("adminScim.linked", { count: settings.linkedMembers })}
              </p>
              <div className="flex flex-wrap gap-3 text-sm">
                <button
                  type="button"
                  disabled={busy || !settings.configured}
                  className="rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                  onClick={() => {
                    if (!settings.tokenActive || window.confirm(tr("adminScim.confirmRotate")))
                      act(issueScimToken(), null);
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
                      if (window.confirm(tr("adminScim.confirmRevoke")))
                        act(revokeScimToken(), null);
                    }}
                  >
                    {tr("adminScim.revoke")}
                  </button>
                )}
              </div>
            </div>

            <p className="text-xs text-ink-muted">{tr("adminScim.groups")}</p>
            <GroupMappings configured={settings.configured} />
            {message !== null && <p className="text-sm text-ink-muted">{message}</p>}
          </>
        )}
      </div>
    </div>
  );
}
