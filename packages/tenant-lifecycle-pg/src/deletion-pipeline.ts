import type { PgConnection } from "@crossengin/kernel-pg";
import {
  SELF_EXEMPTION_BY_DISPOSITION,
  assembleTombstone,
  requiredSubsystemsFor,
  tenantWideErasureRefusal,
  type ActionTrigger,
  type AssemblyRefusal,
  type DeletionCapabilities,
  type DeletionAttestation,
  type DeletionSubsystem,
  sortObjectStorageLocations,
  type ObjectStorageLocationEvidence,
  type ObjectStorageVersioningEvidence,
  type TombstoneAnchor,
  type TenantLifecycleState,
  type TombstoneKind,
  type TombstoneRecord,
  type TombstoneRecordStorageDeclaration,
} from "@crossengin/tenant-lifecycle";

import {
  PostgresLifecycleEventStore,
  lifecycleEventFor,
  readTenantState,
  transitionWasLegal,
} from "./lifecycle-event-store.js";
import {
  DELETION_PIPELINE_PRIVILEGES,
  eraseSharedTablesWithin,
  probePipelinePrivileges,
  sharedTableErasureAttestation,
  sharedTableErasureScope,
  sharedTableRetention,
  type BootSchemaErasureInput,
  type SharedTableErasure,
} from "./shared-table-erasure.js";
import {
  eraseFormerMembersWithin,
  lockTenantRowWithin,
  memberUserIdsWithin,
  retireTenantWithin,
  type IdentityErasure,
} from "./identity-erasure.js";
import { PostgresTombstoneStore, type StoredTombstone } from "./tombstone-store.js";

/**
 * Running a tenant deletion in one transaction, so the data and its proof cannot disagree.
 *
 * Three ADRs built the pieces and none of them ran in order. ADR-0316 erases a tenant's own schema and
 * measures it; ADR-0317 composes a `TombstoneRecord` from per-subsystem attestations; ADR-0318 stores
 * it and anchors it in the forensic chain. A caller had to invoke all three and carry the results
 * between them by hand, which is the shape of mistake every one of those ADRs was written about.
 *
 * **The whole thing commits together, and that is the decision.** Postgres DDL is transactional —
 * `probeCascadeCollateral` already depends on it, dropping a schema inside a savepoint and rolling it
 * back — so the `DROP SCHEMA`, the shared-table deletes, the chain append and the tombstone insert can
 * share one transaction. Run separately there is a window in which the data is gone and the record of
 * its deletion is not, and for a deletion that is cryptographically attested that window is the worst
 * state the system can reach: irreversible and unaccounted for. A failure anywhere rolls every
 * destructive statement back with it, and the tenant is exactly as it was.
 *
 * What that buys, precisely: **there is no outcome in which a tenant's data is destroyed without a
 * stored, anchored, verified tombstone describing it.** Either both, or neither.
 *
 * It does *not* make the deletion reversible. Once committed the data is gone; the guarantee is that
 * the commit is all-or-nothing.
 *
 * ADR-0329 added the second erasure — the tenant's rows in the shared schema — and with it the rule
 * that governs where a refusal is returned and where it must throw:
 *
 *   **A refusal is returned only while nothing has been destroyed. After the first destructive
 *   statement the sole exit is a throw, because returning would commit it.**
 *
 * That is why the shared-table erasure runs *first*: every one of its refusals is established before
 * it writes anything, and they are deployment-wide conditions (row-level security confining this
 * session, a table the catalog declares and the database lacks, a rotted retention entry) under which
 * no deletion in this deployment is safe. A misconfigured deployment therefore destroys nothing at
 * all, not even provisionally inside a rolled-back savepoint.
 *
 * ADR-0350 widened that erasure to the boot manifest's own entity tables, which until then **nothing
 * erased at all** on `--store pg-columns` — the catalogued half is `meta.*` and the schema erasure
 * only ever drops a `t_<hex>` schema a boot-manifest tenant does not have, so the pipeline signed and
 * anchored proofs over records still on disk. The target list arrives as a second structural seam
 * beside `SchemaEraserWithin` and for its reason: the function that creates those tables is the only
 * thing entitled to name them, and this package depends on nothing that could. It is one subsystem
 * doing what its vocabulary always said, so `ATTESTERS` stays at two keys and one merged target list
 * keeps the rule above true across both halves of it.
 */

export const PIPELINE_REFUSAL_STAGES = [
  /**
   * Settled before the transaction opens, so literally nothing happens. The stage exists because its
   * two refusals belong to neither an erasure nor the assembler: they are claims the **caller** made
   * about work this pipeline performs itself.
   */
  "input",
  /**
   * The transaction could not be opened at all (ADR-0477), so nothing in it ran — the connection's
   * `transaction` failed before it invoked the callback. Its own stage because it is a fact about
   * the deletion's **connection**, not about the request or the data: the owner credential is wrong,
   * the role is gone, the database is down. Before it existed such a failure escaped as an unknown
   * throw and the runner filed the request `aborted`, stranding it `in_progress` for a human, though
   * provably nothing had been attempted.
   */
  "connect",
  /**
   * Inside the transaction and **before the first destructive statement** (ADR-0477): the schema
   * erasure's own refusals asked ahead of the shared-table `DELETE`s, through a caller-injected
   * `PipelinePreflightWithin`, so a deployment-fixable refusal there releases the request rather
   * than rolling back a full erasure and rejecting it.
   */
  "preflight",
  "erase",
  /**
   * The tenant's objects in object storage (ADR-0487), erased through `ObjectStorageEraser` after
   * both database erasures and before the proof is assembled. Its own stage because it is the one
   * step that is **not transactional**: a refusal here rolls the database back and cannot roll the
   * objects back, so "nothing was destroyed" is not true of it — some objects may be gone.
   * Retryable all the same, because an erasure is idempotent and the request is still owed.
   */
  "objects",
  "assemble",
  "store",
] as const;
export type PipelineRefusalStage = (typeof PIPELINE_REFUSAL_STAGES)[number];

export interface PipelineRefusal {
  readonly stage: PipelineRefusalStage;
  readonly reason: string;
  readonly detail: string;
}

/**
 * Every reason the `input` stage refuses with, so a total map over refusal reasons
 * (`DELETION_REFUSAL_RETRYABILITY`, ADR-0453) has a vocabulary to be total over. Both producers are
 * typed `InputPipelineRefusal`, whose `reason` is this union rather than `PipelineRefusal`'s free
 * string — so a sixth reason pushed there without being added here is a compile error, by the type
 * of the array and not by a `satisfies` an author could leave off.
 */
export const PIPELINE_INPUT_REFUSAL_REASONS = [
  "performed_subsystem_attested",
  "performed_subsystem_self_exempted",
  "kind_claims_a_narrower_subject",
  "subject_named_on_a_tenant_wide_erasure",
  "tenant_state_unresolvable",
  "declared_subsystem_unattested",
] as const;
export type PipelineInputRefusalReason = (typeof PIPELINE_INPUT_REFUSAL_REASONS)[number];

/** A refusal of the `input` stage, narrowed to that stage's vocabulary. */
type InputPipelineRefusal = PipelineRefusal & {
  readonly stage: "input";
  readonly reason: PipelineInputRefusalReason;
};

