import { principalUserId, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  entityLabelKey,
  entityPluralWords,
  entitySingularKey,
  entityWords,
  fieldLabelKeys,
  manifestLabel,
  manifestLabelLocales,
  moduleLabelKey,
  pickManifestLocale,
  roleDescriptionKey,
  titleCaseIdentifier,
  transitionLabelKeys,
  valueLabelKeys,
  type Manifest,
} from "@crossengin/kernel/manifest";
import type { Entity, Field } from "@crossengin/types/meta-schema";

import { listConfigForEntity, listViewVisibleColumns } from "./list-query.js";
import { manifestAssociationRoutes } from "./association.js";
import type { SettingsStore, TenantSettings } from "./settings.js";
import { entityCamel, resourceSlug } from "./slugs.js";
import { slugAliasMap } from "./operations.js";
import { SERVER_OWNED_ADMITTED, type WriteSurface } from "./write-surface.js";
import { ISO_4217_MINOR_UNITS } from "./currency-minor-units.js";

const CURRENCY_MINOR_UNITS_RECORD: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(ISO_4217_MINOR_UNITS),
);

export type UiInputType =
  | "text"
  | "textarea"
  | "email"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  /** A time of day, in the wire's `HH:mm:ss` spelling (ADR-0598); was offered as plain text before. */
  | "time"
  | "select"
  | "reference"
  /**
   * A `file` field (ADR-0584): its value is the id of an uploaded file (ADR-0487), so a client
   * offers an upload control rather than a text box. An `array` of files stays `text`: no control
   * here edits a list of uploads.
   */
  | "file";

export interface UiFieldSchema {
  readonly name: string;
  readonly label: string;
  readonly input: UiInputType;
  readonly required: boolean;
  readonly enumValues?: readonly string[];
  /**
   * What to show for each enum value, in the schema's `locale`. Derived English (`net_30` →
   * `Net 30`) unless the manifest's `i18n` bundle says otherwise. A client shows these and keeps the
   * raw values for what it sends and compares.
   */
  readonly enumLabels?: Readonly<Record<string, string>>;
  readonly referenceTarget?: string;
  readonly classification?: string;
  readonly unique?: boolean;
  readonly readOnly?: boolean;
  /** The server fills this field on create when absent (a default) — so a client form need not
   * demand it even if it is `required`. */
  readonly defaulted?: boolean;
  /**
   * A `decimal` field's declaration. Its presence is how a client knows the field travels as a
   * **canonical decimal string** rather than a JSON number: `input` stays `"number"` because the
   * right control is still a numeric one (and `scale` gives it a `step`), but a form that coerces
   * with `Number()` before posting would throw away the precision the wire type exists to keep.
   */
  readonly decimal?: {
    readonly precision: number;
    readonly scale: number;
    /**
     * Present on a money field (ADR-0528): which currency its value is in — the record's own
     * `currency` (or, on a line, its document's) or the tenant's functional one. A client formats
     * it to that currency's minor unit from `UiSchema.currencyMinorUnits`, not to `scale`, which is
     * the three decimals every money column is stored at.
     */
    readonly money?: "transaction" | "functional";
  };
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
  /**
   * The pre-ADR-0546 spelling of `slug`, present only when this entity is also served there as a
   * deprecated alias. A client builds every link from `slug`; this lets a bookmark or a stored link
   * in the old spelling still resolve to the entity it named.
   */
  readonly legacySlug?: string;
  readonly label: string;
  readonly singular: string;
  /** Functional department this entity belongs to (UI grouping) — a code, compared and sorted on. */
  readonly module: string;
  /** The department's name in the schema's `locale`, for display. */
  readonly moduleLabel: string;
  /** Roles permitted per operation (drives role-based navigation + dashboards). */
  readonly access: UiEntityAccess;
  readonly fields: readonly UiFieldSchema[];
  readonly listColumns: readonly string[];
  readonly sortableFields: readonly string[];
  readonly filterableFields: readonly string[];
  /** Text-like fields the `?q` free-text search matches against (server-side). */
  readonly searchableFields: readonly string[];
  readonly stateField: string | null;
  readonly transitions: readonly UiTransitionSchema[];
  readonly operationIds: {
    readonly list: string;
    readonly read: string;
    readonly create: string;
    readonly update: string;
    readonly delete: string;
  };
  /** Many-to-many associations owned by this entity — the related entity + its resource slug. */
  readonly associations: readonly UiAssociationSchema[];
  /**
   * The entity's kanban boards (ADR-0565): every `kanban` view the manifest declares for it whose
   * state field is the entity's lifecycle state field. Optional only for hand-built schemas; a
   * server always sends it, `[]` when the manifest declares none.
   */
  readonly boards?: readonly UiBoardSchema[];
}

