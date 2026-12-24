"use client";

import { useEffect, useState } from "react";

import { codeLabel, currentLocale } from "@/lib/i18n";
import { ApiError, requestFailureSentence } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type UiInputType =
  | "text"
  | "textarea"
  | "email"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  /** A time of day (ADR-0598). */
  | "time"
  | "select"
  | "reference"
  /** The id of an uploaded file (ADR-0487); rendered as an upload control (ADR-0584). */
  | "file";

export interface UiFieldSchema {
  readonly name: string;
  readonly label: string;
  readonly input: UiInputType;
  readonly required: boolean;
  readonly enumValues?: readonly string[];
  /** What to show for each enum value, in the schema's language; the raw value is what is sent. */
  readonly enumLabels?: Readonly<Record<string, string>>;
  readonly referenceTarget?: string;
  readonly classification?: string;
  readonly unique?: boolean;
  readonly readOnly?: boolean;
  /** The server auto-fills this on create — a required-but-defaulted field needs no client input. */
  readonly defaulted?: boolean;
  /**
   * Present iff the field is a `decimal`. Its value travels as a canonical decimal **string**:
   * the control is still numeric, but the draft text must be posted verbatim — `Number()` here
   * would discard precision the server kept (more than half the shipped catalog's decimal fields
   * declare more digits than a double holds).
   */
  readonly decimal?: {
    readonly precision: number;
    readonly scale: number;
    /**
     * Present on a money field (ADR-0528): `transaction` is in the record's own `currency` (or its
     * document's), `functional` in the tenant's functional currency. The server's marker, so the
     * console no longer guesses money from a field's name.
     */
    readonly money?: "transaction" | "functional";
  };
}

/** Whether a form may hand this field's draft text to `Number()` before posting it. */
export function postsAsNumber(field: UiFieldSchema): boolean {
  return field.input === "number" && field.decimal === undefined;
}

export interface UiTransitionSchema {
  readonly name: string;
  readonly label: string;
  readonly operationId: string;
  readonly stateField: string;
  readonly from: readonly string[];
  readonly to: string;
  readonly roles: readonly string[];
}

export interface UiEntityAccess {
  readonly list: readonly string[];
  readonly read: readonly string[];
  readonly create: readonly string[];
  readonly update: readonly string[];
  readonly delete: readonly string[];
}

export interface UiEntitySchema {
  readonly name: string;
  readonly slug: string;
  /** The pre-ADR-0546 spelling still served as an alias (`currencys`); never used to build a link. */
  readonly legacySlug?: string;
  readonly label: string;
  readonly singular: string;
  /** The department's code — grouped and ordered on, never shown. */
  readonly module: string;
  /** The department's name in the schema's language. Absent from a server a build behind. */
  readonly moduleLabel?: string;
  readonly access: UiEntityAccess;
  readonly fields: readonly UiFieldSchema[];
  readonly listColumns: readonly string[];
  readonly sortableFields: readonly string[];
  readonly filterableFields: readonly string[];
  readonly searchableFields: readonly string[];
  readonly stateField: string | null;
  readonly transitions: readonly UiTransitionSchema[];
  readonly operationIds: Record<"list" | "read" | "create" | "update" | "delete", string>;
  readonly associations?: readonly UiAssociationSchema[];
  /** Kanban boards over the entity's lifecycle (ADR-0565). Absent from a server a build behind. */
  readonly boards?: readonly UiBoardSchema[];
}

/** Mirrors `UiBoardSchema` in `@crossengin/operate-runtime` (ADR-0565). */
export interface UiBoardSchema {
  readonly key: string;
  readonly label: string;
  readonly stateField: string;
  readonly columns: readonly { readonly state: string; readonly label: string }[];
  readonly cardFields: readonly string[];
  readonly transitions: readonly string[];
}

/** A many-to-many association owned by an entity — the related entity + its resource slug. */
export interface UiAssociationSchema {
  readonly relatedEntity: string;
  readonly relatedSlug: string;
  readonly relatedLabel: string;
}

export interface UiRoleSchema {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
}

/**
 * Mirrors `UiViewer` in `@crossengin/operate-runtime`, and nothing compares the two.
 *
 * This app declares **no** `@crossengin/*` dependency — the only two files that mention one do so
 * in a comment — so it cannot import the real interface and the mirror cannot be fenced by a type.
 * Every field here is optional-or-nullable for that reason: a server a build behind simply sends
 * fewer keys, and the fallbacks below are what this app rendered before they existed.
 */
