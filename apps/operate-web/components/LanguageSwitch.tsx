"use client";

import type { ReactElement } from "react";

import { currentLocale, LOCALE_INFO, LOCALES, tr } from "@/lib/i18n";
import { chooseLocale } from "@/lib/i18n/preferences";

/**
 * The other language, named in itself — `العربية` on an English page, `English` on an Arabic one —
 * because a reader who cannot read the current language must still be able to find the switch.
 */
export function LanguageSwitch({ className = "" }: { className?: string }): ReactElement {
  const here = currentLocale();
  const other = LOCALES.find((l) => l !== here) ?? "en";
  const info = LOCALE_INFO[other];
  return (
    <button
      type="button"
      onClick={() => void chooseLocale(other)}
      lang={info.code}
      dir={info.dir}
      title={tr("common.switchLanguage")}
      aria-label={tr("common.switchLanguage")}
      className={`rounded-lg border border-line bg-white/80 px-2.5 py-1 text-xs font-semibold text-ink-muted transition hover:text-ink ${className}`}
    >
      {info.nativeName}
    </button>
  );
}
