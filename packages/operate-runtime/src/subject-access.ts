import { principalUserId, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  computeClassifiedFieldRedactionForRecords,
  rbacCheckForRecords,
  type Principal,
} from "@crossengin/auth";
import { resolvedFields } from "@crossengin/kernel/ddl";
import {
  dataSubjectAssociations,
  dataSubjectEdges,
  dataSubjectIdentifiers,
  manifestHash,
  type DataSubjectAssociation,
  type DataSubjectEdge,
  type DataSubjectIdentifier,
  type Manifest,
} from "@crossengin/kernel/manifest";

import { isAssociationReader } from "./association.js";
import type { HandlerContext } from "./handlers.js";
import { authPrincipal } from "./handlers.js";
import { drainList } from "./list-drain.js";
import type { SubjectAccessRequestWiring } from "./subject-access-requests.js";
import { ListSurfaceUnserveable, type EntityRecord, type ListFilter } from "./store.js";

/*
 * GDPR Article 15 (access) and Article 20 (portability), as a tool for the tenant's administrator
 * (ADR-0488). The tenant is the controller and the platform its processor, so this answers the
 * controller's question — *what does my deployment hold about this person* — in a machine-readable
 * form the controller reviews and then hands on. It is not a route a data subject calls.
 */

export const SUBJECT_ACCESS_OPERATION_ID = "meta.subjectAccess.export";
export const SUBJECT_ACCESS_PATH_SEGMENTS = ["v1", "meta", "subject-access", "export"] as const;

/**
 * The format tag every export carries, so the document says which shape it is without a header.
 *
 * `v2` since ADR-0573 added `supplements`: a reader written for `v1` that ignored the new key would
 * present an export as complete while the applicant's emails and the discussions of their records sat
 * unread in it, so the tag moves rather than the shape changing silently under one name. `v3` since
 * ADR-0621 added `linked` sections (records joined to the subject's over a `many_to_many` relation,
 * with the link pairs), for the same reason: a `v2` reader switching on `relation` would not know one.
 */
export const SUBJECT_ACCESS_EXPORT_FORMAT = "crossengin.subject-access.v3";

/**
 * The most rows one export reads, across every section. A bounded reading that says how far it
 * looked (`READ_CEILING_EFFECT.report`), never a silent truncation: past it the export answers
 * `complete: false`, names the sections that stopped and the edges it never reached.
 */
export const DEFAULT_SUBJECT_ACCESS_CEILING = 10_000;
export const MIN_SUBJECT_ACCESS_CEILING = 100;
export const MAX_SUBJECT_ACCESS_CEILING = 100_000;

/** Ids per `in` filter, so a subject with many owned records does not build one unbounded list. */
const ID_CHUNK = 200;
const MAX_IDENTIFIER_LENGTH = 1024;

/**
 * How a section's records stand to the subject.
 *
 * `subject` — matched by the identifier the request named. `owned` — reached over a cascade
 * relation from a record already in the export, so it is part of the subject's data and is itself
 * expanded. `references` — names one of those records over a plain reference and is about something
 * else; exported, never expanded. See `DATA_SUBJECT_EDGE_KINDS` for why one hop and not two.
 * `linked` — joined to one of the subject's own records over a `many_to_many` relation (ADR-0621);
 * like `references`, about something else, exported with the link pairs and never expanded.
 */
export const SUBJECT_ACCESS_RELATIONS = ["subject", "owned", "references", "linked"] as const;
export type SubjectAccessRelation = (typeof SUBJECT_ACCESS_RELATIONS)[number];

/** How an identifier was compared: case-folded for an email, exact for every other kind. */
export const SUBJECT_MATCHING = ["case_insensitive", "exact"] as const;
export type SubjectMatching = (typeof SUBJECT_MATCHING)[number];

export interface SubjectAccessSection {
  readonly entity: string;
  readonly relation: SubjectAccessRelation;
  /** The identifier field for `subject`; the reference field and what it names otherwise. */
  readonly via: { readonly field: string; readonly target: string | null };
  /** False when this section's read stopped at the ceiling. */
  readonly complete: boolean;
  /**
   * The section's entity itself carries a `dataSubject` identifier, so its records are about other
   * people too — a direct report naming the subject as manager is that report's own employee
   * record. Article 15(4): the controller reviews these before handing the export on.
   */
  readonly containsOtherDataSubjects: boolean;
  readonly records: readonly EntityRecord[];
  /**
   * For a `linked` section: every link between one of the subject's own records and a record of this
   * section's entity, by id (ADR-0621). A link is listed even when its other end is already in the
   * export as the subject's own, because a person's erasure removes the link with their record.
   */
  readonly links?: readonly SubjectAccessLink[];
}

