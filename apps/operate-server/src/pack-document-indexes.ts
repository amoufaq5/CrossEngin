import type { Manifest } from "@crossengin/kernel";
import { resolvedFields } from "@crossengin/kernel/ddl";
import { planDocumentIntegrity, type DocumentUniqueIndex } from "@crossengin/operate-runtime-pg";

/**
 * The unique indexes `--store pg` must hold for the industry packs this deployment can sell
 * (ADR-0534).
 *
 * ADR-0423 put every company's records in one `operate_entity_records` table and enforces a
 * declared `unique` field with a partial expression index per (entity, field, scope), built by the
 * owner's `document-indexes` one-shot. That one-shot built the indexes of the deployment's own
 * manifest only, while ADR-0523 serves a company that holds an industry pack from the pack's
 * manifest — so a pack's own unique fields (a pharma product's GTIN, a batch's number within its
 * product) were enforced by nothing on the document store, and a duplicate answered 201 where the
 * column store answers 409. The per-pack store the gateway uses already turns a `23505` from such an
 * index into a 409, because it plans integrity from the pack's manifest; what was missing was the
 * index.
 *
 * An index here is over **every** company's rows of that entity, not only those of the pack's
 * companies — the table is shared and the predicate is `entity = '…'`. That is harmless wherever the
 * other manifests on this deployment either do not carry the field (their rows hold no value, and
 * NULLs never collide) or declare it unique in the same scope (then the index is the same index, by
 * name). It is wrong where another manifest carries the field **without** that uniqueness: the index
 * would refuse that manifest's companies a duplicate their own manifest permits, and the refusal
 * would be a 500 their store cannot attribute. So such a pack index is **withheld** and named, never
 * built — over-enforcement is a wrong answer, and an unenforced pack field is the state ADR-0360
 * already reports.
 *
 * Since ADR-0540 a withheld or not-yet-built pack index no longer leaves the field unenforced for the
 * pack's companies: their gateway's document store is built from the manifest it serves and holds
 * every declaration no live index covers by lock-and-check, per company. The index remains the
 * cheaper and the stronger answer (it also refuses a duplicate already in the table), which is why
 * it is still planned and built where it can be.
 */

/** One sellable pack, as the industry-pack catalog derives it (alias and resolved manifest). */
export interface SellablePackManifest {
  readonly alias: string;
  readonly manifest: Manifest;
}

/** A pack unique index this deployment builds, and the pack it was planned from. */
export interface PackUniqueIndex extends DocumentUniqueIndex {
  /** The first sellable pack (by alias) that declares it; others may declare the same index. */
  readonly pack: string;
}

/** A pack unique index that is not built, and the manifest whose companies it would wrongly refuse. */
export interface WithheldPackUniqueIndex {
  readonly pack: string;
  readonly entity: string;
  readonly field: string;
  readonly scope: readonly string[];
  /** `meta.slug` of the manifest that carries the field without that uniqueness. */
  readonly conflictsWith: string;
}

export interface PackDocumentIndexPlan {
  /** Indexes a pack declares that the deployment's own manifest does not, each named once. */
  readonly indexes: readonly PackUniqueIndex[];
  readonly withheld: readonly WithheldPackUniqueIndex[];
}

function uniqueScope(unique: unknown): readonly string[] | null {
  if (unique === undefined || unique === false || unique === null) return null;
  if (unique === true) return [];
  const scope = (unique as { readonly scope?: unknown }).scope;
  return Array.isArray(scope) ? scope.filter((s): s is string => typeof s === "string") : [];
}

/**
 * What `manifest` declares about `entity.field`: absent, or the field's unique scope (null for a
 * field that is not unique). Over `resolvedFields`, as the integrity plan is.
 */
