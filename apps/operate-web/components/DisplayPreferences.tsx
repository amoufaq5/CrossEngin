"use client";

import type { ReactElement } from "react";

import {
  currentDigits,
  currentLocale,
  DIGIT_SYSTEMS,
  LOCALE_INFO,
  LOCALES,
  localizeDigits,
  tr,
} from "@/lib/i18n";
import { chooseDigits, chooseLocale } from "@/lib/i18n/preferences";
import { isDigitSystem, isLocale } from "@/lib/i18n/locale";

/**
 * The console's language and digits, for this browser. Kept in cookies the server reads for the
 * first paint, not in the user's record: the same person may want Arabic on the office desktop and
 * English on a shared laptop, and a choice made before signing in (on the login page) has no user
 * to belong to yet.
 */
export function DisplayPreferences(): ReactElement {
  const locale = currentLocale();
  const digits = currentDigits();
  return (
    <div className="mb-4 rounded-xl border border-line bg-white p-6">
      <h2 className="text-sm font-bold tracking-tight text-ink">
        {tr("displayPreferences.title")}
      </h2>
      <p className="mt-1 text-xs text-ink-faint">{tr("displayPreferences.storedInBrowser")}</p>
      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
        <label className="block">
          <span className="label">{tr("displayPreferences.language")}</span>
          <select
            className="field"
            value={locale}
            onChange={(e) => {
              if (isLocale(e.target.value)) void chooseLocale(e.target.value);
            }}
          >
            {LOCALES.map((l) => (
              <option key={l} value={l} lang={l}>
                {LOCALE_INFO[l].nativeName}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="label">{tr("displayPreferences.digits")}</span>
          <select
            className="field"
            value={digits}
            onChange={(e) => {
              if (isDigitSystem(e.target.value)) chooseDigits(e.target.value);
            }}
          >
            {DIGIT_SYSTEMS.map((d) => (
              <option key={d} value={d}>
                {tr(
                  d === "latn"
                    ? "displayPreferences.digitsLatin"
                    : "displayPreferences.digitsArabicIndic",
                  {
                    sample: localizeDigits("0123456789", d),
                  },
                )}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
}
