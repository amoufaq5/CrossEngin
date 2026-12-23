"use client";

// Changing the console's language or digits: write the cookie the server layout reads, then reload.
//
// A reload rather than a re-render because every module-level label (a nav list, a status map) was
// translated when its module loaded, and the server layout has to write the new `<html lang dir>`;
// a full document load is the one change that reaches all of them at once.

import {
  DIGITS_COOKIE,
  LOCALE_COOKIE,
  PREFERENCE_MAX_AGE_SECONDS,
  type DigitSystem,
  type Locale,
} from "./locale";

function writeCookie(name: string, value: string): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${name}=${value}; Path=/; Max-Age=${PREFERENCE_MAX_AGE_SECONDS}; SameSite=Lax${secure}`;
}

/**
 * The cookie is per browser, and a notice email is rendered by the server minutes later with no
 * browser in sight — so the choice is also written to the person's own record (ADR-0572), which is
 * what their emails and texts are written in. Best-effort and bounded: signed out, on a server that
 * does not offer the route, or slow, the console still changes language at once; only the emails do
 * not follow until the person changes it again or sets it on the notification settings page.
 */
export async function chooseLocale(locale: Locale): Promise<void> {
  writeCookie(LOCALE_COOKIE, locale);
  try {
    await fetch("/api/v1/account/language", {
      method: "PUT",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ locale }),
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // The console's language changes whatever the server said.
  }
  window.location.reload();
}

export function chooseDigits(digits: DigitSystem): void {
  writeCookie(DIGITS_COOKIE, digits);
  window.location.reload();
}
