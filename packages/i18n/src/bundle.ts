import { z } from "zod";
import { BCP47Schema, type Bcp47Locale } from "./locales.js";
import { checkPlaceholderConsistency, IcuMessageSchema } from "./messageformat.js";

const TRANSLATION_KEY_REGEX = /^[a-z][a-zA-Z0-9._-]*$/;

export const TranslationKeySchema = z.string().regex(TRANSLATION_KEY_REGEX, {
  message: "translation key must be 'lowercase.dot.case' or 'kebab-case'",
});

export const LocaleMessagesSchema = z.record(TranslationKeySchema, IcuMessageSchema);
export type LocaleMessages = z.infer<typeof LocaleMessagesSchema>;

/**
 * The locale a bundle is compared against when nothing declares one: the platform's default, which is
 * also `TenantI18nConfigSchema.defaultLocale`'s default and `DEFAULT_RENDERER_MISSING_STRATEGY`'s.
 */
export const DEFAULT_REFERENCE_LOCALE: Bcp47Locale = "en";

/** A translation bundle's shape, with no rule across its locales. */
export const TranslationBundleShapeSchema = z.record(BCP47Schema, LocaleMessagesSchema);

export interface TranslationKeyGap {
  readonly locale: Bcp47Locale;
  readonly key: string;
  /** The locale holding the key, or `null` when the bundle has no reference and the key is held elsewhere. */
  readonly reference: Bcp47Locale | null;
}

/**
 * The keys a bundle's locales lack (ADR-0560).
 *
 * With a reference locale, every other locale must hold every key the reference holds; a locale may
 * hold more. With none (`null`, or a reference the bundle has no messages for), every locale must
 * hold every key any locale holds. Neither rule reads the order the locales are stored in, which is
 * the point: this used to take the **first** locale as the reference, and a manifest stored as JSONB
 * comes back with its keys in JSONB's order (`ar` before `en`), so whether a manifest read back
 * depended on how a database happened to order two keys.
 */
export function translationKeyGaps(
  bundle: Readonly<Record<string, Readonly<Record<string, string>>>>,
  referenceLocale: Bcp47Locale | null,
): readonly TranslationKeyGap[] {
  const locales = Object.keys(bundle).sort();
  const gaps: TranslationKeyGap[] = [];
  const reference =
    referenceLocale !== null && bundle[referenceLocale] !== undefined ? referenceLocale : null;
  if (reference !== null) {
    const referenceKeys = Object.keys(bundle[reference] ?? {});
    for (const locale of locales) {
      if (locale === reference) continue;
      const held = bundle[locale] ?? {};
      for (const key of referenceKeys)
        if (!Object.hasOwn(held, key)) gaps.push({ locale, key, reference });
    }
    return gaps;
  }
  const union = new Set<string>();
  for (const locale of locales) for (const key of Object.keys(bundle[locale] ?? {})) union.add(key);
  for (const locale of locales) {
    const held = bundle[locale] ?? {};
    for (const key of [...union].sort())
      if (!Object.hasOwn(held, key)) gaps.push({ locale, key, reference: null });
  }
  return gaps;
}

/** The sentence a gap is reported in, shared by the two schemas that report one. */
export function translationKeyGapMessage(gap: TranslationKeyGap): string {
  return gap.reference !== null
    ? `locale '${gap.locale}' is missing key '${gap.key}' present in '${gap.reference}'`
    : `locale '${gap.locale}' is missing key '${gap.key}' present in another locale of a bundle with no '${DEFAULT_REFERENCE_LOCALE}' locale`;
}

/**
 * A bundle with no declared default locale: compared against `en` when it has one, and otherwise
 * held to one key set across every locale. A bundle that sits under a declared default is read by
 * `TenantI18nConfigSchema`, which compares it against that default instead.
 */
export const TranslationBundleSchema = TranslationBundleShapeSchema.superRefine((bundle, ctx) => {
  for (const gap of translationKeyGaps(bundle, DEFAULT_REFERENCE_LOCALE)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [gap.locale, gap.key],
      message: translationKeyGapMessage(gap),
    });
  }
});
export type TranslationBundle = z.infer<typeof TranslationBundleSchema>;