/** One `many_to_many` link from a subject's own record, as the join table holds it. */
export interface SubjectAccessLink {
  /** `<left>-<right>`: the relation's two entities, in its declared order. */
  readonly association: string;
  readonly left: string;
  readonly right: string;
  readonly leftId: string;
  readonly rightId: string;
  /** Which end is the subject's own record. */
  readonly ownSide: "left" | "right";
}

/**
 * Personal data the export holds about the subject that is not an entity record (ADR-0573): what the
 * platform wrote to them, and what staff wrote about their records. Each is produced by the deployment
 * from the records already in the export, after the grant check passed over those records — so a
 * supplement discloses nothing the administrator could not read through the records it hangs from.
 */
export interface SubjectAccessSupplement {
  /** A stable kind: `applicant_messages`, `record_discussions`. */
  readonly kind: string;
  /** One sentence on what this is and whose data it holds. */
  readonly description: string;
  /** False when the read stopped at its own bound, or could not be made (`unavailable` says why). */
  readonly complete: boolean;
  /** Article 15(4): the items carry other people's data too (a staff member's words, their id). */
  readonly containsOtherDataSubjects: boolean;
  /** Set when the supplement could not be read at all; `items` is then empty. */
  readonly unavailable?: string;
  readonly items: readonly Readonly<Record<string, unknown>>[];
}

/**
 * Produces the supplements from the sections the export holds. Only records in `subject` and `owned`
 * sections are the subject's own; a `references` record is about someone or something else, and a
 * supplement must not follow it.
 */
export type SubjectAccessSupplementSource = (input: {
  readonly tenantId: string;
  readonly sections: readonly SubjectAccessSection[];
}) => Promise<readonly SubjectAccessSupplement[]>;

export interface SubjectAccessExport {
  readonly format: typeof SUBJECT_ACCESS_EXPORT_FORMAT;
  readonly generatedAt: string;
  readonly tenantId: string;
  readonly manifest: {
    readonly name: string;
    readonly slug: string;
    readonly version: string;
    readonly hash: string;
  };
  readonly subject: {
    readonly entity: string;
    readonly field: string;
    readonly value: string;
    readonly matching: SubjectMatching;
  };
  readonly ceiling: number;
  /** Rows read, counting rows a filter returned and the identifier comparison then rejected. */
  readonly rowsRead: number;
  readonly recordCount: number;
  /** True iff every section was read in full and every edge was reached. */
  readonly complete: boolean;
  readonly sections: readonly SubjectAccessSection[];
  /** What the deployment holds about the subject beside its records (ADR-0573); empty when none is wired. */
  readonly supplements: readonly SubjectAccessSupplement[];
  /** Edges the ceiling left unread: `<entity>.<field> -> <target>`. Empty when `complete`. */
  readonly unreached: readonly string[];
  /**
   * The manifest's other identifiers. This export searched one field on one entity; the same person
   * may be held under another (an employee who is also a contact), and guessing that two values
   * name one person is the controller's call, not this route's.
   */
  readonly otherIdentifiers: readonly { readonly entity: string; readonly field: string }[];
  /** What this export does not follow, said rather than implied by an absence. */
  readonly notFollowed: readonly string[];
}

const NOT_FOLLOWED = [
  "outbound references from the subject's records (the department, the account they belong to)",
  "references held in an array field",
  "past values held in the audit trail (meta.audit_log), which this export does not read",
  "team-chat messages outside the discussion of one of the subject's own records, and notices addressed to a workspace user",
] as const;

/** What an export records about itself. The identifier is a digest, never the value. */
export interface SubjectAccessExportEvent {
  readonly tenantId: string;
  readonly at: string;
  /** The person who ran the export: a credential naming nobody is refused before anything is read. */
  readonly actorUserId: string;
  readonly entity: string;
  readonly field: string;
  readonly identifierDigest: string;
  readonly recordCount: number;
  readonly complete: boolean;
  readonly sections: readonly {
    readonly entity: string;
    readonly relation: SubjectAccessRelation;
    readonly records: number;
  }[];
  /** Items per supplement kind, so the record says what else was disclosed and not only the records. */
  readonly supplements?: readonly {
    readonly kind: string;
    readonly items: number;
    readonly complete: boolean;
  }[];
}

