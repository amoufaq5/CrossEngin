import {
  IRREGULAR_ENGLISH_PLURALS,
  entityWords,
  manifestLabelKeys,
  type Manifest,
} from "@crossengin/kernel/manifest";
import { buildUiSchema, localizeUiSchema } from "@crossengin/operate-runtime";
import { buildErpConstructionPack } from "@crossengin/pack-erp-construction";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { buildErpEducationPack } from "@crossengin/pack-erp-education";
import { buildErpGovernmentPack } from "@crossengin/pack-erp-government";
import { buildErpGroceryPack } from "@crossengin/pack-erp-grocery";
import { buildErpHealthcarePack } from "@crossengin/pack-erp-healthcare";
import { buildErpPharmaPack } from "@crossengin/pack-erp-pharma";
import { buildErpRetailPack } from "@crossengin/pack-erp-retail";
import { describe, expect, it } from "vitest";

import {
  BUILTIN_PACK_NAMES,
  PACK_ALIASES,
  builtinPackAncestry,
  loadBuiltinPack,
} from "./manifest-source.js";

// ADR-0551: the fence over every built-in pack's labels, measured on the manifest this server
// actually serves — each pack resolved through its `meta.extends` lineage by `loadBuiltinPack` —
// rather than on one pack's own bundle. A pack that gains an entity, a field, an enum value, a
// transition, a department or a role without an Arabic label fails here, whichever pack it is, and
// a new built-in pack is covered the moment it joins `BUILTIN_PACK_NAMES`.

const ARABIC_LETTER = /[\u0600-\u06FF]/;

/** Each pack's own, unresolved manifest: what its bundle may and may not declare. */
const OWN_PACK: Readonly<Record<string, () => Manifest>> = {
  "erp-core": () => buildErpCorePack(),
  "erp-retail": () => buildErpRetailPack(),
  "erp-grocery": () => buildErpGroceryPack(),
  "erp-healthcare": () => buildErpHealthcarePack(),
  "erp-construction": () => buildErpConstructionPack(),
  "erp-education": () => buildErpEducationPack(),
  "erp-government": () => buildErpGovernmentPack(),
  "erp-pharma": () => buildErpPharmaPack(),
};

const ALIAS_OF_SLUG: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PACK_ALIASES).map(([alias, slug]) => [slug, alias]),
);