export const MISSING_KEY_STRATEGIES = [
  "fallback_default",
  "show_marker",
  "show_key",
  "throw",
] as const;
export type MissingKeyStrategy = (typeof MISSING_KEY_STRATEGIES)[number];

export interface MissingTranslationStrategyOptions {
  readonly strategy: MissingKeyStrategy;
  readonly defaultLocale: Bcp47Locale;
  readonly markerTemplate?: string;
}

export const DEFAULT_RENDERER_MISSING_STRATEGY: MissingTranslationStrategyOptions = Object.freeze({
  strategy: "fallback_default",
  defaultLocale: "en",
  markerTemplate: "[{locale}]",
});

export const DEFAULT_VALIDATION_MISSING_STRATEGY: MissingTranslationStrategyOptions = Object.freeze(
  {
    strategy: "show_marker",
    defaultLocale: "en",
    markerTemplate: "[Translation needed: {key}]",
  },
);

export interface LookupInput {
  readonly bundle: TranslationBundle;
  readonly locale: Bcp47Locale;
  readonly key: string;
  readonly options?: MissingTranslationStrategyOptions;
}

export interface LookupResult {
  readonly message: string;
  readonly resolvedLocale: Bcp47Locale | null;
  readonly fallback: boolean;
}

export function lookupTranslation(input: LookupInput): LookupResult {
  const opts = input.options ?? DEFAULT_RENDERER_MISSING_STRATEGY;
  const messages = input.bundle[input.locale];
  const exact = messages?.[input.key];
  if (exact !== undefined) {
    return { message: exact, resolvedLocale: input.locale, fallback: false };
  }
  if (opts.strategy === "throw") {
    throw new Error(`missing translation '${input.key}' in locale '${input.locale}'`);
  }
  if (opts.strategy === "show_key") {
    return { message: input.key, resolvedLocale: null, fallback: false };
  }
  if (opts.strategy === "show_marker") {
    const template = opts.markerTemplate ?? "[{key}]";
    return {
      message: template.replace("{locale}", input.locale).replace("{key}", input.key),
      resolvedLocale: null,
      fallback: false,
    };
  }
  const defaultMessages = input.bundle[opts.defaultLocale];
  const fallback = defaultMessages?.[input.key];
  if (fallback !== undefined) {
    return { message: fallback, resolvedLocale: opts.defaultLocale, fallback: true };
  }
  return { message: input.key, resolvedLocale: null, fallback: true };
}

export interface BundleConsistencyIssue {
  readonly locale: Bcp47Locale;
  readonly key: string;
  readonly missing: readonly string[];
  readonly extra: readonly string[];
}

export function checkBundleConsistency(
  bundle: TranslationBundle,
  referenceLocale: Bcp47Locale,
): readonly BundleConsistencyIssue[] {
  const reference = bundle[referenceLocale];
  if (reference === undefined) return [];
  const issues: BundleConsistencyIssue[] = [];
  for (const [locale, messages] of Object.entries(bundle)) {
    if (locale === referenceLocale) continue;
    for (const [key, refMessage] of Object.entries(reference)) {
      const message = messages[key];
      if (message === undefined) continue;
      const { missing, extra } = checkPlaceholderConsistency(refMessage, message);
      if (missing.length > 0 || extra.length > 0) {
        issues.push({ locale: locale as Bcp47Locale, key, missing, extra });
      }
    }
  }
  return issues;
}

export function mergeBundles(
  base: TranslationBundle,
  overlay: TranslationBundle,
): TranslationBundle {
  const merged: Record<string, LocaleMessages> = {};
  for (const [locale, messages] of Object.entries(base)) {
    merged[locale] = { ...messages };
  }
  for (const [locale, messages] of Object.entries(overlay)) {
    merged[locale] = { ...(merged[locale] ?? {}), ...messages };
  }
  return merged;
}
