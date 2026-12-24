import {
  manifestLabel,
  manifestLabelKeys,
  resolveManifest,
  type Manifest,
  type ManifestRegistry,
} from "@crossengin/kernel/manifest";
import {
  ERP_CORE_ARABIC_LABELS,
  ERP_CORE_PACK_SLUG,
  buildErpCorePack,
} from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { buildErpHealthcareI18n, ERP_HEALTHCARE_ARABIC_LABELS } from "./i18n.js";
import { buildErpHealthcarePack } from "./pack.js";

const ARABIC_LETTER = /[\u0600-\u06FF]/;

const buildCore = (): Manifest => buildErpCorePack();

function registry(): ManifestRegistry {
  const packs: Record<string, Manifest> = {
    [ERP_CORE_PACK_SLUG]: buildCore(),
  };
  return {
    async getManifest(id: string): Promise<Manifest | null> {
      return packs[id] ?? null;
    },
  };
}

/** Every label the pack inherits: what a generic key here must not replace. */
const INHERITED: Readonly<Record<string, string>> = { ...ERP_CORE_ARABIC_LABELS };

const resolved = (): Promise<Manifest> =>
  resolveManifest(buildErpHealthcarePack(), { registry: registry() });

// ADR-0551: the healthcare pack's own labels in Arabic, merged over what it inherits through `meta.extends`.
// The fence over every built-in pack, resolved as the server serves it, is in operate-server's
// `builtin-pack-labels.test.ts`; this one holds the pack's own bundle to the inheritance rules.
describe("the healthcare pack's Arabic labels", () => {
  const pack = buildErpHealthcarePack();
  const keys = manifestLabelKeys(pack);

  it("cover every key the pack declares, with what it inherits", () => {
    const missing = keys.filter(
      (k) =>
        typeof ERP_HEALTHCARE_ARABIC_LABELS[k] !== "string" && typeof INHERITED[k] !== "string",
    );
    expect(missing).toEqual([]);
  });

  it("never redefine a generic key an ancestor labels, except the description of a role the pack redefines", () => {
    const ownRoles = new Set(Object.keys(pack.roles ?? {}));
    const shadowing = Object.keys(ERP_HEALTHCARE_ARABIC_LABELS).filter((k) => {
      if (k.startsWith("entity.") || typeof INHERITED[k] !== "string") return false;
      const role = /^role\.([a-z0-9_]+)\.description$/.exec(k)?.[1];
      return role === undefined || !ownRoles.has(role);
    });
    expect(shadowing).toEqual([]);
  });

  it("are Arabic, and ride on the pack's i18n section with an English bundle holding the same keys", () => {
    for (const [key, text] of Object.entries(ERP_HEALTHCARE_ARABIC_LABELS))
      expect(text, key).toMatch(ARABIC_LETTER);
    const i18n = buildErpHealthcareI18n();
    expect(pack.i18n).toEqual(i18n);
    expect(i18n.rtlLocales).toContain("ar");
    expect(Object.keys(i18n.translations["ar"] ?? {}).sort()).toEqual(
      Object.keys(i18n.translations["en"] ?? {}).sort(),
    );
  });

  it("give every role the pack declares an Arabic label", () => {
    for (const [name, role] of Object.entries(pack.roles ?? {})) {
      expect(role.label?.["ar"], name).toMatch(ARABIC_LETTER);
      expect(role.label?.["en"], name).toBeTruthy();
    }
  });

  it("merge over the ancestors' when resolved: every key has Arabic, and the inherited labels are unchanged", async () => {
    const m = await resolved();
    const ar = m.i18n?.translations["ar"] ?? {};
    expect(manifestLabelKeys(m).filter((k) => typeof ar[k] !== "string")).toEqual([]);
    const ownRoleDescriptions = new Set(
      Object.keys(pack.roles ?? {}).map((r) => `role.${r}.description`),
    );
    for (const [key, text] of Object.entries(INHERITED)) {
      if (!ownRoleDescriptions.has(key)) expect(ar[key], key).toBe(text);
    }
  });

  it("override an inherited word on the pack's own entity only", async () => {
    const m = await resolved();
    const label = (keys: readonly string[]): string => manifestLabel(m, "ar", keys, "?");
    expect(label(["entity.Encounter.field.state.value.completed", "value.completed"])).toBe(
      "مكتملة",
    );
    expect(label(["entity.WorkOrder.field.status.value.completed", "value.completed"])).toBe(
      ERP_CORE_ARABIC_LABELS["value.completed"],
    );
  });
});
