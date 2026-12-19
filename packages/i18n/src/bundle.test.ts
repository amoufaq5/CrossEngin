import { describe, expect, it } from "vitest";
import {
  checkBundleConsistency,
  DEFAULT_RENDERER_MISSING_STRATEGY,
  DEFAULT_VALIDATION_MISSING_STRATEGY,
  lookupTranslation,
  mergeBundles,
  TranslationBundleSchema,
  translationKeyGaps,
} from "./bundle.js";

describe("TranslationBundleSchema", () => {
  it("accepts a consistent bundle", () => {
    expect(() =>
      TranslationBundleSchema.parse({
        en: { hello: "Hello", bye: "Goodbye" },
        ar: { hello: "مرحبا", bye: "وداعا" },
      }),
    ).not.toThrow();
  });

  it("rejects a locale missing a key present in the reference", () => {
    expect(() =>
      TranslationBundleSchema.parse({
        en: { hello: "Hello", bye: "Goodbye" },
        ar: { hello: "مرحبا" },
      }),
    ).toThrow(/missing key 'bye'/);
  });

  // ADR-0560: the reference is `en`, never whichever locale is stored first. A manifest read back from
  // JSONB has its keys in JSONB's order (`ar` before `en`), so the answer must not depend on it.
  it("answers the same for a bundle whatever order its locales are stored in", () => {
    const enFirst = { en: { hello: "Hello" }, ar: { hello: "مرحبا", extra: "إضافي" } };
    const arFirst = { ar: { hello: "مرحبا", extra: "إضافي" }, en: { hello: "Hello" } };
    expect(TranslationBundleSchema.safeParse(enFirst).success).toBe(true);
    expect(TranslationBundleSchema.safeParse(arFirst).success).toBe(true);
    const short = (order: "en" | "ar") =>
      TranslationBundleSchema.safeParse(
        order === "en"
          ? { en: { hello: "Hello", bye: "Goodbye" }, ar: { hello: "مرحبا" } }
          : { ar: { hello: "مرحبا" }, en: { hello: "Hello", bye: "Goodbye" } },
      );
    for (const order of ["en", "ar"] as const) {
      const r = short(order);
      expect(r.success, order).toBe(false);
      if (!r.success) expect(r.error.issues.map((i) => i.path)).toEqual([["ar", "bye"]]);
    }
  });

  it("holds a bundle with no `en` locale to one key set, in either order", () => {
    for (const bundle of [
      { fr: { a: "A", b: "B" }, de: { a: "A" } },
      { de: { a: "A" }, fr: { a: "A", b: "B" } },
    ]) {
      const r = TranslationBundleSchema.safeParse(bundle);
      expect(r.success).toBe(false);
      if (!r.success) {
        expect(r.error.issues.map((i) => i.path)).toEqual([["de", "b"]]);
        expect(r.error.issues[0]?.message).toMatch(/no 'en' locale/);
      }
    }
    expect(TranslationBundleSchema.safeParse({ fr: { a: "A" }, de: { a: "A" } }).success).toBe(true);
  });

  it("names no gap for a locale holding more keys than the reference", () => {
    expect(translationKeyGaps({ ar: { a: "أ", b: "ب" }, en: { a: "A" } }, "en")).toEqual([]);
    expect(translationKeyGaps({ ar: { a: "أ", b: "ب" }, en: { a: "A" } }, "ar")).toEqual([
      { locale: "en", key: "b", reference: "ar" },
    ]);
  });

  it("rejects an invalid ICU message", () => {
    expect(() =>
      TranslationBundleSchema.parse({ en: { hello: "Hello {" } }),
    ).toThrow();
  });

  it("rejects a translation key with uppercase", () => {
    expect(() =>
      TranslationBundleSchema.parse({ en: { Hello: "Hi" } }),
    ).toThrow();
  });
});

describe("lookupTranslation", () => {
  const bundle = TranslationBundleSchema.parse({
    en: { hello: "Hello", bye: "Goodbye" },
    ar: { hello: "مرحبا", bye: "وداعا" },
  });

  it("returns exact match when present", () => {
    const r = lookupTranslation({ bundle, locale: "ar", key: "hello" });
    expect(r.message).toBe("مرحبا");
    expect(r.fallback).toBe(false);
  });

  it("falls back to default locale under fallback_default strategy", () => {
    const small = TranslationBundleSchema.parse({
      en: { greeting: "Hello", goodbye: "Goodbye" },
      fr: { greeting: "Bonjour", goodbye: "Au revoir" },
    });
    const r = lookupTranslation({
      bundle: small,
      locale: "ar",
      key: "greeting",
      options: { ...DEFAULT_RENDERER_MISSING_STRATEGY, strategy: "fallback_default" },
    });
    expect(r.message).toBe("Hello");
    expect(r.fallback).toBe(true);
    expect(r.resolvedLocale).toBe("en");
  });

  it("returns marker under show_marker strategy", () => {
    const r = lookupTranslation({
      bundle,
      locale: "fr",
      key: "missing.key",
      options: DEFAULT_VALIDATION_MISSING_STRATEGY,
    });
    expect(r.message).toContain("missing.key");
  });

  it("throws under throw strategy", () => {
    expect(() =>
      lookupTranslation({
        bundle,
        locale: "fr",
        key: "missing.key",
        options: { strategy: "throw", defaultLocale: "en" },
      }),
    ).toThrow(/missing translation/);
  });

  it("returns the key under show_key strategy", () => {
    const r = lookupTranslation({
      bundle,
      locale: "fr",
      key: "missing.key",
      options: { strategy: "show_key", defaultLocale: "en" },
    });
    expect(r.message).toBe("missing.key");
  });
});

describe("checkBundleConsistency", () => {
  it("flags placeholder differences", () => {
    const bundle = TranslationBundleSchema.parse({
      en: { greet: "Hello {name}" },
      ar: { greet: "مرحبا {patient}" },
    });
    const issues = checkBundleConsistency(bundle, "en");
    expect(issues).toHaveLength(1);
    if (issues[0] !== undefined) {
      expect(issues[0].locale).toBe("ar");
      expect(issues[0].missing).toContain("name");
      expect(issues[0].extra).toContain("patient");
    }
  });

  it("returns no issues when placeholders match", () => {
    const bundle = TranslationBundleSchema.parse({
      en: { greet: "Hello {name}" },
      ar: { greet: "مرحبا {name}" },
    });
    expect(checkBundleConsistency(bundle, "en")).toEqual([]);
  });
});

describe("mergeBundles", () => {
  it("merges per-locale + per-key with overlay-wins", () => {
    const base = { en: { hello: "Hello", bye: "Goodbye" } };
    const overlay = { en: { hello: "Hi" }, ar: { hello: "مرحبا" } };
    const merged = mergeBundles(base, overlay);
    expect(merged.en?.hello).toBe("Hi");
    expect(merged.en?.bye).toBe("Goodbye");
    expect(merged.ar?.hello).toBe("مرحبا");
  });
});
