export type CrudOperation = "list" | "read" | "create" | "update" | "delete";

/** `Product` → `product`, `SalesOrder` → `salesOrder` (operationId-safe, no hyphens). */
export function entityCamel(entityName: string): string {
  return entityName.length === 0
    ? entityName
    : entityName[0]!.toLowerCase() + entityName.slice(1);
}

/** `SalesOrder` → `sales-order`: the entity name as the words of a path segment. */
function kebabOf(entityName: string): string {
  return entityName.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/** One English word made plural by the regular rules: `party` → `parties`, `tax` → `taxes`. */
function pluralWord(word: string): string {
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(word)) return `${word}es`;
  return `${word}s`;
}

/**
 * The collection path segment an entity is served at, pluralised by the regular English rules
 * (ADR-0546): `Product` → `products`, `SalesOrder` → `sales-orders`, `Currency` → `currencies`,
 * `JournalEntry` → `journal-entries`, `BillOfMaterials` → `bills-of-materials` (an `-of-` phrase
 * pluralises its head noun, so a name that is already plural after `of` is not pluralised twice).
 *
 * Irregular plurals (`person` → `people`) are deliberately not attempted: a table of them would be a
 * guess about which English the next entity name is in, while the regular rules are what every one of
 * the 92 entity names across the seven packs needs. A name they render oddly still gets one stable
 * slug, which is the property a route needs.
 *
 * It used to append `s` and nothing else, which served five collections under a misspelled path
 * (`/v1/currencys`, `/v1/journal-entrys`, `/v1/opportunitys`, `/v1/bill-of-materialss`,
 * `/v1/track-trace-partys`). Those spellings are still served, as a deprecated alias of the same
 * operation — see {@link legacyResourceSlug} — so no client that works today breaks.
 */
export function resourceSlug(entityName: string): string {
  const kebab = kebabOf(entityName);
  const of = kebab.indexOf("-of-");
  if (of > 0) return `${pluralWord(kebab.slice(0, of))}${kebab.slice(of)}`;
  const cut = kebab.lastIndexOf("-");
  return cut < 0 ? pluralWord(kebab) : `${kebab.slice(0, cut + 1)}${pluralWord(kebab.slice(cut + 1))}`;
}

/**
 * The slug every entity was served at before ADR-0546 — the kebab name plus `s` — which is still
 * served as a deprecated alias wherever it differs from {@link resourceSlug}. Never used to build a
 * link: it exists so a request a client has been sending keeps reaching the same handler.
 */
export function legacyResourceSlug(entityName: string): string {
  return `${kebabOf(entityName)}s`;
}

/**
 * The alias slug an entity is also served at, or `null` when its legacy spelling is its canonical
 * one (which is the case for all but five of the 92 pack entities).
 */
export function resourceSlugAlias(entityName: string): string | null {
  const legacy = legacyResourceSlug(entityName);
  return legacy === resourceSlug(entityName) ? null : legacy;
}

/** A gateway operationId, e.g. `salesOrder.list` / `salesOrder.place`. */
export function operationId(entityName: string, action: string): string {
  return `${entityCamel(entityName)}.${action}`;
}

// `entityReadOperationIds(name) -> [<camel>.list, <camel>.read]` used to live here, described as
// "the operationIds whose responses carry this entity's records (for redaction)". That was false —
// `create`, `update`, `delete` and every lifecycle transition carry the record too — and
// `compileOperateServer` keyed the redaction registry off it, so every write response returned
// every classified field in the clear. It is deleted rather than corrected with a truthful
// comment: nothing else called it, and a per-entity list of action names cannot be made correct
// here at all, since a transition's id comes from the manifest's workflow. The operation set an
// entity really serves is `entityRouteSpecs` in `operations.ts`, and `compile.ts` indexes the
// routes it derived; a helper over the name alone would only invite the same mistake back.

/** A stable `rt_…` route id derived from an operationId. */
export function routeId(opId: string): string {
  const slug = opId.toLowerCase().replace(/[^a-z0-9]/g, "");
  return `rt_${slug.slice(0, 40).padEnd(8, "x")}`;
}