export interface SubjectAccessOptions {
  /** Roles granted the export. Empty grants nobody; the route is not mounted without one. */
  readonly roles: ReadonlySet<string>;
  readonly ceiling: number;
  /**
   * A keyed digest of the identifier, for the record. Keyed and never a bare hash: the record
   * outlives an Article 17 erasure, and an unkeyed digest of an email is confirmable by anyone who
   * holds the log and a candidate address (ADR-0464's reason).
   */
  readonly digestIdentifier: (
    tenantId: string,
    entity: string,
    field: string,
    value: string,
  ) => string;
  /**
   * Records the export **before** it is served; a throw answers 503 and serves nothing, because an
   * unrecordable disclosure of personal data is refused rather than served unaccounted (ADR-0313).
   * The event carries the digest and the counts, and nothing that names the person.
   */
  readonly record: (event: SubjectAccessExportEvent) => Promise<void>;
  /**
   * The deployment's supplements (ADR-0573). A source that throws costs nothing silently: the export
   * carries the failure as an unavailable supplement and answers `complete: false`.
   */
  readonly supplements?: SubjectAccessSupplementSource;
  /**
   * The request lifecycle (ADR-0595): a handle with an Article 12(3) deadline, submitted, verified by
   * another person, fulfilled with this export and recorded. Absent, only the export is mounted.
   */
  readonly requests?: SubjectAccessRequestWiring;
}

export type SubjectAccessContext = Pick<
  HandlerContext,
  | "store"
  | "permissions"
  | "roles"
  | "principalRoles"
  | "policyForEntity"
  | "classifiedFields"
  | "abacEvaluator"
  | "abacBatchEvaluator"
  | "clock"
> & {
  readonly manifest: Manifest;
  readonly options: SubjectAccessOptions;
};

