import { z } from "zod";
import { FieldSchema, type DataClassification, type Field } from "./field.js";
import { IndexDefinitionSchema } from "./index-def.js";

const ENTITY_NAME_REGEX = /^[A-Z][A-Za-z0-9]*$/;

export const EntityNameSchema = z.string().min(1).regex(ENTITY_NAME_REGEX, {
  message: "entity name must be PascalCase starting with an uppercase letter",
});

/**
 * What a GDPR Article 17 erasure of one person does to a record of this entity (ADR-0615).
 *
 * `delete` removes the record. `anonymise` keeps it and replaces the listed fields: a field that is
 * not required becomes null, and a required text or email field takes a marker made from the record's
 * id (`erased-<12 hex>`, `erased-<12 hex>@erased.invalid`), which keeps a unique column unique.
 * `retain` keeps the record untouched and must name the legal obligation that keeps it (Art. 17(3)(b)).
 *
 * The declaration answers for records reached as the person's own — the record their identifier
 * matched, and the records owned by it over a cascade relation. A record that only *references* one of
 * those is about something else, and the erasure leaves it alone (the reference survives an
 * anonymised record, and a deleted one is decided by the relation's own `onDelete`).
 */
export const ENTITY_ERASURE_ACTIONS = ["delete", "anonymise", "retain"] as const;
export type EntityErasureAction = (typeof ENTITY_ERASURE_ACTIONS)[number];

/**
 * The obligations a `retain` or an `anonymise` may name: `@crossengin/tenant-lifecycle`'s
 * `RETENTION_OBLIGATIONS` without `none` (ADR-0615 added `pharmacovigilance_records` there — a
 * medicine's safety case is kept for the life of its authorisation and beyond, EU GVP Module VI, which
 * no tax or medical period describes). Restated rather than imported because `@crossengin/types`
 * depends on nothing in the workspace; a test in `apps/operate-server` holds the two lists equal.
 */
export const ERASURE_RETENTION_OBLIGATIONS = [
  "tax_records_7y",
  "medical_records_10y",
  "audit_logs_3y",
  "financial_transactions_7y",
  "anti_money_laundering_5y",
  "ksa_vat_einvoices_6y",
  "uae_tax_records_5y",
  "egy_tax_records_5y",
  "pharmacovigilance_records",
] as const;
export type ErasureRetentionObligation = (typeof ERASURE_RETENTION_OBLIGATIONS)[number];

export const EntityErasureSchema = z
  .object({
    action: z.enum(ENTITY_ERASURE_ACTIONS),
    /** One line on why: shown in the plan, written into the proof. Never a person's data. */
    reason: z.string().min(1).max(300),
    /** Why the record itself is kept: required for `retain`, optional for `anonymise`. */
    obligation: z.enum(ERASURE_RETENTION_OBLIGATIONS).optional(),
    /** The fields `anonymise` replaces; required for it and refused for the other two. */
    anonymiseFields: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export type EntityErasure = z.infer<typeof EntityErasureSchema>;

export const EntitySchema = z
  .object({
    name: EntityNameSchema,
    /** What a per-person erasure does to this entity's records (ADR-0615). */
    erasure: EntityErasureSchema.optional(),
    fields: z.array(FieldSchema).min(1),
    traits: z.array(z.string().min(1)).optional(),
    indexes: z.array(IndexDefinitionSchema).optional(),
    /** Functional department/module this entity belongs to (e.g. "Finance", "Human Resources"). UI grouping only. */
    module: z.string().min(1).optional(),
    /**
     * Declares that this entity deliberately replaces one of the same name inherited through
     * `meta.extends`. Resolution refuses an undeclared collision, so a pack cannot silently
     * destroy a parent's entity — and everything the parent hung off the replaced fields.
     */
    overrides: z.boolean().optional(),
  })
  .refine(
    (v) => {
      const names = v.fields.map((f) => f.name);
      return new Set(names).size === names.length;
    },
    { message: "entity: field names must be unique" },
  )
  .refine(
    (v) => {
      if (!v.indexes) return true;
      const fieldNames = new Set(v.fields.map((f) => f.name));
      return v.indexes.every((idx) => idx.fields.every((f) => fieldNames.has(f)));
    },
    { message: "entity: index fields must reference fields declared on the entity" },
  );

export type Entity = z.infer<typeof EntitySchema>;

export interface ClassifiedField {
  readonly field: string;
  readonly classification: DataClassification;
}

/**
 * Which of the given fields carry a classification.
 *
 * It takes a **field list and not an `Entity`**, and that is the whole point of the signature. An
 * entity's own `fields` are not the fields its served table has: a trait contributes more, which is
 * why `resolvedFields` exists and why `validateManifest`, the column plan, the DDL emitter and
 * `listConfigForEntity` all read it rather than `entity.fields`. An entity-shaped signature here
 * made the narrow answer the easy one — three readers took it, two of them failing *open* — while
 * five call sites worked around it by passing `{...entity, fields: [...resolved]}`, a fabricated
 * entity whose only purpose was to widen the aperture of a function that should never have narrowed
 * it. A field list cannot be called wrongly: the caller must say which fields it means, and
 * `resolvedClassifiedFields` in `@crossengin/kernel/ddl` is the one answer for "as the served table
 * has them".
 */
export function classifiedFields(fields: readonly Field[]): readonly ClassifiedField[] {
  const out: ClassifiedField[] = [];
  for (const f of fields) {
    if (f.classification !== undefined) {
      out.push({ field: f.name, classification: f.classification });
    }
  }
  return out;
}
