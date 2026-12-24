import { resolvedClassifiedFields } from "@crossengin/kernel";
import {
  MANIFEST_SECTION_NAMES,
  ManifestSchema,
  classificationMove,
  type ManifestMeta,
  type ManifestSectionName,
} from "@crossengin/kernel/manifest";
import {
  DataClassificationSchema,
  requiresEncryptionAtRest,
  type DataClassification,
} from "@crossengin/types/meta-schema";

import { assessManifestRisk } from "./design-review.js";
import type {
  ManifestDiffViewLike,
  ManifestViewLike,
  RiskReportLike,
} from "./design-review-routes.js";
import {
  isDestructiveOperation,
  type DiffBaseline,
  type DiffImpact,
  type DiffWarningCode,
  type FieldChange,
  type RelationChange,
} from "./manifest-diff.js";
import { projectManifestView } from "./manifest-view.js";

/**
 * A design's change, said in plain language (ADR-0494).
 *
 * Every sentence here is generated from one fact the diff view, the section census, the risk report
 * or the proposal's schema projection already carries, and names that fact as its `source`, so a
 * reader who doubts a sentence can find the line in the detailed diff it came from. Which facts
 * lead follows the view's own grading except in four stated places: two where this summary leads
 * and the view does not, because the fact it would need is not on the view (a removed default,
 * `FIELD_CHANGE_WEIGHT`; a modified link, `relationWeight`), and two where it follows and the view
 * rates breaking (a change or delete grant on a new record type; a change to `meta`'s label keys),
 * which `impactNote` then names from the diff so the view's rating is never left unexplained. The
 * model never writes these sentences; an optional AI paragraph is written *from* them and is a
 * separate, labelled thing (`design-change-narrative.ts`).
 *
 * What the summary cannot describe it says it cannot describe: a section the census reports changed
 * and no sentence here covers is listed in `notCovered`, never omitted, so "removes nothing" is
 * claimed only when it is true of the whole manifest.
 */

/** Whether a fact goes first (it takes away, narrows, or weakens something) or follows. */
export const SUMMARY_FACT_WEIGHTS = ["leads", "follows"] as const;
export type SummaryFactWeight = (typeof SUMMARY_FACT_WEIGHTS)[number];

/** Closed, so the page and the AI prompt both read one vocabulary. */
export const SUMMARY_FACT_KINDS = [
  "entities_added",
  "entities_removed",
  "new_entity_sensitive_fields",
  "new_entity_access",
  "new_entity_lifecycle",
  "fields_added",
  "field_removed",
  "field_type_changed",
  "field_required_added",
  "field_required_removed",
  "field_classification_changed",
  "field_default_changed",
  "field_data_subject_changed",
  "permission_granted",
  "permission_revoked",
  "obligation_changed",
  "relation_added",
  "relation_removed",
  "relation_changed",
  "roles_added",
  "role_removed",
  "role_inheritance_changed",
  "lifecycle_changed",
  "meta_labels_changed",
  "labels_changed",
  "warning",
  "impact_unattributed",
  "risk_finding",
] as const;
export type SummaryFactKind = (typeof SUMMARY_FACT_KINDS)[number];

export interface SummaryFact {
  readonly kind: SummaryFactKind;
  readonly weight: SummaryFactWeight;
  /** A full sentence, capitalised and ending in a full stop. */
  readonly sentence: string;
  /** The same fact as a lower-case clause, for the one-line headline. */
  readonly clause: string;
  /** Where in the inputs the fact came from, e.g. `diff.fieldChanges[3]`. Never empty. */
  readonly source: readonly string[];
  /** Whether the fact takes something away: a removal, a revocation, a lost inheritance. */
  readonly removes: boolean;
  /** The manifest sections the fact describes; empty for a framing or risk fact. */
  readonly sections: readonly ManifestSectionName[];
}

/** A change the comparison saw and this summary does not describe. */
export interface NotCoveredItem {
  readonly section: string;
  readonly sentence: string;
  /** The census's own judgement that this change can withhold something a request gets today. */
  readonly mayWithhold: boolean;
  readonly source: readonly string[];
}

export interface DesignChangeSummary {
  readonly version: 1;
  /** One line: the leading changes, then the additions, then whether anything is removed. */
  readonly headline: string;
  /** What the comparison was made against, as a sentence. */
  readonly basis: string;
  readonly impact: DiffImpact;
  readonly impactSentence: string;
  /**
   * Set when the view rates the change breaking for a reason this summary deliberately grades as an
   * addition (a delete or change permission on a new record type, a relabelled system), naming it.
   */
  readonly impactNote: string | null;
  readonly comparable: boolean;
  /** Removals, narrowed grants, classification weakenings and anything else that takes away. */
  readonly leads: readonly SummaryFact[];
  readonly changes: readonly SummaryFact[];
  /** About the proposal as a whole rather than the change; empty when no risk report was given. */
  readonly risks: readonly SummaryFact[];
  readonly notCovered: readonly NotCoveredItem[];
  /** True only when the comparison ran and neither the facts nor the census name a removal. */
  readonly removesNothing: boolean;
}

