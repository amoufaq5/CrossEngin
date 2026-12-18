import { resolvedFieldNames } from "@crossengin/kernel/ddl";
import {
  entityLabelKey,
  entitySingularKey,
  fieldLabelKeys,
  localeBase,
  moduleLabelKey,
  roleDescriptionKey,
  transitionLabelKeys,
  valueLabelKeys,
  type Manifest,
} from "@crossengin/kernel/manifest";

/**
 * The Arabic labels an AI design must carry (ADR-0558).
 *
 * ADR-0532 made the manifest's `i18n` section served — `localizeUiSchema` reads it for every label
 * `/v1/meta/schema?locale=ar` carries — and ADR-0551 gave every built-in pack Arabic for everything it
 * declares. A design was the one manifest left in English: the spec never named the section, so a
 * tenant's own record types, fields, statuses and actions read in derived English inside an otherwise
 * Arabic console.
 *
 * Required of **every** design, not only of a tenant that "uses Arabic", on what the repository knows
 * about a tenant's language, which is nothing a decision could rest on: the console's language is a
 * cookie per *browser* (ADR-0532), every console on every deployment offers the Arabic switch, and the
 * one tenant setting that names a locale (`settings.defaults.locale`) has no reader anywhere. All eight
 * built-in packs are held to Arabic by a fence for the same reason.
 */

/**
 * An Arabic **letter**: the Arabic block's letters (hamza through yeh, and the extended letters used
 * in Persian and Urdu spellings), deliberately excluding the block's digits and punctuation, so a
 * label of only `١٢٣` or `،` is not accepted as Arabic text.
 */
export const ARABIC_LETTER = /[\u0621-\u064A\u0671-\u06D3\u06FA-\u06FF]/;

/** The locale whose labels a design must carry. */
export const DESIGN_LABEL_LOCALE = "ar";

/** A parent pack's labels: what a design inherits and therefore must not restate. */
export interface DesignParentLabels {
  /** The parent's resolved `i18n.translations`, every locale. `{}` is the claim it carries none. */
  readonly translations: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * The parent's role definitions, so a deployment operator role grafted into a design
   * (`ensureRolesInManifest`) keeps the parent's label rather than replacing it with its bare name.
   */
  readonly roles: NonNullable<Manifest["roles"]>;
}

export function designParentLabelsOf(manifest: Manifest): DesignParentLabels {
  return { translations: manifest.i18n?.translations ?? {}, roles: manifest.roles ?? {} };
}

/**
 * The bundle a locale's labels are read from: the exact locale's bundle, else the first whose base
 * language matches (`ar-AE`), the same choice `pickManifestLocale` makes for the console.
 */
function bundleFor(
  translations: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  locale: string,
): Readonly<Record<string, string>> {
  if (translations === undefined) return {};
  const exact = Object.entries(translations).find(([l]) => l.toLowerCase() === locale);
  if (exact !== undefined) return exact[1];
  return Object.entries(translations).find(([l]) => localeBase(l) === localeBase(locale))?.[1] ?? {};
}

function stated(bundle: Readonly<Record<string, string>>, key: string): boolean {
  const text = bundle[key];
  return typeof text === "string" && text.trim() !== "";
}

const GENERIC_PREFIXES = ["field.", "value.", "transition.", "module."] as const;

function isGenericKey(key: string): boolean {
  return GENERIC_PREFIXES.some((p) => key.startsWith(p));
}

/** Each lifecycle's transition names by the entity it moves. */
function transitionsByEntity(manifest: Manifest): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>();
  for (const wf of Object.values(manifest.workflows ?? {})) {
    if (wf.kind !== "entityLifecycle") continue;
    const list = out.get(wf.entity) ?? [];
    for (const t of wf.transitions) list.push(t.name);
    out.set(wf.entity, list);
  }
  return out;
}