/**
 * A kanban board over an entity's lifecycle (ADR-0565). Columns are the view's states in the view's
 * order; a card moves by running a lifecycle transition, and only those named in `transitions` are
 * offered — the view's `allowedTransitions`, or every transition of the lifecycle when it names none.
 * Whether the person may run one is still the transition's own grant, decided by the server.
 */
export interface UiBoardSchema {
  /** The view's key in `manifest.views`, which is how a client links to the board. */
  readonly key: string;
  readonly label: string;
  readonly stateField: string;
  readonly columns: readonly { readonly state: string; readonly label: string }[];
  readonly cardFields: readonly string[];
  readonly transitions: readonly string[];
}

/** A `many_to_many` association surfaced on the entity's detail view (`/v1/<slug>/{id}/<relatedSlug>`). */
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

export interface UiViewer {
  readonly primaryRole: string;
  readonly roles: readonly string[];
  /**
   * The signed-in person's `meta.users` id, or `null` when this credential names no person.
   *
   * `null` is a **claim** and not an absence: it is always knowable from the principal alone, with
   * no store read, so a client can rely on it. An api-key is a `service_account` sharing one
   * placeholder principal id across the whole deployment, so emitting that id would hand every
   * service credential the same "identity" — which is why this goes through `principalUserId`
   * rather than reading `principalId` directly.
   */
  readonly userId: string | null;
  /** Which kind of credential is being served, so a client can say *you are an api-key, not a person*. */
  readonly principalKind: PrincipalKind | null;
  /**
   * The person's name and email, **absent** when nothing resolved them — either because the
   * deployment wired no identity resolver (`--store memory` has no user store at all) or because
   * no row answered for this id. Absent and `null` are kept apart deliberately: `displayName` is
   * nullable in `meta.users`, so `null` means *the row carries no name*, while the key being
   * missing means *nobody looked*. A client with neither falls back to the role, which is what it
   * showed before these fields existed.
   */
  readonly displayName?: string | null;
  readonly email?: string;
}

/** The principal kinds a viewer can be served for, as the gateway resolves them. */
export type PrincipalKind = ResolvedPrincipal["principalKind"];

/** A person's own identity, as a UI needs it. `email` is NOT NULL in `meta.users`; the name is not. */
export interface UiUserIdentity {
  readonly displayName: string | null;
  readonly email: string;
}

/**
 * Resolves the signed-in person's own name and email.
 *
 * A seam rather than a store call, for the reason `settingsStore` is one on the same interface:
 * `@crossengin/operate-runtime` has **no** Postgres dependency, so the read is forced to live in
 * the app. Optional on `UiSchemaContext` following that same precedent — ADR-0338's
 * required-ness rule is for a default that *cannot be correct*, and here an absent resolver is a
 * coherent deployment (no user store), with the only cost being a name the client cannot show.
 *
 * Called **only** for a non-null `UiViewer.userId`, so it is never asked about a placeholder.
 */
export type UiUserIdentityResolver = (userId: string) => Promise<UiUserIdentity | null>;

/** Tenant display preferences safe to share with every authenticated caller. */
export interface UiFormatting {
  readonly currency?: string;
  readonly locale?: string;
  readonly dateFormat?: string;
  readonly numberFormat?: string;
  readonly weekStartDay?: number;
}

