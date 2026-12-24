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

import { buildErpPharmaI18n, ERP_PHARMA_ARABIC_LABELS } from "./i18n.js";
import { buildErpPharmaPack } from "./pack.js";

const ARABIC_LETTER = /[\u0600-\u06FF]/;

function coreRegistry(): ManifestRegistry {
  const core = buildErpCorePack();
  return {
    async getManifest(id: string): Promise<Manifest | null> {
      return id === ERP_CORE_PACK_SLUG ? core : null;
    },
  };
}

const resolved = (): Promise<Manifest> =>
  resolveManifest(buildErpPharmaPack(), { registry: coreRegistry() });

// The pharma pack's labels in Arabic, merged over core's through `meta.extends` (ADR-0532's
// convention, applied to the first industry pack that carries labels of its own).
describe("the pharma pack's Arabic labels", () => {
  const pack = buildErpPharmaPack();
  const keys = manifestLabelKeys(pack);

  it("cover every pharma entity, field, enum value, transition, department and role description, with core's", () => {
    expect(keys.length).toBeGreaterThan(150);
    const missing = keys.filter(
      (k) =>
        typeof ERP_PHARMA_ARABIC_LABELS[k] !== "string" &&
        typeof ERP_CORE_ARABIC_LABELS[k] !== "string",
    );
    expect(missing).toEqual([]);
  });

  it("never redefine a generic key core already labels, which the merge would relabel on core's entities", () => {
    const shadowing = Object.keys(ERP_PHARMA_ARABIC_LABELS).filter(
      (k) => !k.startsWith("entity.") && typeof ERP_CORE_ARABIC_LABELS[k] === "string",
    );
    expect(shadowing).toEqual([]);
  });

  // Whether this bundle names anything the pack does not declare is fenced for every built-in pack in
  // `apps/operate-server/src/builtin-pack-labels.test.ts` (ADR-0551), with the same rule, so this file
  // no longer carries its own copy of it (ADR-0560).
  it("are Arabic", () => {
    for (const [key, text] of Object.entries(ERP_PHARMA_ARABIC_LABELS))
      expect(text, key).toMatch(ARABIC_LETTER);
  });

  it("ride on the pack's i18n section, with the English bundle holding the same keys", () => {
    const i18n = buildErpPharmaI18n();
    expect(pack.i18n).toEqual(i18n);
    expect(Object.keys(i18n.translations["ar"] ?? {}).sort()).toEqual(
      Object.keys(i18n.translations["en"] ?? {}).sort(),
    );
  });

  it("give both pharma roles an Arabic label", () => {
    for (const [name, role] of Object.entries(pack.roles ?? {})) {
      expect(role.label?.["ar"], name).toMatch(ARABIC_LETTER);
      expect(role.label?.["en"], name).toBeTruthy();
    }
  });

  it("merge over core's when resolved: every key of the resolved manifest has Arabic, and core's are unchanged", async () => {
    const m = await resolved();
    const ar = m.i18n?.translations["ar"] ?? {};
    const missing = manifestLabelKeys(m).filter((k) => typeof ar[k] !== "string");
    expect(missing).toEqual([]);
    for (const [key, text] of Object.entries(ERP_CORE_ARABIC_LABELS))
      expect(ar[key], key).toBe(text);
  });

  it("override core's generic word on a pharma entity only", async () => {
    const m = await resolved();
    const label = (keys: readonly string[]): string => manifestLabel(m, "ar", keys, "?");
    // A batch is released by QA; a core work order is still released to the floor.
    expect(label(["entity.PharmaLot.transition.release", "transition.release"])).toBe("إفراج");
    expect(label(["entity.WorkOrder.transition.release", "transition.release"])).toBe(
      ERP_CORE_ARABIC_LABELS["transition.release"],
    );
    expect(label(["entity.PharmaReturn.field.return_number", "field.return_number"])).toBe(
      "رقم المرتجع",
    );
    expect(label(["entity.TaxReturn.field.return_number", "field.return_number"])).toBe(
      ERP_CORE_ARABIC_LABELS["field.return_number"],
    );
  });
});
