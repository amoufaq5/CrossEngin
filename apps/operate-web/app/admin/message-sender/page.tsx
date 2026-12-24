"use client";

import { useCallback, useEffect, useState } from "react";

import { Topbar } from "@/components/Topbar";
import { tr, uiIntlTag, type MessageKey } from "@/lib/i18n";
import {
  checkEmailDomain,
  claimEmailDomain,
  readMessageSender,
  releaseEmailDomain,
  removeSubaccount,
  saveSubaccount,
  setEmailMode,
  setSmsMode,
  type EmailIdentityStatus,
  type MessageSenderSettings,
} from "@/lib/message-sender";
import { explainRefusal } from "@/lib/refusal-explain";
import { ApiError, classifyRequestFailure, requestFailureSentence } from "@/lib/request-failure";

// Settings → Email and SMS sender (ADR-0587). A workspace administrator sends the workspace's notices
// from its own verified email domain, and its text messages from a number the platform assigned or
// from its own Twilio account. Every rule — whether a domain may be claimed, whether it is verified,
// whether a number belongs to the account — is the server's answer; this page shows it.

function sentence(err: unknown): string {
  const explained = explainRefusal(err);
  if (explained !== null) return `${explained.what} ${explained.fix}`;
  return requestFailureSentence(classifyRequestFailure(err));
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(uiIntlTag());
}

const STATUS_KEY: Readonly<Record<EmailIdentityStatus, MessageKey>> = {
  pending: "adminMessageSender.status.pending",
  verified: "adminMessageSender.status.verified",
  failed: "adminMessageSender.status.failed",
  temporary_failure: "adminMessageSender.status.temporary_failure",
  not_started: "adminMessageSender.status.not_started",
};

const input = "w-full rounded-lg border border-line px-3 py-1.5 text-sm";
const primary =
  "rounded-lg bg-brand px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50";
const secondary =
  "rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-ink disabled:opacity-50";