export interface UiSchema {
  /**
   * The language every label in this schema is in: the locale asked for (`?locale=`) when the
   * manifest carries labels for it, else the manifest's default. A client compares it with what it
   * asked for rather than assuming.
   */
  readonly locale: string;
  /** The locales this manifest carries labels for (its `i18n` bundle's keys); empty when it has none. */
  readonly labelLocales: readonly string[];
  readonly entities: readonly UiEntitySchema[];
  readonly roles: readonly UiRoleSchema[];
  readonly generatedAt: string;
  readonly viewer?: UiViewer;
  readonly formatting?: UiFormatting;
  readonly features?: Readonly<Record<string, boolean>>;
  /**
   * Every ISO 4217 currency's minor unit (ADR-0528), the server's own table — so a client shows a
   * KWD amount to three places and a JPY one to none from the same answer the ledger rounds to,
   * rather than from a second copy of the table. A code it does not list is shown to two.
   */
  readonly currencyMinorUnits: Readonly<Record<string, number>>;
}

const titleCase = titleCaseIdentifier;
const pluralLabel = entityPluralWords;

function uiInput(field: Field): UiInputType {
  const k = field.type.kind;
  switch (k) {
    case "long_text":
      return "textarea";
    case "email":
      return "email";
    case "integer":
    case "decimal":
      return "number";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "time":
      return "time";
    case "enum":
      return "select";
    case "reference":
      return "reference";
    case "file":
      return "file";
    default:
      return "text";
  }
}

/** Whether the create path fills this field when the client omits it (default → no client input needed). */
function isServerDefaulted(field: Field): boolean {
  return (
    field.default !== undefined ||
    field.name === "currency" ||
    field.type.kind === "currency_amount"
  );
}

/** A field neither a create nor an update may name — what a form should not offer as an input. */
function clientMayNotWrite(surface: WriteSurface | undefined, field: string): boolean {
  const reason = surface?.serverOwned.get(field);
  return (
    reason !== undefined &&
    !SERVER_OWNED_ADMITTED[reason].create &&
    !SERVER_OWNED_ADMITTED[reason].update
  );
}

function uiField(field: Field): UiFieldSchema {
  const base: UiFieldSchema = {
    name: field.name,
    label: titleCase(field.name),
    input: uiInput(field),
    required: field.required === true,
    ...(field.classification !== undefined ? { classification: field.classification } : {}),
    ...(field.unique !== undefined && field.unique !== false ? { unique: true } : {}),
    // A sequence-defaulted field is server-generated; surface it read-only.
    ...(field.default?.kind === "sequence" ? { readOnly: true } : {}),
    // The server auto-fills this on create (a literal/sequence default, or a settings-driven
    // currency default), so a client form needn't demand it even when required.
    ...(isServerDefaulted(field) ? { defaulted: true } : {}),
  };
  if (field.type.kind === "enum") {
    return {
      ...base,
      enumValues: [...field.type.values],
      enumLabels: Object.fromEntries(field.type.values.map((v) => [v, titleCase(v)])),
    };
  }
  if (field.type.kind === "reference") {
    return { ...base, referenceTarget: field.type.target };
  }
  if (field.type.kind === "decimal") {
    const money = field.type.money;
    return {
      ...base,
      decimal: {
        precision: field.type.precision,
        scale: field.type.scale,
        ...(money !== undefined ? { money } : {}),
      },
    };
  }
  return base;
}

function pickListColumns(entity: Entity, configColumns: readonly string[]): readonly string[] {
  if (configColumns.length > 0) return configColumns.slice(0, 7);
  const names = entity.fields.map((f) => f.name);
  const preferred = names.filter((n) =>
    /(_number$|^name$|^code$|_code$|^title$|^sku$|status|state|stage|total|amount|^email$|_date$|_id$)/.test(
      n,
    ),
  );
  const chosen = (preferred.length > 0 ? preferred : names).slice(0, 6);
  return chosen.length > 0 ? chosen : names.slice(0, 6);
}

function rolesFor(grant: { roles?: readonly string[] } | undefined): readonly string[] {
  return grant?.roles ? [...grant.roles] : [];
}

function accessFor(manifest: Manifest, entityName: string): UiEntityAccess {
  const perms = (manifest.permissions ?? {})[entityName];
  return {
    list: rolesFor(perms?.list),
    read: rolesFor(perms?.read),
    create: rolesFor(perms?.create),
    update: rolesFor(perms?.update),
    delete: rolesFor(perms?.delete),
  };
}