/** Every key the design may legitimately state: the things it declares, in both key forms. */
function declaredKeys(manifest: Manifest): Set<string> {
  const keys = new Set<string>();
  const lifecycleTransitions = transitionsByEntity(manifest);
  for (const entity of manifest.entities ?? []) {
    keys.add(entityLabelKey(entity.name));
    keys.add(entitySingularKey(entity.name));
    if (entity.module !== undefined) keys.add(moduleLabelKey(entity.module));
    for (const field of resolvedFieldNames(entity, manifest.traits ?? [])) {
      for (const k of fieldLabelKeys(entity.name, field)) keys.add(k);
    }
    for (const field of entity.fields) {
      if (field.type.kind !== "enum") continue;
      for (const v of field.type.values) for (const k of valueLabelKeys(entity.name, field.name, v)) keys.add(k);
    }
    for (const t of lifecycleTransitions.get(entity.name) ?? []) {
      for (const k of transitionLabelKeys(entity.name, t)) keys.add(k);
    }
  }
  for (const role of Object.keys(manifest.roles ?? {})) keys.add(roleDescriptionKey(role));
  return keys;
}

export interface DesignLabelCheckOptions {
  /** The parent's labels, or `null` for a standalone design. */
  readonly parent: DesignParentLabels | null;
  /**
   * Roles the server grafted into the design (`ensureRolesInManifest`), which the model did not
   * write and so cannot be asked to label.
   */
  readonly graftedRoles: readonly string[];
}

/**
 * Why a design's labels do not cover what it declares in Arabic, or `[]` (ADR-0558).
 *
 * Read over the design's **own** manifest, before it is merged with the parent: everything the parent
 * declares is labelled by the parent's own bundle, and what the design adds is labelled by nobody but
 * the design. One issue per entity naming every key it lacks, rather than one per key, so a design
 * with no labels at all is told everything in one corrective and not ten keys at a time.
 *
 * Coverage is counted from the design's own Arabic bundle and nothing else, with two exceptions where
 * the parent's word means the same thing wherever it lands: a department (`module.<slug>`) and the
 * description of a role the design shares with the parent. A field the parent happens to label
 * generically is *not* covered by the parent — core's `field.title` is an employee's job title, and
 * an Arabic label with the wrong meaning is worse than English (ADR-0551).
 *
 * Also refused, each the model can correct: an Arabic label with no Arabic letter; under a parent, a
 * generic key (`field.x`, `value.x`, `transition.x`, `module.x`) the parent's bundle already carries,
 * because an overlay's key replaces the parent's in the merge and would relabel the parent's own
 * entities; and a key naming nothing the design declares, which under a parent relabels the parent's
 * things and otherwise labels nothing.
 */
export function designLabelIssues(manifest: Manifest, opts: DesignLabelCheckOptions): readonly string[] {
  const translations = manifest.i18n?.translations;
  const ar = bundleFor(translations, DESIGN_LABEL_LOCALE);
  const parentAr = opts.parent === null ? {} : bundleFor(opts.parent.translations, DESIGN_LABEL_LOCALE);
  const issues: string[] = [];

  const lifecycleTransitions = transitionsByEntity(manifest);

  for (const entity of manifest.entities ?? []) {
    const missing: string[] = [];
    const need = (keys: readonly string[]): void => {
      if (!keys.some((k) => stated(ar, k))) missing.push(keys[0]!);
    };
    need([entityLabelKey(entity.name)]);
    need([entitySingularKey(entity.name)]);
    if (entity.module !== undefined) {
      const key = moduleLabelKey(entity.module);
      if (!stated(ar, key) && !stated(parentAr, key)) missing.push(key);
    }
    for (const field of entity.fields) {
      need(fieldLabelKeys(entity.name, field.name));
      if (field.type.kind === "enum") {
        for (const v of field.type.values) need(valueLabelKeys(entity.name, field.name, v));
      }
    }
    for (const t of lifecycleTransitions.get(entity.name) ?? []) need(transitionLabelKeys(entity.name, t));
    if (missing.length > 0) {
      issues.push(
        `${entity.name}: no Arabic label for ${missing.join(", ")} — add each key to i18n.translations.ar, written in Arabic`,
      );
    }
  }

  const grafted = new Set(opts.graftedRoles);
  const roleGaps: string[] = [];
  const notArabic: string[] = [];
  for (const [name, role] of Object.entries(manifest.roles ?? {})) {
    if (grafted.has(name)) continue;
    const label = role.label?.[DESIGN_LABEL_LOCALE];
    if (label === undefined || label.trim() === "") roleGaps.push(`roles.${name}.label.ar`);
    else if (!ARABIC_LETTER.test(label)) notArabic.push(`roles.${name}.label.ar ("${label}")`);
    const key = roleDescriptionKey(name);
    if (!stated(ar, key) && !stated(parentAr, key)) roleGaps.push(key);
  }
  if (roleGaps.length > 0) {
    issues.push(`roles: no Arabic label for ${roleGaps.join(", ")} — give every role label { en, ar } and its description in i18n.translations.ar`);
  }

  for (const [key, text] of Object.entries(ar)) {
    if (typeof text === "string" && text.trim() !== "" && !ARABIC_LETTER.test(text)) {
      notArabic.push(`i18n.translations.ar["${key}"] ("${text}")`);
    }
  }
  if (notArabic.length > 0) {
    issues.push(`not written in Arabic: ${notArabic.join(", ")} — an Arabic label must be Arabic text`);
  }

  const allowed = declaredKeys(manifest);
  const parentKeys = new Set(Object.values(opts.parent?.translations ?? {}).flatMap((b) => Object.keys(b)));
  const restated = new Set<string>();
  const stray = new Set<string>();
  for (const bundle of Object.values(translations ?? {})) {
    for (const key of Object.keys(bundle)) {
      if (opts.parent !== null && isGenericKey(key) && parentKeys.has(key)) restated.add(key);
      else if (!allowed.has(key)) stray.add(key);
    }
  }
  if (restated.size > 0) {
    issues.push(
      `${[...restated].sort().join(", ")}: already labelled by the parent pack, and a key here would relabel the parent's own records — use the entity-scoped key (entity.<Entity>.field.<field>, entity.<Entity>.field.<field>.value.<value>, entity.<Entity>.transition.<name>) instead`,
    );
  }
  if (stray.size > 0) {
    issues.push(
      `${[...stray].sort().join(", ")}: names nothing this manifest declares — label only the entities, fields, values, transitions, roles and modules it declares, or remove the key`,
    );
  }
  return issues;
}