/** The `connect` stage's one reason. */
export const PIPELINE_CONNECT_REFUSAL_REASONS = ["owner_connection_unavailable"] as const;
export type PipelineConnectRefusalReason = (typeof PIPELINE_CONNECT_REFUSAL_REASONS)[number];

/** The `objects` stage's one reason (ADR-0487): the object store refused or did not answer. */
export const PIPELINE_OBJECTS_REFUSAL_REASONS = ["object_erasure_failed"] as const;
export type PipelineObjectsRefusalReason = (typeof PIPELINE_OBJECTS_REFUSAL_REASONS)[number];

/**
 * What an object-storage erasure reports: every object of the tenant is gone from `bucket`, and
 * these are the figures for the files it removed. The figure is the eraser's to make durable: a
 * retry after a rollback finds the objects gone and must still report what an earlier attempt
 * erased (ADR-0487 counts the files that were available, from rows the rollback restored).
 * Throws when the store refused or still lists an object.
 */
export interface ObjectStorageErasure {
  readonly bucket: string;
  readonly fileCount: number;
  readonly storageBytes: number;
  readonly erasedAt: string;
  /**
   * Whether the bucket keeps versions, and the versions and delete markers removed one by one
   * (ADR-0657). Required: an eraser that never asked whether the bucket was versioned cannot say its
   * delete reached the stored bytes, so it has no default to fall back on. Per attempt, like the
   * figure for objects no row names — a retry that finds the prefix empty reports none removed.
   */
  readonly versioning: ObjectStorageVersioningEvidence;
  /**
   * Every bucket and key prefix the erasure emptied of the tenant's objects (ADR-0663): the configured
   * one (`current`, matching `bucket` and `versioning`) and each earlier one the deployment declares.
   * Required, for `versioning`'s reason: an eraser that cannot say where it looked cannot say the
   * tenant's objects are gone from everywhere the deployment ever wrote them.
   */
  readonly locations: readonly ObjectStorageLocationEvidence[];
}

/**
 * One location the object store could not be shown to serve, named before anything is destroyed
 * (ADR-0663). `location` is the bucket and the deployment's key prefix — configuration, never a key.
 */
export interface ObjectStorageUnreachableLocation {
  readonly location: string;
  readonly detail: string;
}

/**
 * The third structural seam, beside `SchemaEraserWithin` and `PipelinePreflightWithin` (ADR-0487):
 * the object store's client lives in `@crossengin/files-s3`, which this package does not depend on.
 *
 * **It is called inside the deletion's transaction and outside its atomicity.** Placed after both
 * database erasures have run and passed every refusal they can raise — so a deletion that refuses
 * for a reason the erasures decide never touches an object — and before the proof is assembled.
 * What it cannot be is rolled back: a failure after it (an assembly refusal, a failed store, a lost
 * connection) rolls the database back with the objects already gone. That is the one place this
 * pipeline's "either both or neither" does not hold, and it is stated rather than hidden: the
 * request is released and the retry erases nothing new and attests the files that were available,
 * because the eraser reads them from rows the rollback restored rather than from the listing.
 * An eraser must only **read** those rows: this transaction has already deleted them and holds
 * their locks, so a write from another connection would wait on it while it waits on the eraser.
 *
 * Present, `object_storage` is a subsystem this pipeline performs: a caller's attestation for it is
 * refused and the self-exempting dispositions are refused, exactly as for the two subsystems it
 * performs unconditionally.
 */
export interface ObjectStorageEraser {
  (tenantId: string): Promise<ObjectStorageErasure>;
  /**
   * Asks every location the erasure will empty whether it can be reached — its versioning read and a
   * listing under the tenant's prefix — **before the first destructive statement** (ADR-0663), so a
   * bucket this deployment declares and cannot reach refuses the deletion by name with nothing
   * destroyed, rather than failing halfway through the objects after other buckets were emptied.
   * Answers the locations it could not reach; it touches no object. It cannot show a delete would be
   * permitted — only a delete shows that — so a missing delete permission still fails in the
   * `objects` stage.
   */
  readonly reach: (tenantId: string) => Promise<readonly ObjectStorageUnreachableLocation[]>;
}

/**
 * The `preflight` stage's vocabulary (ADR-0477): what `PipelinePreflightWithin` may answer.
 *
 * Every one is established **before the first destructive statement**, which is what lets
 * `DELETION_REFUSAL_RETRYABILITY` mark them `retry` without breaking its type rule — the same
 * conditions raised later by the schema eraser are typed `final` there and stay so, because by then
 * the shared erasure has deleted.
 *
 * - `schema_name_refused`: the tenant's schema name, resolved from this deployment's prefix, is not
 *   one the eraser will drop (`not_a_tenant_schema` / `schema_not_this_tenant` asked early). A
 *   prefix is configuration.
 * - `schema_not_droppable`: the deletion connection's role does not own or inherit the schema's
 *   owner, so `DROP SCHEMA` would raise `42501` — after the shared erasure, as an unknown throw that
 *   stranded the request. A grant the deployment makes.
 * - `external_dependents`: the trial cascade, run here under the per-tenant lock, would reach
 *   objects outside the schema. An object an operator can drop.
 * - `preflight_failed`: the preflight itself threw; nothing destructive had run. The throw is re-raised
 *   as a `DeletionPipelineAborted` carrying this refusal — a throw may leave the transaction aborted,
 *   so it cannot be returned for a COMMIT — and the runner, which reads an aborted pipeline as a
 *   proven rollback, releases the request rather than stranding it.
 */
export const PIPELINE_PREFLIGHT_REFUSAL_REASONS = [
  "schema_name_refused",
  "schema_not_droppable",
  "external_dependents",
  "preflight_failed",
  /**
   * A bucket and key prefix the object erasure would empty could not be reached (ADR-0663): its
   * versioning read or a listing under the tenant's prefix failed. Asked before the first destructive
   * statement, so nothing — no row and no object — was destroyed. Credentials, a bucket policy or an
   * outage are the deployment's to fix.
   */
  "object_storage_unreachable",
] as const;
export type PipelinePreflightRefusalReason = (typeof PIPELINE_PREFLIGHT_REFUSAL_REASONS)[number];

/**
 * Checks the schema erasure can be expected to pass, run inside the deletion's transaction before
 * the shared-table erasure's first `DELETE` (ADR-0477).
 *
 * Injected for `SchemaEraserWithin`'s reason: the schema erasure lives in `operate-runtime-pg`,
 * which this package does not depend on. A preflight must **write nothing that commits** — a probe
 * that trial-drops inside a savepoint and rolls back is the expected shape — and it answers refusals
 * rather than throwing; a throw is converted to `preflight_failed`.
 *
 * It does not replace the eraser's own checks, which still run under the same lock and stay `final`:
 * an object created against a tenant table between the preflight and the drop is still refused, and
 * the cost of the preflight is a second trial cascade per deletion, which happens once per tenant.
 */
export interface PipelinePreflightWithin {
  (
    tx: PgConnection,
    tenantId: string,
  ): Promise<
    readonly { readonly reason: PipelinePreflightRefusalReason; readonly detail: string }[]
  >;
}

/**
 * The schema eraser's refusal vocabulary, **restated** at the seam because this package must not
 * depend on `operate-runtime-pg`, whose `ERASURE_REFUSAL_REASONS` it mirrors.
 * `apps/operate-server`, which imports both, asserts the two are equal, so a fifth reason added
 * there fails a test rather than reaching `DELETION_REFUSAL_RETRYABILITY` as an unknown string.
 */