export default function MessageSenderPage() {
  const [settings, setSettings] = useState<MessageSenderSettings | null>(null);
  const [notServed, setNotServed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [domain, setDomain] = useState("");
  const [fromAddress, setFromAddress] = useState("");
  const [fromName, setFromName] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [accountSid, setAccountSid] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [fromNumber, setFromNumber] = useState("");

  const accept = (s: MessageSenderSettings): void => {
    setSettings(s);
    setDomain(s.email.domain ?? "");
    setFromAddress(s.email.fromAddress ?? "");
    setFromName(s.email.fromName ?? "");
    setReplyTo(s.email.replyTo ?? "");
    setAccountSid(s.sms.subaccount?.accountSid ?? "");
    setFromNumber(s.sms.subaccount?.fromNumber ?? "");
    setAuthToken("");
    setError(null);
  };

  const load = useCallback(() => {
    readMessageSender()
      .then(accept)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setNotServed(true);
        else setError(sentence(e));
      });
  }, []);
  useEffect(load, [load]);

  const act = (p: () => Promise<MessageSenderSettings>): void => {
    setBusy(true);
    setMessage(null);
    setError(null);
    p()
      .then((s) => {
        accept(s);
        setMessage(tr("adminMessageSender.saved"));
      })
      .catch((e: unknown) => setError(sentence(e)))
      .finally(() => setBusy(false));
  };

  const email = settings?.email;
  const sms = settings?.sms;

  return (
    <div>
      <Topbar title={tr("adminMessageSender.title")} subtitle={tr("adminMessageSender.subtitle")} />
      <div className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
        {notServed && (
          <p className="text-sm text-ink-muted">{tr("adminMessageSender.notServed")}</p>
        )}
        {error !== null && <p className="text-sm text-red-700">{error}</p>}
        {message !== null && <p className="text-sm text-ink-muted">{message}</p>}
        {settings === null && !notServed && error === null && (
          <p className="text-sm text-ink-muted">{tr("adminMessageSender.loading")}</p>
        )}

        {email !== undefined && (
          <section className="space-y-3 rounded-xl border border-line bg-white p-4">
            <h2 className="text-sm font-semibold text-ink">
              {tr("adminMessageSender.emailTitle")}
            </h2>
            {!email.platformConfigured ? (
              <p className="text-sm text-ink-muted">
                {tr("adminMessageSender.emailPlatformNotConfigured")}
              </p>
            ) : (
              <>
                <p className="text-sm text-ink">
                  {tr("adminMessageSender.emailCurrent", {
                    sender:
                      email.mode === "own_domain" && email.fromAddress !== null
                        ? tr("adminMessageSender.emailFromOwn", { address: email.fromAddress })
                        : tr("adminMessageSender.emailFromPlatform"),
                  })}
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-sm text-ink">
                    {tr("adminMessageSender.domainLabel")}
                    <input
                      dir="ltr"
                      className={input}
                      value={domain}
                      disabled={email.domain !== null}
                      onChange={(ev) => setDomain(ev.target.value)}
                    />
                  </label>
                  <label className="block text-sm text-ink">
                    {tr("adminMessageSender.fromAddressLabel")}
                    <input
                      dir="ltr"
                      className={input}
                      value={fromAddress}
                      onChange={(ev) => setFromAddress(ev.target.value)}
                    />
                  </label>
                  <label className="block text-sm text-ink">
                    {tr("adminMessageSender.fromNameLabel")}
                    <input
                      className={input}
                      value={fromName}
                      onChange={(ev) => setFromName(ev.target.value)}
                    />
                  </label>
                  <label className="block text-sm text-ink">
                    {tr("adminMessageSender.replyToLabel")}
                    <input
                      dir="ltr"
                      className={input}
                      value={replyTo}
                      onChange={(ev) => setReplyTo(ev.target.value)}
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className={primary}
                  disabled={busy || domain.trim() === "" || fromAddress.trim() === ""}
                  onClick={() =>
                    act(() =>
                      claimEmailDomain({
                        domain: domain.trim(),
                        fromAddress: fromAddress.trim(),
                        fromName: fromName.trim() === "" ? null : fromName.trim(),
                        replyTo: replyTo.trim() === "" ? null : replyTo.trim(),
                      }),
                    )
                  }
                >
                  {busy
                    ? tr("adminMessageSender.working")
                    : email.domain === null
                      ? tr("adminMessageSender.claim")
                      : tr("adminMessageSender.updateFrom")}
                </button>

                {email.domain !== null && (
                  <div className="space-y-3 border-t border-line pt-3">
                    <p className="text-sm text-ink">
                      <span className="me-2">{tr("adminMessageSender.statusLabel")}</span>
                      <span
                        className={
                          email.identityStatus === "verified"
                            ? "font-semibold text-green-700"
                            : "font-semibold text-amber-800"
                        }
                      >
                        {email.identityStatus === null
                          ? tr("adminMessageSender.status.unknown")
                          : tr(STATUS_KEY[email.identityStatus])}
                      </span>
                    </p>
                    {email.checkedAt !== null && (
                      <p className="text-xs text-ink-muted">
                        {tr("adminMessageSender.checkedAt", { when: when(email.checkedAt) })}
                      </p>
                    )}
                    {email.identityStatus !== "verified" && email.dnsRecords.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs text-ink-muted">
                          {tr("adminMessageSender.dnsIntro")}
                        </p>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs" dir="ltr">
                            <thead>
                              <tr className="text-start text-ink-faint">
                                <th className="py-1 pe-3 text-start">
                                  {tr("adminMessageSender.dnsType")}
                                </th>
                                <th className="py-1 pe-3 text-start">
                                  {tr("adminMessageSender.dnsName")}
                                </th>
                                <th className="py-1 text-start">
                                  {tr("adminMessageSender.dnsValue")}
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {email.dnsRecords.map((r) => (
                                <tr key={r.name} className="border-t border-line font-mono">
                                  <td className="py-1 pe-3">{r.type}</td>
                                  <td className="break-all py-1 pe-3">{r.name}</td>
                                  <td className="break-all py-1">{r.value}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-3">
                      <button
                        type="button"
                        className={secondary}
                        disabled={busy}
                        onClick={() => act(checkEmailDomain)}
                      >
                        {tr("adminMessageSender.check")}
                      </button>
                      {email.mode === "platform" ? (
                        <button
                          type="button"
                          className={primary}
                          disabled={busy || email.identityStatus !== "verified"}
                          onClick={() => act(() => setEmailMode("own_domain"))}
                        >
                          {tr("adminMessageSender.useOwn")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={secondary}
                          disabled={busy}
                          onClick={() => act(() => setEmailMode("platform"))}
                        >
                          {tr("adminMessageSender.usePlatform")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-sm text-red-700 underline disabled:opacity-50"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(tr("adminMessageSender.confirmRelease")))
                            act(releaseEmailDomain);
                        }}
                      >
                        {tr("adminMessageSender.release")}
                      </button>
                    </div>
                    {email.mode === "platform" && email.identityStatus !== "verified" && (
                      <p className="text-xs text-ink-muted">
                        {tr("adminMessageSender.ownNeedsVerified")}
                      </p>
                    )}
                    <p className="text-xs text-ink-muted">{tr("adminMessageSender.noFallback")}</p>
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {sms !== undefined && (
          <section className="space-y-3 rounded-xl border border-line bg-white p-4">
            <h2 className="text-sm font-semibold text-ink">{tr("adminMessageSender.smsTitle")}</h2>
            {!sms.platformConfigured ? (
              <p className="text-sm text-ink-muted">
                {tr("adminMessageSender.smsPlatformNotConfigured")}
              </p>
            ) : (
              <>
                <p className="text-sm text-ink">
                  {tr("adminMessageSender.smsCurrent", {
                    sender:
                      sms.mode === "assigned_number" && sms.assignedNumber !== null
                        ? tr("adminMessageSender.smsFromAssigned", { number: sms.assignedNumber })
                        : sms.mode === "subaccount" && sms.subaccount !== null
                          ? tr("adminMessageSender.smsFromSubaccount", {
                              number: sms.subaccount.fromNumber ?? "",
                            })
                          : tr("adminMessageSender.smsFromPlatform"),
                  })}
                </p>
                <p className="text-sm text-ink-muted">
                  {sms.assignedNumber !== null
                    ? tr("adminMessageSender.assignedNumber", { number: sms.assignedNumber })
                    : tr("adminMessageSender.noAssignedNumber")}
                </p>
                <div className="flex flex-wrap gap-3">
                  {sms.assignedNumber !== null && sms.mode !== "assigned_number" && (
                    <button
                      type="button"
                      className={primary}
                      disabled={busy}
                      onClick={() => act(() => setSmsMode("assigned_number"))}
                    >
                      {tr("adminMessageSender.useAssigned")}
                    </button>
                  )}
                  {sms.mode !== "platform" && (
                    <button
                      type="button"
                      className={secondary}
                      disabled={busy}
                      onClick={() => act(() => setSmsMode("platform"))}
                    >
                      {tr("adminMessageSender.useSmsPlatform")}
                    </button>
                  )}
                </div>

                <div className="space-y-3 border-t border-line pt-3">
                  <h3 className="text-sm font-semibold text-ink">
                    {tr("adminMessageSender.subaccountTitle")}
                  </h3>
                  {sms.subaccount !== null && (
                    <p className="text-sm text-ink" dir="auto">
                      {tr("adminMessageSender.subaccountConfigured", {
                        sid: sms.subaccount.accountSid,
                        number: sms.subaccount.fromNumber ?? "",
                      })}
                    </p>
                  )}
                  {!sms.subaccountSealing ? (
                    <p className="text-sm text-ink-muted">
                      {tr("adminMessageSender.subaccountSecretUnset")}
                    </p>
                  ) : (
                    <>
                      <div className="grid gap-3 sm:grid-cols-3">
                        <label className="block text-sm text-ink">
                          {tr("adminMessageSender.accountSidLabel")}
                          <input
                            dir="ltr"
                            className={input}
                            value={accountSid}
                            onChange={(ev) => setAccountSid(ev.target.value)}
                          />
                        </label>
                        <label className="block text-sm text-ink">
                          {tr("adminMessageSender.authTokenLabel")}
                          <input
                            dir="ltr"
                            type="password"
                            autoComplete="off"
                            className={input}
                            value={authToken}
                            onChange={(ev) => setAuthToken(ev.target.value)}
                          />
                        </label>
                        <label className="block text-sm text-ink">
                          {tr("adminMessageSender.fromNumberLabel")}
                          <input
                            dir="ltr"
                            className={input}
                            value={fromNumber}
                            onChange={(ev) => setFromNumber(ev.target.value)}
                          />
                        </label>
                      </div>
                      <p className="text-xs text-ink-muted">
                        {tr("adminMessageSender.authTokenHint")}
                      </p>
                      <div className="flex flex-wrap gap-3">
                        <button
                          type="button"
                          className={primary}
                          disabled={
                            busy ||
                            accountSid.trim() === "" ||
                            authToken.trim() === "" ||
                            fromNumber.trim() === ""
                          }
                          onClick={() =>
                            act(() =>
                              saveSubaccount({
                                accountSid: accountSid.trim(),
                                authToken: authToken.trim(),
                                fromNumber: fromNumber.trim(),
                              }),
                            )
                          }
                        >
                          {tr("adminMessageSender.saveSubaccount")}
                        </button>
                        {sms.subaccount !== null && sms.mode !== "subaccount" && (
                          <button
                            type="button"
                            className={secondary}
                            disabled={busy}
                            onClick={() => act(() => setSmsMode("subaccount"))}
                          >
                            {tr("adminMessageSender.useSubaccount")}
                          </button>
                        )}
                        {sms.subaccount !== null && (
                          <button
                            type="button"
                            className="text-sm text-red-700 underline disabled:opacity-50"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(tr("adminMessageSender.confirmRemoveSubaccount")))
                                act(removeSubaccount);
                            }}
                          >
                            {tr("adminMessageSender.removeSubaccount")}
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
                <p className="text-xs text-ink-muted">{tr("adminMessageSender.voiceNote")}</p>
              </>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
