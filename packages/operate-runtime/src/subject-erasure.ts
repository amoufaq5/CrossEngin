import type { IncomingRequest, ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerOutput, HandlerRegistry } from "@crossengin/api-gateway-runtime";
import { rbacCheck, type Principal } from "@crossengin/auth";
import { sha256 } from "@crossengin/crypto";
import type { SubjectAccessRequest, SubjectAccessStatus } from "@crossengin/data-lineage";
import { resolvedFields } from "@crossengin/kernel/ddl";
import {
  dataSubjectIdentifiers,
  erasureReplacementFor,
  erasureReplacementValue,
  type DataSubjectIdentifier,
  type Manifest,
} from "@crossengin/kernel/manifest";
import type { Entity, EntityErasure, OnDelete } from "@crossengin/types/meta-schema";

import { authPrincipal } from "./handlers.js";
import { canonicalJson } from "./license.js";
import { routeFromSpec, type RouteSpec } from "./operations.js";
import {
  collectSubjectSections,
  subjectAccessGrantRefusals,
  type ReadBudget,
  type SubjectAccessContext,
  type SubjectAccessRefusal,
  type SubjectAccessSection,
} from "./subject-access.js";
import type { EntityRecord } from "./store.js";

/*
 * One person's GDPR Article 17 erasure inside a tenant (ADR-0615): the plan, and the act.
 *
 * **Which records.** The export's walk (ADR-0488): the records each identifier matches, the records
 * owned by them over cascade relations, and one plain hop of records that reference them. The walk is
 * the same function, so an export and an erasure cannot disagree about which records concern a person.
 * Records in the first two groups are the person's and their entity's `erasure` declaration decides
 * what happens to each; records in the third are about something else and are left alone — the
 * reference survives an anonymised record, and a deleted record's references are decided by the
 * relation's own `onDelete`, which the plan reads in advance so a `restrict` is refused before
 * anything is written rather than half-way through.
 *
 * **Refused, never guessed.** An entity the walk reaches as the person's own that declares nothing
 * stops the erasure by name. So does a section the read ceiling cut short (a partial erasure would
 * claim a completeness it does not have), a field the executor cannot read (the export's rule — it
 * never withholds), and an entity the executor may not delete or update.
 *
 * **As the verifying person, through the gateway's handlers.** Each write is dispatched into the
 * handler registry as the person executing it, so every check their own request would meet applies —
 * the write mask, the document locks, the guards — and every write leaves its audit row, with its
 * values withheld (`runAsSubjectErasure`). There is no bypass: a field the law requires erasing that
 * the executor's grants refuse is a role the controller grants, and a subject-access grant that could
 * write any classified field in the tenant would be a far wider privilege than erasing one person.
 */

/** What the executor dispatches into. Built by `compileOperateServer` from its own registry. */
export interface SubjectErasureEntityOps {
  readonly handlers: HandlerRegistry;
  readonly routeSpecs: readonly RouteSpec[];
  /** `CompiledOperateServer.atomically`; `null` when the store cannot open one transaction. */
  readonly atomically: (<T>(tenantId: string, fn: () => Promise<T>) => Promise<T>) | null;
}

export const SUBJECT_ERASURE_OUTCOMES = ["deleted", "anonymised", "retained"] as const;
export type SubjectErasureOutcome = (typeof SUBJECT_ERASURE_OUTCOMES)[number];

export interface SubjectErasurePlanEntry {
  readonly entity: string;
  readonly recordId: string;
  readonly relation: "subject" | "owned";
  readonly outcome: SubjectErasureOutcome;
  /** For `anonymised`: the fields replaced. */
  readonly fields?: readonly string[];
  /** For `retained`, and an `anonymised` record kept under one: the obligation that keeps it. */
  readonly obligation?: string;
  /** The entity's one-line reason, from its declaration. */
  readonly reason: string;
}

export interface SubjectErasurePlanReference {
  readonly entity: string;
  readonly recordId: string;
  /** `<field> -> <target entity>`. */
  readonly via: string;
  /** What the erasure does to the reference: nothing, or the relation's `set_null` clears it. */
  readonly afterErasure: "unchanged" | "reference_cleared";
}

