// Which language and which digits the console is shown in, and where that choice is kept.
//
// Imported by the server layout (to write `<html lang dir data-digits>`) and by the client
// translator (to read them back), so it holds no React and no catalog.

export const LOCALES = ["en", "ar"] as const;
export type Locale = (typeof LOCALES)[number];

/**
 * Western (`latn`) or Arabic-Indic (`arab`) digits. A setting rather than a fixed choice: Gulf
 * business software is split — invoices and statements mostly print Western digits beside Latin
 * document numbers, while some readers expect ٠١٢٣ throughout. The default is `latn` for both
 * languages, because an Arabic screen full of `INV-2026-00017`, IBANs and SKUs would otherwise
 * mix two digit systems in one line.
 */
export const DIGIT_SYSTEMS = ["latn", "arab"] as const;
export type DigitSystem = (typeof DIGIT_SYSTEMS)[number];

/** The cookies the choice lives in. Per browser, readable by the server for the first paint. */
export const LOCALE_COOKIE = "ce_locale";
export const DIGITS_COOKIE = "ce_digits";

/** A year: long enough to be a preference rather than a session. */
export const PREFERENCE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export interface LocaleInfo {
  readonly code: Locale;
  /** The language's own name for itself — what a language switch must show. */
  readonly nativeName: string;
  readonly dir: "ltr" | "rtl";
}

export const LOCALE_INFO: Readonly<Record<Locale, LocaleInfo>> = {
  en: { code: "en", nativeName: "English", dir: "ltr" },
  ar: { code: "ar", nativeName: "العربية", dir: "rtl" },
};

export function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "ar";
}

export function isDigitSystem(value: unknown): value is DigitSystem {
  return value === "latn" || value === "arab";
}

/**
 * The language for a request: the stored choice when there is one, else the first of the
 * browser's `Accept-Language` languages this console speaks, else English. Quality values are
 * honoured, so `en;q=0.4, ar;q=0.9` is Arabic.
 */
export function resolveLocale(
  stored: string | undefined | null,
  acceptLanguage: string | undefined | null,
): Locale {
  if (isLocale(stored)) return stored;
  const ranked = (acceptLanguage ?? "")
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
      return {
        base: tag.toLowerCase().split("-")[0] ?? "",
        q: q === undefined ? 1 : Number(q),
        index,
      };
    })
    .filter((x) => x.base !== "" && Number.isFinite(x.q) && x.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { base } of ranked) if (isLocale(base)) return base;
  return "en";
}

export function resolveDigits(stored: string | undefined | null): DigitSystem {
  return isDigitSystem(stored) ? stored : "latn";
}

/** The BCP 47 tag `Intl` formats with: Arabic with an explicit numbering system and the Gregorian calendar. */
export function intlTag(locale: Locale, digits: DigitSystem): string {
  if (locale === "ar") return `ar-u-ca-gregory-nu-${digits}`;
  return digits === "arab" ? "en-US-u-nu-arab" : "en-US";
}