export const SCHEMA_ERASER_REFUSAL_REASONS = [
  "not_a_tenant_schema",
  "schema_not_this_tenant",
  "four_eyes_violated",
  "external_dependents",
] as const;
export type SchemaEraserRefusalReason = (typeof SCHEMA_ERASER_REFUSAL_REASONS)[number];

/** The slice of the erasure this pipeline needs, so it imports no `operate-runtime-pg` types. */
export interface SchemaEraserWithin {
  (
    tx: PgConnection,
    tenantId: string,
    authority: { readonly executedBy: string; readonly approvedBy: string },
  ): Promise<{
    readonly schema: string;
    readonly erased: boolean;
    readonly alreadyAbsent: boolean;
    readonly refusals: readonly { readonly reason: string; readonly detail: string }[];
    readonly erasedRelations: readonly {
      readonly table: string;
      readonly rowCount: number;
      readonly storageBytes: number;
    }[];
    readonly rowCount: number;
    readonly storageBytes: number;
    readonly erasedAt: string;
  }>;
}

type SchemaErasure = Awaited<ReturnType<SchemaEraserWithin>>;

/**
 * The erasures this pipeline performs, each paired with the function that attests for it.
 *
 * ADR-0319 established the rule — an attestation a caller supplies about work this transaction is
 * about to do is a prediction, not evidence — and enforced it with the literal
 * `a.subsystem !== "tenant_schema"`. The pipeline then grew a second erasure, so the one other
 * subsystem that certainly holds a tenant's data had no protection at all: a deployment declaring
 * `shared_tables: "erases"` could hand in its own figures and have them signed and anchored.
 *
 * So the protected set is **the keys of this map**, and its values are the attesters. A subsystem this
 * pipeline performs cannot be missing from the protected set, because without an entry here it has no
 * attestation either. The two cannot drift apart, which is the property a second hand-written list
 * does not have — and is the lesson of `needsAuditEmitter` (ADR-0327), where a flag was missing from
 * both copies of itself and the per-flag test over the list could not see it.
 *
 * There **is** such a second list, and it is not here: `PIPELINE_ERASES_UNCONDITIONALLY` in
 * `@crossengin/tenant-lifecycle` spells the same fact so `DeletionCapabilitiesSchema` can refuse a
 * self-exempting declaration at parse time, where a deployment meets it at boot rather than at its
 * first tenant deletion. It cannot read this derivation — that package is the one this imports, so a
 * runtime import back is a cycle — so the only fence across the edge is a test on *this* side, and
 * `deletion-pipeline.test.ts` asserts its non-null keys equal `PIPELINE_PERFORMED_SUBSYSTEMS`. Same
 * relationship `pg-column-coverage.ts` has to `META_TABLES`: a second spelling that cannot be
 * eliminated, pinned by reading the other side rather than trusted to stay in step.
 */
const ATTESTERS = {
  tenant_schema: tenantSchemaAttestation,
  shared_tables: sharedTablesAttestation,
} satisfies Partial<Record<DeletionSubsystem, unknown>>;

export type PipelinePerformedSubsystem = keyof typeof ATTESTERS;

/** The subsystems this pipeline erases itself, and therefore attests for itself. */
export const PIPELINE_PERFORMED_SUBSYSTEMS: readonly PipelinePerformedSubsystem[] = Object.freeze(
  Object.keys(ATTESTERS) as PipelinePerformedSubsystem[],
);

/**
 * The boot-schema group as a **deletion** needs it: the erasure's two fields plus what the proof
 * must say about them (ADR-0351).
 *
 * One object for ADR-0342's reason, now with three members instead of two: the targets, the verdict
 * that an order over them exists, and the model that explains their number. The pairing that would
 * be silently wrong if they could be formed apart is the new one — a proof declaring
 * `typed_tables` beside an empty target list is a legitimate claim, and a proof declaring
 * `document_rows` beside 54 targets is a lie about a deployment that is about to empty them.
 *
 * `relationCount` is **not** here, and that is the whole shape of it. The pipeline derives it from
 * `targets.length`, so the figure the proof commits to and the list the erasure empties cannot
 * disagree — structurally, rather than by a cross-check the pipeline would have to remember to run.
 * `Omit` is ADR-0344's idiom for exactly this: the records travel in the array, so supplying one
 * twice is impossible rather than resolved by a precedence rule nobody reads.
 */
export interface BootSchemaDeletionInput extends BootSchemaErasureInput {
  readonly recordStorage: Omit<TombstoneRecordStorageDeclaration, "relationCount">;
}

export interface DeleteTenantInput {
  readonly tenantId: string;
  readonly tombstoneId: string;
  readonly kind: TombstoneKind;
  readonly executedBy: string;
  readonly approvedBy: string;
  /**
   * What this *deployment* holds, declared once (ADR-0328) rather than listed per deletion.
   *
   * It replaced a `requiredSubsystems` list for one reason: the list was supplied by the caller, and
   * on the HTTP route the caller was the **request body** with `[]` as its default — so a remote
   * client chose how much of the deployment the Article 17 proof covered, and omitting the field
   * covered nothing. That is ADR-0321's defect exactly, in the field that decides a proof's reach:
   * the deadline is computed from the deployment rather than accepted from the body, and so is this.
   *
   * Every subsystem in `PIPELINE_PERFORMED_SUBSYSTEMS` must be declared `erases` or `retains` here.
   * The two **self-exempting** dispositions are refused rather than honoured — `absent` claims the
   * deployment does not have the subsystem, `present_not_erased` claims this deletion left its data
   * in place — because the pipeline erases those subsystems whatever the declaration says, and a
   * proof silent about a place it just destroyed data is ADR-0317's defect with a configuration file
   * in front of it. Which dispositions those are is `SELF_EXEMPTION_BY_DISPOSITION`'s answer and not
   * a list here; see `inputRefusals`.
   */
  readonly capabilities: DeletionCapabilities;
  /**
   * Attestations from every subsystem this pipeline does **not** perform. One for a performed
   * subsystem is refused at the `input` stage; see `PIPELINE_PERFORMED_SUBSYSTEMS`.
   */
  readonly attestations?: readonly DeletionAttestation[];
  readonly subjectIdentifier?: string;
  readonly relatedDeletionRequestId?: string;
  /**
   * The schema the platform's own tables live in, for the shared-table erasure. A deployment-level
   * identifier — not a scope choice: the set of tables within it is derived from the kernel catalog
   * and is not a parameter at all.
   */
  readonly schema?: string;
  /**
   * The boot manifest's own entity tables, which `shared_tables` also erases (ADR-0350).
   *
   * The **second structural seam**, beside `SchemaEraserWithin` and for the same reason: the column
   * store is what creates these tables and so is the only thing entitled to name them
   * (ADR-0284/0285), and this package does not depend on it and must not start. So the list travels
   * as `{schema, table}` pairs the caller supplies, exactly as the schema erasure travels as a
   * function the caller supplies.
   *
   * **Required**, unlike every other optional field here, because the defect this closes is a place
   * nobody looked: an optional list would be forgotten at a call site the same way the whole group
   * was forgotten in the erasure, and the symptom either way is a signed proof over live records.
   * An empty list is legitimate and is the assertion that there are none — which is what `--store
   * pg` passes, its records being the catalogued `meta.operate_entity_records`.
   *
   * It carries the order's own verdict beside the list, because an order the database will refuse
   * partway through is worse than no list at all: the refused `DELETE` aborts this transaction,
   * which ADR-0321's runner records as `aborted` and leaves `in_progress` for a human.
   */
  readonly bootSchema: BootSchemaDeletionInput;
  /**
   * The schema erasure's refusals asked early (ADR-0477), before the first destructive statement.
   * Optional so the two call sites in `node.ts` compile until they pass one; absent, the pipeline
   * behaves exactly as before — a schema refusal arrives from the eraser after the shared `DELETE`s,
   * typed `final`, and a `42501` from an undroppable schema strands the request.
   */
  readonly preflight?: PipelinePreflightWithin;
  /**
   * The tenant's object-storage erasure (ADR-0487), present exactly when the deployment has object
   * storage. Absent, `object_storage` is not a subsystem this pipeline performs and is governed by
   * the declaration alone — which is how every deployment without storage behaves.
   */
  readonly objectStorage?: ObjectStorageEraser;
  readonly clock?: () => Date;
  /**
   * Where to record the `… -> deleted` transition, and what to say about it.
   *
   * **One optional block whose every field is required once it is present**, rather than four
   * optional fields with defaults. The trigger and the reason are facts about *why* this tenant was
   * deleted and only the caller holds them; a `z.default()` on either would be ADR-0317's silence
   * deciding what the permanent record says. So the choice offered is "record it, and say these
   * things" or "do not record it" — and the outcome reports which, because a trail that is quietly
   * not written is the defect this closes.
   *
   * `fromState` is **not** here. It is read from `meta.tenants.status` inside the transaction, for
   * ADR-0328's reason: a caller-supplied source state lets the request body choose what the trail
   * says happened, which is exactly the field that ADR found a remote client deciding.
   */
  readonly lifecycle?: {
    readonly store: PostgresLifecycleEventStore;
    /** A UUID; the column is `UUID` and the id has to be nameable by whatever joins to it. */
    readonly eventId: string;
    readonly trigger: ActionTrigger;
    readonly reason: string;
    readonly relatedIncidentId?: string;
    readonly notificationChannel?: "email" | "in_app" | "phone" | "none";
    readonly notes?: string;
  };
}

