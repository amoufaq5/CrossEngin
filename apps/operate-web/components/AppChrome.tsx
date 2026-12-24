"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";

import { ShellBar } from "@/components/ShellBar";
import { Sidebar } from "@/components/Sidebar";
import { SubscriptionBanner } from "@/components/SubscriptionBanner";
import { LOGIN_PATH, REQUEST_ACCESS_PATH } from "@/lib/session";

/**
 * The authenticated chrome, and the one decision about when it renders.
 *
 * `/login` gets `children` alone, and that is not cosmetic: `ShellBar` and `Sidebar` each
 * call `useSchema()` independently, so rendering them over the login form would fire
 * `/api/v1/meta/schema` from a browser that by definition holds no session — a guaranteed
 * 401 whose own handler is a redirect to the page the user is already looking at.
 *
 * A client component in the root layout rather than a route group: a route group does not
 * escape the root layout either, so it would move every page in the app for the same one-line
 * decision. (This used to add that moving them would cost their static prerendering; since the
 * root layout reads the language cookie, every page renders per request anyway — ADR-0532.)
 */
export function AppChrome({ children }: { children: ReactNode }): ReactElement {
  const pathname = usePathname();

  // The access-request page is in the same position as the login for the same reason: its visitor
  // holds no session, so the shell's schema read would be a guaranteed 401 and a redirect away from
  // the form they came to fill in.
  // Below the `md` breakpoint the sidebar is a drawer the shell bar's menu button opens, and a
  // navigation closes it; at phone width a 16rem column beside the page left the page a sliver.
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => setNavOpen(false), [pathname]);

  // A public careers page (ADR-0564) is read by applicants who hold no account at all.
  if (
    pathname === LOGIN_PATH ||
    pathname === REQUEST_ACCESS_PATH ||
    pathname.startsWith("/careers/")
  )
    return <>{children}</>;

  return (
    <div className="flex min-h-screen flex-col">
      <ShellBar navOpen={navOpen} onToggleNav={() => setNavOpen((o) => !o)} />
      <div className="flex flex-1 overflow-hidden">
        {navOpen && (
          <div
            className="fixed inset-0 top-14 z-30 bg-ink/20 md:hidden"
            onClick={() => setNavOpen(false)}
            aria-hidden="true"
          />
        )}
        <Sidebar open={navOpen} />
        <main className="h-[calc(100vh-3.5rem)] flex-1 overflow-y-auto">
          <SubscriptionBanner />
          {children}
        </main>
      </div>
    </div>
  );
}
