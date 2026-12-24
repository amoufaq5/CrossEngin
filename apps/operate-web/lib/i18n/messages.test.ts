import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  codeLabel,
  localizeDigits,
  placeholders,
  translate,
  type Message,
  type MessageKey,
} from "./index";
import { scanSource } from "./literal-scan";
import { AR } from "./messages/ar";
import { EN, EN_AREAS } from "./messages/en";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ARABIC_LETTER = /[\u0600-\u06FF]/;

function texts(message: Message): string[] {
  return typeof message === "string"
    ? [message]
    : Object.values(message).filter((v): v is string => typeof v === "string");
}

function edges(message: Message): [number, number] {
  const t = typeof message === "string" ? message : message.other;
  return [t.length - t.trimStart().length, t.length - t.trimEnd().length];
}

describe("the two catalogs", () => {
  const keys = Object.keys(EN) as MessageKey[];

  it("are non-trivial and every key belongs to the area its prefix names", () => {
    expect(keys.length).toBeGreaterThan(1200);
    for (const [area, messages] of Object.entries(EN_AREAS)) {
      const prefix = area === "importPage" ? "import" : area;
      for (const key of Object.keys(messages)) expect(key.startsWith(`${prefix}.`)).toBe(true);
    }
  });

  it("hold exactly the same keys", () => {
    expect(Object.keys(AR).sort()).toEqual([...keys].sort());
  });

  it.each(keys)("%s agrees on placeholders, edge spaces and plural shape", (key) => {
    const en = EN[key] as Message;
    const ar = AR[key];
    expect(placeholders(ar)).toEqual(placeholders(en));
    expect(edges(ar)).toEqual(edges(en));
    if (typeof en !== "string") expect(typeof ar).toBe("object");
    for (const t of texts(ar)) expect(t.trim()).not.toBe("");
  });

  it("every Arabic message is in Arabic, or is the English message unchanged because it is a code", () => {
    const unchanged: MessageKey[] = [];
    for (const key of keys) {
      const ar = AR[key];
      const arTexts = texts(ar);
      if (arTexts.every((t) => ARABIC_LETTER.test(t))) continue;
      expect(ar, key).toEqual(EN[key]);
      unchanged.push(key);
    }
    // Product names, flags, env keys, CSS and paths: a short list, and every member a code.
    expect(unchanged.length).toBeLessThan(40);
    for (const key of unchanged) {
      for (const t of texts(AR[key]))
        expect(t, key).not.toMatch(/\b[a-z]{4,} [a-z]{4,} [a-z]{4,}\b/);
    }
  });

  it("no Arabic message carries a run of English words outside a code span", () => {
    for (const key of Object.keys(AR) as MessageKey[]) {
      for (const t of texts(AR[key])) {
        if (!ARABIC_LETTER.test(t)) continue;
        expect(t.replace(/`[^`]*`/g, ""), key).not.toMatch(
          /\b[A-Za-z]{3,} [A-Za-z]{3,} [A-Za-z]{3,}\b/,
        );
      }
    }
  });

  it("a forward arrow points the reading direction in each language", () => {
    expect(EN["entityRecord.viewAll"]).toContain("→");
    expect(AR["entityRecord.viewAll"]).toContain("←");
    expect(EN["common.platform"]).toContain("←");
    expect(AR["common.platform"]).toContain("→");
  });
});

describe("translate", () => {
  it("substitutes params and isolates them in Arabic so a Latin value keeps its direction", () => {
    expect(translate("en", "entityRecord.showing", { length: 2, total: 9 })).toBe(
      "Showing 2 of 9.",
    );
    const ar = translate("ar", "entityRecord.transitionApplied", { name: "send" });
    expect(ar).toContain("\u2068send\u2069");
  });

  it("chooses the Arabic plural form by count", () => {
    expect(translate("ar", "notifications.nNotices", { count: 1 })).toBe("إشعار واحد");
    expect(translate("ar", "notifications.nNotices", { count: 2 })).toBe("إشعاران");
    expect(translate("ar", "notifications.nNotices", { count: 3 })).toContain("إشعارات");
    expect(translate("ar", "notifications.nNotices", { count: 11 })).toContain("إشعارًا");
    expect(translate("en", "notifications.nNotices", { count: 1 })).toBe("1 notice");
  });

  it("leaves a missing param visible rather than inventing one", () => {
    expect(translate("en", "entityRecord.showing", { length: 2 })).toBe("Showing 2 of {total}.");
  });

  it("labels a known server code and makes an unknown one readable", () => {
    expect(codeLabel("pending_deletion")).toBe("Pending deletion");
    expect(codeLabel("some_new_state")).toBe("Some New State");
  });
});

describe("localizeDigits", () => {
  it("turns Western digits and the separators between them into Arabic-Indic ones", () => {
    expect(localizeDigits("1,234.50 AED", "arab")).toBe("١٬٢٣٤٫٥٠ AED");
    expect(localizeDigits("Page 2.", "arab")).toBe("Page ٢.");
    expect(localizeDigits("1,234.50", "latn")).toBe("1,234.50");
  });
});

describe("Arabic pages", () => {
  const original = (globalThis as { document?: unknown }).document;
  afterEach(() => {
    (globalThis as { document?: unknown }).document = original;
  });

  it("read the language and digits off the document", async () => {
    (globalThis as { document?: unknown }).document = {
      documentElement: { lang: "ar", dataset: { digits: "arab" } },
    };
    const { tr, currentDigits, uiIntlTag } = await import("./index");
    expect(tr("common.save")).toBe("حفظ");
    expect(currentDigits()).toBe("arab");
    expect(uiIntlTag()).toBe("ar-u-ca-gregory-nu-arab");
  });

  it("point their arrows the Arabic way", async () => {
    const { forwardArrow, backArrow } = await import("./index");
    expect([forwardArrow("en"), backArrow("en")]).toEqual(["→", "←"]);
    expect([forwardArrow("ar"), backArrow("ar")]).toEqual(["←", "→"]);
  });
});

// No console source may render a sentence outside a catalog. The excluded files are the catalogs
// themselves, the route handlers (which answer the API, not a person) and the server-side helpers
// that build no visible text.
describe("console sources", () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  for (const dir of ["app", "components", "lib"]) walk(join(ROOT, dir));
  const skipped = (rel: string): boolean =>
    rel.startsWith("app/api/") ||
    rel.includes(".test.") ||
    rel.startsWith("lib/i18n/") ||
    [
      "lib/refusal-catalog.ts",
      "lib/refusal-catalog-ar.ts",
      "lib/upstream.ts",
      "lib/proxy-guard.ts",
      "lib/oidc.ts",
    ].includes(rel) ||
    !/\.(ts|tsx)$/.test(rel);
  const scanned = files.map((f) => relative(ROOT, f)).filter((r) => !skipped(r));

  it("are found", () => {
    expect(scanned.length).toBeGreaterThan(60);
    expect(scanned).toContain("app/page.tsx");
  });

  it.each(scanned)("%s renders no literal English", (rel) => {
    const findings = scanSource(rel, readFileSync(join(ROOT, rel), "utf8"));
    expect(findings.map((f) => `${rel}:${f.line} ${f.text}`)).toEqual([]);
  });
});