export type DeleteTenantOutcome =
  | {
      readonly ok: true;
      readonly stored: StoredTombstone;
      /** What the schema erasure destroyed, as it was measured under the lock. */
      readonly erased: {
        readonly schema: string;
        readonly tables: readonly string[];
        readonly rowCount: number;
        readonly storageBytes: number;
        readonly alreadyAbsent: boolean;
      };
      /**
       * What the shared-table erasure destroyed, measured by the statements that destroyed it —
       * the platform's own tenant-scoped rows **and** the boot manifest's entity tables, which is
       * why every list here is schema-qualified and `schema` names only the catalogued half.
       */
      readonly erasedSharedTables: {
        readonly schema: string;
        readonly tables: readonly string[];
        readonly rowCount: number;
        readonly storageBytes: number;
        /** Every erasable table, so a reader can see the coverage the scope does not carry. */
        readonly examinedTables: readonly string[];
        /** Every table either retention set deliberately left in place. */
        readonly retainedTables: readonly string[];
        /**
         * The lawful retention the proof carries, or `null` when there is none.
         *
         * Reported because the deletion's 200 body is what an operator answers an Article 17
         * request from, and "we erased everything except these rows, under this obligation" is the
         * answer — not a figure. There is deliberately no count here, for the same reason the
         * attestation has no field for one.
         */
        readonly statutoryRetained: {
          readonly obligations: readonly string[];
          readonly dataReference: string;
        } | null;
      };
      /**
       * What happened to the company's members' user rows (ADR-0610). `meta.users` carries no
       * `tenant_id`, so before this the erasure left every member's email, name and phone behind,
       * linked to no company. The rows erased here are also named in the proof: `meta.users` (and
       * `meta.user_phone_verifications`) appear in the shared-table attestation's scope.
       */
      readonly identities: IdentityErasure;
      /** Whether the company row was retired to `deleted` inside this transaction (ADR-0610). */
      readonly tenantRetiredWithin: boolean;
      /**
       * The `… -> deleted` transition as recorded, or `null` when no lifecycle block was supplied.
       *
       * Reported rather than assumed, for the reason this increment exists: a trail that is silently
       * not written is indistinguishable from a tenant that never existed, which is
       * `PLATFORM_RECORD_TABLES`' own sentence about this table.
       *
       * `transitionLegal` is `canTransitionLifecycle(fromState, 'deleted')` — **reported, never
       * enforced**. It is false on the synchronous deletion route, which still deletes straight from
       * `active` because ADR-0334 moved the tenant to `pending_deletion` on the asynchronous route's
       * verify only. Refusing would drop the only record of a deletion that happened; recording it
       * silently would hide the gap.
       */
      readonly lifecycleEvent: {
        readonly id: string;
        readonly fromState: TenantLifecycleState;
        readonly toState: TenantLifecycleState;
        readonly transitionLegal: boolean;
      } | null;
    }
  | { readonly ok: false; readonly refusals: readonly PipelineRefusal[] };

function tenantSchemaAttestation(erasure: SchemaErasure, attestedBy: string): DeletionAttestation {
  if (!erasure.erased) {
    // No scope, because nothing was destroyed. The assembler refuses a scope on anything but
    // `erased`, so this is honest at the source rather than merely refused downstream (ADR-0317).
    return {
      subsystem: "tenant_schema",
      outcome: "nothing_to_erase",
      attestedBy,
      attestedAt: erasure.erasedAt,
    };
  }
  return {
    subsystem: "tenant_schema",
    outcome: "erased",
    scope: {
      schemas: [erasure.schema],
      tables: erasure.erasedRelations.map((r) => `${erasure.schema}.${r.table}`),
      rowCount: erasure.rowCount,
      storageBytes: erasure.storageBytes,
    },
    attestedBy,
    attestedAt: erasure.erasedAt,
  };
}

/**
 * Delegated, because the claim and the two retention sets it is derived from belong together — the
 * outcome depends on which tables the deployment lawfully keeps, and that is the erasure module's
 * fact, not the pipeline's. What stays here is *when* it is called: after the erasure ran in this
 * transaction, never from a caller's input (ADR-0319).
 */
function sharedTablesAttestation(
  erasure: SharedTableErasure,
  attestedBy: string,
): DeletionAttestation {
  return sharedTableErasureAttestation(erasure, attestedBy);
}

function assemblyRefusals(refusals: readonly AssemblyRefusal[]): readonly PipelineRefusal[] {
  return refusals.map((r) => ({ stage: "assemble" as const, reason: r.reason, detail: r.detail }));
}

function eraseRefusals(
  refusals: readonly { readonly reason: string; readonly detail: string }[],
): readonly PipelineRefusal[] {
  return refusals.map((r) => ({ stage: "erase" as const, reason: r.reason, detail: r.detail }));
}

/**
 * The subsystems this deletion erases itself: the two it always performs, and `object_storage`
 * when an eraser is supplied (ADR-0487).
 */
