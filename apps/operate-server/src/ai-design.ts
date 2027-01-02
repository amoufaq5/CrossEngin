import {
  StreamCostMeter,
  admitRequestCost,
  estimateRequestCost,
  DESIGN_SHAPE_RETRIABILITY,
  classifyDesignOutput,
  reconcileRequestCost,
  type DesignOutputShape,
  type DesignOutputWrapper,
  type PerRequestCostCeiling,
} from "@crossengin/ai-architect-runtime";
import type {
  AttachmentSupport,
  CompletionChunk,
  CompletionRequest,
  LlmMessage,
  ProviderPricing,
  Usage,
} from "@crossengin/ai-providers";
import {
  ANTHROPIC_PRICING_AS_OF,
  AnthropicProvider,
  isAnthropicModel,
  type AnthropicModel,
} from "@crossengin/ai-providers-anthropic";
import { DEFAULT_LOCAL_MODEL, LocalLlmProvider } from "@crossengin/ai-providers-local";
import {
  OPENAI_PRICING_AS_OF,
  OpenAiProvider,
  hasKnownPricing,
  isCustomOpenAiBaseUrl,
  isOpenAiChatModel,
} from "@crossengin/ai-providers-openai";
import {
  ManifestSchema,
  manifestHash,
  subjectErasureEntities,
  tryValidateManifest,
  type Manifest,
} from "@crossengin/kernel/manifest";
import type { JobDeclaration } from "@crossengin/jobs";
import { ERASURE_RETENTION_OBLIGATIONS } from "@crossengin/types/meta-schema";
import { MONEY_CURRENCY_FIELD, moneyFieldIndexFromManifest } from "@crossengin/operate-runtime";
import {
  buildRevisionUserPrompt,
  formatRevisionRemoval,
  parseRevisionBase,
  removalCorrectiveMessage,
  revisionBaseLimitChars,
  revisionBaseTokens,
  revisionRemovals,
  type DesignRevision,
} from "./design-revision.js";
import {
  designLabelIssues,
  designLabelSpecLines,
  designParentLabelsOf,
  normalizeDesignI18n,
  type DesignParentLabels,
} from "./design-labels.js";
import { reportFields } from "./report-builder-model.js";
import { compareJobDeclaration } from "./tenant-jobs.js";

export interface DesignCompletionProvider {
  complete(req: CompletionRequest): AsyncIterable<CompletionChunk>;
  /** Present on every real provider; needed to price a request before it is sent. */
  readonly pricing?: ProviderPricing;
  /**
   * Which attachments the provider takes and what one may cost, read by `AiAssist` and never by the
   * designer (ADR-0498). Absent: none, so a document is refused rather than sent.
   */
  readonly attachmentSupport?: AttachmentSupport;
  /** Read for the context window, the one bound a document whose cost has no other bound has. */
  readonly capabilities?: { readonly maxContextTokens: number };
}

