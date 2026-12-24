"use client";

// The page an applicant reaches from their consent-withdrawal link (ADR-0570), with no account. It
// asks before acting, because what follows cannot be undone, and then says only that the request was
// received: the server answers the same for every link, so the page cannot and does not say whether
// it named anybody. The link's two parts are read from the address in the browser and never logged:
// a new link carries them in the fragment, which no server ever receives (ADR-0573).

import Link from "next/link";
import { use, useEffect, useRef, useState, type FormEvent } from "react";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import { backArrow, tr } from "@/lib/i18n";
import {
  submitConsentWithdrawal,
  withdrawalLinkFromAddress,
  withdrawalMessage,
} from "@/lib/recruiting";

export default function CareersWithdrawPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  // `undefined` until the address is read in the browser; `null` when the link is incomplete.
  const [link, setLink] = useState<{ candidateId: string; token: string } | null | undefined>(
    undefined,
  );
  const [confirmed, setConfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Read once: the address is cleared after reading, and an effect run again (React's development
  // double-run) must not read the cleared address as an incomplete link.
  const addressRead = useRef(false);

  useEffect(() => {
    if (addressRead.current) return;
    addressRead.current = true;
    // The fragment first (ADR-0573), then the query that links sent before it carry. Once read, both are
    // taken off the address bar so the token is not left in the browser's history or a copied address.
    setLink(withdrawalLinkFromAddress(window.location.search, window.location.hash));
    if (window.location.search !== "" || window.location.hash !== "") {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (link === null || link === undefined || !confirmed) return;
    setSending(true);
    setProblem(null);
    try {
      const outcome = await submitConsentWithdrawal(slug, link.candidateId, link.token);
      if (outcome.kind === "received") setDone(true);
      else setProblem(withdrawalMessage(outcome.code));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="min-h-screen bg-surface-soft">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-4">
          <Link
            href={`/careers/${encodeURIComponent(slug)}`}
            className="text-sm text-brand-700 underline"
          >
            {backArrow()} {tr("careers.careers")}
          </Link>
          <LanguageSwitch />
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-6">
        <h1 className="text-2xl font-extrabold text-ink">{tr("careers.withdrawTitle")}</h1>
        {link === undefined && (
          <p className="mt-4 text-sm text-ink-muted">{tr("common.loading")}</p>
        )}
        {link === null && (
          <p className="mt-4 text-sm text-ink-muted">{tr("careers.withdrawLinkIncomplete")}</p>
        )}
        {link !== null && link !== undefined && done && (
          <div className="mt-6 rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-emerald-900">
            <p className="font-semibold">{tr("careers.withdrawDone")}</p>
            <p className="mt-1 text-sm">{tr("careers.withdrawDoneDetail")}</p>
          </div>
        )}
        {link !== null && link !== undefined && !done && (
          <form
            onSubmit={(e) => void submit(e)}
            className="mt-6 space-y-4 rounded-xl border border-line bg-white p-4"
          >
            <p className="text-sm text-ink">{tr("careers.withdrawIntro")}</p>
            <p className="text-sm text-ink-muted">{tr("careers.withdrawWhatHappens")}</p>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-1"
              />
              <span>{tr("careers.withdrawConfirm")}</span>
            </label>
            {problem !== null && <p className="text-sm text-brand-700">{problem}</p>}
            <button
              type="submit"
              disabled={sending || !confirmed}
              className="w-full rounded-lg bg-brand px-4 py-2.5 font-semibold text-white disabled:opacity-50 sm:w-auto"
            >
              {sending ? tr("careers.withdrawSending") : tr("careers.withdrawSubmit")}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
