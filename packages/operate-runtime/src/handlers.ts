import {
  ABAC_RECORD_AVAILABILITY,
  ABAC_RECORD_AVAILABILITY_REASONS,
  isAbacDeferred,
  rbacCheck,
  rbacCheckForRecords,
  type AbacBatchEvaluator,
  type AbacEvaluator,
  type AbacGrantPosition,
  type AuthorizationDecision,
  type ClassifiedField,
  type FieldWriteOperation,
  type PermissionMap,
  type Principal,
  type RbacCheckInput,
  type RoleDefinition,
  type RoleName,
  type SensitiveFieldPolicy,
} from "@crossengin/auth";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import {
  principalAbacAttributes,
  principalActorId,
  principalUserId,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";

import {
  DEFAULT_PAGE_SIZE,
  MAX_ID_IN_VALUES,
  MAX_PAGE_SIZE,
  parseFields,
  parseListQuery,
  withheldAddressing,
  type ListConfig,
  type UnservedListReason,
  type UnservedListSurface,
  type WithheldAddressing,
} from "./list-query.js";
import { applyLiteralDefaults, type LiteralDefaultPlan } from "./defaults.js";
import { isReadCeilingExceeded } from "./list-drain.js";
import { isPostingRefused } from "./posting-period.js";
import {
  applySequenceDefaults,
  isSequenceFieldBlank,
  type SequenceAllocator,
  type SequenceFieldPlan,
} from "./sequences.js";
import { applySettingsDefaults, type SettingsDefaultPlan } from "./settings-defaults.js";
import { sequenceSpecResolver, type SettingsStore, type TenantSettings } from "./settings.js";
import type { TransactionSettingsScope } from "./settings-snapshot.js";
import { runWriteGuards, type WriteGuard } from "./write-guards.js";
import { runWriteEffects, type WriteEffect } from "./write-effects.js";
import { validateBody, type EntityValidationPlan } from "./validation.js";
import {
  isTransactional,
  ListRowUnreadable,
  ListSurfaceUnserveable,
  projectRecord,
  RecordIdConflict,
  ReferencedRecordInUse,
  ReferenceNotFound,
  UniqueViolation,
  type EntityRecord,
  type EntityStore,
  type ListPage,
} from "./store.js";
import { maskWrite, type WriteMaskMode, type WriteMaskRefusal } from "./write-mask.js";
import { fileReferenceRefusal, namedFileReferences, type FileService } from "./files.js";
import {
  callerRecordIdIsWellFormed,
  CREATED_BY_FIELD,
  EXPECTED_UPDATED_AT_KEY,
  SERVER_OWNED_REASON_TEXT,
  UPDATED_BY_FIELD,
  writeSurfaceRefusal,
  type WriteSurface,
  type WriteSurfaceRefusal,
} from "./write-surface.js";
import {
  approvalContentRefusal,
  type ApprovalContent,
  isApproveClassTransition,
  makerCheckerRefusal,
} from "./maker-checker.js";
import type { CursorRefusal, CursorSealer } from "./cursor-seal.js";
import {
  auditUnavailable,
  entityAuditPayloads,
  erasureAuditPayloads,
  isEntityAuditUnrecorded,
  subjectErasureAuditScope,
  type EntityAuditAction,
  type EntityWriteAuditor,
} from "./entity-audit.js";
import type { RouteAction, RouteSpec } from "./operations.js";
import { systemWriteOriginOf, type SystemWriteOrigin } from "./system-writer.js";
import { reportHandlerFault, type HandlerFaultReporter } from "./handler-fault.js";
import { DatetimeWireError } from "./datetime-store.js";
import { DecimalWireError } from "./decimal-store.js";

const FALLBACK_LIST_CONFIG: ListConfig = {
  defaultLimit: DEFAULT_PAGE_SIZE,
  maxLimit: MAX_PAGE_SIZE,
  defaultSort: [],
  sortableFields: [],
  filterableFields: [],
  searchableFields: [],
  // Empty, which makes every `unserved` check vacuous here rather than wrong: with no field list a
  // filter param cannot be shown to name a field of the entity, and this config is reached only
  // when a route carries no `listConfig` at all — where there is no declaration to refuse against.
  fields: [],
};

export interface HandlerContext {
  readonly store: EntityStore;
  /**
   * The deployment's file storage (ADR-0487), which a `file` field's value must name a completed
   * upload in. Absent, a file value is refused `file_storage_unavailable` — never stored unchecked,
   * which is what `file` accepting any JSON amounted to.
   */
  readonly files?: FileService;
  readonly permissions: PermissionMap;
  readonly roles: ReadonlyMap<RoleName, RoleDefinition>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Allocates document numbers for `default.kind === "sequence"` fields on create. */
  readonly allocator?: SequenceAllocator;
  /** Per-entity sequence-field plans, keyed by entity name. */
  readonly sequencePlans?: ReadonlyMap<string, readonly SequenceFieldPlan[]>;
  /** Per-entity literal-default plans (lifecycle state, enums, flags), keyed by entity name. */
  readonly defaultPlans?: ReadonlyMap<string, readonly LiteralDefaultPlan[]>;
  /** Per-entity settings-driven default plans (currency, payment terms), keyed by entity name. */
  readonly settingsDefaultPlans?: ReadonlyMap<string, SettingsDefaultPlan>;
  /** Runtime data invariants (e.g. balanced journal postings) checked before each write. */
  readonly writeGuards?: readonly WriteGuard[];
  /** Side effects run after a successful write (e.g. auto-generating a reversal entry). */
  readonly writeEffects?: readonly WriteEffect[];
  /** Per-entity field-validation plans (required / type / enum / maxLength), keyed by entity name. */
  readonly validationPlans?: ReadonlyMap<string, EntityValidationPlan>;
  /** Lets tenant settings override a sequence's format/start/resetPeriod at runtime. */
  readonly settingsStore?: SettingsStore;
  /**
   * Reads the tenant's settings once before a write transaction opens and serves them to the write
   * effects inside it, so no effect borrows a second pooled connection while the transaction holds
   * one. Present exactly when `settingsStore` is; see `settings-snapshot.ts` for the measured
   * deadlock it closes.
   */
  readonly settingsScope?: TransactionSettingsScope;
  /**
   * Per-entity sensitive-field policy (privileged roles, per class). The *same* seam the
   * gateway's response redaction reads, deliberately: ADR-0329 put one function behind both
   * halves so a role cannot end up able to write a class it may not read, and two policy
   * sources would reintroduce exactly that divergence.
   */
  readonly policyForEntity?: (entity: string) => SensitiveFieldPolicy | undefined;
  /** Entity → its classified fields, from `buildClassifiedFieldIndex`. */
  readonly classifiedFields?: ReadonlyMap<string, readonly ClassifiedField[]>;
  /** Which half of the field-level write rule is in force. Defaults to `explicit_only`. */
  readonly writeMaskMode?: WriteMaskMode;
  /**
   * Discharges the `abac` policy key a manifest grant may carry, for the entity check *and* the
   * write mask — one seam for both, like `policyForEntity`, so the two halves of one grant cannot
   * be answered by two evaluators. Absent is the fail-closed reading rather than "no obligation":
   * `rbacCheck` and `validateClassifiedWriteMask` resolve an obligation they cannot discharge
   * `undischargeable` and refuse, which is what makes an abac-qualified grant conditional at all.
   */
  readonly abacEvaluator?: AbacEvaluator;
  /**
   * The batch arm beside `abacEvaluator`, read only where one grant is decided for a whole page:
   * the `list` arm's row filter. A deployment that supplies neither pays nothing; one that supplies
   * only this gets every obligation refused, because `dischargeAbacBatch` will not use a batch
   * without its single sibling.
   */
  readonly abacBatchEvaluator?: AbacBatchEvaluator;
  /**
   * Seals the keyset cursor at this boundary — opened on the way in, sealed on the way out — so the
   * token a client holds is opaque to the client and still the plaintext keyset to every store.
   *
   * **Absent means cursors are served plaintext**, which is the pre-ADR-0346 behaviour and is what
   * every deployment without a cursor secret gets; the arm then takes exactly the path it took
   * before. The boot refusal that makes that a deliberate choice rather than an oversight lives in
   * `apps/operate-server`, which is the layer that knows whether a secret was configured.
   */
  readonly cursorSealer?: CursorSealer;
  /**
   * Per-entity: which body keys a client may name, and which fields the server owns. Absent, no key
   * is checked — the shape of every hand-built context in this package's tests; `compileOperateServer`
   * always supplies it.
   */
  readonly writeSurfaces?: ReadonlyMap<string, WriteSurface>;
  /**
   * Refuse an approve-class transition fired by the record's own creator (`--segregation-of-duties`).
   * Off by default: a single-user tenant has nobody else to approve, and turning it on there would
   * leave every bill unapprovable.
   */
  readonly segregationOfDuties?: boolean;
  /**
   * What else an approver must not have written under `segregationOfDuties`: the record's last edit
   * where only edits reach the from-state, and the records it owns. Built from the manifest when the
   * switch is on; absent, only the creator is refused.
   */
  readonly approvalContent?: ApprovalContent;
  /**
   * Per-entity state field a write is decided from — the lifecycle's, or for a lock-guarded entity
   * with no lifecycle the `state` its guard reads. An update or delete that loaded its record is written conditional on
   * that field still holding what was read, because the guards (a document lock above all) decided
   * from that read: without it a PATCH that read `draft` landed on an invoice a concurrent `send`
   * had already posted. Absent, an update is unconditional on state, as in the hand-built test
   * contexts; `compileOperateServer` always supplies it.
   */
  readonly lifecycleStateFields?: ReadonlyMap<string, string>;
  /**
   * Where each successful entity write is recorded — inside the write's own transaction on a
   * transactional store, so the write and its record commit or roll back together. Absent, nothing
   * is recorded, which is the state of every hand-built context and of `--store memory`; present,
   * a record that cannot be made refuses the write (503 `audit_unavailable`) rather than letting it
   * report success unaccounted for.
   */
  readonly entityAudit?: EntityWriteAuditor;
  /**
   * Fields withheld from the trail beside the sensitive-classified ones (ADR-0615): each entity's
   * `dataSubject` identifiers and the fields its erasure declaration anonymises.
   */
  readonly auditPersonalFields?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Where the cause of a fixed-body 500 goes — an unclassified write failure, and a list page the
   * store refused because a row could not be read back. **Required**: the body of both answers is
   * deliberately empty of the cause, so a context that could omit this would be one where the cause
   * reaches nobody, which is what it was before (see `handler-fault.ts`).
   */
  readonly reportFault: HandlerFaultReporter;
  readonly clock?: { now(): Date };
}

export function authPrincipal(
  resolved: ResolvedPrincipal | null,
  principalRoles: HandlerContext["principalRoles"],
): Principal {
  const { primaryRole, secondaryRoles } = principalRoles(resolved);
  return {
    kind: "user",
    tenantId: (resolved?.tenantId ?? "") as Principal["tenantId"],
    userId: (resolved?.principalId ?? null) as Principal["userId"],
    primaryRole,
    secondaryRoles: secondaryRoles ?? [],
    // Resolved in the auth stage, not here: `null` when the deployment configured no attribute
    // directory, or when this credential names no person. `{}` would assert the principal has no
    // attributes, which is a different fact and the one that lets a policy be answered.
    abacAttributes: principalAbacAttributes(resolved),
    mfaProofAgeSeconds: resolved?.mfaProofAgeSeconds ?? null,
  };
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/**
 * What a failed write unit tells the caller. A constant and not an interpolation, so no future edit
 * can put the exception back by changing one argument; `writeTxn`'s catch carries the reasoning.
 */
const WRITE_FAILED_CLIENT_DETAIL = "the write could not be completed";

/**
 * The write carries no caller-supplied field, so no unique violation it raises is the caller's to
 * fix — true of `delete`, which has no body, and of a transition, whose patch is the state the
 * *manifest's* workflow names plus a timestamp.
 *
 * A named empty list rather than a bare `[]` at the two call sites, because the empty set is the
 * *claim* here — it asserts the write supplied nothing, as against a caller whose keys nobody
 * gathered — and ADR-0331's rule is that those two must stay distinguishable wherever the
 * difference decides an answer. Here it decides a 409 against a 500.
 */
const NO_CALLER_SUPPLIED_FIELD: readonly string[] = [];

/**
 * Which ABAC grant position each route action's entity-level check evaluates in, as a **total map**
 * so a seventh action is a compile error rather than a member inheriting whichever answer a
 * condition happened to give it — and the answer it would inherit is the one that refuses a
 * record-bearing obligation nobody declared unanswerable.
 *
 * Whether the action can supply the record is read *through* this map off
 * `ABAC_RECORD_AVAILABILITY`, not restated here: that map is the contract a boot check refuses a
 * manifest against, so a handler that re-asked where the contract says it cannot — or gave up where
 * the contract says it can — would make the boot refusal and the request path disagree about the
 * same position.
 */
const ACTION_GRANT_POSITION: Readonly<Record<RouteAction, AbacGrantPosition>> = {
  list: "entity_list",
  read: "entity_read",
  create: "entity_create",
  update: "entity_update",
  delete: "entity_delete",
  transition: "entity_transition",
};

/** Whether this action's handler can load the stored record and ask the obligation again. */
function actionCanSupplyRecord(action: RouteAction): boolean {
  return ABAC_RECORD_AVAILABILITY[ACTION_GRANT_POSITION[action]] === "always";
}

/** Re-asks an entity-level obligation with the record in hand; a 403 output, or null to proceed. */
type ObligationReAsk = (record: EntityRecord) => HandlerOutput | null;

/**
 * The entity-level 403.
 *
 * A `deferred` refusal at a position that can **never** hold a record carries the structural reason
 * as well as `rbacCheck`'s own: the bare reason names the policy and the outcome and says nothing
 * about the position, and "deferred" on its own reads like a retry when a create has no record to
 * retry with and a list decides for a set. The prose is `@crossengin/auth`'s, so the 403 an operator
 * reads and the boot refusal that could have warned them cannot word one fact two ways.
 */
function entityForbidden(action: RouteAction, decision: AuthorizationDecision): HandlerOutput {
  // The obligation is surfaced because the refusals need different actions: `denied` is "your
  // attributes do not match", `undischargeable` is "this deployment cannot evaluate this policy",
  // and `deferred` is "this policy needs the stored record". Two flat fields rather than a nested
  // object, so this and the write mask's 403 are one shape. The policy key is an opaque name the
  // deployment chose, never a value.
  const structural =
    isAbacDeferred(decision.abac) && !actionCanSupplyRecord(action)
      ? ABAC_RECORD_AVAILABILITY_REASONS[ACTION_GRANT_POSITION[action]]
      : null;
  return json(403, {
    error: "forbidden",
    detail:
      structural === null ? decision.reason : `${decision.reason ?? "refused"}: ${structural}`,
    ...(decision.abac !== undefined
      ? { abacPolicyKey: decision.abac.policyKey, abacOutcome: decision.abac.outcome }
      : {}),
  });
}

/**
 * Builds the gateway `Handler` for one route spec: enforces the manifest's RBAC
 * (403 on an unauthorized role), executes the CRUD/transition against the store,
 * and returns the full record. Field-level redaction happens at the gateway's
 * `transform_response` stage, per-caller — handlers return every field.
 *
 * Every *row*, too, with one exception: a record-bearing obligation on the entity's `list` grant is
 * answered per row and the refused rows are dropped from the page. That is row filtering and it
 * cannot move to the gateway, because the gateway sees a response and not the records the page was
 * a slice of.
 */
export function buildSpecHandler(spec: RouteSpec, ctx: HandlerContext): Handler {
  return async ({ request, principal, params, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null) {
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    }

    // Hoisted rather than re-derived per call site: the write mask asks the same question of the
    // same principal, and two independent constructions could answer it from two role sets.
    const auth = authPrincipal(principal, ctx.principalRoles);
    // The person a write is attributed to, or null when the credential names none. Through
    // `principalUserId` and not `principalId` directly: a bare api-key resolves to one placeholder
    // shared by every such key, and writing that into `created_by` would claim one actor for many.
    const actorUserId = principalUserId(principal);
    // What `created_by`/`updated_by` and the maker-checker comparison read: the person for a person,
    // **and the agent for an agent** (ADR-0501), so a record an agent made names that agent. Separate
    // from `actorUserId`, which the audit row's actor kind is decided from and must stay `null` for an
    // agent — the agent is named in the row's reason instead, so it never reads as a person.
    const actorId = principalActorId(principal);
    const agentId = principal?.principalKind === "agent" ? actorId : null;
    // What every record of a write by this request carries, assembled once so the five write paths
    // cannot attribute one request two ways.
    const origin = systemWriteOriginOf(principal);
    const writeIdentity = {
      operationId: spec.operationId,
      requestId: request.id,
      entity: spec.entity,
      tenantId,
      actorUserId,
      agentId,
      origin,
    };
    // Built once and used three ways — asked with no record, re-asked with one, and handed to
    // `rbacCheckForRecords` for a whole page — because every one of those must differ in **nothing
    // but the record**: separate construction sites could drift in the principal, the operation or
    // the evaluator, and then "the record admitted it" would be an answer to a different question
    // from the one that deferred.
    const entityCheck: Omit<RbacCheckInput, "record"> = {
      principal: auth,
      permissions: ctx.permissions,
      roles: ctx.roles,
      entity: spec.entity,
      operation: spec.authOperation,
      ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
      ...(ctx.abacBatchEvaluator !== undefined
        ? { abacBatchEvaluator: ctx.abacBatchEvaluator }
        : {}),
    };
    const askEntity = (record?: Readonly<Record<string, unknown>>): AuthorizationDecision =>
      rbacCheck({ ...entityCheck, ...(record !== undefined ? { record } : {}) });
    const decision = askEntity();
    // A `deferred` refusal is "the policy needs the stored record and this call site had none", and
    // it stays a **refusal** — `ABAC_OUTCOME_ALLOWS.deferred` is false — until the action loads the
    // record and asks again. So this flag records an outstanding obligation and grants nothing: an
    // action that forgets to re-ask refuses, which is ADR-0340's defect (an obligation handed back
    // and dropped) failing in the safe direction one level up.
    //
    // `list` re-asks differently from the other four and that is the one thing to know about it: it
    // asks once per row of the page it loaded and **drops** the rows that are refused, because a
    // list decides for a set and there is no single record a 403 could be about. See the arm.
    const obligationOutstanding =
      !decision.allowed && isAbacDeferred(decision.abac) && actionCanSupplyRecord(spec.action);
    if (!decision.allowed && !obligationOutstanding) return entityForbidden(spec.action, decision);

    /**
     * Discharges an outstanding obligation now that the record is loaded. Nothing may be written
     * between the deferral and this call: the only step permitted in between is the load itself.
     * A second `deferred` answer with the record supplied is an evaluator that cannot be satisfied
     * on this path, and refuses like any other non-allowing outcome.
     */
    const resolveObligation: ObligationReAsk = (record) => {
      const again = askEntity(record);
      return again.allowed ? null : entityForbidden(spec.action, again);
    };

    const id = params["id"] ?? "";
    switch (spec.action) {
      case "list": {
        const config = spec.listConfig ?? FALLBACK_LIST_CONFIG;
        const fields = parseFields(request.query);
        const parsed = parseListQuery(request.query, config);
        // First, and before anything is read: a surface this entity does not serve used to be
        // dropped, and the response was then indistinguishable from one where it had been honoured
        // — so `?tax_id=X` on an entity that declines to filter `tax_id` returned every vendor
        // under a 200. The caller is told instead. Ordered ahead of the cursor open and the
        // addressing guard because this refusal is decidable from the request alone.
        if (parsed.unserved.length > 0) return unservedRefused(spec.entity, parsed.unserved[0]!);
        const asked = { ...parsed.query, ...(fields !== null ? { fields } : {}) };
        // The sealer's context is built **once** and used for both the open and the seal below. An
        // open that succeeded against one context and a seal issued under another would hand the
        // caller a cursor their very next request cannot use — a walk that dies on page two — so the
        // two halves read one object rather than constructing it twice.
        //
        // `asked.sort` is the *effective* sort, the view's default where the request named none, and
        // that is the right thing to bind: it is the ordering the store's keyset is aligned to, so a
        // cursor is confined to the ordering it was derived under whether or not the caller spelled
        // it out. Null with no sealer, so that path allocates nothing and `query` below is `asked`
        // itself.
        const sealing =
          ctx.cursorSealer === undefined
            ? null
            : {
                sealer: ctx.cursorSealer,
                context: { tenantId, entity: spec.entity, sort: asked.sort },
              };
        // Before the store call and before the addressing guard: a cursor that is not for this
        // request is answered without reading anything.
        const opened =
          sealing !== null && asked.cursor !== null
            ? sealing.sealer.open(asked.cursor, sealing.context)
            : null;
        if (opened?.kind === "refused") return cursorRefused(opened.reason);
        const query = opened === null ? asked : { ...asked, cursor: opened.value };
        if (obligationOutstanding) {
          // Before the store call: a query that may not be answered must not be run, and the
          // refusal is about what the caller asked to be *told* rather than about anything the
          // store holds. The withheld set is the entity's classified fields and not this caller's
          // own redaction set, which is computed at the gateway after the handler has returned —
          // so it is wider than strictly necessary, wrong only in the refusing direction, and only
          // while a record policy is dropping rows at all.
          const addressing = withheldAddressing(
            query,
            new Set((ctx.classifiedFields?.get(spec.entity) ?? []).map((f) => f.name)),
          );
          if (addressing !== null) return addressingRefused(spec.entity, addressing);
        }
        // The store's half of the same refusal. `parsed.unserved` above covers a surface the
        // *manifest* does not declare, which is decidable from the request; this covers one the
        // manifest declares and the store cannot express — a filter on a column held as pgcrypto
        // ciphertext, say — which only the store knows. Caught here rather than left to propagate,
        // because an uncaught throw is a 500 and this is a 400: the query cannot be answered, and
        // which query cannot be answered is something the caller needs told.
        let page: ListPage;
        try {
          page = await ctx.store.listPage(tenantId, spec.entity, query);
        } catch (err) {
          if (err instanceof ListSurfaceUnserveable) return storeRefused(err);
          // A stored row this server cannot read back. Refused and **not** shortened (ADR-0405):
          // the generic list has no sibling count to disagree with a short page, so a missing row
          // would read as a record that does not exist. The catch covers the store call alone, so
          // nothing the handler does after it can be mistaken for this. The body names the entity
          // and nothing about the rows — their ids and the refusal's field path go to the operator,
          // under the request id the caller holds. 500 and not 503: the row stays unreadable until
          // someone repairs it, and a 503 invites a retry that cannot help.
          //
          // Two producers, and the second is the live one: the column store refuses a row its
          // mapper cannot read (`ListRowUnreadable`, naming the ids), and the wire-type decorators
          // over both stores refuse a *stored* value they cannot render — a `TIMESTAMPTZ` past year
          // 275760 reaches them as the string "Invalid Date" — which used to escape this catch as
          // an unclassified throw. Theirs names the entity and field and not the row, because they
          // stop at the first record.
          if (isStoredRowUnreadable(err)) {
            reportHandlerFault(ctx.reportFault, {
              kind: "page_unreadable",
              operationId: spec.operationId,
              entity: spec.entity,
              requestId: request.id,
              error: err,
            });
            return json(500, {
              error: "page_unreadable",
              detail:
                `a stored ${spec.entity} on this page cannot be read by this server, so the page is ` +
                // "What refused it", not "the records": the decorator producer names the entity
                // and field, not the row (measured live), so naming rows would be false of one arm.
                `refused rather than served without it; what refused it is in the server log ` +
                `under this request's id`,
            });
          }
          throw err;
        }
        // Deliberately **not** `resolveObligation`: that helper turns a refusal into a 403, which is
        // right where the act decides about one named record and wrong here — the whole point of
        // this position is that a denial is not an error, it is a row the caller is not shown.
        const visible = obligationOutstanding
          ? admittedRecords(entityCheck, page.records)
          : page.records;
        const data = fields === null ? visible : visible.map((r) => projectRecord(r, fields));
        return json(200, {
          data,
          // **`nextCursor` is the store's position and not the visible rows', and a short page is
          // the correct answer.** It is
          // derived in the store from the last row of *its* slice and is non-null iff the store had
          // more rows, so termination is `nextCursor === null` and nothing else. Re-deriving it from
          // the last *visible* row would make a fully-denied page carry no cursor, and the walk
          // would then stop early — silently truncating a result the caller is entitled to — or, on
          // a cursor taken from a row that was dropped, repeat. So a page may come back with fewer
          // than `limit` rows, or with none, while the cursor is non-null; the next reader's
          // instinct will be to "fix" that, and the fix is the bug.
          //
          // Nor is the page re-filled by fetching until `limit` rows survive: that makes the work
          // per request depend on the policy's selectivity — a caller who may see 1% of rows would
          // cost ~100 store calls for one page — which is a denial of service reachable from a
          // manifest declaration. One store call per request, exactly as before.
          //
          // The seal is an envelope *around* that rule and does not touch it: `null` stays `null`,
          // because an absent cursor is the end of the walk and a sealed empty string is a position.
          page: {
            limit: query.limit,
            nextCursor:
              sealing === null || page.nextCursor === null
                ? page.nextCursor
                : sealing.sealer.seal(page.nextCursor, sealing.context),
            // Field names only, which the caller already holds from the schema; omitted rather than
            // `[]` when nothing was left out, so the common page is byte-identical to before.
            ...(page.searchNarrowedBy !== undefined && page.searchNarrowedBy.length > 0
              ? { searchNarrowedBy: page.searchNarrowedBy }
              : {}),
          },
        });
      }
      case "read": {
        const record = await ctx.store.get(tenantId, spec.entity, id);
        if (record === null) return json(404, { error: "not_found" });
        if (obligationOutstanding) {
          // **403, not 404.** Answering 404 for a record that exists would make a record-predicate
          // refusal indistinguishable from a missing record — the conflation ADR-0331 refuses
          // between `null` and `{}`, here between "not yours" and "not there" — so an operator
          // reading the log could not tell which happened, and a wrong answer is worse than a
          // refusal (ADR-0336's `IdempotencyStore.get` rule). The cost is that the caller learns
          // the id exists; the population able to learn it is already the population holding the
          // entity-level `read` grant, which this caller passed to get here.
          const refused = resolveObligation(record);
          if (refused !== null) return refused;
        }
        const fields = parseFields(request.query);
        return json(200, fields === null ? record : projectRecord(record, fields));
      }
      case "create": {
        const pre = await precheckCreate(ctx, spec.entity, auth, actorId, tenantId, parsedBody);
        if (!pre.ok) return pre.output;
        let body = pre.body;
        const { createKeys, settings } = pre;
        // Allocated here and not inside `writeTxn`: the Postgres allocator commits on a connection
        // of its own, so allocating while the entity transaction holds one takes two pool slots per
        // create — as many concurrent creates as the pool has connections each hold one and wait for
        // a second that never frees. So before a number is spent, the two refusals the transaction
        // would decide deterministically are asked first, on the store outside any transaction: an
        // id conflict and a guard refusal (measured: each spent one, INV-…02 and INV-…04 between
        // three successful creates). Both are asked again inside the transaction, which decides.
        // What still spends a number is a write the pre-flight passed and the transaction refused —
        // a concurrent change between the two, the store's own refusal (a dangling reference, a
        // unique violation), a throwing effect or a failed commit — and a draft deleted later.
        const callerId = createKeys.includes("id") ? (parsedBody?.["id"] as string) : null;
        if (sequenceAllocationPending(ctx, spec.entity, body)) {
          if (
            callerId !== null &&
            (await ctx.store.get(tenantId, spec.entity, callerId)) !== null
          ) {
            return idConflict(spec.entity);
          }
          const early = await guard(ctx, {
            operation: "create",
            entity: spec.entity,
            tenantId,
            id: null,
            before: null,
            after: body,
            store: ctx.store,
          });
          if (early !== null) return early;
        }
        body = await applyEntitySequences(ctx, spec.entity, tenantId, body, settings);
        return writeTxn(
          ctx,
          writeIdentity,
          tenantId,
          async (store) => {
            // A caller-supplied id that already exists in this tenant is a 409 rather than whatever
            // the store does with it: the in-memory store overwrote the record and the Postgres stores
            // raised an unattributed key violation answered as a 500. Asked inside the transaction;
            // a concurrent insert of the same id can still reach the store's own refusal.
            if (callerId !== null && (await store.get(tenantId, spec.entity, callerId)) !== null) {
              return idConflict(spec.entity);
            }
            const block = await guard(ctx, {
              operation: "create",
              entity: spec.entity,
              tenantId,
              id: null,
              before: null,
              after: body,
              store,
            });
            if (block !== null) return block;
            const created = await store.create(tenantId, spec.entity, body);
            const createdId = typeof created["id"] === "string" ? (created["id"] as string) : null;
            await runEffects(ctx, {
              operation: "create",
              entity: spec.entity,
              tenantId,
              id: createdId,
              before: null,
              after: created,
              store,
            });
            await recordEntityWrite(ctx, {
              ...writeIdentity,
              action: "create",
              recordId: createdId,
              detail: null,
              before: null,
              after: created,
              store,
            });
            return json(201, created);
          },
          createKeys,
          callerId,
        );
      }
      case "update": {
        // Optimistic concurrency: a client MAY send the `updated_at` it last read as a reserved
        // `expectedUpdatedAt`; it's stripped from the stored patch and, on mismatch, the write is
        // rejected 409 (a lost-update guard for the generic editor). Absent → unconditional.
        const raw = { ...(parsedBody ?? {}) };
        const expectedUpdatedAt =
          typeof raw[EXPECTED_UPDATED_AT_KEY] === "string"
            ? (raw[EXPECTED_UPDATED_AT_KEY] as string)
            : null;
        delete raw[EXPECTED_UPDATED_AT_KEY];
        // `raw` with the concurrency token removed is exactly the caller's field set, and
        // `updated_at` is merged below rather than above for that reason. Before `validateEntity`,
        // so a 403 for a field you may not write is never preceded by a 422 naming the others.
        //
        // The mask runs with **no record** here and is re-run with `before` inside the transaction
        // if it deferred. The cost of that is an ordering change worth writing down: the mask
        // short-circuits on the *first* refusing field and a deferral is a refusal, so when a
        // written field's `update` grant carries a record-bearing obligation the fields after it
        // are not checked before the 422 — a caller with both a role violation on a later field and
        // an invalid body now gets the 422 first. That is bounded, and ADR-0339's ordering argument
        // says why: the 422-first concern is an *unauthorized* caller harvesting the entity's shape,
        // and this caller has already passed the entity-level `update` role check, so they could
        // learn the same shape from a valid write on a record they do own. A mode flag on the mask
        // to recover the ordering would be worse than the ordering: a boolean that changes
        // fail-closed semantics is the thing this seam exists to not have.
        const updateMask = evaluateMask(ctx, spec.entity, auth, "update", Object.keys(raw));
        if (updateMask?.kind === "refused") return maskForbidden(spec.entity, updateMask.refusal);
        const maskDeferred = updateMask?.kind === "deferred";
        const updateSurface = ctx.writeSurfaces?.get(spec.entity);
        if (updateSurface !== undefined) {
          const refused = writeSurfaceRefusal(updateSurface, Object.keys(raw), "update");
          if (refused !== null) return surfaceRefused(spec.entity, refused);
        }
        const updateErrors = validateEntity(ctx, spec.entity, raw, "update");
        if (updateErrors !== null) return updateErrors;
        const updateRefs = namedFileReferences(ctx, spec.entity, raw);
        if (updateRefs.length > 0) {
          const refused = await fileReferenceRefusal(ctx, spec.entity, tenantId, updateRefs);
          if (refused !== null) return refused;
        }
        const patch = {
          ...raw,
          updated_at: nowIso(ctx),
          ...(updateSurface?.stampsActor === true ? { [UPDATED_BY_FIELD]: actorId } : {}),
        };
        return writeTxn(
          ctx,
          writeIdentity,
          tenantId,
          async (store) => {
            // An outstanding obligation — entity-level or field-level — forces the load, on top of
            // the three reasons that already did. Without it the record is never fetched for a plain
            // patch and the obligation could only refuse.
            // A recorder forces it too: a record of an update with no `before` is a record that cannot
            // say what changed, which is most of what an audit of an update is for.
            const needsBefore =
              hasGuards(ctx) ||
              hasEffects(ctx) ||
              expectedUpdatedAt !== null ||
              obligationOutstanding ||
              maskDeferred ||
              ctx.entityAudit !== undefined;
            const before = needsBefore ? await store.get(tenantId, spec.entity, id) : null;
            if (needsBefore && before === null) return json(404, { error: "not_found" });
            // Authorization precedes business logic: both obligations are discharged here, after the
            // load and the 404 and **before** the 409, the guard and every write. A 409 is a
            // lost-update report about a record this caller may turn out not to be allowed to touch,
            // so answering it first would disclose that the record had been modified.
            if (obligationOutstanding && before !== null) {
              const refused = resolveObligation(before);
              if (refused !== null) return refused;
            }
            if (maskDeferred && before !== null) {
              // A second `deferred` with the record supplied is an evaluator that cannot be satisfied
              // on this path, so it is refused like any other non-allowing outcome — and with no
              // structural reason appended, because the position *can* supply a record and did.
              const again = evaluateMask(
                ctx,
                spec.entity,
                auth,
                "update",
                Object.keys(raw),
                before,
              );
              if (again !== null) return maskForbidden(spec.entity, again.refusal);
            }
            // The comparison answers "was it modified before this transaction read it"; the
            // precondition handed to the store answers "since", which the comparison alone could not —
            // two requests carrying the same token both passed it and the second overwrote the first.
            let readUpdatedAt: string | null = null;
            if (expectedUpdatedAt !== null && before !== null) {
              const current =
                typeof before["updated_at"] === "string" ? (before["updated_at"] as string) : null;
              if (current !== null && current !== expectedUpdatedAt) {
                return modifiedSinceLoaded(current);
              }
              readUpdatedAt = current;
            }
            const block = await guard(ctx, {
              operation: "update",
              entity: spec.entity,
              tenantId,
              id,
              before,
              after: { ...(before ?? {}), ...patch },
              store,
            });
            if (block !== null) return block;
            // The guards just decided from `before`'s state — a document lock above all — so the write
            // holds only while that state does. Without it a PATCH that read `draft` landed on an
            // invoice a concurrent `send` had posted, editing a locked document after its GL entry.
            // The state alone and not `updated_at`, so two untokened edits that move no state still
            // both land, as they always have.
            const stateField = ctx.lifecycleStateFields?.get(spec.entity);
            const expected: Record<string, unknown> = {};
            if (readUpdatedAt !== null) expected["updated_at"] = readUpdatedAt;
            if (stateField !== undefined && before !== null)
              expected[stateField] = before[stateField];
            let record: EntityRecord | null;
            if (Object.keys(expected).length === 0) {
              record = await store.update(tenantId, spec.entity, id, patch);
            } else {
              const written = await store.updateIf(tenantId, spec.entity, id, patch, expected);
              if (written.kind === "precondition_failed") {
                if (readUpdatedAt === null) {
                  return json(409, {
                    error: "state_changed",
                    detail: `another request moved this ${spec.entity} to a different state while this update was in flight; nothing was written — re-read it`,
                  });
                }
                const now = await store.get(tenantId, spec.entity, id);
                const at =
                  now !== null && typeof now["updated_at"] === "string"
                    ? (now["updated_at"] as string)
                    : null;
                return modifiedSinceLoaded(at);
              }
              record = written.kind === "updated" ? written.record : null;
            }
            if (record === null) return json(404, { error: "not_found" });
            await runEffects(ctx, {
              operation: "update",
              entity: spec.entity,
              tenantId,
              id,
              before,
              after: record,
              store,
            });
            await recordEntityWrite(ctx, {
              ...writeIdentity,
              action: "update",
              recordId: id,
              detail: null,
              before,
              after: record,
              store,
            });
            return json(200, record);
          },
          Object.keys(raw),
        );
      }
      case "delete": {
        // No write mask: a delete carries no body, so there is no caller-supplied field to mask.
        // Whether this principal may destroy the record is the entity-level `delete` grant,
        // already checked above. `NO_CALLER_SUPPLIED_FIELD` says the same thing to `writeTxn` — and
        // a delete can still raise `23505`, through an `ON DELETE SET NULL` cascade that collides
        // two siblings on a unique column, which is a consequence of the schema and not of
        // anything this caller typed.
        return writeTxn(
          ctx,
          writeIdentity,
          tenantId,
          async (store) => {
            // An outstanding obligation forces the load: the record is what the policy is about.
            // A recorder forces the load: a record of a delete that does not hold what was deleted
            // records only that something with this id is gone.
            // A lifecycle forces it too: the delete is then decided on the state it read, and the
            // removal below is conditional on that state.
            const stateField = ctx.lifecycleStateFields?.get(spec.entity);
            const needsBefore =
              hasGuards(ctx) ||
              hasEffects(ctx) ||
              obligationOutstanding ||
              ctx.entityAudit !== undefined ||
              stateField !== undefined;
            const before = needsBefore ? await store.get(tenantId, spec.entity, id) : null;
            if (needsBefore && before === null) return json(404, { error: "not_found" });
            // Before the guard and before `remove`: a destroyed record is not recoverable by a later
            // refusal, which is the whole of the "nothing is written before the obligation is
            // discharged" invariant on this action.
            if (obligationOutstanding && before !== null) {
              const refused = resolveObligation(before);
              if (refused !== null) return refused;
            }
            const block = await guard(ctx, {
              operation: "delete",
              entity: spec.entity,
              tenantId,
              id,
              before,
              after: before ?? {},
              store,
            });
            if (block !== null) return block;
            // Conditional on the state the guards just decided from, as the update path is. Measured
            // before: a delete that read `cart` and a concurrent `place` both succeeded — 204 and 200,
            // the placement's posting fired, and the order it posted for was gone.
            if (stateField !== undefined && before !== null) {
              const removal = await store.removeIf(tenantId, spec.entity, id, {
                [stateField]: before[stateField],
              });
              if (removal.kind === "not_found") return json(404, { error: "not_found" });
              if (removal.kind === "precondition_failed") {
                return json(409, {
                  error: "state_changed",
                  detail: `another request moved this ${spec.entity} to a different state while this delete was in flight; nothing was deleted — re-read it`,
                });
              }
            } else {
              const removed = await store.remove(tenantId, spec.entity, id);
              if (!removed) return json(404, { error: "not_found" });
            }
            await runEffects(ctx, {
              operation: "delete",
              entity: spec.entity,
              tenantId,
              id,
              before,
              after: before ?? {},
              store,
            });
            await recordEntityWrite(ctx, {
              ...writeIdentity,
              action: "delete",
              recordId: id,
              detail: null,
              before,
              after: null,
              store,
            });
            return { kind: "empty", status: 204 };
          },
          NO_CALLER_SUPPLIED_FIELD,
        );
      }
      case "transition":
        // No write mask: a transition takes no body and writes `{[stateField]: toState,
        // updated_at}` — both values chosen by the manifest's workflow and the clock, neither
        // supplied by the caller. Masking a server-chosen patch would refuse a transition whose
        // state field happens to be classified, for every role, on behalf of nobody. Which
        // principals may fire it is the per-transition grant, already checked above — and if that
        // grant's policy needs the record, the re-ask is threaded in as one nullable function
        // rather than as a flag plus a resolver, so the two facts ("an obligation is outstanding"
        // and "here is how to discharge it") cannot be passed out of step with each other.
        return applyTransition(
          spec,
          ctx,
          tenantId,
          id,
          obligationOutstanding ? resolveObligation : null,
          actorId,
          request.id,
          origin,
          agentId,
        );
    }
  };
}

/**
 * What the create arm decides before it spends a sequence number or opens a transaction.
 * `settings` rides along because the sequence allocation after it reads them too.
 */
export type CreatePrecheck =
  | {
      readonly ok: true;
      /** The body with literal and settings defaults applied and the server's stamps added. */
      readonly body: Record<string, unknown>;
      readonly createKeys: readonly string[];
      readonly settings: TenantSettings | undefined;
    }
  | { readonly ok: false; readonly output: HandlerOutput };

/**
 * The create arm's checks up to the first one the transaction decides: the write mask on the
 * caller's own keys, the write surface, the defaults and stamps, the validation plan and the file
 * references. One function behind the create handler and the record-import preview (ADR-0497), so a
 * row the preview passes is a row these checks pass and a row it refuses carries the create's own
 * answer — two spellings would be a preview that disagrees with the write it previews.
 */
export async function precheckCreate(
  ctx: HandlerContext,
  entity: string,
  auth: Principal,
  actorId: string | null,
  tenantId: string,
  parsedBody: Record<string, unknown> | null,
): Promise<CreatePrecheck> {
  // Field-level write authorization, on the **caller's own keys** and nothing else. It runs
  // here, before the settings read and before any default is applied, for two reasons:
  //
  // 1. A sequence / literal / settings default and the `created_at`/`updated_at` stamp are
  //    the *server* writing a field, not the caller writing it. Masking those would refuse
  //    an entity whose classified field carries a server default for every role on earth.
  // 2. The 403 must precede `validateEntity`'s 422. A 422 enumerates the fields the body is
  //    missing, so answering it first would hand an unauthorized caller a map of what to
  //    send next. The authorization answer comes first.
  //
  // No record is passed, and none ever can be: the record a field's policy is about does not
  // exist until this write commits. So a record-bearing obligation answers `deferred` here
  // and that is **final**, carrying the structural reason — `deferred` on its own reads like
  // a retry, and there is nothing to retry with.
  // The caller's own keys, read once and used twice: the write mask asks "may they write
  // these", `writeTxn` asks "did they name the field a unique index refused". Both questions
  // are about the same set and the comment above is the shared reason, so a second
  // `Object.keys` here would be a second spelling of one rule.
  const createKeys = Object.keys(parsedBody ?? {});
  const createMask = evaluateMask(ctx, entity, auth, "create", createKeys);
  if (createMask !== null) {
    return {
      ok: false,
      output: maskForbidden(
        entity,
        createMask.refusal,
        createMask.kind === "deferred" ? ABAC_RECORD_AVAILABILITY_REASONS.field_update : undefined,
      ),
    };
  }
  // After the mask, so a field this principal may not write is a 403 before a 422 tells them
  // anything about the entity's shape, and before validation, so a key the server owns is
  // named as such rather than type-checked as though the client could set it.
  const surface = ctx.writeSurfaces?.get(entity);
  if (surface !== undefined) {
    const refused = writeSurfaceRefusal(surface, createKeys, "create");
    if (refused !== null) return { ok: false, output: surfaceRefused(entity, refused) };
    if (createKeys.includes("id") && !callerRecordIdIsWellFormed(parsedBody?.["id"])) {
      return {
        ok: false,
        output: json(422, {
          error: "record_id_malformed",
          detail:
            "a caller-supplied id must be 1-200 characters of letters, digits, '_' or '-'; omit it and the server mints one",
          field: "id",
        }),
      };
    }
  }
  const settings =
    ctx.settingsStore !== undefined ? await ctx.settingsStore.get(tenantId) : undefined;
  let body = parsedBody ?? {};
  const settingsPlan = ctx.settingsDefaultPlans?.get(entity);
  if (settingsPlan !== undefined && settings !== undefined) {
    body = applySettingsDefaults(body, settingsPlan, settings, ctx.clock?.now());
  }
  body = applyLiteralDefaults(body, ctx.defaultPlans?.get(entity) ?? []);
  const createdAt = nowIso(ctx);
  body = {
    ...body,
    created_at: createdAt,
    updated_at: createdAt,
    ...(surface?.stampsActor === true
      ? { [CREATED_BY_FIELD]: actorId, [UPDATED_BY_FIELD]: actorId }
      : {}),
  };
  // Validate AFTER literal and settings defaults are applied, so a required field one fills
  // passes, and BEFORE a sequence number is allocated. A sequence field is server-managed, so
  // validation never reads it; allocating first only meant a refused create spent a number
  // (a 422 between JE-…30 and JE-…32, measured live).
  const createErrors = validateEntity(ctx, entity, body, "create");
  if (createErrors !== null) return { ok: false, output: createErrors };
  const createRefs = namedFileReferences(ctx, entity, body);
  if (createRefs.length > 0) {
    const refused = await fileReferenceRefusal(ctx, entity, tenantId, createRefs);
    if (refused !== null) return { ok: false, output: refused };
  }
  return { ok: true, body, createKeys, settings };
}

/**
 * The create write mask's answer for a set of keys alone, before any value is read — what the
 * record-import preview asks once for its mapped fields (ADR-0497), so a column mapped to a field
 * the person may not write is refused once rather than on every row. The same `evaluateMask` and
 * the same 403 the create arm answers, so the two cannot word one refusal two ways.
 */
export function createMaskRefusal(
  ctx: HandlerContext,
  entity: string,
  auth: Principal,
  keys: readonly string[],
): HandlerOutput | null {
  const mask = evaluateMask(ctx, entity, auth, "create", keys);
  if (mask === null) return null;
  return maskForbidden(
    entity,
    mask.refusal,
    mask.kind === "deferred" ? ABAC_RECORD_AVAILABILITY_REASONS.field_update : undefined,
  );
}

function idConflict(entity: string): HandlerOutput {
  return json(409, {
    error: "id_conflict",
    detail: `a ${entity} with this id already exists; a create cannot replace it`,
    field: "id",
  });
}

/** Whether a create of `entity` with this body would spend a sequence number. */
function sequenceAllocationPending(
  ctx: HandlerContext,
  entity: string,
  body: Record<string, unknown>,
): boolean {
  const plans = ctx.sequencePlans?.get(entity);
  if (ctx.allocator === undefined || plans === undefined) return false;
  return plans.some((p) => isSequenceFieldBlank(body[p.field]));
}

async function applyEntitySequences(
  ctx: HandlerContext,
  entity: string,
  tenantId: string,
  body: Record<string, unknown>,
  prefetchedSettings?: TenantSettings,
): Promise<Record<string, unknown>> {
  const plans = ctx.sequencePlans?.get(entity);
  if (ctx.allocator === undefined || plans === undefined || plans.length === 0) {
    return body;
  }
  const settings =
    prefetchedSettings ??
    (ctx.settingsStore !== undefined ? await ctx.settingsStore.get(tenantId) : undefined);
  return applySequenceDefaults({
    record: body,
    plans,
    allocator: ctx.allocator,
    tenantId,
    now: ctx.clock?.now() ?? new Date(),
    ...(settings !== undefined ? { resolveSpec: sequenceSpecResolver(settings) } : {}),
  });
}

async function applyTransition(
  spec: RouteSpec,
  ctx: HandlerContext,
  tenantId: string,
  id: string,
  resolveObligation: ObligationReAsk | null,
  actorId: string | null,
  requestId: string,
  origin: SystemWriteOrigin | null,
  agentId: string | null,
): Promise<HandlerOutput> {
  const t = spec.transition;
  if (t === undefined) return json(500, { error: "missing_transition_spec" });
  const site: WriteSite = { operationId: spec.operationId, entity: spec.entity, requestId };
  return writeTxn(
    ctx,
    site,
    tenantId,
    async (store) => {
      // Locked before anything is decided from it, and that is the half of serialising a line write
      // with its parent's transition that the line's own lock cannot supply: the transition's guards
      // read the lines (the journal balance, a recognition's tax split), and a line written by a
      // transaction this one did not wait for is a line those reads never saw — measured as a draft
      // entry posted Dr 1009 / Cr 10 because a line committed between the balance read and the write.
      // Holding the record exclusively while the lines are read makes a line writer, which takes the
      // parent `share` (`lockedDocumentGuard`), either finish first — so the read sees its line — or
      // wait and then read the parent's new state.
      const record = await store.getLocked(tenantId, spec.entity, id, "exclusive");
      if (record === null) return json(404, { error: "not_found" });
      // Right after the load and the 404, and **before** the from-state 409: authorization precedes
      // business logic. The record is already loaded unconditionally on this action, so there is
      // nothing to force — only a place to ask. A 409 names the state the record is in, which is a
      // fact about a record this caller may turn out not to be allowed to move at all.
      if (resolveObligation !== null) {
        const refused = resolveObligation(record);
        if (refused !== null) return refused;
      }
      // An unset state is the lifecycle's initial state — the create guard admits an omitted state as
      // exactly that — so it is checked like any other. It used to skip the check (`typeof current ===
      // "string" && …`), which let a stateless record fire any transition from anywhere. A stored value
      // that is set and is not a string is no state of this lifecycle at all, so it is refused rather
      // than read as either.
      const stored = record[t.stateField];
      const current = stored === undefined || stored === null ? t.initialState : stored;
      if (typeof current !== "string" || !t.fromStates.includes(current)) {
        return json(409, {
          error: "invalid_transition",
          detail:
            typeof current === "string"
              ? `'${t.name}' cannot fire from '${current}'`
              : `'${t.name}' cannot fire: '${t.stateField}' holds no state of this lifecycle`,
          allowedFrom: t.fromStates,
        });
      }
      // After the from-state 409, because "this transition cannot fire from here" is true whoever
      // asks, and before the guard and every write. Keyed on the transition and not the entity: the
      // same Bill is created by a clerk and edited by them freely; it is approving it that needs a
      // second person.
      if (ctx.segregationOfDuties === true && isApproveClassTransition(spec.entity, t.name)) {
        const refused = makerCheckerRefusal(
          spec.entity,
          t.name,
          record,
          actorId,
          ctx.writeSurfaces?.get(spec.entity)?.stampsActor === true,
        );
        if (refused !== null) return json(422, { error: refused.error, detail: refused.detail });
        // Asked after the record lock: a line writer holds the parent `share`, so the line set this
        // reads cannot gain a row before the transition commits.
        if (ctx.approvalContent !== undefined && actorId !== null) {
          const content = await approvalContentRefusal({
            content: ctx.approvalContent,
            store,
            tenantId,
            entity: spec.entity,
            transition: t.name,
            id,
            record,
            fromState: current,
            actorId,
            stampsActor: (entity) => ctx.writeSurfaces?.get(entity)?.stampsActor === true,
            childRemovers: ctx.entityAudit?.childRemovers?.bind(ctx.entityAudit) ?? null,
          });
          if (content !== null) return json(422, { error: content.error, detail: content.detail });
        }
      }
      const patch = {
        [t.stateField]: t.toState,
        updated_at: nowIso(ctx),
        ...(ctx.writeSurfaces?.get(spec.entity)?.stampsActor === true
          ? { [UPDATED_BY_FIELD]: actorId }
          : {}),
      };
      const block = await guard(ctx, {
        operation: "transition",
        entity: spec.entity,
        tenantId,
        id,
        before: record,
        after: { ...record, ...patch },
        store,
      });
      if (block !== null) return block;
      // Conditional on the state this transaction read, so two concurrent requests for one transition
      // cannot both fire it: the loser's write is refused after the winner commits and **its effects
      // never run** — which is what stopped a raced `send` posting the invoice to the GL twice. The
      // raw stored value and not `current`, because an unset state reads as the initial one above and
      // the store compares what it holds.
      const written = await store.updateIf(tenantId, spec.entity, id, patch, {
        [t.stateField]: stored,
      });
      if (written.kind === "not_found") return json(404, { error: "not_found" });
      if (written.kind === "precondition_failed") {
        return json(409, {
          error: "transition_conflict",
          detail: `another request moved this ${spec.entity} out of '${current}' while '${t.name}' was in flight; nothing was written — re-read it`,
        });
      }
      const after = written.record;
      await runEffects(ctx, {
        operation: "transition",
        entity: spec.entity,
        tenantId,
        id,
        before: record,
        after,
        store,
        transitionTo: t.toState,
      });
      await recordEntityWrite(ctx, {
        operationId: spec.operationId,
        requestId,
        action: "transition",
        entity: spec.entity,
        tenantId,
        recordId: id,
        actorUserId: agentId === null ? actorId : null,
        agentId,
        origin,
        detail: t.name,
        before: record,
        after,
        store,
      });
      return json(200, after);
    },
    NO_CALLER_SUPPLIED_FIELD,
  );
}

/**
 * The rows of a page this principal's record-level policy admits, in order.
 *
 * **One `rbacCheckForRecords` and never a loop of `rbacCheck`.** The entity, grant and role arms do
 * not depend on the record, so the plural form resolves them once for the whole page and pools the
 * obligations into exactly one batch — which is what keeps a page of 500 rows from becoming 500
 * round trips to a deployment's policy service. Each element is what `rbacCheck` would have
 * returned for that record, so filtering on `allowed` decides nothing the single form would not.
 *
 * It reports **nothing** about what it dropped, and that is the decision rather than an omission: a
 * withheld count is an inference channel the caller narrows with filters, and unlike ADR-0342's
 * 403 — where the caller had *named* the record and so already knew it might exist — a list caller
 * named nothing.
 */
function admittedRecords(
  entityCheck: Omit<RbacCheckInput, "record">,
  records: readonly EntityRecord[],
): readonly EntityRecord[] {
  const decisions = rbacCheckForRecords(entityCheck, records);
  // `?? false` rather than `!`: a decisions array shorter than the page would otherwise admit its
  // tail, and a gap where an authorization answer should be has to drop the row, not keep it.
  return records.filter((_, index) => decisions[index]?.allowed ?? false);
}

/**
 * Why each addressing surface is refused and under which error code, as a **total map** so a fourth
 * surface is a compile error rather than a refusal with no explanation attached to it.
 */
const WITHHELD_ADDRESSING: Readonly<
  Record<WithheldAddressing["surface"], { readonly error: string; readonly reason: string }>
> = {
  sort: {
    error: "sort_addresses_withheld_field",
    reason:
      "the page cursor is built from the last row the store returned, which may be a row you are not shown, so ordering by a field you may not read would hand you that row's value",
  },
  filter: {
    error: "filter_addresses_withheld_field",
    reason:
      "the response distinguishes a match from no match, so filtering on a field you may not read would let the contents of a row you are not shown be tested one value at a time",
  },
  search: {
    error: "search_addresses_withheld_field",
    reason:
      "free-text search spans a field you may not read, so the response would let the contents of a row you are not shown be tested one term at a time",
  },
};

/**
 * **400 and not 403.** This caller may list the entity — they passed the entity-level role check to
 * reach here — and it is the *query* that cannot be answered. A 403 would say the act was refused
 * and send an operator to the permission map, where there is nothing to fix.
 *
 * The field is named and no value ever is: the sort and filter spellings came from the caller, but
 * `search`'s field list is the manifest's, and a refusal that echoed the term would report what was
 * being probed back to the prober.
 */
function addressingRefused(entity: string, addressing: WithheldAddressing): HandlerOutput {
  const { error, reason } = WITHHELD_ADDRESSING[addressing.surface];
  return json(400, {
    error,
    detail: `'${addressing.field}' on '${entity}' may not address rows while rows are being withheld: ${reason}`,
    field: addressing.field,
  });
}

/**
 * Why each unserved surface is refused and under which code, a **total map** over
 * `UnservedListReason` for `WITHHELD_ADDRESSING`'s reason: a fourth reason becomes a compile error
 * rather than a 400 with no explanation. Each `remedy` names the manifest declaration that would
 * serve the surface, because the caller cannot fix any of these and the operator can.
 */
const UNSERVED_LIST_OUTPUTS: Readonly<
  Record<
    UnservedListReason,
    { readonly error: string; readonly reason: string; readonly remedy: string }
  >
> = {
  not_filterable: {
    error: "filter_not_served",
    reason: "this entity does not serve a filter on that field",
    remedy:
      "the field is not among the list view's filterable columns, so the filter was previously ignored and the response carried every row; expose it on the view or drop the parameter",
  },
  not_searchable: {
    error: "search_not_served",
    reason: "this entity has no free-text-searchable field",
    remedy:
      "free-text search spans the view's visible text-like columns and this entity declares none, so `?q` previously matched every row; filter on a specific field instead",
  },
  operator_not_served: {
    error: "filter_operator_not_served",
    reason: "that filter operator is not one this API serves",
    // The one remedy of the three the CALLER can act on, which is why it names the operators rather
    // than a manifest declaration: the field is filterable and only the bracket is wrong.
    remedy:
      "the served operators are eq, ne, gt, gte, lt, lte, in and contains, and a bare `?field=value` means eq; an unrecognised bracket was previously ignored and the response carried every row",
  },
  too_many_values: {
    error: "id_in_too_many_values",
    reason: `\`?id[in]=\` names more than ${MAX_ID_IN_VALUES.toString()} ids`,
    // Also one the caller can act on, and it names the number rather than a declaration.
    remedy: `split the ids into requests of at most ${MAX_ID_IN_VALUES.toString()} each`,
  },
};

/**
 * **400 and not 404 or 501.** `addressingRefused`'s reasoning, one axis over: the caller may list
 * this entity and it is the *query* that cannot be answered, so the act is not forbidden and the
 * entity is not missing. It is the caller's parameter that has to change — even though what makes
 * it unanswerable is a declaration only an operator can move — which is why the remedy names the
 * declaration rather than implying the caller got it wrong.
 */
/**
 * **400, and the body names the field and the reason and nothing else.**
 *
 * The same status as `unservedRefused` beside it, for the same reason — the caller may list the
 * entity and it is the query that cannot be answered — but a different sentence, because the
 * remedies differ: there the view does not expose the surface, here it does and this store cannot
 * serve it. A caller told "not filterable" would ask for the column to be exposed and it already
 * is.
 *
 * `err.message` is deliberately not used: it is built for an operator and names every unserveable
 * surface at once, and the fields it names are the classified ones. The reason strings here are
 * this module's own.
 */
function storeRefused(err: ListSurfaceUnserveable): HandlerOutput {
  const first = err.surfaces[0];
  if (first === undefined) {
    // Unreachable by construction — a store throws this only with at least one surface — and
    // answered rather than asserted, because a 400 with no field named still beats a 500.
    return json(400, { error: "query_not_served", detail: "this store cannot answer that query" });
  }
  return json(400, {
    error: `${first.surface}_not_served_by_store`,
    detail:
      `'${first.field}' on '${err.entity}': the view declares this column ${first.surface}able but` +
      ` this deployment's store cannot compare it (${first.reason}). Serving this pack on a store` +
      ` that holds the value as plaintext, declassifying the field, or dropping the column's` +
      ` flag on the view are the three remedies; the boot log names every such pair.`,
    field: first.field,
  });
}

function unservedRefused(entity: string, unserved: UnservedListSurface): HandlerOutput {
  const { error, reason } = UNSERVED_LIST_OUTPUTS[unserved.reason];
  // A field whose served operators are narrower than every operator (the record's own `id`,
  // ADR-0599) is told its own set, so the remedy never names an operator that would also be refused.
  const remedy =
    unserved.servedOperators !== undefined && unserved.reason === "operator_not_served"
      ? `this field serves only ${unserved.servedOperators.join(" and ")}, and a bare \`?${unserved.field ?? ""}=value\` means eq`
      : UNSERVED_LIST_OUTPUTS[unserved.reason].remedy;
  const subject =
    unserved.field === null ? `'?q' on '${entity}'` : `'${unserved.field}' on '${entity}'`;
  return json(400, {
    error,
    detail: `${subject}: ${reason}. ${remedy}`,
    ...(unserved.field !== null ? { field: unserved.field } : {}),
  });
}

/**
 * Why each cursor refusal is answered and under which error code, as a **total map** for
 * `WITHHELD_ADDRESSING`'s reason: a new refusal reason is a compile error rather than a 400 with no
 * explanation. `CURSOR_REFUSALS` says why the cryptographic half is one reason and the other two are
 * decided from the envelope (ADR-0612). All three have one remedy — start the walk again — and are
 * separate codes because what an operator does about each is not the same.
 */
const CURSOR_REFUSAL_OUTPUTS: Readonly<
  Record<CursorRefusal, { readonly error: string; readonly detail: string }>
> = {
  not_for_this_request: {
    error: "cursor_not_for_this_request",
    detail:
      "the page cursor was not issued for this request: a cursor is bound to the tenant, the entity and the sort it was issued under, and replaying it under any other is refused. Start the walk again with no cursor.",
  },
  key_generation_not_held: {
    error: "cursor_key_retired",
    detail:
      "the page cursor was sealed under a key this deployment no longer holds — its cursor key was rotated and the previous key's window has closed. Start the walk again with no cursor.",
  },
  plaintext_not_accepted: {
    error: "cursor_plaintext_refused",
    detail:
      "the page cursor is an unsealed keyset, which this deployment does not accept: it seals every cursor it issues, so an unsealed one was either issued before sealing was turned on or built by hand. Start the walk again with no cursor.",
  },
};

/**
 * Every error code the list arm can answer with 400, grouped by producer, read off the three total
 * maps above (and the store's two refusable surfaces) so the API description cannot list a code this handler does not answer (ADR-0624,
 * closing ADR-0612's open question). `cursor` is answered only where the deployment seals cursors —
 * without a sealer the handler never opens one — and `addressing` only while a record-level policy
 * withholds rows. The store's codes are the two surfaces a store refuses (`UNSERVEABLE_SURFACE_REFUSES`
 * in `operate-runtime-pg` reports an unservable sort rather than refusing it, so there is no
 * `sort_not_served_by_store`).
 */
export const LIST_QUERY_REFUSAL_CODES: {
  readonly unserved: readonly string[];
  readonly store: readonly string[];
  readonly addressing: readonly string[];
  readonly cursor: readonly string[];
} = {
  unserved: Object.values(UNSERVED_LIST_OUTPUTS).map((o) => o.error),
  store: ["filter_not_served_by_store", "search_not_served_by_store"],
  addressing: Object.values(WITHHELD_ADDRESSING).map((o) => o.error),
  cursor: Object.values(CURSOR_REFUSAL_OUTPUTS).map((o) => o.error),
};

/**
 * **400, and neither a 403 nor a silent restart.**
 *
 * Not a 403, because nothing about this caller's authorization changed — they passed the entity-level
 * check to reach here — and a 403 would send an operator to the permission map, where there is
 * nothing to fix. Not a restart from the beginning, because answering 200 with page one for a cursor
 * that failed to authenticate reads as the walk working; a bad request is what this is.
 *
 * The detail names the three bindings and nothing else — no field, no value, and above all not which
 * of the bindings failed, because GCM cannot say.
 */
function cursorRefused(reason: CursorRefusal): HandlerOutput {
  const { error, detail } = CURSOR_REFUSAL_OUTPUTS[reason];
  return json(400, { error, detail });
}

/** Current time as an ISO string, honoring an injected clock for deterministic tests. */
/**
 * Whether a list's store call refused because a **stored** record cannot be represented — as opposed
 * to a request it cannot answer, which is `ListSurfaceUnserveable`'s 400. `direction === "stored"`
 * is the line: an inbound wire error is the caller's malformed value and is never raised by a read.
 */
function isStoredRowUnreadable(err: unknown): boolean {
  if (err instanceof ListRowUnreadable) return true;
  if (err instanceof DatetimeWireError || err instanceof DecimalWireError)
    return err.direction === "stored";
  return false;
}

function nowIso(ctx: HandlerContext): string {
  return (ctx.clock?.now() ?? new Date()).toISOString();
}

/** Runs the entity's validation plan, returning a 422 output on any error (else null). */
function validateEntity(
  ctx: HandlerContext,
  entity: string,
  body: Record<string, unknown>,
  mode: "create" | "update",
): HandlerOutput | null {
  const plan = ctx.validationPlans?.get(entity);
  if (plan === undefined) return null;
  const errors = validateBody(plan, body, mode);
  return errors.length > 0 ? json(422, { error: "validation_failed", fields: errors }) : null;
}

/**
 * A field-level write refusal, plus **which kind** it is, because the caller acts differently on
 * each: a `deferred` obligation is a refusal pending the stored record, so an update loads `before`
 * and re-runs the mask, while a create has no record and returns it as it stands.
 *
 * It carries the `WriteMaskRefusal` and not a built `HandlerOutput`, deliberately: the create path
 * has to append the structural reason to the detail, and handing back a finished output would force
 * either a second construction of the same 403 body (two spellings to keep in step — this repo's
 * recurring defect) or a detail that cannot carry the reason at all.
 */
interface MaskOutcome {
  /** `deferred` iff the refusal is an obligation that needs a stored record this call site lacked. */
  readonly kind: "refused" | "deferred";
  readonly refusal: WriteMaskRefusal;
}

/**
 * Field-level write authorization: the first field the caller may not write, else null.
 * `writtenKeys` must be the caller's own keys — see the call sites.
 *
 * `record` is the stored record the write lands on, when the caller has it. Omitted is not the same
 * as empty: a policy needing a record and handed none answers `deferred`, which refuses, and the
 * caller resolves it by loading the record and asking again.
 */
function evaluateMask(
  ctx: HandlerContext,
  entity: string,
  principal: Principal,
  writeOp: FieldWriteOperation,
  writtenKeys: readonly string[],
  record?: Readonly<Record<string, unknown>>,
): MaskOutcome | null {
  if (writtenKeys.length === 0) return null;
  const policy = ctx.policyForEntity?.(entity);
  const refusal = maskWrite({
    mode: ctx.writeMaskMode ?? "explicit_only",
    entity,
    principal,
    // Unreachable: `rbacCheck` already 403'd an entity with no declared permissions. `{}` is also
    // the fail-closed reading — no explicit grant satisfies anyone, and under `classified` a
    // sensitive field still needs a privileged role.
    entityPerms: ctx.permissions[entity] ?? {},
    roles: ctx.roles,
    classifiedFields: ctx.classifiedFields?.get(entity) ?? [],
    writtenKeys,
    writeOp,
    ...(policy !== undefined ? { policy } : {}),
    ...(ctx.abacEvaluator !== undefined ? { abacEvaluator: ctx.abacEvaluator } : {}),
    ...(record !== undefined ? { record } : {}),
  });
  if (refusal === null) return null;
  // Both conjuncts: the outcome field is set only on an `abac_obligation` refusal, and reading the
  // outcome alone would make a future refusal kind that happened to carry one re-askable.
  const deferred = refusal.rule === "abac_obligation" && refusal.abacOutcome === "deferred";
  return { kind: deferred ? "deferred" : "refused", refusal };
}

/**
 * The field-level 403.
 *
 * The detail names the field and the rule that refused and **never a value**: this runs on a body
 * the caller just sent, so echoing one back would be harmless here and a template for a handler
 * that echoes a value the caller did *not* send.
 *
 * `structuralReason` is appended by a call site at which a `deferred` obligation can never be
 * discharged — the create path — so one body shape serves both, and the reason prose is
 * `@crossengin/auth`'s rather than a second wording of the same fact.
 */
function maskForbidden(
  entity: string,
  refusal: WriteMaskRefusal,
  structuralReason?: string,
): HandlerOutput {
  const base = `field '${refusal.field}' on '${entity}' is not writable by this principal`;
  return json(403, {
    error: "forbidden",
    detail: structuralReason === undefined ? base : `${base}: ${structuralReason}`,
    field: refusal.field,
    rule: refusal.rule,
    ...(refusal.abacPolicyKey !== undefined
      ? { abacPolicyKey: refusal.abacPolicyKey, abacOutcome: refusal.abacOutcome }
      : {}),
  });
}

/**
 * **422, and identical on every store**: the refusal is decided here from the manifest, before any
 * store sees the body. Two codes because the remedies differ — a server-owned field is one the
 * client should stop sending, and an undeclared key is one the manifest would have to declare.
 */
function surfaceRefused(entity: string, refused: WriteSurfaceRefusal): HandlerOutput {
  if (refused.kind === "not_declared") {
    return json(422, {
      error: "field_not_declared",
      detail: `'${refused.field}' is not a field of ${entity}; only the entity's declared fields may be written`,
      field: refused.field,
    });
  }
  return json(422, {
    error: "field_server_owned",
    detail: `'${refused.field}' on ${entity} is not writable by a client: ${SERVER_OWNED_REASON_TEXT[refused.reason]}`,
    field: refused.field,
    reason: refused.reason,
  });
}

function hasGuards(ctx: HandlerContext): boolean {
  return ctx.writeGuards !== undefined && ctx.writeGuards.length > 0;
}

function hasEffects(ctx: HandlerContext): boolean {
  return ctx.writeEffects !== undefined && ctx.writeEffects.length > 0;
}

/** What a write's fault report names: the operation, its entity, and the request id the caller holds. */
interface WriteSite {
  readonly operationId: string;
  readonly entity: string;
  readonly requestId: string;
}

/**
 * Runs a write unit (guard → store write → effects) atomically when the store
 * supports transactions: the body runs against a transaction-bound store and an
 * effect that throws rolls the whole unit back. On a non-transactional store the
 * body runs directly (best-effort). Either way a thrown error maps to 500.
 *
 * `callerRecordId` is the id the caller supplied on a create, or `null` — the one fact the
 * `RecordIdConflict` arm needs, since `callerKeys` says *that* an id was sent and not *which*.
 */
async function writeTxn(
  ctx: HandlerContext,
  site: WriteSite,
  tenantId: string,
  body: (store: EntityStore) => Promise<HandlerOutput>,
  callerKeys: readonly string[],
  callerRecordId: string | null = null,
): Promise<HandlerOutput> {
  try {
    const run = async (): Promise<HandlerOutput> => {
      const store = ctx.store;
      if (isTransactional(store)) {
        return await store.withTransaction(tenantId, (tx) => body(tx));
      }
      return await body(store);
    };
    // The settings read happens here, before the transaction takes its connection.
    return ctx.settingsScope !== undefined
      ? await ctx.settingsScope.run(tenantId, run)
      : await run();
  } catch (err) {
    // First, because it is the one failure that is about the *record of* the write rather than the
    // write: inside a transaction the rollback has already undone the write, so the honest answer is
    // that nothing happened and a retry is the remedy — a 503, which is what a client retries.
    if (isEntityAuditUnrecorded(err)) return auditUnavailable(isTransactional(ctx.store));
    // The one write failure whose body may name something — and only when the caller named the
    // field. See `uniqueConflict`.
    if (err instanceof UniqueViolation && callerKeys.includes(err.field)) {
      return uniqueConflict(err);
    }
    // The same rule for the record's own key. The create handler asks for a caller-supplied id
    // before it writes and answers `id_conflict`, but that is a read, so two concurrent creates of
    // one new id both pass it and the loser meets the key — which used to be the fixed 500 (P1.13b).
    // Scoped to **this entity and the id the caller sent**: an effect of the same write creating a
    // record under an id the server chose is an internal fault the caller cannot fix by sending a
    // different id, so it keeps the 500.
    if (
      err instanceof RecordIdConflict &&
      err.entity === site.entity &&
      err.id === callerRecordId
    ) {
      return idConflict(site.entity);
    }
    // `uniqueConflict`'s rule: the caller supplied the id, so the caller can fix it. A dangling
    // reference the server wrote (an effect's fallback account code) is an internal fault and takes
    // the fixed 500 below.
    if (err instanceof ReferenceNotFound && callerKeys.includes(err.field)) {
      return json(422, {
        error: "reference_not_found",
        detail: `'${err.field}' on '${err.entity}' must name an existing '${err.target}' in this tenant`,
        field: err.field,
      });
    }
    // A reference the **server** wrote, which no change to this request can fix — but the tenant's
    // configuration can, and naming it is the difference between a diagnosis and a dead end. The
    // live member is the GL posting: an effect's fallback account code is a literal no LedgerAccount
    // carries, and since `--store pg` enforces references (ADR-0423) a fresh tenant's first `send`
    // was refused with the fixed sentence below and nothing in any log. 409, because the request is
    // well-formed and the conflict is with the tenant's current state; a retry after the settings
    // name real accounts succeeds. The body carries manifest names and no value or id.
    if (err instanceof ReferenceNotFound) {
      return json(409, {
        error: "server_reference_unresolved",
        detail:
          `this write creates a '${err.entity}' whose '${err.field}' must name an existing '${err.target}' ` +
          `in this tenant, and none matched; nothing was written` +
          (err.target === "LedgerAccount"
            ? " — set the tenant's finance account codes (PUT /v1/admin/settings, `finance`) to " +
              "ledger accounts that exist; a workspace with no chart of its own can ask a platform operator " +
              "for the starter chart of accounts (POST /v1/platform/tenants/{id}/starter-chart)"
            : ""),
        // Structured, so a client can name the remedy without parsing the sentence above (ADR-0495).
        // Nested rather than a top-level `field`: that key means "the caller's input is wrong", and
        // this reference is one the server wrote, which no input on the caller's form can fix.
        reference: { entity: err.entity, field: err.field, target: err.target },
      });
    }
    // A delete names its record, so the caller can act on this whatever the body held: remove or
    // repoint the referencing records first. The referencing entity and field are manifest names.
    if (err instanceof ReferencedRecordInUse) {
      return json(409, {
        error: "record_referenced",
        detail: `this '${err.entity}' is referenced by '${err.referencedBy}.${err.field}', whose delete rule is restrict`,
        referencedBy: err.referencedBy,
        field: err.field,
      });
    }
    // The second exception, and it earns it on the same argument read the other way round. The
    // reason the fixed body names nothing is that the exception reaching here is a *database* error
    // carrying entities, columns and tenant ids that nobody chose to disclose. A
    // `ReadCeilingExceeded` is not that: this code raised it deliberately and it carries an entity
    // name, a deployment constant and a **literal** naming the figure — no row, no value, no
    // tenant. The literal is what the rest of this rests on and it is pinned by a test, because the
    // first version of these six refusals interpolated the document number, the period label and
    // once a record id, which would have made this very comment the authorisation for the
    // disclosure channel it claims not to be.
    //
    // So naming it costs nothing and buys the one thing the fixed 500 cannot give, which is telling
    // an operator reading a client's report *which* of the two failures happened without the
    // process log.
    //
    // It names no remedy, and that is deliberate rather than an omission: `maxLines` / `maxRows` /
    // `maxPayments` are reachable by no CLI flag, no manifest field and no environment variable, so
    // "raise the ceiling" is an instruction the reader cannot follow — and a remedy that cannot work
    // is worse than naming none.
    //
    // 500 rather than a 4xx: the bound is the deployment's, the caller neither chose it nor can
    // change it, and a retry gets the same answer — which is what a 500 says and a 409 would deny.
    // A posting an effect refused — into a locked period, or against an ambiguous source entry. The
    // detail carries literals, server-chosen values (a period's status) and values from the caller's
    // own document — the posting date, a jurisdiction or tax code, a label, an amount — which is what
    // a guard block over that document would carry. None of those is a classified field in erp-core
    // (measured, ADR-0432 Q6), and a refusal that would interpolate one must not be written: the
    // detail reaches the caller verbatim. The effect is the one place this check can run, since
    // effects pass no guard. (This used to say "literals and server-chosen values only", which the
    // tax refusals' codes, dates and amounts are not.)
    if (isPostingRefused(err)) {
      return json(err.status, { ...(err.facts ?? {}), error: err.error, detail: err.detail });
    }
    if (isReadCeilingExceeded(err)) {
      return json(500, {
        error: "read_ceiling_exceeded",
        detail:
          `'${err.entity}' has more than ${err.ceiling.toString()} rows matching a read this write ` +
          `depends on, so ${err.computing} could not be computed over the whole set and nothing was written`,
      });
    }
    // The body names nothing, and the cause goes to the operator through `reportFault` with the
    // request id the caller holds. The exception on this path is a database error naming entities,
    // columns, constraints and tenant ids, and the deployment's own experience of putting it in a
    // body was a client reading `tenant_data_keys_tenant_id_fkey` off a 500 — so the body stays the
    // fixed sentence. What changed is the other half: this comment used to say the cause could be
    // "recovered from the process log", and nothing wrote it there (a handler that *returns* a 500
    // never reaches the gateway's `onInternalError`). `describeHandlerFault` is what the operator
    // reads, and it redacts the value a `ZodError` or a Postgres `detail` carries.
    //
    // Rethrowing is still not the alternative it looks like: the rollback is complete by here, and a
    // throw would travel as though it were not.
    reportHandlerFault(ctx.reportFault, {
      kind: "write_failed",
      operationId: site.operationId,
      entity: site.entity,
      requestId: site.requestId,
      error: err,
    });
    return json(500, { error: "write_failed", detail: WRITE_FAILED_CLIENT_DETAIL });
  }
}

/**
 * **409, and the one exception to `writeTxn`'s "the body names nothing" rule.**
 *
 * Everything else that reaches that catch is a condition the caller cannot act on, which is why its
 * body is a fixed sentence — the diagnosis belongs to the operator. A unique violation is the
 * opposite: it is the one write failure the caller is the *only* party who can fix, by sending a
 * different value, and the field name is not a disclosure because they supplied it. Answering the
 * fixed 500 here would have enforced uniqueness and made the refusal undiagnosable, which is this
 * increment's own class in a new place.
 *
 * **And the exception is scoped by its own reason, which is why `callerKeys` is a parameter and not
 * a convenience.** *The caller supplied the value* is the whole justification, so where they did
 * not, it evaporates: measured, **14 of the 45** declared unique fields carry a `sequence` default
 * (`Invoice.invoice_number`, `PurchaseOrder.po_number`, … `INV-{YYYY}-{SEQ:5}`), and a `23505` on
 * one of those that the caller omitted is the *allocator* having handed out a number it had already
 * handed out — an internal fault. Telling that client `'invoice_number' must be unique … another
 * record already holds that value` is an instruction they cannot follow for a value they never
 * sent, so those take the fixed 500 and the diagnosis stays with the operator, where it belongs.
 *
 * The keys come from `parsedBody` because the create handler already draws this exact line for the
 * write mask, for the same reason and in so many words — *"a sequence / literal / settings default
 * and the `created_at`/`updated_at` stamp are the server writing a field, not the caller writing
 * it"*. One rule, read twice; a second spelling of it is what would eventually disagree.
 *
 * `409` and not `422`: the value is well-formed and the request would have been valid a moment
 * earlier or in another tenant, so this is a conflict with the current state rather than a
 * malformed body — the same distinction `conflict_idempotency_mismatch` draws.
 */
function uniqueConflict(err: UniqueViolation): HandlerOutput {
  return json(409, {
    error: "unique_violation",
    detail: `'${err.field}' must be unique within this tenant on '${err.entity}', and another record already holds that value`,
    field: err.field,
  });
}

/** The optimistic-concurrency refusal, from the pre-check and from the store's own compare alike. */
function modifiedSinceLoaded(currentUpdatedAt: string | null): HandlerOutput {
  return json(409, {
    error: "conflict",
    detail: "the record was modified since you loaded it",
    ...(currentUpdatedAt !== null ? { currentUpdatedAt } : {}),
  });
}

/**
 * Hands one successful write to the deployment's recorder, with every sensitive value withheld.
 *
 * Called last in each write unit — after the store write and its effects, before the success output
 * — so a recorder that refuses rolls back the effects too. Three effects write back onto the record
 * that triggered them (the withholding total, the booking rate, and on a payment the document it
 * settles — the last a different record), so the handler's own copy can predate what is stored: with
 * effects configured the record is read again on the write's own store, and `after` is what the
 * transaction will commit rather than what the handler last held. The classified-field index is the
 * one the write mask and the response redaction read, so a field the gateway would withhold from a
 * reader is the field the trail never holds.
 */
async function recordEntityWrite(
  ctx: HandlerContext,
  input: {
    readonly operationId: string;
    readonly requestId: string;
    readonly action: EntityAuditAction;
    readonly entity: string;
    readonly tenantId: string;
    readonly recordId: string | null;
    readonly actorUserId: string | null;
    /** The agent that made the write (ADR-0501), or `null` for any other principal. */
    readonly agentId: string | null;
    readonly origin: SystemWriteOrigin | null;
    readonly detail: string | null;
    readonly before: EntityRecord | null;
    readonly after: EntityRecord | null;
    /** The store the write ran on — the transaction's, inside one. */
    readonly store: EntityStore;
  },
): Promise<void> {
  if (ctx.entityAudit === undefined) return;
  const after =
    input.after !== null && input.recordId !== null && hasEffects(ctx)
      ? ((await input.store.get(input.tenantId, input.entity, input.recordId)) ?? input.after)
      : input.after;
  const erasure = subjectErasureAuditScope();
  const payloads =
    erasure !== undefined
      ? erasureAuditPayloads(input.before, after, erasure.keep(input.entity))
      : entityAuditPayloads(
          input.before,
          after,
          ctx.classifiedFields?.get(input.entity) ?? [],
          ctx.auditPersonalFields?.get(input.entity),
        );
  await ctx.entityAudit.record({
    requestId: input.requestId,
    operationId: input.operationId,
    action: input.action,
    entity: input.entity,
    tenantId: input.tenantId,
    recordId: input.recordId,
    actorUserId: input.actorUserId,
    ...(input.agentId !== null ? { agentId: input.agentId } : {}),
    ...(input.origin !== null ? { origin: input.origin } : {}),
    detail: input.detail,
    ...payloads,
    inTransaction: isTransactional(ctx.store),
  });
}

/** Runs post-write effects; a throw propagates so `writeTxn` rolls back + maps to 500. */
async function runEffects(ctx: HandlerContext, input: Parameters<WriteEffect>[0]): Promise<void> {
  if (!hasEffects(ctx)) return;
  await runWriteEffects(ctx.writeEffects!, input);
}

/** Runs the configured write guards; returns a problem HandlerOutput on the first block, else null. */
async function guard(
  ctx: HandlerContext,
  input: Parameters<WriteGuard>[0],
): Promise<HandlerOutput | null> {
  if (ctx.writeGuards === undefined || ctx.writeGuards.length === 0) return null;
  const block = await runWriteGuards(ctx.writeGuards, input);
  if (block === null) return null;
  // The facts go first, so a fact can never replace the code or the sentence.
  return json(block.status, {
    ...(block.facts ?? {}),
    error: block.error,
    ...(block.detail !== undefined ? { detail: block.detail } : {}),
  });
}