function fieldUniqueness(
  manifest: Manifest,
  entity: string,
  field: string,
): "absent" | readonly string[] | null {
  const e = (manifest.entities ?? []).find((x) => x.name === entity);
  if (e === undefined) return "absent";
  const f = resolvedFields(e, manifest.traits ?? []).find((x) => x.name === field);
  if (f === undefined) return "absent";
  return uniqueScope(f.unique);
}

/**
 * Plans the sellable packs' unique indexes against the deployment's own (`table` is the shared
 * document table, qualified; it only shapes the SQL, since an index's name derives from (entity,
 * field, scope) alone). Packs are read in alias order so the plan is the same on every replica.
 */
export function planSellablePackUniqueIndexes(
  deployment: Manifest,
  packs: readonly SellablePackManifest[],
  table: string,
): PackDocumentIndexPlan {
  const ordered = [...packs].sort((a, b) => a.alias.localeCompare(b.alias));
  const planned = new Set(
    planDocumentIntegrity(deployment, table).uniqueIndexes.map((i) => i.name),
  );
  const indexes: PackUniqueIndex[] = [];
  const withheld: WithheldPackUniqueIndex[] = [];
  const withheldNames = new Set<string>();
  for (const pack of ordered) {
    for (const index of planDocumentIntegrity(pack.manifest, table).uniqueIndexes) {
      if (planned.has(index.name) || withheldNames.has(index.name)) continue;
      const others: readonly Manifest[] = [
        deployment,
        ...ordered.filter((p) => p !== pack).map((p) => p.manifest),
      ];
      const wanted = JSON.stringify(index.scope);
      const conflict = others.find((m) => {
        const declared = fieldUniqueness(m, index.entity, index.field);
        if (declared === "absent") return false;
        return declared === null || JSON.stringify(declared) !== wanted;
      });
      if (conflict !== undefined) {
        withheldNames.add(index.name);
        withheld.push({
          pack: pack.alias,
          entity: index.entity,
          field: index.field,
          scope: index.scope,
          conflictsWith: conflict.meta.slug,
        });
        continue;
      }
      planned.add(index.name);
      indexes.push({ ...index, pack: pack.alias });
    }
  }
  return { indexes, withheld };
}

/** The names of the pack indexes this deployment builds, for "is this live index declared?". */
export function packUniqueIndexNames(plan: PackDocumentIndexPlan): ReadonlySet<string> {
  return new Set(plan.indexes.map((i) => i.name));
}

/**
 * One line for the boot survey and the one-shot: how many sellable-pack unique fields are planned,
 * how many are enforced, and which are withheld and why. Said either way, including when nothing is
 * planned, because "the packs' unique fields are enforced" cannot be read from silence.
 */
export function formatPackUniqueIndexes(
  plan: PackDocumentIndexPlan,
  enforcedNames: ReadonlySet<string>,
  remedy: string,
): readonly string[] {
  const enforced = plan.indexes.filter((i) => enforcedNames.has(i.name));
  const missing = plan.indexes.filter((i) => !enforcedNames.has(i.name));
  const lines = [
    `sellable industry packs declare ${plan.indexes.length.toString()} unique field(s) the deployment's manifest does not;` +
      ` ${enforced.length.toString()} enforced on the shared document store` +
      (plan.withheld.length > 0 ? `, ${plan.withheld.length.toString()} withheld` : ""),
  ];
  if (missing.length > 0) {
    lines.push(
      `NOT indexed: ${missing.map((i) => `${i.pack}:${i.entity}.${i.field}`).join(", ")} — a company served the` +
        ` pack is held to them by the store's lock-and-check meanwhile (ADR-0540), one scan per write; ${remedy}`,
    );
  }
  for (const w of plan.withheld) {
    lines.push(
      `withheld ${w.pack}:${w.entity}.${w.field} — '${w.conflictsWith}' carries that field without the same` +
        " uniqueness, and an index over the shared table would refuse its companies a duplicate their manifest permits;" +
        " a company served the pack is held to it by the store's lock-and-check instead (ADR-0540)",
    );
  }
  return lines;
}