export interface DesignChangeSummaryInput {
  readonly diff: ManifestDiffViewLike;
  /** The proposal's own risk report; the reviewer's summary carries it, the tenant's does not. */
  readonly risk?: RiskReportLike;
  /** The proposal's schema projection, read only for the lifecycles of entities the diff reports as added. */
  readonly schema?: ManifestViewLike;
  /** Each entity's classified fields as the served table has them (`classifiedFieldsOf`). */
  readonly classified?: ClassifiedFieldsByEntity;
}

export type ClassifiedFieldsByEntity = ReadonlyMap<
  string,
  readonly { readonly field: string; readonly classification: string }[]
>;

/**
 * Every entity's classified fields over the kernel's `resolvedClassifiedFields`, a trait's included,
 * over the proposal's own traits (`design-review.ts`'s reason: a design extending the pack inherits
 * entities, not trait fields on its own entities). `undefined` for a proposal that does not parse,
 * and the summary then says nothing about classification rather than something partial.
 */
export function classifiedFieldsOf(
  manifest: Record<string, unknown>,
): ClassifiedFieldsByEntity | undefined {
  const parsed = ManifestSchema.safeParse(manifest);
  if (!parsed.success) return undefined;
  const traits = parsed.data.traits ?? [];
  return new Map(
    (parsed.data.entities ?? []).map((entity) => [
      entity.name,
      resolvedClassifiedFields(entity, traits).map((f) => ({
        field: f.field,
        classification: f.classification,
      })),
    ]),
  );
}

/**
 * Which part of the diff view each sentence family comes from, as a total map over the view's keys:
 * a key added to `ManifestDiffViewLike` is a compile error here until somebody says whether the
 * summary renders it. `framing` is read into the basis and impact lines rather than into a fact;
 * `derived` is a count of other keys and has nothing of its own to say.
 */
export const DIFF_VIEW_COVERAGE: Readonly<
  Record<keyof ManifestDiffViewLike, "rendered" | "framing" | "derived">
> = {
  comparable: "framing",
  impact: "framing",
  baseline: "framing",
  warnings: "rendered",
  entitiesAdded: "rendered",
  entitiesRemoved: "rendered",
  entitiesModified: "rendered",
  fieldChanges: "rendered",
  permissionChanges: "rendered",
  relationChanges: "rendered",
  rolesAdded: "rendered",
  rolesRemoved: "rendered",
  lifecycleChanges: "rendered",
  roleChanges: "rendered",
  obligationChanges: "rendered",
  sectionChanges: "rendered",
  counts: "derived",
};

/**
 * Each warning code, and whether the summary says it through the structured change it is about or
 * from the warning's own message. Total over `DiffWarningCode`, so a new warning is a compile error
 * until it is placed; a code arriving at runtime that this build does not know (a newer differ) is
 * rendered from its message as a leading fact rather than dropped.
 */
export const WARNING_RENDERING: Readonly<Record<DiffWarningCode, "detail" | "message">> = {
  entity_removed: "detail",
  field_removed: "detail",
  field_type_changed: "detail",
  field_required_added: "detail",
  permission_granted: "detail",
  permission_revoked: "detail",
  classification_removed: "detail",
  classification_raised: "detail",
  classification_moved: "detail",
  field_default_changed: "detail",
  data_subject_changed: "detail",
  role_inherits_changed: "detail",
  abac_obligation_changed: "detail",
  relation_removed: "detail",
  relation_cascade_added: "detail",
  relation_kind_changed: "detail",
  role_removed: "detail",
  lifecycle_changed: "detail",
  lineage_unresolved: "message",
};

/**
 * The weight of each field change kind that does not depend on the change's content. Total over
 * `FieldChange["change"]`, so an eighth kind is a compile error until it is weighed. `null` means
 * the weight is read off the change itself (`fieldChangeWeight`).
 *
 * One deliberate divergence from the view: a default *removed* leads even on an optional field,
 * where the view calls it additive. `FieldChange` does not carry whether the field is required, so
 * the summary cannot tell the two apart, and leading is the direction that costs a reader time
 * rather than a removal they were not shown.
 */
export const FIELD_CHANGE_WEIGHT: Readonly<
  Record<FieldChange["change"], SummaryFactWeight | null>
> = {
  added: "follows",
  removed: "leads",
  type_changed: "leads",
  required_added: "leads",
  required_removed: "follows",
  classification_changed: null,
  default_changed: null,
  data_subject_changed: null,
};

/** Sections a sentence family here describes. Total, so a new section must say whether it is. */
export const SUMMARY_SECTION_DESCRIBED: Readonly<Record<ManifestSectionName, boolean>> = {
  meta: true,
  entities: true,
  traits: false,
  relations: true,
  roles: true,
  permissions: true,
  workflows: true,
  integrations: false,
  jobs: false,
  files: false,
  reports: false,
  dashboards: false,
  views: false,
  customWidgets: false,
  theme: false,
  i18n: true,
  search: false,
};

/**
 * The `i18n` members the labels sentence describes (ADR-0558). The section is described member by
 * member like `meta`, because its other members (`currency`, `timezone`, `weekendDays`, …) decide
 * something besides a label, and a change to one is listed as not described rather than counted as
 * covered by a sentence about labels.
 */
