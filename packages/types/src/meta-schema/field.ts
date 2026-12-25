import { z } from "zod";
import { FieldTypeSchema } from "./field-types.js";

export const IndexHintSchema = z.union([
  z.boolean(),
  z.object({
    kind: z.enum(["btree", "gin", "gist"]),
  }),
]);

export type IndexHint = z.infer<typeof IndexHintSchema>;

export const UniqueHintSchema = z.union([
  z.boolean(),
  z.object({
    scope: z.array(z.string().min(1)).min(1),
  }),
]);

export type UniqueHint = z.infer<typeof UniqueHintSchema>;

export const ValidationRuleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("regex"),
    pattern: z.string().min(1),
    message: z.string().optional(),
  }),
  z.object({
    kind: z.literal("custom"),
    expression: z.string().min(1),
    message: z.string().optional(),
  }),
]);

export type ValidationRule = z.infer<typeof ValidationRuleSchema>;

export const SEQUENCE_RESET_PERIODS = ["never", "yearly", "monthly", "daily"] as const;
export type SequenceResetPeriod = (typeof SEQUENCE_RESET_PERIODS)[number];

export const DefaultValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("literal"),
    value: z.unknown(),
  }),
  z.object({
    kind: z.literal("expression"),
    expression: z.string().min(1),
  }),
  z.object({
    kind: z.literal("sequence"),
    sequence: z.string().min(1),
    format: z.string().min(1).optional(),
    resetPeriod: z.enum(SEQUENCE_RESET_PERIODS).optional(),
    start: z.number().int().min(0).optional(),
  }),
]);

export type DefaultValue = z.infer<typeof DefaultValueSchema>;

export type SequenceDefault = Extract<DefaultValue, { kind: "sequence" }>;

export const DATA_CLASSIFICATIONS = [
  "public",
  "internal",
  "commercial_sensitive",
  "pii",
  "phi",
  "regulated",
] as const;
export type DataClassification = (typeof DATA_CLASSIFICATIONS)[number];

export const DataClassificationSchema = z.enum(DATA_CLASSIFICATIONS);

export const SENSITIVE_DATA_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  "commercial_sensitive",
  "pii",
  "phi",
  "regulated",
]);

export const AUDIT_REQUIRED_DATA_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  "phi",
  "regulated",
]);

export const ENCRYPT_AT_REST_DATA_CLASSIFICATIONS: ReadonlySet<DataClassification> = new Set([
  "phi",
  "regulated",
]);

export function isSensitiveDataClass(c: DataClassification): boolean {
  return SENSITIVE_DATA_CLASSIFICATIONS.has(c);
}

export function requiresAuditTrail(c: DataClassification): boolean {
  return AUDIT_REQUIRED_DATA_CLASSIFICATIONS.has(c);
}

export function requiresEncryptionAtRest(c: DataClassification): boolean {
  return ENCRYPT_AT_REST_DATA_CLASSIFICATIONS.has(c);
}

const FIELD_NAME_REGEX = /^[a-z][a-z0-9_]*$/;

export const FieldSchema = z.object({
  name: z.string().min(1).regex(FIELD_NAME_REGEX, {
    message: "field name must be snake_case starting with a lowercase letter",
  }),
  type: FieldTypeSchema,
  required: z.boolean().optional(),
  default: DefaultValueSchema.optional(),
  indexed: IndexHintSchema.optional(),
  unique: UniqueHintSchema.optional(),
  validations: z.array(ValidationRuleSchema).optional(),
  classification: DataClassificationSchema.optional(),
  /**
   * This field's value identifies the natural person the record is about (ADR-0488): the key a
   * GDPR Article 15/20 export finds a data subject by, and the key a per-subject erasure will find
   * one by. Absent is *not an identifier*. A field mentioning a person a record is not about (an
   * order's customer email, an owner reference) is deliberately not one — that record is reached
   * through its reference to the subject's own record instead.
   */
  dataSubject: z.boolean().optional(),
  /**
   * What a per-person erasure does to this field when the record it references is one of the
   * person's records and is deleted or anonymised (ADR-0621). `clear` sets the reference to null, so a
   * record that is about something else (an activity, a note) stops pointing at the erased person.
   * Only on an optional `reference` field; absent leaves the reference as the relation decides.
   */
  erasure: z.literal("clear").optional(),
});

export type Field = z.infer<typeof FieldSchema>;

export function fieldClassification(field: Field): DataClassification | undefined {
  return field.classification;
}

export function isFieldSensitive(field: Field): boolean {
  return field.classification !== undefined && isSensitiveDataClass(field.classification);
}