export interface SubjectErasurePlan {
  readonly identifiers: readonly { readonly entity: string; readonly field: string }[];
  readonly entries: readonly SubjectErasurePlanEntry[];
  readonly referencing: readonly SubjectErasurePlanReference[];
  readonly counts: {
    readonly deleted: number;
    readonly anonymised: number;
    readonly retained: number;
    readonly referencing: number;
  };
  /** sha256 over the plan's canonical JSON: what `erase` must be given, so it runs exactly this plan. */
  readonly planSha256: string;
}

/** What the proof writer is handed — the manifest of the act, with no person's value in it. */
export interface SubjectErasureProofInput {
  readonly tenantId: string;
  readonly requestId: string;
  readonly executedAt: string;
  readonly executedBy: string;
  readonly approvedBy: string;
  readonly subject: {
    readonly identifiers: readonly { readonly entity: string; readonly field: string }[];
    readonly identifierDigest: string;
    readonly digestKeyVersion: number;
  };
  readonly entries: readonly {
    readonly entity: string;
    readonly recordId: string;
    readonly relation: "subject" | "owned";
    readonly outcome: SubjectErasureOutcome;
    readonly fields?: readonly string[];
    readonly obligation?: string;
  }[];
  readonly referencing: readonly {
    readonly entity: string;
    readonly recordId: string;
    readonly via: string;
  }[];
}

/**
 * The deployment's half: the proof and the request's completion, written **inside** the erasure's own
 * transaction so the records, the proof and the request's status commit together or not at all.
 */
export interface SubjectErasureWiring {
  /** The proof's identity, computed the way `finishWithin` will store it — for the act's record. */
  describe(proof: SubjectErasureProofInput): {
    readonly manifestSha256: string;
    readonly tombstoneId: string;
  };
  /**
   * Stores and anchors the proof and moves the request to `complete`. `request: null` when the
   * request was no longer in a state the completion is decided from; the caller then rolls back.
   * Throws to roll back.
   */
  finishWithin(input: {
    readonly proof: SubjectErasureProofInput;
    readonly from: readonly SubjectAccessStatus[];
    readonly completedAt: string;
    readonly completedBy: string;
  }): Promise<{
    readonly request: SubjectAccessRequest | null;
    readonly chainSequenceNumber: number;
  }>;
}

export type SubjectErasurePlanOutcome =
  | {
      readonly kind: "planned";
      readonly plan: SubjectErasurePlan;
      /** Where each record was found in the walk, so the deletes can run deepest first. */
      readonly order: ReadonlyMap<string, number>;
    }
  | { readonly kind: "refused"; readonly output: HandlerOutput };

/** The `onDelete` a reference field is governed by; an undeclared one is `restrict`, as the stores read it. */
function onDeleteFor(manifest: Manifest, entity: string, field: string, target: string): OnDelete {
  for (const rel of manifest.relations ?? []) {
    if (
      rel.kind === "many_to_one" &&
      rel.from === entity &&
      rel.field === field &&
      rel.to === target
    ) {
      return rel.onDelete ?? "restrict";
    }
    if (rel.kind === "one_to_many" && rel.from === target && rel.to === entity)
      return rel.onDelete ?? "restrict";
  }
  return "restrict";
}

/** The fields an entity's references live in: kept in the clear in the erasure's audit rows. */
function referenceFields(manifest: Manifest): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  const traits = manifest.traits ?? [];
  for (const entity of manifest.entities ?? []) {
    const set = new Set<string>();
    for (const f of resolvedFields(entity, traits))
      if (f.type.kind === "reference") set.add(f.name);
    out.set(entity.name, set);
  }
  return out;
}

/**
 * Each entity's fields withheld from the audit trail beside the sensitive-classified ones: its
 * `dataSubject` identifiers and the fields its erasure anonymises (ADR-0615). Read by the handlers.
 */
export function auditPersonalFieldIndex(
  manifest: Manifest,
): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  const add = (entity: string, field: string): void => {
    const set = out.get(entity) ?? new Set<string>();
    set.add(field);
    out.set(entity, set);
  };
  for (const id of dataSubjectIdentifiers(manifest)) add(id.entity, id.field);
  for (const entity of manifest.entities ?? []) {
    for (const f of entity.erasure?.anonymiseFields ?? []) add(entity.name, f);
  }
  return out;
}

function outcomeOf(erasure: EntityErasure): SubjectErasureOutcome {
  return erasure.action === "delete"
    ? "deleted"
    : erasure.action === "anonymise"
      ? "anonymised"
      : "retained";
}