const I18N_LABEL_MEMBERS: ReadonlySet<string> = new Set([
  "translations",
  "supportedLocales",
  "rtlLocales",
]);

/**
 * Which `meta` keys only name the system. Every first activation changes them — a design is
 * compared with the deployment's own manifest, whose name, slug and version are not the tenant's —
 * so they are said in one sentence rather than listed as undescribed. The others decide what the
 * manifest *is* (its lineage, its compliance packs), and a change to one is listed as not
 * described. Total over `ManifestMeta`, so a new meta key must say which it is.
 */
export const META_KEY_IS_LABEL: Readonly<Record<keyof ManifestMeta, boolean>> = {
  name: true,
  slug: true,
  version: true,
  description: true,
  extends: false,
  compliancePacks: false,
  compliancePackParameters: false,
  manifestResolution: false,
};

function isMetaLabel(key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(META_KEY_IS_LABEL, key) &&
    META_KEY_IS_LABEL[key as keyof ManifestMeta]
  );
}

/** A classification in plain words. Total, so a seventh class is a compile error here. */
export const CLASSIFICATION_WORDS: Readonly<Record<DataClassification, string>> = {
  public: "public",
  internal: "internal",
  commercial_sensitive: "commercially sensitive",
  pii: "personal data",
  phi: "health data",
  regulated: "regulated data",
};

export const BASELINE_SENTENCE: Readonly<Record<DiffBaseline, string>> = {
  active_manifest: "Compared with the system this tenant is served today.",
  deployment_manifest:
    "This tenant has no system of its own yet, so this is compared with the standard system the deployment serves it today.",
  unreadable:
    "The tenant's live system could not be read, so nothing below is a comparison with it.",
  none: "There was no live system to compare this proposal with.",
};

export const IMPACT_SENTENCE: Readonly<Record<DiffImpact, string>> = {
  breaking:
    "The comparison rates this change as one that can take away something people use today.",
  additive: "The comparison rates this change as one that only adds or widens.",
  none: "The comparison finds nothing that changes.",
};

const CRUD_WORDS: Readonly<Record<string, string>> = {
  list: "list",
  read: "open",
  create: "create",
  update: "change",
  delete: "delete",
};

/** `transitions.approve` → "approve", `fields.deposit.update` → "change deposit". */
export function operationWords(operation: string): string {
  const crud = CRUD_WORDS[operation];
  if (crud !== undefined) return crud;
  const segments = operation.split(".");
  if (segments[0] === "transitions" && segments.length === 2) return segments[1] ?? operation;
  if (segments[0] === "fields" && segments.length === 3) {
    const field = segments[1] ?? "";
    const arm = segments[2];
    if (arm === "read") return `read ${field}`;
    if (arm === "update") return `change ${field}`;
    if (arm === "create") return `set ${field} when creating`;
  }
  return operation;
}

function classWords(value: string | null): string {
  if (value === null) return "unclassified";
  const parsed = DataClassificationSchema.safeParse(value);
  return parsed.success ? CLASSIFICATION_WORDS[parsed.data] : value;
}