function transitionsFor(
  manifest: Manifest,
  entityName: string,
): {
  stateField: string | null;
  transitions: UiTransitionSchema[];
} {
  const perms = (manifest.permissions ?? {})[entityName];
  const transitions: UiTransitionSchema[] = [];
  let stateField: string | null = null;
  for (const wf of Object.values(manifest.workflows ?? {})) {
    if (wf.kind !== "entityLifecycle" || wf.entity !== entityName) continue;
    stateField = wf.stateField;
    for (const t of wf.transitions) {
      transitions.push({
        name: t.name,
        label: titleCase(t.name),
        operationId: `${entityCamel(entityName)}.${t.name}`,
        stateField: wf.stateField,
        from: Array.isArray(t.from) ? [...t.from] : [t.from],
        to: t.to,
        roles: rolesFor(perms?.transitions?.[t.name]),
      });
    }
  }
  return { stateField, transitions };
}

interface KanbanViewLike {
  readonly kind: string;
  readonly entity: string;
  readonly label?: Readonly<Record<string, string>>;
  readonly stateField?: string;
  readonly columns?: readonly {
    readonly state: string;
    readonly label?: Readonly<Record<string, string>>;
  }[];
  readonly cardFields?: readonly string[];
  readonly allowedTransitions?: readonly string[];
}

function localized(
  text: Readonly<Record<string, string>> | undefined,
  locale: string,
  fallback: string,
): string {
  const own = text?.[locale];
  if (typeof own === "string" && own.trim() !== "") return own;
  const en = text?.["en"];
  return typeof en === "string" && en.trim() !== "" ? en : fallback;
}

/**
 * The entity's boards (ADR-0565). A board whose state field is not the lifecycle's, or names a
 * transition the lifecycle does not declare, is left out rather than offered half-working: dragging a
 * card would run nothing, or something the board did not mean.
 */
