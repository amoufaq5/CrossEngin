"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Topbar } from "@/components/Topbar";
import {
  bankFeedAccounts,
  connectBankFeed,
  disconnectBankFeed,
  linkBankFeed,
  loadBankFeeds,
  loadWidget,
  PLAID_SESSION_KEY,
  reconnectBankFeed,
  refreshBankFeedConsent,
  resultSentence,
  setBankFeedInterval,
  stopBankFeedRevocation,
  BANK_FEED_SYNC_INTERVALS,
  completeBankFeed,
  syncBankFeed,
  unlinkBankFeed,
  type BankFeedAccount,
  type BankFeedAction,
  type BankFeedConnection,
  type BankFeedLink,
  type BankFeedOverview,
  type BankFeedProviderName,
} from "@/lib/bank-feeds";
import { listBankAccounts, type BankAccount } from "@/lib/bank-statements";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";
import { tr, uiIntlTag } from "@/lib/i18n";

// Bank → Bank feeds (ADR-0616). A bank-statements administrator connects a bank through one of the
// providers this deployment configured, links each of its accounts to one of the company's bank
// accounts, and syncs. Which providers exist, every refusal and every sync's result are the server's.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

const PROVIDER_LABEL: Readonly<Record<BankFeedProviderName, string>> = {
  lean: tr("bankFeeds.providerLean"),
  truelayer: tr("bankFeeds.providerTruelayer"),
  yapily: tr("bankFeeds.providerYapily"),
  plaid: tr("bankFeeds.providerPlaid"),
  tink: tr("bankFeeds.providerTink"),
  sftp: tr("bankFeeds.providerSftp"),
};

const STATUS_LABEL: Readonly<Record<BankFeedConnection["status"], string>> = {
  pending: tr("bankFeeds.statusPending"),
  active: tr("bankFeeds.statusActive"),
  consent_ended: tr("bankFeeds.statusConsentEnded"),
  disabled: tr("bankFeeds.statusDisabled"),
};

/** A sync interval in words: hours below a week, the week itself as one. */
function intervalLabel(minutes: number): string {
  if (minutes === 10080) return tr("bankFeeds.intervalWeek");
  return tr("bankFeeds.intervalHours", { count: Math.round(minutes / 60) });
}

function when(iso: string | null): string {
  return iso === null ? tr("bankFeeds.never") : new Date(iso).toLocaleString(uiIntlTag());
}

interface LeanGlobal {
  connect(config: Readonly<Record<string, unknown>>): void;
}
interface PlaidHandler {
  open(): void;
}
interface PlaidGlobal {
  create(config: {
    token: string;
    receivedRedirectUri?: string;
    onSuccess: (publicToken: string) => void;
    onExit: (err: unknown) => void;
  }): PlaidHandler;
}

const SFTP_EMPTY = {
  host: "",
  port: "22",
  username: "",
  privateKey: "",
  password: "",
  hostKeyFingerprint: "",
  remoteDir: ".",
  filenamePattern: "*",
  format: "camt053",
  currency: "",
  moveToProcessed: false,
};

