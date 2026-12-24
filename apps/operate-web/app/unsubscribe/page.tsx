"use client";

// The page a person reaches by opening an email's unsubscribe link in a browser (ADR-0572). It asks
// before acting, because RFC 8058 forbids acting on the GET a link scanner would also make; the
// button sends the same one-click POST a mailbox provider sends. No account is needed and nothing
// about whom the link was for is shown.

import Link from "next/link";
import { useEffect, useState } from "react";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import { tr } from "@/lib/i18n";

type State = "idle" | "working" | "done" | "failed";

export default function UnsubscribePage() {
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<State>("idle");

  useEffect(() => {
    setToken(new URLSearchParams(window.location.search).get("t"));
  }, []);

  async function unsubscribe(): Promise<void> {
    if (token === null) return;
    setState("working");
    try {
      const res = await fetch(`/api/unsubscribe?t=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        // i18n-exempt: RFC 8058's one-click body, a protocol value and never shown.
        body: "List-Unsubscribe=One-Click",
      });
      setState(res.ok ? "done" : "failed");
    } catch {
      setState("failed");
    }
  }

  return (
    <div className="min-h-screen bg-surface-soft">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-xl items-center justify-between px-4 py-4">
          <h1 className="text-lg font-extrabold text-ink">
            {tr("notificationSettings.unsubscribeTitle")}
          </h1>
          <LanguageSwitch />
        </div>
      </header>
      <main className="mx-auto max-w-xl px-4 py-6">
        <div className="rounded-xl border border-line bg-white p-6">
          {token === null || token === "" ? (
            <p className="text-sm text-ink-muted">
              {tr("notificationSettings.unsubscribeMissing")}
            </p>
          ) : state === "done" ? (
            <p className="text-sm text-emerald-700">{tr("notificationSettings.unsubscribeDone")}</p>
          ) : (
            <>
              <p className="text-sm text-ink-muted">
                {tr("notificationSettings.unsubscribeIntro")}
              </p>
              {state === "failed" && (
                <p className="mt-3 text-sm text-brand-700">
                  {tr("notificationSettings.unsubscribeFailed")}
                </p>
              )}
              <button
                onClick={() => void unsubscribe()}
                disabled={state === "working"}
                className="mt-4 rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {state === "working"
                  ? tr("notificationSettings.unsubscribeWorking")
                  : tr("notificationSettings.unsubscribeConfirm")}
              </button>
            </>
          )}
          <p className="mt-6 text-xs text-ink-faint">
            <Link href="/account/notifications" className="hover:underline">
              {tr("notificationSettings.unsubscribeSettings")}
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}