function performedSubsystemsFor(input: DeleteTenantInput): ReadonlySet<DeletionSubsystem> {
  return new Set<DeletionSubsystem>([
    ...PIPELINE_PERFORMED_SUBSYSTEMS,
    ...(input.objectStorage !== undefined ? (["object_storage"] as const) : []),
  ]);
}

/**
 * The detail an `objects` refusal carries: the error's class and, for an object store answer, its
 * status code — never its message, which for a transport error can name a host and for a store
 * error has been seen to echo a key.
 */
function objectErasureCause(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const named = err as {
      readonly name?: unknown;
      readonly status?: unknown;
      readonly code?: unknown;
    };
    const name = typeof named.name === "string" ? named.name : "Error";
    const status = typeof named.status === "number" ? ` ${named.status.toString()}` : "";
    const code =
      typeof named.code === "string" && /^[A-Za-z_]{1,64}$/.test(named.code)
        ? ` ${named.code}`
        : "";
    return `${name}${status}${code}`;
  }
  return "unknown";
}

/**
 * Everything refusable about the *input*, settled before the transaction opens.
 *
 * Both refusals are the caller claiming something about a subsystem this pipeline performs itself, and
 * answering them here rather than mid-transaction means they cost nothing and destroy nothing.
 *
 * That second clause is the whole value and was measurably untrue for one disposition: a
 * `present_not_erased` declaration on a performed subsystem slipped a `!== "absent"` check here and
 * was refused downstream by `assembleTombstone`, which raises inside the transaction — 200
 * statements, the tenant's tables under `ACCESS EXCLUSIVE` and a full `count(*)`, then a rollback.
 * So the predicate reads `SELF_EXEMPTION_BY_DISPOSITION`, which is the contracts package's own total
 * map over the dispositions, and a fifth disposition has to answer there instead of inheriting an
 * answer from a comparison written here.
 */
function inputRefusals(input: DeleteTenantInput): readonly InputPipelineRefusal[] {
  const out: InputPipelineRefusal[] = [];
  const performed = performedSubsystemsFor(input);
  for (const attestation of input.attestations ?? []) {
    if (!performed.has(attestation.subsystem)) continue;
    // Refused rather than dropped, which is what ADR-0319 did with the one subsystem it protected.
    // A drop was safe — the pipeline's own measurement overrode it — but it told the caller nothing,
    // and a caller that believes it is contributing evidence and is silently not is the precise shape
    // of ADR-0317's defect. With two performed subsystems it is also no longer unambiguous: a caller
    // supplying one may believe its deployment erases that subsystem by some other means, which is a
    // disagreement about what exists, and `absent_subsystem_attested` already treats exactly that as
    // unresolvable rather than something to pick a winner from.
    out.push({
      stage: "input",
      reason: "performed_subsystem_attested",
      detail:
        `${attestation.subsystem} is erased by this pipeline, so its attestation is produced here;` +
        " an attestation about work this transaction is about to do is a prediction, not evidence",
    });
  }
  for (const subsystem of performed) {
    // Read from the contracts map rather than compared against `"absent"`, which is what this was
    // and what made it half a check. `absent` was the only self-exempting disposition when it was
    // written; `present_not_erased` was added beside it and inherited "fine" from a `!==`, so the
    // declaration reached `assembleTombstone`, which re-parses it and refused `capabilities_invalid`
    // — **as a throw, after both erasures had run**. Measured on the pipeline's own fake: 200
    // statements, `ACCESS EXCLUSIVE` on the tenant's tables and a full `count(*)`, then a rollback,
    // for a configuration error decidable before the transaction opened. The atomicity held and
    // nothing was destroyed, so this was never a hole — but it is the exact opposite of what the
    // paragraph above this function claims, and the map was the answer all along and was private.
    const selfExemption = SELF_EXEMPTION_BY_DISPOSITION[input.capabilities[subsystem]];
    if (selfExemption === null) continue;
    out.push({
      stage: "input",
      // One reason for both dispositions, and the name widened to cover them. Two reasons would
      // claim a distinction the *remedy* does not make — `erases` or `retains` is the answer to
      // either — which is ADR-0346's argument for `not_for_this_request`, and the `detail` already
      // names the disposition and the claim it makes verbatim. The old name was
      // `performed_subsystem_absent`, false of half the cases it now fires on: a refusal whose name
      // is wrong about the case in front of you is ADR-0334's hazard. Cheap to rename, measured:
      // `PipelineRefusal.reason` is a free `string` with no enum, no CHECK and no persistence, and
      // `detailOf` in the runner renders `stage/reason` generically.
      reason: "performed_subsystem_self_exempted",
      detail:
        `${subsystem} is declared '${input.capabilities[subsystem]}' in this deployment and` +
        ` ${selfExemption}, but this pipeline erases it anyway; declare it 'erases' (or 'retains')` +
        " so the proof covers what the deletion destroys",
    });
  }
  /*
   * Every subsystem the capabilities require an attestation from, that this pipeline does not
   * perform, must have one in hand (ADR-0477).
   *
   * `assembleTombstone` refuses the same fact as `subsystem_unattested` — after both erasures, as a
   * throw, so the request was rejected though the cause is a property of the deployment's
   * declaration (or of the synchronous route's body), and the runner supplies no attestations at all
   * so for it the refusal was certain on every request. Static, so decidable here, before the
   * transaction opens; the assembler's check stays as the backstop and stays `final`.
   */
  const performedOrAttested = new Set<DeletionSubsystem>([
    ...performed,
    ...(input.attestations ?? []).map((a) => a.subsystem),
  ]);
  const unattested = requiredSubsystemsFor(input.capabilities).filter(
    (s) => !performedOrAttested.has(s),
  );
  if (unattested.length > 0) {
    out.push({
      stage: "input",
      reason: "declared_subsystem_unattested",
      detail:
        `the deployment declares ${unattested.join(", ")} as holding this tenant's data, and no` +
        " attestation for it was supplied; declare each absent or present_not_erased as is true" +
        " of this deployment, or supply its attestation",
    });
  }
  /*
   * The kind has to be one a tenant-wide erasure can truthfully perform.
   *
   * This function destroys **every** table carrying the tenant's id and drops its schema. That is
   * the whole of its remit and it is not a parameter, so a kind claiming a narrower subject is not
   * an under-configured erasure — it is a claim this code cannot honour, and it was reaching the
   * store: the asynchronous runner hardcoded `data_subject_erasure`, so every verified Article 17
   * request destroyed the whole tenant under a signed proof saying one person's data was erased.
   *
   * At the `input` stage, so it is established before the transaction opens and a *returned* refusal
   * still means nothing was destroyed — which is also what makes it deterministic for the runner,
   * which files a returned refusal as `rejected` and strands only a throw (ADR-0321).
   */
  const kindRefusal = tenantWideErasureRefusal(input.kind);
  if (kindRefusal !== null) {
    out.push({
      stage: "input",
      reason: "kind_claims_a_narrower_subject",
      detail:
        `this pipeline erases the whole of tenant ${input.tenantId}, and kind '${input.kind}' ` +
        kindRefusal,
    });
  } else if (input.subjectIdentifier !== undefined) {
    /*
     * And the converse, which is the wrong fix for the refusal above rather than a shape anyone
     * passes today: no caller in the workspace supplies this field. Naming a subject on a proof
     * whose scope is every table would be ADR-0337's falsely-true direction — the record would read
     * as a per-subject erasure that *verifies*, where the unlabelled one at least lets a reader see
     * that the scope and the claim disagree.
     */
    out.push({
      stage: "input",
      reason: "subject_named_on_a_tenant_wide_erasure",
      detail:
        `kind '${input.kind}' destroys the whole of tenant ${input.tenantId}, so naming a subject` +
        " would put a claim in the proof that its own scope contradicts; record the subject on the" +
        " deletion request this tombstone references instead",
    });
  }
  return out;
}