/** The `{name}` placeholders of a message, in order of first appearance — ICU's argument names. */
function placeholders(text: string): readonly string[] {
  return [
    ...new Set([...text.matchAll(/\{\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!)),
  ].sort();
}

/** The plural categories an ICU `plural` argument names, or `[]` for a message with none. */
function pluralCategories(text: string): readonly string[] {
  if (!/,\s*plural\s*,/.test(text)) return [];
  return [...text.matchAll(/(?:^|[\s,}])(=\d+|zero|one|two|few|many|other)\s*\{/g)]
    .map((m) => m[1]!)
    .sort();
}

/**
 * The keys of a pack's own bundle that name nothing the pack declares. An entity-scoped key must name
 * an entity of this pack, and a field, value or transition that entity really has; a generic key
 * must be one `manifestLabelKeys` asks for (or core's `module.general`, the department an entity with
 * no module is grouped under).
 */
function strayKeys(own: Manifest, bundle: Readonly<Record<string, string>>): readonly string[] {
  const declared = new Set([...manifestLabelKeys(own), "module.general"]);
  const byEntity = new Map((own.entities ?? []).map((e) => [e.name, e]));
  const transitions = new Map<string, Set<string>>();
  for (const wf of Object.values(own.workflows ?? {})) {
    if (wf.kind !== "entityLifecycle") continue;
    const set = transitions.get(wf.entity) ?? new Set<string>();
    for (const t of wf.transitions) set.add(t.name);
    transitions.set(wf.entity, set);
  }
  const stray: string[] = [];
  for (const key of Object.keys(bundle)) {
    if (declared.has(key)) continue;
    const scoped =
      /^entity\.([A-Z][A-Za-z0-9]*)\.(field|transition)\.([a-z0-9_]+)(?:\.value\.([A-Za-z0-9_]+))?$/.exec(
        key,
      );
    const entity = scoped === null ? undefined : byEntity.get(scoped[1]!);
    if (scoped === null || entity === undefined) {
      stray.push(key);
      continue;
    }
    if (scoped[2] === "transition") {
      if (scoped[4] !== undefined || !transitions.get(entity.name)?.has(scoped[3]!))
        stray.push(key);
      continue;
    }
    const field = entity.fields.find((f) => f.name === scoped[3]);
    if (field === undefined) stray.push(key);
    else if (
      scoped[4] !== undefined &&
      !(field.type.kind === "enum" && field.type.values.includes(scoped[4]))
    )
      stray.push(key);
  }
  return stray;
}

describe("every built-in pack's Arabic labels (ADR-0532, ADR-0551)", () => {
  it("names every built-in pack, so the fence below covers all of them", () => {
    expect([...BUILTIN_PACK_NAMES].sort()).toEqual(Object.keys(OWN_PACK).sort());
    expect(BUILTIN_PACK_NAMES.length).toBe(8);
  });

  // ADR-0560: an irregular plural would move a collection's path. The table is built so that only one
  // earlier spelling exists to alias, but a built-in pack's paths are what clients already call, so
  // none of its entities may be named by a word the table holds.
  it("names no built-in entity by a word the irregular-plural table holds, so no shipped path moves", async () => {
    const hits: string[] = [];
    for (const alias of BUILTIN_PACK_NAMES) {
      for (const entity of (await loadBuiltinPack(alias)).entities ?? []) {
        for (const word of entityWords(entity.name).toLowerCase().split(" ")) {
          if (Object.hasOwn(IRREGULAR_ENGLISH_PLURALS, word)) hits.push(`${alias}: ${entity.name}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  for (const alias of BUILTIN_PACK_NAMES) {
    describe(alias, () => {
      const served = (): Promise<Manifest> => loadBuiltinPack(alias);

      it("labels every entity, field, enum value, transition, department and role description in Arabic and English", async () => {
        const m = await served();
        const ar = m.i18n?.translations["ar"] ?? {};
        const en = m.i18n?.translations["en"] ?? {};
        const keys = manifestLabelKeys(m);
        expect(keys.length).toBeGreaterThan(100);
        expect(keys.filter((k) => typeof ar[k] !== "string")).toEqual([]);
        expect(keys.filter((k) => typeof en[k] !== "string")).toEqual([]);
        expect(m.i18n?.rtlLocales).toContain("ar");
      });

      it("carries one key set in both bundles, every Arabic label Arabic, with matching placeholders and plural shape", async () => {
        const m = await served();
        const ar = m.i18n?.translations["ar"] ?? {};
        const en = m.i18n?.translations["en"] ?? {};
        expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
        for (const [key, text] of Object.entries(ar)) {
          expect(text, key).toMatch(ARABIC_LETTER);
          expect(placeholders(text), key).toEqual(placeholders(en[key] ?? ""));
          expect(pluralCategories(text).length > 0, key).toBe(
            pluralCategories(en[key] ?? "").length > 0,
          );
        }
      });

      it("gives every role an Arabic label", async () => {
        const m = await served();
        for (const [name, role] of Object.entries(m.roles ?? {})) {
          expect(role.label?.["ar"], name).toMatch(ARABIC_LETTER);
          expect(role.label?.["en"], name).toBeTruthy();
        }
      });

      it("serves every label a person reads in Arabic for ?locale=ar", async () => {
        const m = await served();
        const ar = localizeUiSchema(buildUiSchema(m, new Date("2026-12-18T00:00:00Z")), m, "ar");
        expect(ar.locale).toBe("ar");
        const english: string[] = [];
        const check = (where: string, text: string | undefined): void => {
          if (text !== undefined && !ARABIC_LETTER.test(text)) english.push(`${where}: ${text}`);
        };
        for (const e of ar.entities) {
          check(`${e.name}`, e.label);
          check(`${e.name}.singular`, e.singular);
          check(`${e.name} module`, e.moduleLabel);
          for (const f of e.fields) {
            check(`${e.name}.${f.name}`, f.label);
            for (const [v, l] of Object.entries(f.enumLabels ?? {}))
              check(`${e.name}.${f.name}=${v}`, l);
          }
          for (const t of e.transitions) check(`${e.name} → ${t.name}`, t.label);
        }
        for (const r of ar.roles) {
          check(`role ${r.name}`, r.label);
          check(`role ${r.name} description`, r.description);
        }
        expect(english).toEqual([]);
      });

      it("names in its own bundle only what the pack declares, and replaces no generic label it inherits", async () => {
        const own = OWN_PACK[alias]!();
        const bundle = own.i18n?.translations["ar"] ?? {};
        expect(Object.keys(bundle).length).toBeGreaterThan(0);
        expect(strayKeys(own, bundle)).toEqual([]);

        // What the pack inherits is its nearest parent as served; a generic key here would replace
        // that parent's word on the parent's own entities too. A role the pack redefines brings its
        // own description, which is the one exception.
        const parentSlug = builtinPackAncestry(alias)[0];
        if (parentSlug === undefined) return;
        const parent = await loadBuiltinPack(ALIAS_OF_SLUG[parentSlug]!);
        const inherited = parent.i18n?.translations["ar"] ?? {};
        const ownRoles = new Set(Object.keys(own.roles ?? {}));
        const shadowing = Object.keys(bundle).filter((k) => {
          if (k.startsWith("entity.") || typeof inherited[k] !== "string") return false;
          const role = /^role\.([a-z0-9_]+)\.description$/.exec(k)?.[1];
          return role === undefined || !ownRoles.has(role);
        });
        expect(shadowing).toEqual([]);
      });
    });
  }
});
