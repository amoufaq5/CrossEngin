"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { formatCount } from "@/lib/format";
import { trn } from "@/lib/i18n";
import { CHAT_UNREAD_POLL_MS, fetchUnread } from "@/lib/team-chat";

// The sidebar's Chat link with its unread figure (ADR-0566). Shown only when the route answers: a
// deployment without team chat answers 404 and a credential naming no person 403, and neither should
// lead anywhere. `null` is "not known", which renders no link.

export function ChatNavLink({ pathname }: { pathname: string }) {
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = (): void => {
      if (document.visibilityState !== "visible") return;
      fetchUnread()
        .then((r) => alive && setTotal(r.total))
        .catch(() => alive && setTotal(null));
    };
    tick();
    const timer = window.setInterval(tick, CHAT_UNREAD_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);
  if (total === null) return null;
  return (
    <Link
      href="/chat"
      className={`mb-2 flex items-center rounded-lg px-3 py-2 text-sm font-medium transition ${
        pathname === "/chat"
          ? "border-s-2 border-brand bg-brand-50 font-semibold text-brand-700"
          : "text-ink-muted hover:bg-surface-soft hover:text-ink"
      }`}
    >
      {trn("teamChat.navLink", {
        v0: total > 0 && (
          <span className="ms-auto rounded-full bg-brand px-2 py-0.5 text-[11px] font-semibold text-white">
            {formatCount(total)}
          </span>
        ),
      })}
    </Link>
  );
}