/**
 * Erase, attest, assemble, anchor and store — atomically.
 *
 * The anchor is **not** a parameter. ADR-0318 established that a tombstone's witness is the chain and
 * not its author, so the pipeline passes the assembler a placeholder and the store replaces it with
 * the entry it appends. The placeholder exists only because `TombstoneRecordSchema` requires at least
 * one anchor to parse, and it never reaches the database.
 *
 * Both performed subsystems' attestations are produced here, from the erasures that just ran in this
 * transaction, for the reason ADR-0317 exists: an attestation a caller supplies about work this
 * transaction is about to do is not evidence, it is a prediction.
 */
export async function deleteTenantAtomically(
  conn: PgConnection,
  store: PostgresTombstoneStore,
  eraseWithin: SchemaEraserWithin,
  input: DeleteTenantInput,
): Promise<DeleteTenantOutcome> {
  const refusedInput = inputRefusals(input);
  if (refusedInput.length > 0) return { ok: false, refusals: refusedInput };

  const clock = input.clock ?? ((): Date => new Date());
  const now = clock().toISOString();
  const attestedBy = `tenant-lifecycle-pg/deletion:${input.executedBy}`;
  const authority = { executedBy: input.executedBy, approvedBy: input.approvedBy };

  // Set by the first statement of the callback, so a throw out of `conn.transaction` with this still
  // false is a transaction that never opened — `pool.connect()` or `BEGIN` failed, and nothing in
  // the callback ran. That is the one throw here which provably destroyed nothing, and it is
  // returned as a refusal rather than escaping as an unknown (ADR-0477). Every other throw is
  // re-raised unchanged: once the callback has started, only a `DeletionPipelineAborted` proves a
  // rollback.
  let entered = false;
  try {
    return await conn.transaction(async (tx) => {
      entered = true;
      const metaSchema = input.schema ?? "meta";
      // Everything this pipeline reads, locks, updates and appends outside the erasure's own targets,
      // asked before the first statement that needs any of it (ADR-0458, widened by ADR-0610): the
      // row lock below is the first such statement, and a 42501 from it would abort the transaction
      // with nothing destroyed and nothing able to say so.
      const pipelinePrivileges = DELETION_PIPELINE_PRIVILEGES.filter(
        (p) => input.lifecycle !== undefined || p.table !== "tenant_lifecycle_events",
      );
      const privileges = await probePipelinePrivileges(tx, metaSchema, pipelinePrivileges);
      if (privileges.missing.length > 0 || privileges.ungranted.length > 0) {
        const lacking = [
          ...privileges.missing.map((m) => `${m} (absent)`),
          ...privileges.ungranted,
        ];
        return {
          ok: false,
          refusals: [
            {
              stage: "erase" as const,
              reason: "table_privilege_missing",
              detail:
                `this session lacks ${lacking.length.toString()} privilege(s) the deletion needs:` +
                ` ${lacking.join(", ")}; nothing was destroyed. Grant them to the deletion role (the` +
                " compose stack's eraser-role step re-grants on every up)",
            },
          ],
        };
      }
      /*
       * The company row, locked for the rest of the transaction (ADR-0610, register P2.11). Every
       * insert into a table whose `tenant_id` references `meta.tenants` takes `FOR KEY SHARE` on this
       * row and so waits for this transaction, which is what keeps a row from being written between
       * the erasure's confirm-absence pass and the commit. First, before any read the erasure's
       * decisions rest on.
       */
      const tenantRowLocked = await lockTenantRowWithin(tx, input.tenantId, { schema: metaSchema });
      /**
       * The tenant's state, read **before the first destructive statement**, so an unresolvable one is
       * a *returned* refusal and not a throw.
       *
       * That placement is the whole ordering argument on this side. The `fromState` has to be read
       * while `meta.tenants` still says what it was, and since ADR-0610 this transaction retires the
       * row itself, after the tombstone is written — so the only point at which the source state is
       * knowable is here, under the row lock and before the erasures. Reading it first also keeps the
       * pipeline's own rule intact: a refusal is returned only while nothing has been destroyed.
       */
      let fromState: TenantLifecycleState | null = null;
      if (input.lifecycle !== undefined) {
        fromState = await readTenantState(tx, input.tenantId, input.schema ?? "meta");
        if (fromState === null) {
          const unresolvable: InputPipelineRefusal = {
            stage: "input",
            reason: "tenant_state_unresolvable",
            detail:
              `${input.schema ?? "meta"}.tenants holds no row for ${input.tenantId}, so the` +
              " transition this deletion performs has no source state; substituting one would" +
              " put a fabricated fact in the only record that outlives the tenant",
          };
          return { ok: false, refusals: [unresolvable] };
        }
      }

      // The schema erasure's refusals, asked before anything is destroyed (ADR-0477). Returned, not
      // thrown, for the same reason the shared erasure's are: nothing has been written yet.
      if (input.preflight !== undefined) {
        let preflightRefusals: Awaited<ReturnType<PipelinePreflightWithin>>;
        try {
          preflightRefusals = await input.preflight(tx, input.tenantId);
        } catch (err) {
          // A throw here may leave the transaction aborted, so it is re-raised as the
          // proven-rollback exception rather than returned: returning would ask the caller to
          // COMMIT. Its detail is the SQLSTATE alone, never the message, which can carry a relation
          // or role name into a log line and a stored `last_attempt_refusal`.
          throw new DeletionPipelineAborted([
            {
              stage: "preflight",
              reason: "preflight_failed",
              detail: `the deletion preflight could not complete${sqlStateClause(err)}; nothing was destroyed`,
            },
          ]);
        }
        if (preflightRefusals.length > 0) {
          return {
            ok: false,
            refusals: preflightRefusals.map((r) => ({
              stage: "preflight" as const,
              reason: r.reason,
              detail: r.detail,
            })),
          };
        }
      }

      // Every bucket and key prefix the object erasure will empty, asked before anything is destroyed
      // (ADR-0663): a declared location this deployment cannot reach refuses here, returned, rather
      // than after the database erasures and some other bucket's objects.
      if (input.objectStorage !== undefined) {
        let unreachable: readonly ObjectStorageUnreachableLocation[];
        try {
          unreachable = await input.objectStorage.reach(input.tenantId);
        } catch (err) {
          unreachable = [{ location: "object storage", detail: objectErasureCause(err) }];
        }
        if (unreachable.length > 0) {
          return {
            ok: false,
            refusals: unreachable.map((u) => ({
              stage: "preflight" as const,
              reason: "object_storage_unreachable",
              detail:
                `${u.location} could not be reached (${u.detail}); nothing was destroyed. The` +
                " deletion empties the tenant's objects from every bucket and key prefix this" +
                " deployment declares, so each must be reachable",
            })),
          };
        }
      }

      // Read before the erasure empties the memberships, which are the only record of who the
      // company's members were (ADR-0610).
      const members = await memberUserIdsWithin(tx, input.tenantId, { schema: metaSchema });

      // First, because every one of its refusals is established before it writes anything — so the one
      // ordering that keeps "a returned refusal means nothing was destroyed" true for both erasures.
      const sharedErasure = await eraseSharedTablesWithin(tx, input.tenantId, authority, {
        ...(input.schema !== undefined ? { schema: input.schema } : {}),
        // The erasure's own two fields, named rather than spread: it has no use for the record-storage
        // model and must not start reading one, since what the proof says about a group is a different
        // question from which relations to empty.
        bootSchema: {
          targets: input.bootSchema.targets,
          blockingCycle: input.bootSchema.blockingCycle,
          ...(input.bootSchema.declaredSchema !== undefined
            ? { declaredSchema: input.bootSchema.declaredSchema }
            : {}),
        },
        clock,
        // What this pipeline goes on to read and append, so a missing grant is refused before the
        // first DELETE (ADR-0458). The state read and the lifecycle append happen only with a
        // lifecycle block, so they are asked only then.
        // Already asked above, before the row lock, for every statement outside the targets.
        pipelinePrivileges: [],
      });
      if (sharedErasure.refusals.length > 0) {
        return { ok: false, refusals: eraseRefusals(sharedErasure.refusals) };
      }

      const erasure = await eraseWithin(tx, input.tenantId, authority);
      if (erasure.refusals.length > 0) {
        // Throws, unlike the shared erasure's refusal above: by here rows have been deleted in this
        // transaction, and returning would commit a destruction with no tombstone describing it. The
        // refusals ride along on the exception, so a caller still learns why without having to
        // distinguish this from a connection failure.
        //
        // Unconditionally, and not only when the shared erasure actually removed something: whether a
        // refusal is reported as a return or a throw must not depend on how much data the tenant
        // happened to hold, or one condition answers two shapes for reasons the caller cannot see.
        throw new DeletionPipelineAborted(eraseRefusals(erasure.refusals));
      }

      // The members the company leaves behind, after its memberships are gone so "a membership in
      // another company" is exactly the rows still there (ADR-0610). Part of `shared_tables` and
      // named in its scope: `meta.users` has no `tenant_id`, which is the whole reason it was missed.
      const identities = await eraseFormerMembersWithin(tx, members, {
        schema: metaSchema,
        actors: [input.executedBy, input.approvedBy],
      });
      const shared = withIdentityErasure(sharedErasure, identities, metaSchema);

      // The objects, last of the three erasures (ADR-0487): after both database erasures have run and
      // passed their refusals — uncommitted, so still undone by a throw — and before the proof is
      // assembled. Every refusal the erasures can raise is therefore decided before an object is
      // touched, and what can still fail after it is the assembly and the store. A failure here is
      // thrown, rolling the database back; objects may already be gone, which no rollback reaches.
      let objectAttestation: DeletionAttestation | null = null;
      if (input.objectStorage !== undefined) {
        let objects: ObjectStorageErasure;
        try {
          objects = await input.objectStorage(input.tenantId);
        } catch (err) {
          throw new DeletionPipelineAborted([
            {
              stage: "objects",
              reason: "object_erasure_failed",
              detail:
                `the tenant's objects could not all be erased (${objectErasureCause(err)}); the database` +
                " erasure is rolled back, some objects may already be gone, and the request is" +
                " released to be tried again",
            },
          ]);
        }
        // A deleted version is stored bytes destroyed even when no file was current (a file deleted
        // earlier, behind a delete marker, kept its versions): that is an erasure, not nothing to
        // erase (ADR-0657). A delete marker alone holds no bytes and does not count.
        //
        // The locations go on the attestation sorted (ADR-0663), which is the one order the v6 bytes
        // accept. The scope names the configured bucket — where the available files the count is
        // read from live — and every other bucket this attempt removed something from.
        const locations = sortObjectStorageLocations(objects.locations);
        const versionsDeleted = locations.reduce((n, l) => n + l.versionsDeleted, 0);
        const buckets = [
          ...new Set([
            objects.bucket,
            ...locations
              .filter((l) => l.objectsRemoved + l.versionsDeleted > 0)
              .map((l) => l.bucket),
          ]),
        ].sort();
        objectAttestation =
          objects.fileCount === 0 && versionsDeleted === 0
            ? {
                subsystem: "object_storage",
                outcome: "nothing_to_erase",
                objectStorageVersioning: objects.versioning,
                objectStorageLocations: locations,
                attestedBy,
                attestedAt: objects.erasedAt,
              }
            : {
                subsystem: "object_storage",
                outcome: "erased",
                scope: {
                  objectStorageBuckets: buckets,
                  fileCount: objects.fileCount,
                  storageBytes: objects.storageBytes,
                },
                objectStorageVersioning: objects.versioning,
                objectStorageLocations: locations,
                attestedBy,
                attestedAt: objects.erasedAt,
              };
      }

      const attestations = [
        ATTESTERS.tenant_schema(erasure, attestedBy),
        ATTESTERS.shared_tables(shared, attestedBy),
        ...(objectAttestation !== null ? [objectAttestation] : []),
        ...(input.attestations ?? []),
      ];
      // Nothing is filtered out of the caller's attestations any more: one for a performed subsystem is
      // refused at the `input` stage, before this transaction opened.
      const assembled = assembleTombstone({
        id: input.tombstoneId,
        kind: input.kind,
        tenantId: input.tenantId,
        ...(input.subjectIdentifier !== undefined
          ? { subjectIdentifier: input.subjectIdentifier }
          : {}),
        ...(input.relatedDeletionRequestId !== undefined
          ? { relatedDeletionRequestId: input.relatedDeletionRequestId }
          : {}),
        deletedAt: now,
        executedBy: input.executedBy,
        approvedBy: input.approvedBy,
        // Replaced by the store with the chain entry it appends; present only because the contract
        // requires one to parse (ADR-0318).
        anchors: [PLACEHOLDER_ANCHOR(now)],
        capabilities: input.capabilities,
        // The count comes from the list the erasure was just handed, never from the caller — so the
        // figure the v4 bytes commit to is the number of relations this deletion actually targeted.
        recordStorage: {
          ...input.bootSchema.recordStorage,
          relationCount: input.bootSchema.targets.length,
        },
        // Which tables this deletion examined and which it left, signed as v5 (ADR-0610): the scope
        // names only the tables that lost rows, so without this "we looked and found nothing there"
        // and "we did not look there" composed the same bytes.
        erasureCoverage: {
          examinedTables: [...new Set(shared.examinedTables)].sort(),
          retainedTables: [...new Set(shared.retainedTables)].sort(),
        },
        attestations,
      });
      if (!assembled.ok) {
        // Throws for the same reason the erase refusal above does: destruction has happened inside this
        // transaction, so the only correct response is to abort it. Returning would commit a deletion
        // with no tombstone, which is the state this whole pipeline exists to make unreachable.
        throw new DeletionPipelineAborted(assemblyRefusals(assembled.refusals));
      }

      const stored = await store.writeWithin(tx, assembled.record, attestations);

      // Retired inside the transaction, so the data, its proof and the `deleted` status commit
      // together (ADR-0610). The lifecycle trail's `fromState` was read before any of this.
      const tenantRetiredWithin = tenantRowLocked
        ? await retireTenantWithin(tx, input.tenantId, { schema: metaSchema })
        : false;

      /**
       * The transition, appended **last and in the same transaction**.
       *
       * Last, because the tombstone is the proof and this is the index to it: an event naming a
       * tombstone that the assembler then refused would be a trail pointing at nothing. Inside the
       * transaction, because of what was measured — `tenant_id` is `ON DELETE CASCADE` into
       * `meta.tenants`, so an event written before the tenant row is retired is destroyed *with* it
       * and one written after raises a foreign-key violation. There is no point *outside* this
       * transaction at which a durable `… -> deleted` event exists, and the patch that removes the
       * reference (following `meta.tenant_tombstones`, which carries none for exactly this reason) is
       * what makes *inside* durable rather than merely atomic.
       *
       * **It throws rather than reporting.** This is the opposite of ADR-0320's `tenantRetired: false`
       * and the difference is where the work sits: retiring the tenant row happens *after* the
       * pipeline commits, so the deletion has already happened and a 5xx would claim otherwise. Here
       * nothing has committed, so a failed append rolls the erasures back and the tenant is exactly as
       * it was — and the alternative is committing a destruction whose trail the caller was told would
       * exist. The append's own refusals (contract, four-eyes, id shape) are raised before any
       * statement is sent, so they cost nothing.
       */
      let lifecycleEvent: {
        readonly id: string;
        readonly fromState: TenantLifecycleState;
        readonly toState: TenantLifecycleState;
        readonly transitionLegal: boolean;
      } | null = null;
      if (input.lifecycle !== undefined && fromState !== null) {
        const event = lifecycleEventFor({
          id: input.lifecycle.eventId,
          tenantId: input.tenantId,
          action: "execute_deletion",
          fromState,
          trigger: input.lifecycle.trigger,
          occurredAt: now,
          reason: input.lifecycle.reason,
          // The executor and the approver, which the tombstone store has already refused as equal
          // (`four_eyes_violated`) — so the event's own four-eyes check cannot fail here, and is kept
          // as the second of the three layers rather than removed because it is currently redundant.
          actorUserId: input.executedBy,
          approvedByUserId: input.approvedBy,
          approvedAt: now,
          ...(input.lifecycle.relatedIncidentId !== undefined
            ? { relatedIncidentId: input.lifecycle.relatedIncidentId }
            : {}),
          ...(input.lifecycle.notificationChannel !== undefined
            ? { notificationChannel: input.lifecycle.notificationChannel }
            : {}),
          ...(input.lifecycle.notes !== undefined ? { notes: input.lifecycle.notes } : {}),
        });
        await input.lifecycle.store.appendWithin(tx, event);
        lifecycleEvent = {
          id: event.id,
          fromState: event.fromState,
          toState: event.toState,
          transitionLegal: transitionWasLegal(event),
        };
      }

      const sharedScope = sharedTableErasureScope(shared);
      return {
        ok: true,
        stored,
        lifecycleEvent,
        identities,
        tenantRetiredWithin,
        erased: {
          schema: erasure.schema,
          tables: erasure.erasedRelations.map((r) => `${erasure.schema}.${r.table}`),
          rowCount: erasure.rowCount,
          storageBytes: erasure.storageBytes,
          alreadyAbsent: erasure.alreadyAbsent,
        },
        erasedSharedTables: {
          schema: shared.schema,
          tables: sharedScope.tables,
          rowCount: sharedScope.rowCount,
          storageBytes: sharedScope.storageBytes,
          examinedTables: shared.examinedTables,
          retainedTables: shared.retainedTables,
          statutoryRetained: sharedTableRetention(shared),
        },
      };
    });
  } catch (err) {
    if (entered) throw err;
    const unavailable: PipelineRefusal = {
      stage: "connect",
      reason: "owner_connection_unavailable",
      detail:
        `the deletion connection could not open a transaction${sqlStateClause(err)}; nothing ran,` +
        " so the request is released to be tried again once the connection is restored",
    };
    return { ok: false, refusals: [unavailable] };
  }
}

