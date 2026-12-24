// The labels a person reads for what a manifest declares, and the one place they are looked up.
//
// A manifest's own vocabulary is identifiers — `Invoice`, `due_date`, `mark_paid`, `net_30` — and the
// English a console shows for them has always been *derived* from those identifiers (`Due Date`,
// `Mark Paid`). The `i18n` section's `translations` bundle is what carries anything better, and
// until this module nothing read it: the section was validated, merged across lineage, hashed and
// served by no request path. `localizeUiSchema` in `@crossengin/operate-runtime` now reads it
// through `manifestLabel` for every label the console's UI schema carries.
//
// THE KEYS. A label is looked up by the most specific key first, so a pack can say what `status`
// means once for the whole manifest and still say something different on one entity:
//
//   entity.<Entity>                               the plural ("Invoices")
//   entity.<Entity>.singular                      the singular ("Invoice")
//   entity.<Entity>.field.<field>   → field.<field>
//   entity.<Entity>.field.<field>.value.<value>   → value.<value>
//   entity.<Entity>.transition.<name>             → transition.<name>
//   module.<module-slug>                          a department ("sales-crm" for "Sales & CRM")
//   role.<role>.description                       (a role's label is `RoleDefinition.label[locale]`)
//
// A key missing from the requested locale falls back to the derived English, never to another
// locale's text and never to the bare identifier.

import type { Manifest } from "./types.js";

export function entityLabelKey(entity: string): string {
  return `entity.${entity}`;
}
export function entitySingularKey(entity: string): string {
  return `entity.${entity}.singular`;
}
export function fieldLabelKeys(entity: string, field: string): readonly string[] {
  return [`entity.${entity}.field.${field}`, `field.${field}`];
}
export function valueLabelKeys(entity: string, field: string, value: string): readonly string[] {
  return [`entity.${entity}.field.${field}.value.${value}`, `value.${value}`];
}
export function transitionLabelKeys(entity: string, transition: string): readonly string[] {
  return [`entity.${entity}.transition.${transition}`, `transition.${transition}`];
}
export function roleDescriptionKey(role: string): string {
  return `role.${role}.description`;
}