function asClassification(value: string | null): DataClassification | null | undefined {
  if (value === null) return null;
  const parsed = DataClassificationSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Raised, lowered or moved, through the kernel's own `classificationMove` so this cannot disagree
 * with the view about which direction a change went. A lowering or a move between two sensitive
 * classes leads (who may read the field changes); a raise leads only when the column's storage moves
 * between ciphertext and plaintext, which is the view's own rule for its warning.
 */
function classificationWeight(from: string | null, to: string | null): SummaryFactWeight {
  const before = asClassification(from);
  const after = asClassification(to);
  // A value this build does not know is a classification it cannot place: lead, the safe direction.
  if (before === undefined || after === undefined) return "leads";
  const move = classificationMove(before, after);
  if (move === "lowered" || move === "between_sensitive") return "leads";
  if (move === "raised") {
    const enc = (c: DataClassification | null): boolean =>
      c !== null && requiresEncryptionAtRest(c);
    return enc(before) !== enc(after) ? "leads" : "follows";
  }
  return "follows";
}

function fieldChangeWeight(
  kind: FieldChange["change"],
  change: ManifestDiffViewLike["fieldChanges"][number],
): SummaryFactWeight {
  const fixed = FIELD_CHANGE_WEIGHT[kind];
  if (fixed !== null) return fixed;
  if (kind === "classification_changed") return classificationWeight(change.from, change.to);
  // A default removed, or a field no longer treated as identifying a person (which refuses a
  // subject-access request keyed on it): both read `to === null`.
  return change.to === null ? "leads" : "follows";
}

/**
 * A relation change's weight. A removal leads; an addition follows; a modification always leads,
 * which over-reports against the view: the view leads a modification only when it newly cascades or
 * flips its kind, and `RelationChange.detail` is prose this module will not parse to find out.
 */
export function relationWeight(change: RelationChange["change"]): SummaryFactWeight {
  return change === "added" ? "follows" : "leads";
}

function list(names: readonly string[]): string {
  return names.join(", ");
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function sentenceOf(clause: string): string {
  const trimmed = clause.trim();
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

function fact(
  kind: SummaryFactKind,
  weight: SummaryFactWeight,
  clause: string,
  source: readonly string[],
  sections: readonly ManifestSectionName[],
  removes = false,
  sentence?: string,
): SummaryFact {
  return {
    kind,
    weight,
    clause,
    sentence: sentence ?? sentenceOf(clause),
    source,
    removes,
    sections,
  };
}

function clauseOf(message: string): string {
  const trimmed = message.trim().replace(/[.!?]+$/, "");
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
}

function isDiffWarningCode(code: string): code is DiffWarningCode {
  return Object.prototype.hasOwnProperty.call(WARNING_RENDERING, code);
}

function isFieldChangeKind(kind: string): kind is FieldChange["change"] {
  return Object.prototype.hasOwnProperty.call(FIELD_CHANGE_WEIGHT, kind);
}

function isSectionName(value: string): value is ManifestSectionName {
  return (MANIFEST_SECTION_NAMES as readonly string[]).includes(value);
}

function describeNewEntities(
  diff: ManifestDiffViewLike,
  schema: ManifestViewLike | undefined,
  classified: ClassifiedFieldsByEntity | undefined,
  out: SummaryFact[],
): void {
  const added = new Set(diff.entitiesAdded);
  if (added.size === 0) return;
  out.push(
    fact(
      "entities_added",
      "follows",
      `adds ${String(added.size)} ${plural(added.size, "record type", "record types")} (${list(diff.entitiesAdded)})`,
      ["diff.entitiesAdded"],
      ["entities"],
    ),
  );
  // Classified fields come from the kernel's resolution, never from the schema projection, which
  // reads an entity's own `fields` and so would miss a field a custom trait contributes — the
  // narrow side of ADR-0361's split, on the sentence that tells a reader what data a type holds.
  if (classified !== undefined) {
    diff.entitiesAdded.forEach((name, ai) => {
      const fields = classified.get(name);
      if (fields === undefined || fields.length === 0) return;
      out.push(
        fact(
          "new_entity_sensitive_fields",
          "follows",
          list(fields.map((f) => `${name}.${f.field} is ${classWords(f.classification)}`)),
          [`diff.entitiesAdded[${String(ai)}]`, `classified.${name}`],
          ["entities"],
        ),
      );
    });
  }
  if (schema !== undefined) {
    schema.entities.forEach((entity, ei) => {
      if (!added.has(entity.name)) return;
      if (entity.lifecycle !== null && entity.lifecycle.states.length > 0) {
        const states = entity.lifecycle.states.map((s) => s.name);
        out.push(
          fact(
            "new_entity_lifecycle",
            "follows",
            `a ${entity.name} moves through ${String(states.length)} ${plural(states.length, "state", "states")}: ${list(states)}`,
            [`schema.entities[${String(ei)}].lifecycle`],
            ["workflows"],
          ),
        );
      }
    });
  }
  // Access on a new record type, grouped by who: one sentence per entity rather than one per grant.
  // A grant on a type that does not exist yet takes nothing from anyone, so it follows even where
  // the view grades a destructive grant as breaking.
  const byEntity = new Map<string, { roles: string; ops: string[]; sources: string[] }[]>();
  diff.permissionChanges.forEach((change, i) => {
    if (!added.has(change.entity) || change.granted.length === 0) return;
    const roles = [...change.granted].sort().join(", ");
    const groups = byEntity.get(change.entity) ?? [];
    const group = groups.find((g) => g.roles === roles);
    if (group === undefined)
      groups.push({
        roles,
        ops: [operationWords(change.operation)],
        sources: [`diff.permissionChanges[${String(i)}]`],
      });
    else {
      group.ops.push(operationWords(change.operation));
      group.sources.push(`diff.permissionChanges[${String(i)}]`);
    }
    byEntity.set(change.entity, groups);
  });
  for (const entity of diff.entitiesAdded) {
    const groups = byEntity.get(entity);
    if (groups === undefined) continue;
    const parts = groups.map((g) => {
      const only = g.roles.includes(",") ? "" : "only ";
      return `${only}${g.roles} may ${list(g.ops)}`;
    });
    out.push(
      fact(
        "new_entity_access",
        "follows",
        `on ${entity}, ${parts.join("; ")}`,
        groups.flatMap((g) => g.sources),
        ["permissions"],
      ),
    );
  }
}

function describeEntities(diff: ManifestDiffViewLike, out: SummaryFact[]): void {
  if (diff.entitiesRemoved.length > 0) {
    out.push(
      fact(
        "entities_removed",
        "leads",
        `removes ${String(diff.entitiesRemoved.length)} ${plural(diff.entitiesRemoved.length, "record type", "record types")} (${list(diff.entitiesRemoved)}), and every record of ${plural(diff.entitiesRemoved.length, "that type", "those types")} with ${plural(diff.entitiesRemoved.length, "it", "them")}`,
        ["diff.entitiesRemoved"],
        // A removed type takes its permission block with it, which the census reports as a
        // `permissions` change; this sentence is what describes it.
        ["entities", "permissions"],
        true,
      ),
    );
  }
}

function describeFields(
  diff: ManifestDiffViewLike,
  out: SummaryFact[],
  unknown: NotCoveredItem[],
): void {
  const added = new Set(diff.entitiesAdded);
  const addedByEntity = new Map<string, { names: string[]; sources: string[] }>();
  diff.fieldChanges.forEach((change, i) => {
    const source = `diff.fieldChanges[${String(i)}]`;
    const label = `${change.entity}.${change.field}`;
    const kind = change.change;
    if (!isFieldChangeKind(kind)) {
      unknown.push({
        section: "entities",
        sentence: `${label} changes in a way this summary does not know how to describe (${change.change}).`,
        mayWithhold: true,
        source: [source],
      });
      return;
    }
    const weight = fieldChangeWeight(kind, change);
    switch (kind) {
      case "added": {
        if (added.has(change.entity)) return;
        const group = addedByEntity.get(change.entity) ?? { names: [], sources: [] };
        group.names.push(change.field);
        group.sources.push(source);
        addedByEntity.set(change.entity, group);
        return;
      }
      case "removed":
        out.push(
          fact(
            "field_removed",
            weight,
            `removes ${label}, and the values stored in it`,
            [source],
            ["entities"],
            true,
          ),
        );
        return;
      case "type_changed":
        out.push(
          fact(
            "field_type_changed",
            weight,
            `changes ${label} from ${change.from ?? "an unknown type"} to ${change.to ?? "an unknown type"}`,
            [source],
            ["entities"],
          ),
        );
        return;
      case "required_added":
        out.push(
          fact("field_required_added", weight, `makes ${label} required`, [source], ["entities"]),
        );
        return;
      case "required_removed":
        out.push(
          fact("field_required_removed", weight, `makes ${label} optional`, [source], ["entities"]),
        );
        return;
      case "classification_changed": {
        const clause =
          change.to === null
            ? `${label} is no longer classified ${classWords(change.from)}`
            : change.from === null
              ? `marks ${label} as ${classWords(change.to)}`
              : `${label} moves from ${classWords(change.from)} to ${classWords(change.to)}`;
        out.push(fact("field_classification_changed", weight, clause, [source], ["entities"]));
        return;
      }
      case "default_changed": {
        const clause =
          change.to === null
            ? `removes the default of ${label} (was ${change.from ?? "none"})`
            : `changes the default of ${label} from ${change.from ?? "none"} to ${change.to}`;
        out.push(fact("field_default_changed", weight, clause, [source], ["entities"]));
        return;
      }
      case "data_subject_changed": {
        const clause =
          change.to === null
            ? `stops treating ${label} as identifying a person, so a subject-access request keyed on it is refused`
            : `treats ${label} as identifying a person, so a subject-access export can find people by it`;
        out.push(
          fact(
            "field_data_subject_changed",
            weight,
            clause,
            [source],
            ["entities"],
            change.to === null,
          ),
        );
        return;
      }
    }
  });
  for (const [entity, group] of addedByEntity) {
    out.push(
      fact(
        "fields_added",
        "follows",
        `adds ${String(group.names.length)} ${plural(group.names.length, "field", "fields")} to ${entity} (${list(group.names)})`,
        group.sources,
        ["entities"],
      ),
    );
  }
}

function describePermissions(diff: ManifestDiffViewLike, out: SummaryFact[]): void {
  const added = new Set(diff.entitiesAdded);
  diff.permissionChanges.forEach((change, i) => {
    if (added.has(change.entity)) return;
    const source = `diff.permissionChanges[${String(i)}]`;
    const what = operationWords(change.operation);
    if (change.revoked.length > 0) {
      out.push(
        fact(
          "permission_revoked",
          "leads",
          `${plural(change.revoked.length, "the role", "the roles")} ${list(change.revoked)} can no longer ${what} ${change.entity}`,
          [source],
          ["permissions"],
          true,
        ),
      );
    }
    if (change.granted.length > 0) {
      out.push(
        fact(
          "permission_granted",
          isDestructiveOperation(change.operation) ? "leads" : "follows",
          `${plural(change.granted.length, "the role", "the roles")} ${list(change.granted)} can now ${what} ${change.entity}`,
          [source],
          ["permissions"],
        ),
      );
    }
  });
  diff.obligationChanges.forEach((change, i) => {
    const what = operationWords(change.operation);
    const clause =
      change.from === null
        ? `who may ${what} ${change.entity} now also depends on the condition ${change.to ?? ""}`
        : change.to === null
          ? `the condition ${change.from} on who may ${what} ${change.entity} is dropped, so holding the role is enough`
          : `the condition on who may ${what} ${change.entity} changes from ${change.from} to ${change.to}`;
    out.push(
      fact(
        "obligation_changed",
        "leads",
        clause,
        [`diff.obligationChanges[${String(i)}]`],
        ["permissions"],
      ),
    );
  });
}

function describeRelations(
  diff: ManifestDiffViewLike,
  out: SummaryFact[],
  unknown: NotCoveredItem[],
): void {
  diff.relationChanges.forEach((change, i) => {
    const source = `diff.relationChanges[${String(i)}]`;
    if (change.change === "added") {
      out.push(
        fact(
          "relation_added",
          relationWeight("added"),
          `adds the link ${change.label}`,
          [source],
          ["relations"],
        ),
      );
    } else if (change.change === "removed") {
      out.push(
        fact(
          "relation_removed",
          relationWeight("removed"),
          `removes the link ${change.label}`,
          [source],
          ["relations"],
          true,
        ),
      );
    } else if (change.change === "modified") {
      out.push(
        fact(
          "relation_changed",
          relationWeight("modified"),
          `changes the link ${change.label}${change.detail === null ? "" : ` (${change.detail})`}`,
          [source],
          ["relations"],
        ),
      );
    } else {
      unknown.push({
        section: "relations",
        sentence: `The link ${change.label} changes in a way this summary does not know how to describe (${change.change}).`,
        mayWithhold: true,
        source: [source],
      });
    }
  });
}

function describeRoles(diff: ManifestDiffViewLike, out: SummaryFact[]): void {
  if (diff.rolesAdded.length > 0) {
    out.push(
      fact(
        "roles_added",
        "follows",
        `adds ${plural(diff.rolesAdded.length, "the role", "the roles")} ${list(diff.rolesAdded)}`,
        ["diff.rolesAdded"],
        ["roles"],
      ),
    );
  }
  diff.rolesRemoved.forEach((role, i) => {
    out.push(
      fact(
        "role_removed",
        "leads",
        `removes the role ${role}, and everything it lets its holders do`,
        [`diff.rolesRemoved[${String(i)}]`],
        ["roles"],
        true,
      ),
    );
  });
  diff.roleChanges.forEach((change, i) => {
    const parts: string[] = [];
    if (change.inheritsGained.length > 0) {
      parts.push(`now has every permission of ${list(change.inheritsGained)}`);
    }
    if (change.inheritsLost.length > 0) {
      parts.push(`no longer has the permissions it held only through ${list(change.inheritsLost)}`);
    }
    out.push(
      fact(
        "role_inheritance_changed",
        "leads",
        `the role ${change.role} ${parts.join(" and ")}`,
        [`diff.roleChanges[${String(i)}]`],
        ["roles"],
        change.inheritsLost.length > 0,
      ),
    );
  });
}

/**
 * A lifecycle change leads exactly when the view's own warning about that entity's lifecycle is
 * breaking: the warning carries the entity and the impact as structured fields, so the join needs
 * no prose. A change with no matching warning leads, the safe direction.
 */
function describeLifecycles(diff: ManifestDiffViewLike, out: SummaryFact[]): void {
  diff.lifecycleChanges.forEach((change, i) => {
    const warning = diff.warnings.find(
      (w) => w.code === "lifecycle_changed" && w.entities.includes(change.entity),
    );
    const weight: SummaryFactWeight =
      warning === undefined || warning.impact === "breaking" ? "leads" : "follows";
    out.push(
      fact(
        "lifecycle_changed",
        weight,
        `changes the steps a ${change.entity} goes through (${change.detail})`,
        [`diff.lifecycleChanges[${String(i)}]`],
        ["workflows"],
        weight === "leads",
      ),
    );
  });
}

function describeWarnings(diff: ManifestDiffViewLike, out: SummaryFact[]): void {
  diff.warnings.forEach((warning, i) => {
    if (isDiffWarningCode(warning.code) && WARNING_RENDERING[warning.code] === "detail") return;
    out.push(
      fact(
        "warning",
        warning.impact === "breaking" ? "leads" : "follows",
        clauseOf(warning.message),
        [`diff.warnings[${String(i)}]`],
        [],
        false,
        sentenceOf(warning.message),
      ),
    );
  });
}

function describeUncovered(
  diff: ManifestDiffViewLike,
  facts: readonly SummaryFact[],
  out: NotCoveredItem[],
): void {
  const describedSections = new Set(facts.flatMap((f) => f.sections));
  const labelsDescribed = facts.some((f) => f.kind === "labels_changed");
  diff.sectionChanges.forEach((change, i) => {
    const source = `diff.sectionChanges[${String(i)}]`;
    const known = isSectionName(change.section);
    const part = undescribedPart(change, labelsDescribed);
    if (change.section === "meta" || change.section === "i18n") {
      // Member-level for meta alone, because its members are the keys `META_KEY_IS_LABEL` answers.
      if (part.added.length + part.removed.length + part.changed.length === 0) return;
    } else if (
      known &&
      SUMMARY_SECTION_DESCRIBED[change.section] &&
      describedSections.has(change.section)
    ) {
      return;
    }
    const parts: string[] = [];
    if (change.presence === "added") parts.push("the section is new");
    if (change.presence === "removed") parts.push("the section is removed");
    if (part.added.length > 0) parts.push(`adds ${list(part.added)}`);
    if (part.removed.length > 0) parts.push(`removes ${list(part.removed)}`);
    if (part.changed.length > 0) parts.push(`changes ${list(part.changed)}`);
    const what = parts.length > 0 ? `: ${parts.join("; ")}` : "";
    out.push({
      section: change.section,
      sentence: `The ${change.section} section changes${what}. This summary does not describe what ${parts.length > 0 ? "those changes do" : "changed"}.`,
      mayWithhold: change.mayWithhold,
      source: [source],
    });
  });
  // An entity the kernel reports modified with no sentence about it changed in a way no layer here
  // names (an index, a trait list, a label): said, rather than counted as covered by its neighbours.
  const mentioned = new Set<string>();
  for (const change of diff.fieldChanges) mentioned.add(change.entity);
  for (const change of diff.lifecycleChanges) mentioned.add(change.entity);
  for (const change of diff.permissionChanges) mentioned.add(change.entity);
  for (const change of diff.obligationChanges) mentioned.add(change.entity);
  diff.entitiesModified.forEach((entity, i) => {
    if (mentioned.has(entity)) return;
    out.push({
      section: "entities",
      sentence: `${entity} changes in a way this summary does not describe.`,
      mayWithhold: true,
      source: [`diff.entitiesModified[${String(i)}]`],
    });
  });
}

function describeMeta(diff: ManifestDiffViewLike, out: SummaryFact[]): void {
  diff.sectionChanges.forEach((change, i) => {
    if (change.section !== "meta") return;
    const labels = [...change.added, ...change.removed, ...change.changed].filter(isMetaLabel);
    if (labels.length === 0) return;
    out.push(
      fact(
        "meta_labels_changed",
        "follows",
        `changes the system's own labels (${list(labels)})`,
        [`diff.sectionChanges[${String(i)}]`],
        ["meta"],
      ),
    );
  });
}

/** A section change with the members this summary has already said removed from it. */
function undescribedPart(
  change: ManifestDiffViewLike["sectionChanges"][number],
  labelsDescribed: boolean,
): {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
} {
  const described =
    change.section === "meta"
      ? isMetaLabel
      : change.section === "i18n" && labelsDescribed
        ? (k: string): boolean => I18N_LABEL_MEMBERS.has(k)
        : null;
  if (described === null) return change;
  const keep = (keys: readonly string[]): readonly string[] => keys.filter((k) => !described(k));
  return {
    added: keep(change.added),
    removed: keep(change.removed),
    changed: keep(change.changed),
  };
}

/**
 * What the design does to the labels the console shows (ADR-0558), when the census reports the
 * `i18n` section's translations changed. For record types the diff reports as added, the sentence
 * names each one's Arabic name as the proposal's own schema projection carries it and counts the
 * labels it still lacks — a reviewer reading in English sees that the Arabic exists and what it says.
 * Otherwise it says only that labels change, which is true and is all the census can support.
 */
function describeLabels(
  diff: ManifestDiffViewLike,
  schema: ManifestViewLike | undefined,
  out: SummaryFact[],
): void {
  const index = diff.sectionChanges.findIndex(
    (c) => c.section === "i18n" && [...c.added, ...c.changed].includes("translations"),
  );
  if (index === -1) return;
  const source = [`diff.sectionChanges[${String(index)}]`];
  const added = new Set(diff.entitiesAdded);
  const named: string[] = [];
  let lacking = 0;
  schema?.entities.forEach((entity, ei) => {
    if (!added.has(entity.name)) return;
    source.push(`schema.entities[${String(ei)}]`);
    if (entity.arabicLabel !== undefined && entity.arabicLabel !== null)
      named.push(`${entity.name}: ${entity.arabicLabel}`);
    else lacking += 1;
    for (const field of entity.fields)
      if (field.arabicLabel === undefined || field.arabicLabel === null) lacking += 1;
  });
  const clause =
    named.length > 0
      ? `names the new record types in Arabic (${list(named)})` +
        (lacking > 0
          ? `; ${String(lacking)} of their labels ${lacking === 1 ? "has" : "have"} no Arabic and ${lacking === 1 ? "reads" : "read"} in English in the Arabic console`
          : "")
      : "changes the labels the console shows";
  out.push(fact("labels_changed", "follows", clause, source, ["i18n"]));
}

/**
 * The additions this summary grades as following while the view grades them breaking, found in the
 * diff rather than assumed: a destructive grant on a record type the diff reports as new (nobody
 * holds anything on a type that does not exist), and a `meta` change confined to its label keys.
 */
function lenientGradings(diff: ManifestDiffViewLike): string[] {
  const added = new Set(diff.entitiesAdded);
  const out: string[] = [];
  if (
    diff.permissionChanges.some(
      (c) => added.has(c.entity) && c.granted.length > 0 && isDestructiveOperation(c.operation),
    )
  ) {
    out.push("a change or delete permission on a new record type");
  }
  if (
    diff.sectionChanges.some(
      (c) =>
        c.section === "meta" &&
        c.mayWithhold &&
        [...c.added, ...c.removed, ...c.changed].every(isMetaLabel),
    )
  ) {
    out.push("a change to the system's own labels");
  }
  return out;
}

const HEADLINE_CLAUSES = 3;

function headlineOf(
  comparable: boolean,
  impact: DiffImpact,
  leads: readonly SummaryFact[],
  changes: readonly SummaryFact[],
  removesNothing: boolean,
  notCovered: number,
): string {
  if (!comparable) {
    return "This proposal could not be compared with what the tenant is served, so whether it adds or removes anything is not known.";
  }
  const ordered = [...leads, ...changes];
  if (ordered.length === 0 && notCovered === 0) {
    return impact === "none"
      ? "Changes nothing the comparison can see."
      : sentenceOf("changes only what is listed below");
  }
  const clauses = ordered.slice(0, HEADLINE_CLAUSES).map((f) => f.clause);
  const more = ordered.length - clauses.length;
  if (more > 0) clauses.push(`and ${String(more)} more ${plural(more, "change", "changes")}`);
  if (notCovered > 0)
    clauses.push(
      `${String(notCovered)} ${plural(notCovered, "change this summary does not describe", "changes this summary does not describe")}`,
    );
  if (removesNothing) clauses.push("removes nothing");
  return sentenceOf(clauses.join("; "));
}

/** The plain-language summary of one diff view. Pure; the same view always yields the same summary. */
export function summarizeDesignChanges(input: DesignChangeSummaryInput): DesignChangeSummary {
  const { diff } = input;
  const facts: SummaryFact[] = [];
  const unknown: NotCoveredItem[] = [];
  describeWarnings(diff, facts);
  describeEntities(diff, facts);
  describeNewEntities(diff, input.schema, input.classified, facts);
  describeFields(diff, facts, unknown);
  describePermissions(diff, facts);
  describeRelations(diff, facts, unknown);
  describeRoles(diff, facts);
  describeLifecycles(diff, facts);
  describeMeta(diff, facts);
  describeLabels(diff, input.schema, facts);

  const notCovered: NotCoveredItem[] = [...unknown];
  describeUncovered(diff, facts, notCovered);
  notCovered.sort((a, b) => Number(b.mayWithhold) - Number(a.mayWithhold));

  const leads = facts.filter((f) => f.weight === "leads");
  const changes = facts.filter((f) => f.weight === "follows");
  // The view's impact is the authority, and it is said either way. Where it says breaking and
  // nothing here leads, the reason is one of the two places this summary grades an addition more
  // leniently than the view does, named below from the diff itself; anything else becomes a lead
  // naming no cause, so the page never reads as harmless on a rating it cannot account for.
  let impactNote: string | null = null;
  if (diff.impact === "breaking" && leads.length === 0 && !notCovered.some((n) => n.mayWithhold)) {
    const lenient = lenientGradings(diff);
    if (lenient.length > 0) {
      impactNote = `The comparison rates this change as breaking because it counts ${list(lenient)} as able to withhold something; neither takes anything from anyone today.`;
    } else {
      leads.push(
        fact(
          "impact_unattributed",
          "leads",
          "the comparison rates this change as able to take something away, though none of the changes below is described here as a removal; read the detailed changes before approving",
          ["diff.impact"],
          [],
        ),
      );
    }
  }

  const labelsDescribed = facts.some((f) => f.kind === "labels_changed");
  const sectionRemoves = diff.sectionChanges.some(
    (c) => undescribedPart(c, labelsDescribed).removed.length > 0 || c.presence === "removed",
  );
  const removesNothing = diff.comparable && !facts.some((f) => f.removes) && !sectionRemoves;

  const risks: SummaryFact[] = (input.risk?.findings ?? []).map((finding, i) =>
    fact(
      "risk_finding",
      finding.level === "high" ? "leads" : "follows",
      clauseOf(finding.message),
      [`risk.findings[${String(i)}]`],
      [],
      false,
      sentenceOf(finding.message),
    ),
  );

  return {
    version: 1,
    headline: headlineOf(
      diff.comparable,
      diff.impact,
      leads,
      changes,
      removesNothing,
      notCovered.length,
    ),
    basis: BASELINE_SENTENCE[diff.baseline],
    impact: diff.impact,
    impactSentence: IMPACT_SENTENCE[diff.impact],
    impactNote,
    comparable: diff.comparable,
    leads,
    changes,
    risks,
    notCovered,
    removesNothing,
  };
}

/**
 * The reviewer's summary: the diff, the proposal's risk report and its schema. Risk findings are
 * addressed to the person approving ("confirm a HIPAA-grade agreement covers this tenant"), which is
 * why the tenant's own summary does not carry them.
 */
export function reviewerChangeSummary(
  diff: ManifestDiffViewLike,
  manifest: Record<string, unknown>,
): DesignChangeSummary {
  return summarizeDesignChanges({
    diff,
    risk: assessManifestRisk(manifest),
    schema: projectManifestView(manifest),
    ...optionalClassified(manifest),
  });
}

/** The tenant's summary in AI Studio: the diff and the proposal's schema. */
export function tenantChangeSummary(
  diff: ManifestDiffViewLike,
  manifest: Record<string, unknown>,
): DesignChangeSummary {
  return summarizeDesignChanges({
    diff,
    schema: projectManifestView(manifest),
    ...optionalClassified(manifest),
  });
}

function optionalClassified(manifest: Record<string, unknown>): {
  classified?: ClassifiedFieldsByEntity;
} {
  const classified = classifiedFieldsOf(manifest);
  return classified === undefined ? {} : { classified };
}
