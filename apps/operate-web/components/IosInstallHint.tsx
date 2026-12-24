"use client";

import { useEffect, useState } from "react";

import { tr } from "@/lib/i18n";
import {
  readHintDismissed,
  shouldShowIosInstallHint,
  writeHintDismissed,
} from "@/lib/pwa/ios-install-hint";

/** The browser's `localStorage`, or `null` where reading the property itself throws (blocked site data). */
function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Tells an iPhone or iPad Safari user how to install the console (ADR-0563): Safari offers no install
 * prompt, so without this the app is installable only by someone who already knows Share → Add to
 * Home Screen. Decided once on mount from the browser's own facts (`lib/pwa/ios-install-hint.ts`
 * holds the rule and its tests); shown nowhere else, never once installed, and never again in this
 * browser after it is dismissed.
 */
export function IosInstallHint(): React.ReactElement | null {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const nav = navigator as Navigator & { readonly standalone?: boolean };
    setShow(
      shouldShowIosInstallHint(
        {
          userAgent: nav.userAgent,
          maxTouchPoints: nav.maxTouchPoints ?? 0,
          navigatorStandalone: nav.standalone,
          displayModeStandalone:
            typeof window.matchMedia === "function" &&
            window.matchMedia("(display-mode: standalone)").matches,
        },
        readHintDismissed(browserStorage()),
      ),
    );
  }, []);
  if (!show) return null;
  const dismiss = (): void => {
    writeHintDismissed(browserStorage());
    setShow(false);
  };
  return (
    <div
      role="status"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-line bg-white px-4 py-3 shadow-lg"
    >
      <div className="mx-auto flex max-w-xl items-start gap-3 text-sm text-ink">
        <p className="flex-1">{tr("layout.iosInstallHint")}</p>
        <button
          type="button"
          onClick={dismiss}
          className="rounded-lg border border-line px-3 py-1 text-sm text-ink-muted hover:bg-surface-soft"
        >
          {tr("layout.iosInstallHintDismiss")}
        </button>
      </div>
    </div>
  );
}