function boardsFor(
  manifest: Manifest,
  entityName: string,
  stateField: string | null,
  transitions: readonly UiTransitionSchema[],
  locale: string,
): UiBoardSchema[] {
  if (stateField === null) return [];
  const declared = new Set(transitions.map((t) => t.name));
  const out: UiBoardSchema[] = [];
  for (const [key, raw] of Object.entries(manifest.views ?? {})) {
    const view = raw as unknown as KanbanViewLike;
    if (view.kind !== "kanban" || view.entity !== entityName || view.stateField !== stateField)
      continue;
    const named = view.allowedTransitions ?? [];
    if (named.some((t) => !declared.has(t))) continue;
    out.push({
      key,
      label: localized(view.label, locale, titleCase(key.replace(/[._]/g, " "))),
      stateField,
      columns: (view.columns ?? []).map((c) => ({
        state: c.state,
        label: localized(c.label, locale, titleCase(c.state)),
      })),
      cardFields: [...(view.cardFields ?? [])],
      transitions: named.length > 0 ? [...named] : [...declared],
    });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** Derives the manifest-driven UI metadata a front end needs to render every entity. */
export function buildUiSchema(
  manifest: Manifest,
  now: Date = new Date(),
  /**
   * The server's write surfaces, so a field the server stamps is shown read-only rather than offered
   * as an input the create and update handlers would answer 422 to. Display only: the refusal is the
   * handler's and does not depend on this.
   */
  writeSurfaces?: ReadonlyMap<string, WriteSurface>,
): UiSchema {
  const associationsByOwner = new Map<string, UiAssociationSchema[]>();
  for (const route of manifestAssociationRoutes(manifest)) {
    const list = associationsByOwner.get(route.ownerEntity) ?? [];
    list.push({
      relatedEntity: route.relatedEntity,
      relatedSlug: resourceSlug(route.relatedEntity),
      relatedLabel: pluralLabel(route.relatedEntity),
    });
    associationsByOwner.set(route.ownerEntity, list);
  }
  const entities: UiEntitySchema[] = [];
  const aliasBySlug = slugAliasMap((manifest.entities ?? []).map((e) => e.name));
  for (const entity of manifest.entities ?? []) {
    const legacySlug = aliasBySlug.get(resourceSlug(entity.name));
    const config = listConfigForEntity(manifest, entity.name);
    const { stateField, transitions } = transitionsFor(manifest, entity.name);
    const camel = entityCamel(entity.name);
    entities.push({
      name: entity.name,
      slug: resourceSlug(entity.name),
      ...(legacySlug !== undefined ? { legacySlug } : {}),
      label: pluralLabel(entity.name),
      singular: entityWords(entity.name),
      module: entity.module ?? "General",
      moduleLabel: entity.module ?? "General",
      access: accessFor(manifest, entity.name),
      // A lifecycle state field with a default is read-only to a form: an update may not change it
      // and a create lands in the initial state, so offering it as an input invites a 422. One with
      // no default stays editable, because a create must then be able to name the initial state.
      fields: entity.fields.map((f) =>
        (f.name === stateField && f.default !== undefined) ||
        clientMayNotWrite(writeSurfaces?.get(entity.name), f.name)
          ? { ...uiField(f), readOnly: true }
          : uiField(f),
      ),
      listColumns: pickListColumns(entity, listViewVisibleColumns(manifest, entity.name) ?? []),
      sortableFields: [...config.sortableFields],
      filterableFields: [...config.filterableFields],
      searchableFields: [...config.searchableFields],
      stateField,
      transitions,
      operationIds: {
        list: `${camel}.list`,
        read: `${camel}.read`,
        create: `${camel}.create`,
        update: `${camel}.update`,
        delete: `${camel}.delete`,
      },
      associations: associationsByOwner.get(entity.name) ?? [],
      boards: boardsFor(
        manifest,
        entity.name,
        stateField,
        transitions,
        manifest.i18n?.defaultLocale ?? "en",
      ),
    });
  }
  entities.sort((a, b) => a.label.localeCompare(b.label));
  const roles: UiRoleSchema[] = Object.entries(manifest.roles ?? {})
    .map(([name, def]) => ({
      name,
      label: def.label?.en ?? titleCase(name),
      ...(def.description !== undefined ? { description: def.description } : {}),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return {
    locale: manifest.i18n?.defaultLocale ?? "en",
    labelLocales: manifestLabelLocales(manifest),
    entities,
    roles,
    generatedAt: now.toISOString(),
    currencyMinorUnits: CURRENCY_MINOR_UNITS_RECORD,
  };
}

/**
 * The schema with every label in `requested`'s language, from the manifest's `i18n` bundle — the
 * first request path that section has ever had. Identifiers (`name`, `slug`, field `name`, enum
 * values, `module`) are untouched, because a client sends and compares those; only what a person
 * reads changes. A label the bundle lacks keeps the derived English rather than borrowing another
 * language's text, so a half-translated pack reads as half English and not as a third language.
 */
export function localizeUiSchema(
  schema: UiSchema,
  manifest: Manifest,
  requested: string | null | undefined,
): UiSchema {
  const locale = pickManifestLocale(manifest, requested);
  if (manifestLabelLocales(manifest).length === 0) return { ...schema, locale };
  const label = (keys: readonly string[], fallback: string): string =>
    manifestLabel(manifest, locale, keys, fallback);
  const roleDefs = manifest.roles ?? {};
  const entityLabel = (name: string, fallback: string): string =>
    label([entityLabelKey(name)], fallback);
  const entities = schema.entities
    .map(
      (e): UiEntitySchema => ({
        ...e,
        label: entityLabel(e.name, e.label),
        singular: label([entitySingularKey(e.name)], e.singular),
        moduleLabel: label([moduleLabelKey(e.module)], e.moduleLabel),
        fields: e.fields.map(
          (f): UiFieldSchema => ({
            ...f,
            label: label(fieldLabelKeys(e.name, f.name), f.label),
            ...(f.enumLabels !== undefined
              ? {
                  enumLabels: Object.fromEntries(
                    Object.entries(f.enumLabels).map(([v, l]) => [
                      v,
                      label(valueLabelKeys(e.name, f.name, v), l),
                    ]),
                  ),
                }
              : {}),
          }),
        ),
        transitions: e.transitions.map((t) => ({
          ...t,
          label: label(transitionLabelKeys(e.name, t.name), t.label),
        })),
        associations: e.associations.map((a) => ({
          ...a,
          relatedLabel: entityLabel(a.relatedEntity, a.relatedLabel),
        })),
        ...(e.boards !== undefined
          ? { boards: boardsFor(manifest, e.name, e.stateField, e.transitions, locale) }
          : {}),
      }),
    )
    .sort((a, b) => a.label.localeCompare(b.label, locale));
  const roles = schema.roles
    .map((r): UiRoleSchema => {
      const own = roleDefs[r.name]?.label?.[locale];
      const description =
        r.description !== undefined
          ? label([roleDescriptionKey(r.name)], r.description)
          : undefined;
      return {
        ...r,
        label: typeof own === "string" && own.trim() !== "" ? own : r.label,
        ...(description !== undefined ? { description } : {}),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, locale));
  return { ...schema, locale, entities, roles };
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

export interface UiSchemaContext {
  readonly schema: UiSchema;
  /**
   * The manifest the schema was built from, whose `i18n` bundle localizes it per request
   * (`?locale=ar`). Absent, every request gets the schema as built.
   */
  readonly manifest?: Manifest;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Optional: surfaces per-tenant formatting + feature flags so the UI can adapt. */
  readonly settingsStore?: SettingsStore;
  /** Optional: surfaces the signed-in person's own name and email. See {@link UiUserIdentityResolver}. */
  readonly userIdentity?: UiUserIdentityResolver;
}

function formattingFromSettings(settings: TenantSettings): UiFormatting {
  const d = settings.defaults ?? {};
  return {
    ...(d.currency !== undefined ? { currency: d.currency } : {}),
    ...(d.locale !== undefined ? { locale: d.locale } : {}),
    ...(d.dateFormat !== undefined ? { dateFormat: d.dateFormat } : {}),
    ...(d.numberFormat !== undefined ? { numberFormat: d.numberFormat } : {}),
    ...(d.weekStartDay !== undefined ? { weekStartDay: d.weekStartDay } : {}),
  };
}

/** Read-only schema endpoint: any authenticated principal may read the UI shape. */
export function buildUiSchemaHandler(ctx: UiSchemaContext): Handler {
  // One localized schema per locale actually served, built on first request: the schema is fixed
  // for the life of this compiled server, so its labels in a given language are too.
  const localized = new Map<string, UiSchema>();
  const schemaFor = (requested: string | null): UiSchema => {
    if (ctx.manifest === undefined) return ctx.schema;
    const locale = pickManifestLocale(ctx.manifest, requested);
    let built = localized.get(locale);
    if (built === undefined) {
      built = localizeUiSchema(ctx.schema, ctx.manifest, locale);
      localized.set(locale, built);
    }
    return built;
  };
  return async ({ principal, request }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null) {
      return json(401, { error: "tenant_required" });
    }
    const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
    const all = [primaryRole, ...(secondaryRoles ?? [])]
      .map((r) => String(r))
      .filter((r) => r.length > 0);
    // The id was in scope at this handler all along and discarded here, which is why a console
    // could name the role you signed in with and not the person holding it — and why a person
    // could not be shown their own record, the detail route being reached by an id the client
    // never had. One property access, no store read.
    const userId = principalUserId(principal);
    const identity =
      userId !== null && ctx.userIdentity !== undefined ? await ctx.userIdentity(userId) : null;
    const viewer: UiViewer = {
      primaryRole: String(primaryRole),
      roles: [...new Set(all)],
      userId,
      principalKind: principal?.principalKind ?? null,
      // Spread, so an unresolved identity leaves the keys **absent** rather than null — the
      // distinction `UiViewer` draws between "the row carries no name" and "nobody looked".
      ...(identity !== null ? { displayName: identity.displayName, email: identity.email } : {}),
    };
    let extra: { formatting?: UiFormatting; features?: Readonly<Record<string, boolean>> } = {};
    if (ctx.settingsStore !== undefined) {
      const settings = await ctx.settingsStore.get(tenantId);
      extra = {
        formatting: formattingFromSettings(settings),
        ...(settings.features !== undefined ? { features: settings.features } : {}),
      };
    }
    const requestedLocale = request.query["locale"];
    const schema = schemaFor(
      typeof requestedLocale === "string" ? requestedLocale : (requestedLocale?.[0] ?? null),
    );
    return json(200, { ...schema, viewer, ...extra });
  };
}