/**
 * The shared-table erasure with the former members' rows folded in, so `meta.users` and
 * `meta.user_phone_verifications` are named in the scope the proof commits to whenever a row there
 * was deleted or anonymised (ADR-0610).
 *
 * An anonymised row counts as erased: its identifying values were destroyed, which is what the
 * scope's figures describe, and the row that survives names nobody. Its bytes are not counted,
 * because the eraser may not read the row whole; under-reporting what was measured is honest.
 */
function withIdentityErasure(
  shared: SharedTableErasure,
  identities: IdentityErasure,
  schema: string,
): SharedTableErasure {
  const added: { table: string; rowCount: number; storageBytes: number }[] = [];
  if (identities.phoneVerificationsDeleted > 0) {
    added.push({
      table: `${schema}.user_phone_verifications`,
      rowCount: identities.phoneVerificationsDeleted,
      storageBytes: 0,
    });
  }
  const users = identities.deleted + identities.anonymised;
  if (users > 0) added.push({ table: `${schema}.users`, rowCount: users, storageBytes: 0 });
  const examined = [`${schema}.user_phone_verifications`, `${schema}.users`];
  const rowCount = shared.rowCount + added.reduce((n, a) => n + a.rowCount, 0);
  return {
    ...shared,
    erased: rowCount > 0,
    nothingToErase: rowCount === 0,
    erasedTables: [...shared.erasedTables, ...added],
    examinedTables: [
      ...shared.examinedTables,
      ...examined.filter((e) => !shared.examinedTables.includes(e)),
    ],
    rowCount,
  };
}

