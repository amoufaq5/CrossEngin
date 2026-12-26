"use client";

import Link from "next/link";
import { useState } from "react";

import { LanguageSwitch } from "@/components/LanguageSwitch";
import { RecordQuestionBox } from "@/components/RecordQuestionBox";
import { RecordSearchBox } from "@/components/RecordSearchBox";
import { roleLabel, useSchema, viewerIsPerson, viewerLabel } from "@/lib/schema";
import { LOGIN_PATH, signOutDestination } from "@/lib/session";
import { tr, trn } from "@/lib/i18n";

/**
 * SAP-Fiori-style shell bar: a translucent, blurred top bar spanning the whole
 * app, carrying the brand mark, product title, and the viewer/tenant cluster.
 * The side navigation and work area sit below it.
 */
export function ShellBar({
  navOpen = false,
  onToggleNav,
}: { navOpen?: boolean; onToggleNav?: () => void } = {}) {
  const { schema } = useSchema();
  const [signingOut, setSigningOut] = useState(false);
  const viewer = schema?.viewer ?? null;
  const roleName = viewer ? roleLabel(schema, viewer.primaryRole) : null;
  // The person, else the role: a role-derived initial gave every `erp_admin` the same letter.
  const label = viewerLabel(schema);
  const initial = (label ?? "A").trim().charAt(0).toUpperCase();

  /**
   * The only caller of `/api/auth/logout`. A full document load afterwards for the same
   * reason the login does one: **no module-level cache in `lib/` has any invalidation**, so a
   * client-side navigation would leave the signed-out principal's entity list and role on
   * screen. Stated as the property and not only as the roster, because the roster grows —
   * today it is the schema, the reference labels, the subscription problem and the unread
   * badge count, and the fourth arrived without this comment being read. The navigation runs
   * whether or not the POST
   * succeeded — a sign-out that reports a failure and leaves the user looking at their data
   * is the worse of the two outcomes, and the cookie is `httpOnly` so this is the only
   * mechanism there is.
   */
  async function signOut(): Promise<void> {
    if (signingOut) return;
    setSigningOut(true);
    let destination = LOGIN_PATH;
    try {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        headers: { accept: "application/json" },
      });
      // `{ok, ended}`: the cookie is cleared either way, and `ended: false` means operate-server did
      // not revoke the session, so the login page says the token outlives this sign-out
      // (ADR-0448 Q8, closed by ADR-0478). It used to read nothing from the body.
      if (res.ok) destination = signOutDestination(await res.json().catch(() => null));
    } catch {
      // fall through to the navigation
    }
    window.location.href = destination;
  }

  return (
    <header className="shell-bar">
      {onToggleNav !== undefined && (
        <button
          type="button"
          onClick={onToggleNav}
          aria-expanded={navOpen}
          aria-label={navOpen ? tr("common.closeNavigation") : tr("common.openNavigation")}
          className="flex h-9 w-9 items-center justify-center rounded-lg border border-line text-ink-muted hover:text-ink md:hidden"
        >
          <svg
            viewBox="0 0 20 20"
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            aria-hidden="true"
          >
            {navOpen ? <path d="M5 5l10 10M15 5L5 15" /> : <path d="M3 6h14M3 10h14M3 14h14" />}
          </svg>
        </button>
      )}
      <Link href="/" className="flex items-center gap-2.5">
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-sm font-black text-white shadow-tile">
          {tr("common.ce")}
        </span>
        <span className="hidden text-[15px] font-extrabold tracking-tight text-ink sm:block">
          {trn("common.crossengin", {
            span: <span className="font-semibold text-ink-muted">{tr("common.operate")}</span>,
          })}
        </span>
      </Link>

      <div className="ms-auto flex items-center gap-3">
        {/* Every credential that can list records can search them (ADR-0642): the server runs each
            entity's own list as the caller, so the box hides itself when the route is not mounted. */}
        <RecordSearchBox />
        {/* A question is asked as the signed-in person (ADR-0496), so a credential naming nobody gets no box. */}
        {viewerIsPerson(schema) ? <RecordQuestionBox /> : null}
        <span className="hidden items-center gap-1.5 rounded-lg bg-surface-soft/80 px-3 py-1.5 text-xs font-semibold text-ink-muted md:inline-flex">
          {trn("shellBar.workspace", {
            span: <span className="h-1.5 w-1.5 rounded-full bg-brand" />,
          })}
        </span>
        <LanguageSwitch />
        {label ? (
          <span className="hidden text-xs font-medium text-ink-faint lg:inline">{label}</span>
        ) : null}
        <span
          className="flex h-8 w-8 items-center justify-center rounded-full bg-brand/10 text-xs font-bold text-brand-700 ring-1 ring-brand/20"
          title={
            label === null
              ? tr("common.account")
              : roleName === null || label === roleName
                ? label
                : `${label} · ${roleName}`
          }
        >
          {initial}
        </span>
        <button
          onClick={() => void signOut()}
          disabled={signingOut}
          className="text-xs font-semibold text-ink-faint transition hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          title={tr("shellBar.signOut")}
        >
          {signingOut ? tr("shellBar.signingOut") : tr("shellBar.signOut")}
        </button>
      </div>
    </header>
  );
}
