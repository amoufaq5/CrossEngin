import type { DataClassification, FieldType } from "@crossengin/types/meta-schema";
import { resolvedFields } from "../ddl/resolution.js";
import type { Manifest } from "./types.js";

/*
 * Which records are about a natural person, and which records are reachable from them (ADR-0488).
 *
 * Here rather than in the runtime that reads it, because two acts need the same answer: a GDPR
 * Article 15/20 export finds a data subject by these identifiers and walks these edges, and a
 * per-subject erasure (ADR-0379's missing capability) will have to find the same records — an
 * export and an erasure that disagree about which records concern a person would each be wrong
 * about the other's subject.
 */

/**
 * The field kinds a `dataSubject` marker may sit on: a value that names one person by equality.
 *
 * Deliberately not `reference` (a reference names another *record*, which is what the edges below
 * are for), `enum`, `boolean` or a date (none of them identifies anybody on its own — a date of birth
 * is personal data and not a key), and not `json`, `file` or an array, which no store compares by
 * equality.
 */
export const DATA_SUBJECT_IDENTIFIER_KINDS = ["text", "email", "phone", "uuid", "integer"] as const;
export type DataSubjectIdentifierKind = (typeof DATA_SUBJECT_IDENTIFIER_KINDS)[number];

/**
 * The classifications a `dataSubject` field must carry. A value that identifies a natural person is
 * personal data by definition (GDPR Art. 4(1)), so an identifier classified as anything else
 * contradicts itself — and the classification is what puts the identifier behind a sensitive-field
 * grant on every surface that serves it, the export included.
 */
export const DATA_SUBJECT_IDENTIFIER_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  "pii",
  "phi",
  "regulated",
]);

export function isDataSubjectIdentifierKind(type: FieldType): boolean {
  return (DATA_SUBJECT_IDENTIFIER_KINDS as readonly string[]).includes(type.kind);
}

export interface DataSubjectIdentifier {
  readonly entity: string;
  readonly field: string;
  readonly kind: FieldType["kind"];
}

/**
 * Every field marked `dataSubject`, over the fields the served table has — `resolvedFields`, so a
 * marker a trait contributes is an identifier too (ADR-0361's aperture rule).
 */
export function dataSubjectIdentifiers(manifest: Manifest): readonly DataSubjectIdentifier[] {
  const traits = manifest.traits ?? [];
  const out: DataSubjectIdentifier[] = [];
  for (const entity of manifest.entities ?? []) {
    for (const field of resolvedFields(entity, traits)) {
      if (field.dataSubject !== true) continue;
      out.push({ entity: entity.name, field: field.name, kind: field.type.kind });
    }
  }
  return out;
}

/**
 * How a record holding a reference stands to the record it references, for a subject's purposes.
 *
 * `owned` — the relation declares `onDelete: cascade`: the referencing record exists only as part of
 * the referenced one (an encounter is the patient's, an observation is the encounter's), so it is
 * the subject's data as much as the record it hangs from, and it is followed **transitively**.
 * `references` — any other reference: the record *mentions* the subject's record (a timesheet names
 * an employee, a project names its manager) and is about something else, so it is exported and
 * **not expanded further**. Read off `erp-core`'s reference graph, a second plain hop from an
 * `Employee` reaches every employee of a department the subject manages (`Department.manager_id`,
 * then `Employee.department_id`) and every task of a project they manage — other people's data and
 * nobody's subject — while one hop and the owned closure reach `Patient → Encounter → Observation`,
 * the case one plain hop alone misses.
 */
export const DATA_SUBJECT_EDGE_KINDS = ["owned", "references"] as const;
export type DataSubjectEdgeKind = (typeof DATA_SUBJECT_EDGE_KINDS)[number];

export interface DataSubjectEdge {
  readonly kind: DataSubjectEdgeKind;
  /** The entity whose records carry the reference. */
  readonly entity: string;
  /** The scalar `reference` field on {@link entity}. */
  readonly field: string;
  /** The entity the reference names. */
  readonly target: string;
}

/**
 * Every scalar reference field in the manifest, classified by whether a relation declares it owned.
 *
 * A cascade is read from either declaration shape: a `many_to_one` names the reference field itself,
 * and a `one_to_many` names the parent and the child entity, so every reference field on the child
 * that targets the parent is owned. An array of references is not an edge — no store filters one by
 * membership — and that is vacuous today: no pack declares an array of references to an entity a
 * `dataSubject` field sits on. A `many_to_many` link is not an edge either; zero are declared across
 * the seven packs, and the export says it did not follow one.
 */
export function dataSubjectEdges(manifest: Manifest): readonly DataSubjectEdge[] {
  const ownedField = new Set<string>();
  const ownedPair = new Set<string>();
  for (const rel of manifest.relations ?? []) {
    if (rel.kind === "many_to_many" || rel.onDelete !== "cascade") continue;
    if (rel.kind === "many_to_one") ownedField.add(`${rel.from}.${rel.field}->${rel.to}`);
    else ownedPair.add(`${rel.to}->${rel.from}`);
  }
  const traits = manifest.traits ?? [];
  const out: DataSubjectEdge[] = [];
  for (const entity of manifest.entities ?? []) {
    for (const field of resolvedFields(entity, traits)) {
      if (field.type.kind !== "reference") continue;
      const target = field.type.target;
      const owned =
        ownedField.has(`${entity.name}.${field.name}->${target}`) ||
        ownedPair.has(`${entity.name}->${target}`);
      out.push({
        kind: owned ? "owned" : "references",
        entity: entity.name,
        field: field.name,
        target,
      });
    }
  }
  return out;
}

/**
 * A `many_to_many` association between two entities (ADR-0621): the export and a person's erasure
 * follow it from the person's own records to the records they are linked to, exactly as they follow a
 * plain reference one hop. A linked record is about something else (a project a person is on, a group
 * they belong to), so it is listed and never expanded or erased; the link itself goes when the
 * person's record is deleted.
 */
export interface DataSubjectAssociation {
  readonly left: string;
  readonly right: string;
}

/** Every `many_to_many` relation, in declaration order, without duplicates. */
export function dataSubjectAssociations(manifest: Manifest): readonly DataSubjectAssociation[] {
  const out: DataSubjectAssociation[] = [];
  const seen = new Set<string>();
  for (const rel of manifest.relations ?? []) {
    if (rel.kind !== "many_to_many") continue;
    const key = `${rel.left}<->${rel.right}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ left: rel.left, right: rel.right });
  }
  return out;
}