export interface UiViewer {
  readonly primaryRole: string;
  readonly roles: readonly string[];
  /** The signed-in person's user id, or `null` when the credential names no person (an api-key). */
  readonly userId?: string | null;
  readonly principalKind?: string | null;
  /** Absent when nothing resolved an identity; `null` when the row carries no name. */
  readonly displayName?: string | null;
  readonly email?: string;
}

/** What to call the viewer: their name, else their email, else `null` — never a role. */
export function viewerName(schema: UiSchema | null): string | null {
  const v = schema?.viewer;
  if (v === undefined) return null;
  // The name may be absent (nothing resolved it) or null (the row has none); the email is present
  // only when something resolved the row, and `meta.users.email` is NOT NULL, so it is the honest
  // second choice. Falling back to the role is what this app used to do and is the thing being
  // fixed — a role is not a person.
  return v.displayName ?? v.email ?? null;
}

/**
 * What the chrome calls the viewer: the person when the server resolved one, else the role they
 * signed in with — still the right answer for a machine credential and for a deployment with no user
 * directory. `null` only when the schema carries no viewer. The one spelling of that fallback, because
 * the shell bar and the sidebar each spelled it once and only one of them was updated for ADR-0396.
 */
export function viewerLabel(schema: UiSchema | null): string | null {
  const v = schema?.viewer;
  if (v === undefined) return null;
  return viewerName(schema) ?? roleLabel(schema, v.primaryRole);
}

/** Whether a person is signed in, as opposed to a machine credential. */
export function viewerIsPerson(schema: UiSchema | null): boolean {
  return typeof schema?.viewer?.userId === "string";
}

export interface UiFormatting {
  readonly currency?: string;
  readonly locale?: string;
  readonly dateFormat?: string;
  readonly numberFormat?: string;
  readonly weekStartDay?: number;
}

export interface UiSchema {
  /** The language the server's labels are in; absent from a server a build behind (English). */
  readonly locale?: string;
  readonly labelLocales?: readonly string[];
  readonly entities: readonly UiEntitySchema[];
  readonly roles: readonly UiRoleSchema[];
  readonly generatedAt: string;
  readonly viewer?: UiViewer;
  readonly formatting?: UiFormatting;
  readonly features?: Readonly<Record<string, boolean>>;
  /** Every ISO 4217 currency's minor unit, from the server (ADR-0528); absent from an older server. */
  readonly currencyMinorUnits?: Readonly<Record<string, number>>;
}

let cache: UiSchema | null = null;
let inflight: Promise<UiSchema> | null = null;

/** Module-level mirror of the tenant's formatting, so pure formatters can read it. */
let activeFormatting: UiFormatting = {};
/** Module-level mirror of the server's ISO 4217 minor units, so pure formatters can read it. */
let activeMinorUnits: Readonly<Record<string, number>> | null = null;

export function getActiveFormatting(): UiFormatting {
  return activeFormatting;
}

/** The server's ISO 4217 minor units, or null before the schema has loaded or from an older server. */
export function getActiveMinorUnits(): Readonly<Record<string, number>> | null {
  return activeMinorUnits;
}