export interface SubjectAccessRefusal {
  readonly entity: string;
  readonly reason: "entity_read_not_granted" | "classified_fields_not_readable";
  readonly fields?: readonly string[];
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function sameIdentifier(stored: unknown, value: string, matching: SubjectMatching): boolean {
  // An identifier kind is text or an integer; any other stored shape names nobody by equality.
  const text =
    typeof stored === "string"
      ? stored
      : typeof stored === "number" || typeof stored === "bigint"
        ? stored.toString()
        : null;
  if (text === null) return false;
  return matching === "case_insensitive"
    ? text.toLowerCase() === value.toLowerCase()
    : text === value;
}

/**
 * Reads `entity` under `filters`, keeping the records `keep` accepts, within the shared budget.
 * Answers whether the read was complete.
 */
async function boundedRead(
  ctx: SubjectAccessContext,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
  budget: ReadBudget,
  keep: (record: EntityRecord) => boolean,
  into: EntityRecord[],
): Promise<boolean> {
  if (budget.remaining <= 0) return false;
  const outcome = await drainList(
    ctx.store,
    tenantId,
    entity,
    { sort: [], filters },
    { ceiling: budget.remaining },
    (page) => {
      for (const record of page) if (keep(record)) into.push(record);
    },
  );
  budget.remaining -= outcome.records;
  budget.rowsRead += outcome.records;
  return outcome.complete;
}

/**
 * The subject's own records. Filtered by the store where the store can serve the filter; where it
 * declines — an encrypted column on the column store, which no SQL can compare (ADR-0359) — the
 * entity is read whole and compared here, against the same budget, so the fallback is slower and
 * never silently narrower.
 */
async function readSubjectRecords(
  ctx: SubjectAccessContext,
  tenantId: string,
  identifier: DataSubjectIdentifier,
  value: string,
  matching: SubjectMatching,
  budget: ReadBudget,
): Promise<{ records: EntityRecord[]; complete: boolean }> {
  const keep = (r: EntityRecord): boolean => sameIdentifier(r[identifier.field], value, matching);
  const records: EntityRecord[] = [];
  // A case-folded match pre-filters with `contains`, a superset the comparison above then narrows —
  // except for a value holding a backslash, which `ILIKE` reads as its escape character, so the
  // pre-filter would be *narrower* than the value and lose the row. That value reads the entity.
  if (matching === "case_insensitive" && value.includes("\\")) {
    const complete = await boundedRead(ctx, tenantId, identifier.entity, [], budget, keep, records);
    return { records, complete };
  }
  const filter: ListFilter =
    matching === "case_insensitive"
      ? { field: identifier.field, op: "contains", value }
      : { field: identifier.field, op: "eq", value };
  try {
    const complete = await boundedRead(
      ctx,
      tenantId,
      identifier.entity,
      [filter],
      budget,
      keep,
      records,
    );
    return { records, complete };
  } catch (err) {
    if (!(err instanceof ListSurfaceUnserveable)) throw err;
    const scanned: EntityRecord[] = [];
    const complete = await boundedRead(ctx, tenantId, identifier.entity, [], budget, keep, scanned);
    return { records: scanned, complete };
  }
}

interface Walk {
  readonly sections: SubjectAccessSection[];
  readonly unreached: string[];
}

function edgeLabel(edge: DataSubjectEdge): string {
  return `${edge.entity}.${edge.field} -> ${edge.target}`;
}

/**
 * The owned closure and one plain hop, breadth first.
 *
 * A record is exported once: one reached as owned is never repeated as a reference, and the first
 * edge that reaches a record names it. Owned records are expanded until nothing new is reached, which
 * terminates because each round only adds records not seen before.
 */
async function walk(
  ctx: SubjectAccessContext,
  tenantId: string,
  subject: SubjectAccessSection,
  budget: ReadBudget,
  subjectEntities: ReadonlySet<string>,
): Promise<Walk> {
  const edges = dataSubjectEdges(ctx.manifest);
  const sections: SubjectAccessSection[] = [subject];
  const unreached: string[] = [];
  const seen = new Set<string>(subject.records.map((r) => `${subject.entity}:${String(r.id)}`));
  let frontier = new Map<string, string[]>([
    [subject.entity, subject.records.map((r) => String(r.id))],
  ]);
  const owned = new Map<string, string[]>(frontier);

  // Owned closure.
  while (frontier.size > 0) {
    const next = new Map<string, string[]>();
    for (const edge of edges) {
      if (edge.kind !== "owned") continue;
      const ids = frontier.get(edge.target);
      if (ids === undefined || ids.length === 0) continue;
      const section = await readEdge(
        ctx,
        tenantId,
        edge,
        ids,
        budget,
        seen,
        subjectEntities,
        "owned",
      );
      if (section === null) {
        unreached.push(edgeLabel(edge));
        continue;
      }
      if (section.records.length === 0 && section.complete) continue;
      sections.push(section);
      const added = section.records.map((r) => String(r.id));
      next.set(edge.entity, [...(next.get(edge.entity) ?? []), ...added]);
      owned.set(edge.entity, [...(owned.get(edge.entity) ?? []), ...added]);
    }
    frontier = next;
  }

  // The records joined to the subject's own over a `many_to_many` relation (ADR-0621). A store that
  // does not implement associations holds no links at all (the link route answers 501 there), so there
  // is nothing to follow and nothing unfollowed.
  if (isAssociationReader(ctx.store)) {
    for (const association of dataSubjectAssociations(ctx.manifest)) {
      const sides: readonly ("left" | "right")[] = ["left", "right"];
      for (const ownSide of sides) {
        // A self-association is read from both ends, so a link the subject's record holds on either
        // side is found; `readLinked` drops a pair already found from the other end.
        if (ownSide === "right" && association.left === association.right) continue;
        const ids = owned.get(association[ownSide]);
        if (ids === undefined || ids.length === 0) continue;
        const section = await readLinked(
          ctx,
          tenantId,
          association,
          ownSide,
          ids,
          budget,
          seen,
          subjectEntities,
        );
        if (section === null) {
          unreached.push(`${association.left} <-> ${association.right}`);
          continue;
        }
        if (section.records.length === 0 && (section.links ?? []).length === 0 && section.complete)
          continue;
        sections.push(section);
      }
    }
  }

  // One plain hop from everything the subject owns.
  for (const edge of edges) {
    if (edge.kind !== "references") continue;
    const ids = owned.get(edge.target);
    if (ids === undefined || ids.length === 0) continue;
    const section = await readEdge(
      ctx,
      tenantId,
      edge,
      ids,
      budget,
      seen,
      subjectEntities,
      "references",
    );
    if (section === null) {
      unreached.push(edgeLabel(edge));
      continue;
    }
    if (section.records.length === 0 && section.complete) continue;
    sections.push(section);
  }
  return { sections, unreached };
}

/**
 * The records linked to the subject's own `ownSide` records over one association, and the links
 * themselves. Each link read counts against the budget like a row, because the join table is read
 * row by row too. `null` when the budget was spent before anything could be read.
 */
async function readLinked(
  ctx: SubjectAccessContext,
  tenantId: string,
  association: DataSubjectAssociation,
  ownSide: "left" | "right",
  ownIds: readonly string[],
  budget: ReadBudget,
  seen: Set<string>,
  subjectEntities: ReadonlySet<string>,
): Promise<SubjectAccessSection | null> {
  if (budget.remaining <= 0 || !isAssociationReader(ctx.store)) return null;
  const reader = ctx.store;
  const linkedSide = ownSide === "left" ? "right" : "left";
  const linkedEntity = association[linkedSide];
  const label = `${association.left}-${association.right}`;
  const links: SubjectAccessLink[] = [];
  const pairs = new Set<string>();
  let complete = true;
  const self = association.left === association.right;
  for (const ownId of ownIds) {
    if (budget.remaining <= 0) {
      complete = false;
      break;
    }
    // A self-association holds the subject's record on either end, so both are asked.
    const asks: readonly ("left" | "right")[] = self ? ["left", "right"] : [ownSide];
    for (const side of asks) {
      const found = await reader.listLinks(
        tenantId,
        association.left,
        association.right,
        side === "left" ? { leftId: ownId } : { rightId: ownId },
      );
      budget.remaining -= found.length;
      budget.rowsRead += found.length;
      for (const link of found) {
        const key = `${link.leftId}|${link.rightId}`;
        if (pairs.has(key)) continue;
        pairs.add(key);
        links.push({
          association: label,
          left: association.left,
          right: association.right,
          leftId: String(link.leftId),
          rightId: String(link.rightId),
          ownSide: side,
        });
      }
    }
  }
  const linkedIds = [
    ...new Set(links.map((l) => (l.ownSide === "left" ? l.rightId : l.leftId))),
  ].sort();
  const records: EntityRecord[] = [];
  for (let i = 0; complete && i < linkedIds.length; i += ID_CHUNK) {
    const chunk = linkedIds.slice(i, i + ID_CHUNK);
    const keep = (r: EntityRecord): boolean => {
      const key = `${linkedEntity}:${String(r.id)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const read = await boundedRead(
      ctx,
      tenantId,
      linkedEntity,
      [{ field: "id", op: "in", value: chunk }],
      budget,
      keep,
      records,
    );
    if (!read) complete = false;
  }
  return {
    entity: linkedEntity,
    relation: "linked",
    via: { field: label, target: association[ownSide] },
    complete,
    containsOtherDataSubjects: subjectEntities.has(linkedEntity),
    records,
    links,
  };
}

/** `null` when the budget was spent before this edge could be read at all. */
async function readEdge(
  ctx: SubjectAccessContext,
  tenantId: string,
  edge: DataSubjectEdge,
  ids: readonly string[],
  budget: ReadBudget,
  seen: Set<string>,
  subjectEntities: ReadonlySet<string>,
  relation: "owned" | "references",
): Promise<SubjectAccessSection | null> {
  if (budget.remaining <= 0) return null;
  const records: EntityRecord[] = [];
  let complete = true;
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    const keep = (r: EntityRecord): boolean => {
      const key = `${edge.entity}:${String(r.id)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const filter: ListFilter = { field: edge.field, op: "in", value: chunk };
    const read = await boundedRead(ctx, tenantId, edge.entity, [filter], budget, keep, records);
    if (!read) {
      complete = false;
      break;
    }
  }
  return {
    entity: edge.entity,
    relation,
    via: { field: edge.field, target: edge.target },
    complete,
    containsOtherDataSubjects: subjectEntities.has(edge.entity),
    records,
  };
}

/**
 * The export is an act on the administrator's own grants: it may disclose nothing their ordinary
 * reads would withhold. So every section must be readable entity-wide **and** field by field, with
 * each record's own ABAC obligations discharged against that record; one that is not refuses the
 * whole export by name rather than serving it with fields or records missing — an Article 15 answer
 * that silently omits a classified field reads as complete and is not (ADR-0337's falsely-true
 * direction). The remedy is a grant the refusal names, which a deployment gives by role.
 *
 * Checked over the sections that hold records, so an entity the export never touched cannot refuse
 * it. The cost is stated: a refusal tells the administrator that such records exist, which the
 * subject-access grant, a deliberate high privilege, is entitled to know.
 */
export function subjectAccessGrantRefusals(
  ctx: SubjectAccessContext,
  principal: Principal,
  sections: readonly SubjectAccessSection[],
): readonly SubjectAccessRefusal[] {
  const byEntity = new Map<string, EntityRecord[]>();
  for (const section of sections) {
    if (section.records.length === 0) continue;
    byEntity.set(section.entity, [...(byEntity.get(section.entity) ?? []), ...section.records]);
  }
  const refusals: SubjectAccessRefusal[] = [];
  for (const [entity, records] of byEntity) {
    const decisions = rbacCheckForRecords(
      {
        principal,
        permissions: ctx.permissions,
        roles: ctx.roles,
        entity,
        operation: "read",
        ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
        ...(ctx.abacBatchEvaluator !== undefined
          ? { abacBatchEvaluator: ctx.abacBatchEvaluator }
          : {}),
      },
      records,
    );
    if (decisions.some((d) => !d.allowed)) {
      refusals.push({ entity, reason: "entity_read_not_granted" });
      continue;
    }
    const classified = ctx.classifiedFields?.get(entity) ?? [];
    if (classified.length === 0) continue;
    const redactions = computeClassifiedFieldRedactionForRecords(
      principal,
      ctx.permissions[entity] ?? {},
      ctx.roles,
      classified,
      ctx.policyForEntity?.(entity),
      {
        entity,
        ...(ctx.abacEvaluator !== undefined ? { evaluator: ctx.abacEvaluator } : {}),
        ...(ctx.abacBatchEvaluator !== undefined ? { evaluateBatch: ctx.abacBatchEvaluator } : {}),
      },
      records,
    );
    const withheld = [...new Set(redactions.flatMap((r) => r.redacted))].sort();
    if (withheld.length > 0) {
      refusals.push({ entity, reason: "classified_fields_not_readable", fields: withheld });
    }
  }
  return refusals;
}

export interface ReadBudget {
  remaining: number;
  rowsRead: number;
}

/**
 * Every section one value reaches through the given identifiers: each identifier's own records, their
 * owned closure and one plain hop — the export's walk (ADR-0488), run once per identifier and merged so
 * a record found twice is listed once. Shared by the export and by a person's erasure (ADR-0615), so
 * the two cannot disagree about which records concern a person.
 */
export async function collectSubjectSections(
  ctx: SubjectAccessContext,
  tenantId: string,
  identifiers: readonly DataSubjectIdentifier[],
  value: string,
  budget: ReadBudget,
): Promise<{
  readonly sections: readonly SubjectAccessSection[];
  readonly unreached: readonly string[];
}> {
  const subjectEntities = new Set(dataSubjectIdentifiers(ctx.manifest).map((i) => i.entity));
  const walkedAll: SubjectAccessSection[] = [];
  const unreached: string[] = [];
  for (const identifier of identifiers) {
    const matching: SubjectMatching = identifier.kind === "email" ? "case_insensitive" : "exact";
    const own = await readSubjectRecords(ctx, tenantId, identifier, value, matching, budget);
    const subjectSection: SubjectAccessSection = {
      entity: identifier.entity,
      relation: "subject",
      via: { field: identifier.field, target: null },
      complete: own.complete,
      containsOtherDataSubjects: false,
      records: own.records,
    };
    const walked = await walk(ctx, tenantId, subjectSection, budget, subjectEntities);
    walkedAll.push(...walked.sections);
    unreached.push(...walked.unreached.filter((u) => !unreached.includes(u)));
  }
  // A record reached under several identifiers appears once. The person's own sections claim it
  // first, whatever identifier order found it, so a record one walk reaches as a referrer and another
  // as the person's own is placed as their own — which is what an erasure acts on (ADR-0615).
  const claimed = new Set<string>();
  const kept = new Map<SubjectAccessSection, EntityRecord[]>();
  for (const referencesPass of [false, true]) {
    for (const section of walkedAll) {
      const secondary = section.relation === "references" || section.relation === "linked";
      if (secondary !== referencesPass) continue;
      kept.set(
        section,
        section.records.filter((r) => {
          const key = `${section.entity}:${String(r.id)}`;
          if (claimed.has(key)) return false;
          claimed.add(key);
          return true;
        }),
      );
    }
  }
  const sections: SubjectAccessSection[] = [];
  for (const section of walkedAll) {
    const fresh = kept.get(section) ?? [];
    // A linked section is kept for its links even when every linked record is already claimed as the
    // subject's own: the link goes with an erased record whatever section names its other end.
    const linked = (section.links ?? []).length > 0;
    if (section.relation === "subject" || fresh.length > 0 || linked || !section.complete) {
      sections.push({ ...section, records: fresh });
    }
  }
  return { sections, unreached };
}

export interface ParsedRequest {
  readonly entity: string;
  readonly field: string;
  readonly value: string;
}

function parseRequest(body: Record<string, unknown> | null): ParsedRequest | string {
  if (body === null) return "a JSON body {entity, field, value} is required";
  const allowed = new Set(["entity", "field", "value"]);
  const extra = Object.keys(body).filter((k) => !allowed.has(k));
  if (extra.length > 0) return `unknown key(s): ${extra.sort().join(", ")}`;
  const { entity, field, value } = body;
  if (typeof entity !== "string" || entity.length === 0) return "entity must be a non-empty string";
  if (typeof field !== "string" || field.length === 0) return "field must be a non-empty string";
  if (typeof value !== "string" || value.trim().length === 0)
    return "value must be a non-empty string";
  if (value.length > MAX_IDENTIFIER_LENGTH) {
    return `value must be at most ${MAX_IDENTIFIER_LENGTH.toString()} characters`;
  }
  return { entity, field, value };
}

/**
 * `POST /v1/meta/subject-access/export` — every record this tenant holds about one data subject,
 * found by a `dataSubject` identifier, as one self-describing JSON document.
 *
 * POST and not GET so the identifier, which is personal data, travels in a body rather than in a URL
 * that proxies and access logs keep.
 */
export function buildSubjectAccessHandler(ctx: SubjectAccessContext): Handler {
  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (principal === null || tenantId === null) return json(401, { error: "tenant_required" });
    const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
    const held = [primaryRole, ...(secondaryRoles ?? [])];
    if (!held.some((r) => ctx.options.roles.has(r))) {
      return json(403, {
        error: "subject_access_role_required",
        detail: "a subject-access export needs a role granted by --subject-access-role",
      });
    }
    // A disclosure of a person's data must be attributable to a person, so a credential naming
    // nobody — the shared bootstrap api-key is a `service_account` on one placeholder id — is
    // refused before anything is read (ADR-0477's rule for the Article 17 request routes).
    const actorUserId = principalUserId(principal);
    if (actorUserId === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail:
          "a subject-access export must be run by a person's session, not a shared credential",
      });
    }
    const request = parseRequest(parsedBody);
    if (typeof request === "string") {
      return json(400, { error: "subject_access_request_invalid", detail: request });
    }
    const exported = await exportSubjectAccess(ctx, principal, tenantId, actorUserId, request);
    if (exported.kind === "refused") return exported.output;
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: exported.body,
    };
  };
}

