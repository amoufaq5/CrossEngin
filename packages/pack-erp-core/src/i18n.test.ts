import { manifestLabelKeys } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { buildErpCoreI18n, ERP_CORE_ARABIC_LABELS } from "./i18n.js";
import { buildErpCorePack } from "./pack.js";

const ARABIC_LETTER = /[\u0600-\u06FF]/;

// ADR-0532: the core pack's labels in Gulf business Arabic, carried by its `i18n` bundle.
describe("the core pack's Arabic labels", () => {
  const pack = buildErpCorePack();
  const keys = manifestLabelKeys(pack);

  it("cover every entity, field, enum value, transition, department and role description", () => {
    expect(keys.length).toBeGreaterThan(500);
    const missing = keys.filter((k) => typeof ERP_CORE_ARABIC_LABELS[k] !== "string");
    expect(missing).toEqual([]);
  });

  it("are Arabic, and name nothing the pack does not declare", () => {
    for (const [key, text] of Object.entries(ERP_CORE_ARABIC_LABELS))
      expect(text, key).toMatch(ARABIC_LETTER);
    // `module.general` names the department an entity with no module is grouped under.
    const declared = new Set([...keys, "module.general"]);
    const stray = Object.keys(ERP_CORE_ARABIC_LABELS).filter(
      (k) => !declared.has(k) && !/^entity\.[A-Z][A-Za-z0-9]*\.(field|transition)\./.test(k),
    );
    expect(stray).toEqual([]);
  });

  it("ride on the pack's i18n section, with the English bundle holding the same keys", () => {
    const i18n = buildErpCoreI18n();
    expect(pack.i18n).toEqual(i18n);
    expect(i18n.rtlLocales).toContain("ar");
    expect(Object.keys(i18n.translations["ar"] ?? {}).sort()).toEqual(
      Object.keys(i18n.translations["en"] ?? {}).sort(),
    );
  });

  it("give every role an Arabic label", () => {
    for (const [name, role] of Object.entries(pack.roles ?? {})) {
      expect(role.label?.["ar"], name).toMatch(ARABIC_LETTER);
      expect(role.label?.["en"], name).toBeTruthy();
    }
  });
});