/**
 * ` (SQLSTATE xxxxx)` when the error carries a Postgres code, otherwise nothing. The code and never
 * the message: a connection error's message names the role, the host and sometimes the database,
 * and this detail reaches a log line and the request's `last_attempt_refusal` column.
 */
function sqlStateClause(err: unknown): string {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code: unknown }).code
      : null;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : "";
}

const PLACEHOLDER_ANCHOR = (at: string): TombstoneAnchor => ({
  kind: "internal_audit_log",
  // Never stored: `writeWithin` replaces the whole array with the chain entry it appends. Named so
  // that a row somehow carrying it is obviously wrong rather than plausibly real.
  reference: "pending-chain-append",
  anchoredAt: at,
});

/**
 * Thrown to roll the transaction back once destruction has already happened inside it.
 *
 * Carries the refusals so a caller can report *why* without having to distinguish this from a
 * connection failure — and rolling back is the point: the alternative is committing destroyed data
 * with no record of its destruction.
 */
export class DeletionPipelineAborted extends Error {
  readonly refusals: readonly PipelineRefusal[];

  constructor(refusals: readonly PipelineRefusal[]) {
    super(
      `tenant deletion rolled back: ${refusals.map((r) => `${r.stage}/${r.reason}`).join("; ")}`,
    );
    this.name = "DeletionPipelineAborted";
    this.refusals = refusals;
  }
}

/** Whether a stored record came out of this pipeline — i.e. it is anchored by a real chain entry. */
export function isAnchoredByChain(stored: StoredTombstone): boolean {
  if (stored.chainEntryHash === null) return false;
  return stored.record.anchors.some((a) => a.reference === stored.chainEntryHash);
}

/** Re-exported so a caller need not reach into the contracts package for the one type it passes. */
export type { TombstoneRecord };