/**
 * What the design spec says about labels. `withParent` adds why a bare generic key is refused, which
 * a standalone manifest may use: it relabels nothing but its own entities.
 */
export function designLabelSpecLines(withParent: boolean): readonly string[] {
  return [
    '- i18n: the console is read in English and in Arabic, so give everything your manifest declares an Arabic label: i18n = { translations: { en: { ... }, ar: { <key>: "<Arabic text>", ... } } }.',
    `- Label keys: entity.<Entity> (the plural) and entity.<Entity>.singular for every entity; entity.<Entity>.field.<field> for every field; entity.<Entity>.field.<field>.value.<value> for every enum value; entity.<Entity>.transition.<transition> for every transition; role.<role>.description for every role; module.<module-slug> (the module name lowercased, other characters as hyphens) for every module you name. Use these entity-scoped keys, never a bare field.<field>, value.<value> or transition.<name>${withParent ? " — the parent labels its own records with those and a bare key here would relabel them" : ""}. Label nothing your manifest does not declare.`,
    "- Write every Arabic label in Arabic script, as an Arabic-speaking business user would read it, and give every role label { en, ar }. translations.en is optional: English is derived from the identifier (due_date reads Due Date), so add an en key only where that derived English reads wrong.",
  ];
}

/**
 * The `i18n` section as the schema reads it. `TenantI18nConfigSchema` requires a bundle for the
 * default locale (`en`) and holds every later bundle to the first bundle's keys, so a model that
 * writes only `ar`, or writes `ar` before an `en` carrying fewer keys, would be refused for a fact
 * about key order rather than about its labels. English is derived per key wherever its bundle lacks
 * one, so an empty `en` first is exactly what was meant; nothing the model wrote is changed.
 */
export function normalizeDesignI18n(manifest: Record<string, unknown>): Record<string, unknown> {
  const i18n = manifest["i18n"];
  if (typeof i18n !== "object" || i18n === null || Array.isArray(i18n)) return manifest;
  const translations = (i18n as Record<string, unknown>)["translations"];
  if (typeof translations !== "object" || translations === null || Array.isArray(translations)) return manifest;
  const bundles = translations as Record<string, unknown>;
  const ordered: Record<string, unknown> = { en: bundles["en"] ?? {} };
  for (const [locale, bundle] of Object.entries(bundles)) if (locale !== "en") ordered[locale] = bundle;
  return { ...manifest, i18n: { ...(i18n as Record<string, unknown>), translations: ordered } };
}