export interface DesignUsage {
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

/**
 * Why a design run ended without a manifest. The point of naming these separately is
 * that they are not one operator action: a `model_output` fault means the model could
 * not produce the asked-for *form* at all (swap the model), a `manifest_content` fault
 * means it produced a manifest the platform rejected (fix the description or the
 * prompt), `provider` is a transport failure, and `request` is the operator's own limits.
 */
export const DESIGN_FAILURE_KINDS = [
  "description_too_long",
  "request_cost_ceiling",
  "monthly_budget_exhausted",
  "response_cost_ceiling",
  "response_too_long",
  "provider_error",
  "empty_response",
  "not_json",
  "truncated_json",
  "malformed_json",
  "array_not_object",
  "scalar_not_object",
  "not_a_manifest",
  "schema_invalid",
  "cross_validation_failed",
  "revision_base_unreadable",
  "revision_base_too_large",
  "revision_removed_content",
] as const;
export type DesignFailureKind = (typeof DESIGN_FAILURE_KINDS)[number];

export const DESIGN_FAULTS = ["request", "provider", "model_output", "manifest_content"] as const;
export type DesignFault = (typeof DESIGN_FAULTS)[number];

export const DESIGN_FAILURE_FAULT: Readonly<Record<DesignFailureKind, DesignFault>> = {
  description_too_long: "request",
  request_cost_ceiling: "request",
  monthly_budget_exhausted: "request",
  response_cost_ceiling: "request",
  provider_error: "provider",
  response_too_long: "model_output",
  empty_response: "model_output",
  not_json: "model_output",
  truncated_json: "model_output",
  malformed_json: "model_output",
  array_not_object: "model_output",
  scalar_not_object: "model_output",
  not_a_manifest: "model_output",
  schema_invalid: "manifest_content",
  cross_validation_failed: "manifest_content",
  // A stored base the kernel no longer reads, or one too large to come back whole in one reply, is a
  // property of what the person asked to revise: nothing is sent.
  revision_base_unreadable: "request",
  revision_base_too_large: "request",
  // A revision that dropped what the base declared, when the person said it removes nothing.
  revision_removed_content: "manifest_content",
};

const SHAPE_FAILURE: Readonly<Record<DesignOutputShape, DesignFailureKind | null>> = {
  empty: "empty_response",
  no_json: "not_json",
  truncated_json: "truncated_json",
  malformed_json: "malformed_json",
  array_not_object: "array_not_object",
  scalar_not_object: "scalar_not_object",
  object_not_manifest: "not_a_manifest",
  manifest_shaped_object: null,
};

/** The failure a classified output shape implies, or `null` when the output was readable. */
export function designFailureForShape(shape: DesignOutputShape): DesignFailureKind | null {
  return SHAPE_FAILURE[shape];
}

export interface DesignAttemptDiagnosis {
  readonly attempt: number;
  /** `null` when this attempt produced the manifest that was returned. */
  readonly failure: DesignFailureKind | null;
  readonly fault: DesignFault | null;
  /** `null` when nothing was read back from the model (a refused or failed call). */
  readonly shape: DesignOutputShape | null;
  readonly wrapper: DesignOutputWrapper | null;
  readonly outputChars: number;
  readonly issues: readonly string[];
}

export interface DesignResult {
  ok: boolean;
  manifest: Record<string, unknown> | null;
  manifestHash: string | null;
  issues: readonly string[];
  attempts: number;
  providerLabel: string | null;
  usage: DesignUsage | null;
  /** The classification of the final attempt; `null` on success. */
  readonly failure: DesignFailureKind | null;
  readonly fault: DesignFault | null;
  /** How the accepted manifest had to be unwrapped; `null` when there is no manifest. */
  readonly recovery: DesignOutputWrapper | null;
  readonly diagnosis: readonly DesignAttemptDiagnosis[];
}

export type DesignPhase = "generating" | "validating" | "retrying";

export interface DesignProgress {
  readonly phase: DesignPhase;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly outputChars: number;
  readonly issues: readonly string[];
  readonly failure?: DesignFailureKind;
  readonly shape?: DesignOutputShape;
  readonly wrapper?: DesignOutputWrapper;
}

export type DesignProgressListener = (progress: DesignProgress) => void;

export type ManifestDesigner = (input: {
  /** The tenant the design is for: carried to the provider request and charged the spend. */
  tenantId: string;
  /** The business description, or for a revision the person's instruction. */
  description: string;
  name?: string;
  /** Present when this design revises an existing proposal (ADR-0493); absent is a design from nothing. */
  revision?: DesignRevision;
  onProgress?: DesignProgressListener;
}) => Promise<DesignResult>;

/**
 * Money set aside against a tenant's month before a call, and settled with what the call cost.
 * `settle` is given the attempt's actual dollars; the difference from `dollars` is what moves.
 */
export interface DesignSpendReservation {
  readonly dollars: number;
  settle(actualDollars: number): Promise<void>;
}

/**
 * Reserves `dollars` against the tenant's month, or answers `null` when the month cannot absorb
 * it. A throw is read as a refusal: a ledger that cannot be written is a spend nobody can bound.
 */
export type DesignSpend = (dollars: number) => Promise<DesignSpendReservation | null>;

/**
 * The slice of the deployment's AI budget a designer charges against. Structural so `ai-design.ts`
 * does not depend on the budget module, and so a test needs no ledger.
 */
export interface DesignerBudget {
  reserve(tenantId: string, dollars: number): Promise<DesignSpendReservation | null>;
  inflationFor?(tenantId: string): Promise<number>;
  observeInflation?(tenantId: string, ratio: number): Promise<void>;
}

export const MAX_DESIGN_DESCRIPTION_CHARS = 4000;
export const MAX_DESIGN_ATTEMPTS = 3;
export const MAX_DESIGN_RESPONSE_CHARS = 262144;
export const DESIGN_PROGRESS_CHARS_STEP = 400;

export const DEFAULT_DESIGN_MAX_TOKENS = 8192;
const MAX_FEEDBACK_ISSUES = 10;
const MAX_ASSISTANT_ECHO_CHARS = 4000;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/;
const SEMVER_REGEX = /^\d+\.\d+\.\d+$/;

/**
 * The worked example the model is shown, and the one artifact in this module that is asserted to
 * be a manifest the platform actually accepts — standalone *and* as a child of a real pack.
 *
 * Its entity names are deliberately absent from all seven shipped packs (`Customer` and
 * `ServiceVisit`; the union of the packs is 66 names). That is not tidiness: with a parent in play
 * the prompt lists the parent's entity names as the set a design must not reuse, and an example
 * declaring one of them would contradict the list printed above it — which a model resolves by
 * following the example. This entity used to be called `WorkOrder`, which `erp-core` and
 * `erp-construction` both declare.
 */
export const DESIGN_EXAMPLE_MANIFEST: Record<string, unknown> = {
  manifestVersion: "1.0",
  meta: {
    name: "Field Service",
    slug: "generated/field-service",
    version: "0.1.0",
    description: "Service-visit tracking for a field service business.",
  },
  entities: [
    {
      name: "Customer",
      fields: [
        { name: "display_name", type: { kind: "text", maxLength: 200 }, required: true },
        {
          name: "contact_email",
          type: { kind: "email" },
          classification: "pii",
          dataSubject: true,
        },
      ],
      traits: ["auditable"],
      erasure: {
        action: "anonymise",
        reason: "the customer's visits stay on the books; their name and address are blanked",
        anonymiseFields: ["display_name", "contact_email"],
      },
    },
    {
      name: "ServiceVisit",
      fields: [
        { name: "title", type: { kind: "text", maxLength: 200 }, required: true },
        // The lifecycle's state column. Its enum values are exactly the workflow's state names,
        // which nothing validates and every reader assumes: the states are what the store writes
        // into this column, so a value set that does not cover them is a CHECK no transition can
        // satisfy. The example has to be right about it because it is the only place the model
        // sees the two lined up.
        { name: "status", type: { kind: "enum", values: ["open", "in_progress", "closed"] } },
        { name: "customer", type: { kind: "reference", target: "Customer" }, required: true },
        // A money amount carries the `money` marker (ADR-0528): stored to three decimals so a fils
        // fits, one digit of precision more than a two-decimal amount, and held to its own
        // currency's minor unit by the server. `transaction` reads the currency from the record's
        // own `currency` field, which is why the example declares one beside it (ADR-0535).
        { name: "currency", type: { kind: "text", maxLength: 3 } },
        {
          name: "quoted_price",
          type: { kind: "decimal", precision: 13, scale: 3, money: "transaction" },
          classification: "commercial_sensitive",
        },
      ],
      traits: ["auditable"],
    },
  ],
  relations: [
    {
      kind: "many_to_one",
      from: "ServiceVisit",
      field: "customer",
      to: "Customer",
      onDelete: "restrict",
    },
  ],
  roles: {
    app_admin: {
      name: "app_admin",
      label: { en: "Administrator", ar: "المسؤول" },
      description: "Full access to every entity.",
    },
    app_user: {
      name: "app_user",
      label: { en: "Staff User", ar: "موظف" },
      description: "Day-to-day operational access.",
    },
  },
  permissions: {
    Customer: {
      list: { roles: ["app_admin", "app_user"] },
      read: { roles: ["app_admin", "app_user"] },
      create: { roles: ["app_admin", "app_user"] },
      update: { roles: ["app_admin"] },
      delete: { roles: ["app_admin"] },
      // Every classified field carries a grant. Without one the field falls to the classification
      // default, which withholds it from every role the deployment has not declared privileged —
      // so a design that classifies and does not grant ships fields nobody can read (P2.2).
      fields: {
        contact_email: {
          read: { roles: ["app_admin", "app_user"] },
          update: { roles: ["app_admin"] },
        },
      },
    },
    ServiceVisit: {
      list: { roles: ["app_admin", "app_user"] },
      read: { roles: ["app_admin", "app_user"] },
      create: { roles: ["app_admin", "app_user"] },
      update: { roles: ["app_admin", "app_user"] },
      delete: { roles: ["app_admin"] },
      transitions: {
        start: { roles: ["app_admin", "app_user"] },
        close: { roles: ["app_admin"] },
      },
      fields: {
        // Staff quote a price when they book the visit; only an administrator changes it after.
        quoted_price: {
          read: { roles: ["app_admin", "app_user"] },
          create: { roles: ["app_admin", "app_user"] },
          update: { roles: ["app_admin"] },
        },
      },
    },
  },
  workflows: {
    service_visit_lifecycle: {
      kind: "entityLifecycle",
      entity: "ServiceVisit",
      stateField: "status",
      initialState: "open",
      states: [
        { name: "open", label: { en: "Open" }, category: "active" },
        { name: "in_progress", label: { en: "In Progress" }, category: "active" },
        { name: "closed", label: { en: "Closed" }, category: "terminal" },
      ],
      transitions: [
        { name: "start", from: "open", to: "in_progress", trigger: { kind: "userAction" } },
        {
          name: "close",
          from: ["open", "in_progress"],
          to: "closed",
          trigger: { kind: "userAction" },
        },
      ],
    },
  },
  // One list view per entity (ADR-0493): its columns are what the console draws, its sort and page
  // size what the list route defaults to, and a column is the only way a field becomes sortable —
  // and, but for the lifecycle state field and reference fields, which `listConfigForEntity` always
  // makes filterable, the only way it becomes filterable. A classified field is shown and is
  // neither, so its value does not ride in a paging cursor or answer a filter probe (ADR-0357).
  views: {
    "customer.list": {
      kind: "list",
      entity: "Customer",
      columns: [
        { field: "display_name" },
        { field: "contact_email", sortable: false, filterable: false },
      ],
      sort: [{ field: "display_name", direction: "asc" }],
      pageSize: 25,
    },
    "service_visit.list": {
      kind: "list",
      entity: "ServiceVisit",
      columns: [
        { field: "title" },
        { field: "status" },
        { field: "customer" },
        { field: "quoted_price", sortable: false, filterable: false },
      ],
      sort: [{ field: "title", direction: "asc" }],
      pageSize: 25,
    },
  },
  // The labels a person reads (ADR-0532), in Arabic for everything the design declares (ADR-0558).
  // Every field, value and transition key is entity-scoped: the lookup reads it first, so a parent
  // pack's generic word for `title` or `status` (core's `field.title` is an employee's job title)
  // never lands on a design's entity, and the design's own key relabels nothing the parent declares.
  // `en` carries only what the English derived from the identifier gets wrong (`start` alone does
  // not say what starts); every other English label is derived.
  i18n: {
    translations: {
      en: {
        "entity.ServiceVisit.transition.start": "Start visit",
      },
      ar: {
        "entity.Customer": "العملاء",
        "entity.Customer.singular": "عميل",
        "entity.Customer.field.display_name": "الاسم",
        "entity.Customer.field.contact_email": "البريد الإلكتروني للتواصل",
        "entity.ServiceVisit": "زيارات الخدمة",
        "entity.ServiceVisit.singular": "زيارة خدمة",
        "entity.ServiceVisit.field.title": "عنوان الزيارة",
        "entity.ServiceVisit.field.status": "الحالة",
        "entity.ServiceVisit.field.status.value.open": "مفتوحة",
        "entity.ServiceVisit.field.status.value.in_progress": "قيد التنفيذ",
        "entity.ServiceVisit.field.status.value.closed": "مغلقة",
        "entity.ServiceVisit.field.customer": "العميل",
        "entity.ServiceVisit.field.currency": "العملة",
        "entity.ServiceVisit.field.quoted_price": "السعر المعروض",
        "entity.ServiceVisit.transition.start": "بدء الزيارة",
        "entity.ServiceVisit.transition.close": "إغلاق الزيارة",
        "role.app_admin.description": "وصول كامل إلى كل السجلات.",
        "role.app_user.description": "وصول تشغيلي يومي.",
      },
    },
  },
};

/**
 * The pack a design is to be built on top of, when there is one.
 *
 * Grouped rather than two parameters because the two must agree and the incoherent pairing is
 * otherwise formable: entity names supplied beside a null slug would be silently dropped, and a
 * slug with no names would print "do not reuse the parent's entity names" followed by nothing.
 * `entityNames: []` is the claim that the parent declares no entity, which is a different fact
 * from "nobody looked" — the latter is spelled by a null `parentPack`.
 */
export interface DesignParentPack {
  /** The identifier a child names in `meta.extends`, e.g. `operate-erp/core`. */
  readonly slug: string;
  /** Every entity name the parent resolves to; the set a design may not reuse. */
  readonly entityNames: readonly string[];
  /**
   * The parent's job declarations this deployment **runs** for a company served the parent — the only
   * ids a design may declare (ADR-0548). A `JobDeclaration` names its work by id and carries none of
   * it, so a design can change when one of these runs and how it is retried and nothing about what it
   * does; an id outside this list has nothing to run. `[]` is the claim that the parent runs none, and
   * the prompt then says to declare no jobs.
   */
  readonly jobs: readonly JobDeclaration[];
  /**
   * The parent's labels and role definitions (ADR-0558): what a design inherits and so must not
   * restate, and the role definitions a grafted operator role keeps. Required, because an absent
   * answer cannot be read as *the parent labels nothing* — that would ask a design to restate the
   * parent's generic keys, relabelling the parent's own records.
   */
  readonly labels: DesignParentLabels;
}

/** The parent a design over `manifest` extends: its slug, entity names, runnable jobs and labels. */
export function designParentPackOf(
  manifest: Manifest,
  jobs: readonly JobDeclaration[],
): DesignParentPack {
  return {
    slug: manifest.meta.slug,
    // `?? []`: `ManifestSchema.entities` is optional, and a parent declaring no entity forbids nothing.
    entityNames: (manifest.entities ?? []).map((e) => e.name),
    jobs,
    labels: designParentLabelsOf(manifest),
  };
}

/**
 * The system prompt, composed against the pack this deployment serves.
 *
 * `parentPack` is required and nullable rather than optional, because the two cases are different
 * claims and neither is a safe default: a null says this deployment serves no named pack, so a
 * design is standalone and replaces nothing, while a pack says the design is an overlay. An
 * optional parameter would make "standalone" the silent answer for a caller that forgot it, which
 * is the manifest that *replaces* the deployment's ERP.
 *
 * The parent's entity names are printed, and the reason is that this is the one rule in the whole
 * prompt the design loop cannot enforce for itself. Every other rule here — references resolve,
 * roles are declared, states are reachable — is caught by `tryValidateManifest` inside
 * `designManifest` and fed back as a corrective retry. An entity name colliding with the parent's
 * is not: measured against the real `erp-core`, a child redeclaring `WorkOrder` validates
 * `{ ok: true }` through the entire design loop and throws `UndeclaredEntityOverrideError` later,
 * at `resolveManifest`, after the design was returned and a reviewer approved it. Printing the
 * names is what lets the model avoid it, and 601 characters for `erp-core`'s 51 is the whole cost.
 */
export function buildDesignSystemPrompt(opts: {
  readonly parentPack: DesignParentPack | null;
}): string {
  const parent = opts.parentPack;
  return [
    "You are the CrossEngin AI Architect. You turn a natural-language business description into exactly one CrossEngin Manifest.",
    "Respond with ONLY a single JSON object — no prose, no markdown, no code fences.",
    ...(parent !== null
      ? [
          "",
          `This deployment already serves the pack "${parent.slug}". Your manifest EXTENDS it; it does not replace it.`,
          `- meta MUST carry extends: ["${parent.slug}"]. Everything the parent declares is inherited, so declare ONLY what the described business ADDS.`,
          "- The parent already provides a complete ERP — general ledger, invoicing, purchasing, inventory, projects, HR and tax. Do not re-create any of it.",
          `- Do NOT reuse one of the parent's ${parent.entityNames.length} entity names. Replacing an inherited entity requires "overrides": true on that entity, and that DISCARDS the parent's version together with every relation, permission and workflow built on it. Choose a name outside this list: ${parent.entityNames.join(", ")}`,
          "- Your manifest is validated on its own BEFORE it is merged with the parent, so every reference target, relation endpoint, permissions key and workflow entity must name an entity YOUR manifest declares. A field pointing at a parent entity is refused.",
        ]
      : []),
    "",
    "Manifest spec:",
    '- manifestVersion: the literal string "1.0".',
    '- meta: { name, slug (kebab-case path like "generated/field-service"), version (semver like "0.1.0"), description? }.',
    '- entities: array of { name (PascalCase), fields (at least 1), traits? }. Give every entity the "auditable" trait.',
    "- Each field: { name (snake_case), type, required?, classification? }.",
    "- Field type kinds: text {maxLength?}, long_text, integer {min?, max?}, decimal {precision, scale, money?}, boolean, date, datetime, uuid, enum {values: [...]}, reference {target: EntityName}, json, email, phone, url, currency_amount.",
    '- A money amount (price, cost, fee, total, payment) is a decimal at scale 3 with a money marker, e.g. { kind: "decimal", precision: 15, scale: 3, money: "transaction" }: scale 3 so a fils fits, precision one more than a two-decimal amount would need. "transaction" reads the record\'s own currency — declare a field named currency ({ kind: "text", maxLength: 3 }) on the entity, or on the document a line references; "functional" is the company\'s own currency and needs none. Quantities, rates and percentages carry no marker.',
    '- Classify sensitive fields: "pii" (emails, names, addresses), "phi" (health data), "commercial_sensitive" (costs, margins, prices), "regulated". Any "phi"/"regulated" field REQUIRES its entity to carry the "auditable" trait.',
    '- Mark the field that identifies a person (an email, a national id) with "dataSubject": true, so a person who asks for their data or its erasure can be found. Every entity holding such a field, and every entity owned by one over an "onDelete": "cascade" relation, MUST declare "erasure": { "action": "delete" | "anonymise" | "retain", "reason": "<one line>" }. "anonymise" lists the person\'s fields to blank in "anonymiseFields" (each optional, or text/email); "retain" names an "obligation", one of: ' +
      ERASURE_RETENTION_OBLIGATIONS.join(", ") +
      '. An optional reference field may carry "erasure": "clear" to be emptied when the record it points at is erased.',
    "- Give EVERY classified field a field grant, or no role can read it: permissions.<Entity>.fields = { <field_name>: { read: { roles: [...] }, update: { roles: [...] }, create?: { roles: [...] } } }.",
    "- Field grant rules: each arm's roles must also appear in the entity's grant for the same operation; every update role must also be a read role; create (who may set it on a new record; absent means update) may name roles that cannot read it; on a required field, create (or update) must name every role the entity's create grant names.",
    '- relations: array of { kind: "many_to_one", from: EntityName, field: field_name, to: EntityName, onDelete: "restrict"|"cascade"|"set_null" } — one per reference field. Many-to-many associations use { kind: "many_to_many", left, right }.',
    "- roles: record keyed by role name (snake_case); each value { name (MUST equal its record key), label: { en: string }, description }.",
    "- permissions: record keyed by entity name; each value { list, read, create, update, delete }, each of those { roles: [...] }. Grant only roles declared in roles, for entities declared in entities.",
    '- workflows: record keyed by workflow name (snake_case). Give every entity that moves through stages one, as { kind: "entityLifecycle", entity: EntityName, stateField: field_name, initialState: state_name, states: [...], transitions: [...] }.',
    "- stateField MUST name one of that entity's own declared fields. Declare an enum field on the entity whose values are exactly the state names, and point stateField at it.",
    '- Each state: { name (snake_case), label: { en: string }, category: "active"|"terminal" }. initialState must be one of them; every state must be reachable from initialState by following transitions; no transition may lead out of a "terminal" state.',
    '- Each transition: { name (snake_case), from: state_name | [state_names], to: state_name, trigger: { kind: "userAction" } }. Every from and every to MUST be the name of a declared state.',
    "- Say who may fire each transition: permissions.<Entity>.transitions = { <transition_name>: { roles: [...] } }. A name used there must be a transition declared in that entity's workflow, and the roles must be declared in roles.",
    '- views: record keyed by view id like "customer.list". Give EVERY entity exactly one list view: { kind: "list", entity: EntityName, columns: [{ field: field_name, sortable?: boolean, filterable?: boolean }], sort: [{ field: field_name, direction: "asc"|"desc" }], pageSize: 25 }.',
    "- A view's columns are what the list screen shows, in order: name 3 to 6 of that entity's own declared fields. Only a column can be sorted on, and sort must name a column.",
    "- A classified field may be a column but must carry sortable: false and filterable: false and never appear in sort, so its value is not exposed through sorting or filtering.",
    '- reports (optional, only when asked for): keyed by id. A funnel: { kind: "funnel", entity, steps: [{ name, filter: { field, operator: "eq", value } }, ...] (2 or more), timeWindow: "P30D", timeField?: field_name }.',
    "- A report time field (a funnel's timeField, a cohort's cohortField, a KPI or timeseries timeField) MUST name one of that entity's own date or datetime fields; a funnel without one counts by created_at.",
    "- A funnel step whose filter compares the entity's lifecycle stateField MUST name one of that lifecycle's own states; a step naming another state counts nothing.",
    "- Every reference target, relation endpoint, permission entity, workflow entity, view entity, report entity, and granted role must resolve to something declared in the same manifest.",
    ...designLabelSpecLines(parent !== null),
    ...designJobSpecLines(parent),
    "",
    parent !== null
      ? `Example of a complete valid manifest extending "${parent.slug}". Its entity names are outside the parent's list; yours must be too:`
      : "Example of a complete valid manifest:",
    JSON.stringify(designExampleManifestFor(parent), null, 2),
  ].join("\n");
}

/**
 * The worked example, as the prompt must show it (ADR-0470).
 *
 * With a parent in play the example **carries `meta.extends`**, where it used to be the standalone
 * example with a sentence above it saying "yours must also carry meta.extends". That was the one rule
 * the example contradicted, and a model resolves a disagreement between an instruction and an example
 * by following the example — so the example was teaching the shape `parentLineageIssues` refuses, and
 * every design that followed it cost a corrective retry. It is the example's own manifest with one key
 * added, so the standalone bytes are unchanged and the extending one passes `parentLineageIssues`
 * (its entity names are disjoint from every pack's, see `DESIGN_EXAMPLE_MANIFEST`).
 */
export function designExampleManifestFor(parent: DesignParentPack | null): Record<string, unknown> {
  if (parent === null) return DESIGN_EXAMPLE_MANIFEST;
  const meta = DESIGN_EXAMPLE_MANIFEST["meta"];
  return {
    ...DESIGN_EXAMPLE_MANIFEST,
    meta: { ...(typeof meta === "object" && meta !== null ? meta : {}), extends: [parent.slug] },
  };
}

/**
 * Why a design does not extend the pack this deployment serves, or `[]`.
 *
 * The system prompt says `meta.extends` MUST name the parent, and until this check nothing held
 * the model to it: validation ran on the design alone, so a design that forgot the key was a valid
 * *standalone* manifest — stored, shown to the reviewer, approved and activated, at which point it
 * **replaced** the tenant's ERP (measured live: the tenant's `/v1/invoices` answered 404 after
 * activation). A wrong parent is refused too, because the gateway admits exactly one, and so is
 * a reused parent entity name without `overrides: true`, which resolution refuses at gateway
 * build — a 503 for the tenant after a 200 for the activation. Each is a fact about this attempt the
 * model can correct, so it is retried like any other content failure rather than refused outright.
 */
export function parentLineageIssues(
  manifest: Manifest,
  parent: DesignParentPack | null,
): readonly string[] {
  if (parent === null) return [];
  const declared = manifest.meta.extends ?? [];
  const issues: string[] = [];
  if (declared.length !== 1 || declared[0] !== parent.slug) {
    issues.push(
      `meta.extends must be exactly ["${parent.slug}"] (got ${JSON.stringify(declared)}): this deployment serves that pack, and a design that does not extend it replaces the whole ERP when it is activated`,
    );
  }
  const inherited = new Set(parent.entityNames);
  for (const entity of manifest.entities ?? []) {
    if (inherited.has(entity.name) && entity.overrides !== true) {
      issues.push(
        `entity ${entity.name} is already declared by ${parent.slug}: rename it, or set overrides: true to replace the inherited definition deliberately`,
      );
    }
  }
  return issues;
}

/**
 * What the prompt says about `jobs` (ADR-0548). Before this it said nothing, and a model asked for a
 * "nightly export" or a "weekly reminder" could invent a job id: a declaration that validates, is
 * approved, and never runs, because a job names its work by id and this binary has a handler only
 * for the ids it ships. So the spec names the jobs this deployment runs for a company served the
 * parent and the two things a design may change about one — when it runs and how it is retried.
 */
export function designJobSpecLines(parent: DesignParentPack | null): readonly string[] {
  if (parent === null) return [];
  if (parent.jobs.length === 0) {
    return [
      "- Declare no jobs: a job names its work by id only, and this deployment runs none a design could redeclare.",
    ];
  }
  const listed = parent.jobs.map((j) => `${j.id} (${describeTrigger(j.trigger)})`).join("; ");
  return [
    `- jobs: optional. A job names its work by id only, so you cannot create one: an id this deployment does not run does nothing. You may redeclare one it runs (jobs.<id>, every key copied) to change only its schedule (trigger.cron / trigger.timezone, or a delayed trigger's delay) or its retry / onFailure; keep its trigger kind, event, action and data classes. It runs: ${listed}.`,
  ];
}

function describeTrigger(trigger: JobDeclaration["trigger"]): string {
  switch (trigger.kind) {
    case "scheduled":
      return `cron "${trigger.cron}"${trigger.timezone !== undefined ? ` ${trigger.timezone}` : ""}`;
    case "event":
      return `on event ${trigger.eventName}`;
    case "delayed":
      return `${trigger.delay} after ${trigger.afterEvent}`;
    case "userInvoked":
      return `invoked as ${trigger.action}`;
    case "workflow":
      return `workflow ${trigger.workflow}.${trigger.step}`;
    case "cdc":
      return `on ${trigger.operation} of ${trigger.table}`;
  }
}

/**
 * Why a design's own `jobs` cannot run as declared, or `[]` (ADR-0548): an id the parent does not run,
 * or a redeclaration that changes what triggers the job or lowers its data class. Each is a fact about
 * this attempt the model can correct by removing or restoring the declaration, so it is a corrective
 * retry like `parentLineageIssues`. Read over the design's own (unresolved) `jobs`, because an
 * inherited job is the parent's and runs as it runs.
 */
export function designJobIssues(
  manifest: Manifest,
  parent: DesignParentPack | null,
): readonly string[] {
  if (parent === null) return [];
  const runs = new Map(parent.jobs.map((j) => [j.id, j] as const));
  const issues: string[] = [];
  for (const job of Object.values(manifest.jobs ?? {})) {
    const registered = runs.get(job.id);
    if (registered === undefined) {
      issues.push(
        `jobs.${job.id}: this deployment runs no job by that id, and a job declaration names its work by id alone, so it would never run — remove it` +
          (runs.size > 0 ? ` (jobs it runs: ${[...runs.keys()].join(", ")})` : ""),
      );
      continue;
    }
    const comparison = compareJobDeclaration(registered, job);
    if (comparison.kind === "withheld") {
      issues.push(
        `jobs.${job.id}: ${comparison.fields.join(", ")} must stay as this deployment declares it (${
          comparison.reason === "trigger_differs"
            ? "the handler is written for that trigger's input"
            : "a data class may be raised, never lowered"
        }); change only the schedule or the retry policy, or remove the declaration`,
      );
    }
  }
  return issues;
}

/**
 * Why a design's `money` markers cannot mean what they say, or `[]` (ADR-0535).
 *
 * `money: "transaction"` says an amount is in the record's own currency, which the server reads from
 * a field named `currency` on the entity or, for a line, on the document a reference names
 * (`moneyFieldIndexFromManifest`). An entity marking a field `transaction` with neither has no
 * currency to read, so the minor-unit guard falls back to two places for every value — a KWD fils
 * amount refused and the marker meaning nothing. That is decidable from the manifest alone and the
 * model can correct it, so it is a corrective retry like any other content failure.
 *
 * Deliberately **not** checked: a two-decimal `decimal` that "looks like" money. The marker is read
 * and never guessed from a field's name (ADR-0528), a false positive here costs the whole design
 * (three attempts and the design refused) over a percentage or a unit price, and a false negative
 * costs a 422 on a sub-cent value that a revision (ADR-0493) can mark. The prompt and the worked
 * example are what teach the marker.
 */
/**
 * Every entity a per-person erasure acts on (ADR-0615's `subjectErasureEntities`: a `dataSubject`
 * identifier, or owned by one over a cascade) that declares no `erasure` (ADR-0621). The plan
 * refuses such an entity by name, so a design without the declaration activates and then cannot
 * honour an Article 17 request; the designer asks for it while the model still has the design open.
 * Not a validation rule: a hand-written manifest may stage the declaration, and the plan refusal
 * names what is missing.
 */
export function designErasureIssues(manifest: Manifest): readonly string[] {
  const byName = new Map((manifest.entities ?? []).map((e) => [e.name, e] as const));
  const issues: string[] = [];
  for (const name of subjectErasureEntities(manifest)) {
    const entity = byName.get(name);
    if (entity === undefined || entity.erasure !== undefined) continue;
    issues.push(
      `${name} holds a person's data (a "dataSubject" field, or owned by an entity that has one) but declares no "erasure" — add "erasure": { "action": "delete" | "anonymise" | "retain", "reason": "<one line>" } to ${name} (anonymise needs "anonymiseFields"; retain needs an "obligation")`,
    );
  }
  return issues;
}

/**
 * Every time field a design's report names that its entity does not hold as a date or an instant
 * (ADR-0656): a funnel's `timeField` (the date its window bounds, ADR-0646), a cohort's
 * `cohortField`, a KPI's and its sparkline's `timeField`, and a timeseries' `timeField`. The run
 * refuses each of them as not runnable (`report-declared.ts`' `temporal`, by the same reading of the
 * entity's own fields, `reportFields`), so a design that names one would be approved and activated
 * and its report would never run; the designer asks for a correction while the model still has the
 * design open. A field read through a reference (a dotted path) is refused here as the run refuses it.
 * Runs after validation, which has already refused a report naming an entity the design lacks.
 */
export function designReportTimeFieldIssues(manifest: Manifest): readonly string[] {
  const issues: string[] = [];
  for (const [id, r] of Object.entries(manifest.reports ?? {})) {
    const named: { readonly role: string; readonly path: string }[] = [];
    if (r.kind === "funnel" && r.timeField !== undefined)
      named.push({ role: "timeField", path: r.timeField });
    if (r.kind === "cohort") named.push({ role: "cohortField", path: r.cohortField });
    if (r.kind === "timeseries") named.push({ role: "timeField", path: r.timeField });
    if (r.kind === "kpi") {
      if (r.timeField !== undefined) named.push({ role: "timeField", path: r.timeField });
      if (r.sparkline !== undefined)
        named.push({ role: "sparkline.timeField", path: r.sparkline.timeField });
    }
    if (named.length === 0) continue;
    const fields = reportFields(manifest, r.entity);
    const dates =
      fields === null
        ? []
        : [...fields.values()].filter((f) => f.use === "date" || f.use === "datetime");
    const offer =
      dates.length === 0
        ? `${r.entity} has no date or datetime field — add one, or give ${r.entity} the "auditable" trait for created_at`
        : `use one of ${r.entity}'s date or datetime fields: ${dates.map((f) => f.name).join(", ")}`;
    for (const n of named) {
      const f = n.path.includes(".") ? undefined : fields?.get(n.path);
      if (f !== undefined && (f.use === "date" || f.use === "datetime")) continue;
      const why = n.path.includes(".")
        ? "is read through a reference, and a report's time field must be the entity's own"
        : f === undefined
          ? `is not a field of ${r.entity}`
          : `is a ${f.kind} field, not a date or datetime`;
      issues.push(`reports.${id}.${n.role}: "${n.path}" ${why} — ${offer}`);
    }
  }
  return issues;
}

/**
 * Every funnel step that compares an entity's lifecycle state with a state its lifecycle does not
 * have (ADR-0662). The run does not refuse such a step — it is a valid filter — so it counts no
 * records at that step and every step after it, and a design carrying one would be approved with a
 * funnel that reads zero from there on for ever. The designer asks for a correction instead, naming
 * the states the lifecycle has. Only a lifecycle the design itself declares is consulted: one the
 * design inherits through `meta.extends` is the parent's, which this check does not resolve, so a
 * step over an inherited lifecycle is left to the run rather than refused on a guess. Only `eq`,
 * `neq`, `in` and `nin` name a state; a state is compared by its `name`.
 */
export function designFunnelStepIssues(manifest: Manifest): readonly string[] {
  const issues: string[] = [];
  const lifecycles = Object.values(manifest.workflows ?? {}).filter(
    (w): w is Extract<typeof w, { kind: "entityLifecycle" }> => w.kind === "entityLifecycle",
  );
  for (const [id, r] of Object.entries(manifest.reports ?? {})) {
    if (r.kind !== "funnel") continue;
    for (const wf of lifecycles.filter((w) => w.entity === r.entity)) {
      const states = new Set(wf.states.map((st) => st.name));
      r.steps.forEach((step, i) => {
        const f = step.filter;
        if (f.field !== wf.stateField) return;
        const named =
          f.operator === "eq" || f.operator === "neq"
            ? [f.value]
            : f.operator === "in" || f.operator === "nin"
              ? (f.values ?? [])
              : [];
        for (const v of named) {
          if (typeof v !== "string" || states.has(v)) continue;
          issues.push(
            `reports.${id}.steps[${i.toString()}] ("${step.name}"): ${r.entity}.${wf.stateField} is never "${v}" — its lifecycle's states are ${[...states].join(", ")}; a step naming another state counts no records`,
          );
        }
      });
    }
  }
  return issues;
}

export function moneyMarkerIssues(manifest: Manifest): readonly string[] {
  const issues: string[] = [];
  for (const [entity, fields] of moneyFieldIndexFromManifest(manifest)) {
    if (fields.transaction.length === 0 || fields.ownCurrency || fields.parents.length > 0)
      continue;
    issues.push(
      `${entity}: ${fields.transaction.join(", ")} ${fields.transaction.length === 1 ? "is" : "are"} money: "transaction", but ${entity} has no field named ${MONEY_CURRENCY_FIELD} and references no entity that has one, so the amount has no currency — add { "name": "${MONEY_CURRENCY_FIELD}", "type": { "kind": "text", "maxLength": 3 } } to ${entity}, or mark the field money: "functional" if it is in the company's own currency`,
    );
  }
  return issues;
}

/**
 * The top-level JSON object in a model reply, or `null`. A thin read of
 * `classifyDesignOutput` so there is exactly one parser: the diagnosis an operator sees
 * and the object the validator runs on can never disagree about what the model said.
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  return classifyDesignOutput(text).object;
}

export function normalizeGeneratedManifest(
  manifest: Record<string, unknown>,
  opts?: { name?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...manifest };
  if (out["manifestVersion"] === undefined) out["manifestVersion"] = "1.0";
  const rawMeta = out["meta"];
  const meta: Record<string, unknown> =
    typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta)
      ? { ...(rawMeta as Record<string, unknown>) }
      : {};
  const existingName = meta["name"];
  const name =
    typeof existingName === "string" && existingName.length > 0
      ? existingName
      : (opts?.name ?? "Generated Application");
  meta["name"] = name;
  const slug = meta["slug"];
  if (typeof slug !== "string" || !SLUG_REGEX.test(slug)) {
    meta["slug"] = slugify(name);
  }
  const version = meta["version"];
  if (typeof version !== "string" || !SEMVER_REGEX.test(version)) {
    meta["version"] = "0.1.0";
  }
  out["meta"] = meta;
  return normalizeDesignI18n(out);
}

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.length > 0 ? `generated/${s}` : "generated/app";
}

function addUsage(current: DesignUsage | null, usage: Usage): DesignUsage {
  return {
    inputTokens: (current?.inputTokens ?? 0) + usage.inputTokens,
    outputTokens: (current?.outputTokens ?? 0) + usage.outputTokens,
    cost: (current?.cost ?? 0) + usage.cost,
  };
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function correctiveMessage(issues: readonly string[]): string {
  return [
    "That manifest is not valid. Fix these issues and respond again with ONLY the corrected JSON object — no prose, no code fences:",
    ...issues.map((issue) => `- ${issue}`),
  ].join("\n");
}

/**
 * The retry instruction for an unreadable reply. Each shape gets its own, because the
 * corrective action differs: a fenced reply needs the fence dropped, a truncated one
 * needs to be shorter, and a non-JSON one needs the format restated.
 */
function correctiveForShape(shape: DesignOutputShape, wrapper: DesignOutputWrapper): string {
  const head = ((): string => {
    switch (shape) {
      case "empty":
        return "Your previous reply was empty.";
      case "no_json":
        return "Your previous reply was prose with no JSON in it.";
      case "truncated_json":
        return "Your previous reply was cut off mid-structure. Produce a smaller manifest — fewer entities and fewer fields per entity — so it fits in one reply.";
      case "malformed_json":
        return "Your previous reply was not valid JSON (check for trailing commas, unquoted keys and single quotes).";
      case "array_not_object":
        return "Your previous reply was a JSON array. A manifest is one JSON object, not a list.";
      case "scalar_not_object":
        return "Your previous reply was a JSON string or number, not an object.";
      case "object_not_manifest":
        return "Your previous reply was a JSON object, but not a manifest — it must have manifestVersion, meta and entities.";
      case "manifest_shaped_object":
        return "Your previous reply needs correcting.";
    }
  })();
  const fence =
    wrapper === "code_fence"
      ? " Do not wrap it in a markdown code fence."
      : wrapper === "surrounding_prose"
        ? " Do not write anything before or after it."
        : "";
  return `${head} Respond with ONLY one JSON object — the manifest.${fence}`;
}

/**
 * The ensured roles the model did not declare itself, which `ensureRolesInManifest` grafted in. Only
 * those are excused from the label rule: a role the model wrote, the model labels.
 */
function graftedRoleNames(
  raw: Record<string, unknown>,
  ensureRoles: readonly string[],
): readonly string[] {
  const declared = isRecord(raw["roles"]) ? (raw["roles"] as Record<string, unknown>) : {};
  return ensureRoles.filter((role) => !isRecord(declared[role]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The ensured roles, added to the `create` arm of every field grant that has a write arm.
 *
 * Forced by the entity graft: `ensureRolesInManifest` puts the deployment's roles in the entity's
 * `create` grant, and the kernel refuses a **required** field whose effective create grant
 * (`create ?? update`) does not cover every entity creator — so a design that followed the spec
 * and granted its required classified field to its own roles was refused for a role the model was
 * never told about, on every attempt. Only `create`, because supplying a value discloses nothing
 * (ADR-0348): no grafted role gains a read or the right to change a value afterwards. The arm is
 * materialised from `update` when absent, which leaves `update` and `read` exactly as designed, and
 * keeps only the roles the entity's own `create` grant names: an `update` role outside it could
 * never create the record anyway, and naming it in a `create` arm is a kernel refusal. A
 * grant carrying anything besides `roles` (an ABAC obligation) is left alone: copying it into a
 * `create` arm would move an obligation into a position the boot check refuses, and dropping it
 * would grant without it.
 */
function graftFieldCreateArms(
  fields: Record<string, unknown>,
  entityCreateRoles: readonly unknown[],
  ensureRoles: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, perm] of Object.entries(fields)) {
    if (!isRecord(perm)) {
      out[name] = perm;
      continue;
    }
    const source = perm["create"] ?? perm["update"];
    if (
      !isRecord(source) ||
      !Array.isArray(source["roles"]) ||
      Object.keys(source).some((k) => k !== "roles")
    ) {
      out[name] = perm;
      continue;
    }
    const roles = (source["roles"] as unknown[]).filter((r) => entityCreateRoles.includes(r));
    for (const role of ensureRoles) if (!roles.includes(role)) roles.push(role);
    out[name] = { ...perm, create: { roles } };
  }
  return out;
}

/**
 * The names of the operator roles a deployment grants by default, for a graft the parent does not
 * declare (ADR-0560). Any other role is title-cased in English and given a generic Arabic label
 * carrying its identifier. `erp_admin` matches core's own label, for a standalone design.
 */
const GRAFTED_ROLE_LABELS: Readonly<Record<string, { readonly en: string; readonly ar: string }>> =
  Object.freeze({
    platform_admin: { en: "Platform Administrator", ar: "مسؤول المنصة" },
    erp_admin: { en: "ERP Administrator", ar: "مدير نظام تخطيط الموارد" },
    tenant_admin: { en: "Tenant Administrator", ar: "مسؤول المستأجر" },
  });

const GRAFTED_ROLE_DESCRIPTION = Object.freeze({
  en: "Deployment operator role (auto-granted).",
  ar: "دور مشغّل النشر (يُمنح تلقائيًا).",
});

/**
 * The label of an operator role grafted into a design whose parent does not declare it (ADR-0560).
 * It read by its identifier (`platform_admin`) in English and Arabic alike; the model is never asked
 * to label a role it did not write, so the server gives it one.
 */
export function graftedRoleLabel(role: string): { readonly en: string; readonly ar: string } {
  if (Object.hasOwn(GRAFTED_ROLE_LABELS, role)) return { ...GRAFTED_ROLE_LABELS[role]! };
  return {
    en: role.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
    ar: `مشغّل النشر (${role})`,
  };
}

/**
 * Adds a bare graft's description to every bundle of a design's `i18n` section that lacks it, so the
 * console's Arabic page does not show an English description under an Arabic label. Every bundle
 * and not only `en`/`ar`, because the schema holds every bundle to the default locale's keys: an
 * Arabic-script locale gets the Arabic sentence and any other the English one. A design with no
 * `translations` is left as it is.
 */
function withGraftedRoleDescriptions(i18n: unknown, roles: readonly string[]): unknown {
  if (!isRecord(i18n) || !isRecord(i18n["translations"])) return i18n;
  const translations: Record<string, unknown> = {};
  for (const [locale, bundle] of Object.entries(i18n["translations"])) {
    if (!isRecord(bundle)) {
      translations[locale] = bundle;
      continue;
    }
    const next: Record<string, unknown> = { ...bundle };
    const text =
      locale === "ar" || locale.startsWith("ar-")
        ? GRAFTED_ROLE_DESCRIPTION.ar
        : GRAFTED_ROLE_DESCRIPTION.en;
    for (const role of roles) {
      const key = `role.${role}.description`;
      if (!(key in next)) next[key] = text;
    }
    translations[locale] = next;
  }
  return { ...i18n, translations };
}

/**
 * Grafts the deployment's operator roles (the roles allowed to design/activate) into a
 * generated manifest: without this, activating a system whose AI-invented roles don't
 * include the operator's own role would sever the operator from the very API they created.
 * Each ensured role is added to `roles` and appended to every role-bearing permission grant.
 */
export function ensureRolesInManifest(
  manifest: Record<string, unknown>,
  ensureRoles: readonly string[],
  /**
   * The parent's role definitions (ADR-0558). A grafted role the parent declares takes the parent's
   * definition: roles merge by key with the overlay winning, so a bare `{label: {en: "erp_admin"}}`
   * here replaced the parent's labelled role and the tenant's console read the operator's role by
   * its identifier, in English and Arabic alike, from the moment any design was activated.
   */
  inheritedRoles: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  if (ensureRoles.length === 0) return manifest;
  const out: Record<string, unknown> = { ...manifest };
  const roles: Record<string, unknown> = isRecord(out["roles"])
    ? { ...(out["roles"] as Record<string, unknown>) }
    : {};
  const bareGrafts: string[] = [];
  for (const role of ensureRoles) {
    if (!isRecord(roles[role])) {
      const inherited = inheritedRoles[role];
      if (isRecord(inherited)) {
        roles[role] = { ...inherited };
      } else {
        roles[role] = {
          name: role,
          label: graftedRoleLabel(role),
          description: GRAFTED_ROLE_DESCRIPTION.en,
        };
        bareGrafts.push(role);
      }
    }
  }
  out["roles"] = roles;
  if (bareGrafts.length > 0) out["i18n"] = withGraftedRoleDescriptions(out["i18n"], bareGrafts);
  const permissions: Record<string, unknown> = isRecord(out["permissions"])
    ? { ...(out["permissions"] as Record<string, unknown>) }
    : {};
  const entityNames: string[] = Array.isArray(out["entities"])
    ? (out["entities"] as unknown[])
        .map((e) => (isRecord(e) && typeof e["name"] === "string" ? e["name"] : null))
        .filter((n): n is string => n !== null)
    : Object.keys(isRecord(out["entities"]) ? (out["entities"] as Record<string, unknown>) : {});
  for (const entityName of entityNames) {
    const entityPerms: Record<string, unknown> = isRecord(permissions[entityName])
      ? { ...(permissions[entityName] as Record<string, unknown>) }
      : Object.fromEntries(
          ["list", "read", "create", "update", "delete"].map((op) => [op, { roles: [] }]),
        );
    const graftGrant = (grant: unknown): unknown => {
      if (!isRecord(grant) || !Array.isArray(grant["roles"])) return grant;
      const merged = [...(grant["roles"] as unknown[])];
      for (const role of ensureRoles) {
        if (!merged.includes(role)) merged.push(role);
      }
      return { ...grant, roles: merged };
    };
    for (const [op, grant] of Object.entries(entityPerms)) {
      // `transitions` is a record of named grants (lifecycle endpoints). `fields` never gains a
      // read or an update for a grafted role, so classification redaction stays fail-closed for
      // it — but see `graftFieldCreateArms`, which the entity `create` graft below makes necessary.
      if (op === "transitions" && isRecord(grant)) {
        entityPerms[op] = Object.fromEntries(
          Object.entries(grant).map(([name, t]) => [name, graftGrant(t)]),
        );
        continue;
      }
      if (op === "fields") continue;
      entityPerms[op] = graftGrant(grant);
    }
    const createGrant = entityPerms["create"];
    if (
      isRecord(entityPerms["fields"]) &&
      isRecord(createGrant) &&
      Array.isArray(createGrant["roles"])
    ) {
      entityPerms["fields"] = graftFieldCreateArms(
        entityPerms["fields"],
        createGrant["roles"],
        ensureRoles,
      );
    }
    permissions[entityName] = entityPerms;
  }
  out["permissions"] = permissions;
  return out;
}

export async function designManifest(opts: {
  provider: DesignCompletionProvider;
  description: string;
  /**
   * The tenant this design is for. It is the `tenantId` on every provider request — which used to
   * be the constant `"operate-design"` for every tenant, so a provider's per-tenant accounting,
   * abuse limits or audit trail could not tell two tenants apart — and the tenant `spend` charges.
   */
  tenantId: string;
  /**
   * The opaque identifier the provider is sent in place of `tenantId` (ADR-0456), stamped onto
   * every attempt's request. Optional here because this function is also driven directly by tests;
   * `buildDesignDesigner`, the one production caller, requires its source and says `null` out loud.
   */
  tenantPseudonym?: string;
  /**
   * Charges each attempt against the tenant's month **before** the call, at the estimate, and
   * settles it with the actual cost after. Absent leaves the month to the caller, which is the
   * behaviour this replaced: a read of the month before the run and a write after it, between
   * which any number of concurrent runs could spend the same headroom.
   */
  spend?: DesignSpend;
  /**
   * The pack this design extends, or `null` for a deployment that serves no named pack.
   *
   * Required and nullable: see `buildDesignSystemPrompt`. The costly direction is a caller that
   * omits it on a deployment that *does* serve a pack, which produces a standalone manifest whose
   * activation replaces the tenant's ERP — so the compiler asks rather than defaulting.
   */
  parentPack: DesignParentPack | null;
  /**
   * The proposal this design revises (ADR-0493). `description` is then the instruction, the model
   * is shown the base manifest, and an attempt that drops something the base declared is a
   * `revision_removed_content` failure unless the person allowed removals.
   */
  revision?: DesignRevision;
  name?: string;
  model?: string;
  maxTokens?: number;
  maxAttempts?: number;
  providerLabel?: string | null;
  ensureRoles?: readonly string[];
  /**
   * The per-request cost ceiling (ADR-0267). Absent leaves the pre-ceiling behaviour:
   * only the caller's monthly budget is consulted, between requests.
   */
  maxRequestDollars?: number;
  /**
   * The estimator's learned correction for this tenant, carried across restarts (ADR-0330).
   *
   * ADR-0311 made `reconcileRequestCost` feed the worst observed ratio back so the estimator stops
   * being optimistic, and left it in process memory — so a restart forgot it, in the direction that
   * *admits* requests it had learned to delay. Supplying it seeds the run; `onInflationObserved`
   * carries each reading back out to wherever it is kept.
   *
   * Optional, and 1 when absent, which is the pre-ADR-0330 behaviour exactly.
   */
  inflation?: number;
  onInflationObserved?: (ratio: number) => void | Promise<void>;
  onProgress?: DesignProgressListener;
}): Promise<DesignResult> {
  const providerLabel = opts.providerLabel ?? null;
  const maxAttempts = opts.maxAttempts ?? MAX_DESIGN_ATTEMPTS;
  const maxTokens = opts.maxTokens ?? DEFAULT_DESIGN_MAX_TOKENS;
  const onProgress = opts.onProgress;
  const diagnosis: DesignAttemptDiagnosis[] = [];

  const emit = (progress: DesignProgress): void => {
    if (onProgress === undefined) return;
    try {
      onProgress(progress);
    } catch {
      // Progress is observational: a caller's listener must never abort a design run.
    }
  };

  const fail = (
    failure: DesignFailureKind,
    failIssues: readonly string[],
    attempts: number,
    usage: DesignUsage | null,
  ): DesignResult => ({
    ok: false,
    manifest: null,
    manifestHash: null,
    issues: failIssues,
    attempts,
    providerLabel,
    usage,
    failure,
    fault: DESIGN_FAILURE_FAULT[failure],
    recovery: null,
    diagnosis,
  });

  if (opts.description.length > MAX_DESIGN_DESCRIPTION_CHARS) {
    return fail(
      "description_too_long",
      [
        `description is ${opts.description.length} chars; the limit is ${MAX_DESIGN_DESCRIPTION_CHARS}`,
      ],
      0,
      null,
    );
  }

  const ceiling: PerRequestCostCeiling | null =
    opts.maxRequestDollars !== undefined ? { maxDollars: opts.maxRequestDollars } : null;
  const pricing = opts.provider.pricing;
  if ((ceiling !== null || opts.spend !== undefined) && pricing === undefined) {
    // Fail closed: a configured ceiling that cannot be computed is not a ceiling. Sending
    // the request anyway would re-open exactly the hole the ceiling was added to close.
    return fail(
      ceiling !== null ? "request_cost_ceiling" : "monthly_budget_exhausted",
      ["a cost ceiling is configured but the provider publishes no pricing"],
      0,
      null,
    );
  }

  // Read before any call: a base the kernel cannot read, or one that cannot come back whole within
  // the output budget, is refused here and costs nothing.
  const revision = opts.revision;
  let revisionBase: Manifest | null = null;
  let previousJson = "";
  if (revision !== undefined) {
    revisionBase = parseRevisionBase(revision.previous);
    if (revisionBase === null) {
      return fail(
        "revision_base_unreadable",
        [
          "the proposal being revised no longer parses as a manifest, so it cannot be shown to the model",
        ],
        0,
        null,
      );
    }
    previousJson = JSON.stringify(revision.previous);
    const limit = revisionBaseLimitChars(maxTokens, MAX_DESIGN_RESPONSE_CHARS);
    if (previousJson.length > limit) {
      return fail(
        "revision_base_too_large",
        [
          `the proposal being revised is ${previousJson.length.toString()} characters of JSON; a revision answers with the whole manifest, and ${limit.toString()} is the most this deployment's output budget can return`,
        ],
        0,
        null,
      );
    }
    // The character bound prices every character at 3.5 to a token, which over-counts Latin JSON
    // and under-counts Arabic, about two characters a token. A base carrying its Arabic labels
    // (ADR-0558) is therefore also held to the script-aware reading, the one the cost ceiling uses.
    const baseTokens = revisionBaseTokens(previousJson);
    if (baseTokens > maxTokens) {
      return fail(
        "revision_base_too_large",
        [
          `the proposal being revised is about ${baseTokens.toString()} tokens of JSON; a revision answers with the whole manifest, and this deployment's output budget is ${maxTokens.toString()} tokens`,
        ],
        0,
        null,
      );
    }
  }

  const userPrompt =
    revision !== undefined
      ? buildRevisionUserPrompt({
          instruction: opts.description,
          previousJson,
          allowRemovals: revision.allowRemovals,
        })
      : [
          "Design a CrossEngin manifest for this business:",
          "",
          opts.description,
          ...(opts.name !== undefined ? ["", `Application name: ${opts.name}`] : []),
        ].join("\n");
  const messages: LlmMessage[] = [
    { role: "system", content: buildDesignSystemPrompt({ parentPack: opts.parentPack }) },
    { role: "user", content: userPrompt },
  ];
  const sessionId = `design-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  let attempts = 0;
  let issues: readonly string[] = [];
  let failure: DesignFailureKind = "provider_error";
  let usage: DesignUsage | null = null;
  // Raised whenever a settled request cost more than it was estimated to, so the next
  // attempt in this run is priced against what this model actually does rather than
  // against the same optimistic guess. Seeded from the caller (ADR-0330), because a restart
  // otherwise forgets the correction in the direction that admits a request it had learned to
  // delay. Never below 1: a factor under 1 would *deflate* an estimate that feeds a ceiling.
  let inflation = Math.max(1, opts.inflation ?? 1);
  let sealed = false;

  while (attempts < maxAttempts && !sealed) {
    attempts += 1;
    const attemptNumber = attempts;
    const record = (
      kind: DesignFailureKind,
      reason: readonly string[],
      outputChars: number,
      shape: DesignOutputShape | null,
      wrapper: DesignOutputWrapper | null,
      terminal = false,
    ): void => {
      issues = reason;
      failure = kind;
      diagnosis.push({
        attempt: attemptNumber,
        failure: kind,
        fault: DESIGN_FAILURE_FAULT[kind],
        shape,
        wrapper,
        outputChars,
        issues: reason,
      });
      // A terminal failure is not followed by a retry, so announcing one would be a lie.
      if (terminal || attemptNumber >= maxAttempts) return;
      emit({
        phase: "retrying",
        attempt: attemptNumber,
        maxAttempts,
        outputChars,
        issues: reason,
        failure: kind,
        ...(shape !== null ? { shape } : {}),
        ...(wrapper !== null ? { wrapper } : {}),
      });
    };
    emit({
      phase: "generating",
      attempt: attemptNumber,
      maxAttempts,
      outputChars: 0,
      issues: [],
    });
    const request: CompletionRequest = {
      task: "planner",
      messages: [...messages],
      maxTokens,
      jsonMode: true,
      tenantId: opts.tenantId,
      ...(opts.tenantPseudonym !== undefined ? { tenantPseudonym: opts.tenantPseudonym } : {}),
      sessionId,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    };

    let meter: StreamCostMeter | null = null;
    let estimatedDollars = 0;
    // What the input alone is estimated at: the charge for an attempt that failed before a single
    // output token arrived, when the provider never reported a usage.
    let inputOnlyDollars = 0;
    if ((ceiling !== null || opts.spend !== undefined) && pricing !== undefined) {
      const estimateInput = {
        pricing,
        promptChars: request.messages.reduce((n, m) => n + m.content.length, 0),
        // The script-aware reading beside the character count (ADR-0330), which takes the greater
        // of the two — so supplying the text can only ever raise the figure. This is the half of
        // ADR-0311's CJK note that reaches production: `.length` under-counts an ideographic
        // prompt by more than 4x, and under-counting is the direction that *admits* a request the
        // ceiling exists to refuse.
        promptText: request.messages.map((m) => m.content),
        maxOutputTokens: maxTokens,
        inflation,
      };
      const estimate = ceiling !== null ? admitRequestCost(ceiling, estimateInput) : null;
      if (estimate !== null && estimate.outcome === "refuse") {
        // Terminal, not retryable: the prompt only ever grows across attempts, so the
        // next estimate cannot come out lower than this one.
        record("request_cost_ceiling", [estimate.reason], 0, null, null, true);
        break;
      }
      const bounded = estimate?.estimate ?? estimateRequestCost(estimateInput);
      if (bounded.kind === "bounded") {
        estimatedDollars = bounded.dollars;
        const inputOnly = estimateRequestCost({ ...estimateInput, maxOutputTokens: 0 });
        inputOnlyDollars = inputOnly.kind === "bounded" ? inputOnly.dollars : bounded.dollars;
        if (ceiling !== null) {
          meter = new StreamCostMeter({ pricing, ceiling, inputTokens: bounded.inputTokens });
        }
      }
    }

    let reservation: DesignSpendReservation | null = null;
    if (opts.spend !== undefined) {
      let refusal: string | null = null;
      try {
        reservation = await opts.spend(estimatedDollars);
        if (reservation === null) {
          refusal = `the monthly AI design budget cannot absorb this request's estimated $${estimatedDollars.toFixed(4)}`;
        }
      } catch (err) {
        refusal = `the monthly AI design budget could not be charged (${err instanceof Error ? err.message : String(err)}); no request was sent`;
      }
      if (refusal !== null) {
        // Terminal: the month only fills up, so the next attempt's reservation is no smaller.
        record("monthly_budget_exhausted", [refusal], 0, null, null, true);
        break;
      }
    }

    let text = "";
    let oversized = false;
    let overCost = false;
    let turnCost: number | null = null;
    let lastEmittedChars = 0;
    let streamError: unknown = null;
    try {
      for await (const chunk of opts.provider.complete(request)) {
        if (chunk.kind === "text") {
          text += chunk.text;
          if (meter !== null && meter.accrueChars(chunk.text.length) === "abort") {
            overCost = true;
            break;
          }
          if (text.length > MAX_DESIGN_RESPONSE_CHARS) {
            oversized = true;
            break;
          }
          if (text.length - lastEmittedChars >= DESIGN_PROGRESS_CHARS_STEP) {
            lastEmittedChars = text.length;
            emit({
              phase: "generating",
              attempt: attemptNumber,
              maxAttempts,
              outputChars: text.length,
              issues: [],
            });
          }
        } else if (chunk.kind === "usage_final") {
          turnCost = chunk.usage.cost;
          usage = addUsage(usage, chunk.usage);
        }
      }
    } catch (err) {
      streamError = err;
    }

    if (reservation !== null) {
      // The provider's own figure when it reported one. Otherwise an estimate, and the direction
      // is deliberate: a stream abandoned on the meter is charged what the meter counted, one that
      // produced output and then broke keeps the whole reservation (`maxTokens` bounds what it can
      // have been billed), and one that produced nothing is charged its input — a provider that
      // refused the request bills nothing, but one that timed out mid-generation has read it.
      const actual =
        turnCost ??
        (overCost && meter !== null
          ? meter.dollars
          : text.length > 0
            ? reservation.dollars
            : inputOnlyDollars);
      try {
        await reservation.settle(actual);
      } catch (err) {
        // The reservation stands, which over-counts by the difference: the safe direction for a
        // ledger whose under-count is the hole this exists to close.
        console.warn(
          "[ai-design] could not settle the monthly charge; the reservation stands",
          err,
        );
      }
    }

    if (streamError !== null) {
      record(
        "provider_error",
        [
          `provider error: ${streamError instanceof Error ? streamError.message : String(streamError)}`,
        ],
        text.length,
        null,
        null,
      );
      continue;
    }

    if (overCost && meter !== null) {
      // The stream was abandoned, so no `usage_final` ever arrived — but those tokens were
      // generated and will be billed, so the meter's own figure stands in for them rather
      // than reporting the attempt as free.
      usage = addUsage(usage, {
        inputTokens: 0,
        outputTokens: meter.outputTokens,
        cost: meter.dollars,
      });
      record(
        "response_cost_ceiling",
        [
          `response was abandoned at an estimated $${meter.dollars.toFixed(4)}, over the per-request ceiling of $${(ceiling?.maxDollars ?? 0).toFixed(4)}`,
        ],
        text.length,
        null,
        null,
      );
      messages.push({
        role: "user",
        content:
          "Your previous response was too expensive to finish. Respond with ONLY one compact JSON manifest object.",
      });
      continue;
    }

    if (turnCost !== null && ceiling !== null) {
      const verdict = reconcileRequestCost({
        ceiling,
        estimatedDollars,
        actualDollars: turnCost,
      });
      if (verdict.ratio !== undefined) {
        if (verdict.kind !== "within_estimate") {
          inflation = Math.max(inflation, verdict.ratio);
        }
        // Reported for **every** verdict including `within_estimate`, because that arm is the only
        // observation that can *relax* a stored high-water mark. Reporting only the bad ones would
        // make the mark rise forever and pin a tenant pessimistically on one outlier (ADR-0330).
        try {
          await opts.onInflationObserved?.(verdict.ratio);
        } catch (err) {
          // A failed observation costs a correction, never the design. The next settled request
          // re-derives the same ratio, so this is delayed rather than lost.
          console.warn("[ai-design] could not record the cost ratio", err);
        }
      }
      // An actual cost over the cap means the estimator does not model this model, so stop
      // after this attempt. The attempt itself is still read out below: the money is spent,
      // and throwing away a manifest that turned out valid would waste it for nothing.
      if (verdict.kind === "over_ceiling") sealed = true;
    }

    if (oversized) {
      record(
        "response_too_long",
        [`model response exceeded ${MAX_DESIGN_RESPONSE_CHARS} chars`],
        text.length,
        null,
        null,
      );
      messages.push({
        role: "user",
        content:
          "Your previous response was too long. Respond with ONLY one compact JSON manifest object.",
      });
      continue;
    }

    const classified = classifyDesignOutput(text);
    if (classified.shape !== "manifest_shaped_object" || classified.object === null) {
      // The `??` arm is unreachable — a manifest-shaped diagnosis always carries its
      // object — but `not_a_manifest` is the honest reading if that ever stops holding.
      const kind = designFailureForShape(classified.shape) ?? "not_a_manifest";
      record(kind, [classified.detail], text.length, classified.shape, classified.wrapper);
      // ADR-0330. This loop used to `continue` on **every** non-manifest shape, which is the blind
      // retry ADR-0311 warned about: an `array_not_object` is the model answering a *different
      // question*, and asking again collects the same wrong answer at the cost of another paid
      // call. `DESIGN_SHAPE_RETRIABILITY` draws the line on "did the model understand the
      // question" rather than on "will it recur", so a broken-syntax failure is retried and a
      // confident answer to something else is not.
      if (DESIGN_SHAPE_RETRIABILITY[classified.shape] === "wrong_question") {
        break;
      }
      messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
      messages.push({
        role: "user",
        content: correctiveForShape(classified.shape, classified.wrapper),
      });
      continue;
    }

    emit({
      phase: "validating",
      attempt: attemptNumber,
      maxAttempts,
      outputChars: text.length,
      issues: [],
      shape: classified.shape,
      wrapper: classified.wrapper,
    });

    const normalized = ensureRolesInManifest(
      normalizeGeneratedManifest(
        classified.object,
        opts.name !== undefined ? { name: opts.name } : {},
      ),
      opts.ensureRoles ?? [],
      opts.parentPack?.labels.roles ?? {},
    );
    const parsed = ManifestSchema.safeParse(normalized);
    if (!parsed.success) {
      record(
        "schema_invalid",
        parsed.error.issues
          .slice(0, MAX_FEEDBACK_ISSUES)
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`),
        text.length,
        classified.shape,
        classified.wrapper,
      );
      messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
      messages.push({ role: "user", content: correctiveMessage(issues) });
      continue;
    }

    const manifest: Manifest = parsed.data;
    const lineageIssues = [
      ...parentLineageIssues(manifest, opts.parentPack),
      ...designJobIssues(manifest, opts.parentPack),
    ];
    if (lineageIssues.length > 0) {
      record(
        "cross_validation_failed",
        lineageIssues,
        text.length,
        classified.shape,
        classified.wrapper,
      );
      messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
      messages.push({ role: "user", content: correctiveMessage(issues) });
      continue;
    }
    let crossIssues: readonly string[];
    try {
      const result = tryValidateManifest(manifest);
      // After validation, so the removal check runs on a manifest the platform accepts and a
      // corrective message about removals is never mixed with one about broken references.
      const moneyIssues = result.ok
        ? [
            ...moneyMarkerIssues(manifest),
            ...designErasureIssues(manifest),
            ...designReportTimeFieldIssues(manifest),
            ...designFunnelStepIssues(manifest),
          ]
        : [];
      if (moneyIssues.length > 0) {
        record(
          "cross_validation_failed",
          moneyIssues.slice(0, MAX_FEEDBACK_ISSUES),
          text.length,
          classified.shape,
          classified.wrapper,
        );
        messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
        messages.push({ role: "user", content: correctiveMessage(issues) });
        continue;
      }
      const removals =
        result.ok && revision !== undefined && revisionBase !== null && !revision.allowRemovals
          ? revisionRemovals(revisionBase, manifest)
          : [];
      if (removals.length > 0) {
        record(
          "revision_removed_content",
          removals
            .slice(0, MAX_FEEDBACK_ISSUES)
            .map((r) => `revision removed ${formatRevisionRemoval(r)}`),
          text.length,
          classified.shape,
          classified.wrapper,
        );
        messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
        messages.push({ role: "user", content: removalCorrectiveMessage(removals) });
        continue;
      }
      // Labels last (ADR-0558): after the removal check, because a revision that dropped a field it
      // may not drop usually left the field's label behind, and "put the field back" is the
      // corrective that fixes both — "this label names nothing" would teach the model to delete it.
      const labelIssues = result.ok
        ? designLabelIssues(manifest, {
            parent: opts.parentPack?.labels ?? null,
            graftedRoles: graftedRoleNames(classified.object, opts.ensureRoles ?? []),
          })
        : [];
      if (labelIssues.length > 0) {
        record(
          "cross_validation_failed",
          labelIssues.slice(0, MAX_FEEDBACK_ISSUES),
          text.length,
          classified.shape,
          classified.wrapper,
        );
        messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
        messages.push({ role: "user", content: correctiveMessage(issues) });
        continue;
      }
      if (result.ok) {
        diagnosis.push({
          attempt: attemptNumber,
          failure: null,
          fault: null,
          shape: classified.shape,
          wrapper: classified.wrapper,
          outputChars: text.length,
          issues: [],
        });
        return {
          ok: true,
          manifest: manifest as unknown as Record<string, unknown>,
          manifestHash: manifestHash(manifest),
          issues: [],
          attempts,
          providerLabel,
          usage,
          failure: null,
          fault: null,
          recovery: classified.wrapper,
          diagnosis,
        };
      }
      crossIssues = result.errors.slice(0, MAX_FEEDBACK_ISSUES).map((e) => e.message);
    } catch (err) {
      // validateManifest throws non-ManifestValidationError kinds (e.g. cycle errors) past tryValidateManifest
      crossIssues = [err instanceof Error ? err.message : String(err)];
    }
    record(
      "cross_validation_failed",
      crossIssues,
      text.length,
      classified.shape,
      classified.wrapper,
    );
    messages.push({ role: "assistant", content: truncate(text, MAX_ASSISTANT_ECHO_CHARS) });
    messages.push({ role: "user", content: correctiveMessage(issues) });
  }

  return fail(failure, issues, attempts, usage);
}

export function buildDesignDesigner(opts: {
  provider: DesignCompletionProvider;
  /**
   * The pack every design from this designer extends, or `null`. See `designManifest`. A function
   * when the parent differs by company (ADR-0523): a company assigned an industry pack extends its
   * pack, every other company the deployment's manifest, and the prompt has to name the one the
   * company's gateway will permit.
   */
  parentPack: DesignParentPack | null | ((tenantId: string) => Promise<DesignParentPack | null>);
  /**
   * Maps a tenant to the opaque pseudonym its provider requests carry (ADR-0456), or `null` when
   * the deployment has no source for one — in which case no tenant identifier is sent at all.
   *
   * Required and nullable, not optional: an optional source defaulting to "send none" would make
   * forgetting it indistinguishable from a deployment that has no secret (ADR-0386's dropped
   * field), and the boot line that reports the choice would then describe the wrong one.
   */
  tenantPseudonymFor: ((tenantId: string) => string) | null;
  model?: string;
  maxTokens?: number;
  providerLabel?: string | null;
  ensureRoles?: readonly string[];
  maxRequestDollars?: number;
  /**
   * The deployment's monthly budget, charged per attempt before each call. Also the source of the
   * per-tenant estimator correction (ADR-0330), which until this was built and read by nothing.
   */
  budget?: DesignerBudget;
  onProgress?: DesignProgressListener;
}): ManifestDesigner {
  return async (input: {
    tenantId: string;
    description: string;
    name?: string;
    revision?: DesignRevision;
    onProgress?: DesignProgressListener;
  }): Promise<DesignResult> => {
    // A per-call listener replaces the builder-level one rather than composing with it,
    // so one invocation's progress never leaks into another caller's stream.
    const listener = input.onProgress ?? opts.onProgress;
    const budget = opts.budget;
    const inflation =
      budget?.inflationFor !== undefined ? await budget.inflationFor(input.tenantId) : undefined;
    return designManifest({
      provider: opts.provider,
      description: input.description,
      tenantId: input.tenantId,
      parentPack:
        typeof opts.parentPack === "function"
          ? await opts.parentPack(input.tenantId)
          : opts.parentPack,
      ...(opts.tenantPseudonymFor !== null
        ? { tenantPseudonym: opts.tenantPseudonymFor(input.tenantId) }
        : {}),
      ...(budget !== undefined
        ? { spend: (dollars: number) => budget.reserve(input.tenantId, dollars) }
        : {}),
      ...(inflation !== undefined ? { inflation } : {}),
      ...(budget?.observeInflation !== undefined
        ? {
            onInflationObserved: (ratio: number) =>
              budget.observeInflation?.(input.tenantId, ratio),
          }
        : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts.providerLabel !== undefined ? { providerLabel: opts.providerLabel } : {}),
      ...(opts.ensureRoles !== undefined ? { ensureRoles: opts.ensureRoles } : {}),
      ...(opts.maxRequestDollars !== undefined
        ? { maxRequestDollars: opts.maxRequestDollars }
        : {}),
      ...(listener !== undefined ? { onProgress: listener } : {}),
    });
  };
}

/**
 * Where the price a provider charges came from. It decides whether a cost ceiling bounds anything:
 * a ceiling over a model priced at $0 is satisfied by every request, so it reads as enforced and
 * enforces nothing.
 */
export const AI_PRICING_PROVENANCES = [
  "catalogue",
  "declared",
  "self_hosted_free",
  "unpriced",
] as const;
export type AiPricingProvenance = (typeof AI_PRICING_PROVENANCES)[number];

/** A price an operator declares for the configured model, USD per million tokens. */
export interface DeclaredModelPrice {
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  /** Absent: charged at the input rate, which over-counts a cached read — the safe direction. */
  readonly cachedInputUsdPerMillion?: number;
}

/**
 * Where a design request goes, as far as this process can tell: `self_hosted` for the local arm,
 * `vendor` for Anthropic and OpenAI's own API (`api.openai.com` and its regional hosts, ADR-0461),
 * and `unknown` for any other OpenAI base URL, which
 * may be vLLM on the next box or a proxy to a vendor — the same ambiguity `unpriced` records.
 * Read by the tenant-pseudonym boot line, whose consequence clause is true of a vendor only.
 */
export type AiProviderEndpoint = "self_hosted" | "vendor" | "unknown";

/**
 * The body field a provider carries the tenant pseudonym under (ADR-0456, ADR-0461): Anthropic's
 * `metadata.user_id`, the OpenAI-compatible `user`, or `safety_identifier` on `api.openai.com`.
 * Read off the built provider rather than re-derived from the environment, so the boot line names
 * the field the requests really carry.
 */
export type AiTenantPseudonymField = "metadata.user_id" | "user" | "safety_identifier";

export interface DesignProviderBuild {
  readonly provider: DesignCompletionProvider;
  readonly providerLabel: string;
  readonly endpoint: AiProviderEndpoint;
  readonly pseudonymField: AiTenantPseudonymField;
  readonly model: string;
  readonly pricing: AiPricingProvenance;
  /** The date the catalogue price was last checked, when `pricing` is `catalogue`. */
  readonly pricingAsOf: string | null;
}

export interface DesignProviderBuildOptions {
  readonly model?: string;
  /** See `startInactivityWatchdog`; absent is the provider default. */
  readonly inactivityTimeoutMs?: number;
  readonly declaredPrice?: DeclaredModelPrice;
}

/**
 * The self-hosted endpoint, following the Architect CLI's convention: `LOCAL_LLM_BASE_URL`, or
 * `OLLAMA_BASE_URL` for an Ollama box. Empty means unset, the same reading `OPENAI_BASE_URL` gets.
 * Returning `"malformed"` keeps a typo from falling through to a cloud vendor.
 */
function resolveLocalBaseUrl(
  env: NodeJS.ProcessEnv,
):
  | { readonly kind: "absent" }
  | { readonly kind: "malformed"; readonly raw: string }
  | { readonly kind: "present"; readonly baseUrl: string } {
  const raw = env["LOCAL_LLM_BASE_URL"] ?? env["OLLAMA_BASE_URL"] ?? "";
  if (raw.length === 0) return { kind: "absent" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { kind: "malformed", raw };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "malformed", raw };
  }
  return { kind: "present", baseUrl: raw };
}

export function buildDesignProviderFromEnv(
  env: NodeJS.ProcessEnv,
  opts?: DesignProviderBuildOptions,
): DesignProviderBuild | null {
  const declared = opts?.declaredPrice;
  const timeout =
    opts?.inactivityTimeoutMs !== undefined
      ? { inactivityTimeoutMs: opts.inactivityTimeoutMs }
      : {};
  const cachedRate = (d: DeclaredModelPrice): number =>
    d.cachedInputUsdPerMillion ?? d.inputUsdPerMillion;
  // Self-hosted first, and refused outright when its base URL is unusable. Unlike an API key, a
  // local base URL has exactly one meaning in this process — "run the model on our own hardware" —
  // so honouring a stray ANTHROPIC_API_KEY instead would ship the tenant's business description to
  // a vendor the operator deliberately opted out of.
  const local = resolveLocalBaseUrl(env);
  if (local.kind === "malformed") return null;
  if (local.kind === "present") {
    // No catalogue to gate against: a local server names its own models. Undeclared, its price is
    // zero per token, so no cost ceiling bounds it — which the boot line says rather than implies.
    const model: string =
      opts?.model !== undefined && opts.model.length > 0 ? opts.model : DEFAULT_LOCAL_MODEL;
    const apiKey = env["LOCAL_LLM_API_KEY"];
    const provider = new LocalLlmProvider({
      defaultModel: model,
      baseUrl: local.baseUrl,
      ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
      ...timeout,
      ...(declared !== undefined
        ? {
            pricingOverride: {
              inputPerMillionTokens: declared.inputUsdPerMillion,
              outputPerMillionTokens: declared.outputUsdPerMillion,
              cachedInputPerMillionTokens: cachedRate(declared),
            },
          }
        : {}),
    });
    return {
      provider,
      providerLabel: `local/${model}`,
      endpoint: "self_hosted",
      pseudonymField: "user",
      model,
      pricing: declared !== undefined ? "declared" : "self_hosted_free",
      pricingAsOf: null,
    };
  }
  const anthropicKey = env["ANTHROPIC_API_KEY"];
  if (anthropicKey !== undefined && anthropicKey.length > 0) {
    const model: AnthropicModel =
      opts?.model !== undefined && isAnthropicModel(opts.model) ? opts.model : "claude-sonnet-4-6";
    const provider = new AnthropicProvider({
      apiKey: anthropicKey,
      defaultModel: model,
      ...timeout,
      ...(declared !== undefined
        ? {
            pricingOverride: {
              inputUsdPerMillion: declared.inputUsdPerMillion,
              cachedInputUsdPerMillion: cachedRate(declared),
              outputUsdPerMillion: declared.outputUsdPerMillion,
              // Anthropic bills a cache write at 1.25x its input rate; a declared price carries no
              // separate figure, so the published multiplier is applied to the declared one.
              cacheWriteUsdPerMillion: declared.inputUsdPerMillion * 1.25,
            },
          }
        : {}),
    });
    return {
      provider,
      providerLabel: `anthropic/${model}`,
      endpoint: "vendor",
      pseudonymField: "metadata.user_id",
      model,
      pricing: declared !== undefined ? "declared" : "catalogue",
      pricingAsOf: declared !== undefined ? null : ANTHROPIC_PRICING_AS_OF,
    };
  }
  const openaiKey = env["OPENAI_API_KEY"];
  if (openaiKey !== undefined && openaiKey.length > 0) {
    const baseUrl = env["OPENAI_BASE_URL"];
    const baseUrlSet = baseUrl !== undefined && baseUrl.length > 0;
    // A custom base URL means a self-hosted or proxied endpoint, whose model ids have
    // nothing to do with OpenAI's catalogue — validating against it there would silently
    // rewrite `qwen2.5:14b` to `gpt-4o` and ask Ollama for a model it does not have. "Custom" is
    // the provider's own predicate (ADR-0461), so `OPENAI_BASE_URL=https://api.openai.com/` or a
    // regional OpenAI host is not custom here while the provider treats it as OpenAI.
    const custom = baseUrlSet && isCustomOpenAiBaseUrl(baseUrl);
    const model: string =
      opts?.model !== undefined && (custom || isOpenAiChatModel(opts.model))
        ? opts.model
        : "gpt-4o";
    const provider = new OpenAiProvider({
      apiKey: openaiKey,
      defaultModel: model,
      ...(baseUrlSet ? { baseUrl } : {}),
      ...timeout,
      ...(declared !== undefined
        ? {
            pricingOverride: {
              inputUsdPerMillion: declared.inputUsdPerMillion,
              cachedInputUsdPerMillion: cachedRate(declared),
              outputUsdPerMillion: declared.outputUsdPerMillion,
            },
          }
        : {}),
    });
    // A custom endpoint's model is absent from a catalogue that describes `api.openai.com`, and
    // the provider prices it at 0 — which may be a bill (a proxy such as OpenRouter) or not (vLLM).
    // Nothing here can tell which, so it is `unpriced` and not `self_hosted_free`.
    const pricing: AiPricingProvenance =
      declared !== undefined ? "declared" : hasKnownPricing(model) ? "catalogue" : "unpriced";
    return {
      provider,
      providerLabel: `openai/${model}`,
      // Read off the built provider, the same predicate that chose the field below, so the line's
      // endpoint class and the field it names cannot disagree (ADR-0461).
      endpoint: provider.isCustomEndpoint ? "unknown" : "vendor",
      pseudonymField: provider.endUserField,
      model,
      pricing,
      pricingAsOf: pricing === "catalogue" ? OPENAI_PRICING_AS_OF : null,
    };
  }
  return null;
}
