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

export function chooseLocale(locale: Locale): void {
  writeCookie(LOCALE_COOKIE, locale);
  window.location.reload();
}

export function chooseDigits(digits: DigitSystem): void {
  writeCookie(DIGITS_COOKIE, digits);
  window.location.reload();
}