function entryKey(a: { entity: string; recordId: string }): string {
  return `${a.entity}:${a.recordId}`;
}

function sortedByKey<T extends { entity: string; recordId: string }>(xs: readonly T[]): T[] {
  return [...xs].sort((a, b) =>
    entryKey(a) < entryKey(b) ? -1 : entryKey(a) > entryKey(b) ? 1 : 0,
  );
}

/** The plan's digest: requestId, identifiers, entries and references, canonical, no values anywhere. */
export function subjectErasurePlanSha256(
  requestId: string,
  plan: Omit<SubjectErasurePlan, "planSha256" | "counts">,
): string {
  return sha256(
    canonicalJson({
      format: "crossengin.subject-erasure-plan.v1",
      requestId,
      identifiers: [...plan.identifiers].sort((a, b) =>
        `${a.entity}.${a.field}`.localeCompare(`${b.entity}.${b.field}`),
      ),
      entries: sortedByKey(plan.entries),
      referencing: sortedByKey(plan.referencing),
    }),
  );
}

/**
 * The plan for one person: every record the walk reaches, what the erasure does to it, and what it
 * leaves alone. Reads only; writes nothing and records nothing.
 */
export async function planSubjectErasure(
  ctx: SubjectAccessContext,
  principal: ResolvedPrincipal,
  tenantId: string,
  requestId: string,
  identifiers: readonly DataSubjectIdentifier[],
  value: string,
): Promise<SubjectErasurePlanOutcome> {
  const budget: ReadBudget = { remaining: ctx.options.ceiling, rowsRead: 0 };
  const { sections, unreached } = await collectSubjectSections(
    ctx,
    tenantId,
    identifiers,
    value,
    budget,
  );
  const cut = sections.filter((s) => !s.complete).map((s) => s.entity);
  if (cut.length > 0 || unreached.length > 0) {
    return {
      kind: "refused",
      output: {
        kind: "json",
        status: 422,
        body: {
          error: "subject_erasure_incomplete",
          detail:
            "the person's records could not all be read within the read ceiling, and an erasure of part of them would claim to be complete; raise --subject-access-ceiling and plan again",
          incompleteSections: [...new Set(cut)].sort(),
          unreached,
        },
      },
    };
  }
  const auth = authPrincipal(principal, ctx.principalRoles);
  const readRefusals = subjectAccessGrantRefusals(ctx, auth, sections);
  if (readRefusals.length > 0) return { kind: "refused", output: grantRefused(readRefusals) };

  const byName = new Map<string, Entity>((ctx.manifest.entities ?? []).map((e) => [e.name, e]));
  const undeclared = new Set<string>();
  const entries: SubjectErasurePlanEntry[] = [];
  const own: { section: SubjectAccessSection; record: EntityRecord }[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    if (section.relation === "references") continue;
    for (const record of section.records) {
      const key = `${section.entity}:${String(record.id)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const erasure = byName.get(section.entity)?.erasure;
      if (erasure === undefined) {
        undeclared.add(section.entity);
        continue;
      }
      own.push({ section, record });
      entries.push({
        entity: section.entity,
        recordId: String(record.id),
        relation: section.relation,
        outcome: outcomeOf(erasure),
        ...(erasure.action === "anonymise"
          ? { fields: [...(erasure.anonymiseFields ?? [])].sort() }
          : {}),
        ...(erasure.obligation !== undefined ? { obligation: erasure.obligation } : {}),
        reason: erasure.reason,
      });
    }
  }
  if (undeclared.size > 0) {
    return {
      kind: "refused",
      output: {
        kind: "json",
        status: 422,
        body: {
          error: "subject_erasure_undeclared",
          detail:
            "the person's records include entities whose manifest says nothing about erasure, so the erasure cannot decide what to do with them; declare erasure on each",
          entities: [...undeclared].sort(),
        },
      },
    };
  }

  const writeRefusals = writeGrantRefusals(ctx, auth, own);
  if (writeRefusals.length > 0) return { kind: "refused", output: grantRefused(writeRefusals) };

  const deleted = new Set(entries.filter((e) => e.outcome === "deleted").map(entryKey));
  // A record the walk reached both as the person's own and as a referrer (an interview referencing the
  // application it is owned through) is decided by its own declaration, not left alone as a referrer.
  const ownKeys = new Set(entries.map(entryKey));
  const referencing: SubjectErasurePlanReference[] = [];
  const restricted: { entity: string; recordId: string; via: string }[] = [];
  for (const section of sections) {
    if (section.relation !== "references" || section.via.target === null) continue;
    const target = section.via.target;
    for (const record of section.records) {
      const named = record[section.via.field];
      const via = `${section.via.field} -> ${target}`;
      const recordId = String(record.id);
      if (ownKeys.has(`${section.entity}:${recordId}`)) continue;
      const targetDeleted = typeof named === "string" && deleted.has(`${target}:${named}`);
      if (!targetDeleted) {
        referencing.push({ entity: section.entity, recordId, via, afterErasure: "unchanged" });
        continue;
      }
      const rule = onDeleteFor(ctx.manifest, section.entity, section.via.field, target);
      if (rule === "restrict") restricted.push({ entity: section.entity, recordId, via });
      else
        referencing.push({
          entity: section.entity,
          recordId,
          via,
          afterErasure: "reference_cleared",
        });
    }
  }
  if (restricted.length > 0) {
    return {
      kind: "refused",
      output: {
        kind: "json",
        status: 409,
        body: {
          error: "subject_erasure_delete_restricted",
          detail:
            "records that the person's records are referenced by would block their deletion (the relation is restrict); declare anonymise on the referenced entity, or deal with these records first",
          references: sortedByKey(restricted),
        },
      },
    };
  }

  const identifierRefs = identifiers.map((i) => ({ entity: i.entity, field: i.field }));
  const planSha256 = subjectErasurePlanSha256(requestId, {
    identifiers: identifierRefs,
    entries,
    referencing,
  });
  return {
    kind: "planned",
    order: discoveryOrderOf(sections),
    plan: {
      identifiers: identifierRefs,
      entries: sortedByKey(entries),
      referencing: sortedByKey(referencing),
      counts: {
        deleted: entries.filter((e) => e.outcome === "deleted").length,
        anonymised: entries.filter((e) => e.outcome === "anonymised").length,
        retained: entries.filter((e) => e.outcome === "retained").length,
        referencing: referencing.length,
      },
      planSha256,
    },
  };
}

function grantRefused(refusals: readonly SubjectErasureGrantRefusal[]): HandlerOutput {
  return {
    kind: "json",
    status: 403,
    body: {
      error: "subject_erasure_grant_insufficient",
      detail:
        "the erasure would read or change records your roles cannot; an erasure never withholds and never writes past a grant, so grant the roles these refusals name and plan again",
      refusals,
    },
  };
}

export type SubjectErasureGrantRefusal =
  | SubjectAccessRefusal
  | {
      readonly entity: string;
      readonly reason: "entity_delete_not_granted" | "entity_update_not_granted";
    };

function writeGrantRefusals(
  ctx: SubjectAccessContext,
  principal: Principal,
  own: readonly { section: SubjectAccessSection; record: EntityRecord }[],
): readonly SubjectErasureGrantRefusal[] {
  const out = new Map<string, SubjectErasureGrantRefusal>();
  const byName = new Map<string, Entity>((ctx.manifest.entities ?? []).map((e) => [e.name, e]));
  for (const { section, record } of own) {
    const action = byName.get(section.entity)?.erasure?.action;
    if (action === undefined || action === "retain") continue;
    const operation = action === "delete" ? "delete" : "update";
    const decision = rbacCheck({
      principal,
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity: section.entity,
      operation,
      record,
      ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
    });
    if (!decision.allowed && !out.has(section.entity)) {
      out.set(section.entity, {
        entity: section.entity,
        reason: action === "delete" ? "entity_delete_not_granted" : "entity_update_not_granted",
      });
    }
  }
  return [...out.values()].sort((a, b) => a.entity.localeCompare(b.entity));
}

/** The token a record's anonymised field is marked with: 12 hex characters, deterministic per record. */
export function subjectErasureToken(
  tenantId: string,
  entity: string,
  recordId: string,
  field: string,
): string {
  return sha256(
    `crossengin.subject-erasure.marker.v1\n${tenantId}\n${entity}\n${recordId}\n${field}`,
  ).slice(0, 12);
}

/** The body an anonymise update sends: each listed field's replacement, from the declaration alone. */
export function anonymiseBody(
  manifest: Manifest,
  tenantId: string,
  entity: string,
  recordId: string,
  fields: readonly string[],
): Readonly<Record<string, unknown>> {
  const declared = (manifest.entities ?? []).find((e) => e.name === entity);
  const byName = new Map(
    declared === undefined
      ? []
      : resolvedFields(declared, manifest.traits ?? []).map((f) => [f.name, f] as const),
  );
  const body: Record<string, unknown> = {};
  for (const name of fields) {
    const field = byName.get(name);
    if (field === undefined) continue;
    const replacement = erasureReplacementFor(field);
    // Validation refuses a declaration that cannot be replaced, so this arm is a manifest stored
    // before the rule; clearing it is the safe direction and the update's own validation decides.
    body[name] =
      typeof replacement === "string"
        ? erasureReplacementValue(
            replacement,
            subjectErasureToken(tenantId, entity, recordId, name),
          )
        : null;
  }
  return body;
}

/** A write inside the erasure refused; the unit rolls back and the caller answers with this output. */
export class SubjectErasureWriteRefused extends Error {
  constructor(
    readonly entity: string,
    readonly recordId: string,
    readonly operation: "update" | "delete",
    readonly output: HandlerOutput,
  ) {
    super(`the ${operation} of ${entity} ${recordId} was refused`);
    this.name = "SubjectErasureWriteRefused";
  }
}

/**
 * Runs the plan's writes as the executing person, anonymising first and deleting the deepest records
 * first, so a cascade never removes a record before its own write is made and recorded. Must be called
 * inside the erasure's unit of work; throws `SubjectErasureWriteRefused` on the first refusal.
 */
export async function applySubjectErasure(
  ops: SubjectErasureEntityOps,
  manifest: Manifest,
  principal: ResolvedPrincipal,
  outer: IncomingRequest,
  tenantId: string,
  plan: SubjectErasurePlan,
  discoveryOrder: ReadonlyMap<string, number>,
): Promise<void> {
  const dispatch = async (
    entity: string,
    action: "update" | "delete",
    recordId: string,
    body: Readonly<Record<string, unknown>> | null,
  ): Promise<void> => {
    const spec = ops.routeSpecs.find((s) => s.entity === entity && s.action === action);
    const handler = spec === undefined ? null : ops.handlers.resolve(spec.operationId);
    if (spec === undefined || handler === null) {
      throw new SubjectErasureWriteRefused(entity, recordId, action, {
        kind: "json",
        status: 503,
        body: {
          error: "subject_erasure_not_served",
          detail: `this deployment serves no ${action} for ${entity}`,
        },
      });
    }
    const route = routeFromSpec(spec);
    const path = `/${route.pathSegments.map((s) => (s.kind === "literal" ? s.value : s.kind === "parameter" ? recordId : "*")).join("/")}`;
    const output = await handler({
      request: { ...outer, method: spec.method, path, query: {} },
      route,
      principal,
      params: { id: recordId },
      parsedBody: body === null ? null : { ...body },
    });
    // A delete answers 204 with no body; anything at or past 400, of any kind, is a refusal.
    if (output.status >= 400) {
      throw new SubjectErasureWriteRefused(entity, recordId, action, output);
    }
  };
  for (const e of plan.entries) {
    if (e.outcome !== "anonymised") continue;
    await dispatch(
      e.entity,
      "update",
      e.recordId,
      anonymiseBody(manifest, tenantId, e.entity, e.recordId, e.fields ?? []),
    );
  }
  const deletes = plan.entries
    .filter((e) => e.outcome === "deleted")
    .sort(
      (a, b) => (discoveryOrder.get(entryKey(b)) ?? 0) - (discoveryOrder.get(entryKey(a)) ?? 0),
    );
  for (const e of deletes) await dispatch(e.entity, "delete", e.recordId, null);
}

/** Where each record was found, in walk order: deeper owned records come later. */
export function discoveryOrderOf(
  sections: readonly SubjectAccessSection[],
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  for (const s of sections) for (const r of s.records) out.set(`${s.entity}:${String(r.id)}`, n++);
  return out;
}

/** The fields kept in the clear in an erasure's audit rows, for `runAsSubjectErasure`. */
export function erasureAuditKeep(manifest: Manifest): (entity: string) => ReadonlySet<string> {
  const refs = referenceFields(manifest);
  const empty: ReadonlySet<string> = new Set();
  return (entity) => refs.get(entity) ?? empty;
}