/**
 * The value a digest of an identifier is computed over: case-folded for an email, which is compared
 * case-insensitively, and as given otherwise — so two exports, or a request and its fulfilment, that
 * matched the same person digest equally.
 */
export function identifierComparisonForm(identifier: DataSubjectIdentifier, value: string): string {
  return identifier.kind === "email" ? value.toLowerCase() : value;
}

export type SubjectAccessExportOutcome =
  | { readonly kind: "refused"; readonly output: HandlerOutput }
  | { readonly kind: "exported"; readonly body: SubjectAccessExport };

/**
 * One export, for a caller already admitted (a held grant and a person): the identifier's check, the
 * walk, the grant check over what was found, the record **before** anything is served, and the body.
 * Shared by the export route and by a request's fulfilment (ADR-0595), so a fulfilled request answers
 * exactly what the export would and is recorded the same way.
 */
export async function exportSubjectAccess(
  ctx: SubjectAccessContext,
  principal: ResolvedPrincipal,
  tenantId: string,
  actorUserId: string,
  request: ParsedRequest,
): Promise<SubjectAccessExportOutcome> {
  const identifiers = dataSubjectIdentifiers(ctx.manifest);
  const meta = ctx.manifest.meta;
  const refused = (output: HandlerOutput): SubjectAccessExportOutcome => ({
    kind: "refused",
    output,
  });
  const declaringEntity = (ctx.manifest.entities ?? []).find((e) => e.name === request.entity);
  const known =
    declaringEntity === undefined
      ? undefined
      : new Set(resolvedFields(declaringEntity, ctx.manifest.traits ?? []).map((f) => f.name));
  if (known === undefined || !known.has(request.field)) {
    return refused(
      json(400, {
        error: "subject_identifier_unknown",
        detail: `${request.entity}.${request.field} is not a field this tenant's manifest declares`,
      }),
    );
  }
  const identifier = identifiers.find(
    (i) => i.entity === request.entity && i.field === request.field,
  );
  if (identifier === undefined) {
    return refused(
      json(422, {
        error: "field_not_a_subject_identifier",
        detail:
          `${request.entity}.${request.field} is not marked dataSubject, so this manifest does not ` +
          `say its value identifies the person a record is about`,
        identifiers: identifiers.map((i) => `${i.entity}.${i.field}`),
      }),
    );
  }

  const matching: SubjectMatching = identifier.kind === "email" ? "case_insensitive" : "exact";
  const budget: ReadBudget = { remaining: ctx.options.ceiling, rowsRead: 0 };
  const { sections, unreached } = await collectSubjectSections(
    ctx,
    tenantId,
    [identifier],
    request.value,
    budget,
  );

  const refusals = subjectAccessGrantRefusals(
    ctx,
    authPrincipal(principal, ctx.principalRoles),
    sections,
  );
  if (refusals.length > 0) {
    return refused(
      json(403, {
        error: "subject_access_grant_insufficient",
        detail:
          "this export would disclose records or fields your roles cannot read; a subject-access " +
          "export never withholds, so grant the roles named by these refusals and ask again",
        refusals,
      }),
    );
  }

  const supplements = await readSupplements(ctx.options.supplements, tenantId, sections);
  const at = (ctx.clock?.now() ?? new Date()).toISOString();
  const complete =
    sections.every((s) => s.complete) &&
    unreached.length === 0 &&
    supplements.every((s) => s.complete);
  const recordCount = sections.reduce((n, s) => n + s.records.length, 0);
  try {
    await ctx.options.record({
      tenantId,
      at,
      actorUserId,
      entity: identifier.entity,
      field: identifier.field,
      // The comparison form, so two exports that matched the same person digest equally.
      identifierDigest: ctx.options.digestIdentifier(
        tenantId,
        identifier.entity,
        identifier.field,
        identifierComparisonForm(identifier, request.value),
      ),
      recordCount,
      complete,
      sections: sections.map((s) => ({
        entity: s.entity,
        relation: s.relation,
        records: s.records.length,
      })),
      ...(supplements.length > 0
        ? {
            supplements: supplements.map((s) => ({
              kind: s.kind,
              items: s.items.length,
              complete: s.complete,
            })),
          }
        : {}),
    });
  } catch {
    return refused(
      json(503, {
        error: "subject_access_unrecordable",
        detail: "the export could not be recorded, so it was not served",
      }),
    );
  }

  return {
    kind: "exported",
    body: {
      format: SUBJECT_ACCESS_EXPORT_FORMAT,
      generatedAt: at,
      tenantId,
      manifest: {
        name: meta.name,
        slug: meta.slug,
        version: meta.version,
        hash: manifestHash(ctx.manifest),
      },
      subject: {
        entity: identifier.entity,
        field: identifier.field,
        value: request.value,
        matching,
      },
      ceiling: ctx.options.ceiling,
      rowsRead: budget.rowsRead,
      recordCount,
      complete,
      sections,
      supplements,
      unreached,
      otherIdentifiers: identifiers
        .filter((i) => !(i.entity === identifier.entity && i.field === identifier.field))
        .map((i) => ({ entity: i.entity, field: i.field })),
      notFollowed: NOT_FOLLOWED,
    },
  };
}

/**
 * The deployment's supplements, never thrown out of the export: a source that fails is carried as one
 * unavailable supplement with `complete: false`, because an export that stops at a supplement would
 * refuse the controller an answer over a read beside the records, and one that dropped it silently
 * would read as complete (ADR-0337).
 */
async function readSupplements(
  source: SubjectAccessSupplementSource | undefined,
  tenantId: string,
  sections: readonly SubjectAccessSection[],
): Promise<readonly SubjectAccessSupplement[]> {
  if (source === undefined) return [];
  try {
    return await source({ tenantId, sections });
  } catch {
    return [
      {
        kind: "supplements_unavailable",
        description:
          "the messages and discussions this deployment holds beside the records could not be read",
        complete: false,
        containsOtherDataSubjects: false,
        unavailable: "the supplement read failed; run the export again",
        items: [],
      },
    ];
  }
}

/** The ceiling a deployment may configure, refused outside its bounds by the CLI. */
export function isSubjectAccessCeilingInRange(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_SUBJECT_ACCESS_CEILING && n <= MAX_SUBJECT_ACCESS_CEILING;
}