export default function BankFeedsPage() {
  const [overview, setOverview] = useState<BankFeedOverview | null>(null);
  const [notServed, setNotServed] = useState(false);
  const [bankAccounts, setBankAccounts] = useState<readonly BankAccount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [revocationNotice, setRevocationNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<BankFeedProviderName | "">("");
  const [institutionId, setInstitutionId] = useState("");
  const [sftp, setSftp] = useState(SFTP_EMPTY);
  const [openConnection, setOpenConnection] = useState<string | null>(null);
  const [feedAccounts, setFeedAccounts] = useState<readonly BankFeedAccount[] | null>(null);
  const [choice, setChoice] = useState<Readonly<Record<string, string>>>({});

  const refresh = useCallback(async () => {
    try {
      const o = await loadBankFeeds();
      setOverview(o);
      setNotServed(false);
      if (provider === "" && o.providers.length > 0) setProvider(o.providers[0]!.name);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setNotServed(true);
      else setError(sentence(err));
    }
  }, [provider]);

  useEffect(() => {
    void refresh();
    listBankAccounts()
      .then(setBankAccounts)
      .catch(() => setBankAccounts([]));
  }, [refresh]);

  const accountName = useMemo(() => {
    const m = new Map(bankAccounts.map((a) => [a.id, `${a.name} (${a.currency})`] as const));
    return (id: string): string => m.get(id) ?? id;
  }, [bankAccounts]);

  const act = async (connectionId: string, action: BankFeedAction): Promise<void> => {
    if (action.kind === "redirect") {
      window.location.assign(action.url);
      return;
    }
    if (action.kind === "lean_sdk") {
      try {
        await loadWidget("lean");
        const lean = (window as unknown as { Lean?: LeanGlobal }).Lean;
        if (lean === undefined) throw new Error("lean");
        lean.connect(action.config);
      } catch {
        setError(tr("bankFeeds.leanWidgetFailed"));
      }
      return;
    }
    if (action.kind === "plaid_link") {
      try {
        await loadWidget("plaid");
        const plaid = (window as unknown as { Plaid?: PlaidGlobal }).Plaid;
        if (plaid === undefined) throw new Error("plaid");
        // An OAuth bank returns the browser to the return page, which resumes Link from these.
        sessionStorage.setItem(
          PLAID_SESSION_KEY,
          JSON.stringify({ connectionId, linkToken: action.linkToken }),
        );
        plaid
          .create({
            token: action.linkToken,
            onSuccess: (publicToken) => {
              sessionStorage.removeItem(PLAID_SESSION_KEY);
              completeBankFeed(connectionId, { public_token: publicToken })
                .then(() => refresh())
                .catch((err: unknown) => setError(sentence(err)));
            },
            onExit: () => sessionStorage.removeItem(PLAID_SESSION_KEY),
          })
          .open();
      } catch {
        setError(tr("bankFeeds.plaidWidgetFailed"));
      }
      return;
    }
    await refresh();
  };

  const connect = async (): Promise<void> => {
    if (provider === "") return;
    setBusy(true);
    setError(null);
    try {
      const input: Record<string, unknown> =
        provider === "yapily"
          ? { institutionId }
          : provider === "sftp"
            ? {
                ...sftp,
                port: Number(sftp.port),
                privateKey: sftp.privateKey === "" ? undefined : sftp.privateKey,
                password: sftp.password === "" ? undefined : sftp.password,
              }
            : {};
      const res = await connectBankFeed(provider, input);
      if (provider === "sftp") setSftp(SFTP_EMPTY);
      await act(res.connection.connectionId, res.action);
    } catch (err) {
      setError(sentence(err));
    } finally {
      setBusy(false);
    }
  };

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    setRevocationNotice(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(sentence(err));
    } finally {
      setBusy(false);
    }
  };

  const showAccounts = async (connectionId: string): Promise<void> => {
    setOpenConnection(connectionId);
    setFeedAccounts(null);
    try {
      setFeedAccounts((await bankFeedAccounts(connectionId)).accounts);
    } catch (err) {
      setError(sentence(err));
      setOpenConnection(null);
    }
  };

  if (notServed) {
    return (
      <div>
        <Topbar title={tr("bankFeeds.title")} subtitle={tr("bankFeeds.subtitle")} />
        <div className="p-6 text-sm text-ink-muted">{tr("bankFeeds.notServed")}</div>
      </div>
    );
  }

  const field = "w-full rounded-lg border border-line px-3 py-1.5 text-sm";
  const button =
    "rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50";
  const quiet = "rounded-lg border border-line px-3 py-1.5 text-sm disabled:opacity-50";

  return (
    <div>
      <Topbar title={tr("bankFeeds.title")} subtitle={tr("bankFeeds.subtitle")} />
      <div className="space-y-5 p-6">
        <Link href="/bank" className="text-sm text-brand-700 hover:underline">
          {tr("bankFeeds.backToStatements")}
        </Link>
        <p className="max-w-3xl text-sm text-ink-muted">{tr("bankFeeds.intro")}</p>
        {error !== null && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            {error}
          </div>
        )}
        {revocationNotice !== null && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            {revocationNotice}
          </div>
        )}
        {overview === null ? (
          <div className="text-sm text-ink-muted">{tr("bankFeeds.loading")}</div>
        ) : (
          <>
            <section className="space-y-3 rounded-xl border border-line bg-white p-5">
              <h2 className="font-bold text-ink">{tr("bankFeeds.connectHeading")}</h2>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  className="rounded-lg border border-line px-3 py-1.5 text-sm"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as BankFeedProviderName)}
                >
                  {overview.providers.map((p) => (
                    <option key={p.name} value={p.name}>
                      {PROVIDER_LABEL[p.name]}
                    </option>
                  ))}
                </select>
                {provider !== "" && provider !== "sftp" && (
                  <span className="text-xs text-ink-muted">
                    {tr("bankFeeds.environment", {
                      environment:
                        overview.providers.find((p) => p.name === provider)?.environment ?? "",
                    })}
                  </span>
                )}
              </div>
              {provider === "yapily" && (
                <label className="block max-w-md text-sm">
                  {tr("bankFeeds.institutionId")}
                  <input
                    className={field}
                    value={institutionId}
                    onChange={(e) => setInstitutionId(e.target.value)}
                  />
                  <span className="text-xs text-ink-muted">{tr("bankFeeds.institutionHint")}</span>
                </label>
              )}
              {provider === "sftp" && (
                <div className="grid max-w-3xl gap-3 sm:grid-cols-2">
                  <p className="text-sm text-ink-muted sm:col-span-2">{tr("bankFeeds.sftpHint")}</p>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpHost")}
                    <input
                      className={field}
                      value={sftp.host}
                      onChange={(e) => setSftp({ ...sftp, host: e.target.value })}
                    />
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpPort")}
                    <input
                      className={field}
                      inputMode="numeric"
                      value={sftp.port}
                      onChange={(e) => setSftp({ ...sftp, port: e.target.value })}
                    />
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpUsername")}
                    <input
                      className={field}
                      autoComplete="off"
                      value={sftp.username}
                      onChange={(e) => setSftp({ ...sftp, username: e.target.value })}
                    />
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpPassword")}
                    <input
                      className={field}
                      type="password"
                      autoComplete="new-password"
                      value={sftp.password}
                      onChange={(e) => setSftp({ ...sftp, password: e.target.value })}
                    />
                  </label>
                  <label className="text-sm sm:col-span-2">
                    {tr("bankFeeds.sftpPrivateKey")}
                    <textarea
                      className={`${field} font-mono`}
                      rows={4}
                      value={sftp.privateKey}
                      onChange={(e) => setSftp({ ...sftp, privateKey: e.target.value })}
                    />
                  </label>
                  <label className="text-sm sm:col-span-2">
                    {tr("bankFeeds.sftpFingerprint")}
                    <input
                      className={`${field} font-mono`}
                      value={sftp.hostKeyFingerprint}
                      onChange={(e) => setSftp({ ...sftp, hostKeyFingerprint: e.target.value })}
                    />
                    <span className="text-xs text-ink-muted">
                      {tr("bankFeeds.sftpFingerprintHint")}
                    </span>
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpRemoteDir")}
                    <input
                      className={field}
                      value={sftp.remoteDir}
                      onChange={(e) => setSftp({ ...sftp, remoteDir: e.target.value })}
                    />
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpPattern")}
                    <input
                      className={field}
                      value={sftp.filenamePattern}
                      onChange={(e) => setSftp({ ...sftp, filenamePattern: e.target.value })}
                    />
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpFormat")}
                    <select
                      className={field}
                      value={sftp.format}
                      onChange={(e) => setSftp({ ...sftp, format: e.target.value })}
                    >
                      <option value="camt053">{tr("bankFeeds.formatCamt")}</option>
                      <option value="mt940">{tr("bankFeeds.formatMt940")}</option>
                      <option value="csv">{tr("bankFeeds.formatCsv")}</option>
                    </select>
                  </label>
                  <label className="text-sm">
                    {tr("bankFeeds.sftpCurrency")}
                    <input
                      className={field}
                      maxLength={3}
                      value={sftp.currency}
                      onChange={(e) => setSftp({ ...sftp, currency: e.target.value.toUpperCase() })}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-sm sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={sftp.moveToProcessed}
                      onChange={(e) => setSftp({ ...sftp, moveToProcessed: e.target.checked })}
                    />
                    {tr("bankFeeds.sftpMove")}
                  </label>
                </div>
              )}
              <button
                type="button"
                className={button}
                disabled={busy || provider === ""}
                onClick={() => void connect()}
              >
                {busy ? tr("bankFeeds.connecting") : tr("bankFeeds.connect")}
              </button>
            </section>

            <section className="space-y-3 rounded-xl border border-line bg-white p-5">
              <h2 className="font-bold text-ink">{tr("bankFeeds.connectionsHeading")}</h2>
              {overview.connections.length === 0 && (
                <p className="text-sm text-ink-muted">{tr("bankFeeds.noConnections")}</p>
              )}
              {overview.connections.map((c) => (
                <div
                  key={c.connectionId}
                  className="space-y-2 border-t border-line pt-3 first:border-t-0 first:pt-0"
                >
                  <div className="flex flex-wrap items-center gap-3 text-sm">
                    <span className="font-semibold text-ink">{PROVIDER_LABEL[c.provider]}</span>
                    <span className="text-ink-muted">{STATUS_LABEL[c.status]}</span>
                    {c.consentExpiresAt !== null &&
                      c.status === "active" &&
                      c.consentExpiryUnconfirmed === true && (
                        <span className="text-xs font-semibold text-ink">
                          {tr(
                            Date.parse(c.consentExpiresAt) <= Date.now()
                              ? "bankFeeds.consentDatePassedUnconfirmed"
                              : "bankFeeds.consentDateUnconfirmed",
                            { date: when(c.consentExpiresAt) },
                          )}
                        </span>
                      )}
                    {c.consentExpiresAt !== null &&
                      c.status === "active" &&
                      !c.needsReconsent &&
                      c.consentExpiryUnconfirmed !== true && (
                        <span className="text-xs text-ink-muted">
                          {tr("bankFeeds.consentUntil", { date: when(c.consentExpiresAt) })}
                        </span>
                      )}
                    {c.consentReconfirmBy != null &&
                      c.status === "active" &&
                      !c.needsReconsent &&
                      c.needsReconfirm !== true && (
                        <span className="text-xs text-ink-muted">
                          {tr("bankFeeds.reconfirmBy", { date: when(c.consentReconfirmBy) })}
                        </span>
                      )}
                    {c.status === "active" && !c.needsReconsent && c.needsReconfirm === true && (
                      <span className="text-xs font-semibold text-ink">
                        {tr("bankFeeds.reconfirmOverdue", {
                          date: when(c.consentReconfirmBy ?? null),
                        })}
                      </span>
                    )}
                    {c.status === "active" && c.needsReconsent && (
                      <span className="text-xs font-semibold text-ink">
                        {tr("bankFeeds.consentExpired")}
                      </span>
                    )}
                    {c.statusReason !== null && c.status !== "active" && (
                      <span className="text-xs text-ink-muted">{c.statusReason}</span>
                    )}
                    <span className="flex-1" />
                    {c.status === "active" && (
                      <button
                        type="button"
                        className={quiet}
                        disabled={busy}
                        onClick={() => void showAccounts(c.connectionId)}
                      >
                        {tr("bankFeeds.showAccounts")}
                      </button>
                    )}
                    {c.status === "pending" && (
                      <button
                        type="button"
                        className={quiet}
                        disabled={busy}
                        onClick={() => void run(() => completeBankFeed(c.connectionId, {}))}
                      >
                        {tr("bankFeeds.finishConnecting")}
                      </button>
                    )}
                    {c.status === "active" && c.consentExpiryUnconfirmed === true && (
                      <button
                        type="button"
                        className={quiet}
                        disabled={busy}
                        onClick={() => void run(() => refreshBankFeedConsent(c.connectionId))}
                      >
                        {tr("bankFeeds.checkConsent")}
                      </button>
                    )}
                    {(c.needsReconsent || c.needsReconfirm === true) && c.provider !== "sftp" && (
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const res = await reconnectBankFeed(c.connectionId);
                            await act(c.connectionId, res.action);
                          })
                        }
                      >
                        {tr("bankFeeds.reconnect")}
                      </button>
                    )}
                    {c.status !== "disabled" && (
                      <button
                        type="button"
                        className={quiet}
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(tr("bankFeeds.confirmDisconnect")))
                            void run(async () => {
                              const res = await disconnectBankFeed(c.connectionId);
                              if (res.revocation.outcome === "failed")
                                setRevocationNotice(
                                  res.connection.revocation?.status === "pending"
                                    ? tr("bankFeeds.revocationRetrying", {
                                        code: res.revocation.code,
                                      })
                                    : tr("bankFeeds.revocationFailed", {
                                        code: res.revocation.code,
                                      }),
                                );
                            });
                        }}
                      >
                        {tr("bankFeeds.disconnect")}
                      </button>
                    )}
                  </div>
                  {c.revocation != null && (
                    <div
                      className={`flex flex-wrap items-center gap-3 rounded-lg p-2 text-xs ${
                        c.revocation.status === "pending"
                          ? "bg-surface-muted text-ink-muted"
                          : "border border-amber-200 bg-amber-50 text-amber-900"
                      }`}
                    >
                      <span>
                        {c.revocation.status === "pending"
                          ? tr("bankFeeds.revocationPending", {
                              attempts: c.revocation.attempts,
                              max: c.revocation.maxAttempts,
                              date: when(c.revocation.nextAttemptAt),
                            })
                          : c.revocation.status === "given_up"
                            ? tr("bankFeeds.revocationGivenUp", { count: c.revocation.attempts })
                            : tr("bankFeeds.revocationAbandoned")}
                      </span>
                      {c.revocation.status === "pending" && (
                        <button
                          type="button"
                          className={quiet}
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(tr("bankFeeds.confirmStopRevocation")))
                              void run(() => stopBankFeedRevocation(c.connectionId));
                          }}
                        >
                          {tr("bankFeeds.stopRevocation")}
                        </button>
                      )}
                    </div>
                  )}
                  {openConnection === c.connectionId && (
                    <div className="space-y-2 rounded-lg bg-surface-muted p-3">
                      <h3 className="text-sm font-semibold text-ink">
                        {tr("bankFeeds.accountsHeading")}
                      </h3>
                      {feedAccounts === null && (
                        <p className="text-sm text-ink-muted">{tr("bankFeeds.loading")}</p>
                      )}
                      {feedAccounts !== null && feedAccounts.length === 0 && (
                        <p className="text-sm text-ink-muted">{tr("bankFeeds.noAccounts")}</p>
                      )}
                      {feedAccounts?.map((a) => (
                        <div
                          key={a.providerAccountId}
                          className="flex flex-wrap items-center gap-3 text-sm"
                        >
                          <span className="min-w-48 text-ink">
                            {a.name ?? a.providerAccountId} · {a.currency}
                            {a.identifiers.iban !== undefined
                              ? ` · ${a.identifiers.iban}`
                              : a.identifiers.mask !== undefined
                                ? ` · …${a.identifiers.mask}`
                                : ""}
                          </span>
                          {a.linkedTo !== null ? (
                            <span className="text-ink-muted">
                              {tr("bankFeeds.linkedTo", { account: accountName(a.linkedTo) })}
                            </span>
                          ) : (
                            <>
                              <label className="text-ink-muted">{tr("bankFeeds.linkTo")}</label>
                              <select
                                className="rounded-lg border border-line px-2 py-1 text-sm"
                                value={choice[a.providerAccountId] ?? ""}
                                onChange={(e) =>
                                  setChoice({ ...choice, [a.providerAccountId]: e.target.value })
                                }
                              >
                                <option value="">{tr("bankFeeds.chooseBankAccount")}</option>
                                {bankAccounts
                                  .filter((b) => b.currency === a.currency)
                                  .map((b) => (
                                    <option key={b.id} value={b.id}>
                                      {b.name} ({b.currency})
                                    </option>
                                  ))}
                              </select>
                              <button
                                type="button"
                                className={button}
                                disabled={busy || (choice[a.providerAccountId] ?? "") === ""}
                                onClick={() =>
                                  void run(async () => {
                                    await linkBankFeed({
                                      connectionId: c.connectionId,
                                      providerAccountId: a.providerAccountId,
                                      bankAccountId: choice[a.providerAccountId] ?? "",
                                    });
                                    await showAccounts(c.connectionId);
                                  })
                                }
                              >
                                {tr("bankFeeds.link")}
                              </button>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </section>

            <section className="space-y-3 rounded-xl border border-line bg-white p-5">
              <h2 className="font-bold text-ink">{tr("bankFeeds.linksHeading")}</h2>
              {overview.links.length === 0 ? (
                <p className="text-sm text-ink-muted">{tr("bankFeeds.noLinks")}</p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-start text-xs text-ink-muted">
                      <th className="py-1 text-start">{tr("bankFeeds.colAccount")}</th>
                      <th className="py-1 text-start">{tr("bankFeeds.colStatus")}</th>
                      <th className="py-1 text-start">{tr("bankFeeds.colLast")}</th>
                      <th className="py-1 text-start">{tr("bankFeeds.colResult")}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {overview.links.map((l: BankFeedLink) => (
                      <tr key={l.linkId} className="border-t border-line align-top">
                        <td className="py-2">{accountName(l.bankAccountId)}</td>
                        <td className="py-2">
                          {l.syncing
                            ? tr("bankFeeds.syncing")
                            : l.status === "active"
                              ? tr("bankFeeds.linkActive")
                              : tr("bankFeeds.linkStopped")}
                          {l.stopReason !== null && (
                            <div className="text-xs text-ink-muted">{l.stopReason}</div>
                          )}
                        </td>
                        <td className="py-2">
                          {when(l.lastSyncedAt)}
                          <label className="mt-1 block text-xs text-ink-muted">
                            {tr("bankFeeds.interval")}{" "}
                            <select
                              className="rounded border border-line bg-white px-1 py-0.5 text-xs"
                              disabled={busy || l.status !== "active"}
                              value={
                                l.syncIntervalMinutes === null ? "" : String(l.syncIntervalMinutes)
                              }
                              onChange={(ev) => {
                                const v = ev.target.value;
                                void run(() =>
                                  setBankFeedInterval(l.linkId, v === "" ? null : Number(v)),
                                );
                              }}
                            >
                              <option value="">{tr("bankFeeds.intervalEvery")}</option>
                              {BANK_FEED_SYNC_INTERVALS.map((m) => (
                                <option key={m} value={String(m)}>
                                  {intervalLabel(m)}
                                </option>
                              ))}
                              {l.syncIntervalMinutes !== null &&
                                !BANK_FEED_SYNC_INTERVALS.includes(l.syncIntervalMinutes) && (
                                  <option value={String(l.syncIntervalMinutes)}>
                                    {intervalLabel(l.syncIntervalMinutes)}
                                  </option>
                                )}
                            </select>
                          </label>
                        </td>
                        <td className="py-2 text-ink-muted">{resultSentence(l.lastResult)}</td>
                        <td className="space-x-2 py-2 text-end">
                          <button
                            type="button"
                            className={quiet}
                            disabled={busy || l.status !== "active"}
                            onClick={() => void run(() => syncBankFeed(l.linkId))}
                          >
                            {tr("bankFeeds.syncNow")}
                          </button>
                          <button
                            type="button"
                            className={quiet}
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(tr("bankFeeds.confirmUnlink")))
                                void run(() => unlinkBankFeed(l.linkId));
                            }}
                          >
                            {tr("bankFeeds.unlink")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
