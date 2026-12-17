"use client";

import { useSyncExternalStore, type ReactElement, type ReactNode } from "react";

const noSubscription = (): (() => void) => () => undefined;

/**
 * Renders the console in the browser only.
 *
 * Every word the console shows comes from `tr`, which reads the language off the document the
 * server rendered (`<html lang>`). A server renders many visitors' pages concurrently, so a
 * translator holding "the current language" there would leak one visitor's language into
 * another's page, and a translator reading nothing would render English that the browser then
 * re-renders in Arabic — a hydration mismatch on every Arabic page. Holding the children back
 * until the browser renders them removes both: nothing language-dependent is ever rendered on the
 * server. The cost is the server-rendered text, which this console never had to speak of — every
 * page fetches its data in the browser and opened on a loading state before this existed.
 */
export function LocaleGate({ children }: { children: ReactNode }): ReactElement {
  const inBrowser = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  if (!inBrowser) return <div className="min-h-screen bg-surface-soft" aria-busy="true" />;
  return <>{children}</>;
}