/** A department's key: its name lowercased with every run of other characters one hyphen. */
export function moduleSlug(module: string): string {
  return module
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
export function moduleLabelKey(module: string): string {
  return `module.${moduleSlug(module)}`;
}

/** `due_date` → `Due Date`. The English every derived label has always used. */
export function titleCaseIdentifier(s: string): string {
  return s.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** `PurchaseOrder` → `Purchase Order`. */
export function entityWords(name: string): string {
  return titleCaseIdentifier(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2"));
}

/**
 * One English word made plural by the regular rules alone: `party` → `parties`, `tax` → `taxes`,
 * `order` → `orders`. Case is preserved (`Entry` → `Entries`).
 */
export function regularEnglishPlural(word: string): string {
  if (/[^aeiouAEIOU][yY]$/.test(word))
    return `${word.slice(0, -1)}${word.endsWith("Y") ? "IES" : "ies"}`;
  if (/(s|x|z|ch|sh)$/i.test(word)) return `${word}es`;
  return `${word}s`;
}

/**
 * English words whose plural the regular rules get wrong, keyed by the lower-case singular (ADR-0560).
 * An uncountable noun is its own plural.
 *
 * Every entry is a word the regular rules would have pluralised by appending `s` — never one ending
 * in `y`, `s`, `x`, `z`, `ch` or `sh` — and that is a rule, not a taste: a collection's path comes
 * from this table too, and the one spelling an entity named by such a word was ever served at before
 * this table existed is then its name plus `s`, which `operate-runtime`'s `resourceSlugAlias` already
 * serves as a deprecated alias of the new path (ADR-0546's mechanism). A word like `analysis` has
 * been served at two earlier spellings (`analysiss` before ADR-0546, `analysises` since), and one
 * alias cannot keep both working, so such words are deliberately left to the regular rules. No entity
 * in any built-in pack is named by any of these words, so no shipped path moves.
 */
export const IRREGULAR_ENGLISH_PLURALS: Readonly<Record<string, string>> = Object.freeze({
  person: "people",
  child: "children",
  man: "men",
  woman: "women",
  foot: "feet",
  tooth: "teeth",
  mouse: "mice",
  goose: "geese",
  datum: "data",
  criterion: "criteria",
  phenomenon: "phenomena",
  leaf: "leaves",
  half: "halves",
  knife: "knives",
  life: "lives",
  shelf: "shelves",
  wolf: "wolves",
  sheep: "sheep",
  deer: "deer",
  aircraft: "aircraft",
  equipment: "equipment",
  information: "information",
  staff: "staff",
  personnel: "personnel",
  software: "software",
  hardware: "hardware",
  feedback: "feedback",
  furniture: "furniture",
});

/** `irregular` spelled in `word`'s case: `People` for `Person`, `PEOPLE` for `PERSON`. */
function inCaseOf(word: string, irregular: string): string {
  if (word.length > 1 && word === word.toUpperCase()) return irregular.toUpperCase();
  const first = word[0];
  return first !== undefined && first !== first.toLowerCase()
    ? irregular[0]!.toUpperCase() + irregular.slice(1)
    : irregular;
}

/**
 * One English word made plural: an irregular word by {@link IRREGULAR_ENGLISH_PLURALS}
 * (`person` → `people`), every other by the regular rules. This is the one rule the route slugs
 * (`operate-runtime`'s `resourceSlug`, ADR-0546) and the English labels below share, so a collection
 * is spelled the same in its path and on the page.
 */
export function pluralEnglishWord(word: string): string {
  const lower = word.toLowerCase();
  if (Object.hasOwn(IRREGULAR_ENGLISH_PLURALS, lower))
    return inCaseOf(word, IRREGULAR_ENGLISH_PLURALS[lower]!);
  return regularEnglishPlural(word);
}

/**
 * The plural of a phrase of words joined by `separator`: an `of` phrase pluralises its head noun
 * (`Bill Of Materials` → `Bills Of Materials`), otherwise the last word is pluralised
 * (`Journal Entry` → `Journal Entries`).
 */
export function pluralEnglishPhrase(words: readonly string[]): string[] {
  const of = words.findIndex((w, i) => i > 0 && w.toLowerCase() === "of");
  const head = of > 0 ? of - 1 : words.length - 1;
  return words.map((w, i) => (i === head ? pluralEnglishWord(w) : w));
}

/** `PurchaseOrder` → `Purchase Orders`, `Currency` → `Currencies`, `BillOfMaterials` → `Bills Of Materials`. */
export function entityPluralWords(name: string): string {
  return pluralEnglishPhrase(entityWords(name).split(" ")).join(" ");
}

/**
 * The English a key has always been shown as, derived from its identifiers — or `null` for a key
 * whose English is not derivable from the key alone (a department's name, a role's description),
 * which a bundle must then state.
 */
export function derivedEnglishLabel(key: string): string | null {
  const parts = key.split(".");
  if (parts[0] === "entity" && parts.length === 2) return entityPluralWords(parts[1]!);
  if (parts[0] === "entity" && parts.length === 3 && parts[2] === "singular")
    return entityWords(parts[1]!);
  const last = parts[parts.length - 1]!;
  if (
    (parts[0] === "field" || parts[0] === "value" || parts[0] === "transition") &&
    parts.length === 2
  ) {
    return titleCaseIdentifier(last);
  }
  if (
    parts[0] === "entity" &&
    parts.length >= 4 &&
    ["field", "value", "transition"].includes(parts[parts.length - 2]!)
  ) {
    return titleCaseIdentifier(last);
  }
  return null;
}

/** The base language of a tag: `ar-AE` → `ar`. */
export function localeBase(locale: string): string {
  return locale.toLowerCase().split("-")[0] ?? "";
}

/** The locales a manifest carries labels for: the keys of its translation bundle. */
export function manifestLabelLocales(manifest: Pick<Manifest, "i18n">): readonly string[] {
  return Object.keys(manifest.i18n?.translations ?? {});
}

/**
 * The best locale this manifest can answer for `requested`: an exact bundle, else one with the same
 * base language, else the manifest's default (English when it declares none).
 */
export function pickManifestLocale(
  manifest: Pick<Manifest, "i18n">,
  requested: string | null | undefined,
): string {
  const available = manifestLabelLocales(manifest);
  const fallback = manifest.i18n?.defaultLocale ?? "en";
  if (requested === undefined || requested === null || requested === "") return fallback;
  const exact = available.find((l) => l.toLowerCase() === requested.toLowerCase());
  if (exact !== undefined) return exact;
  const base = localeBase(requested);
  return available.find((l) => localeBase(l) === base) ?? fallback;
}

/**
 * The first of `keys` the manifest translates for `locale`, or `fallback`. Only `locale`'s own
 * bundle is read: a key the Arabic bundle lacks is shown in the derived English, not in some
 * third language and not as the key.
 */
export function manifestLabel(
  manifest: Pick<Manifest, "i18n">,
  locale: string,
  keys: readonly string[],
  fallback: string,
): string {
  const bundle = manifest.i18n?.translations?.[locale];
  if (bundle === undefined) return fallback;
  for (const key of keys) {
    const text = bundle[key];
    if (typeof text === "string" && text.trim() !== "") return text;
  }
  return fallback;
}

/**
 * Every label key a manifest's console needs, most specific omitted: the entity pair, each own
 * field and enum value by its generic key, each transition by its generic key, each department and
 * each role description. What a pack's translation is measured against.
 */
export function manifestLabelKeys(
  manifest: Pick<Manifest, "entities" | "workflows" | "roles">,
): readonly string[] {
  const keys = new Set<string>();
  for (const entity of manifest.entities ?? []) {
    keys.add(entityLabelKey(entity.name));
    keys.add(entitySingularKey(entity.name));
    if (entity.module !== undefined) keys.add(moduleLabelKey(entity.module));
    for (const field of entity.fields) {
      keys.add(`field.${field.name}`);
      if (field.type.kind === "enum") for (const v of field.type.values) keys.add(`value.${v}`);
    }
  }
  for (const wf of Object.values(manifest.workflows ?? {})) {
    if (wf.kind !== "entityLifecycle") continue;
    for (const t of wf.transitions) keys.add(`transition.${t.name}`);
  }
  for (const role of Object.keys(manifest.roles ?? {})) keys.add(roleDescriptionKey(role));
  return [...keys].sort();
}
