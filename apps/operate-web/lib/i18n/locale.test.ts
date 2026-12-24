import { describe, expect, it } from "vitest";

import { intlTag, LOCALE_INFO, resolveDigits, resolveLocale } from "./locale";

describe("resolveLocale", () => {
  it("keeps a stored choice over the browser", () => {
    expect(resolveLocale("ar", "en-US,en;q=0.9")).toBe("ar");
    expect(resolveLocale("en", "ar-AE")).toBe("en");
  });

  it("takes the browser's best language this console speaks, honouring quality values", () => {
    expect(resolveLocale(undefined, "ar-AE,ar;q=0.9,en;q=0.8")).toBe("ar");
    expect(resolveLocale(null, "en;q=0.4, ar;q=0.9")).toBe("ar");
    expect(resolveLocale(null, "fr-FR, ar;q=0.5")).toBe("ar");
    expect(resolveLocale(null, "fr-FR, de")).toBe("en");
    expect(resolveLocale(null, "ar;q=0")).toBe("en");
  });

  it("ignores a stored value it does not know", () => {
    expect(resolveLocale("xx", "ar")).toBe("ar");
    expect(resolveLocale("xx", undefined)).toBe("en");
  });
});

describe("digits and Intl tags", () => {
  it("default to Western digits", () => {
    expect(resolveDigits(undefined)).toBe("latn");
    expect(resolveDigits("arab")).toBe("arab");
    expect(resolveDigits("hanidec")).toBe("latn");
  });

  it("name the numbering system and keep the Gregorian calendar in Arabic", () => {
    expect(intlTag("ar", "latn")).toBe("ar-u-ca-gregory-nu-latn");
    expect(intlTag("ar", "arab")).toBe("ar-u-ca-gregory-nu-arab");
    expect(intlTag("en", "latn")).toBe("en-US");
    expect(new Intl.NumberFormat(intlTag("ar", "latn")).format(1234.5)).toMatch(/1.?234.5|1٬234٫5/);
    expect(
      new Intl.DateTimeFormat(intlTag("ar", "latn"), { year: "numeric" }).format(
        new Date("2026-06-01T00:00:00Z"),
      ),
    ).toContain("2026");
  });

  it("set the direction per language", () => {
    expect(LOCALE_INFO.ar.dir).toBe("rtl");
    expect(LOCALE_INFO.en.dir).toBe("ltr");
  });
});