export async function fetchSchema(): Promise<UiSchema> {
  if (cache !== null) return cache;
  if (inflight !== null) return inflight;
  inflight = (async () => {
    // The labels in the page's language: the server picks the closest bundle the manifest carries
    // and says which in `locale`, so a pack with no Arabic answers in English rather than refusing.
    const res = await fetch(`/api/v1/meta/schema?locale=${encodeURIComponent(currentLocale())}`, {
      headers: { accept: "application/json" },
    });
    // This module's only request, and the one the whole app waits on — so a 401 here is the
    // first thing an expired session hits, and the redirect has to start from here too.
    handleUnauthorized(res);
    if (!res.ok) {
      const body = await res.text().catch(() => res.statusText);
      throw new ApiError(res.status, body, `schema ${res.status}: ${body}`);
    }
    const schema = (await res.json()) as UiSchema;
    cache = schema;
    activeFormatting = schema.formatting ?? {};
    activeMinorUnits = schema.currencyMinorUnits ?? null;
    return schema;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

export interface SchemaState {
  readonly schema: UiSchema | null;
  readonly loading: boolean;
  /** Already a sentence (`requestFailureSentence`), so a reader renders it rather than diagnosing it. */
  readonly error: string | null;
}

export function useSchema(): SchemaState {
  const [schema, setSchema] = useState<UiSchema | null>(cache);
  const [loading, setLoading] = useState(cache === null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cache !== null) {
      setSchema(cache);
      setLoading(false);
      return;
    }
    let alive = true;
    fetchSchema()
      .then((s) => {
        if (alive) {
          setSchema(s);
          setLoading(false);
        }
      })
      .catch((e: unknown) => {
        if (alive) {
          setError(requestFailureSentence(e));
          setLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  return { schema, loading, error };
}

/**
 * The entity a slug names. The old spelling (`/e/currencys`, ADR-0546) still finds its entity, so a
 * bookmark made before the correction keeps working; every link this app builds uses `slug`.
 */
export function entityBySlug(schema: UiSchema | null, slug: string): UiEntitySchema | undefined {
  return (
    schema?.entities.find((e) => e.slug === slug) ??
    schema?.entities.find((e) => e.legacySlug === slug)
  );
}

export function entityByName(schema: UiSchema | null, name: string): UiEntitySchema | undefined {
  return schema?.entities.find((e) => e.name === name);
}

/** A reference field's value points at another entity; resolve its slug for deep links. */
export function slugForEntityName(schema: UiSchema | null, name: string): string | undefined {
  return entityByName(schema, name)?.slug;
}

/** A child entity that references `targetName` through one of its reference fields. */
export interface ReverseReference {
  readonly entity: UiEntitySchema;
  readonly field: UiFieldSchema;
}

/**
 * The reverse relations of an entity: every other entity that carries a reference field pointing at
 * `targetName` (its children). Derived purely from the UI schema's reference fields, so the detail
 * view can render "related records" — the rows whose `<field>` equals this record's id — without any
 * extra schema. Restricted to entities the viewer may list, and to fields the server exposes as
 * filterable (so the `?<field>=<id>` query actually narrows).
 */
export function reverseReferences(
  schema: UiSchema | null,
  targetName: string,
): readonly ReverseReference[] {
  if (schema === null) return [];
  const out: ReverseReference[] = [];
  for (const entity of schema.entities) {
    if (!canAccess(schema, entity, "list")) continue;
    for (const field of entity.fields) {
      if (
        field.input === "reference" &&
        field.referenceTarget === targetName &&
        entity.filterableFields.includes(field.name)
      ) {
        out.push({ entity, field });
      }
    }
  }
  return out;
}

/**
 * Preferred department display order; anything else sorts after, alphabetically. These are the
 * manifest's `module` codes compared against `UiEntitySchema.module`, not text a person reads — the
 * shown name is the server's `moduleLabel`.
 */
// i18n-exempt: module codes compared with entity.module, never displayed
export const DEPARTMENT_ORDER: readonly string[] = [
  "Sales & CRM",
  "Finance",
  "Accounting & GL",
  "Procurement",
  "Supply Chain & Inventory",
  "Manufacturing",
  "Projects & Services",
  "Assets & Maintenance",
  "Pricing & Tax",
  "Human Resources",
  "Clinical",
  "General",
];

// ---- Role-based access -------------------------------------------------------

export type AccessOp = "list" | "read" | "create" | "update" | "delete";

/** The roles the current viewer holds; empty when unauthenticated (dev fallback → show all). */
export function viewerRoles(schema: UiSchema | null): readonly string[] {
  return schema?.viewer?.roles ?? [];
}

function intersects(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.includes(x));
}

/** Can the viewer perform `op` on this entity? With no viewer (dev mode), everything is visible. */
export function canAccess(
  schema: UiSchema | null,
  entity: UiEntitySchema,
  op: AccessOp = "read",
): boolean {
  const roles = viewerRoles(schema);
  if (roles.length === 0) return true;
  return intersects(roles, entity.access[op]);
}

/** Entities the viewer may at least read, preserving schema order. */
export function accessibleEntities(schema: UiSchema | null): readonly UiEntitySchema[] {
  if (schema === null) return [];
  return schema.entities.filter(
    (e) => canAccess(schema, e, "read") || canAccess(schema, e, "list"),
  );
}

/** Lifecycle transitions the viewer's role may fire, across all readable entities. */
export interface ViewerAction {
  readonly entity: UiEntitySchema;
  readonly transition: UiTransitionSchema;
}

export function viewerActions(schema: UiSchema | null): readonly ViewerAction[] {
  const roles = viewerRoles(schema);
  const out: ViewerAction[] = [];
  for (const e of accessibleEntities(schema)) {
    for (const t of e.transitions) {
      if (roles.length === 0 || intersects(roles, t.roles)) out.push({ entity: e, transition: t });
    }
  }
  return out;
}

/** A feature flag's state, defaulting to `fallback` when the tenant hasn't set it. */
export function featureEnabled(schema: UiSchema | null, key: string, fallback = true): boolean {
  const v = schema?.features?.[key];
  return v === undefined ? fallback : v;
}

export interface FieldValidationError {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

/**
 * Extracts per-field validation errors from a thrown API error whose message is
 * `422: {"error":"validation_failed","fields":[…]}` (as api.ts formats non-ok responses).
 * Returns null for any other error so the caller falls back to the raw message.
 */
export function parseValidationErrors(errMessage: string): readonly FieldValidationError[] | null {
  if (!errMessage.startsWith("422")) return null;
  const idx = errMessage.indexOf(":");
  if (idx === -1) return null;
  try {
    const body = JSON.parse(errMessage.slice(idx + 1).trim()) as {
      error?: string;
      fields?: FieldValidationError[];
    };
    return body.error === "validation_failed" && Array.isArray(body.fields) ? body.fields : null;
  } catch {
    return null;
  }
}

/** Collapses field errors into a field→message map (first error per field wins) for inline display. */
export function fieldErrorMap(errors: readonly FieldValidationError[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const e of errors) if (m[e.field] === undefined) m[e.field] = e.message;
  return m;
}

export function roleLabel(schema: UiSchema | null, name: string): string {
  const r = schema?.roles.find((x) => x.name === name);
  return r?.label ?? name.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** An entity the viewer can advance, plus the states from which they can act. */
export interface InboxEntitySpec {
  readonly entity: UiEntitySchema;
  readonly transitions: readonly UiTransitionSchema[];
  readonly fromStates: readonly string[];
}

/** Entities with at least one lifecycle transition the viewer's role may fire. */
export function inboxEntitySpecs(schema: UiSchema | null): readonly InboxEntitySpec[] {
  // No role filter here: `viewerActions` already keeps only the transitions the viewer's roles may
  // fire. A `roles` binding this function computed and never read (ADR-0478, found by
  // `noUnusedLocals`) read as a second filter that was not there.
  const byEntity = new Map<string, { entity: UiEntitySchema; transitions: UiTransitionSchema[] }>();
  for (const { entity, transition } of viewerActions(schema)) {
    if (entity.stateField === null) continue;
    const slot = byEntity.get(entity.name) ?? { entity, transitions: [] };
    slot.transitions.push(transition);
    byEntity.set(entity.name, slot);
  }
  return [...byEntity.values()].map(({ entity, transitions }) => ({
    entity,
    transitions,
    fromStates: [...new Set(transitions.flatMap((t) => [...t.from]))],
  }));
}

/** Transitions the viewer may fire on a record currently in `state`. */
export function actionsForState(
  spec: InboxEntitySpec,
  state: string,
): readonly UiTransitionSchema[] {
  return spec.transitions.filter((t) => t.from.includes(state));
}

/** Best human label for a record: a name/number/code/title, falling back to id. */
export function recordLabel(entity: UiEntitySchema, record: Record<string, unknown>): string {
  const prefer = ["name", "title", `${entity.name.toLowerCase()}_number`];
  for (const key of prefer) {
    const v = record[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  for (const f of entity.fields) {
    if (/(_number$|^code$|_code$|^sku$|^title$|^name$)/.test(f.name)) {
      const v = record[f.name];
      if (typeof v === "string" && v.length > 0) return v;
    }
  }
  return String(record["id"] ?? "—");
}

export interface DepartmentGroup {
  readonly module: string;
  /** The department's name to show. */
  readonly label: string;
  readonly entities: readonly UiEntitySchema[];
}

/** Groups entities by their `module`, ordered by DEPARTMENT_ORDER then alphabetically. */
export function groupByModule(entities: readonly UiEntitySchema[]): readonly DepartmentGroup[] {
  const byModule = new Map<string, UiEntitySchema[]>();
  for (const e of entities) {
    const list = byModule.get(e.module) ?? [];
    list.push(e);
    byModule.set(e.module, list);
  }
  const rank = (m: string): number => {
    const i = DEPARTMENT_ORDER.indexOf(m);
    return i === -1 ? DEPARTMENT_ORDER.length : i;
  };
  return [...byModule.entries()]
    .map(([module, list]) => ({
      module,
      label: list[0]?.moduleLabel ?? module,
      entities: [...list].sort((a, b) => a.label.localeCompare(b.label, currentLocale())),
    }))
    .sort((a, b) => rank(a.module) - rank(b.module) || a.module.localeCompare(b.module));
}

/**
 * What to show for a field's value: the server's label for an enum value (in the page's language),
 * else the value itself. Only an enum carries labels; every other value is data and shown as it is.
 */
export function enumLabel(field: UiFieldSchema | undefined, value: string): string {
  return field?.enumLabels?.[value] ?? (field?.enumValues !== undefined ? codeLabel(value) : value);
}

/** The label for a record's lifecycle state, from its entity's state field. */
export function stateLabel(entity: UiEntitySchema, value: string): string {
  const field =
    entity.stateField === null
      ? undefined
      : entity.fields.find((f) => f.name === entity.stateField);
  return enumLabel(field, value);
}
