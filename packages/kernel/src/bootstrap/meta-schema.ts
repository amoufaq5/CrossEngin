import type { ColumnReference, RlsPolicy, TableDefinition } from "./types.js";

/**
 * The reference a **tenant data** table's `tenant_id` carries. `ON DELETE CASCADE` is right there:
 * it is belt-and-braces beside `eraseSharedTablesWithin`'s explicit per-table delete, and a row of a
 * tenant's own data has no meaning once the tenant is gone.
 *
 * It is **wrong for the platform's record of what happened to that tenant**, and until ADR-0335 it
 * was on 15 of the 16 tables `PLATFORM_RECORD_TABLES` protects. The erasure skips those 16 by name —
 * the tombstone, the deletion request, the chain and its checkpoints, the audit log and its
 * verdicts, the lifecycle events, the compliance attestations, the certification reports, the public
 * key registry, the six access-review tables — and then ADR-0316's ordering retires the
 * `meta.tenants` row *after* the erasure commits, and the cascade destroyed 15 of them anyway.
 *
 * The two consequences that make this load-bearing rather than tidy:
 *
 * - **`forensic_chain_entries` cascaded**, so the entry a tombstone's `chainSequenceNumber` and
 *   `anchorHash` name was deleted by the retirement. `verifyStoredEvidence`'s `unwitnessed` defect —
 *   which ADR-0324 declares a paging `sev1` for — was therefore true of **every** Article 17 proof
 *   this platform has ever produced, the moment anything asked the chain rather than the column.
 * - **`audit_log` cascaded**, and `tenant-deletion-routes.ts` retires the row and *then* records, so
 *   the `platform.tenant_deleted` row could not be inserted at all. `record()` routes that to
 *   `onRecordError` and the route still answers 200.
 *
 * `meta.tenant_tombstones` was the one exception, and it is the precedent: ADR-0318 removed its
 * reference for exactly this reason and wrote down why. The other 15 now match it. Dropping the
 * reference gives up the guarantee that `tenant_id` names a live tenant — which is the point, since
 * a record of a deleted tenant must outlive it; the column keeps its type and nullability, so
 * nothing else about these tables moves.
 */
const TENANT_FK: ColumnReference = {
  schema: "meta",
  table: "tenants",
  column: "id",
  onDelete: "CASCADE",
};

const USER_FK: ColumnReference = {
  schema: "meta",
  table: "users",
  column: "id",
  onDelete: "RESTRICT",
};

/**
 * The reference the three columns that are *about* a user keep, and the only `ON DELETE` right for
 * them (ADR-0335).
 *
 * `USER_FK`'s `RESTRICT` is correct for a **historical actor** — which is why ADR-0318 and ADR-0321
 * removed it from `tenant_tombstones.executed_by` and `gdpr_deletion_requests.verified_by` rather
 * than softening it: a person must not become undeletable *because a record names them*. It is wrong
 * for a row that is a **derived fact about** a user. A read state, a read-through watermark and a
 * pending digest have no meaning without the person they are for, so `RESTRICT` there would say a
 * user cannot be removed because they once opened a notification.
 *
 * Latent today — retirement is `status = 'deleted'` and nothing issues a `DELETE`, which the 44
 * remaining `RESTRICT` references force — so this is the declaration a per-subject erasure will need
 * rather than a behaviour change now. `ON DELETE` is reconcilable in one step (ADR-0291 replaces a
 * changed `ON DELETE`), so it is cheap now and expensive later.
 */
const USER_OWNED_FK: ColumnReference = {
  schema: "meta",
  table: "users",
  column: "id",
  onDelete: "CASCADE",
};

/**
 * The tenant-isolation predicate every tenant-scoped table uses.
 *
 * The `NULLIF` is load-bearing and was measured, not reasoned about.
 * `current_setting('app.current_tenant_id', true)` answers NULL only until the setting has been used
 * once on a connection; after a transaction-local `set_config` ends, its reset value is the empty
 * string. `NULL::UUID` is NULL, so the comparison is false and the row is invisible — the fail-closed
 * answer we want. `''::UUID` **raises** `invalid input syntax for type uuid: ""`. So on any pooled
 * connection that has already served one tenant, a query against a tenant-scoped table without a
 * tenant context turned into an error instead of an empty result — which is the opposite of the
 * platform invariant that an unresolvable identity yields an empty result set, and it failed in
 * production while passing in a fresh psql session.
 */
const TENANT_ISOLATION_USING =
  "tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::UUID";

/**
 * A restrictive policy denying `DELETE` to every session row-level security confines, for a table
 * the Article 17 erasure deliberately **retains**.
 *
 * ## Why these tables and no others
 *
 * `PLATFORM_RECORD_TABLES` in `@crossengin/tenant-lifecycle-pg` is a judgement with one line per
 * table, and its own sentence is this fence's whole argument: *"an auditor or a regulator reads
 * these **after** the tenant is gone, and a deletion must not be able to destroy them."* That was
 * written about the **platform's** deletion and enforced against it. Nothing said it about the
 * **tenant's** — and an `ALL`-scope isolation policy whose `WITH CHECK` is NULL has its `USING`
 * serve as the check for every command, so a tenant-context session could delete its own rows from
 * all sixteen. Measured live as a non-owner before this landed: the count equalled the owner's own
 * count of that tenant's rows, on the chain, its checkpoints, the audit log and the verdicts. The
 * retention set and this fence are **one judgement at two layers**, and only one layer was enforced.
 *
 * The exposure is not a decision anybody made: `CREATE POLICY` defaults to `FOR ALL`, so a catalog
 * that writes one expression and says nothing about commands gets every command. All 115 RLS-enabled
 * `meta` tables are in that shape, and the set this fences is **exactly the set the Article 17
 * erasure retains** — `RETAINED_SHARED_TABLES`, the erasure's own derived union, currently 19 (ADR-0538 added `meta.einvoice_documents`). For
 * the rest a tenant's own row is its own business.
 *
 * The union has **two** halves and they are retained for opposite reasons, which is why the
 * predicate is the union rather than either half (ADR-0401). `PLATFORM_RECORD_TABLES` (16) is the
 * platform's record of what happened to a tenant: not the tenant's data, not an Article 17 subject,
 * silent in the proof. `STATUTORY_RETENTION_TABLES` (3 since ADR-0538) is the opposite on every axis — those rows
 * *are* the data subject's, Article 17 *does* reach them, Article 17(3)(b) is why they stay, and the
 * proof **names** them with their obligation. ADR-0400 fenced the first half and left the second,
 * which is the one shape where the exposure is worse than a missing record: `meta.tenant_credits`'
 * own retention comment says that retaining the invoices and destroying the credit notes *"would
 * leave a retained record that overstates the tax charged, which is a worse outcome than keeping
 * neither"* — and a tenant-context `DELETE` on that table alone produced exactly that, under a
 * signed `erased_and_retained` attestation still naming the obligation. Two reasons, one act
 * forbidden, so one arm.
 *
 * ## Why `DELETE` and not `UPDATE`
 *
 * An edited row is **detected**. On the chain it breaks the entry's Ed25519 signature, which
 * `verifyStoredChainSignatures` is the only check in the stack to bind to the stored columns
 * (ADR-0371), and ADR-0399's witness memory refuses an edited anchor. A **deleted** row is detected
 * by nothing: ADR-0375's own open end records that every anchor `DELETE`d reads `verified` with
 * `witness=null`, and the formatter then prints *"not checkable (no checkpoint yet)"* for a scope
 * whose checkpoints were destroyed. So the line is **prevent what cannot be detected, keep detecting
 * what can** — and **five** of the sixteen have an `UPDATE` or `ON CONFLICT … DO UPDATE` writer in
 * the workspace (`crypto_keys`, `gdpr_deletion_requests`, `access_review_evidence`,
 * `access_review_campaigns`, `access_review_items`), so a blanket `UPDATE` denial would refuse
 * writes this repository performs.
 *
 * The axis there is the **writer** and not the policy arm, which is worth stating because the first
 * draft of this comment got it wrong in both figures: only **two** of the sixteen carry a declared
 * platform `UPDATE` arm (`crypto_keys`, `access_review_templates`), and the two sets intersect in
 * `crypto_keys` alone — three of the five writers go through the *isolation* arm as a tenant-context
 * session, while `access_review_templates`' arm sits on a table with no statements of any kind. The
 * figure came from a grep over `UPDATE\s+(\$\{\w+\}|meta)\.`, which answers **0 for all sixteen**
 * because `key-registry.ts` writes `UPDATE ${this.schema}.${TABLE}` with `TABLE` a module constant;
 * `workspace-sql-scan.ts` resolves exactly that and is what the corrected figure comes from.
 *
 * ## Why restrictive, rather than narrowing the `ALL` arm to three commands
 *
 * The two are **behaviourally identical** — both leave `SELECT`/`INSERT`/`UPDATE` reaching the
 * tenant's own rows and remove `DELETE`. The difference is mechanical, and it was measured rather
 * than preferred: this is one *added* policy per table, which `planSchemaReconciliation` plans as
 * `create_policy` with nothing unreconciled and a clean re-plan on a populated converged database,
 * where narrowing is a `replace_policy` that drops and recreates the live isolation arm plus two
 * further `create_policy` steps. One policy against three, additive against a drop, and a catalog
 * that **says** `DELETE` is denied rather than implying it by absence.
 *
 * ## What it does not reach, which is most of what matters
 *
 * A policy binds only a session row-level security confines, so **the owner is unaffected and a
 * superuser doubly so**: measured on PG 16, a non-superuser owner under `FORCE ROW LEVEL SECURITY`
 * is confined (`DELETE 0` with no tenant context) while a superuser is not confined even under
 * FORCE. The shipped compose connects as `POSTGRES_USER`, the bootstrap superuser that ran
 * `migrate`, so on that deployment this fence changes nothing. It is for a **least-privilege serving
 * role** — the configuration every store in this repo is written for, and the one ADR-0389 found the
 * job queue silently depending on the absence of.
 *
 * The Article 17 erasure cannot conflict with it even in principle, and that is stronger than the
 * usual argument: this set *is* its retention set by construction, so `eraseSharedTablesWithin`
 * never targets a fenced table. The general reason is stronger still and does not depend on
 * disjointness at all — **a restrictive policy and that erasure are mutually exclusive by
 * construction**, because a policy binds only a session `row_security_active` reports confined and
 * that is precisely the session the erasure refuses up front as
 * `rls_would_confine_this_session`. It holds no grant it could claim to get past one: measured,
 * zero `set_config` calls in `shared-table-erasure.ts` and `deletion-pipeline.ts` between them, so
 * the probe refusal is its *only* protection rather than a belt beside one. So no restrictive
 * `DELETE` policy on any `meta` table — including one on an erasure **target** — could ever refuse
 * it.
 *
 * ## The cost, which is why the set is sixteen and not a hundred and nine
 *
 * **A DELETE this denies is silent at the SQL layer.** `DELETE` carries only a `USING` clause and no
 * `WITH CHECK`, so a refused one returns `DELETE 0` with no error code — byte-identical to an empty
 * scope, which is this repository's own silent-zero class. An `INSERT` refused by RLS raises `42501`
 * and an operator sees it; this raises nothing.
 *
 * **What a *caller* sees is not silence, and ADR-0400 said it was** (ADR-0401). Traced on that
 * ADR's own named example: `meta.operate_entity_records` is the shipped `--store pg` entity-delete
 * route, `entity-ops.ts`' statement ends `return res.rowCount > 0`, so a fenced `DELETE 0` makes
 * `PostgresEntityStore.remove` answer `false`, and the handler's delete arm reads
 * `if (!removed) return json(404, …)`. A wrongly-fenced route therefore answers a visible **404 for
 * a record that exists** — still a wrong answer, and a worse one than a no-op, but not a success.
 * The silence is real one layer down, where nothing distinguishes the refusal from an empty scope;
 * the 404 is what the one reachable route turns it into, and a route that reported success would be
 * a different defect from the one this comment used to describe.
 *
 * That cost is why the set is the retention union and not the whole exposed catalog. 109 of the 115
 * exposed tables have no tenant-context `DELETE` writer at all and could therefore be fenced for
 * free; the remainder of those 109 deliberately are not, because the argument above is about
 * records something outside the tenant is entitled to read afterwards, and for a `slo_evaluations`
 * or a `cost_attribution` row a tenant deleting its own is nobody else's business. **A denial needs
 * a reason, not an opportunity** — and note the 6/109 split is "has a *confined* writer", not "has a
 * writer": `meta.operate_design_jobs` sits in the 109 despite holding the workspace's
 * most-discussed `DELETE`, because that sweep is deliberately unconfined and a restrictive policy
 * cannot reach it.
 */
function retainedRecordNoTenantDelete(table: string): RlsPolicy {
  return {
    name: `${table}_no_tenant_delete`,
    command: "DELETE",
    // `false`, not a `tenant_id` comparison: the subject is the **command** and not the row. A
    // restrictive policy is ANDed with every permissive policy that matched, so this denies the
    // command outright instead of narrowing which rows it reaches — which is what makes it
    // per-command and leaves the isolation arm's other three commands exactly as they were.
    using: "false",
    permissive: false,
  };
}

/**
 * The same `DELETE` fence, for a table the Article 17 erasure does **not** retain but whose rows a
 * tenant must still not be able to destroy, because they are the platform's evidence *about* the
 * tenant rather than the tenant's own data: the key-management audit, the SLO loop's enforcement
 * actions, the DR executions and readiness snapshots a certification reads,
 * and the suppression list that stops the platform re-mailing an address that bounced or
 * complained. A tenant deleting any of these erases the record of what the platform did or must not
 * do, and — unlike an edited chain entry — nothing would detect it.
 *
 * A second helper rather than the first one reused, so the reason a table is fenced stays legible
 * in the catalog and the workspace rule (`pg-record-retention.ts`) can hold each set to its own
 * argument: a retained table is fenced *because* the erasure keeps it, an undeletable one carries a
 * declared reason and must have no tenant-context `DELETE` writer anywhere in the workspace. The
 * erasure is unaffected: it refuses to run on a session RLS confines
 * (`rls_would_confine_this_session`), and a restrictive policy binds only such a session.
 */
function tenantUndeletableRecord(table: string): RlsPolicy {
  return retainedRecordNoTenantDelete(table);
}

/**
 * The CHECK a `TIMESTAMPTZ` column is owed when a reader parses it as an **instant**.
 *
 * This is ADR-0374's expression, extracted rather than restated. That increment wrote it inline
 * twice, for `forensic_chain_entries.recorded_at` and `forensic_chain_checkpoints.checkpointed_at`,
 * and ADR-0375's own rule applies to the pair for the reason ADR-0400 gave for
 * {@link retainedRecordNoTenantDelete}: one helper rather than N literals, so the expression cannot
 * come to differ between two columns that are owed the same one, and so a reader finds the argument
 * for it in one place.
 *
 * ## Why the column is owed anything
 *
 * `TIMESTAMPTZ` admits both infinities and years to 294276; `z.string().datetime({offset: true})`
 * admits none of them. So the type is wider than the contract by the full width of the type rather
 * than by a refinement anybody chose, and a value in the gap is **storable and unreadable** —
 * `'infinity'` arrives from node-postgres as the *number* `Infinity`, so a mapper's
 * `new Date(String(v)).toISOString()` answers a bare `RangeError: Invalid time value` where a zod
 * parse would at least name the field.
 *
 * Measured live on PG 16.13 as the non-owner `serving` role, through the real
 * `PostgresNotificationTemplateStore`: `SET created_at = 'infinity'` commits, and `store.list()`
 * then throws `RangeError: Invalid time value`. A six-digit year (`294276-01-01`) does the same.
 * The control is the same write against an ADR-0373-fenced column, which the database refuses
 * `23514`.
 *
 * ## Three things about the expression are measured rather than chosen
 *
 * The lower bound is **1 BC and not 1 AD**, because `toISOString()` renders JS year 0 as
 * `0000-01-01T00:00:00.000Z` and zod **admits** it — and JS year 0 is Postgres 1 BC. An
 * `0001-01-01` AD bound would refuse a value the reader accepts, which is ADR-0373's
 * no-upper-bound rule pointing the other way.
 *
 * The explicit **`+00` on both bounds is load-bearing**: a bare literal is folded in the applying
 * session's `TimeZone`, so `'0001-01-01 BC'` under `Asia/Tokyo` crosses the era boundary and moves
 * the bound by 9h18m59s. The offset-bearing form is epoch −62167219200 under every zone.
 *
 * The upper bound is **half-open** rather than `<= '9999-12-31T23:59:59.999999Z'`: both are
 * equivalent and the inclusive form encodes Postgres's microsecond resolution as a magic number
 * where this one states the rule. There is deliberately no `isfinite()` clause — the range bounds
 * refuse both infinities on their own — and deliberately no `extract(year from …)`, which Postgres
 * accepts in a CHECK and which is **STABLE**, so the constraint would mean different things in the
 * writing session and a later validation.
 *
 * It is also deliberately **not** applied to every one of the catalog's 445 `TIMESTAMPTZ` columns.
 * ADR-0374's own rule is the grain — *a column is owed a CHECK iff a reader parses it against a
 * contract narrower than its type* — so the set is the columns a reader really parses as an
 * instant, measured, and a CHECK on a column nothing reads would be a migration step bought for
 * nothing.
 */
export function instantRangeCheck(column: string): string {
  return (
    `${column} >= '0001-01-01 00:00:00+00 BC'::timestamptz` +
    ` AND ${column} < '10000-01-01T00:00:00Z'::timestamptz`
  );
}

/**
 * The CHECK a `TEXT` column is owed when a reader parses it as a **uuid**.
 *
 * Five columns are in that state and the cause is a previous increment's own fix, which is what
 * makes this the sharpest member of its class rather than an oversight. ADR-0335 established that
 * *a column recording who performed an act is a record of the past, and a referential constraint on
 * it makes the actor undeletable as a consequence of having acted* — and the remedy that rule
 * demands is dropping the **reference**. Nine actor columns had their **type** changed to `TEXT` as
 * well, and `meta.feature_flags.created_by` is the existence proof sitting in this same catalog
 * that the type change was never required: it is `UUID` with `references: null`, which satisfies the
 * rule and keeps the shape. ADR-0370 then converted `notification_templates.approved_by` for its
 * own reason (a `uuid <> text` four-eyes comparison Postgres has no operator for) and likewise
 * replaced nothing.
 *
 * So the uuid constraint the type used to carry was dropped twice, in two increments, and the
 * contract still declares `z.string().uuid()`. Measured live as the non-owner through the real
 * store: `SET created_by = 'not-a-uuid'` commits and `store.list()` throws
 * `ZodError {validation: "uuid", path: ["createdBy"]}`.
 *
 * The expression is a **pattern and not a cast**. `col::uuid` in a CHECK would be a cast that
 * *raises* `22P02` rather than violating, which is a different and worse failure than a `23514` —
 * ADR-0352 measured exactly that distinction for the admission probe, where a raise aborts the batch
 * and a violation is an answer. Lower-case hex only, because that is what `uuid_generate_v7()` and
 * node-postgres both render and what the five contracts' `z.string().uuid()` accepts case-sensitively
 * on output; a column holding a mixed-case uuid would be refused, which is the direction a fence
 * should err.
 */
export function uuidShapeCheck(column: string): string {
  return `${column} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
}

export const META_TENANTS: TableDefinition = {
  schema: "meta",
  name: "tenants",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "slug",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "tenants_slug_key" },
    },
    { name: "name", type: "TEXT", notNull: true },
    {
      // `pending_deletion` joined the four since ADR-0334, and it is the one state the deployment
      // was missing rather than a fifth for symmetry. `tenant-lifecycle` declared a seven-state
      // lifecycle that nothing in the workspace read, with `READ_ONLY_STATES` and `blocksWrites`
      // already naming the policy; this column's four values were what could actually be stored, so
      // three of those seven were unreachable. Two were billing facts duplicated onto the tenant
      // (`past_due` is a subscription status with its own transition map, `trial` a plan tier) and
      // are gone from the contract. This one is a real tenant state with a real consequence:
      // ADR-0321 made the Article 17 erasure asynchronous because a large tenant outlasts an HTTP
      // request, and ADR-0316's ordering retires the row only *after* the erasure commits — so a
      // tenant whose deletion was verified and queued sat `active` and went on accepting writes
      // into data that was about to be destroyed. It is also the `fromState` `deletion_grace` and
      // `appeal_window` name, and it is already in `READ_ONLY_STATES`.
      //
      // Widening a CHECK is not a tightening and cannot fail against existing rows, and
      // ADR-0363 is what lets the plan say so: the expressions cannot be told apart (ADR-0330)
      // and the **rows** can be asked, so this lands as a planned `replace_column_check` on a
      // populated deployment once the probe has counted zero violations. It was standing manual
      // SQL for two increments, which is the cost this column's own history records.
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'suspended', 'archived', 'pending_deletion', 'deleted')",
    },
    {
      name: "tier",
      type: "TEXT",
      notNull: true,
      default: "'small'",
      check: "tier IN ('small', 'enterprise', 'regulated', 'on-prem')",
    },
    {
      name: "region",
      type: "TEXT",
      notNull: true,
      default: "'eu'",
      check: "region IN ('eu', 'us', 'me', 'ap', 'sa')",
    },
    {
      name: "schema_name",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "tenants_schema_name_key" },
    },
    { name: "residency", type: "JSONB" },
    {
      name: "search_locale",
      type: "TEXT",
      notNull: true,
      default: "'simple'",
      check:
        "search_locale IN ('simple', 'english', 'french', 'spanish', 'arabic', 'german', 'portuguese')",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_tenants_status", columns: ["status"] },
    { name: "idx_tenants_region", columns: ["region"] },
  ],
};

export const META_USERS: TableDefinition = {
  schema: "meta",
  name: "users",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "email",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "users_email_key" },
    },
    { name: "display_name", type: "TEXT" },
    {
      // Where a voice call or an SMS actually goes. Nullable, because most users have no number on
      // file and a channel with no address must be refused, not guessed at — before this column the
      // drain handed the voice sender an *email*, which Twilio answers with a 21211 that reads as a
      // hard bounce and would have written a permanent suppression against our own misconfiguration.
      //
      // E.164 is enforced here rather than left to the sender: a number that cannot be dialled is
      // worth rejecting at the write, and the check is the same shape the senders apply.
      name: "phone_e164",
      type: "TEXT",
      check: "phone_e164 IS NULL OR phone_e164 ~ '^\\+[1-9][0-9]{6,14}$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'suspended', 'deleted')",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_login_at", type: "TIMESTAMPTZ" },
    {
      // What `POST /v1/auth/token` verifies a password against. Nullable, and the null means *this
      // user has no password*, which is not the same fact as a password nobody has matched — a
      // provisioned user holds no credential until one is set, and the two must stay
      // distinguishable (ADR-0331). It is also what keeps `provision`'s two literal INSERTs valid:
      // a `notNull` column with no default would fail `missing_required_column` against both.
      //
      // Deliberately NOT the house `<name>_sha256 CHAR(64)` digest shape, because a password hash
      // must carry the parameters it was produced under or it cannot be verified after they change,
      // and a bare sha256 of a password is not a password hash at all. The parameters live *in* the
      // string rather than in sibling columns, so there is one spelling of which KDF produced this
      // value instead of a column that can disagree with the bytes beside it.
      //
      // A regex and not a value set: `check-admission.ts` classifies `~` as `pattern`, so this
      // needs no `pg-value-set-domains.ts` declaration, while an `algorithm` column would have
      // needed one for a fact this string already states.
      //
      // Bounded to the parser's own shape: at most eight digits per parameter (the work ceiling
      // admits nothing wider than seven) and an optional `k<version>$` naming the pepper the hash
      // was keyed with, which a version-1 hash omits so every row written before versions existed
      // still matches. The unbounded `[0-9]+` admitted rows `parsePasswordHash` refuses on read.
      name: "credential_hash",
      type: "TEXT",
      check:
        "credential_hash IS NULL OR credential_hash ~" +
        " '^scrypt\\$[0-9]{1,8}\\$[0-9]{1,8}\\$[0-9]{1,8}\\$(k[1-9][0-9]{0,3}\\$)?" +
        "[0-9a-f]{32}\\$[0-9a-f]{128}$'",
    },
    {
      // When the password was last set. Read by nothing yet; it is the only record that would let
      // an access review ask how old a credential is, which is the question `last_login_at`
      // answers for sessions and nothing answers for secrets.
      name: "credential_updated_at",
      type: "TIMESTAMPTZ",
    },
    {
      // Consecutive failed verifications since the last success. `NOT NULL DEFAULT 0` so both
      // `provision` INSERTs stay complete and so an existing row backfills without a decision —
      // and because *absent* and *zero* are the same fact here, unlike `credential_hash` above.
      //
      // Advanced in one UPDATE rather than read-modify-write: the losing side of that race is the
      // one that *admits* an attempt, which is `meta.notification_fax_observations`' reasoning
      // (ADR-0332) about a counter whose whole job is to stop something.
      name: "credential_failed_attempts",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "credential_failed_attempts >= 0",
    },
    {
      // Set when the attempt counter crosses the deployment's threshold; a login is refused while
      // it is in the future. Nullable, and null means *not locked* — there is no sentinel date,
      // because a past timestamp and a null would then both mean unlocked and only one of them
      // would record that a lock ever happened.
      name: "credential_locked_until",
      type: "TIMESTAMPTZ",
    },
    {
      // The generation of this user's sessions. A minted token carries the value it was minted
      // under and a request whose token names an older one is refused, so setting a password, an
      // operator's reset and signing out each end every session already issued by advancing one
      // integer, rather than by keeping a list of revoked tokens. `NOT NULL DEFAULT 0` for the
      // counter's reason above: every existing row and every token minted before this column
      // existed agree on zero.
      name: "session_epoch",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "session_epoch >= 0",
    },
    {
      // The language this person reads their emails and texts in (ADR-0572), set from the console
      // when they change its language. A person and not a membership: one person reads one language
      // whichever company a notice is from, which is why it sits here and not on a tenant row.
      // Nullable, and null means *never chosen* — the notice then goes out in the tenant's language,
      // as every notice did before this column — which is not the same fact as having chosen the
      // tenant's language. A BCP 47 shape and not a value set, so this needs no
      // `pg-value-set-domains.ts` declaration; the route admits only the languages a notice is
      // written in, and a tag this build does not write reads as English at send time.
      name: "preferred_locale",
      type: "TEXT",
      check:
        "preferred_locale IS NULL OR preferred_locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$'",
    },
  ],
  primaryKey: ["id"],
  indexes: [{ name: "idx_users_status", columns: ["status"] }],
};

export const META_USER_TENANT_MEMBERSHIP: TableDefinition = {
  schema: "meta",
  name: "user_tenant_membership",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "user_id", type: "UUID", notNull: true, references: USER_FK },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "primary_role", type: "TEXT", notNull: true },
    {
      name: "secondary_roles",
      type: "TEXT[]",
      notNull: true,
      default: "ARRAY[]::TEXT[]",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'invited', 'revoked')",
    },
    { name: "abac_attributes", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "user_tenant_membership_user_tenant_key",
      columns: ["user_id", "tenant_id"],
    },
  ],
  indexes: [
    { name: "idx_membership_tenant_id", columns: ["tenant_id"] },
    { name: "idx_membership_user_id", columns: ["user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "membership_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_MANIFESTS: TableDefinition = {
  schema: "meta",
  name: "manifests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "slug", type: "TEXT", notNull: true },
    { name: "version", type: "TEXT", notNull: true },
    { name: "hash", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'proposed', 'active', 'superseded', 'retired')",
    },
    { name: "content", type: "JSONB", notNull: true },
    { name: "compliance_pack_versions", type: "JSONB" },
    { name: "applied_at", type: "TIMESTAMPTZ" },
    { name: "applied_by", type: "UUID", references: USER_FK },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "manifests_tenant_hash_key",
      columns: ["tenant_id", "hash"],
    },
  ],
  indexes: [
    { name: "idx_manifests_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_manifests_tenant_applied_at", columns: ["tenant_id", "applied_at"] },
    { name: "idx_manifests_applied_by", columns: ["applied_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "manifests_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_AI_CONVERSATIONS: TableDefinition = {
  schema: "meta",
  name: "ai_conversations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "user_id", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "session_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ai_conversations_session_key" },
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'finished', 'aborted')",
    },
    { name: "working_manifest", type: "JSONB" },
    { name: "summary", type: "TEXT" },
    {
      name: "total_input_tokens",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "total_input_tokens >= 0",
    },
    {
      name: "total_output_tokens",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "total_output_tokens >= 0",
    },
    {
      name: "total_cost_usd",
      type: "NUMERIC(12, 6)",
      notNull: true,
      default: "0",
      check: "total_cost_usd >= 0",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_message_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ai_conversations_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_ai_conversations_user", columns: ["user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "ai_conversations_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_EVENTS: TableDefinition = {
  schema: "meta",
  name: "events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "event_name", type: "TEXT", notNull: true },
    { name: "payload", type: "JSONB" },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_events_tenant_occurred_at", columns: ["tenant_id", "occurred_at"] },
    { name: "idx_events_event_name", columns: ["event_name"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "events_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_AUDIT_LOG: TableDefinition = {
  schema: "meta",
  name: "audit_log",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    // NULL is **platform scope**: a fact about the deployment rather than about one tenant.
    //
    // Three escalation paths produce them and not one can honestly name a tenant — an SLO surface
    // is not a tenant, the platform forensic chain has none, and a sweep that walks every tenant's
    // proofs is about the walk rather than about a row. So each of them wrote **nothing at all**:
    // the row was structurally impossible, which is why ADR-0327 had to put the page on the
    // incident's timeline instead and why "it cannot be recorded" was stated as a constraint in
    // four places rather than fixed in one.
    //
    // There is **no foreign key**, and the line that used to sit here said the opposite. It read
    // "the foreign key stays: a NULL satisfies it" — written when ADR-0331 made the column nullable
    // and left standing when ADR-0335 removed `TENANT_FK` from every table in the deletion path, so
    // for two increments the comment directly above the column contradicted the comment on it.
    // The removal is the load-bearing fact: the cascade destroyed the record of the deletion.
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "actor", type: "JSONB", notNull: true },
    { name: "operation", type: "TEXT", notNull: true },
    { name: "entity", type: "TEXT", notNull: true },
    { name: "entity_id", type: "TEXT" },
    { name: "before", type: "JSONB" },
    { name: "after", type: "JSONB" },
    { name: "diff", type: "JSONB" },
    { name: "reason", type: "TEXT" },
    { name: "e_signature", type: "JSONB" },
    { name: "rego_decision_trace", type: "TEXT" },
    // Where this row is anchored in the tenant's forensic chain. Nullable because a
    // deployment with no signing key configured has no chain to anchor into, and because
    // rows written before anchoring existed have none — an unanchored row is reported as
    // such by verification rather than silently treated as intact.
    { name: "chain_sequence_number", type: "BIGINT" },
    { name: "chain_entry_hash", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_audit_tenant_occurred_at", columns: ["tenant_id", "occurred_at"] },
    {
      name: "idx_audit_tenant_entity_occurred_at",
      columns: ["tenant_id", "entity", "occurred_at"],
    },
    { name: "idx_audit_actor", columns: ["actor"], kind: "gin" },
    { name: "idx_audit_tenant_chain_sequence", columns: ["tenant_id", "chain_sequence_number"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "audit_log_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        // The platform's own integrity checker reads every tenant's entries, and a verdict route
        // answers for a tenant the caller is not. Both are reads, so the elevation is scoped to
        // SELECT rather than left at the `ALL` default: splitting it off is what stops the same
        // flag also satisfying an INSERT's WITH CHECK and letting an elevated session forge an
        // entry into another tenant's chain. The flag is `app.platform_audit`, shared with
        // `meta.audit_integrity_verdicts` — reading the chain and reading the verdict about it are
        // one privilege.
        name: "audit_log_platform_audit_read",
        command: "SELECT",
        using: "current_setting('app.platform_audit', true) = 'on'",
      },
      {
        // The only route to a platform-scope row, and every part of it is load-bearing.
        //
        // **Its own GUC**, because `app.platform_audit` above is the cross-tenant *read* grant:
        // reusing it would let a reader of the trail forge an entry claiming a page was delivered.
        // That is precisely the failure ADR-0313 split one policy into two to prevent, arriving
        // from the other direction — and the population that holds the read grant is the one whose
        // own conduct these rows record.
        //
        // **`INSERT`-scoped**, because an INSERT policy carries only `WITH CHECK` and so is
        // structurally incapable of serving as an `UPDATE`'s or `DELETE`'s `USING`. The table stays
        // append-only at the policy as well as in `PostgresAuditEmitter`.
        //
        // **`tenant_id IS NULL` inside the check**, so holding this elevation buys no access to any
        // *tenant's* chain: the isolation policy remains the only route to a tenant row and it
        // still demands that tenant's context. All eight directions were verified live as a
        // non-owner role, including the two that matter most — a read elevation cannot insert, and
        // this write elevation cannot reach a tenant.
        name: "audit_log_platform_audit_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_audit_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("audit_log"),
    ],
  },
};

export const META_COMPLIANCE_ATTESTATIONS: TableDefinition = {
  schema: "meta",
  name: "compliance_attestations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "pack_id", type: "TEXT", notNull: true },
    { name: "pack_version", type: "TEXT", notNull: true },
    { name: "attestation_id", type: "TEXT", notNull: true },
    { name: "attester_user_id", type: "UUID", notNull: true, references: USER_FK },
    { name: "attested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "statement_hash", type: "TEXT", notNull: true },
    { name: "ip", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "compliance_attestations_unique_key",
      columns: ["tenant_id", "pack_id", "pack_version", "attestation_id"],
    },
  ],
  indexes: [
    { name: "idx_compliance_attestations_tenant", columns: ["tenant_id"] },
    { name: "idx_compliance_attestations_attester", columns: ["attester_user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "compliance_attestations_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      retainedRecordNoTenantDelete("compliance_attestations"),
    ],
  },
};

export const META_INTEGRATION_CALLS: TableDefinition = {
  schema: "meta",
  name: "integration_calls",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "integration_id", type: "TEXT", notNull: true },
    { name: "operation", type: "TEXT", notNull: true },
    {
      name: "direction",
      type: "TEXT",
      notNull: true,
      check: "direction IN ('inbound', 'outbound')",
    },
    { name: "idempotency_key", type: "TEXT" },
    { name: "request", type: "JSONB" },
    { name: "response", type: "JSONB" },
    {
      name: "latency_ms",
      type: "INTEGER",
      notNull: true,
      check: "latency_ms >= 0",
    },
    {
      name: "retries",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "retries >= 0",
    },
    { name: "ok", type: "BOOLEAN", notNull: true },
    { name: "error_message", type: "TEXT" },
    {
      name: "data_class",
      type: "TEXT",
      check:
        "data_class IN ('public', 'internal', 'commercial_sensitive', 'pii', 'phi', 'regulated')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "integration_calls_idempotency_key",
      columns: ["tenant_id", "integration_id", "operation", "idempotency_key"],
    },
  ],
  indexes: [
    {
      name: "idx_integration_calls_tenant_occurred_at",
      columns: ["tenant_id", "occurred_at"],
    },
    {
      name: "idx_integration_calls_integration",
      columns: ["tenant_id", "integration_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "integration_calls_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_AI_PROVIDER_CALLS: TableDefinition = {
  schema: "meta",
  name: "ai_provider_calls",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "session_id", type: "TEXT" },
    { name: "task_kind", type: "TEXT", notNull: true },
    { name: "provider_id", type: "TEXT", notNull: true },
    { name: "model_id", type: "TEXT", notNull: true },
    {
      name: "input_tokens",
      type: "INTEGER",
      notNull: true,
      check: "input_tokens >= 0",
    },
    {
      name: "output_tokens",
      type: "INTEGER",
      notNull: true,
      check: "output_tokens >= 0",
    },
    { name: "cached_input_tokens", type: "INTEGER", check: "cached_input_tokens >= 0" },
    {
      name: "cost_usd",
      type: "NUMERIC(12, 6)",
      notNull: true,
      check: "cost_usd >= 0",
    },
    {
      name: "latency_ms",
      type: "INTEGER",
      notNull: true,
      check: "latency_ms >= 0",
    },
    { name: "ok", type: "BOOLEAN", notNull: true },
    { name: "error_message", type: "TEXT" },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_ai_provider_calls_tenant_occurred_at",
      columns: ["tenant_id", "occurred_at"],
    },
    {
      name: "idx_ai_provider_calls_provider_occurred_at",
      columns: ["provider_id", "occurred_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "ai_provider_calls_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_SCHEMA_NAME = "meta";

export const META_JOB_RUNS: TableDefinition = {
  schema: "meta",
  name: "job_runs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "job_id", type: "TEXT", notNull: true },
    {
      name: "job_kind",
      type: "TEXT",
      notNull: true,
      check: "job_kind IN ('event', 'scheduled', 'delayed', 'userInvoked', 'workflow', 'cdc')",
    },
    { name: "run_id", type: "UUID", notNull: true },
    { name: "trigger", type: "JSONB", notNull: true },
    // `due_at` is the queue's visibility column (ADR-0611): the instant a run becomes claimable. The
    // enqueuer writes the cron tick, `now` or `now + delay`, `claimDueJobs` filters `due_at <= now`
    // and orders by it, and a retry pushes it forward to `now + backoff`. Until ADR-0611 this meaning
    // was carried by `started_at` under a name that said otherwise (ADR-0355). `backfillFrom` is how a
    // populated table gets it: every existing row takes its old `started_at`, which is exactly the due
    // instant that column held, rather than the moment the migration ran.
    {
      name: "due_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      backfillFrom: "started_at",
    },
    // When the latest attempt's handler began, stamped by `executeJobRun` immediately before it calls
    // the handler; NULL for a run no handler has begun. A row written before ADR-0611 still holds its
    // due instant here, because nothing records when those handlers began.
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "duration_ms", type: "INTEGER", check: "duration_ms IS NULL OR duration_ms >= 0" },
    {
      name: "attempts",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "attempts >= 1",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('pending', 'running', 'completed', 'failed', 'dead-lettered', 'cancelled')",
    },
    { name: "input_redacted", type: "JSONB" },
    { name: "output_redacted", type: "JSONB" },
    {
      name: "input_data_class",
      type: "TEXT",
      notNull: true,
      check:
        "input_data_class IN ('public', 'internal', 'commercial_sensitive', 'pii', 'phi', 'regulated')",
    },
    {
      name: "output_data_class",
      type: "TEXT",
      notNull: true,
      check:
        "output_data_class IN ('public', 'internal', 'commercial_sensitive', 'pii', 'phi', 'regulated')",
    },
    { name: "error", type: "JSONB" },
    { name: "claimed_by", type: "TEXT" },
    { name: "claim_expires_at", type: "TIMESTAMPTZ" },
    // When the run was last claimed (ADR-0554): the start a job's `rateLimit` counts. Not
    // `started_at`, which is the visibility column (above), and not `claim_expires_at`, which a lease
    // renewal moves. Nullable with no default, because a row written before the column was never
    // claimed by a claim that stamped it, and a default would date a start nobody made.
    { name: "claimed_at", type: "TIMESTAMPTZ" },
    // `cancel_requested_at` *is* the cancellation: it outlives the process that asked, it is what the
    // claim predicate excludes on so a cancelled run is never handed to a worker, and it is what the
    // finalize fail-closes against so a worker may only cancel what someone durably requested.
    { name: "cancel_requested_at", type: "TIMESTAMPTZ" },
    // TEXT, not a UUID FK to meta.users: a scheduler cancelling a run is not a user. The fourth
    // instance of the same finding (ADR-0289, ADR-0302) — a column narrower than what writes it.
    { name: "cancel_requested_by", type: "TEXT" },
    { name: "cancel_reason", type: "TEXT" },
    {
      // Which guarantee was actually met, on the row, so the promise is readable from the data rather
      // than inferred from logs. `cooperative_abort` is the only one that implies a handler had begun.
      name: "cancelled_at_checkpoint",
      type: "TEXT",
      check:
        "cancelled_at_checkpoint IS NULL OR cancelled_at_checkpoint IN ('before_claim', 'before_handler', 'cooperative_abort', 'lease_reaped')",
    },
    {
      // The W3C `traceparent` of the request or background pass that enqueued this run (ADR-0640), so
      // the run's execution continues that trace. Version 00 only, as this binary writes it; NULL when
      // enqueued outside a trace, and on every row written before the column existed.
      name: "origin_traceparent",
      type: "TEXT",
      check: "origin_traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$'",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "job_runs_run_id_key", columns: ["tenant_id", "run_id"] }],
  indexes: [
    { name: "idx_job_runs_tenant_started_at", columns: ["tenant_id", "started_at"] },
    // Backs the retention sweep, which ages and orders runs by when they were due (ADR-0611).
    { name: "idx_job_runs_tenant_due_at", columns: ["tenant_id", "job_id", "due_at"] },
    { name: "idx_job_runs_job_id", columns: ["tenant_id", "job_id"] },
    { name: "idx_job_runs_status", columns: ["tenant_id", "status"] },
    // The claim's reading: pending runs by due instant. The name is kept, so an existing deployment
    // gets the definition replaced in place rather than a second index beside the old one.
    { name: "idx_job_runs_due", columns: ["status", "due_at"] },
    {
      // Backs the rate-limit count in the claim (ADR-0554): starts of one job for one company in a
      // window. Partial, because a never-claimed row cannot be a start.
      name: "idx_job_runs_claimed_at",
      columns: ["tenant_id", "job_id", "claimed_at"],
      where: "claimed_at IS NOT NULL",
    },
    {
      // Backs the reaper, which sweeps on every claim poll. Partial, because the rows it wants are a
      // vanishing fraction of the table.
      name: "idx_job_runs_cancel_requested",
      columns: ["status"],
      where: "cancel_requested_at IS NOT NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "job_runs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_DEAD_LETTER_JOBS: TableDefinition = {
  schema: "meta",
  name: "dead_letter_jobs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "job_id", type: "TEXT", notNull: true },
    { name: "run_id", type: "UUID", notNull: true },
    { name: "dead_lettered_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "reason",
      type: "TEXT",
      notNull: true,
      check: "reason IN ('max-retries-exceeded', 'permanent-error', 'cancelled', 'timeout')",
    },
    {
      name: "attempt_count",
      type: "INTEGER",
      notNull: true,
      check: "attempt_count >= 1",
    },
    { name: "final_error", type: "JSONB", notNull: true },
    { name: "input_redacted", type: "JSONB" },
    {
      name: "reprocessable",
      type: "BOOLEAN",
      notNull: true,
      default: "true",
    },
    { name: "reprocessed_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "dead_letter_jobs_run_id_key", columns: ["tenant_id", "run_id"] }],
  indexes: [
    {
      name: "idx_dead_letter_jobs_tenant_dead_lettered_at",
      columns: ["tenant_id", "dead_lettered_at"],
    },
    { name: "idx_dead_letter_jobs_job_id", columns: ["tenant_id", "job_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "dead_letter_jobs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_JOB_COSTS: TableDefinition = {
  schema: "meta",
  name: "job_costs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "job_id", type: "TEXT", notNull: true },
    { name: "run_id", type: "UUID", notNull: true },
    {
      name: "estimated_cost_usd",
      type: "NUMERIC(12, 6)",
      notNull: true,
      check: "estimated_cost_usd >= 0",
    },
    {
      name: "cost_basis",
      type: "TEXT",
      notNull: true,
      check:
        "cost_basis IN ('inngest-execution', 'inngest-step', 'external-api', 'compute-seconds', 'storage')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_job_costs_tenant_occurred_at", columns: ["tenant_id", "occurred_at"] },
    { name: "idx_job_costs_job_id", columns: ["tenant_id", "job_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "job_costs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_FILES: TableDefinition = {
  schema: "meta",
  name: "files",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "storage_key", type: "TEXT", notNull: true },
    { name: "filename", type: "TEXT", notNull: true },
    { name: "mime_type", type: "TEXT", notNull: true },
    { name: "size_bytes", type: "BIGINT", notNull: true, check: "size_bytes >= 0" },
    // Nullable since ADR-0487: an uploader may declare no checksum, and then only the size was
    // verified. A NULL here is that fact; a fabricated digest would claim a verification.
    {
      name: "checksum_sha256",
      type: "CHAR(64)",
      check: "checksum_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('uploading', 'scanning', 'available', 'quarantined', 'archived', 'deleting')",
    },
    // TEXT and unreferenced (ADR-0487, ADR-0335's rule): who uploaded a file is a record of the
    // past, and a `meta.users` reference would make an uploader undeletable for having uploaded —
    // and would refuse every upload by an api-key service account, whose id names no user row.
    { name: "uploaded_by", type: "TEXT", notNull: true, check: uuidShapeCheck("uploaded_by") },
    { name: "uploaded_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "scanned_at", type: "TIMESTAMPTZ" },
    {
      name: "ocr_status",
      type: "TEXT",
      check: "ocr_status IS NULL OR ocr_status IN ('pending', 'done', 'skipped', 'failed')",
    },
    { name: "ocr_text_key", type: "TEXT" },
    {
      name: "embedding_status",
      type: "TEXT",
      check:
        "embedding_status IS NULL OR embedding_status IN ('pending', 'done', 'skipped', 'failed')",
    },
    // Nullable since ADR-0487: null is "the manifest declares no file type, so no retention class".
    { name: "retention_class", type: "TEXT" },
    { name: "archive_after", type: "TIMESTAMPTZ" },
    { name: "delete_after", type: "TIMESTAMPTZ" },
    {
      name: "data_class",
      type: "TEXT",
      notNull: true,
      check:
        "data_class IN ('public', 'internal', 'commercial_sensitive', 'pii', 'phi', 'regulated')",
    },
    { name: "file_type_id", type: "TEXT" },
    { name: "region", type: "TEXT", notNull: true },
    // The entity and `file` field the upload is for (ADR-0487): the grants that authorise the
    // upload and the download are that field's, and a record of another entity may not reference it.
    {
      name: "owner_entity",
      type: "TEXT",
      notNull: true,
      check: "char_length(owner_entity) >= 1",
    },
    {
      name: "owner_field",
      type: "TEXT",
      notNull: true,
      check: "char_length(owner_field) >= 1",
    },
    { name: "metadata", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "files_storage_key", columns: ["tenant_id", "storage_key"] }],
  indexes: [
    { name: "idx_files_tenant_uploaded_at", columns: ["tenant_id", "uploaded_at"] },
    { name: "idx_files_status", columns: ["tenant_id", "status"] },
    { name: "idx_files_file_type", columns: ["tenant_id", "file_type_id"] },
    { name: "idx_files_uploaded_by", columns: ["uploaded_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "files_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_REGIONS: TableDefinition = {
  schema: "meta",
  name: "regions",
  columns: [
    {
      name: "region",
      type: "TEXT",
      notNull: true,
      check:
        "region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "cloud_provider", type: "TEXT", notNull: true },
    { name: "cloud_provider_region", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('planned', 'dr_replica', 'active', 'deprecated')",
    },
    {
      name: "year_available",
      type: "INTEGER",
      notNull: true,
      check: "year_available >= 2024 AND year_available <= 2100",
    },
    { name: "dr_replica_of", type: "TEXT" },
    { name: "dr_replica_in", type: "TEXT" },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["region"],
  indexes: [{ name: "idx_regions_status", columns: ["status"] }],
};

export const META_TENANT_STORAGE_USAGE: TableDefinition = {
  schema: "meta",
  name: "tenant_storage_usage",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "measured_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "total_bytes", type: "BIGINT", notNull: true, check: "total_bytes >= 0" },
    {
      name: "hot_bytes",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "hot_bytes >= 0",
    },
    {
      name: "archive_bytes",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "archive_bytes >= 0",
    },
    {
      name: "cold_bytes",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "cold_bytes >= 0",
    },
    { name: "file_count", type: "BIGINT", notNull: true, check: "file_count >= 0" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_tenant_storage_usage_tenant_measured",
      columns: ["tenant_id", "measured_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_storage_usage_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_REPORT_RUNS: TableDefinition = {
  schema: "meta",
  name: "report_runs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "report_id", type: "TEXT", notNull: true },
    { name: "run_id", type: "UUID", notNull: true },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "duration_ms", type: "INTEGER", check: "duration_ms IS NULL OR duration_ms >= 0" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('running', 'completed', 'failed', 'throttled', 'cancelled')",
    },
    {
      name: "trigger",
      type: "TEXT",
      notNull: true,
      check: "trigger IN ('user_invoked', 'scheduled', 'dashboard_refresh', 'ai_architect', 'api')",
    },
    { name: "invoked_by", type: "UUID", references: USER_FK },
    {
      name: "engine",
      type: "TEXT",
      notNull: true,
      check: "engine IN ('postgres', 'clickhouse')",
    },
    { name: "parameters_redacted", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "row_count", type: "INTEGER", check: "row_count IS NULL OR row_count >= 0" },
    { name: "cache_hit", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "error", type: "JSONB" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "report_runs_run_id_key", columns: ["tenant_id", "run_id"] }],
  indexes: [
    { name: "idx_report_runs_tenant_started", columns: ["tenant_id", "started_at"] },
    { name: "idx_report_runs_report_id", columns: ["tenant_id", "report_id"] },
    { name: "idx_report_runs_status", columns: ["tenant_id", "status"] },
    { name: "idx_report_runs_invoked_by", columns: ["invoked_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "report_runs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_SCHEDULED_EXPORTS: TableDefinition = {
  schema: "meta",
  name: "scheduled_exports",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "report_id", type: "TEXT", notNull: true },
    { name: "cron", type: "TEXT", notNull: true },
    { name: "timezone", type: "TEXT", notNull: true, default: "'UTC'" },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "last_run_at", type: "TIMESTAMPTZ" },
    { name: "next_run_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "last_status",
      type: "TEXT",
      check:
        "last_status IS NULL OR last_status IN ('pending', 'running', 'succeeded', 'failed', 'skipped_empty')",
    },
    {
      name: "consecutive_failures",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "consecutive_failures >= 0",
    },
    { name: "last_delivery_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "scheduled_exports_report_key", columns: ["tenant_id", "report_id"] },
  ],
  indexes: [
    { name: "idx_scheduled_exports_next_run", columns: ["next_run_at"] },
    { name: "idx_scheduled_exports_tenant", columns: ["tenant_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "scheduled_exports_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_CDC_CHECKPOINTS: TableDefinition = {
  schema: "meta",
  name: "cdc_checkpoints",
  columns: [
    { name: "region", type: "TEXT", notNull: true },
    { name: "replication_slot", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('running', 'paused', 'lagging', 'broken', 'snapshot')",
    },
    { name: "last_committed_lsn", type: "TEXT", notNull: true },
    { name: "last_shipped_lsn", type: "TEXT", notNull: true },
    {
      name: "lag_bytes",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "lag_bytes >= 0",
    },
    {
      name: "lag_seconds",
      type: "NUMERIC(10, 3)",
      notNull: true,
      default: "0",
      check: "lag_seconds >= 0",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_error_message", type: "TEXT" },
  ],
  primaryKey: ["region", "replication_slot"],
  indexes: [{ name: "idx_cdc_checkpoints_status", columns: ["status"] }],
};

export const META_PLANS: TableDefinition = {
  schema: "meta",
  name: "plans",
  columns: [
    { name: "id", type: "TEXT", notNull: true },
    {
      name: "family",
      type: "TEXT",
      notNull: true,
      check: "family IN ('operate', 'govern', 'heal', 'educate', 'serve', 'build', 'partner')",
    },
    {
      name: "tier",
      type: "TEXT",
      notNull: true,
      check: "tier IN ('trial', 'base', 'professional', 'enterprise', 'non_profit')",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "currency", type: "CHAR(3)", notNull: true, check: "currency ~ '^[A-Z]{3}$'" },
    {
      name: "base_price_cents",
      type: "INTEGER",
      notNull: true,
      check: "base_price_cents >= 0",
    },
    {
      name: "billing_interval",
      type: "TEXT",
      notNull: true,
      check: "billing_interval IN ('month', 'year')",
    },
    { name: "stripe_product_id", type: "TEXT", notNull: true },
    { name: "stripe_base_price_id", type: "TEXT", notNull: true },
    { name: "included_quotas", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "metered_prices", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "available_in_regions", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "min_kernel_version", type: "TEXT", notNull: true },
    {
      name: "trial_days",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "trial_days >= 0",
    },
    { name: "deprecated", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_plans_family", columns: ["family"] },
    { name: "idx_plans_deprecated", columns: ["deprecated"] },
  ],
};

export const META_SUBSCRIPTIONS: TableDefinition = {
  schema: "meta",
  name: "subscriptions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "plan_id",
      type: "TEXT",
      notNull: true,
      references: { schema: "meta", table: "plans", column: "id", onDelete: "RESTRICT" },
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('trialing', 'active', 'past_due', 'paused', 'canceled', 'unpaid', 'incomplete')",
    },
    { name: "stripe_subscription_id", type: "TEXT" },
    { name: "stripe_customer_id", type: "TEXT", notNull: true },
    { name: "current_period_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "current_period_end", type: "TIMESTAMPTZ", notNull: true },
    { name: "trial_end", type: "TIMESTAMPTZ" },
    { name: "cancel_at_period_end", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "canceled_at", type: "TIMESTAMPTZ" },
    { name: "paused_at", type: "TIMESTAMPTZ" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "subscriptions_stripe_id_key", columns: ["stripe_subscription_id"] }],
  indexes: [
    { name: "idx_subscriptions_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_subscriptions_plan_id", columns: ["plan_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "subscriptions_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_INVOICES: TableDefinition = {
  schema: "meta",
  name: "invoices",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "subscription_id", type: "UUID", notNull: true },
    { name: "number", type: "TEXT", notNull: true },
    { name: "stripe_invoice_id", type: "TEXT" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'open', 'paid', 'uncollectible', 'void', 'refunded')",
    },
    { name: "currency", type: "CHAR(3)", notNull: true },
    { name: "subtotal_cents", type: "INTEGER", notNull: true },
    {
      name: "tax_cents",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "tax_cents >= 0",
    },
    {
      name: "discount_cents",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "discount_cents >= 0",
    },
    { name: "total_cents", type: "INTEGER", notNull: true },
    {
      name: "amount_paid_cents",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "amount_paid_cents >= 0",
    },
    {
      name: "amount_remaining_cents",
      type: "INTEGER",
      notNull: true,
      check: "amount_remaining_cents >= 0",
    },
    { name: "issued_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "due_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "paid_at", type: "TIMESTAMPTZ" },
    { name: "voided_at", type: "TIMESTAMPTZ" },
    { name: "period_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "period_end", type: "TIMESTAMPTZ", notNull: true },
    { name: "line_items", type: "JSONB", notNull: true },
    { name: "pdf_url", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "invoices_number_key", columns: ["tenant_id", "number"] },
    { name: "invoices_stripe_id_key", columns: ["stripe_invoice_id"] },
  ],
  indexes: [
    { name: "idx_invoices_tenant_issued", columns: ["tenant_id", "issued_at"] },
    { name: "idx_invoices_status", columns: ["tenant_id", "status"] },
    { name: "idx_invoices_subscription", columns: ["subscription_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "invoices_tenant_isolation", using: TENANT_ISOLATION_USING },
      // Fenced for the *other* retention reason (ADR-0401). The sixteen
      // `PLATFORM_RECORD_TABLES` fences are the platform's record of what happened to a tenant; this
      // row is unambiguously the tenant's own data, and what keeps it is Article 17(3)(b) — a
      // statutory obligation on the issuer. Both reasons forbid the same act, so both earn the same
      // arm: a tenant may not delete a tax document the platform is required to keep.
      //
      // Deliberately a restrictive arm and **not** a move into `PLATFORM_RECORD_TABLES`, which is
      // the remedy ADR-0400's open question 2 prescribes for the unfenced residue. That move would
      // drop this table out of `partitionSharedTables`' statutory group, so `statutoryRetained`
      // empties, `sharedTableRetention` answers null, and the proof degrades from
      // `erased_and_retained` to `erased` — a tombstone claiming it destroyed the one table the law
      // required it to keep. The fence leaves the partition untouched.
      retainedRecordNoTenantDelete("invoices"),
    ],
  },
};

export const META_TENANT_CREDITS: TableDefinition = {
  schema: "meta",
  name: "tenant_credits",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "amount_cents",
      type: "INTEGER",
      notNull: true,
      check: "amount_cents > 0",
    },
    {
      name: "remaining_cents",
      type: "INTEGER",
      notNull: true,
      check: "remaining_cents >= 0 AND remaining_cents <= amount_cents",
    },
    { name: "currency", type: "CHAR(3)", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('sla_credit', 'goodwill', 'promotional', 'migration_assist', 'manual_adjustment')",
    },
    { name: "reason", type: "TEXT", notNull: true },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    {
      /**
       * TEXT and unreferenced, structured rather than free text — ADR-0318's fix for
       * `tenant_tombstones.executed_by`, applied to the table ADR-0330 found carrying the same
       * defect.
       *
       * It referenced `meta.users` with `ON DELETE RESTRICT`, which makes a user undeletable
       * *because* a credit names them as its issuer. That is latent rather than live today — this
       * table has no writer, and `meta.users` has no `tenant_id` so a tenant deletion does not
       * reach it — but ADR-0330 made `meta.tenant_credits` a **statutorily retained** table, so the
       * row now deliberately outlives the deletion that would otherwise have taken it. A retention
       * that makes a person undeletable is the defect ADR-0318 removed from a proof, and keeping it
       * here would mean the obligation to retain a credit note silently became an obligation to
       * retain its issuer.
       *
       * Structured so the rule stays checkable: an `sla_credit` raised by a breach handler has no
       * human in it at all, while a `manual_adjustment` must name one — and free text would let
       * `system:slo` satisfy that. The same `user:` / `system:` / `provider:` vocabulary
       * `notification_suppressions.applied_by` uses (ADR-0302), one spelling for one idea.
       */
      name: "issued_by",
      type: "TEXT",
      notNull: true,
      check:
        "issued_by ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|system:[a-z][a-z0-9_-]{0,62}|provider:[a-z][a-z0-9_-]{0,62})$'",
    },
    { name: "issued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "applied_to_invoice_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_tenant_credits_tenant_remaining", columns: ["tenant_id", "remaining_cents"] },
    { name: "idx_tenant_credits_kind", columns: ["kind"] },
    // Kept although its reader is gone: it existed to make `ON DELETE RESTRICT` cheap on the
    // `meta.users` reference ADR-0331 removed. The same call ADR-0296 made for six others —
    // dropping it from the catalog would have it reported as undeclared on every drift check
    // until somebody dropped it from every database.
    { name: "idx_tenant_credits_issued_by", columns: ["issued_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "tenant_credits_tenant_isolation", using: TENANT_ISOLATION_USING },
      // The sharper of the pair, and the one this table's own retention comment already describes
      // as the worst outcome available: *"retaining the invoices and destroying these would leave a
      // retained record that overstates the tax charged, which is a worse outcome than keeping
      // neither."* Deleting `tenant_credits` alone is exactly that state, and until ADR-0401 a
      // tenant-context `DELETE` produced it — through this table's lone `ALL`-scope arm, whose NULL
      // `WITH CHECK` makes its `USING` the check for every command — leaving the retained invoices
      // overstating the tax under a signed `erased_and_retained` attestation that still named the
      // obligation. Nothing refused it, nothing warned, and no verdict could see it: the proof
      // commits to the *scope* composed, and the scope was correct.
      retainedRecordNoTenantDelete("tenant_credits"),
    ],
  },
};

export const META_TENANT_AI_SETTINGS: TableDefinition = {
  schema: "meta",
  name: "tenant_ai_settings",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "shared_catalog_opt_in",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "cross_tenant_pattern_learning_opt_in",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "allowed_external_providers",
      type: "JSONB",
      notNull: true,
      default: "'[\"fireworks\"]'::jsonb",
    },
    {
      name: "schema_change_approval_tier",
      type: "TEXT",
      notNull: true,
      default: "'always_human'",
      check: "schema_change_approval_tier IN ('tiered', 'always_human', 'agent_can_do_anything')",
    },
    {
      name: "per_session_token_ceiling",
      type: "INTEGER",
      notNull: true,
      default: "50000",
      check: "per_session_token_ceiling > 0",
    },
    {
      name: "per_tenant_monthly_dollar_ceiling",
      type: "INTEGER",
      notNull: true,
      default: "200",
      check: "per_tenant_monthly_dollar_ceiling > 0",
    },
    {
      name: "summarization_frequency_turns",
      type: "INTEGER",
      notNull: true,
      default: "20",
      check: "summarization_frequency_turns BETWEEN 5 AND 100",
    },
    {
      name: "diff_preview_verbose",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "support_transcript_access_granted",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_by", type: "UUID", notNull: true, references: USER_FK },
  ],
  primaryKey: ["tenant_id"],
  indexes: [{ name: "idx_tenant_ai_settings_updated_by", columns: ["updated_by"] }],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_ai_settings_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_BILLING_EVENTS: TableDefinition = {
  schema: "meta",
  name: "billing_events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('subscription_created', 'subscription_changed', 'subscription_canceled', 'subscription_paused', 'subscription_resumed', 'trial_started', 'trial_converted', 'trial_expired', 'invoice_issued', 'invoice_paid', 'invoice_failed', 'invoice_voided', 'payment_method_added', 'payment_method_removed', 'refund_issued', 'credit_applied', 'credit_issued', 'plan_changed', 'dunning_advanced', 'usage_synced')",
    },
    { name: "actor", type: "JSONB", notNull: true },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "subscription_id", type: "UUID" },
    { name: "invoice_id", type: "UUID" },
    { name: "amount_cents", type: "INTEGER" },
    { name: "currency", type: "CHAR(3)" },
    { name: "payload", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_billing_events_tenant_occurred", columns: ["tenant_id", "occurred_at"] },
    { name: "idx_billing_events_kind", columns: ["tenant_id", "kind"] },
    { name: "idx_billing_events_subscription", columns: ["subscription_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "billing_events_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_FEATURE_FLAGS: TableDefinition = {
  schema: "meta",
  name: "feature_flags",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      // The contract's own id. Without it this table could not store a `FeatureFlag` — only a
      // surrogate and a `key` — which is why every `flag_id UUID` reference elsewhere in the catalog
      // pointed at something no contract record carries (ADR-0296).
      name: "flag_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "feature_flags_flag_id_key" },
      check: "flag_id ~ '^ff_[a-z0-9]{8,32}$'",
    },
    {
      name: "key",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "feature_flags_key_key" },
      check: "key ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$'",
    },
    {
      // Seven kinds, not four. The CHECK admitted half the contract's vocabulary, so a
      // multivariate, percentage_rollout or kill_switch flag was unstorable.
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('boolean', 'string', 'number', 'json', 'multivariate', 'percentage_rollout', 'kill_switch')",
    },
    { name: "description", type: "TEXT", notNull: true },
    { name: "label", type: "TEXT", notNull: true },
    {
      // TEXT, not JSONB. The contract holds this as text it has already validated as parseable;
      // JSONB hands back Postgres's own re-serialisation — keys resorted, `1e3` become `1000` — so a
      // round trip would not return what was stored. Its sibling
      // `feature_flag_kill_switches.overridden_value_json` is TEXT for the same reason.
      //
      // Named for what it holds, matching the contract's `defaultValueJson` and its sibling
      // `killed_value_json`. It was `default_value` only because the reconciler had no concept of a
      // rename — declaring the better name would have added a second column and reported the old one
      // as undeclared without dropping it, leaving a `NOT NULL` column with no default that every
      // insert then failed on. `renamedFrom` is the mechanism that makes it safe: a guarded
      // `RENAME COLUMN` on an existing database, and nothing at all on a fresh one.
      name: "default_value_json",
      renamedFrom: "default_value",
      type: "TEXT",
      notNull: true,
    },
    { name: "killed_value_json", type: "TEXT" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'active', 'paused', 'archived')",
    },
    {
      name: "environments",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
    { name: "variants", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "risk_level",
      type: "TEXT",
      notNull: true,
      check: "risk_level IN ('low', 'medium', 'high', 'critical')",
    },
    // UUID without a `meta.users` reference, for the reason ADR-0296 measured live on
    // `armed_by_user_id`: the contract types these as plain UUIDs, and a flag created by the
    // in-product Architect or a pack installer is a well-formed UUID with no user row.
    { name: "owner_user_id", type: "UUID", notNull: true },
    { name: "owner_team", type: "TEXT", notNull: true },
    { name: "tags", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "related_deployment_id", type: "TEXT" },
    { name: "related_incident_id", type: "TEXT" },
    { name: "targeting_rule_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "requires_four_eyes_to_toggle",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "requires_incident_to_kill",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    { name: "created_by", type: "UUID", notNull: true },
    { name: "archived_by", type: "UUID" },
    { name: "archived_reason", type: "TEXT" },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    // Superseded but kept: `enabled` is subsumed by `status` and `rules` by `targeting_rule_ids`.
    // Both carry defaults so an insert that names neither still succeeds, and dropping a column is
    // what ADR-0291 refuses — so they stay declared rather than becoming permanent drift.
    // `idx_feature_flags_enabled` loses its reader the same way ADR-0296's six orphans did.
    {
      name: "rules",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "archived_at", type: "TIMESTAMPTZ" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_feature_flags_enabled", columns: ["enabled"] },
    { name: "idx_feature_flags_archived_at", columns: ["archived_at"] },
    { name: "idx_feature_flags_tenant", columns: ["tenant_id"] },
    { name: "idx_feature_flags_status", columns: ["status"] },
    { name: "idx_feature_flags_environments", columns: ["environments"], kind: "gin" },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        // `IS NULL OR …`, unlike `meta.audit_integrity_verdicts`, and the difference is the point: a
        // platform-wide flag is *meant* to be evaluated by every tenant's gateway, whereas a
        // platform-chain tamper verdict is the last thing to broadcast. Same nullable column, opposite
        // intent, so opposite policy.
        name: "feature_flags_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "feature_flags_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "feature_flags_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "feature_flags_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_DEPLOYMENTS: TableDefinition = {
  schema: "meta",
  name: "deployments",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "app_kind",
      type: "TEXT",
      notNull: true,
      // These four CHECKs were authored independently of `DeploymentRecordSchema`, which is the only
      // record this table stores, and four of its seven enum fields emitted values these constraints
      // refused (ADR-0353): `app_kind` differed on 6 of 9 members by hyphen-versus-underscore,
      // `target` was *entirely disjoint*, and `environment` and `strategy` differed by one each way.
      // So the drift was neither a subset nor a superset in any of the four, which is why no nesting
      // test could see it. They now spell what `@crossengin/deploy` declares.
      check:
        "app_kind IN ('web', 'marketing', 'docs-site', 'ops', 'cdc-shipper', 'hl7-listener', 'virus-scanner', 'gpu-inference', 'mobile-shell')",
    },
    { name: "app_id", type: "TEXT", notNull: true },
    {
      name: "environment",
      type: "TEXT",
      notNull: true,
      check: "environment IN ('local', 'preview', 'staging', 'production')",
    },
    {
      name: "region",
      type: "TEXT",
      notNull: true,
      check:
        "region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    {
      name: "target",
      type: "TEXT",
      notNull: true,
      check:
        "target IN ('vercel', 'fly_machines', 'supabase', 'cloudflare', 'typesense_cloud', 'inngest_cloud', 'clickhouse_cloud', 'ghcr', 'app_store', 'play_store')",
    },
    {
      name: "strategy",
      type: "TEXT",
      notNull: true,
      check: "strategy IN ('atomic', 'rolling', 'blue_green', 'canary')",
    },
    {
      name: "version",
      type: "TEXT",
      notNull: true,
      check: "version ~ '^v?[0-9]+\\.[0-9]+\\.[0-9]+'",
    },
    {
      name: "commit_sha",
      type: "CHAR(40)",
      notNull: true,
      check: "commit_sha ~ '^[0-9a-f]{40}$'",
    },
    { name: "artifact_ref", type: "TEXT", notNull: true },
    {
      name: "trigger",
      type: "TEXT",
      notNull: true,
      check:
        "trigger IN ('merge_to_main', 'manual_promotion', 'scheduled_release', 'rollback', 'live_update')",
    },
    { name: "triggered_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "queued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('queued', 'in_progress', 'succeeded', 'failed', 'rolled_back', 'cancelled')",
    },
    { name: "previous_version", type: "TEXT" },
    { name: "rolled_back_to_deployment_id", type: "UUID" },
    { name: "health_check_passed", type: "BOOLEAN" },
    { name: "sentry_release_id", type: "TEXT" },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_deployments_app_environment_queued",
      columns: ["app_kind", "environment", "queued_at"],
    },
    { name: "idx_deployments_status", columns: ["status"] },
    { name: "idx_deployments_commit_sha", columns: ["commit_sha"] },
    { name: "idx_deployments_triggered_by", columns: ["triggered_by"] },
  ],
};

export const META_BACKUP_RECORDS: TableDefinition = {
  schema: "meta",
  name: "backup_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "policy_id", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check: "kind IN ('full', 'incremental', 'wal_archive', 'logical_dump', 'object_snapshot')",
    },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('scheduled', 'running', 'succeeded', 'failed', 'verified', 'expired')",
    },
    { name: "size_bytes", type: "BIGINT", check: "size_bytes IS NULL OR size_bytes >= 0" },
    { name: "sha256", type: "CHAR(64)", check: "sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'" },
    {
      name: "storage_region",
      type: "TEXT",
      notNull: true,
      check:
        "storage_region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    {
      name: "copied_to_regions",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
    { name: "verified_at", type: "TIMESTAMPTZ" },
    { name: "verified_by", type: "TEXT" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "error_message", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_backup_records_policy_started", columns: ["policy_id", "started_at"] },
    { name: "idx_backup_records_status", columns: ["status"] },
    { name: "idx_backup_records_expires_at", columns: ["expires_at"] },
  ],
};

export const META_FAILOVER_RECORDS: TableDefinition = {
  schema: "meta",
  name: "failover_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "tier",
      type: "TEXT",
      notNull: true,
      check:
        "tier IN ('tier_0_mission_critical', 'tier_1_business_critical', 'tier_2_important', 'tier_3_recoverable', 'tier_4_best_effort')",
    },
    {
      name: "trigger",
      type: "TEXT",
      notNull: true,
      check:
        "trigger IN ('planned_drill', 'primary_outage', 'regional_failure', 'maintenance_window', 'manual_promotion')",
    },
    { name: "triggered_by", type: "TEXT", notNull: true },
    { name: "triggered_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "from_region",
      type: "TEXT",
      notNull: true,
      check:
        "from_region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    {
      name: "to_region",
      type: "TEXT",
      notNull: true,
      check:
        "to_region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    { name: "affected_apps", type: "JSONB", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('queued', 'in_progress', 'succeeded', 'failed', 'aborted', 'reverted')",
    },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    {
      name: "actual_rpo_seconds",
      type: "INTEGER",
      check: "actual_rpo_seconds IS NULL OR actual_rpo_seconds >= 0",
    },
    {
      name: "actual_rto_seconds",
      type: "INTEGER",
      check: "actual_rto_seconds IS NULL OR actual_rto_seconds >= 0",
    },
    { name: "reverted_at", type: "TIMESTAMPTZ" },
    { name: "reverted_to_failover_id", type: "UUID" },
    { name: "incident_ticket_id", type: "TEXT" },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_failover_records_triggered_at", columns: ["triggered_at"] },
    { name: "idx_failover_records_status", columns: ["status"] },
    { name: "idx_failover_records_from_to", columns: ["from_region", "to_region"] },
  ],
};

export const META_DR_DRILLS: TableDefinition = {
  schema: "meta",
  name: "dr_drills",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('tabletop', 'restore_test', 'failover_test', 'full_regional', 'chaos_injection')",
    },
    {
      name: "tier",
      type: "TEXT",
      notNull: true,
      check:
        "tier IN ('tier_0_mission_critical', 'tier_1_business_critical', 'tier_2_important', 'tier_3_recoverable', 'tier_4_best_effort')",
    },
    { name: "scheduled_for", type: "TIMESTAMPTZ", notNull: true },
    { name: "executed_at", type: "TIMESTAMPTZ" },
    { name: "executed_by", type: "TEXT" },
    { name: "scope_regions", type: "JSONB", notNull: true },
    { name: "scope_apps", type: "JSONB", notNull: true },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check: "outcome IN ('passed', 'passed_with_findings', 'failed', 'aborted', 'not_executed')",
    },
    {
      name: "measured_rpo_seconds",
      type: "INTEGER",
      check: "measured_rpo_seconds IS NULL OR measured_rpo_seconds >= 0",
    },
    {
      name: "measured_rto_seconds",
      type: "INTEGER",
      check: "measured_rto_seconds IS NULL OR measured_rto_seconds >= 0",
    },
    { name: "findings", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "report_url", type: "TEXT" },
    { name: "next_drill_due_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_dr_drills_kind_scheduled", columns: ["kind", "scheduled_for"] },
    { name: "idx_dr_drills_tier", columns: ["tier"] },
    { name: "idx_dr_drills_next_due", columns: ["next_drill_due_at"] },
    { name: "idx_dr_drills_outcome", columns: ["outcome"] },
  ],
};

export const META_AUTOSCALING_EVENTS: TableDefinition = {
  schema: "meta",
  name: "autoscaling_events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "policy_id", type: "TEXT", notNull: true },
    { name: "app_id", type: "TEXT", notNull: true },
    {
      name: "region",
      type: "TEXT",
      notNull: true,
      check:
        "region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    {
      name: "signal",
      type: "TEXT",
      notNull: true,
      check:
        "signal IN ('cpu_pct', 'memory_pct', 'rps', 'p99_latency_ms', 'queue_depth', 'error_rate_pct', 'concurrent_connections')",
    },
    { name: "observed_value", type: "NUMERIC(14, 4)", notNull: true },
    {
      name: "decision",
      type: "TEXT",
      notNull: true,
      check: "decision IN ('scale_up', 'scale_down', 'hold', 'throttled')",
    },
    {
      name: "reason",
      type: "TEXT",
      notNull: true,
      check:
        "reason IN ('threshold_exceeded', 'threshold_recovered', 'cooldown_active', 'min_replicas_reached', 'max_replicas_reached', 'manual_override')",
    },
    { name: "from_replicas", type: "INTEGER", notNull: true, check: "from_replicas >= 0" },
    { name: "to_replicas", type: "INTEGER", notNull: true, check: "to_replicas >= 0" },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_ms",
      type: "INTEGER",
      check: "duration_ms IS NULL OR duration_ms >= 0",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_autoscaling_app_occurred", columns: ["app_id", "occurred_at"] },
    { name: "idx_autoscaling_policy", columns: ["policy_id"] },
    { name: "idx_autoscaling_decision", columns: ["decision"] },
  ],
};

export const META_BUDGET_BREACHES: TableDefinition = {
  schema: "meta",
  name: "budget_breaches",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "route_id", type: "TEXT", notNull: true },
    {
      name: "percentile",
      type: "TEXT",
      notNull: true,
      check: "percentile IN ('p50', 'p95', 'p99')",
    },
    { name: "budget_ms", type: "NUMERIC(12, 3)", notNull: true, check: "budget_ms > 0" },
    {
      name: "observed_ms",
      type: "NUMERIC(12, 3)",
      notNull: true,
      check: "observed_ms > 0",
    },
    {
      name: "severity",
      type: "TEXT",
      notNull: true,
      check: "severity IN ('info', 'warning', 'critical')",
    },
    { name: "observed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "window_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "window_end", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "sample_count",
      type: "INTEGER",
      notNull: true,
      check: "sample_count > 0",
    },
    { name: "alert_sent", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "paged_at", type: "TIMESTAMPTZ" },
    { name: "resolved_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_budget_breaches_route_observed", columns: ["route_id", "observed_at"] },
    { name: "idx_budget_breaches_severity", columns: ["severity"] },
    { name: "idx_budget_breaches_unresolved", columns: ["resolved_at"] },
  ],
};

export const META_API_KEYS: TableDefinition = {
  schema: "meta",
  name: "api_keys",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "key_prefix",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "api_keys_prefix_key" },
      check: "key_prefix ~ '^ce_(live|test)_[A-Za-z0-9]{8}$'",
    },
    {
      name: "secret_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "secret_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "scopes", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "tags", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'revoked', 'expired')",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    { name: "last_used_at", type: "TIMESTAMPTZ" },
    { name: "revoked_at", type: "TIMESTAMPTZ" },
    { name: "revoked_by", type: "UUID", references: USER_FK },
    { name: "revoked_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_api_keys_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_api_keys_last_used", columns: ["tenant_id", "last_used_at"] },
    { name: "idx_api_keys_created_by", columns: ["created_by"] },
    { name: "idx_api_keys_revoked_by", columns: ["revoked_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "api_keys_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

// Outbound integrations (ADR-0567): one row per destination a tenant administrator registered — a
// signed webhook, a Slack incoming webhook or a Microsoft Teams workflow webhook. Declared in Phase 1
// for the sdk's webhook model and written by nothing until ADR-0567, which widened it rather than
// adding a second table: `kind` says which of the three, the signing secret (webhook) or the whole URL
// (Slack, Teams — the URL *is* the credential, anyone holding it can post into the channel) is sealed
// at rest under a per-tenant key derived from `WEBHOOK_SECRET`, and `url` holds the full URL for a
// webhook and only a display form (`https://hooks.slack.com/…`) for the other two. `created_by` is
// TEXT with no reference on ADR-0335's rule: who registered an endpoint is a record of the past, and a
// `meta.users` reference would make that person undeletable for having done it.
export const META_WEBHOOK_ENDPOINTS: TableDefinition = {
  schema: "meta",
  name: "webhook_endpoints",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "endpoint_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "webhook_endpoints_endpoint_id_key" },
      check: "endpoint_id ~ '^whk_[A-Za-z0-9]{8,32}$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      default: "'webhook'",
      check: "kind IN ('webhook', 'slack', 'teams')",
    },
    {
      // https only in production; plain http is admitted for a loopback receiver under the
      // deployment's development flag alone, which the application checks before the row is written.
      name: "url",
      type: "TEXT",
      notNull: true,
      check: "url ~ '^https?://'",
    },
    { name: "url_sealed", type: "TEXT", check: "char_length(url_sealed) >= 1" },
    { name: "events", type: "JSONB", notNull: true },
    {
      name: "signing_secret_sha256",
      type: "CHAR(64)",
      check: "signing_secret_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "secret_sealed", type: "TEXT", check: "char_length(secret_sealed) >= 1" },
    {
      name: "previous_secret_sealed",
      type: "TEXT",
      check: "char_length(previous_secret_sealed) >= 1",
    },
    { name: "previous_secret_until", type: "TIMESTAMPTZ" },
    { name: "secret_rotated_at", type: "TIMESTAMPTZ" },
    {
      name: "signing_algorithm",
      type: "TEXT",
      notNull: true,
      default: "'hmac-sha256'",
      check: "signing_algorithm = 'hmac-sha256'",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "description", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "TEXT", notNull: true, check: "char_length(created_by) >= 1" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_delivered_at", type: "TIMESTAMPTZ" },
    { name: "last_failure_at", type: "TIMESTAMPTZ" },
    {
      name: "consecutive_failures",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "consecutive_failures >= 0",
    },
    { name: "disabled_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_webhook_endpoints_tenant_enabled", columns: ["tenant_id", "enabled"] },
    { name: "idx_webhook_endpoints_consecutive_failures", columns: ["consecutive_failures"] },
    { name: "idx_webhook_endpoints_created_by", columns: ["created_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "webhook_endpoints_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

// The outbox and the delivery log in one row (ADR-0567): a row is written in the transaction of the
// write that caused the event — so a write that rolled back leaves no row — carrying the body that
// will be sent (`payload`), and the drain claims it by token and lease, signs it at each attempt
// (`signature`/`signed_at` are the last attempt's, so they are null until the first) and records
// what the receiver answered. `attempt` is the number of attempts made, so it starts at 0.
export const META_WEBHOOK_DELIVERIES: TableDefinition = {
  schema: "meta",
  name: "webhook_deliveries",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "delivery_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "webhook_deliveries_delivery_id_key" },
      check: "delivery_id ~ '^whd_[0-9a-f]{32}$'",
    },
    {
      name: "endpoint_id",
      type: "TEXT",
      notNull: true,
      check: "endpoint_id ~ '^whk_[A-Za-z0-9]{8,32}$'",
    },
    { name: "event", type: "TEXT", notNull: true, check: "char_length(event) BETWEEN 1 AND 200" },
    { name: "payload", type: "JSONB", notNull: true },
    {
      name: "payload_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "payload_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "source_entity", type: "TEXT" },
    { name: "source_id", type: "TEXT" },
    { name: "is_test", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "signature", type: "TEXT" },
    { name: "signed_at", type: "TIMESTAMPTZ" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('pending', 'delivering', 'delivered', 'retrying', 'failed', 'dropped')",
    },
    {
      name: "attempt",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "attempt >= 0",
    },
    {
      name: "max_attempts",
      type: "INTEGER",
      notNull: true,
      default: "8",
      check: "max_attempts >= 1",
    },
    { name: "claim_token", type: "TEXT" },
    { name: "claimed_until", type: "TIMESTAMPTZ" },
    { name: "response_status", type: "INTEGER" },
    {
      name: "response_body_sha256",
      type: "CHAR(64)",
      check: "response_body_sha256 IS NULL OR response_body_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "delivered_at", type: "TIMESTAMPTZ" },
    { name: "failed_at", type: "TIMESTAMPTZ" },
    { name: "failure_reason", type: "TEXT" },
    { name: "next_retry_at", type: "TIMESTAMPTZ" },
    { name: "dropped_reason", type: "TEXT" },
    {
      // The W3C `traceparent` of the request that queued this row (ADR-0632), so the work carried out
      // later can name its origin. Version 00 only, as this binary writes it; NULL when queued outside
      // a trace.
      name: "origin_traceparent",
      type: "TEXT",
      check: "origin_traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$'",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_webhook_deliveries_endpoint_signed",
      columns: ["endpoint_id", "signed_at"],
    },
    {
      name: "idx_webhook_deliveries_tenant_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_webhook_deliveries_next_retry",
      columns: ["next_retry_at"],
    },
    {
      name: "idx_webhook_deliveries_endpoint_created",
      columns: ["tenant_id", "endpoint_id", "created_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "webhook_deliveries_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_IDEMPOTENCY_RECORDS: TableDefinition = {
  schema: "meta",
  name: "idempotency_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "key",
      type: "TEXT",
      notNull: true,
      check: "key ~ '^[A-Za-z0-9_-]{8,64}$'",
    },
    { name: "method", type: "TEXT", notNull: true },
    { name: "path", type: "TEXT", notNull: true },
    {
      name: "request_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "request_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "response_status", type: "INTEGER" },
    {
      name: "response_body_sha256",
      type: "CHAR(64)",
      check: "response_body_sha256 IS NULL OR response_body_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "in_progress", type: "BOOLEAN", notNull: true, default: "true" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "idempotency_records_tenant_key", columns: ["tenant_id", "key"] }],
  indexes: [
    { name: "idx_idempotency_expires", columns: ["expires_at"] },
    {
      name: "idx_idempotency_tenant_created",
      columns: ["tenant_id", "created_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "idempotency_records_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_EXTENSION_PACKS: TableDefinition = {
  schema: "meta",
  name: "extension_packs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "pack_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "extension_packs_pack_id_key" },
      check: "pack_id ~ '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*){1,3}$'",
    },
    { name: "name", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('vertical_template', 'integration_bundle', 'ai_tool', 'ui_extension', 'workflow_pack', 'compliance_addon', 'data_connector', 'theme')",
    },
    {
      name: "author_kind",
      type: "TEXT",
      notNull: true,
      check:
        "author_kind IN ('crossengin_official', 'certified_partner', 'community', 'private_tenant')",
    },
    { name: "author_name", type: "TEXT", notNull: true },
    { name: "author_email", type: "TEXT" },
    { name: "license", type: "TEXT", notNull: true },
    { name: "homepage_url", type: "TEXT" },
    { name: "repository_url", type: "TEXT" },
    { name: "keywords", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "min_platform_version", type: "TEXT", notNull: true },
    { name: "max_platform_version", type: "TEXT" },
    {
      name: "requires_phi_access",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "handles_user_data",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "private_tenant_id",
      type: "UUID",
      references: TENANT_FK,
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_extension_packs_kind", columns: ["kind"] },
    { name: "idx_extension_packs_author_kind", columns: ["author_kind"] },
    { name: "idx_extension_packs_private_tenant", columns: ["private_tenant_id"] },
  ],
};

export const META_PACK_VERSIONS: TableDefinition = {
  schema: "meta",
  name: "pack_versions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "pack_id",
      type: "TEXT",
      notNull: true,
      check: "pack_id ~ '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*){1,3}$'",
    },
    { name: "version", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'in_review', 'published', 'deprecated', 'withdrawn')",
    },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('stable', 'beta', 'canary', 'internal')",
    },
    {
      name: "bundle_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "bundle_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "bundle_size_bytes",
      type: "BIGINT",
      notNull: true,
      check: "bundle_size_bytes > 0",
    },
    {
      name: "manifest_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "manifest_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "signature", type: "JSONB", notNull: true },
    { name: "changelog", type: "TEXT", notNull: true },
    { name: "published_at", type: "TIMESTAMPTZ" },
    { name: "published_by", type: "UUID", references: USER_FK },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "deprecated_reason", type: "TEXT" },
    { name: "withdrawn_at", type: "TIMESTAMPTZ" },
    { name: "withdrawn_reason", type: "TEXT" },
    { name: "superseded_by", type: "TEXT" },
    {
      name: "security_review_status",
      type: "TEXT",
      notNull: true,
      default: "'pending'",
      check: "security_review_status IN ('pending', 'in_progress', 'passed', 'failed', 'exempt')",
    },
    { name: "security_reviewed_at", type: "TIMESTAMPTZ" },
    { name: "security_reviewer", type: "UUID", references: USER_FK },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "pack_versions_pack_version_key", columns: ["pack_id", "version"] }],
  indexes: [
    { name: "idx_pack_versions_pack_status", columns: ["pack_id", "status"] },
    { name: "idx_pack_versions_channel", columns: ["channel"] },
    { name: "idx_pack_versions_security_review", columns: ["security_review_status"] },
    { name: "idx_pack_versions_published_by", columns: ["published_by"] },
    { name: "idx_pack_versions_security_reviewer", columns: ["security_reviewer"] },
  ],
};

export const META_PACK_INSTALLATIONS: TableDefinition = {
  schema: "meta",
  name: "pack_installations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "pack_id",
      type: "TEXT",
      notNull: true,
      check: "pack_id ~ '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*){1,3}$'",
    },
    { name: "installed_version", type: "TEXT" },
    { name: "pinned_version", type: "TEXT" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('requested', 'permission_pending', 'installing', 'installed', 'updating', 'failed', 'uninstalling', 'uninstalled')",
    },
    {
      name: "update_policy",
      type: "TEXT",
      notNull: true,
      default: "'manual'",
      check: "update_policy IN ('manual', 'patch_auto', 'minor_auto', 'track_latest')",
    },
    { name: "config", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "permission_grants", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "requested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      /**
       * TEXT and unreferenced: this records **who did a thing**, which is history and must outlive the actor (ADR-0335). `update_policy` admits `patch_auto` / `minor_auto` / `track_latest`, so an **automatic** update
       * installs with no requester at all. The same table already has `installed_by` / `uninstalled_by`
       * nullable for that reason; this one is NOT NULL and could not express it.
       */
      name: "requested_by",
      type: "TEXT",
      notNull: true,
    },
    { name: "installed_at", type: "TIMESTAMPTZ" },
    { name: "installed_by", type: "UUID", references: USER_FK },
    { name: "last_updated_at", type: "TIMESTAMPTZ" },
    { name: "uninstalled_at", type: "TIMESTAMPTZ" },
    { name: "uninstalled_by", type: "UUID", references: USER_FK },
    { name: "failure_reason", type: "TEXT" },
    { name: "isolation_sandbox", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_pack_installations_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_pack_installations_pack", columns: ["pack_id"] },
    {
      name: "idx_pack_installations_tenant_pack_active",
      columns: ["tenant_id", "pack_id", "status"],
    },
    { name: "idx_pack_installations_requested_by", columns: ["requested_by"] },
    { name: "idx_pack_installations_installed_by", columns: ["installed_by"] },
    { name: "idx_pack_installations_uninstalled_by", columns: ["uninstalled_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "pack_installations_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_PACK_REVIEWS: TableDefinition = {
  schema: "meta",
  name: "pack_reviews",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "pack_id",
      type: "TEXT",
      notNull: true,
      check: "pack_id ~ '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*){1,3}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "author_id", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "rating",
      type: "INTEGER",
      notNull: true,
      check: "rating BETWEEN 1 AND 5",
    },
    { name: "title", type: "TEXT", notNull: true },
    { name: "body", type: "TEXT", notNull: true },
    { name: "verified_install", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "submitted_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "edited_at", type: "TIMESTAMPTZ" },
    {
      name: "moderation_status",
      type: "TEXT",
      notNull: true,
      default: "'published'",
      check: "moderation_status IN ('published', 'pending', 'hidden')",
    },
    { name: "hidden_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "pack_reviews_one_per_author",
      columns: ["pack_id", "tenant_id", "author_id"],
    },
  ],
  indexes: [
    { name: "idx_pack_reviews_pack_submitted", columns: ["pack_id", "submitted_at"] },
    { name: "idx_pack_reviews_moderation", columns: ["moderation_status"] },
    { name: "idx_pack_reviews_tenant", columns: ["tenant_id"] },
    { name: "idx_pack_reviews_author", columns: ["author_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "pack_reviews_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_IMPORT_SOURCES: TableDefinition = {
  schema: "meta",
  name: "import_sources",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "source_id",
      type: "TEXT",
      notNull: true,
      check: "source_id ~ '^[a-z][a-z0-9-]*$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('csv', 'jsonl', 'json', 'excel_xlsx', 'parquet', 'salesforce', 'servicenow', 'sql_dump_postgres', 'sql_dump_mysql', 'http_api', 'hl7_v2', 'fhir_r4')",
    },
    { name: "location", type: "TEXT", notNull: true },
    { name: "auth", type: "JSONB", notNull: true },
    {
      name: "schedule",
      type: "TEXT",
      notNull: true,
      default: "'one_shot'",
      check: "schedule IN ('one_shot', 'interval', 'cron', 'webhook_driven')",
    },
    { name: "interval_seconds", type: "INTEGER" },
    { name: "cron", type: "TEXT" },
    {
      name: "sample_size",
      type: "INTEGER",
      notNull: true,
      default: "100",
      check: "sample_size BETWEEN 1 AND 10000",
    },
    { name: "primary_entity", type: "TEXT" },
    { name: "source_schema_url", type: "TEXT" },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "last_fetched_at", type: "TIMESTAMPTZ" },
    {
      name: "last_fetch_status",
      type: "TEXT",
      check: "last_fetch_status IS NULL OR last_fetch_status IN ('ok', 'error', 'rate_limited')",
    },
    { name: "last_fetch_error", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "import_sources_tenant_source_id_key", columns: ["tenant_id", "source_id"] },
  ],
  indexes: [
    { name: "idx_import_sources_tenant_enabled", columns: ["tenant_id", "enabled"] },
    { name: "idx_import_sources_kind", columns: ["kind"] },
    { name: "idx_import_sources_created_by", columns: ["created_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "import_sources_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_BACKFILL_JOBS: TableDefinition = {
  schema: "meta",
  name: "backfill_jobs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "source_id",
      type: "TEXT",
      notNull: true,
      check: "source_id ~ '^[a-z][a-z0-9-]*$'",
    },
    {
      name: "mapping_id",
      type: "TEXT",
      notNull: true,
      check: "mapping_id ~ '^[a-z][a-z0-9-]*$'",
    },
    { name: "preview_run_id", type: "UUID" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('queued', 'running', 'paused', 'completed', 'completed_with_errors', 'failed', 'cancelled')",
    },
    {
      name: "conflict_resolution",
      type: "TEXT",
      notNull: true,
      default: "'skip_duplicate'",
      check:
        "conflict_resolution IN ('skip_duplicate', 'overwrite_existing', 'fail_on_conflict', 'merge_fields')",
    },
    {
      name: "batch_size",
      type: "INTEGER",
      notNull: true,
      default: "500",
      check: "batch_size BETWEEN 1 AND 10000",
    },
    {
      name: "parallelism",
      type: "INTEGER",
      notNull: true,
      default: "4",
      check: "parallelism BETWEEN 1 AND 64",
    },
    { name: "rate_limit_rows_per_second", type: "INTEGER" },
    { name: "queued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    {
      name: "total_rows_estimate",
      type: "BIGINT",
      check: "total_rows_estimate IS NULL OR total_rows_estimate >= 0",
    },
    {
      name: "rows_processed",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "rows_processed >= 0",
    },
    {
      name: "rows_inserted",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "rows_inserted >= 0",
    },
    {
      name: "rows_updated",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "rows_updated >= 0",
    },
    {
      name: "rows_skipped",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "rows_skipped >= 0",
    },
    {
      name: "rows_failed",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "rows_failed >= 0",
    },
    { name: "last_error", type: "TEXT" },
    { name: "requested_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "cancelled_by", type: "UUID", references: USER_FK },
    { name: "cancelled_reason", type: "TEXT" },
    { name: "checkpoint_token", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_backfill_jobs_tenant_queued", columns: ["tenant_id", "queued_at"] },
    { name: "idx_backfill_jobs_status", columns: ["status"] },
    { name: "idx_backfill_jobs_source", columns: ["source_id"] },
    { name: "idx_backfill_jobs_requested_by", columns: ["requested_by"] },
    { name: "idx_backfill_jobs_cancelled_by", columns: ["cancelled_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "backfill_jobs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_BACKFILL_LEDGER: TableDefinition = {
  schema: "meta",
  name: "backfill_ledger",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "backfill_job_id", type: "UUID", notNull: true },
    {
      name: "source_row_index",
      type: "BIGINT",
      notNull: true,
      check: "source_row_index >= 0",
    },
    { name: "idempotency_key", type: "TEXT", notNull: true },
    {
      name: "source_row_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "source_row_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "target_entity", type: "TEXT", notNull: true },
    { name: "target_row_id", type: "TEXT" },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check: "outcome IN ('inserted', 'updated', 'skipped', 'failed', 'merged')",
    },
    { name: "outcome_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "error_message", type: "TEXT" },
    {
      name: "retry_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "retry_count >= 0",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "backfill_ledger_job_idempotency_key",
      columns: ["backfill_job_id", "idempotency_key"],
    },
  ],
  indexes: [
    { name: "idx_backfill_ledger_tenant_outcome", columns: ["tenant_id", "outcome"] },
    { name: "idx_backfill_ledger_job_outcome_at", columns: ["backfill_job_id", "outcome_at"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "backfill_ledger_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_ONBOARDING_RUNS: TableDefinition = {
  schema: "meta",
  name: "onboarding_runs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "path",
      type: "TEXT",
      notNull: true,
      check: "path IN ('bring_my_data', 'vertical_template', 'blank_workspace')",
    },
    {
      name: "current_stage",
      type: "TEXT",
      notNull: true,
      check:
        "current_stage IN ('workspace_setup', 'plan_selection', 'schema_design', 'user_invites', 'first_import', 'validate', 'go_live')",
    },
    { name: "stages", type: "JSONB", notNull: true },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "started_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "abandoned_at", type: "TIMESTAMPTZ" },
    { name: "abandoned_reason", type: "TEXT" },
    { name: "source_pack_id", type: "TEXT" },
    { name: "source_import_id", type: "UUID" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "onboarding_runs_one_active_per_tenant", columns: ["tenant_id"] }],
  indexes: [
    { name: "idx_onboarding_runs_current_stage", columns: ["current_stage"] },
    { name: "idx_onboarding_runs_started", columns: ["started_at"] },
    { name: "idx_onboarding_runs_started_by", columns: ["started_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "onboarding_runs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_ML_CONSENT: TableDefinition = {
  schema: "meta",
  name: "ml_consent",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "purpose",
      type: "TEXT",
      notNull: true,
      check:
        "purpose IN ('global_model_improvement', 'tenant_specific_finetune', 'shared_catalog_patterns', 'redteam_evaluation', 'benchmarking_only')",
    },
    { name: "allowed_data_classes", type: "JSONB", notNull: true },
    { name: "redact_pii", type: "BOOLEAN", notNull: true, default: "true" },
    {
      name: "minimum_k_anonymity",
      type: "INTEGER",
      notNull: true,
      default: "5",
      check: "minimum_k_anonymity BETWEEN 1 AND 1000",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('active', 'withdrawn', 'expired', 'superseded')",
    },
    { name: "granted_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "granted_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "granted_by_role", type: "TEXT", notNull: true },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    { name: "withdrawn_at", type: "TIMESTAMPTZ" },
    { name: "withdrawn_by", type: "UUID", references: USER_FK },
    { name: "withdrawn_reason", type: "TEXT" },
    { name: "superseding_consent_id", type: "UUID" },
    { name: "terms_version", type: "TEXT", notNull: true },
    {
      name: "legal_basis",
      type: "TEXT",
      notNull: true,
      check: "legal_basis IN ('consent', 'contract', 'legitimate_interest')",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ml_consent_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_ml_consent_purpose", columns: ["purpose"] },
    { name: "idx_ml_consent_granted_by", columns: ["granted_by"] },
    { name: "idx_ml_consent_withdrawn_by", columns: ["withdrawn_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "ml_consent_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_ML_DATASETS: TableDefinition = {
  schema: "meta",
  name: "ml_datasets",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "dataset_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ml_datasets_dataset_id_key" },
      check: "dataset_id ~ '^ds_[a-z0-9-]{4,40}$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "purpose",
      type: "TEXT",
      notNull: true,
      check:
        "purpose IN ('global_model_improvement', 'tenant_specific_finetune', 'shared_catalog_patterns', 'redteam_evaluation', 'benchmarking_only')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('drafting', 'frozen', 'deprecated', 'purged')",
    },
    { name: "source_consent_ids", type: "JSONB", notNull: true },
    { name: "data_classes", type: "JSONB", notNull: true },
    {
      name: "redaction_strategy",
      type: "TEXT",
      notNull: true,
      check:
        "redaction_strategy IN ('drop_row', 'mask_token', 'fake_replacement', 'differential_privacy')",
    },
    {
      name: "minimum_k_anonymity",
      type: "INTEGER",
      notNull: true,
      default: "5",
      check: "minimum_k_anonymity BETWEEN 1 AND 1000",
    },
    { name: "splits", type: "JSONB", notNull: true },
    {
      name: "total_sample_count",
      type: "BIGINT",
      notNull: true,
      check: "total_sample_count >= 1",
    },
    {
      name: "total_size_bytes",
      type: "BIGINT",
      notNull: true,
      check: "total_size_bytes >= 1",
    },
    { name: "storage_uri", type: "TEXT", notNull: true },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "frozen_at", type: "TIMESTAMPTZ" },
    { name: "frozen_by", type: "UUID", references: USER_FK },
    {
      name: "frozen_sha256",
      type: "CHAR(64)",
      check: "frozen_sha256 IS NULL OR frozen_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "deprecated_reason", type: "TEXT" },
    { name: "purged_at", type: "TIMESTAMPTZ" },
    { name: "purged_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ml_datasets_status", columns: ["status"] },
    { name: "idx_ml_datasets_purpose", columns: ["purpose"] },
    { name: "idx_ml_datasets_created_by", columns: ["created_by"] },
    { name: "idx_ml_datasets_frozen_by", columns: ["frozen_by"] },
  ],
};

export const META_ML_EVALSETS: TableDefinition = {
  schema: "meta",
  name: "ml_evalsets",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "evalset_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ml_evalsets_evalset_id_key" },
      check: "evalset_id ~ '^eval_[a-z0-9-]{4,40}$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "task_kind",
      type: "TEXT",
      notNull: true,
      check:
        "task_kind IN ('manifest_proposal', 'sql_generation', 'permission_decision', 'redaction_decision', 'summarization', 'intent_classification', 'safety_refusal', 'regression_replay')",
    },
    { name: "examples", type: "JSONB", notNull: true },
    { name: "frozen_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "frozen_by", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "frozen_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "frozen_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "required_pass_rate",
      type: "NUMERIC(4, 3)",
      notNull: true,
      check: "required_pass_rate BETWEEN 0 AND 1",
    },
    {
      name: "blocks_production_promotion",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "version", type: "TEXT", notNull: true },
    { name: "superseded_by", type: "TEXT" },
    { name: "retired_at", type: "TIMESTAMPTZ" },
    { name: "retired_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ml_evalsets_task_kind", columns: ["task_kind"] },
    { name: "idx_ml_evalsets_blocking", columns: ["blocks_production_promotion"] },
    { name: "idx_ml_evalsets_frozen_by", columns: ["frozen_by"] },
  ],
};

export const META_ML_TRAINING_RUNS: TableDefinition = {
  schema: "meta",
  name: "ml_training_runs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "run_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ml_training_runs_run_id_key" },
      check: "run_id ~ '^train_[a-z0-9]{8,32}$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('supervised_finetune', 'preference_finetune', 'embedding_train', 'lora_adapter', 'qlora_adapter', 'full_pretrain_continue')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('queued', 'preparing', 'running', 'succeeded', 'failed', 'cancelled')",
    },
    { name: "base_model_id", type: "TEXT", notNull: true },
    {
      name: "dataset_id",
      type: "TEXT",
      notNull: true,
      check: "dataset_id ~ '^ds_[a-z0-9-]{4,40}$'",
    },
    {
      name: "dataset_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "dataset_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "hyperparameters", type: "JSONB", notNull: true },
    {
      name: "estimated_cost_usd",
      type: "NUMERIC(12, 6)",
      notNull: true,
      check: "estimated_cost_usd >= 0",
    },
    {
      name: "actual_cost_usd",
      type: "NUMERIC(12, 6)",
      check: "actual_cost_usd IS NULL OR actual_cost_usd >= 0",
    },
    {
      name: "estimated_duration_minutes",
      type: "INTEGER",
      notNull: true,
      check: "estimated_duration_minutes > 0",
    },
    {
      name: "actual_duration_minutes",
      type: "INTEGER",
      check: "actual_duration_minutes IS NULL OR actual_duration_minutes >= 0",
    },
    { name: "queued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "requested_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "approved_by", type: "UUID", references: USER_FK },
    { name: "cancelled_by", type: "UUID", references: USER_FK },
    { name: "cancelled_reason", type: "TEXT" },
    { name: "failure_reason", type: "TEXT" },
    {
      name: "output_model_artifact_sha256",
      type: "CHAR(64)",
      check:
        "output_model_artifact_sha256 IS NULL OR output_model_artifact_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "output_model_storage_uri", type: "TEXT" },
    { name: "train_loss_final", type: "NUMERIC(12, 6)" },
    { name: "validation_loss_final", type: "NUMERIC(12, 6)" },
    {
      name: "tokens_consumed",
      type: "BIGINT",
      check: "tokens_consumed IS NULL OR tokens_consumed >= 0",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ml_training_runs_status", columns: ["status"] },
    { name: "idx_ml_training_runs_kind", columns: ["kind"] },
    { name: "idx_ml_training_runs_queued", columns: ["queued_at"] },
    { name: "idx_ml_training_runs_requested_by", columns: ["requested_by"] },
    { name: "idx_ml_training_runs_approved_by", columns: ["approved_by"] },
    { name: "idx_ml_training_runs_cancelled_by", columns: ["cancelled_by"] },
  ],
};

export const META_ML_EVALUATIONS: TableDefinition = {
  schema: "meta",
  name: "ml_evaluations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "eval_run_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ml_evaluations_eval_run_id_key" },
      check: "eval_run_id ~ '^evalrun_[a-z0-9]{8,32}$'",
    },
    {
      name: "evalset_id",
      type: "TEXT",
      notNull: true,
      check: "evalset_id ~ '^eval_[a-z0-9-]{4,40}$'",
    },
    {
      name: "evalset_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "evalset_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "model_id", type: "TEXT", notNull: true },
    { name: "model_version", type: "TEXT", notNull: true },
    { name: "baseline_run_id", type: "TEXT" },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    {
      name: "examples_evaluated",
      type: "INTEGER",
      notNull: true,
      check: "examples_evaluated >= 0",
    },
    {
      name: "examples_passed",
      type: "INTEGER",
      notNull: true,
      check: "examples_passed >= 0",
    },
    {
      name: "examples_failed",
      type: "INTEGER",
      notNull: true,
      check: "examples_failed >= 0",
    },
    {
      name: "examples_errored",
      type: "INTEGER",
      notNull: true,
      check: "examples_errored >= 0",
    },
    {
      name: "examples_skipped",
      type: "INTEGER",
      notNull: true,
      check: "examples_skipped >= 0",
    },
    {
      name: "pass_rate",
      type: "NUMERIC(4, 3)",
      notNull: true,
      check: "pass_rate BETWEEN 0 AND 1",
    },
    {
      name: "required_pass_rate",
      type: "NUMERIC(4, 3)",
      notNull: true,
      check: "required_pass_rate BETWEEN 0 AND 1",
    },
    {
      name: "verdict",
      type: "TEXT",
      notNull: true,
      check: "verdict IN ('passed', 'failed', 'regressed', 'improved')",
    },
    {
      name: "total_cost_usd",
      type: "NUMERIC(12, 6)",
      notNull: true,
      check: "total_cost_usd >= 0",
    },
    {
      name: "p50_latency_ms",
      type: "INTEGER",
      notNull: true,
      check: "p50_latency_ms >= 0",
    },
    {
      name: "p99_latency_ms",
      type: "INTEGER",
      notNull: true,
      check: "p99_latency_ms >= 0",
    },
    { name: "results", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "blocks_promotion", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "triggered_by", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "trigger",
      type: "TEXT",
      notNull: true,
      check: "trigger IN ('manual', 'ci_pipeline', 'training_completed', 'scheduled_regression')",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ml_evaluations_model", columns: ["model_id", "model_version"] },
    { name: "idx_ml_evaluations_evalset", columns: ["evalset_id"] },
    { name: "idx_ml_evaluations_verdict", columns: ["verdict"] },
    { name: "idx_ml_evaluations_triggered_by", columns: ["triggered_by"] },
  ],
};

export const META_ML_MODELS: TableDefinition = {
  schema: "meta",
  name: "ml_models",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "model_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ml_models_model_id_key" },
      check: "model_id ~ '^mdl_[a-z0-9-]{4,40}$'",
    },
    {
      name: "family",
      type: "TEXT",
      notNull: true,
      check:
        "family IN ('manifest_proposer', 'sql_codegen', 'permission_classifier', 'redaction_classifier', 'summarizer', 'embeddings', 'safety_filter', 'intent_classifier')",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "version", type: "TEXT", notNull: true },
    { name: "base_model_id", type: "TEXT", notNull: true },
    { name: "training_run_id", type: "TEXT" },
    {
      name: "artifact_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "artifact_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "artifact_storage_uri", type: "TEXT", notNull: true },
    {
      name: "size_bytes",
      type: "BIGINT",
      notNull: true,
      check: "size_bytes >= 1",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('draft', 'evaluating', 'approved', 'shadow', 'canary', 'production', 'deprecated', 'retired')",
    },
    { name: "card", type: "JSONB", notNull: true },
    { name: "blocking_eval_run_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "canary_traffic_percent",
      type: "INTEGER",
      check: "canary_traffic_percent IS NULL OR canary_traffic_percent BETWEEN 0 AND 100",
    },
    { name: "promoted_to_production_at", type: "TIMESTAMPTZ" },
    { name: "promoted_to_production_by", type: "UUID", references: USER_FK },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "deprecated_reason", type: "TEXT" },
    { name: "superseded_by", type: "TEXT" },
    { name: "retired_at", type: "TIMESTAMPTZ" },
    { name: "retired_reason", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "ml_models_family_version_key", columns: ["family", "version"] }],
  indexes: [
    { name: "idx_ml_models_family_status", columns: ["family", "status"] },
    { name: "idx_ml_models_status", columns: ["status"] },
    { name: "idx_ml_models_promoted_by", columns: ["promoted_to_production_by"] },
    { name: "idx_ml_models_created_by", columns: ["created_by"] },
  ],
};

export const META_COST_ATTRIBUTION: TableDefinition = {
  schema: "meta",
  name: "cost_attribution",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "period_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "period_end", type: "TIMESTAMPTZ", notNull: true },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "app_id", type: "TEXT" },
    {
      name: "region",
      type: "TEXT",
      check:
        "region IS NULL OR region IN ('eu-central', 'eu-west', 'us-east', 'us-west', 'me-uae', 'gcc-ksa', 'apac-sg', 'ap-south')",
    },
    {
      name: "environment",
      type: "TEXT",
      check:
        "environment IS NULL OR environment IN ('local', 'preview', 'staging', 'production', 'sandbox')",
    },
    {
      name: "category",
      type: "TEXT",
      notNull: true,
      check:
        "category IN ('compute_serverless', 'compute_long_running', 'compute_gpu', 'storage_hot', 'storage_archive', 'storage_cold', 'egress_bandwidth', 'ingress_bandwidth', 'database_compute', 'database_storage', 'ai_inference', 'ai_training', 'third_party_api', 'search_index', 'observability', 'support_hours', 'license_fees')",
    },
    {
      name: "allocation_method",
      type: "TEXT",
      notNull: true,
      check:
        "allocation_method IN ('direct', 'proportional_usage', 'even_split', 'flat_rate', 'estimated')",
    },
    {
      name: "currency",
      type: "CHAR(3)",
      notNull: true,
      check: "currency ~ '^[A-Z]{3}$'",
    },
    {
      name: "cost_cents",
      type: "BIGINT",
      notNull: true,
      check: "cost_cents >= 0",
    },
    {
      name: "usage_quantity",
      type: "NUMERIC(20, 6)",
      notNull: true,
      check: "usage_quantity >= 0",
    },
    { name: "usage_unit", type: "TEXT", notNull: true },
    {
      name: "provider_cost_cents",
      type: "BIGINT",
      notNull: true,
      check: "provider_cost_cents >= 0",
    },
    { name: "provider_name", type: "TEXT", notNull: true },
    { name: "source_ledger_ref", type: "TEXT", notNull: true },
    { name: "is_estimated", type: "BOOLEAN", notNull: true, default: "false" },
    {
      name: "estimated_confidence",
      type: "NUMERIC(4, 3)",
      check: "estimated_confidence IS NULL OR estimated_confidence BETWEEN 0 AND 1",
    },
    {
      name: "source_data_class",
      type: "TEXT",
      check:
        "source_data_class IS NULL OR source_data_class IN ('public', 'internal', 'commercial_sensitive', 'pii', 'phi', 'regulated')",
    },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_cost_attribution_tenant_period",
      columns: ["tenant_id", "period_start"],
    },
    { name: "idx_cost_attribution_category", columns: ["category"] },
    { name: "idx_cost_attribution_period", columns: ["period_start", "period_end"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "cost_attribution_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "cost_attribution_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "cost_attribution_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_COST_BUDGETS: TableDefinition = {
  schema: "meta",
  name: "cost_budgets",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "budget_id",
      type: "TEXT",
      notNull: true,
      check: "budget_id ~ '^[a-z][a-z0-9-]*$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "label", type: "TEXT", notNull: true },
    {
      name: "period",
      type: "TEXT",
      notNull: true,
      check: "period IN ('daily', 'weekly', 'monthly', 'quarterly', 'annual')",
    },
    {
      name: "amount_cents",
      type: "BIGINT",
      notNull: true,
      check: "amount_cents > 0",
    },
    {
      name: "currency",
      type: "CHAR(3)",
      notNull: true,
      check: "currency ~ '^[A-Z]{3}$'",
    },
    { name: "applies_to_categories", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "thresholds", type: "JSONB", notNull: true },
    {
      name: "auto_reset_at_period_end",
      type: "BOOLEAN",
      notNull: true,
      default: "true",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "cost_budgets_tenant_budget_id_key",
      columns: ["tenant_id", "budget_id"],
    },
  ],
  indexes: [
    { name: "idx_cost_budgets_tenant_enabled", columns: ["tenant_id", "enabled"] },
    { name: "idx_cost_budgets_period", columns: ["period"] },
    { name: "idx_cost_budgets_created_by", columns: ["created_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "cost_budgets_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "cost_budgets_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "cost_budgets_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "cost_budgets_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_TENANT_UNIT_ECONOMICS: TableDefinition = {
  schema: "meta",
  name: "tenant_unit_economics",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "period_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "period_end", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "currency",
      type: "CHAR(3)",
      notNull: true,
      check: "currency ~ '^[A-Z]{3}$'",
    },
    {
      name: "gross_revenue_cents",
      type: "BIGINT",
      notNull: true,
      check: "gross_revenue_cents >= 0",
    },
    {
      name: "refunds_cents",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "refunds_cents >= 0",
    },
    {
      name: "credits_applied_cents",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "credits_applied_cents >= 0",
    },
    {
      name: "net_revenue_cents",
      type: "BIGINT",
      notNull: true,
      check: "net_revenue_cents >= 0",
    },
    {
      name: "fixed_costs_cents",
      type: "BIGINT",
      notNull: true,
      check: "fixed_costs_cents >= 0",
    },
    {
      name: "variable_costs_cents",
      type: "BIGINT",
      notNull: true,
      check: "variable_costs_cents >= 0",
    },
    {
      name: "total_costs_cents",
      type: "BIGINT",
      notNull: true,
      check: "total_costs_cents >= 0",
    },
    { name: "gross_margin_cents", type: "BIGINT", notNull: true },
    {
      name: "gross_margin_percent",
      type: "NUMERIC(6, 2)",
      notNull: true,
      check: "gross_margin_percent BETWEEN -1000 AND 100",
    },
    { name: "contribution_margin_cents", type: "BIGINT", notNull: true },
    {
      name: "health",
      type: "TEXT",
      notNull: true,
      check: "health IN ('healthy', 'watch', 'thin', 'negative', 'loss_leader_approved')",
    },
    { name: "loss_leader_approved_by", type: "UUID", references: USER_FK },
    { name: "loss_leader_approved_reason", type: "TEXT" },
    {
      name: "ltv_estimate_cents",
      type: "BIGINT",
      check: "ltv_estimate_cents IS NULL OR ltv_estimate_cents >= 0",
    },
    {
      name: "cac_estimate_cents",
      type: "BIGINT",
      check: "cac_estimate_cents IS NULL OR cac_estimate_cents >= 0",
    },
    { name: "computed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "tenant_unit_economics_period_key",
      columns: ["tenant_id", "period_start", "period_end"],
    },
  ],
  indexes: [
    { name: "idx_tenant_unit_economics_health", columns: ["health"] },
    {
      name: "idx_tenant_unit_economics_tenant_period",
      columns: ["tenant_id", "period_start"],
    },
    {
      name: "idx_tenant_unit_economics_loss_leader_approved_by",
      columns: ["loss_leader_approved_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "tenant_unit_economics_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_CHARGEBACK_STATEMENTS: TableDefinition = {
  schema: "meta",
  name: "chargeback_statements",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "period_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "period_end", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "currency",
      type: "CHAR(3)",
      notNull: true,
      check: "currency ~ '^[A-Z]{3}$'",
    },
    {
      name: "total_amount_cents",
      type: "BIGINT",
      notNull: true,
      check: "total_amount_cents >= 0",
    },
    { name: "lines", type: "JSONB", notNull: true },
    { name: "generated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "generated_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "approved_at", type: "TIMESTAMPTZ" },
    { name: "approved_by", type: "UUID", references: USER_FK },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'pending_approval', 'approved', 'posted', 'voided')",
    },
    { name: "voided_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_chargeback_period", columns: ["period_start", "period_end"] },
    { name: "idx_chargeback_status", columns: ["status"] },
    { name: "idx_chargeback_generated_by", columns: ["generated_by"] },
    { name: "idx_chargeback_approved_by", columns: ["approved_by"] },
  ],
};

export const META_TENANT_LIFECYCLE_EVENTS: TableDefinition = {
  schema: "meta",
  name: "tenant_lifecycle_events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "action",
      type: "TEXT",
      notNull: true,
      check:
        "action IN ('activate', 'suspend', 'restore', 'archive', 'schedule_deletion', 'cancel_deletion', 'execute_deletion')",
    },
    {
      name: "from_state",
      type: "TEXT",
      notNull: true,
      check:
        // Five, not the seven ADR-0334 narrowed the enum from — this table was missed. `trial` is
        // a plan tier and `past_due` is a *subscription* status with its own transition map, so the
        // CHECK accepted two rows the contract refuses (ADR-0289's class).
        "from_state IN ('active', 'suspended', 'archived', 'pending_deletion', 'deleted')",
    },
    {
      name: "to_state",
      type: "TEXT",
      notNull: true,
      check: "to_state IN ('active', 'suspended', 'archived', 'pending_deletion', 'deleted')",
    },
    {
      name: "trigger",
      type: "TEXT",
      notNull: true,
      check:
        "trigger IN ('customer_request', 'billing_failure', 'compliance_directive', 'abuse_report', 'security_incident', 'scheduled_policy', 'platform_admin', 'support_escalation')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    /**
     * TEXT and unreferenced — the third instance of a conclusion this repo has reached twice already
     * (ADR-0318 for the tombstone's actors, ADR-0321 for `verified_by`). `USER_FK` is `ON DELETE
     * RESTRICT` into `meta.users`, which **nothing wrote**, so no event naming a human could be
     * inserted in any deployment: measured as `Key (actor_user_id)=(…) is not present in table
     * "users"` against `count(*) = 0`. And `LifecycleEvent.actorUserId` is `z.string().min(1)` free
     * text, so a non-UUID actor failed at the bind with `invalid input syntax for type uuid`.
     *
     * Because `execute_deletion` must carry four-eyes approval by contract, the one transition that
     * matters most was unwritable on both counts at once.
     */
    { name: "actor_user_id", type: "TEXT" },
    { name: "actor_system_id", type: "TEXT" },
    { name: "reason", type: "TEXT", notNull: true },
    { name: "customer_notified_at", type: "TIMESTAMPTZ" },
    {
      name: "notification_channel",
      type: "TEXT",
      notNull: true,
      default: "'email'",
      check: "notification_channel IN ('email', 'in_app', 'phone', 'none')",
    },
    {
      name: "requires_four_eyes_approval",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    // TEXT and unreferenced: see `actor_user_id`. An approver must not become undeletable
    // *because* they approved the request to delete somebody.
    { name: "approved_by_user_id", type: "TEXT" },
    { name: "approved_at", type: "TIMESTAMPTZ" },
    { name: "related_incident_id", type: "TEXT" },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_tenant_lifecycle_events_tenant_occurred",
      columns: ["tenant_id", "occurred_at"],
    },
    { name: "idx_tenant_lifecycle_events_action", columns: ["action"] },
    { name: "idx_tenant_lifecycle_events_trigger", columns: ["trigger"] },
    { name: "idx_tenant_lifecycle_events_actor", columns: ["actor_user_id"] },
    { name: "idx_tenant_lifecycle_events_approved_by", columns: ["approved_by_user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "tenant_lifecycle_events_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        // ADR-0318's argument in the table it applies to most directly: a lifecycle trail is read
        // *because* the subject no longer exists, so isolation alone served it only for the readers
        // who do not need it. Verified as a non-owner after a real deletion: the isolation-only read
        // answered **0 events** and the elevated read answered the full record.
        //
        // `SELECT`-scoped and split off rather than ORed into the isolation policy, for ADR-0313's
        // reason: on an `ALL`-scope policy the `USING` also serves as the `WITH CHECK`, so a
        // combined form would let a cross-tenant *reader* forge a transition — in the one table that
        // is the platform's only record that a tenant ever existed.
        //
        // Gated on the flag and **not** on `tenant_id IS NULL`, following
        // `meta.audit_integrity_verdicts`' read arm (ADR-0333): `tenant_id` is NOT NULL here, so a
        // null-scope arm would match no row at all.
        name: "tenant_lifecycle_events_platform_audit_read",
        command: "SELECT",
        using: "current_setting('app.platform_audit', true) = 'on'",
      },
      retainedRecordNoTenantDelete("tenant_lifecycle_events"),
    ],
  },
};

export const META_GDPR_DELETION_REQUESTS: TableDefinition = {
  schema: "meta",
  name: "gdpr_deletion_requests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    /**
     * The contract's own id, free text — `dreq_…` as this platform writes them. Separate from the
     * surrogate `id` because `TombstoneRecord.relatedDeletionRequestId` is free text too, and a
     * tombstone has to be able to name the request that caused it (ADR-0321).
     */
    {
      name: "request_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "gdpr_deletion_requests_request_id_key" },
      check: "request_id ~ '^dreq_[A-Za-z0-9_-]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "subject_identifier", type: "TEXT", notNull: true },
    {
      name: "legal_basis",
      type: "TEXT",
      notNull: true,
      check:
        "legal_basis IN ('article_17_right_to_erasure', 'article_21_objection_to_processing', 'data_subject_request', 'consent_withdrawn', 'contract_terminated', 'no_lawful_basis_remaining')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('submitted', 'verified', 'in_progress', 'completed', 'rejected', 'deferred')",
    },
    {
      name: "submitted_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("submitted_at"),
    },
    { name: "submitted_by", type: "TEXT", notNull: true },
    {
      name: "deadline_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("deadline_at"),
    },
    {
      name: "verification_method",
      type: "TEXT",
      check:
        "verification_method IS NULL OR verification_method IN ('email_link', 'phone_otp', 'in_app_re_authentication', 'government_id_check', 'in_person')",
    },
    { name: "verified_at", type: "TIMESTAMPTZ", check: instantRangeCheck("verified_at") },
    /**
     * TEXT and unreferenced, for the reason ADR-0318 gave for the tombstone's actors: a deletion
     * erases the tenant's users, and `ON DELETE RESTRICT` would have made the verifier undeletable
     * *because they verified the request to delete them*. The contract has it as free text.
     */
    { name: "verified_by", type: "TEXT", check: "char_length(verified_by) >= 1" },
    { name: "in_progress_at", type: "TIMESTAMPTZ", check: instantRangeCheck("in_progress_at") },
    { name: "completed_at", type: "TIMESTAMPTZ", check: instantRangeCheck("completed_at") },
    {
      name: "completion_sha256",
      type: "CHAR(64)",
      check: "completion_sha256 IS NULL OR completion_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "rejected_at", type: "TIMESTAMPTZ", check: instantRangeCheck("rejected_at") },
    { name: "rejected_reason", type: "TEXT", check: "char_length(rejected_reason) >= 1" },
    { name: "deferred_until", type: "TIMESTAMPTZ", check: instantRangeCheck("deferred_until") },
    { name: "deferral_reason", type: "TEXT", check: "char_length(deferral_reason) >= 1" },
    /**
     * Article 12(3)'s two-further-months extension, applied to `deadline_at` **in place**, with
     * these two as its trace. Nullable with no default: a deadline still at the commitment made on
     * submission has neither, which is every row written before this column existed, and all three
     * of the alternatives would have asserted an extension nobody granted. `deadline_at` is
     * therefore always the commitment currently in force, and these say whether it is the original —
     * which is what keeps every one of its five comparing readers correct by construction (ADR-0387).
     *
     * Not evidence that the data subject was informed. Article 12(3) obliges the controller to
     * inform them of the extension and its reasons within one month of receipt, and this platform
     * has no mail channel, so nothing here can carry that fact.
     */
    {
      name: "deadline_extended_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("deadline_extended_at"),
    },
    {
      name: "deadline_extension_reason",
      type: "TEXT",
      check: "char_length(deadline_extension_reason) >= 1",
    },
    {
      name: "retention_obligations",
      type: "JSONB",
      notNull: true,
      default: "'[\"none\"]'::jsonb",
    },
    {
      name: "retained_data_categories",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
    { name: "notes", type: "TEXT" },
    /**
     * Why the last execution attempt was refused and the request released back to `verified`
     * (ADR-0453). Nullable with no default: every stored row predates it and no attempt of theirs was
     * released, so any default would assert a refusal that never happened. `>= 1` with no upper
     * bound, matching `GdprDeletionRequestSchema.lastAttemptRefusal`'s `min(1)` (ADR-0373's rule).
     */
    {
      name: "last_attempt_refusal",
      type: "TEXT",
      check: "char_length(last_attempt_refusal) >= 1",
    },
    /**
     * The retry backoff a release writes (ADR-0458): how many attempts have been released, and the
     * earliest instant the scheduler may claim the request again. Both nullable with no default, for
     * `last_attempt_refusal`'s reason — every stored row predates them, and a default would claim a
     * release nobody made. The pair is written together; the contract refuses either alone.
     */
    {
      name: "release_count",
      type: "INTEGER",
      check: "release_count >= 1",
    },
    { name: "retry_not_before", type: "TIMESTAMPTZ", check: instantRangeCheck("retry_not_before") },
    /**
     * The tombstone that completed this request. Without it a `completed` request names no proof:
     * `completion_sha256` commits to one but a digest is not a lookup key, so the record of the
     * deletion and the record of the request for it could not be joined (ADR-0321).
     */
    {
      name: "tombstone_id",
      type: "TEXT",
      check: "tombstone_id IS NULL OR tombstone_id ~ '^tomb_[A-Za-z0-9_-]{12,40}$'",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_gdpr_deletion_tenant_status",
      columns: ["tenant_id", "status"],
    },
    /** The scheduler's claim query: find `verified` requests whose deadline is nearest. */
    {
      name: "idx_gdpr_deletion_due",
      columns: ["status", "deadline_at"],
      where: "status = 'verified'",
    },
    { name: "idx_gdpr_deletion_deadline", columns: ["deadline_at"] },
    { name: "idx_gdpr_deletion_legal_basis", columns: ["legal_basis"] },
    { name: "idx_gdpr_deletion_verified_by", columns: ["verified_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "gdpr_deletion_requests_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        // Same reasoning as the tombstone's (ADR-0318): a completed request outlives the tenant it
        // was about, so isolation alone makes it unreadable by the only people who then need it —
        // and a regulator asking "was this request honoured?" is exactly that reader. SELECT-only, so
        // the elevation cannot forge a request or mark one completed.
        name: "gdpr_deletion_requests_platform_audit_read",
        command: "SELECT",
        using: "current_setting('app.platform_audit', true) = 'on'",
      },
      retainedRecordNoTenantDelete("gdpr_deletion_requests"),
    ],
  },
};

export const META_TENANT_DATA_EXPORTS: TableDefinition = {
  schema: "meta",
  name: "tenant_data_exports",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "trigger",
      type: "TEXT",
      notNull: true,
      check:
        "trigger IN ('customer_request', 'pre_deletion_archive', 'scheduled_backup_certified', 'regulatory_subpoena', 'tenant_migration')",
    },
    { name: "requested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "requested_by", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "format",
      type: "TEXT",
      notNull: true,
      check: "format IN ('json', 'ndjson', 'csv', 'parquet', 'sql_dump')",
    },
    {
      name: "includes_pii_categories",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "includes_phi_categories",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "encryption_key_fingerprint",
      type: "CHAR(64)",
      notNull: true,
      check: "encryption_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('queued', 'running', 'ready_for_download', 'delivered', 'failed', 'expired')",
    },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "ready_at", type: "TIMESTAMPTZ" },
    { name: "delivered_at", type: "TIMESTAMPTZ" },
    { name: "failed_at", type: "TIMESTAMPTZ" },
    { name: "failure_reason", type: "TEXT" },
    {
      name: "size_bytes",
      type: "BIGINT",
      check: "size_bytes IS NULL OR size_bytes >= 0",
    },
    {
      name: "row_count",
      type: "BIGINT",
      check: "row_count IS NULL OR row_count >= 0",
    },
    {
      name: "sha256",
      type: "CHAR(64)",
      check: "sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "storage_uri", type: "TEXT" },
    { name: "download_url_expires_at", type: "TIMESTAMPTZ" },
    {
      name: "download_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "download_count >= 0",
    },
    {
      name: "max_downloads",
      type: "INTEGER",
      notNull: true,
      default: "3",
      check: "max_downloads BETWEEN 1 AND 10",
    },
    { name: "purged_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_tenant_data_exports_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_tenant_data_exports_expires", columns: ["download_url_expires_at"] },
    { name: "idx_tenant_data_exports_requested_by", columns: ["requested_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "tenant_data_exports_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

/**
 * The record that a deletion happened, which has to outlive everything it describes.
 *
 * Declared in Phase 1 and never written until ADR-0318, by which point it had drifted behind
 * `TombstoneRecordSchema` in three places — the second instance of ADR-0300's finding, and the one
 * where it mattered most:
 *
 *  - `executed_by` and `approved_by` were `UUID` referencing `meta.users`. The contract has them as
 *    free text, and the reference was self-defeating: a tenant deletion erases that tenant's users, so
 *    the tombstone would have pointed at rows it had just destroyed. `ON DELETE RESTRICT` would then
 *    have made the users undeletable *because* a tombstone named them. A `scheduled_purge` has no human
 *    executor at all.
 *  - `related_deletion_request_id` was `UUID`; the contract's ids are free text.
 *  - there was nowhere to put the attestations the scope was composed from (ADR-0317), so a stored
 *    record could not be checked against its own evidence — only against itself.
 *
 * `tenant_id` is `UUID NOT NULL` with **no** reference, and that was always right: the tenant row is
 * retired after its data is erased, and a tombstone that required it to exist could not describe a
 * completed deletion.
 */
export const META_TENANT_TOMBSTONES: TableDefinition = {
  schema: "meta",
  name: "tenant_tombstones",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "tombstone_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "tenant_tombstones_tombstone_id_key" },
      check: "tombstone_id ~ '^tomb_[A-Za-z0-9_-]{12,40}$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('tenant_deletion', 'user_deletion', 'data_subject_erasure', 'scheduled_purge', 'abandoned_export_purge')",
    },
    { name: "tenant_id", type: "UUID", notNull: true },
    { name: "subject_identifier", type: "TEXT" },
    { name: "related_deletion_request_id", type: "TEXT" },
    { name: "deleted_at", type: "TIMESTAMPTZ", notNull: true },
    // TEXT and unreferenced: see the note above. A tombstone names who acted, not a row that survives.
    { name: "executed_by", type: "TEXT", notNull: true },
    { name: "approved_by", type: "TEXT", notNull: true },
    { name: "scope", type: "JSONB", notNull: true },
    {
      name: "content_manifest_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "content_manifest_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "proof_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "proof_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "anchors", type: "JSONB", notNull: true },
    { name: "retained_reason", type: "TEXT" },
    { name: "retained_data_reference", type: "TEXT" },
    { name: "invalidation_of_prior_tombstone_id", type: "TEXT" },
    /**
     * The per-subsystem reports the scope was composed from (ADR-0317), so the claim keeps its evidence.
     *
     * **A JSON array, checked** (ADR-0373), where `JSONB NOT NULL DEFAULT '[]'` was the whole fence:
     * `'{}'`, `'null'` and `'"x"'` all stored, and every reader coerced each of them to `[]`, which
     * both consumers read as *"the record was written with no evidence"* rather than as a defect. So
     * **destroying** the evidence disarmed `tombstoneMatchesAttestations` — one of only two detectors
     * for a tampered scope, and the cheaper attack of the two, since editing an element into a lie is
     * what that function catches.
     *
     * `jsonb_typeof(...) = 'array'` and not the `jsonb_array_length(...) BETWEEN A AND B` the two
     * workflow-definition columns use, for two measured reasons: an empty array is the legitimate
     * claim here (it is this column's own default), so a length bound would have to be `>= 0`, which
     * says nothing about what it is really testing; and `jsonb_array_length` **raises** on a
     * non-array rather than violating the constraint — verified on PG 16.13, `cannot get array
     * length of a non-array` (22023) where this spelling gives a plain 23514. The element shape stays
     * the contract's: a CHECK cannot parse a `.strict()` schema with a `superRefine`, so this says
     * *is it evidence-shaped at all* and `readAttestations` says *is each element an attestation*.
     */
    {
      name: "attestations",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(attestations) = 'array'",
    },
    /**
     * Which domain tag the content manifest was hashed under (ADR-0329).
     *
     * `NOT NULL DEFAULT 'v1'` and not nullable, because the version is what a verifier *selects the
     * hash function by*: a NULL would make "which bytes does this digest commit to" unanswerable,
     * and every row written before this column existed was genuinely v1. Reading it back explicitly
     * rather than inferring it from whether `capability_declaration` is populated is the point — an
     * inference would read a declaration somebody *deleted* as an older record, a tamper that
     * covers its own tracks.
     */
    {
      name: "proof_version",
      type: "TEXT",
      notNull: true,
      default: "'v1'",
      check: "proof_version IN ('v1', 'v2', 'v3', 'v4', 'v5', 'v6')",
    },
    /**
     * The deployment's capability declaration, inside the v2 signed bytes (ADR-0329).
     *
     * Nullable, and paired with the column above by the contract rather than by a CHECK: v2 must
     * carry it and v1 must not. A cross-column CHECK would be a fourth layer, but adding one to a
     * populated table is manual (ADR-0299) and the schema refuses both mixtures already.
     */
    { name: "capability_declaration", type: "JSONB" },
    /**
     * The obligations keeping data back, inside the v3 signed bytes (ADR-0331).
     *
     * Nullable with **no default**, which is the whole decision. NULL means "this record's bytes do
     * not cover a retention claim", which is true of every v1 and v2 row; `'[]'::jsonb` is the v3
     * claim that nothing was lawfully kept. A `DEFAULT '[]'::jsonb` would make every pre-v3 row
     * read back as a signed empty claim — ADR-0328's "a default is applied to silence" — and since
     * the contract pairs the field with the version, those rows would then fail to parse at all.
     */
    { name: "retained_obligations", type: "JSONB" },
    /**
     * Where this deployment kept the tenant's own records, inside the v4 signed bytes (ADR-0351).
     *
     * Nullable with **no default**, which is `retained_obligations`' decision for a sharper reason.
     * NULL means "this record's bytes do not cover a record-storage declaration", true of every v1,
     * v2 and v3 row. There is no honest default to give the others: the shape's three models are all
     * *claims*, and `{"model":"document_rows",…}` would assert that the deployment had no typed
     * relations — precisely the assertion ADR-0350's gap made unavailable, written onto rows whose
     * digests never covered it, and then refused by the contract's version pairing anyway.
     */
    { name: "record_storage", type: "JSONB" },
    /**
     * Which tables the deletion examined and which it deliberately left, inside the v5 signed bytes
     * (ADR-0610). Nullable with no default, for `record_storage`'s reason: NULL is "this record's
     * bytes do not cover the coverage", true of every v1 to v4 row, and any default would be a claim
     * about tables nobody examined, written onto rows whose digests never covered it.
     */
    { name: "erasure_coverage", type: "JSONB" },
    /**
     * Every bucket and key prefix the object erasure examined, with each one's versioning and counts,
     * inside the v6 signed bytes (ADR-0663). Nullable with no default, for `erasure_coverage`'s
     * reason: NULL is "this record's bytes do not cover object storage", true of every v1 to v5 row.
     */
    { name: "object_storage_coverage", type: "JSONB" },
    /** The chain entry this record was anchored by, written in the same transaction (ADR-0286). */
    {
      name: "chain_entry_hash",
      type: "TEXT",
      check: "chain_entry_hash IS NULL OR chain_entry_hash ~ '^[0-9a-f]{64}$'",
    },
    { name: "chain_sequence_number", type: "INTEGER" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      kind: "check",
      name: "tenant_tombstones_four_eyes_check",
      // The third layer for one rule, as ADR-0313 did for template approval: the contract refuses it,
      // the store refuses it, and the column refuses it — because the only way a privileged act stays
      // privileged is if the check holds where the write lands.
      expression: "executed_by <> approved_by",
    },
  ],
  indexes: [
    { name: "idx_tenant_tombstones_tenant", columns: ["tenant_id"] },
    { name: "idx_tenant_tombstones_kind", columns: ["kind"] },
    { name: "idx_tenant_tombstones_deleted_at", columns: ["deleted_at"] },
    { name: "idx_tenant_tombstones_executed_by", columns: ["executed_by"] },
    { name: "idx_tenant_tombstones_approved_by", columns: ["approved_by"] },
    // The question every reconciliation pass asks: "does a tombstone name this request?" ADR-0322
    // made that the conclusive evidence a deletion committed, and ADR-0321's `related_deletion_
    // request_id` is where the answer lives — so `findForRequest` runs on every stranded request on
    // every scheduler tick, and ran as a sequential scan. Partial, because the column is NULL for
    // every tombstone the synchronous route of ADR-0320 writes and those rows can never match a
    // lookup by request id: indexing them would be pure bloat on the one table that only grows.
    {
      name: "idx_tenant_tombstones_related_request",
      columns: ["related_deletion_request_id"],
      where: "related_deletion_request_id IS NOT NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "tenant_tombstones_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        // Without this the table is unreadable by the only people who need it. A tombstone outlives
        // its tenant, so after the deletion there is no tenant session left to satisfy the isolation
        // policy — the record would exist for exactly the readers it excluded. `SELECT`-only and split
        // off for ADR-0313's reason: on an `ALL`-scope policy the `USING` also serves as the
        // `WITH CHECK`, and a read grant must not become the ability to forge a deletion receipt.
        name: "tenant_tombstones_platform_audit_read",
        command: "SELECT",
        using: "current_setting('app.platform_audit', true) = 'on'",
      },
      retainedRecordNoTenantDelete("tenant_tombstones"),
    ],
  },
};

/**
 * Declared incidents. **Platform-wide, no RLS**: one incident is one response to one event and may
 * name many tenants or none at all, so there is no single `tenant_id` to confine it by — the same
 * class as deployments and e-discovery requests.
 *
 * `year` + `sequence_number` are derived from `incident_id` under a unique constraint, so the
 * database, not a per-process counter, is what makes two incidents sharing an id impossible.
 */
export const META_INCIDENTS: TableDefinition = {
  schema: "meta",
  name: "incidents",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "incident_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "incidents_incident_id_key" },
      check: "incident_id ~ '^INC-[0-9]{4}-[0-9]{4,8}$'",
    },
    { name: "year", type: "INTEGER", notNull: true, check: "year >= 1970" },
    {
      name: "sequence_number",
      type: "INTEGER",
      notNull: true,
      check: "sequence_number >= 0",
    },
    { name: "title", type: "TEXT", notNull: true },
    {
      name: "severity",
      type: "TEXT",
      notNull: true,
      check: "severity IN ('sev1', 'sev2', 'sev3', 'sev4', 'sev5')",
    },
    {
      name: "category",
      type: "TEXT",
      notNull: true,
      check:
        "category IN ('availability', 'performance', 'data_integrity', 'security', 'compliance', 'billing', 'dependency_failure', 'human_error', 'scheduled_change_impact')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('declared', 'triaged', 'mitigating', 'mitigated', 'resolved', 'postmortem_pending', 'closed', 'cancelled')",
    },
    { name: "affected_tenant_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "affected_regions", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "publicly_visible", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "declared_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      // TEXT, not a `meta.users` foreign key. `IncidentRecord.declaredBy` is any non-empty
      // string, and every incident this platform declares automatically is declared by a
      // scheduler ("operate-server") that has no user row — a UUID FK here made the table
      // unable to store the only incidents anything actually produces.
      name: "declared_by",
      type: "TEXT",
      notNull: true,
    },
    { name: "acked_at", type: "TIMESTAMPTZ" },
    { name: "mitigated_at", type: "TIMESTAMPTZ" },
    { name: "resolved_at", type: "TIMESTAMPTZ" },
    { name: "closed_at", type: "TIMESTAMPTZ" },
    { name: "cancelled_at", type: "TIMESTAMPTZ" },
    { name: "cancelled_reason", type: "TEXT" },
    { name: "root_cause", type: "TEXT" },
    { name: "customer_impact_summary", type: "TEXT" },
    { name: "role_assignments", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "timeline", type: "JSONB", notNull: true },
    { name: "runbook_execution_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "related_deployment_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "security_incident", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "breach_data_classes", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    // ADR-0483: the same pattern the postmortem table's own business key carries, so an incident
    // cannot cite an id that table could never hold.
    { name: "postmortem_id", type: "TEXT", check: "postmortem_id ~ '^PM-[0-9]{4}-[0-9]{4,8}$'" },
    {
      // The automated signal this incident was declared for, namespaced `signal:subject`. A
      // declarer whose open-incident state is in memory asks this column, not its own map, so a
      // restart adopts the incident it already declared instead of declaring a second.
      name: "auto_declared_for",
      type: "TEXT",
    },
    // ADR-0486: `publicly_visible` is an attestation that the incident was communicated outside the
    // platform, and these three are its evidence — where (a status-page URL or a ticket key), who
    // attested it (the credential, never a request body) and when. Nullable with no default: every
    // row written before them is unattested, which is exactly what NULL says, and a default would
    // assert an attestation nobody made. The table constraint below holds the four together.
    {
      name: "external_comms_reference",
      type: "TEXT",
      check: "char_length(external_comms_reference) BETWEEN 1 AND 500",
    },
    {
      // TEXT and unreferenced, for `declared_by`'s reason: the attester is a record of a past act.
      name: "external_comms_attested_by",
      type: "TEXT",
      check: "char_length(external_comms_attested_by) >= 1",
    },
    {
      name: "external_comms_attested_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("external_comms_attested_at"),
    },
    {
      // Optimistic concurrency. Two schedulers can hold the same incident — the SLO loop and the
      // audit-integrity escalator both declare and both close out — and a lost update would
      // silently drop a transition. Every write states the revision it read.
      name: "revision",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "revision >= 1",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "incidents_year_sequence_key", columns: ["year", "sequence_number"] },
  ],
  constraints: [
    {
      // The contract's two-way rule (ADR-0486): an attestation is all three columns or none, and
      // `publicly_visible` is true exactly when one exists — so a boolean typed in with no evidence
      // and evidence on a row reading false are both refused by the database as well as by the
      // re-parse. The ordering conjunct is `IncidentRecordSchema`'s `attestedAt >= declaredAt`.
      kind: "check",
      name: "incidents_external_comms_attestation_check",
      expression:
        "(external_comms_reference IS NULL) = (external_comms_attested_by IS NULL)" +
        " AND (external_comms_reference IS NULL) = (external_comms_attested_at IS NULL)" +
        " AND publicly_visible = (external_comms_reference IS NOT NULL)" +
        " AND (external_comms_attested_at IS NULL OR external_comms_attested_at >= declared_at)",
    },
  ],
  indexes: [
    { name: "idx_incidents_severity", columns: ["severity"] },
    { name: "idx_incidents_status", columns: ["status"] },
    { name: "idx_incidents_declared_at", columns: ["declared_at"] },
    { name: "idx_incidents_security", columns: ["security_incident"] },
    { name: "idx_incidents_declared_by", columns: ["declared_by"] },
    {
      name: "idx_incidents_open",
      columns: ["declared_at"],
      where: "status NOT IN ('closed', 'cancelled')",
    },
    { name: "idx_incidents_tenants", columns: ["affected_tenant_ids"], kind: "gin" },
    {
      // Two open incidents for one signal is the duplicate this column exists to prevent, so the
      // database refuses it rather than leaving it to the declarer's care. Partial, and therefore
      // an index and not a constraint: a closed episode must be able to be declared again, and a
      // human-declared incident has no key at all.
      name: "idx_incidents_auto_declared_open",
      columns: ["auto_declared_for"],
      unique: true,
      where: "auto_declared_for IS NOT NULL AND status NOT IN ('closed', 'cancelled')",
    },
  ],
};

export const META_INCIDENT_RUNBOOK_EXECUTIONS: TableDefinition = {
  schema: "meta",
  name: "incident_runbook_executions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      // The contract's own id — no pattern, unlike `INC-`/`PM-`, because the contract puts none on
      // it. Without this the table had only a surrogate key and no way to address a record.
      name: "execution_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "incident_runbook_executions_execution_id_key" },
    },
    {
      name: "incident_id",
      type: "TEXT",
      notNull: true,
      check: "incident_id ~ '^INC-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "runbook_id",
      type: "TEXT",
      notNull: true,
      check: "runbook_id ~ '^RB-[0-9]{4}$'",
    },
    { name: "runbook_version", type: "TEXT", notNull: true },
    { name: "invoked_at", type: "TIMESTAMPTZ", notNull: true },
    {
      // TEXT, not a `meta.users` foreign key. The contract types this as any non-empty
      // string and an automated actor is a scheduler with no user row — the same defect
      // ADR-0289 found in `incidents.declared_by`, which made that table unable to store
      // the only records anything produces.
      name: "invoked_by",
      type: "TEXT",
      notNull: true,
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('queued', 'running', 'paused', 'succeeded', 'failed', 'aborted')",
    },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    { name: "steps", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "aborted_at", type: "TIMESTAMPTZ" },
    { name: "aborted_reason", type: "TEXT" },
    {
      name: "page_oncall_triggered",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    // TEXT for the same reason as `invoked_by`.
    { name: "incident_commander_approval_user_id", type: "TEXT" },
    { name: "artifact_storage_uri", type: "TEXT" },
    {
      // Optimistic concurrency. A postmortem is edited by humans over days and a runbook execution
      // by a scheduler while someone watches it, so two writers who both read the same version
      // would silently drop one's work. Every write states the revision it read.
      name: "revision",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "revision >= 1",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_incident_runbook_executions_unfinished",
      columns: ["invoked_at"],
      where: "status IN ('queued', 'running', 'paused')",
    },
    {
      name: "idx_incident_runbook_executions_incident",
      columns: ["incident_id", "invoked_at"],
    },
    { name: "idx_incident_runbook_executions_runbook", columns: ["runbook_id"] },
    { name: "idx_incident_runbook_executions_status", columns: ["status"] },
    { name: "idx_incident_runbook_executions_invoked_by", columns: ["invoked_by"] },
    {
      name: "idx_incident_runbook_executions_commander_approval",
      columns: ["incident_commander_approval_user_id"],
    },
  ],
};

export const META_INCIDENT_POSTMORTEMS: TableDefinition = {
  schema: "meta",
  name: "incident_postmortems",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "postmortem_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "incident_postmortems_postmortem_id_key" },
      check: "postmortem_id ~ '^PM-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "incident_id",
      type: "TEXT",
      notNull: true,
      check: "incident_id ~ '^INC-[0-9]{4}-[0-9]{4,8}$'",
    },
    { name: "title", type: "TEXT", notNull: true },
    {
      name: "severity",
      type: "TEXT",
      notNull: true,
      check: "severity IN ('sev1', 'sev2', 'sev3', 'sev4', 'sev5')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('drafting', 'review', 'published', 'amended')",
    },
    { name: "summary", type: "TEXT", notNull: true },
    { name: "root_cause", type: "TEXT", notNull: true },
    { name: "contributing_factors", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "detection", type: "TEXT", notNull: true },
    { name: "response", type: "TEXT", notNull: true },
    { name: "impact", type: "TEXT", notNull: true },
    { name: "what_went_well", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "what_went_wrong", type: "JSONB", notNull: true },
    { name: "lessons_learned", type: "JSONB", notNull: true },
    { name: "action_items", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "timeline_summary", type: "TEXT", notNull: true },
    {
      // TEXT, not a `meta.users` foreign key. The contract types this as any non-empty
      // string and an automated actor is a scheduler with no user row — the same defect
      // ADR-0289 found in `incidents.declared_by`, which made that table unable to store
      // the only records anything produces.
      // The inconsistency this removes is visible in the next line: `reviewers` was already a
      // JSONB array of free strings, so every reviewer was unconstrained while the author alone
      // was pinned to a user row.
      name: "author_user_id",
      type: "TEXT",
      notNull: true,
    },
    { name: "reviewers", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "published_at", type: "TIMESTAMPTZ" },
    { name: "amended_at", type: "TIMESTAMPTZ" },
    { name: "blameless_attested", type: "BOOLEAN", notNull: true, default: "true" },
    {
      name: "confidentiality_class",
      type: "TEXT",
      notNull: true,
      check:
        "confidentiality_class IN ('public', 'customer_facing', 'internal_only', 'security_restricted')",
    },
    { name: "storage_uri", type: "TEXT" },
    {
      name: "storage_sha256",
      type: "CHAR(64)",
      check: "storage_sha256 IS NULL OR storage_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      // Optimistic concurrency. A postmortem is edited by humans over days and a runbook execution
      // by a scheduler while someone watches it, so two writers who both read the same version
      // would silently drop one's work. Every write states the revision it read.
      name: "revision",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "revision >= 1",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_incident_postmortems_unpublished",
      columns: ["created_at"],
      where: "status IN ('drafting', 'review')",
    },
    { name: "idx_incident_postmortems_status", columns: ["status"] },
    { name: "idx_incident_postmortems_incident", columns: ["incident_id"] },
    { name: "idx_incident_postmortems_severity", columns: ["severity"] },
    { name: "idx_incident_postmortems_author", columns: ["author_user_id"] },
  ],
};

export const META_INCIDENT_COMMUNICATIONS: TableDefinition = {
  schema: "meta",
  name: "incident_communications",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      // The contract's own id. Without it the table had only a surrogate key, so a record could be
      // written but never looked up, updated or referred to by the id it carries.
      name: "communication_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "incident_communications_communication_id_key" },
    },
    {
      name: "incident_id",
      type: "TEXT",
      notNull: true,
      check: "incident_id ~ '^INC-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "audience",
      type: "TEXT",
      notNull: true,
      check:
        "audience IN ('status_page_public', 'affected_tenants', 'all_customers', 'internal_eng', 'internal_exec', 'regulators', 'law_enforcement')",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('investigating', 'identified', 'monitoring', 'resolved', 'postmortem_published', 'scheduled_maintenance', 'breach_notification')",
    },
    {
      name: "status_page_level",
      type: "TEXT",
      check:
        "status_page_level IS NULL OR status_page_level IN ('operational', 'degraded', 'partial_outage', 'major_outage', 'under_maintenance')",
    },
    { name: "title", type: "TEXT", notNull: true },
    { name: "body", type: "TEXT", notNull: true },
    { name: "published_at", type: "TIMESTAMPTZ", notNull: true },
    {
      // TEXT, not a `meta.users` foreign key. The contract types this as any non-empty
      // string and an automated actor is a scheduler with no user row — the same defect
      // ADR-0289 found in `incidents.declared_by`, which made that table unable to store
      // the only records anything produces.
      name: "published_by",
      type: "TEXT",
      notNull: true,
    },
    { name: "languages", type: "JSONB", notNull: true, default: "'[\"en\"]'::jsonb" },
    {
      name: "requires_legal_review",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    // TEXT for the same reason as `published_by`.
    { name: "legal_reviewed_by", type: "TEXT" },
    { name: "legal_reviewed_at", type: "TIMESTAMPTZ" },
    {
      name: "requires_executive_approval",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    // TEXT for the same reason as `published_by`.
    { name: "executive_approved_by", type: "TEXT" },
    { name: "executive_approved_at", type: "TIMESTAMPTZ" },
    { name: "delivery_channels", type: "JSONB", notNull: true },
    {
      name: "recipient_count",
      type: "INTEGER",
      notNull: true,
      check: "recipient_count >= 0",
    },
    {
      name: "bounces_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "bounces_count >= 0",
    },
    {
      // Names the communication this one replaces, by that record's *contract* id — which is the
      // `communication_id` below, not the UUID surrogate. A UUID column could not hold it, so the
      // supersede chain was unrepresentable.
      name: "supersedes_id",
      type: "TEXT",
    },
    { name: "retracted_at", type: "TIMESTAMPTZ" },
    { name: "retracted_reason", type: "TEXT" },
    { name: "breach_notification_deadline_at", type: "TIMESTAMPTZ" },
    {
      // GDPR Article 33(1): a notification later than 72 hours is accompanied by the reasons for
      // the delay. Nullable — only a late breach notification carries one — and paired with its
      // condition by `incident_communications_delay_reason_check` below.
      name: "breach_notification_delay_reason",
      type: "TEXT",
      check: "char_length(breach_notification_delay_reason) BETWEEN 1 AND 2000",
    },
    {
      // Optimistic concurrency. A postmortem is edited by humans over days and a runbook execution
      // by a scheduler while someone watches it, so two writers who both read the same version
      // would silently drop one's work. Every write states the revision it read.
      name: "revision",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "revision >= 1",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // The two cross-column rules ADR-0296 recorded as having nowhere to live: a two-column
      // comparison is not expressible as a column CHECK, so until `TableDefinition.constraints`
      // existed both were enforced only by the re-parse on read.
      kind: "check",
      name: "incident_communications_bounces_check",
      expression: "bounces_count <= recipient_count",
    },
    {
      // `IS NULL OR` is load-bearing, not defensive. `breach_notification_deadline_at` is nullable,
      // and a CHECK that evaluates to NULL is *passed* by Postgres — so without the guard this would
      // look like it worked while meaning nothing for every non-breach communication.
      kind: "check",
      name: "incident_communications_breach_window_check",
      // Widened, not dropped: a notification published after its deadline is admitted only when it
      // states why (Article 33(1)). This used to refuse a late notification outright, so the first
      // fact a regulator asks for could not be stored. The old expression implies this one, so an
      // already-applied database reconciles it as a proven widening with no manual SQL.
      expression:
        "breach_notification_deadline_at IS NULL OR published_at <= breach_notification_deadline_at OR breach_notification_delay_reason IS NOT NULL",
    },
    {
      // The other direction: a delay reason is a claim that the notification was late, so it is
      // refused on anything that was not. Unlike the widening above, no live constraint implies
      // this one, so on a populated table it is reported `constraint_widening_unproven` with its
      // SQL (measured: the planner proves the widening and not this). Empty everywhere today, since
      // the comms store has no caller.
      kind: "check",
      name: "incident_communications_delay_reason_check",
      expression:
        "breach_notification_delay_reason IS NULL OR (kind = 'breach_notification' AND breach_notification_deadline_at IS NOT NULL AND published_at > breach_notification_deadline_at)",
    },
    // ADR-0296 declared "the two cross-column rules" above as the set with nowhere to live.
    // `IncidentCommunicationSchema` has **fifteen** such clauses, and the two already here cover
    // two of them — so thirteen were enforced only by a re-parse on read, over a table whose store
    // has no caller, which is why none of them has ever been met. Each went through the same two
    // floors as `workflow_timers`' above: the contract refuses the candidate row (`safeParse`, not
    // a reading of the source), and the writer satisfies it — here by construction, since
    // `COMMS_COLUMN_NAMES` names every operand below and `commsRowValues` takes a parsed record.
    //
    // One clause is **inexpressible**: `languages` must be duplicate-free, and set distinctness
    // needs a subquery or an aggregate, which Postgres forbids in a CHECK. So the fence below is
    // the array's *shape and non-emptiness* and the distinctness stays the contract's alone.
    //
    // And one clause is deliberately **not deepened**. The `breach_window_check` above refuses a
    // notification published after its deadline, and GDPR Article 33(1) requires a late
    // notification to be reportable *with its reasons for the delay* — a field no record here
    // carries. So the register's standing item there is a *relaxation* plus a new field, and
    // nothing below makes that harder: the clauses added are the ones that make the table agree
    // with the contract, not ones that adjudicate whether the contract is right about Article 33.
    {
      // The clause whose absence was measured live: a `breach_notification` with a NULL deadline
      // was ADMITTED by the database and REFUSED by the contract — and it is exactly the input that
      // would make `isBreachNotificationTimely` answer false, which is why that predicate is
      // provably constant `true` for any row that parsed.
      kind: "check",
      name: "incident_communications_breach_deadline_check",
      expression: "kind <> 'breach_notification' OR breach_notification_deadline_at IS NOT NULL",
    },
    {
      kind: "check",
      name: "incident_communications_breach_audience_check",
      expression: "kind <> 'breach_notification' OR audience IN ('affected_tenants', 'regulators')",
    },
    {
      kind: "check",
      name: "incident_communications_breach_legal_check",
      expression: "kind <> 'breach_notification' OR requires_legal_review",
    },
    {
      // Two clauses under one name, as above: a legal review with a reviewer and no instant, or an
      // instant and no reviewer, is half a review either way.
      kind: "check",
      name: "incident_communications_legal_fields_check",
      expression:
        "NOT requires_legal_review OR (legal_reviewed_by IS NOT NULL AND legal_reviewed_at IS NOT NULL)",
    },
    {
      kind: "check",
      name: "incident_communications_exec_fields_check",
      expression:
        "NOT requires_executive_approval OR (executive_approved_by IS NOT NULL AND executive_approved_at IS NOT NULL)",
    },
    {
      // Independent of the `breach_notification` clause above and not implied by it: an
      // `investigating` communication sent to a regulator needs the review too.
      kind: "check",
      name: "incident_communications_sensitive_audience_check",
      expression: "audience NOT IN ('regulators', 'law_enforcement') OR requires_legal_review",
    },
    {
      // A **biconditional**, because the contract states it in both directions — one clause
      // requiring the level for `status_page_public` and one forbidding it everywhere else — and
      // `notification_user_quiet_hours_window_pair_check` is the precedent for saying that as one
      // equality rather than two implications. Total over NULL: `audience` is NOT NULL and the
      // right side is an `IS NOT NULL`, so neither side can evaluate to NULL and be passed.
      kind: "check",
      name: "incident_communications_status_page_pair_check",
      expression: "(audience = 'status_page_public') = (status_page_level IS NOT NULL)",
    },
    {
      kind: "check",
      name: "incident_communications_retraction_check",
      expression: "retracted_at IS NULL OR retracted_reason IS NOT NULL",
    },
    {
      // `jsonb_typeof` first and not `jsonb_array_length >= 1` alone: that function **raises**
      // `22023` on a non-array, so the bare form would turn a malformed row into an error rather
      // than a violation — ADR-0373's reason for spelling the tombstone attestations fence the same
      // way. The column defaults to `'["en"]'::jsonb`, so the shape clause is about a hand-written
      // write rather than about the default.
      kind: "check",
      name: "incident_communications_languages_array_check",
      expression: "jsonb_typeof(languages) = 'array' AND jsonb_array_length(languages) >= 1",
    },
    {
      // `deliveryChannels` is `z.array(...).min(1)` — a **per-field** refinement rather than a
      // cross-field one, and it is here because the binding index cannot reach this table at all:
      // `comms-store.ts` renders its column list from `COMMS_COLUMN_NAMES.join(", ")`, so
      // `scanColumnBindings` resolves zero bindings for `meta.incident_communications` and the
      // 158-member JSONB-with-no-CHECK class is **not derivable** for it. Found by hand, as the
      // cross-field clauses were.
      kind: "check",
      name: "incident_communications_channels_array_check",
      expression:
        "jsonb_typeof(delivery_channels) = 'array' AND jsonb_array_length(delivery_channels) >= 1",
    },
  ],
  indexes: [
    {
      name: "idx_incident_communications_incident_published",
      columns: ["incident_id", "published_at"],
    },
    { name: "idx_incident_communications_audience", columns: ["audience"] },
    { name: "idx_incident_communications_kind", columns: ["kind"] },
    { name: "idx_incident_communications_published_by", columns: ["published_by"] },
    { name: "idx_incident_communications_legal_reviewed_by", columns: ["legal_reviewed_by"] },
    { name: "idx_incident_communications_exec_approved_by", columns: ["executive_approved_by"] },
  ],
};

export const META_FORENSIC_EVIDENCE: TableDefinition = {
  schema: "meta",
  name: "forensic_evidence",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "evidence_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "forensic_evidence_evidence_id_key" },
      check: "evidence_id ~ '^EV-[0-9]{4}-[0-9]{4,8}$'",
    },
    { name: "case_id", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('log_export', 'database_snapshot', 'file_artifact', 'network_capture', 'memory_dump', 'configuration_snapshot', 'screenshot', 'video_recording', 'witness_statement', 'expert_report')",
    },
    {
      name: "sensitivity",
      type: "TEXT",
      notNull: true,
      check:
        "sensitivity IN ('public', 'internal', 'confidential', 'phi_protected', 'attorney_client_privileged', 'national_security')",
    },
    {
      name: "provenance",
      type: "TEXT",
      notNull: true,
      check:
        "provenance IN ('automated_collection', 'human_collection', 'forensic_imaging', 'subpoena_response', 'third_party_provided')",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    { name: "source_system", type: "TEXT", notNull: true },
    { name: "collected_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "collected_by", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "size_bytes",
      type: "BIGINT",
      notNull: true,
      check: "size_bytes >= 0",
    },
    {
      name: "sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "storage_uri", type: "TEXT", notNull: true },
    {
      name: "encryption_key_fingerprint",
      type: "CHAR(64)",
      notNull: true,
      check: "encryption_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    { name: "sealed_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "sealed_by", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "content_redacted_sha256",
      type: "CHAR(64)",
      check: "content_redacted_sha256 IS NULL OR content_redacted_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "related_incident_id", type: "TEXT" },
    { name: "related_tenant_id", type: "UUID" },
    { name: "retention_until", type: "TIMESTAMPTZ", notNull: true },
    { name: "legal_hold_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "destroyed_at", type: "TIMESTAMPTZ" },
    { name: "destroyed_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_forensic_evidence_case", columns: ["case_id"] },
    { name: "idx_forensic_evidence_kind", columns: ["kind"] },
    { name: "idx_forensic_evidence_retention", columns: ["retention_until"] },
    { name: "idx_forensic_evidence_related_incident", columns: ["related_incident_id"] },
    { name: "idx_forensic_evidence_collected_by", columns: ["collected_by"] },
    { name: "idx_forensic_evidence_sealed_by", columns: ["sealed_by"] },
  ],
};

export const META_CHAIN_OF_CUSTODY: TableDefinition = {
  schema: "meta",
  name: "chain_of_custody",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "custody_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "chain_of_custody_custody_id_key" },
      check: "custody_id ~ '^COC-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "evidence_id",
      type: "TEXT",
      notNull: true,
      check: "evidence_id ~ '^EV-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "action",
      type: "TEXT",
      notNull: true,
      check:
        "action IN ('collected', 'transferred', 'accessed', 'analyzed', 'duplicated', 'redacted', 'exported_for_review', 'returned', 'destroyed')",
    },
    {
      name: "purpose",
      type: "TEXT",
      notNull: true,
      check:
        "purpose IN ('incident_investigation', 'regulatory_inquiry', 'litigation_preservation', 'internal_audit', 'security_research', 'law_enforcement_request')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "from_custodian_id", type: "UUID", references: USER_FK },
    { name: "to_custodian_id", type: "UUID", notNull: true, references: USER_FK },
    { name: "witness_id", type: "UUID", references: USER_FK },
    {
      name: "expected_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "expected_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "verified_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "verified_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "seal_number", type: "TEXT" },
    { name: "location", type: "TEXT", notNull: true },
    { name: "notes", type: "TEXT" },
    { name: "signature", type: "TEXT", notNull: true },
    {
      name: "signing_key_fingerprint",
      type: "CHAR(64)",
      notNull: true,
      check: "signing_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_chain_of_custody_evidence_occurred",
      columns: ["evidence_id", "occurred_at"],
    },
    { name: "idx_chain_of_custody_action", columns: ["action"] },
    { name: "idx_chain_of_custody_from_custodian", columns: ["from_custodian_id"] },
    { name: "idx_chain_of_custody_to_custodian", columns: ["to_custodian_id"] },
    { name: "idx_chain_of_custody_witness", columns: ["witness_id"] },
  ],
};

export const META_LEGAL_HOLDS: TableDefinition = {
  schema: "meta",
  name: "legal_holds",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "hold_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "legal_holds_hold_id_key" },
      check: "hold_id ~ '^LH-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('litigation', 'regulatory_inquiry', 'internal_investigation', 'tax_audit', 'merger_acquisition_diligence', 'subpoena', 'preservation_letter')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'active', 'suspended', 'released', 'expired')",
    },
    { name: "title", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    { name: "matter_reference", type: "TEXT", notNull: true },
    { name: "legal_counsel_id", type: "UUID", notNull: true, references: USER_FK },
    { name: "scope", type: "JSONB", notNull: true },
    { name: "issued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "issued_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "activated_at", type: "TIMESTAMPTZ" },
    { name: "suspended_at", type: "TIMESTAMPTZ" },
    { name: "suspended_reason", type: "TEXT" },
    { name: "released_at", type: "TIMESTAMPTZ" },
    { name: "released_by", type: "UUID", references: USER_FK },
    { name: "released_reason", type: "TEXT" },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    {
      name: "blocks_automatic_deletion",
      type: "BOOLEAN",
      notNull: true,
      default: "true",
    },
    {
      name: "affected_custodian_count",
      type: "INTEGER",
      notNull: true,
      check: "affected_custodian_count >= 0",
    },
    {
      name: "custodian_notifications_sent",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "custodian_acknowledgement_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "custodian_acknowledgement_count >= 0",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_legal_holds_status", columns: ["status"] },
    { name: "idx_legal_holds_kind", columns: ["kind"] },
    { name: "idx_legal_holds_expires_at", columns: ["expires_at"] },
    { name: "idx_legal_holds_counsel", columns: ["legal_counsel_id"] },
    { name: "idx_legal_holds_issued_by", columns: ["issued_by"] },
    { name: "idx_legal_holds_released_by", columns: ["released_by"] },
  ],
};

export const META_EDISCOVERY_REQUESTS: TableDefinition = {
  schema: "meta",
  name: "ediscovery_requests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "ediscovery_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "ediscovery_requests_ediscovery_id_key" },
      check: "ediscovery_id ~ '^ED-[0-9]{4}-[0-9]{4,8}$'",
    },
    { name: "matter_reference", type: "TEXT", notNull: true },
    { name: "requesting_party", type: "TEXT", notNull: true },
    { name: "legal_counsel_id", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('requested', 'scoped', 'running', 'producing', 'delivered', 'objected', 'complete', 'withdrawn')",
    },
    { name: "related_legal_hold_ids", type: "JSONB", notNull: true },
    { name: "scope", type: "JSONB", notNull: true },
    {
      name: "production_format",
      type: "TEXT",
      notNull: true,
      check:
        "production_format IN ('native', 'pdf_with_load_file', 'tiff_with_load_file', 'csv', 'json')",
    },
    { name: "requested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "requested_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "scoped_at", type: "TIMESTAMPTZ" },
    { name: "scoped_by", type: "UUID", references: USER_FK },
    { name: "run_started_at", type: "TIMESTAMPTZ" },
    { name: "delivered_at", type: "TIMESTAMPTZ" },
    { name: "complete_at", type: "TIMESTAMPTZ" },
    { name: "objection_reason", type: "TEXT" },
    { name: "withdrawn_reason", type: "TEXT" },
    {
      name: "estimated_document_count",
      type: "BIGINT",
      check: "estimated_document_count IS NULL OR estimated_document_count >= 0",
    },
    {
      name: "produced_document_count",
      type: "BIGINT",
      check: "produced_document_count IS NULL OR produced_document_count >= 0",
    },
    {
      name: "produced_size_bytes",
      type: "BIGINT",
      check: "produced_size_bytes IS NULL OR produced_size_bytes >= 0",
    },
    {
      name: "production_sha256",
      type: "CHAR(64)",
      check: "production_sha256 IS NULL OR production_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "production_storage_uri", type: "TEXT" },
    {
      name: "privileged_exclusion_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "privileged_exclusion_count >= 0",
    },
    { name: "deadline_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_ediscovery_status", columns: ["status"] },
    { name: "idx_ediscovery_deadline", columns: ["deadline_at"] },
    { name: "idx_ediscovery_matter", columns: ["matter_reference"] },
    { name: "idx_ediscovery_counsel", columns: ["legal_counsel_id"] },
    { name: "idx_ediscovery_requested_by", columns: ["requested_by"] },
    { name: "idx_ediscovery_scoped_by", columns: ["scoped_by"] },
  ],
};

export const META_AA_TOPOLOGY: TableDefinition = {
  schema: "meta",
  name: "aa_topology",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "topology_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "aa_topology_topology_id_key" },
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('single_primary', 'active_passive', 'active_active', 'multi_master_partitioned')",
    },
    {
      name: "partition_strategy",
      type: "TEXT",
      notNull: true,
      check:
        "partition_strategy IN ('tenant_hash', 'tenant_residency', 'entity_class', 'row_hash', 'geographic')",
    },
    { name: "participations", type: "JSONB", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    { name: "activated_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "activated_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "superseded_at", type: "TIMESTAMPTZ" },
    { name: "superseded_by", type: "UUID", references: USER_FK },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_aa_topology_kind", columns: ["kind"] },
    { name: "idx_aa_topology_activated_at", columns: ["activated_at"] },
    { name: "idx_aa_topology_activated_by", columns: ["activated_by"] },
    { name: "idx_aa_topology_superseded_by", columns: ["superseded_by"] },
  ],
};

export const META_AA_CONFLICTS: TableDefinition = {
  schema: "meta",
  name: "aa_conflicts",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "conflict_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "aa_conflicts_conflict_id_key" },
      check: "conflict_id ~ '^CFL-[0-9]{4}-[0-9]{4,8}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "entity_class", type: "TEXT", notNull: true },
    { name: "entity_id", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('concurrent_write', 'delete_update_race', 'constraint_violation_after_merge', 'ordering_ambiguity', 'schema_drift', 'tenant_residency_violation')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('detected', 'auto_resolving', 'awaiting_review', 'resolved', 'escalated')",
    },
    { name: "detected_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "conflicting_writes", type: "JSONB", notNull: true },
    {
      name: "chosen_strategy",
      type: "TEXT",
      check:
        "chosen_strategy IS NULL OR chosen_strategy IN ('last_writer_wins', 'first_writer_wins', 'vector_clock_merge', 'crdt_merge', 'application_merge', 'manual_review', 'rollback')",
    },
    { name: "chosen_strategy_at", type: "TIMESTAMPTZ" },
    { name: "chosen_strategy_by", type: "UUID", references: USER_FK },
    { name: "resolved_at", type: "TIMESTAMPTZ" },
    { name: "resolved_by", type: "UUID", references: USER_FK },
    {
      name: "resolution_payload_sha256",
      type: "CHAR(64)",
      check: "resolution_payload_sha256 IS NULL OR resolution_payload_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "resolution_notes", type: "TEXT" },
    { name: "requires_audit", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "audit_recorded_at", type: "TIMESTAMPTZ" },
    { name: "escalated_to", type: "TEXT" },
    { name: "escalation_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_aa_conflicts_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_aa_conflicts_entity", columns: ["entity_class", "entity_id"] },
    { name: "idx_aa_conflicts_detected_at", columns: ["detected_at"] },
    { name: "idx_aa_conflicts_kind", columns: ["kind"] },
    { name: "idx_aa_conflicts_chosen_strategy_by", columns: ["chosen_strategy_by"] },
    { name: "idx_aa_conflicts_resolved_by", columns: ["resolved_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "aa_conflicts_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_AA_SPLIT_BRAIN_EVENTS: TableDefinition = {
  schema: "meta",
  name: "aa_split_brain_events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "event_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "aa_split_brain_events_event_id_key" },
      check: "event_id ~ '^SB-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('network_partition', 'asymmetric_partition', 'membership_disagreement', 'clock_skew', 'replication_lag_critical')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('detected', 'isolating', 'healing', 'healed', 'permanent_partition')",
    },
    { name: "detected_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "detected_by", type: "TEXT", notNull: true },
    { name: "detector_evidence", type: "TEXT", notNull: true },
    { name: "partition_groups", type: "JSONB", notNull: true },
    { name: "isolated_at", type: "TIMESTAMPTZ" },
    { name: "healing_started_at", type: "TIMESTAMPTZ" },
    { name: "healed_at", type: "TIMESTAMPTZ" },
    {
      name: "healing_strategy",
      type: "TEXT",
      check:
        "healing_strategy IS NULL OR healing_strategy IN ('auto_merge_concurrent', 'manual_evidence_review', 'rollback_minority', 'freeze_and_audit', 'prefer_quorum_side')",
    },
    { name: "conflict_record_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "permanent_partition_at", type: "TIMESTAMPTZ" },
    { name: "permanent_partition_reason", type: "TEXT" },
    {
      name: "requires_incident_response",
      type: "BOOLEAN",
      notNull: true,
      default: "true",
    },
    { name: "incident_record_id", type: "TEXT" },
    {
      name: "duration_seconds",
      type: "INTEGER",
      check: "duration_seconds IS NULL OR duration_seconds >= 0",
    },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_aa_split_brain_status", columns: ["status"] },
    { name: "idx_aa_split_brain_detected_at", columns: ["detected_at"] },
    { name: "idx_aa_split_brain_kind", columns: ["kind"] },
  ],
};

export const META_SDK_CLIENT_RELEASES: TableDefinition = {
  schema: "meta",
  name: "sdk_client_releases",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "release_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "sdk_client_releases_release_id_key" },
    },
    {
      name: "language",
      type: "TEXT",
      notNull: true,
      check:
        "language IN ('typescript', 'python', 'go', 'java', 'csharp', 'ruby', 'rust', 'php', 'swift', 'kotlin')",
    },
    { name: "version", type: "TEXT", notNull: true },
    { name: "api_version", type: "TEXT", notNull: true },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('stable', 'beta', 'rc', 'nightly')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'in_review', 'published', 'deprecated', 'yanked')",
    },
    {
      name: "artifact_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "artifact_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "artifact_size_bytes",
      type: "BIGINT",
      notNull: true,
      check: "artifact_size_bytes > 0",
    },
    { name: "registry_package_uri", type: "TEXT", notNull: true },
    { name: "generation_run_id", type: "TEXT", notNull: true },
    { name: "published_at", type: "TIMESTAMPTZ" },
    { name: "published_by", type: "UUID", references: USER_FK },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "deprecated_reason", type: "TEXT" },
    { name: "deprecated_replaced_by", type: "TEXT" },
    { name: "yanked_at", type: "TIMESTAMPTZ" },
    { name: "yanked_reason", type: "TEXT" },
    { name: "security_advisories", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "changelog_url", type: "TEXT", notNull: true },
    {
      name: "download_count",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "download_count >= 0",
    },
    {
      name: "breaking_changes",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "min_language_runtime_version", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "sdk_client_releases_lang_version_key",
      columns: ["language", "version"],
    },
  ],
  indexes: [
    { name: "idx_sdk_client_releases_language", columns: ["language"] },
    { name: "idx_sdk_client_releases_status", columns: ["status"] },
    { name: "idx_sdk_client_releases_api_version", columns: ["api_version"] },
    { name: "idx_sdk_client_releases_channel", columns: ["channel"] },
    { name: "idx_sdk_client_releases_published_by", columns: ["published_by"] },
  ],
};

export const META_SDK_CLIENT_INSTALLATIONS: TableDefinition = {
  schema: "meta",
  name: "sdk_client_installations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "language",
      type: "TEXT",
      notNull: true,
      check:
        "language IN ('typescript', 'python', 'go', 'java', 'csharp', 'ruby', 'rust', 'php', 'swift', 'kotlin')",
    },
    { name: "client_version", type: "TEXT", notNull: true },
    { name: "first_observed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_observed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "request_count_30d",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "request_count_30d >= 0",
    },
    { name: "user_agent_sample", type: "TEXT" },
    {
      name: "upgrade_nag_status",
      type: "TEXT",
      notNull: true,
      default: "'none'",
      check:
        "upgrade_nag_status IN ('none', 'soft_warning', 'hard_warning', 'forced_upgrade_required')",
    },
    { name: "last_nag_sent_at", type: "TIMESTAMPTZ" },
    { name: "acknowledged_at", type: "TIMESTAMPTZ" },
    { name: "acknowledged_by", type: "UUID", references: USER_FK },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "sdk_client_installations_tenant_lang_version_key",
      columns: ["tenant_id", "language", "client_version"],
    },
  ],
  indexes: [
    {
      name: "idx_sdk_client_installations_tenant",
      columns: ["tenant_id"],
    },
    {
      name: "idx_sdk_client_installations_language_version",
      columns: ["language", "client_version"],
    },
    {
      name: "idx_sdk_client_installations_nag",
      columns: ["upgrade_nag_status"],
    },
    {
      name: "idx_sdk_client_installations_acknowledged_by",
      columns: ["acknowledged_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "sdk_client_installations_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_SSO_PROVIDERS: TableDefinition = {
  schema: "meta",
  name: "sso_providers",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "provider_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "sso_providers_provider_id_key" },
      check: "provider_id ~ '^sso_[a-z0-9]{8,32}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "vendor",
      type: "TEXT",
      notNull: true,
      check:
        "vendor IN ('okta', 'auth0', 'azure_ad', 'google_workspace', 'jumpcloud', 'onelogin', 'ping_federate', 'adfs', 'keycloak', 'custom')",
    },
    {
      name: "protocol",
      type: "TEXT",
      notNull: true,
      check: "protocol IN ('saml', 'oidc')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'testing', 'active', 'suspended', 'archived')",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT" },
    { name: "config", type: "JSONB", notNull: true },
    { name: "claim_mappings", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "group_sync_rules", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "jit_policy", type: "JSONB", notNull: true },
    {
      name: "signing_certificate_sha256",
      type: "CHAR(64)",
      check: "signing_certificate_sha256 IS NULL OR signing_certificate_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "client_secret_sha256",
      type: "CHAR(64)",
      check: "client_secret_sha256 IS NULL OR client_secret_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "allow_weak_signatures",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_tested_at", type: "TIMESTAMPTZ" },
    {
      name: "last_test_outcome",
      type: "TEXT",
      notNull: true,
      default: "'untested'",
      check:
        "last_test_outcome IN ('untested', 'metadata_ok', 'metadata_failed', 'round_trip_ok', 'round_trip_failed')",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_sso_providers_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_sso_providers_protocol", columns: ["protocol"] },
    { name: "idx_sso_providers_vendor", columns: ["vendor"] },
    { name: "idx_sso_providers_created_by", columns: ["created_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "sso_providers_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "sso_providers_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "sso_providers_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "sso_providers_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_SSO_LOGINS: TableDefinition = {
  schema: "meta",
  name: "sso_logins",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "provider_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "sso_providers", column: "id", onDelete: "RESTRICT" },
    },
    { name: "request_id", type: "TEXT", notNull: true },
    { name: "initiated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "latency_ms",
      type: "INTEGER",
      check: "latency_ms IS NULL OR latency_ms BETWEEN 0 AND 600000",
    },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check:
        "outcome IN ('success', 'mfa_required', 'mfa_failed', 'password_expired', 'account_locked', 'idp_unreachable', 'attribute_invalid', 'denied_by_policy')",
    },
    {
      name: "initiation",
      type: "TEXT",
      notNull: true,
      check: "initiation IN ('sp_initiated', 'idp_initiated', 'scim_invoked')",
    },
    { name: "federated_subject_id", type: "TEXT" },
    { name: "requested_name_id_format", type: "TEXT" },
    { name: "principal_id", type: "UUID", references: USER_FK },
    {
      name: "mfa_factor",
      type: "TEXT",
      check:
        "mfa_factor IS NULL OR mfa_factor IN ('totp', 'webauthn', 'push_notification', 'sms', 'security_question')",
    },
    { name: "mfa_completed_at", type: "TIMESTAMPTZ" },
    {
      name: "failure_category",
      type: "TEXT",
      check:
        "failure_category IS NULL OR failure_category IN ('network', 'credential', 'mfa', 'policy', 'attribute', 'account')",
    },
    { name: "failure_reason", type: "TEXT" },
    { name: "ip_address", type: "INET", notNull: true },
    { name: "user_agent", type: "TEXT", notNull: true },
    {
      name: "as_number",
      type: "BIGINT",
      check: "as_number IS NULL OR as_number BETWEEN 0 AND 4294967295",
    },
    {
      name: "geo_country",
      type: "CHAR(2)",
      check: "geo_country IS NULL OR geo_country ~ '^[A-Z]{2}$'",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_sso_logins_tenant_initiated", columns: ["tenant_id", "initiated_at"] },
    { name: "idx_sso_logins_outcome", columns: ["tenant_id", "outcome"] },
    { name: "idx_sso_logins_provider", columns: ["provider_id"] },
    { name: "idx_sso_logins_subject", columns: ["federated_subject_id"] },
    { name: "idx_sso_logins_principal", columns: ["principal_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "sso_logins_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_SSO_SESSIONS: TableDefinition = {
  schema: "meta",
  name: "sso_sessions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "session_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "sso_sessions_session_id_key" },
      check: "session_id ~ '^sess_[A-Za-z0-9_-]{12,64}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "user_id", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "provider_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "sso_providers", column: "id", onDelete: "RESTRICT" },
    },
    { name: "federated_subject_id", type: "TEXT", notNull: true },
    {
      name: "binding",
      type: "TEXT",
      notNull: true,
      check: "binding IN ('cookie', 'jwt_bearer', 'opaque_token', 'ldap_kerberos')",
    },
    { name: "idp_session_index", type: "TEXT" },
    {
      name: "idp_refresh_token_sha256",
      type: "CHAR(64)",
      check: "idp_refresh_token_sha256 IS NULL OR idp_refresh_token_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_activity_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "absolute_expires_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('active', 'expired', 'revoked', 'logged_out')",
    },
    { name: "terminated_at", type: "TIMESTAMPTZ" },
    {
      name: "termination_kind",
      type: "TEXT",
      check:
        "termination_kind IS NULL OR termination_kind IN ('sp_initiated', 'idp_initiated', 'idle_timeout', 'absolute_timeout', 'admin_revoke', 'policy_violation', 'mfa_step_up_failed')",
    },
    { name: "termination_reason", type: "TEXT" },
    { name: "mfa_satisfied_at", type: "TIMESTAMPTZ" },
    { name: "ip_address", type: "INET", notNull: true },
    { name: "user_agent", type: "TEXT", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_sso_sessions_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_sso_sessions_user", columns: ["user_id"] },
    { name: "idx_sso_sessions_provider", columns: ["provider_id"] },
    { name: "idx_sso_sessions_expires", columns: ["expires_at"] },
    { name: "idx_sso_sessions_subject", columns: ["federated_subject_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "sso_sessions_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_SCIM_CLIENTS: TableDefinition = {
  schema: "meta",
  name: "scim_clients",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "provider_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "sso_providers", column: "id", onDelete: "RESTRICT" },
    },
    {
      name: "client_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "scim_clients_client_id_key" },
      check: "client_id ~ '^scim_[A-Za-z0-9_-]{8,40}$'",
    },
    {
      name: "bearer_token_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "bearer_token_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'disabled', 'revoked')",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "last_used_at", type: "TIMESTAMPTZ" },
    { name: "revoked_at", type: "TIMESTAMPTZ" },
    { name: "revoked_by", type: "UUID", references: USER_FK },
    { name: "revoked_reason", type: "TEXT" },
    { name: "allowed_ip_ranges", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_scim_clients_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_scim_clients_provider", columns: ["provider_id"] },
    { name: "idx_scim_clients_created_by", columns: ["created_by"] },
    { name: "idx_scim_clients_revoked_by", columns: ["revoked_by"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "scim_clients_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_SCIM_PROVISIONING: TableDefinition = {
  schema: "meta",
  name: "scim_provisioning",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "scim_client_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "scim_clients", column: "id", onDelete: "RESTRICT" },
    },
    {
      name: "provider_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "sso_providers", column: "id", onDelete: "RESTRICT" },
    },
    { name: "request_id", type: "TEXT", notNull: true },
    {
      name: "resource_type",
      type: "TEXT",
      notNull: true,
      check: "resource_type IN ('User', 'Group', 'EnterpriseUser', 'Role', 'Entitlement')",
    },
    {
      name: "operation",
      type: "TEXT",
      notNull: true,
      check: "operation IN ('create', 'replace', 'patch', 'delete', 'get', 'list', 'search')",
    },
    { name: "target_resource_id", type: "TEXT" },
    { name: "requested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "completed_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "latency_ms",
      type: "INTEGER",
      notNull: true,
      check: "latency_ms BETWEEN 0 AND 600000",
    },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check:
        "outcome IN ('success', 'created', 'conflict', 'invalid_filter', 'invalid_path', 'invalid_value', 'not_found', 'forbidden', 'rate_limited', 'schema_violation')",
    },
    {
      name: "bytes_request",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "bytes_request >= 0",
    },
    {
      name: "bytes_response",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "bytes_response >= 0",
    },
    { name: "error_message", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_scim_provisioning_tenant_requested",
      columns: ["tenant_id", "requested_at"],
    },
    { name: "idx_scim_provisioning_outcome", columns: ["outcome"] },
    { name: "idx_scim_provisioning_resource_type", columns: ["resource_type"] },
    { name: "idx_scim_provisioning_client", columns: ["scim_client_id"] },
    { name: "idx_scim_provisioning_provider", columns: ["provider_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "scim_provisioning_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_NOTIFICATION_TEMPLATES: TableDefinition = {
  schema: "meta",
  name: "notification_templates",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "ntpl_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "notification_templates_ntpl_id_key" },
      check: "ntpl_id ~ '^ntpl_[a-z0-9]{8,32}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "template_id",
      type: "TEXT",
      notNull: true,
      check: "template_id ~ '^[a-z][a-z0-9_.-]*$'",
    },
    {
      name: "version",
      type: "TEXT",
      notNull: true,
      check: "version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    {
      name: "locale",
      type: "TEXT",
      notNull: true,
      check: "locale ~ '^[a-z]{2}(-[A-Z]{2})?$'",
    },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('email', 'sms', 'push_mobile', 'in_app', 'webhook', 'voice_call')",
    },
    {
      name: "category",
      type: "TEXT",
      notNull: true,
      check:
        "category IN ('transactional', 'security_alert', 'system_notice', 'operational_digest', 'marketing')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'in_review', 'approved', 'deprecated', 'retired')",
    },
    { name: "content", type: "JSONB", notNull: true },
    { name: "variables", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "body_size_bytes",
      type: "INTEGER",
      notNull: true,
      check: "body_size_bytes >= 1",
    },
    {
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
    {
      /**
       * TEXT and unreferenced: this records **who did a thing**, which is history and must outlive the actor (ADR-0335). A platform-seeded template has no author and a tenant's has one, and both must be storable. The
       * four-eyes rule is string inequality (`created_by <> $actor` as an UPDATE predicate, ADR-0313)
       * and needs no reference.
       */
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: uuidShapeCheck("created_by"),
    },
    { name: "approved_at", type: "TIMESTAMPTZ", check: instantRangeCheck("approved_at") },
    {
      /**
       * TEXT and unreferenced, for the reasons `created_by` a few lines up already gives — and
       * this column was missed when they were applied, which made the four-eyes rule that comment
       * describes **raise** rather than run. ADR-0313 checks it as `created_by <> $actor`, and the
       * measured consequence is one parameter bound into both columns of one `UPDATE`: the
       * predicate pins `$5` to text and `approved_by = $5` then fails
       * `42804 column "approved_by" is of type uuid but expression is of type text`. Every
       * approval raised, on the surface whose whole purpose is approval.
       *
       * The types must agree because the two columns hold the same kind of value, which is the
       * argument rather than the symmetry: a TEXT `created_by` admits a non-UUID actor such as
       * `system:<slug>` (ADR-0302's provenance vocabulary), so a UUID `approved_by` cannot store
       * what its sibling can, and casting the parameter instead would raise `22P02` on exactly
       * those actors. Lossless to change, which is ADR-0335's reasoning for the sweep that missed
       * it, and the precise claim is about the **values** rather than the rows: a template can be
       * *created* — only its transitions raised — so a deployment that ever mounted these routes
       * may hold draft rows, and `approved_by` is NULL in every one of them because no approval
       * could ever commit. `uuid → text` over NULLs loses nothing. The reconciler still reports it
       * rather than planning it, correctly: it counts rows and not non-NULL values, so an operator
       * runs the one `ALTER` it prints (and `--allow-loosening` once, for the FK that blocks it).
       *
       * The other three tables carrying `approved_by UUID references USER_FK`
       * (`ml_training_runs`, `chargeback_statements`, `rate_limit_exceptions`) are internally
       * consistent — every actor column in each is UUID — so this is the only half-applied one.
       * `pack_installations` is the latent member: `requested_by` is TEXT beside `installed_by`
       * and `uninstalled_by` UUID, and nothing compares them yet.
       */
      name: "approved_by",
      type: "TEXT",
      check: uuidShapeCheck("approved_by"),
    },
    { name: "deprecated_at", type: "TIMESTAMPTZ", check: instantRangeCheck("deprecated_at") },
    { name: "superseded_by_template_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_templates_tenant_template_locale_version_key",
      columns: ["tenant_id", "template_id", "channel", "locale", "version"],
    },
  ],
  indexes: [
    {
      name: "idx_notification_templates_tenant_template",
      columns: ["tenant_id", "template_id"],
    },
    { name: "idx_notification_templates_status", columns: ["status"] },
    { name: "idx_notification_templates_channel", columns: ["channel"] },
    { name: "idx_notification_templates_created_by", columns: ["created_by"] },
    { name: "idx_notification_templates_approved_by", columns: ["approved_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "notification_templates_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "notification_templates_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "notification_templates_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "notification_templates_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_NOTIFICATION_PREFERENCES: TableDefinition = {
  schema: "meta",
  name: "notification_preferences",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "user_id", type: "UUID", notNull: true, references: USER_FK },
    {
      name: "category",
      type: "TEXT",
      notNull: true,
      check:
        "category IN ('transactional', 'security_alert', 'system_notice', 'operational_digest', 'marketing')",
    },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('email', 'sms', 'push_mobile', 'in_app', 'webhook', 'voice_call')",
    },
    { name: "opted_in", type: "BOOLEAN", notNull: true },
    {
      name: "source",
      type: "TEXT",
      notNull: true,
      check:
        "source IN ('default_policy', 'user_set', 'admin_set', 'regulatory_requirement', 'import')",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_by", type: "UUID", references: USER_FK },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_preferences_user_category_channel_key",
      columns: ["tenant_id", "user_id", "category", "channel"],
    },
  ],
  indexes: [
    {
      name: "idx_notification_preferences_user",
      columns: ["tenant_id", "user_id"],
    },
    {
      name: "idx_notification_preferences_user_only",
      columns: ["user_id"],
    },
    {
      name: "idx_notification_preferences_updated_by",
      columns: ["updated_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "notification_preferences_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_NOTIFICATION_SUPPRESSIONS: TableDefinition = {
  schema: "meta",
  name: "notification_suppressions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "suppression_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "notification_suppressions_suppression_id_key",
      },
      check: "suppression_id ~ '^supp_[A-Za-z0-9_-]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('email', 'sms', 'push_mobile', 'in_app', 'webhook', 'voice_call')",
    },
    { name: "recipient_address", type: "TEXT", notNull: true },
    {
      name: "reason",
      type: "TEXT",
      notNull: true,
      check:
        "reason IN ('hard_bounce', 'soft_bounce_exceeded', 'spam_complaint', 'manual_block', 'unsubscribe', 'do_not_contact_register', 'regulatory_block')",
    },
    { name: "applied_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      // `user:<uuid>` / `system:<slug>` / `provider:<slug>`, not a UUID FK to meta.users — a bounce
      // webhook has no user behind it, so every automatically-recorded suppression wrote NULL and "SES
      // told us" was unrepresentable. A *structured* string rather than free text like
      // `incidents.declared_by`, because a contract rule branches on it: `manual_block` must name a
      // human, and free text would let `system:ses` satisfy that.
      name: "applied_by",
      type: "TEXT",
      check:
        "applied_by IS NULL OR applied_by ~ '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|system:[a-z][a-z0-9_-]{0,62}|provider:[a-z][a-z0-9_-]{0,62})$'",
    },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    { name: "source_delivery_id", type: "UUID" },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    // A unique *index*, not a unique constraint, because only an index takes a predicate. Declared as
    // a constraint this was total despite its name, and two consequences were measured: a lapsed
    // suppression occupied its address forever, so an address that once soft-bounced could never be
    // hard-bounce-suppressed; and a complaint could not be recorded for an address that had already
    // bounced. The predicate cannot mention `now()` — Postgres requires an IMMUTABLE index predicate
    // — so "permanent" stands in for "active": a permanent suppression is unique per address, and
    // temporary ones may accumulate, which the reader already tolerates since it filters on
    // `expires_at` and prefers an unconditional reason.
    {
      name: "notification_suppressions_tenant_channel_address_active",
      columns: ["tenant_id", "channel", "recipient_address"],
      unique: true,
      where: "expires_at IS NULL",
    },
    {
      name: "idx_notification_suppressions_expires",
      columns: ["expires_at"],
    },
    {
      name: "idx_notification_suppressions_reason",
      columns: ["reason"],
    },
    {
      name: "idx_notification_suppressions_applied_by",
      columns: ["applied_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "notification_suppressions_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      tenantUndeletableRecord("notification_suppressions"),
    ],
  },
};

export const META_NOTIFICATION_DISPATCHES: TableDefinition = {
  schema: "meta",
  name: "notification_dispatches",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "dispatch_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "notification_dispatches_dispatch_id_key",
      },
      check: "dispatch_id ~ '^disp_[A-Za-z0-9_-]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "template_id", type: "TEXT", notNull: true },
    {
      name: "template_version",
      type: "TEXT",
      notNull: true,
      check: "template_version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    {
      name: "locale",
      type: "TEXT",
      notNull: true,
      check: "locale ~ '^[a-z]{2}(-[A-Z]{2})?$'",
    },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('email', 'sms', 'push_mobile', 'in_app', 'webhook', 'voice_call')",
    },
    {
      name: "category",
      type: "TEXT",
      notNull: true,
      check:
        "category IN ('transactional', 'security_alert', 'system_notice', 'operational_digest', 'marketing')",
    },
    {
      name: "priority",
      type: "TEXT",
      notNull: true,
      check: "priority IN ('critical', 'high', 'normal', 'low', 'background')",
    },
    { name: "audience", type: "JSONB", notNull: true },
    {
      name: "variables_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "variables_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      // The hash of what a notice *is* — tenant, template, locale, channel, category, audience,
      // variables — so the same logical notice raised twice can be recognised. Deliberately excludes
      // every timestamp and the idempotency key: the key is unique per call by construction, so
      // including it would make dedup a no-op, and the two mechanisms answer different questions
      // ("this request twice" versus "this notice twice").
      //
      // Nullable because every existing row predates it, and a NOT NULL with no default is exactly the
      // case ADR-0291 cannot reconcile on a populated table.
      name: "dedup_sha256",
      type: "TEXT",
      check: "dedup_sha256 IS NULL OR dedup_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "correlation_id", type: "TEXT" },
    {
      name: "idempotency_key",
      type: "TEXT",
      notNull: true,
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('queued', 'rendering', 'rendered', 'sending', 'completed', 'failed', 'cancelled')",
    },
    { name: "queued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "recipient_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "recipient_count >= 0",
    },
    {
      name: "delivered_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "delivered_count >= 0",
    },
    {
      name: "failed_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "failed_count >= 0",
    },
    {
      name: "suppressed_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "suppressed_count >= 0",
    },
    { name: "cancelled_reason", type: "TEXT" },
    { name: "requested_by", type: "UUID", references: USER_FK },
    { name: "requesting_system", type: "TEXT", notNull: true },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_dispatches_tenant_idempotency_key",
      columns: ["tenant_id", "idempotency_key"],
    },
  ],
  indexes: [
    {
      name: "idx_notification_dispatches_tenant_queued",
      columns: ["tenant_id", "queued_at"],
    },
    { name: "idx_notification_dispatches_status", columns: ["status"] },
    {
      name: "idx_notification_dispatches_template",
      columns: ["template_id", "template_version"],
    },
    {
      name: "idx_notification_dispatches_correlation",
      columns: ["correlation_id"],
    },
    {
      name: "idx_notification_dispatches_requested_by",
      columns: ["requested_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "notification_dispatches_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_NOTIFICATION_DELIVERIES: TableDefinition = {
  schema: "meta",
  name: "notification_deliveries",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "delivery_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "notification_deliveries_delivery_id_key",
      },
      check: "delivery_id ~ '^dlv_[A-Za-z0-9_-]{8,40}$'",
    },
    {
      name: "dispatch_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "notification_dispatches",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('email', 'sms', 'push_mobile', 'in_app', 'webhook', 'voice_call')",
    },
    { name: "provider", type: "TEXT", notNull: true },
    {
      name: "recipient_address_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "recipient_address_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "attempt_kind",
      type: "TEXT",
      notNull: true,
      check: "attempt_kind IN ('initial', 'retry', 'escalation')",
    },
    {
      name: "attempt_number",
      type: "INTEGER",
      notNull: true,
      check: "attempt_number BETWEEN 1 AND 20",
    },
    { name: "queued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "sent_at", type: "TIMESTAMPTZ" },
    { name: "finalized_at", type: "TIMESTAMPTZ" },
    {
      name: "latency_ms",
      type: "INTEGER",
      check: "latency_ms IS NULL OR latency_ms BETWEEN 0 AND 600000",
    },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check:
        "outcome IN ('queued', 'delivered', 'deferred', 'bounced_hard', 'bounced_soft', 'complained', 'dropped', 'failed', 'suppressed', 'rate_limited')",
    },
    { name: "provider_message_id", type: "TEXT" },
    {
      name: "http_status",
      type: "INTEGER",
      check: "http_status IS NULL OR http_status BETWEEN 100 AND 599",
    },
    {
      name: "bytes_sent",
      type: "INTEGER",
      check: "bytes_sent IS NULL OR bytes_sent >= 0",
    },
    {
      name: "sms_segments",
      type: "INTEGER",
      check: "sms_segments IS NULL OR sms_segments BETWEEN 0 AND 20",
    },
    { name: "error_code", type: "TEXT" },
    { name: "error_message", type: "TEXT" },
    { name: "next_retry_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_notification_deliveries_dispatch_attempt",
      columns: ["dispatch_id", "attempt_number"],
    },
    {
      name: "idx_notification_deliveries_tenant_queued",
      columns: ["tenant_id", "queued_at"],
    },
    {
      name: "idx_notification_deliveries_outcome",
      columns: ["outcome"],
    },
    {
      name: "idx_notification_deliveries_next_retry",
      columns: ["next_retry_at"],
    },
    {
      name: "idx_notification_deliveries_recipient_sha",
      columns: ["channel", "recipient_address_sha256"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "notification_deliveries_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_NOTIFICATION_DIGESTS: TableDefinition = {
  schema: "meta",
  name: "notification_digests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "digest_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "notification_digests_digest_id_key" },
      check: "digest_id ~ '^dgst_[A-Za-z0-9_-]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      /**
       * Keeps its reference, under CASCADE: this names **whose thing this is**, a live relation whose integrity is the point (ADR-0335). A digest is a pending batch **for** one recipient, and `digest-store.ts` takes its `userId` from
       * `PostgresRecipientResolver` — a real membership — so the parent exists by construction.
       */
      name: "user_id",
      type: "UUID",
      notNull: true,
      references: USER_OWNED_FK,
    },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('email', 'sms', 'push_mobile', 'in_app', 'webhook', 'voice_call')",
    },
    {
      name: "frequency",
      type: "TEXT",
      notNull: true,
      check: "frequency IN ('every_15_minutes', 'hourly', 'daily', 'weekly')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('open', 'queued_for_assembly', 'assembled', 'dispatched', 'expired')",
    },
    {
      name: "opened_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("opened_at"),
    },
    {
      name: "scheduled_dispatch_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("scheduled_dispatch_at"),
    },
    { name: "assembled_at", type: "TIMESTAMPTZ", check: instantRangeCheck("assembled_at") },
    { name: "dispatched_at", type: "TIMESTAMPTZ", check: instantRangeCheck("dispatched_at") },
    {
      name: "item_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "item_count >= 0",
    },
    {
      name: "max_items",
      type: "INTEGER",
      notNull: true,
      default: "100",
      check: "max_items BETWEEN 1 AND 1000",
    },
    {
      name: "dedup_sha256",
      type: "CHAR(64)",
      check: "dedup_sha256 IS NULL OR dedup_sha256 ~ '^[0-9a-f]{64}$'",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_notification_digests_user_channel_status",
      columns: ["tenant_id", "user_id", "channel", "status"],
    },
    {
      name: "idx_notification_digests_user_only",
      columns: ["user_id"],
    },
    {
      name: "idx_notification_digests_scheduled",
      columns: ["scheduled_dispatch_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "notification_digests_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_ACCESS_REVIEW_TEMPLATES: TableDefinition = {
  schema: "meta",
  name: "access_review_templates",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "template_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "access_review_templates_template_id_key" },
      check: "template_id ~ '^art_[a-z0-9]{8,32}$'",
    },
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "template_key",
      type: "TEXT",
      notNull: true,
      check: "template_key ~ '^[a-z][a-z0-9_.-]*$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "version",
      type: "TEXT",
      notNull: true,
      check: "version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'published', 'deprecated', 'retired')",
    },
    {
      name: "framework",
      type: "TEXT",
      notNull: true,
      check:
        "framework IN ('soc2_type2', 'iso27001', 'hipaa_security_rule', 'pci_dss_v4', 'gdpr_article_32', 'cfr_21_part_11', 'custom')",
    },
    {
      name: "default_frequency",
      type: "TEXT",
      notNull: true,
      check:
        "default_frequency IN ('one_time', 'monthly', 'quarterly', 'semi_annual', 'annual', 'sox_quarterly', 'post_incident', 'ad_hoc')",
    },
    { name: "default_scope", type: "JSONB", notNull: true },
    { name: "default_reviewer_assignment", type: "JSONB", notNull: true },
    {
      name: "default_auto_revoke_policy",
      type: "TEXT",
      notNull: true,
      check:
        "default_auto_revoke_policy IN ('auto_revoke_on_deadline', 'escalate_to_manager', 'default_keep', 'default_revoke')",
    },
    {
      name: "default_deadline_days_from_start",
      type: "INTEGER",
      notNull: true,
      check: "default_deadline_days_from_start BETWEEN 1 AND 180",
    },
    {
      name: "default_grace_period_hours",
      type: "INTEGER",
      notNull: true,
      check: "default_grace_period_hours BETWEEN 0 AND 720",
    },
    {
      name: "default_remediation_days_from_completion",
      type: "INTEGER",
      check:
        "default_remediation_days_from_completion IS NULL OR default_remediation_days_from_completion BETWEEN 0 AND 180",
    },
    { name: "documentation_url", type: "TEXT" },
    { name: "published_at", type: "TIMESTAMPTZ" },
    { name: "published_by", type: "UUID", references: USER_FK },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "superseded_by_template_key", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "access_review_templates_tenant_key_version_key",
      columns: ["tenant_id", "template_key", "version"],
    },
  ],
  indexes: [
    {
      name: "idx_access_review_templates_framework_status",
      columns: ["framework", "status"],
    },
    {
      name: "idx_access_review_templates_created_by",
      columns: ["created_by"],
    },
    {
      name: "idx_access_review_templates_published_by",
      columns: ["published_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "access_review_templates_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "access_review_templates_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "access_review_templates_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "access_review_templates_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("access_review_templates"),
    ],
  },
};

export const META_ACCESS_REVIEW_CAMPAIGNS: TableDefinition = {
  schema: "meta",
  name: "access_review_campaigns",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "campaign_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "access_review_campaigns_campaign_id_key" },
      check: "campaign_id ~ '^arc_[a-z0-9]{8,32}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "frequency",
      type: "TEXT",
      notNull: true,
      check:
        "frequency IN ('one_time', 'monthly', 'quarterly', 'semi_annual', 'annual', 'sox_quarterly', 'post_incident', 'ad_hoc')",
    },
    {
      name: "framework",
      type: "TEXT",
      notNull: true,
      check:
        "framework IN ('soc2_type2', 'iso27001', 'hipaa_security_rule', 'pci_dss_v4', 'gdpr_article_32', 'cfr_21_part_11', 'custom')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('draft', 'scheduled', 'in_progress', 'in_remediation', 'completed', 'archived', 'cancelled')",
    },
    { name: "scope", type: "JSONB", notNull: true },
    { name: "reviewer_assignment", type: "JSONB", notNull: true },
    {
      name: "auto_revoke_policy",
      type: "TEXT",
      notNull: true,
      check:
        "auto_revoke_policy IN ('auto_revoke_on_deadline', 'escalate_to_manager', 'default_keep', 'default_revoke')",
    },
    { name: "related_incident_id", type: "TEXT" },
    {
      name: "scheduled_start_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("scheduled_start_at"),
    },
    {
      name: "deadline_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("deadline_at"),
    },
    {
      name: "grace_period_hours",
      type: "INTEGER",
      notNull: true,
      default: "24",
      check: "grace_period_hours BETWEEN 0 AND 720",
    },
    {
      name: "remediation_deadline_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("remediation_deadline_at"),
    },
    {
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
    {
      /**
       * TEXT and unreferenced: this records **who did a thing**, which is history and must outlive the actor (ADR-0335). Comes from `--access-reviews-config`, a file: the *deployment* created the campaign. It is also
       * SOC 2 evidence, so it has to outlive whoever is named.
       */
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: uuidShapeCheck("created_by"),
    },
    { name: "started_at", type: "TIMESTAMPTZ", check: instantRangeCheck("started_at") },
    { name: "completed_at", type: "TIMESTAMPTZ", check: instantRangeCheck("completed_at") },
    { name: "archived_at", type: "TIMESTAMPTZ", check: instantRangeCheck("archived_at") },
    { name: "cancelled_at", type: "TIMESTAMPTZ", check: instantRangeCheck("cancelled_at") },
    { name: "cancelled_reason", type: "TEXT" },
    {
      name: "template_id",
      type: "UUID",
      references: {
        schema: "meta",
        table: "access_review_templates",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "total_items",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "total_items >= 0",
    },
    {
      name: "decided_items",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "decided_items >= 0",
    },
    {
      name: "auto_revoked_items",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "auto_revoked_items >= 0",
    },
    {
      name: "exception_items",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "exception_items >= 0",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_access_review_campaigns_tenant_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_access_review_campaigns_framework",
      columns: ["framework"],
    },
    {
      name: "idx_access_review_campaigns_deadline",
      columns: ["deadline_at"],
    },
    {
      name: "idx_access_review_campaigns_created_by",
      columns: ["created_by"],
    },
    {
      name: "idx_access_review_campaigns_template",
      columns: ["template_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "access_review_campaigns_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      retainedRecordNoTenantDelete("access_review_campaigns"),
    ],
  },
};

export const META_ACCESS_REVIEW_ITEMS: TableDefinition = {
  schema: "meta",
  name: "access_review_items",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "item_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "access_review_items_item_id_key" },
      check: "item_id ~ '^ari_[a-z0-9]{8,32}$'",
    },
    {
      name: "campaign_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "access_review_campaigns",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "principal_id", type: "UUID", notNull: true },
    {
      name: "principal_type",
      type: "TEXT",
      notNull: true,
      check:
        "principal_type IN ('user', 'service_account', 'ai_architect', 'system', 'external_partner')",
    },
    { name: "principal_label", type: "TEXT", notNull: true },
    {
      name: "grant_kind",
      type: "TEXT",
      notNull: true,
      check:
        "grant_kind IN ('role', 'permission', 'resource_access', 'tenant_membership', 'field_permission', 'api_key_scope', 'marketplace_pack_grant')",
    },
    { name: "grant_id", type: "TEXT", notNull: true },
    { name: "grant_label", type: "TEXT", notNull: true },
    { name: "grant_attributes", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    {
      name: "granted_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("granted_at"),
    },
    { name: "granted_by", type: "UUID", references: USER_FK },
    { name: "last_used_at", type: "TIMESTAMPTZ", check: instantRangeCheck("last_used_at") },
    {
      name: "risk_level",
      type: "TEXT",
      notNull: true,
      check: "risk_level IN ('low', 'medium', 'high', 'critical')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('pending', 'in_review', 'decided', 'escalated', 'auto_revoked', 'exception_pending', 'deferred_to_next_campaign', 'withdrawn')",
    },
    { name: "current_reviewer_user_id", type: "UUID", references: USER_FK },
    {
      name: "current_reviewer_kind",
      type: "TEXT",
      check:
        "current_reviewer_kind IS NULL OR current_reviewer_kind IN ('human_user', 'ai_suggested_pending_human', 'system_automated')",
    },
    { name: "reviewer_assigned_at", type: "TIMESTAMPTZ" },
    {
      name: "reminder_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "reminder_count BETWEEN 0 AND 20",
    },
    { name: "last_reminder_at", type: "TIMESTAMPTZ" },
    {
      name: "escalation_level",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "escalation_level BETWEEN 0 AND 10",
    },
    {
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
    {
      name: "opened_for_review_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("opened_for_review_at"),
    },
    { name: "decided_at", type: "TIMESTAMPTZ", check: instantRangeCheck("decided_at") },
    { name: "decision_id", type: "TEXT" },
    { name: "auto_revoked_at", type: "TIMESTAMPTZ", check: instantRangeCheck("auto_revoked_at") },
    { name: "auto_revoke_reason", type: "TEXT" },
    { name: "due_at", type: "TIMESTAMPTZ", notNull: true, check: instantRangeCheck("due_at") },
    { name: "notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_access_review_items_campaign_status",
      columns: ["campaign_id", "status"],
    },
    {
      name: "idx_access_review_items_principal",
      columns: ["principal_id"],
    },
    {
      name: "idx_access_review_items_reviewer",
      columns: ["current_reviewer_user_id"],
    },
    {
      name: "idx_access_review_items_due",
      columns: ["due_at"],
    },
    {
      name: "idx_access_review_items_risk",
      columns: ["tenant_id", "risk_level"],
    },
    {
      name: "idx_access_review_items_granted_by",
      columns: ["granted_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "access_review_items_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      retainedRecordNoTenantDelete("access_review_items"),
    ],
  },
};

export const META_ACCESS_REVIEW_DECISIONS: TableDefinition = {
  schema: "meta",
  name: "access_review_decisions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "decision_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "access_review_decisions_decision_id_key" },
      check: "decision_id ~ '^ard_[a-z0-9]{8,32}$'",
    },
    {
      name: "item_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "access_review_items",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "campaign_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "access_review_campaigns",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      /**
       * TEXT and unreferenced: this records **who did a thing**, which is history and must outlive the actor (ADR-0335). The forcing case is in the contract: `reason: "no_response_auto_default"` is a decision with no
       * human decider, which `auto_revoke_policy` produces. And an attestation is what a framework
       * audits, so `RESTRICT` made a departing reviewer undeletable *because they attested*.
       */
      name: "decided_by_user_id",
      type: "TEXT",
      notNull: true,
      check: uuidShapeCheck("decided_by_user_id"),
    },
    {
      name: "decided_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("decided_at"),
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('keep', 'revoke', 'time_bound_extend', 'modify_grant', 'defer_to_next_campaign')",
    },
    {
      name: "reason",
      type: "TEXT",
      notNull: true,
      check:
        "reason IN ('role_appropriate', 'last_login_recent', 'business_justification_attested', 'compliance_attestation', 'manager_attestation', 'regulatory_requirement', 'no_response_auto_default', 'security_concern_revoked', 'role_changed_modified', 'promotion_modified', 'departure_revoked', 'duplicate_access_revoked', 'unused_access_revoked', 'principal_no_longer_in_scope')",
    },
    { name: "comment", type: "TEXT" },
    {
      name: "time_bound_extend_until",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("time_bound_extend_until"),
    },
    { name: "modified_grant_attributes", type: "JSONB" },
    {
      name: "attestation_kind",
      type: "TEXT",
      notNull: true,
      check:
        "attestation_kind IN ('click_through_acknowledgement', 'typed_attestation_phrase', 'e_signature_digital', 'qualified_e_signature', 'two_person_attestation')",
    },
    // The only evidence a `typed_attestation_phrase` attestation carries, and until ADR-0362 it had
    // nowhere to live: `DecisionAttestationSchema` declared it, `canonicalAttestationBytes` hashed
    // it into the bytes `attestation_signature_sha256` commits to, and the INSERT beside it was
    // *complete over this table* — which is why no SQL rule reported the gap. All ten workspace
    // rules compare SQL against the catalog or the catalog against a value set, and none compares a
    // contract field to a catalog column, so a field with no column is invisible to every one of
    // them. Measured: an authored phrase round-tripped to `undefined`, and because
    // `canonicalStringify` skips undefined keys it left the payload a key short rather than null,
    // so the signature over the authored attestation could never be recomputed from its own row.
    //
    // `attested_at` deliberately gets no column beside it, and the asymmetry is the decision: that
    // one *duplicates* `decided_at`, which the sole live producer, the row mapper and
    // `EvidenceBundleDecisionRow` all treat as one instant, so storing it would invent a second
    // fact nothing in the tree distinguishes. This one duplicates nothing.
    {
      name: "attestation_phrase",
      type: "TEXT",
      check: "attestation_phrase IS NULL OR length(attestation_phrase) <= 500",
    },
    {
      name: "attestation_signature_sha256",
      type: "CHAR(64)",
      check:
        "attestation_signature_sha256 IS NULL OR attestation_signature_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "attestation_signing_key_fingerprint",
      type: "CHAR(64)",
      check:
        "attestation_signing_key_fingerprint IS NULL OR attestation_signing_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    { name: "co_attesting_user_id", type: "UUID", references: USER_FK },
    { name: "co_attested_at", type: "TIMESTAMPTZ" },
    { name: "ip_address", type: "INET", notNull: true },
    { name: "user_agent", type: "TEXT", notNull: true },
    { name: "supersedes_decision_id", type: "TEXT" },
    { name: "related_exception_id", type: "TEXT" },
    { name: "applied_at", type: "TIMESTAMPTZ", check: instantRangeCheck("applied_at") },
    {
      name: "application_failed_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("application_failed_at"),
    },
    { name: "application_failure_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_access_review_decisions_tenant",
      columns: ["tenant_id"],
    },
    {
      name: "idx_access_review_decisions_item",
      columns: ["item_id", "decided_at"],
    },
    {
      name: "idx_access_review_decisions_campaign",
      columns: ["campaign_id"],
    },
    {
      name: "idx_access_review_decisions_decided_by",
      columns: ["decided_by_user_id"],
    },
    {
      name: "idx_access_review_decisions_co_attestor",
      columns: ["co_attesting_user_id"],
    },
    {
      name: "idx_access_review_decisions_kind_reason",
      columns: ["kind", "reason"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "access_review_decisions_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      retainedRecordNoTenantDelete("access_review_decisions"),
    ],
  },
};

export const META_ACCESS_REVIEW_EXCEPTIONS: TableDefinition = {
  schema: "meta",
  name: "access_review_exceptions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "exception_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "access_review_exceptions_exception_id_key" },
      check: "exception_id ~ '^are_[a-z0-9]{8,32}$'",
    },
    {
      name: "item_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "access_review_items",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "campaign_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "access_review_campaigns",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('requested', 'approved', 'rejected', 'expired', 'revoked_early', 'superseded')",
    },
    {
      name: "reason",
      type: "TEXT",
      notNull: true,
      check:
        "reason IN ('emergency_break_glass', 'regulatory_exemption', 'system_account_required', 'contractor_renewal_pending', 'dual_role_business_need', 'audit_trail_required', 'migration_in_progress', 'vendor_support_requirement')",
    },
    { name: "justification", type: "TEXT", notNull: true },
    { name: "requested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "requested_by_user_id", type: "UUID", notNull: true, references: USER_FK },
    { name: "requested_expires_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "approved_at", type: "TIMESTAMPTZ" },
    { name: "approved_by_user_id", type: "UUID", references: USER_FK },
    { name: "approved_justification", type: "TEXT" },
    { name: "granted_expires_at", type: "TIMESTAMPTZ" },
    { name: "rejected_at", type: "TIMESTAMPTZ" },
    { name: "rejected_by_user_id", type: "UUID", references: USER_FK },
    { name: "rejected_reason", type: "TEXT" },
    { name: "expired_at", type: "TIMESTAMPTZ" },
    { name: "revoked_early_at", type: "TIMESTAMPTZ" },
    { name: "revoked_early_by_user_id", type: "UUID", references: USER_FK },
    { name: "revoked_early_reason", type: "TEXT" },
    { name: "superseded_by_exception_id", type: "TEXT" },
    {
      name: "notification_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "notification_count BETWEEN 0 AND 50",
    },
    { name: "last_notification_at", type: "TIMESTAMPTZ" },
    {
      name: "requires_quarterly_reattestation",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "last_reattested_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_access_review_exceptions_item",
      columns: ["item_id"],
    },
    {
      name: "idx_access_review_exceptions_campaign",
      columns: ["campaign_id"],
    },
    {
      name: "idx_access_review_exceptions_tenant_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_access_review_exceptions_granted_expires",
      columns: ["granted_expires_at"],
    },
    {
      name: "idx_access_review_exceptions_requested_by",
      columns: ["requested_by_user_id"],
    },
    {
      name: "idx_access_review_exceptions_approved_by",
      columns: ["approved_by_user_id"],
    },
    {
      name: "idx_access_review_exceptions_rejected_by",
      columns: ["rejected_by_user_id"],
    },
    {
      name: "idx_access_review_exceptions_revoked_early_by",
      columns: ["revoked_early_by_user_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "access_review_exceptions_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      retainedRecordNoTenantDelete("access_review_exceptions"),
    ],
  },
};

export const META_ACCESS_REVIEW_EVIDENCE: TableDefinition = {
  schema: "meta",
  name: "access_review_evidence",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "evidence_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "access_review_evidence_evidence_id_key" },
      check: "evidence_id ~ '^arv_[a-z0-9]{8,32}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "framework",
      type: "TEXT",
      notNull: true,
      check:
        "framework IN ('soc2_type2', 'iso27001', 'hipaa_security_rule', 'pci_dss_v4', 'gdpr_article_32', 'cfr_21_part_11', 'custom')",
    },
    {
      name: "period_start_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("period_start_at"),
    },
    {
      name: "period_end_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("period_end_at"),
    },
    { name: "campaign_ids", type: "JSONB", notNull: true },
    { name: "control_mappings", type: "JSONB", notNull: true },
    {
      name: "total_items_across_campaigns",
      type: "INTEGER",
      notNull: true,
      check: "total_items_across_campaigns >= 0",
    },
    {
      name: "completion_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "completion_rate BETWEEN 0 AND 1",
    },
    {
      name: "keep_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "keep_rate BETWEEN 0 AND 1",
    },
    {
      name: "revoke_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "revoke_rate BETWEEN 0 AND 1",
    },
    {
      name: "auto_revoke_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "auto_revoke_rate BETWEEN 0 AND 1",
    },
    {
      name: "exception_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "exception_rate BETWEEN 0 AND 1",
    },
    {
      name: "strong_attestation_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "strong_attestation_rate BETWEEN 0 AND 1",
    },
    {
      name: "overdue_rate",
      type: "NUMERIC(5, 4)",
      notNull: true,
      check: "overdue_rate BETWEEN 0 AND 1",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('draft', 'compiled', 'sealed', 'submitted_to_auditor', 'accepted_by_auditor', 'rejected_by_auditor')",
    },
    { name: "compiled_at", type: "TIMESTAMPTZ" },
    { name: "sealed_at", type: "TIMESTAMPTZ", check: instantRangeCheck("sealed_at") },
    {
      name: "sealed_sha256",
      type: "CHAR(64)",
      check: "sealed_sha256 IS NULL OR sealed_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "submitted_at", type: "TIMESTAMPTZ" },
    { name: "submitted_to_auditor_id", type: "TEXT" },
    { name: "accepted_at", type: "TIMESTAMPTZ" },
    { name: "rejected_at", type: "TIMESTAMPTZ" },
    { name: "rejected_reason", type: "TEXT" },
    { name: "storage_uri", type: "TEXT" },
    /**
     * TEXT and unreferenced (ADR-0335). The tenth `NOT NULL USER_FK` with a live writer, found by
     * giving this table one: a sealed evidence pack outlives its reviewer, so `ON DELETE RESTRICT`
     * made a departed employee undeletable *because they compiled the pack recording their
     * departure* — ADR-0318's complaint, and a framework audits the attestation precisely because it
     * is history.
     */
    { name: "created_by", type: "TEXT", notNull: true },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_access_review_evidence_tenant_period",
      columns: ["tenant_id", "period_end_at"],
    },
    {
      name: "idx_access_review_evidence_framework_status",
      columns: ["framework", "status"],
    },
    {
      name: "idx_access_review_evidence_created_by",
      columns: ["created_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "access_review_evidence_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      retainedRecordNoTenantDelete("access_review_evidence"),
    ],
  },
};

export const META_WORKFLOW_DEFINITIONS: TableDefinition = {
  schema: "meta",
  name: "workflow_definitions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "definition_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "workflow_definitions_definition_id_key" },
      check: "definition_id ~ '^wfd_[a-z0-9]{8,32}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "definition_key",
      type: "TEXT",
      notNull: true,
      check: "definition_key ~ '^[a-z][a-z0-9_.-]*$'",
    },
    {
      name: "version",
      type: "TEXT",
      notNull: true,
      check: "version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'in_review', 'published', 'deprecated', 'retired')",
    },
    // The contract's cardinality floors, in the database. A `states: '[]'` row was accepted live
    // and then re-parse-failed on read — an ADR-0289 finding the table could simply have refused.
    // Cheap to declare now that ADR-0330 compares a column-level CHECK rather than ignoring it.
    {
      name: "states",
      type: "JSONB",
      notNull: true,
      check: "jsonb_array_length(states) BETWEEN 2 AND 200",
    },
    {
      name: "transitions",
      type: "JSONB",
      notNull: true,
      check: "jsonb_array_length(transitions) BETWEEN 1 AND 500",
    },
    { name: "variables", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "timers", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "signals", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "initial_state",
      type: "TEXT",
      notNull: true,
      check: "initial_state ~ '^[a-z][a-z0-9_]*$'",
    },
    {
      name: "compensation_strategy",
      type: "TEXT",
      notNull: true,
      check:
        "compensation_strategy IN ('immediate_reverse_order', 'parallel', 'manual_review', 'no_compensation')",
    },
    {
      name: "timeout_seconds",
      type: "INTEGER",
      notNull: true,
      check: "timeout_seconds BETWEEN 60 AND 31536000",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      /**
       * TEXT and unreferenced: this records **who did a thing**, which is history and must outlive
       * the actor (ADR-0335). ADR-0331 ruled out compiling definitions from a manifest partly
       * because `createdBy` plus `publishedBy !== createdBy` "would have needed two fabricated
       * constants differing from each other" — so the repo had already observed that a non-person
       * author is the normal case.
       */
      name: "created_by",
      type: "TEXT",
      notNull: true,
    },
    { name: "published_at", type: "TIMESTAMPTZ" },
    {
      /**
       * TEXT **because `created_by` is**, and this is the half that was nearly shipped wrong.
       *
       * `workflow_definitions_four_eyes_check` is `published_by <> created_by`, and Postgres has no
       * `uuid <> text` operator — so leaving this a UUID made the `CREATE TABLE` raise
       * `operator does not exist` and took the **entire bootstrap** with it (statement #0 of 609).
       * Every offline test passed: `meta-schema.test.ts` asserts the emitted SQL as *text*, and a
       * string containing a comparison between two types it cannot evaluate is a perfectly
       * well-formed string. Found by applying it to a real cluster, which is why that step is not
       * optional (CLAUDE.md).
       *
       * So the rule, now enforced by `crossColumnTypeDisagreements` in the test suite: **both sides
       * of a cross-column comparison are one type, or the constraint is not a constraint.** The
       * reference goes for `created_by`'s reason as well — a `RESTRICT` into `meta.users` would make
       * a person undeletable *because* they published a workflow.
       */
      name: "published_by",
      type: "TEXT",
    },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "superseded_by_definition_id", type: "TEXT" },
    {
      name: "source_manifest_sha256",
      type: "CHAR(64)",
      check: "source_manifest_sha256 IS NULL OR source_manifest_sha256 ~ '^[0-9a-f]{64}$'",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "workflow_definitions_tenant_key_version_key",
      columns: ["tenant_id", "definition_key", "version"],
    },
  ],
  // The three rules the contract enforced in `superRefine` and the table did not. Each was proved
  // live by inserting the row it should refuse, before it was declared here.
  constraints: [
    {
      kind: "check",
      name: "workflow_definitions_four_eyes_check",
      // A published row where the author approved their own definition was accepted. Cross-column,
      // so it can only live at the table level.
      expression: "published_by IS NULL OR published_by <> created_by",
    },
    {
      kind: "check",
      name: "workflow_definitions_published_fields_check",
      expression:
        "status <> 'published' OR (published_at IS NOT NULL AND published_by IS NOT NULL)",
    },
    {
      kind: "check",
      name: "workflow_definitions_deprecated_fields_check",
      expression: "status <> 'deprecated' OR deprecated_at IS NOT NULL",
    },
  ],
  indexes: [
    {
      name: "idx_workflow_definitions_tenant_key",
      columns: ["tenant_id", "definition_key"],
    },
    { name: "idx_workflow_definitions_status", columns: ["status"] },
    { name: "idx_workflow_definitions_created_by", columns: ["created_by"] },
    { name: "idx_workflow_definitions_published_by", columns: ["published_by"] },
    {
      // Two **platform-wide** rows could claim one `(definition_key, version)`, because the unique
      // constraint above leads with the nullable `tenant_id` and Postgres treats NULLs as distinct.
      // `resolveChildDefinition` filters published rows by key, version-sorts and takes `[0]`, so
      // two rows both claiming `checkout 1.0.0` resolved to whichever the map iteration reached
      // first. Verified live: the pair was accepted platform-wide and refused tenant-scoped.
      //
      // A partial unique index rather than `UNIQUE NULLS NOT DISTINCT`, which the DDL vocabulary
      // has no spelling for (ADR-0302's rule); `tenant_id IS NULL` is IMMUTABLE, so Postgres
      // accepts it as an index predicate.
      name: "idx_workflow_definitions_platform_key_version",
      columns: ["definition_key", "version"],
      unique: true,
      where: "tenant_id IS NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "workflow_definitions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "workflow_definitions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "workflow_definitions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "workflow_definitions_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_WORKFLOW_INSTANCES: TableDefinition = {
  schema: "meta",
  name: "workflow_instances",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "instance_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "workflow_instances_instance_id_key" },
      check: "instance_id ~ '^wfi_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "definition_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "workflow_definitions",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "definition_key",
      type: "TEXT",
      notNull: true,
      check: "definition_key ~ '^[a-z][a-z0-9_.-]*$'",
    },
    {
      name: "definition_version",
      type: "TEXT",
      notNull: true,
      check: "definition_version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('created', 'running', 'waiting_for_signal', 'waiting_for_timer', 'waiting_for_activity', 'waiting_for_manual', 'suspended', 'completed', 'failed', 'cancelled', 'compensating', 'compensated')",
    },
    {
      name: "current_state",
      type: "TEXT",
      notNull: true,
      check: "current_state ~ '^[a-z][a-z0-9_]*$'",
    },
    { name: "variables", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "related_entity", type: "JSONB" },
    { name: "correlation_key", type: "TEXT" },
    {
      name: "parent_instance_id",
      type: "UUID",
      references: {
        schema: "meta",
        table: "workflow_instances",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "started_by_user_id", type: "UUID", references: USER_FK },
    { name: "started_by_system", type: "TEXT" },
    { name: "last_transition_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "cancelled_at", type: "TIMESTAMPTZ" },
    { name: "cancelled_by_user_id", type: "UUID", references: USER_FK },
    { name: "cancelled_reason", type: "TEXT" },
    { name: "failed_at", type: "TIMESTAMPTZ" },
    { name: "failure_code", type: "TEXT" },
    { name: "failure_message", type: "TEXT" },
    { name: "suspended_at", type: "TIMESTAMPTZ" },
    { name: "suspended_reason", type: "TEXT" },
    { name: "compensation_started_at", type: "TIMESTAMPTZ" },
    { name: "compensation_completed_at", type: "TIMESTAMPTZ" },
    { name: "timeout_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "sequence_cursor",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "sequence_cursor >= 0",
    },
    { name: "awaiting_activity_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "awaiting_signal_names", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "awaiting_timer_names", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    /**
     * The cancellation fence and what it recorded (ADR-0329's instance cancellation).
     *
     * `cancellation_requested_at` **is** the fence, so NULL has to stay available to mean "not
     * requested" — a `DEFAULT now()` would fence every instance at birth. There is deliberately no
     * new instance *status*: `status` carries a CHECK, so unlike an event kind a new value is not
     * an additive change, and the fence being a field is ADR-0315's shape.
     *
     * `cancellation_requested_by` is TEXT and **not** a `meta.users` reference: the value is a
     * user's uuid *or* a system slug, because a scheduled-timeout cancellation has no human in it
     * — ADR-0318's `tenant_tombstones.executed_by` lesson in a second table.
     *
     * `cancellation_disposition` is nullable because an instance nobody asked to cancel has no
     * disposition, and a `NOT NULL DEFAULT` would make one of the two the reading of silence —
     * exactly what the contract refused by giving the field no `z.default()`. No cross-column
     * CHECK ties it to the fence: the projection sets it NULL when a stored event's disposition is
     * unreadable *while* the fence is set, so `requested_at IS NULL OR disposition IS NOT NULL`
     * would reject a legitimately-unreadable row.
     *
     * `cancellation_signalled_activity_ids` is `NOT NULL DEFAULT '[]'`, matching its three
     * `awaiting_*` siblings: "nothing was signalled" and "we do not know what was signalled" are
     * different facts, and a nullable column collapses them (ADR-0317).
     */
    { name: "cancellation_requested_at", type: "TIMESTAMPTZ" },
    { name: "cancellation_requested_by", type: "TEXT" },
    {
      name: "cancellation_disposition",
      type: "TEXT",
      // Inline, and compared since ADR-0330. Satisfied by NULL in Postgres, which is what makes a
      // nullable column with a value CHECK coherent.
      check: "cancellation_disposition IN ('compensate', 'abandon')",
    },
    {
      name: "cancellation_signalled_activity_ids",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_workflow_instances_tenant_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_workflow_instances_definition",
      columns: ["definition_id"],
    },
    {
      name: "idx_workflow_instances_correlation",
      columns: ["tenant_id", "correlation_key"],
    },
    {
      name: "idx_workflow_instances_timeout",
      columns: ["timeout_at"],
    },
    {
      name: "idx_workflow_instances_parent",
      columns: ["parent_instance_id"],
    },
    {
      name: "idx_workflow_instances_started_by",
      columns: ["started_by_user_id"],
    },
    {
      name: "idx_workflow_instances_cancelled_by",
      columns: ["cancelled_by_user_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "workflow_instances_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_WORKFLOW_ACTIVITIES: TableDefinition = {
  schema: "meta",
  name: "workflow_activities",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "activity_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "workflow_activities_activity_id_key" },
      check: "activity_id ~ '^wfa_[a-z0-9]{8,40}$'",
    },
    {
      name: "instance_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "workflow_instances",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "definition_activity_key",
      type: "TEXT",
      notNull: true,
      check: "definition_activity_key ~ '^[a-z][a-z0-9_]*$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('http_call', 'db_read', 'db_write', 'ai_call', 'manual_task', 'child_workflow', 'compensation', 'send_notification', 'audit_emit', 'transformation')",
    },
    { name: "label", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('pending', 'scheduled', 'running', 'succeeded', 'failed', 'cancelled', 'compensated', 'timed_out')",
    },
    {
      name: "attempt_number",
      type: "INTEGER",
      notNull: true,
      check: "attempt_number BETWEEN 1 AND 50",
    },
    {
      name: "max_attempts",
      type: "INTEGER",
      notNull: true,
      check: "max_attempts BETWEEN 1 AND 50",
    },
    { name: "retry_policy", type: "JSONB", notNull: true },
    { name: "scheduled_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "started_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "timeout_seconds",
      type: "INTEGER",
      notNull: true,
      check: "timeout_seconds BETWEEN 1 AND 86400",
    },
    { name: "timeout_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "input_sha256",
      type: "CHAR(64)",
      check: "input_sha256 IS NULL OR input_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "output_sha256",
      type: "CHAR(64)",
      check: "output_sha256 IS NULL OR output_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "error_code", type: "TEXT" },
    { name: "error_message", type: "TEXT" },
    { name: "next_retry_at", type: "TIMESTAMPTZ" },
    {
      name: "compensation_activity_key",
      type: "TEXT",
      check: "compensation_activity_key IS NULL OR compensation_activity_key ~ '^[a-z][a-z0-9_]*$'",
    },
    { name: "compensates_activity_id", type: "TEXT" },
    { name: "child_workflow_instance_id", type: "TEXT" },
    { name: "assigned_to_user_id", type: "UUID", references: USER_FK },
    { name: "completed_by_user_id", type: "UUID", references: USER_FK },
    {
      name: "sequence_cursor",
      type: "INTEGER",
      notNull: true,
      check: "sequence_cursor >= 0",
    },
    { name: "claimed_by", type: "TEXT" },
    { name: "claim_expires_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_workflow_activities_instance_seq",
      columns: ["instance_id", "sequence_cursor"],
    },
    {
      name: "idx_workflow_activities_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_workflow_activities_due",
      columns: ["status", "scheduled_at"],
    },
    {
      name: "idx_workflow_activities_next_retry",
      columns: ["next_retry_at"],
    },
    {
      name: "idx_workflow_activities_timeout",
      columns: ["timeout_at"],
    },
    {
      name: "idx_workflow_activities_assigned_to",
      columns: ["assigned_to_user_id"],
    },
    {
      name: "idx_workflow_activities_completed_by",
      columns: ["completed_by_user_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "workflow_activities_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_WORKFLOW_SIGNALS: TableDefinition = {
  schema: "meta",
  name: "workflow_signals",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "signal_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "workflow_signals_signal_id_key" },
      check: "signal_id ~ '^wfs_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "instance_id",
      type: "UUID",
      references: {
        schema: "meta",
        table: "workflow_instances",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "signal_name",
      type: "TEXT",
      notNull: true,
      check: "signal_name ~ '^[a-z][a-z0-9_.-]*$'",
    },
    { name: "correlation_key", type: "TEXT", notNull: true },
    {
      name: "delivery_guarantee",
      type: "TEXT",
      notNull: true,
      check: "delivery_guarantee IN ('at_most_once', 'at_least_once', 'exactly_once_idempotent')",
    },
    { name: "idempotency_key", type: "TEXT" },
    {
      name: "payload_sha256",
      type: "CHAR(64)",
      check: "payload_sha256 IS NULL OR payload_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "payload_storage_uri", type: "TEXT" },
    {
      name: "payload_size_bytes",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "payload_size_bytes BETWEEN 0 AND 10000000",
    },
    { name: "source_system", type: "TEXT", notNull: true },
    { name: "source_principal_id", type: "UUID", references: USER_FK },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('received', 'matched_to_instance', 'consumed', 'expired', 'rejected')",
    },
    { name: "received_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "matched_at", type: "TIMESTAMPTZ" },
    { name: "consumed_at", type: "TIMESTAMPTZ" },
    { name: "consumed_by_activity_id", type: "TEXT" },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    { name: "expired_at", type: "TIMESTAMPTZ" },
    { name: "rejected_at", type: "TIMESTAMPTZ" },
    {
      name: "rejected_reason",
      type: "TEXT",
      check:
        "rejected_reason IS NULL OR rejected_reason IN ('no_matching_instance', 'instance_terminal', 'signal_not_declared', 'duplicate_idempotency_key', 'payload_schema_mismatch', 'expired_before_match', 'tenant_mismatch')",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      // `instance_id` is the fourth column because **one delivery per instance is the natural
      // key**: `WorkflowSignal.instanceId` is singular and `matchSignalToInstance` returns one id,
      // so a submit correlating to N instances is N signals carrying one idempotency key — which
      // the three-column form refuses outright on the *second* row. Measured live: the fan-out
      // threw `SignalIdempotencyConflict` and one of the two deliveries was lost.
      //
      // Submit-level dedup is unharmed, because `(tenant_id, signal_name, idempotency_key)` is the
      // **prefix** of this index and that is what `PostgresSignalDeduplicator` reads. The fourth
      // column leaves the constraint as the per-delivery race guard it should always have been.
      // NULLs stay DISTINCT in Postgres, so keyless signals remain as unconstrained as before.
      name: "workflow_signals_tenant_name_idempotency_key",
      columns: ["tenant_id", "signal_name", "idempotency_key", "instance_id"],
    },
  ],
  indexes: [
    {
      name: "idx_workflow_signals_correlation",
      columns: ["tenant_id", "correlation_key"],
    },
    {
      name: "idx_workflow_signals_instance",
      columns: ["instance_id"],
    },
    {
      name: "idx_workflow_signals_status",
      columns: ["status"],
    },
    {
      name: "idx_workflow_signals_source_principal",
      columns: ["source_principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "workflow_signals_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_WORKFLOW_TIMERS: TableDefinition = {
  schema: "meta",
  name: "workflow_timers",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "timer_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "workflow_timers_timer_id_key" },
      check: "timer_id ~ '^wft_[a-z0-9]{8,40}$'",
    },
    {
      name: "instance_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "workflow_instances",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "timer_name",
      type: "TEXT",
      notNull: true,
      check: "timer_name ~ '^[a-z][a-z0-9_]*$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check: "kind IN ('absolute_at', 'relative_after', 'cron_schedule', 'business_hours')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('scheduled', 'fired', 'cancelled', 'expired_before_fire')",
    },
    { name: "scheduled_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "fire_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "timezone", type: "TEXT", notNull: true, default: "'UTC'" },
    { name: "cron_expression", type: "TEXT" },
    {
      name: "relative_seconds",
      type: "INTEGER",
      check: "relative_seconds IS NULL OR relative_seconds BETWEEN 1 AND 31536000",
    },
    { name: "fired_at", type: "TIMESTAMPTZ" },
    { name: "cancelled_at", type: "TIMESTAMPTZ" },
    { name: "cancelled_reason", type: "TEXT" },
    { name: "expired_at", type: "TIMESTAMPTZ" },
    { name: "transition_to_trigger", type: "TEXT" },
    {
      name: "fire_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "fire_count BETWEEN 0 AND 1000000",
    },
    { name: "next_fire_at", type: "TIMESTAMPTZ" },
    { name: "claimed_by", type: "TEXT" },
    { name: "claim_expires_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  // `WorkflowTimerSchema`'s nine cross-field clauses, eight of which this table had none of — and
  // three files in `workflow-runtime-pg` cite that schema by name as the authority for exactly
  // these pairings while nothing enforced one of them in SQL. `timer-provenance.ts`' own doc states
  // the class outright: *"writing the kind and omitting its parameter produces a row the contract
  // forbids and the CHECK permits, which is the very class this fix is closing"* — and it closed it
  // at the **writer**, so any second writer or a hand-run UPDATE reopens it. Measured as the
  // non-owner under tenant context: every one of these shapes was ADMITTED.
  //
  // Each clause was taken from the contract and then put through two floors before it was declared
  // here, which is what separates these seventeen from a plausible list:
  //
  //  1. *the contract refuses it* — `safeParse` of the candidate row, not a reading of the source.
  //     Two shapes that look incoherent are **admitted** by `WorkflowTimerSchema` and are therefore
  //     absent below: an `absolute_at` carrying both parameters, and a `business_hours` carrying a
  //     cron expression. The schema has three *requires* clauses and no *surplus* clause, so a
  //     CHECK refusing either would be stricter than the contract — ADR-0373's rule pointing the
  //     other way, and the reason this is eight clauses rather than the twelve a census of
  //     "incoherent rows the database admits" would have produced.
  //  2. *the live writer satisfies it* — ADR-0360's rule, since a constraint the writer can violate
  //     turns a working write into a `23514` inside a transaction. `projectTimers` is pure, so this
  //     is answerable without a database: eleven writer-producible rows across the three statuses
  //     it can reach, each evaluated against each clause.
  //
  // The one clause that fails floor 2 is **`cancelled` requires `cancelled_reason`**, and it is
  // declared rather than enforced because the fix is two levels up. `PostgresTimerStore.upsert`
  // names sixteen columns and `cancelled_reason` is in neither its column list nor its `SET` list,
  // so every cancellation writes NULL; `projectTimers`' `MutableTimer` has no such field to carry;
  // and the two `timer_cancelled` emitters disagree about whether the log holds the fact at all —
  // `cancelInstance` writes `payload.cancelledBy = "instance_cancellation"` while
  // `applyCancelTimer` writes `payload = { timerName }` and names no cause. So a constraint here
  // would refuse every cancellation the engine performs, and substituting a default reason would
  // state a reason nobody gave, which is the one thing `TIMER_PROVENANCE_DEFECTS` refuses by name.
  // The honest fix is a cause on the second emitter and a field on the projection.
  //
  // And one clause of `TimerDefinitionSchema` is inexpressible here for a different reason:
  // `absolute_at` requires `absoluteTimestampVariable`, and **no column holds it** —
  // `absolute_timestamp_variable` occurs nowhere in the catalog and `TimerProvenance` carries
  // `cronExpression`/`relativeSeconds`/`timezone` and not that one. So an `absolute_at` row cannot
  // record which variable it reads its instant from, which is a column-absence finding and not a
  // CHECK.
  //
  // **None of these may be named `<table>_<column>_check`**, because Postgres derives exactly that
  // name for an inline column CHECK referencing one column (ADR-0330, which is why
  // `column-check.ts` has to predict it) — so a table-level constraint taking that shape collides
  // at `CREATE TABLE`. Four of the seventeen did, and the live apply is what found it: two
  // collided immediately and **two name columns that carry no CHECK today**, so those would have
  // applied cleanly and broken the apply the day somebody added one. The parameter pair below is
  // therefore `_cron_parameter_` and `_relative_parameter_` rather than the column names, and
  // `tableConstraintNamesAvoidColumnFamily` fences the shape rather than the present collision.
  constraints: [
    {
      kind: "check",
      name: "workflow_timers_cron_parameter_check",
      expression: "kind <> 'cron_schedule' OR cron_expression IS NOT NULL",
    },
    {
      kind: "check",
      name: "workflow_timers_relative_parameter_check",
      expression: "kind <> 'relative_after' OR relative_seconds IS NOT NULL",
    },
    {
      // The one clause with no discriminator: both operands are NOT NULL, so it is a plain
      // comparison rather than a conditional requirement.
      kind: "check",
      name: "workflow_timers_fire_after_schedule_check",
      expression: "fire_at > scheduled_at",
    },
    {
      // Two contract clauses under one name, following `workflow_definitions_published_fields_check`:
      // both are "the fields this status requires", so they share a remedy and a refusal reads the
      // same either way.
      kind: "check",
      name: "workflow_timers_fired_fields_check",
      expression: "status <> 'fired' OR (fired_at IS NOT NULL AND fire_count >= 1)",
    },
    {
      // Inert rather than load-bearing, and declared for that reason: `projectTimers` sets only
      // `scheduled`, `fired` and `cancelled`, so no writer in the workspace can reach this status —
      // and `expired_at` is in no statement either. It is here because the contract's clause is
      // correct and the next writer to reach the status should meet it rather than discover it.
      kind: "check",
      name: "workflow_timers_expired_fields_check",
      expression: "status <> 'expired_before_fire' OR expired_at IS NOT NULL",
    },
    {
      // `RECURRING_TIMER_KINDS` has one member, so the positive form names `cron_schedule` rather
      // than enumerating the other three — a fifth kind then inherits the bound, which is the safe
      // direction, where a `kind IN (…)` list would silently exempt it.
      kind: "check",
      name: "workflow_timers_single_fire_check",
      expression: "kind = 'cron_schedule' OR fire_count <= 1",
    },
    {
      kind: "check",
      name: "workflow_timers_cron_next_fire_check",
      expression: "kind <> 'cron_schedule' OR status <> 'fired' OR next_fire_at IS NOT NULL",
    },
  ],
  indexes: [
    {
      name: "idx_workflow_timers_instance",
      columns: ["instance_id"],
    },
    {
      name: "idx_workflow_timers_fire_at",
      columns: ["fire_at"],
    },
    {
      name: "idx_workflow_timers_due",
      columns: ["status", "fire_at"],
    },
    {
      name: "idx_workflow_timers_status",
      columns: ["tenant_id", "status"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "workflow_timers_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_WORKFLOW_EVENTS: TableDefinition = {
  schema: "meta",
  name: "workflow_events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "event_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "workflow_events_event_id_key" },
      check: "event_id ~ '^wfe_[a-z0-9]{8,40}$'",
    },
    {
      name: "instance_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "workflow_instances",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "sequence_number",
      type: "INTEGER",
      notNull: true,
      check: "sequence_number BETWEEN 0 AND 1000000000",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      // `instance_cancellation_requested` and `activity_cancelled` are ADR-0329's two new kinds.
      // Inline again, and safely so since ADR-0330: a column-level `check` expression **is**
      // compared now — the probe's `conkey` tells the reconciler which name Postgres chose, so the
      // difference is planned on an empty table and reported with its SQL on a populated one.
      // ADR-0329 had to lift this one constraint to a named table-level form precisely because a
      // column-level expression was never compared, which would have made widening it an invisible
      // migration; that workaround is no longer needed and the catalog is uniform again.
      check:
        "kind IN ('instance_started', 'instance_completed', 'instance_failed', 'instance_cancelled', 'instance_cancellation_requested', 'instance_suspended', 'instance_resumed', 'state_transitioned', 'activity_scheduled', 'activity_started', 'activity_completed', 'activity_failed', 'activity_timed_out', 'activity_cancelled', 'activity_compensated', 'signal_received', 'signal_consumed', 'timer_scheduled', 'timer_fired', 'timer_cancelled', 'variable_updated', 'compensation_started', 'compensation_step_completed', 'compensation_completed', 'manual_action_taken', 'child_workflow_spawned', 'child_workflow_completed')",
    },
    {
      name: "occurred_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("occurred_at"),
    },
    { name: "actor_principal_id", type: "UUID", references: USER_FK },
    { name: "actor_system_id", type: "TEXT" },
    { name: "previous_state", type: "TEXT" },
    { name: "new_state", type: "TEXT" },
    { name: "activity_id", type: "TEXT" },
    { name: "signal_id", type: "TEXT" },
    { name: "timer_id", type: "TEXT" },
    { name: "child_instance_id", type: "TEXT" },
    {
      name: "variable_name",
      type: "TEXT",
      check: "variable_name IS NULL OR variable_name ~ '^[a-z][a-z0-9_]*$'",
    },
    { name: "payload", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "correlation_id", type: "TEXT" },
    { name: "causation_event_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "workflow_events_instance_sequence_key",
      columns: ["instance_id", "sequence_number"],
    },
  ],
  indexes: [
    {
      name: "idx_workflow_events_instance_occurred",
      columns: ["instance_id", "occurred_at"],
    },
    {
      name: "idx_workflow_events_kind",
      columns: ["tenant_id", "kind"],
    },
    {
      name: "idx_workflow_events_actor",
      columns: ["actor_principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "workflow_events_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_LINEAGE_NODES: TableDefinition = {
  schema: "meta",
  name: "lineage_nodes",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "node_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "lineage_nodes_node_id_key" },
      check: "node_id ~ '^lng_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('source_table', 'derived_table', 'dataset', 'ml_model', 'ml_evaluation', 'report', 'dashboard', 'tenant_export', 'ai_call_output', 'search_index_document', 'materialized_view', 'file_artifact', 'aggregation_result', 'redacted_view')",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('active', 'frozen', 'archived', 'purged', 'tombstoned')",
    },
    {
      name: "classification",
      type: "TEXT",
      notNull: true,
      check:
        "classification IN ('public', 'internal', 'confidential', 'pii_personal', 'phi_protected', 'regulated_financial')",
    },
    {
      name: "row_count",
      type: "BIGINT",
      check: "row_count IS NULL OR row_count >= 0",
    },
    {
      name: "column_count",
      type: "INTEGER",
      check: "column_count IS NULL OR column_count BETWEEN 0 AND 10000",
    },
    {
      name: "size_bytes",
      type: "BIGINT",
      check: "size_bytes IS NULL OR size_bytes >= 0",
    },
    {
      name: "content_sha256",
      type: "CHAR(64)",
      check: "content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "storage_uri", type: "TEXT" },
    { name: "external_ref", type: "JSONB" },
    {
      name: "source_package",
      type: "TEXT",
      check: "source_package IS NULL OR source_package ~ '^@crossengin/[a-z][a-z0-9-]*$'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by_user_id", type: "UUID", references: USER_FK },
    { name: "created_by_system", type: "TEXT" },
    { name: "frozen_at", type: "TIMESTAMPTZ" },
    {
      name: "frozen_sha256",
      type: "CHAR(64)",
      check: "frozen_sha256 IS NULL OR frozen_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "purged_at", type: "TIMESTAMPTZ" },
    { name: "tombstoned_at", type: "TIMESTAMPTZ" },
    { name: "retention_until", type: "TIMESTAMPTZ" },
    {
      name: "minimum_k_anonymity",
      type: "INTEGER",
      check: "minimum_k_anonymity IS NULL OR minimum_k_anonymity BETWEEN 1 AND 10000",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_lineage_nodes_tenant_kind", columns: ["tenant_id", "kind"] },
    { name: "idx_lineage_nodes_classification", columns: ["classification"] },
    { name: "idx_lineage_nodes_status", columns: ["status"] },
    { name: "idx_lineage_nodes_retention", columns: ["retention_until"] },
    { name: "idx_lineage_nodes_created_by", columns: ["created_by_user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "lineage_nodes_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "lineage_nodes_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "lineage_nodes_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      {
        name: "lineage_nodes_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_LINEAGE_EDGES: TableDefinition = {
  schema: "meta",
  name: "lineage_edges",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "edge_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "lineage_edges_edge_id_key" },
      check: "edge_id ~ '^lne_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('derived_from', 'joined_with', 'aggregated_from', 'transformed_by', 'redacted_from', 'anonymized_from', 'referenced_by', 'copied_to', 'predicted_by', 'trained_on')",
    },
    {
      name: "source_node_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "lineage_nodes",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "target_node_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "lineage_nodes",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "source_classification",
      type: "TEXT",
      notNull: true,
      check:
        "source_classification IN ('public', 'internal', 'confidential', 'pii_personal', 'phi_protected', 'regulated_financial')",
    },
    {
      name: "target_classification",
      type: "TEXT",
      notNull: true,
      check:
        "target_classification IN ('public', 'internal', 'confidential', 'pii_personal', 'phi_protected', 'regulated_financial')",
    },
    { name: "columns_contributing", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "columns_consumed", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "transform_expression_sha256",
      type: "CHAR(64)",
      check:
        "transform_expression_sha256 IS NULL OR transform_expression_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "row_count_consumed",
      type: "BIGINT",
      check: "row_count_consumed IS NULL OR row_count_consumed >= 0",
    },
    {
      name: "row_count_produced",
      type: "BIGINT",
      check: "row_count_produced IS NULL OR row_count_produced >= 0",
    },
    {
      name: "k_anonymity_achieved",
      type: "INTEGER",
      check: "k_anonymity_achieved IS NULL OR k_anonymity_achieved >= 1",
    },
    { name: "redaction_rules", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "provenance_record_id", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by_user_id", type: "UUID", references: USER_FK },
    { name: "created_by_system", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_lineage_edges_tenant",
      columns: ["tenant_id"],
    },
    {
      name: "idx_lineage_edges_source",
      columns: ["source_node_id"],
    },
    {
      name: "idx_lineage_edges_target",
      columns: ["target_node_id"],
    },
    {
      name: "idx_lineage_edges_kind",
      columns: ["kind"],
    },
    {
      name: "idx_lineage_edges_created_by",
      columns: ["created_by_user_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "lineage_edges_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "lineage_edges_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "lineage_edges_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_PROVENANCE_RECORDS: TableDefinition = {
  schema: "meta",
  name: "provenance_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "provenance_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "provenance_records_provenance_id_key" },
      check: "provenance_id ~ '^prv_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "operation_kind",
      type: "TEXT",
      notNull: true,
      check:
        "operation_kind IN ('ingest', 'transform', 'join', 'aggregate', 'redact', 'anonymize', 'train', 'evaluate', 'predict', 'export', 'query', 'index', 'ai_inference', 'copy_to_region', 'tombstone')",
    },
    {
      name: "edge_kind",
      type: "TEXT",
      check:
        "edge_kind IS NULL OR edge_kind IN ('derived_from', 'joined_with', 'aggregated_from', 'transformed_by', 'redacted_from', 'anonymized_from', 'referenced_by', 'copied_to', 'predicted_by', 'trained_on')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "actor_principal_id", type: "UUID", references: USER_FK },
    { name: "actor_system_id", type: "TEXT" },
    {
      name: "actor_package",
      type: "TEXT",
      check: "actor_package IS NULL OR actor_package ~ '^@crossengin/[a-z][a-z0-9-]*$'",
    },
    { name: "input_node_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "output_node_ids", type: "JSONB", notNull: true },
    {
      name: "operation_parameters_sha256",
      type: "CHAR(64)",
      check:
        "operation_parameters_sha256 IS NULL OR operation_parameters_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "operation_code_sha256",
      type: "CHAR(64)",
      check: "operation_code_sha256 IS NULL OR operation_code_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "related_workflow_instance_id", type: "TEXT" },
    { name: "related_activity_id", type: "TEXT" },
    { name: "related_job_run_id", type: "TEXT" },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check: "outcome IN ('succeeded', 'partial_succeeded', 'failed', 'rolled_back')",
    },
    {
      name: "duration_ms",
      type: "INTEGER",
      check: "duration_ms IS NULL OR duration_ms BETWEEN 0 AND 86400000",
    },
    {
      name: "rows_read",
      type: "BIGINT",
      check: "rows_read IS NULL OR rows_read >= 0",
    },
    {
      name: "rows_written",
      type: "BIGINT",
      check: "rows_written IS NULL OR rows_written >= 0",
    },
    { name: "error_code", type: "TEXT" },
    { name: "error_message", type: "TEXT" },
    { name: "rolled_back_at", type: "TIMESTAMPTZ" },
    { name: "rolled_back_reason", type: "TEXT" },
    { name: "caused_by_provenance_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_provenance_records_tenant_occurred",
      columns: ["tenant_id", "occurred_at"],
    },
    {
      name: "idx_provenance_records_operation",
      columns: ["operation_kind"],
    },
    {
      name: "idx_provenance_records_outcome",
      columns: ["outcome"],
    },
    {
      name: "idx_provenance_records_actor",
      columns: ["actor_principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "provenance_records_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "provenance_records_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "provenance_records_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_DATA_SUBJECTS: TableDefinition = {
  schema: "meta",
  name: "data_subjects",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "subject_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "data_subjects_subject_id_key" },
      check: "subject_id ~ '^ds_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "primary_identifier_kind",
      type: "TEXT",
      notNull: true,
      check:
        "primary_identifier_kind IN ('email_address', 'user_id', 'external_user_id', 'patient_mrn', 'national_id', 'tax_id', 'phone_e164', 'device_fingerprint', 'ip_address', 'pseudonymous_id')",
    },
    {
      name: "primary_identifier_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "primary_identifier_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "alternate_identifiers", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "is_verified", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "verified_at", type: "TIMESTAMPTZ" },
    {
      name: "verification_method",
      type: "TEXT",
      check:
        "verification_method IS NULL OR verification_method IN ('email_link', 'phone_otp', 'in_app_re_authentication', 'government_id_check', 'in_person')",
    },
    { name: "first_seen_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "last_seen_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "node_occurrence_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "node_occurrence_count >= 0",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "data_subjects_tenant_primary_identifier_key",
      columns: ["tenant_id", "primary_identifier_kind", "primary_identifier_sha256"],
    },
  ],
  indexes: [
    {
      name: "idx_data_subjects_tenant_kind",
      columns: ["tenant_id", "primary_identifier_kind"],
    },
    {
      name: "idx_data_subjects_last_seen",
      columns: ["last_seen_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "data_subjects_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_SUBJECT_NODE_OCCURRENCES: TableDefinition = {
  schema: "meta",
  name: "subject_node_occurrences",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "occurrence_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "subject_node_occurrences_occurrence_id_key",
      },
      check: "occurrence_id ~ '^sno_[a-z0-9]{8,40}$'",
    },
    {
      name: "subject_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "data_subjects",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "node_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "lineage_nodes",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "first_observed_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "last_observed_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "occurrence_count",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "occurrence_count >= 1",
    },
    { name: "columns_containing", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    {
      name: "derived_through_edge_ids",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "subject_node_occurrences_subject_node_key",
      columns: ["subject_id", "node_id"],
    },
  ],
  indexes: [
    {
      name: "idx_subject_node_occurrences_subject",
      columns: ["subject_id"],
    },
    {
      name: "idx_subject_node_occurrences_node",
      columns: ["node_id"],
    },
    {
      name: "idx_subject_node_occurrences_tenant",
      columns: ["tenant_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "subject_node_occurrences_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_SUBJECT_ACCESS_REQUESTS: TableDefinition = {
  schema: "meta",
  name: "subject_access_requests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "request_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "subject_access_requests_request_id_key" },
      check: "request_id ~ '^sar_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    // Nullable since ADR-0595: the deployment names a subject by a keyed digest of a `dataSubject`
    // identifier (the four `subject_*` / `digest_key_version` columns at the end), never by a
    // `meta.data_subjects` registry row, which nothing writes.
    {
      name: "subject_id",
      type: "UUID",
      references: {
        schema: "meta",
        table: "data_subjects",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "legal_basis",
      type: "TEXT",
      notNull: true,
      check:
        "legal_basis IN ('gdpr_article_15', 'gdpr_article_20', 'gdpr_article_17', 'ccpa_right_to_know', 'lgpd_article_18', 'pipeda_principle_9', 'uae_data_protection_law', 'custom_contract_obligation')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('submitted', 'verified', 'in_progress', 'partial_complete', 'complete', 'rejected', 'deferred')",
    },
    { name: "submitted_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // Nullable since ADR-0595. Since ADR-0600 the request route takes it, optionally, as the
    // requester's email for the Article 12(3) extension notice; it is the tenant's working record and
    // goes with the tenant on erasure.
    { name: "submitted_by_contact", type: "TEXT" },
    { name: "deadline_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "verified_at", type: "TIMESTAMPTZ" },
    { name: "in_progress_at", type: "TIMESTAMPTZ" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "rejected_at", type: "TIMESTAMPTZ" },
    { name: "rejected_reason", type: "TEXT" },
    { name: "deferred_until", type: "TIMESTAMPTZ" },
    { name: "deferral_reason", type: "TEXT" },
    {
      name: "requested_format",
      type: "TEXT",
      notNull: true,
      check:
        "requested_format IN ('json', 'ndjson', 'csv', 'pdf_report', 'machine_readable_archive')",
    },
    { name: "include_derived_data", type: "BOOLEAN", notNull: true, default: "true" },
    {
      name: "node_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "node_count >= 0",
    },
    {
      name: "edge_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "edge_count >= 0",
    },
    {
      name: "bytes_produced",
      type: "BIGINT",
      check: "bytes_produced IS NULL OR bytes_produced >= 0",
    },
    {
      name: "bundle_sha256",
      type: "CHAR(64)",
      check: "bundle_sha256 IS NULL OR bundle_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "bundle_storage_uri", type: "TEXT" },
    {
      name: "bundle_encryption_key_fingerprint",
      type: "CHAR(64)",
      check:
        "bundle_encryption_key_fingerprint IS NULL OR bundle_encryption_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    { name: "delivered_at", type: "TIMESTAMPTZ" },
    {
      name: "download_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "download_count >= 0",
    },
    {
      name: "max_downloads",
      type: "INTEGER",
      notNull: true,
      default: "3",
      check: "max_downloads BETWEEN 1 AND 10",
    },
    { name: "notes", type: "TEXT" },
    // ADR-0595. Every column below is nullable and every CHECK rides on its own ADD COLUMN, so an
    // already-applied database gains them in one planned pass with no manual SQL.
    //
    // The subject, as a `dataSubject` identifier field and a keyed digest of its value under the
    // credential pepper's version `digest_key_version` — never the value, which fulfilment supplies
    // again and proves against the digest.
    {
      name: "subject_entity",
      type: "TEXT",
      check: "subject_entity ~ '^[A-Z][A-Za-z0-9]{0,119}$'",
    },
    {
      name: "subject_field",
      type: "TEXT",
      check: "subject_field ~ '^[a-z][a-z0-9_]{0,119}$'",
    },
    {
      name: "subject_identifier_digest",
      type: "CHAR(64)",
      check: "subject_identifier_digest ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "digest_key_version",
      type: "INTEGER",
      check: "digest_key_version >= 1",
    },
    // Who performed each act: `meta.users` ids carried with no foreign key (ADR-0335 — an act's actor
    // is a record of the past and must not make the actor undeletable).
    { name: "submitted_by", type: "TEXT", check: uuidShapeCheck("submitted_by") },
    { name: "verified_by", type: "TEXT", check: uuidShapeCheck("verified_by") },
    { name: "completed_by", type: "TEXT", check: uuidShapeCheck("completed_by") },
    { name: "rejected_by", type: "TEXT", check: uuidShapeCheck("rejected_by") },
    // Article 12(3)'s extension, applied to `deadline_at` in place with these three as its trace
    // (ADR-0387's decision for `meta.gdpr_deletion_requests`, for its reason: every reader of the
    // deadline then reads the commitment in force).
    {
      name: "deadline_extended_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("deadline_extended_at"),
    },
    { name: "deadline_extended_by", type: "TEXT", check: uuidShapeCheck("deadline_extended_by") },
    {
      name: "deadline_extension_reason",
      type: "TEXT",
      check: "char_length(deadline_extension_reason) BETWEEN 1 AND 500",
    },
    // ADR-0600. The IANA zone the deadline was counted in — the receipt day and the closing day are
    // that zone's calendar days — so the contract can recompute the cap exactly. NULL is a request
    // counted in UTC before the zone was recorded.
    {
      name: "deadline_time_zone",
      type: "TEXT",
      check: "deadline_time_zone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'",
    },
    // When the Article 12(3) notice of the extension was queued for the requester's email, in the
    // extension's own transaction. The address is `submitted_by_contact`, read when the notice is sent.
    {
      name: "extension_notice_queued_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("extension_notice_queued_at"),
    },
    // ADR-0659: when the Article 12(3) deadline sweep reported this request's late answer. An answer is
    // terminal, so once its lateness is reported nothing about the row can become a new finding; the
    // sweep's late read and the due-work probe skip a reported one, so a company whose only late
    // answers have been reported is no longer visited every hour for ever. NULL on every row the sweep
    // has not reported, which is every unanswered request and every answer in time.
    {
      name: "late_answer_reported_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("late_answer_reported_at"),
    },
  ],
  primaryKey: ["id"],
  // ADR-0600: the pairings `SubjectAccessRequestSchema` refuses, held by the table too, so a row an
  // `UPDATE` by hand leaves in a state the contract refuses is refused at the write rather than turning
  // the request unreadable at its next read. Each is a clause the contract already refuses (checked by
  // `safeParse` in the test beside it), so none is stricter than the reader. On a populated table the
  // reconciler cannot prove they hold and reports each with its `ALTER` rather than planning it
  // (ADR-0363) — standing manual SQL on an upgraded deployment, never a broken apply. Named for what
  // they pair, never `<table>_<column>_check`, which is the family Postgres derives for a column CHECK.
  constraints: [
    {
      // The extension is one act: when and why together; by whom and the notice only with it; and
      // never before receipt.
      kind: "check",
      name: "subject_access_requests_extension_fields_check",
      expression:
        "(deadline_extended_at IS NULL) = (deadline_extension_reason IS NULL)" +
        " AND (deadline_extended_at IS NOT NULL OR (deadline_extended_by IS NULL AND extension_notice_queued_at IS NULL))" +
        " AND (deadline_extended_at IS NULL OR deadline_extended_at >= submitted_at)",
    },
    {
      // Four-eyes: the verifier is not the submitter. Both sides are TEXT (invariant 4).
      kind: "check",
      name: "subject_access_requests_four_eyes_check",
      expression: "verified_by IS NULL OR submitted_by IS NULL OR verified_by <> submitted_by",
    },
    {
      // A request past `verified` was verified first.
      kind: "check",
      name: "subject_access_requests_verified_first_check",
      expression:
        "status NOT IN ('in_progress', 'partial_complete', 'complete') OR verified_at IS NOT NULL",
    },
    {
      // What each answer records: a complete export its completion and digest, a partial one its
      // digest, a refusal its instant and a reason that states something (Art. 12(4)). `btrim` strips
      // spaces only, so this admits a tab-only reason the contract refuses — looser, never stricter.
      kind: "check",
      name: "subject_access_requests_answer_fields_check",
      expression:
        "(status <> 'complete' OR (completed_at IS NOT NULL AND bundle_sha256 IS NOT NULL))" +
        " AND (status <> 'partial_complete' OR bundle_sha256 IS NOT NULL)" +
        " AND (status <> 'rejected' OR (rejected_at IS NOT NULL AND rejected_reason IS NOT NULL AND char_length(btrim(rejected_reason)) > 0))" +
        " AND (status <> 'deferred' OR (deferred_until IS NOT NULL AND deferral_reason IS NOT NULL))",
    },
    {
      // A subject named by digest is named by all four facts, and a request names its subject one way
      // or the other.
      kind: "check",
      name: "subject_access_requests_subject_named_check",
      expression:
        "((subject_entity IS NULL) = (subject_field IS NULL)" +
        " AND (subject_field IS NULL) = (subject_identifier_digest IS NULL)" +
        " AND (subject_identifier_digest IS NULL) = (digest_key_version IS NULL))" +
        " AND (subject_identifier_digest IS NOT NULL OR subject_id IS NOT NULL)",
    },
  ],
  indexes: [
    {
      name: "idx_subject_access_requests_tenant_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_subject_access_requests_deadline",
      columns: ["deadline_at"],
    },
    {
      name: "idx_subject_access_requests_subject",
      columns: ["subject_id"],
    },
    {
      name: "idx_subject_access_requests_legal_basis",
      columns: ["legal_basis"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "subject_access_requests_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      // A tenant cannot destroy the record of a request it owed an answer to (ADR-0595): a deleted
      // pending request is one the deadline sweep would never report.
      tenantUndeletableRecord("subject_access_requests"),
    ],
  },
};

export const META_RATE_LIMIT_POLICIES: TableDefinition = {
  schema: "meta",
  name: "rate_limit_policies",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "policy_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "rate_limit_policies_policy_id_key" },
      check: "policy_id ~ '^rlp_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "label", type: "TEXT", notNull: true },
    { name: "description", type: "TEXT", notNull: true },
    {
      name: "version",
      type: "TEXT",
      notNull: true,
      check: "version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('draft', 'active', 'paused', 'deprecated', 'retired')",
    },
    {
      name: "algorithm",
      type: "TEXT",
      notNull: true,
      check:
        "algorithm IN ('token_bucket', 'leaky_bucket', 'fixed_window', 'sliding_window', 'sliding_window_log', 'concurrent_request')",
    },
    { name: "algorithm_params", type: "JSONB", notNull: true },
    { name: "scope", type: "JSONB", notNull: true },
    {
      name: "overage_handling",
      type: "TEXT",
      notNull: true,
      check:
        "overage_handling IN ('hard_block', 'soft_throttle_delay', 'queue_and_serve', 'allow_with_overage_billing', 'allow_with_warning')",
    },
    {
      name: "priority_override",
      type: "TEXT",
      notNull: true,
      default: "'none'",
      check:
        "priority_override IN ('none', 'critical_only', 'high_and_above', 'elevated_principals')",
    },
    {
      name: "soft_throttle_delay_ms_per_overage",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "soft_throttle_delay_ms_per_overage BETWEEN 0 AND 60000",
    },
    {
      name: "queue_max_wait_ms",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "queue_max_wait_ms BETWEEN 0 AND 300000",
    },
    {
      name: "response_code",
      type: "INTEGER",
      notNull: true,
      check: "response_code IN (429, 503)",
    },
    {
      name: "include_retry_after_header",
      type: "BOOLEAN",
      notNull: true,
      default: "true",
    },
    {
      name: "include_rate_limit_headers",
      type: "BOOLEAN",
      notNull: true,
      default: "true",
    },
    { name: "problem_type_uri", type: "TEXT" },
    { name: "enabled_routes", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "excluded_routes", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "exempt_principal_ids", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "exempt_api_key_prefixes", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "activated_at", type: "TIMESTAMPTZ" },
    { name: "activated_by", type: "UUID", references: USER_FK },
    { name: "deprecated_at", type: "TIMESTAMPTZ" },
    { name: "superseded_by_policy_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_rate_limit_policies_tenant_status", columns: ["tenant_id", "status"] },
    { name: "idx_rate_limit_policies_algorithm", columns: ["algorithm"] },
    { name: "idx_rate_limit_policies_created_by", columns: ["created_by"] },
    { name: "idx_rate_limit_policies_activated_by", columns: ["activated_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "rate_limit_policies_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "rate_limit_policies_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "rate_limit_policies_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "rate_limit_policies_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_QUOTA_DEFINITIONS: TableDefinition = {
  schema: "meta",
  name: "quota_definitions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "quota_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "quota_definitions_quota_id_key" },
      check: "quota_id ~ '^rlq_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "label", type: "TEXT", notNull: true },
    {
      name: "target",
      type: "TEXT",
      notNull: true,
      check:
        "target IN ('api_requests', 'ai_tokens', 'storage_bytes', 'compute_seconds', 'notification_dispatches', 'search_queries', 'report_runs', 'ml_training_minutes', 'webhook_deliveries', 'rows_exported')",
    },
    {
      name: "quota_class",
      type: "TEXT",
      notNull: true,
      check: "quota_class IN ('free_tier', 'starter', 'pro', 'enterprise', 'internal', 'custom')",
    },
    {
      name: "period",
      type: "TEXT",
      notNull: true,
      check: "period IN ('minute', 'hour', 'day', 'week', 'month', 'billing_period', 'lifetime')",
    },
    { name: "hard_limit", type: "BIGINT", notNull: true, check: "hard_limit >= 0" },
    {
      name: "soft_limit",
      type: "BIGINT",
      check: "soft_limit IS NULL OR soft_limit >= 0",
    },
    { name: "overage_allowed", type: "BOOLEAN", notNull: true, default: "false" },
    {
      name: "overage_unit_price_cents",
      type: "BIGINT",
      check: "overage_unit_price_cents IS NULL OR overage_unit_price_cents >= 0",
    },
    {
      name: "applies_after_plan_switch_seconds",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "applies_after_plan_switch_seconds BETWEEN 0 AND 86400",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "created_by", type: "UUID", notNull: true, references: USER_FK },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_quota_definitions_tenant_class", columns: ["tenant_id", "quota_class"] },
    { name: "idx_quota_definitions_target", columns: ["target"] },
    { name: "idx_quota_definitions_created_by", columns: ["created_by"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "quota_definitions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "quota_definitions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "quota_definitions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_QUOTA_USAGE: TableDefinition = {
  schema: "meta",
  name: "quota_usage",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "usage_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "quota_usage_usage_id_key" },
      check: "usage_id ~ '^rlu_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "quota_definition_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "quota_definitions",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    {
      name: "target",
      type: "TEXT",
      notNull: true,
      check:
        "target IN ('api_requests', 'ai_tokens', 'storage_bytes', 'compute_seconds', 'notification_dispatches', 'search_queries', 'report_runs', 'ml_training_minutes', 'webhook_deliveries', 'rows_exported')",
    },
    {
      name: "period",
      type: "TEXT",
      notNull: true,
      check: "period IN ('minute', 'hour', 'day', 'week', 'month', 'billing_period', 'lifetime')",
    },
    { name: "period_start_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "period_end_at", type: "TIMESTAMPTZ" },
    {
      name: "consumed_units",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "consumed_units >= 0",
    },
    { name: "soft_limit_breached_at", type: "TIMESTAMPTZ" },
    { name: "hard_limit_breached_at", type: "TIMESTAMPTZ" },
    {
      name: "overage_units_consumed",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "overage_units_consumed >= 0",
    },
    { name: "overage_billed_at", type: "TIMESTAMPTZ" },
    { name: "last_updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "quota_usage_tenant_quota_period_key",
      columns: ["tenant_id", "quota_definition_id", "period_start_at"],
    },
  ],
  indexes: [
    {
      name: "idx_quota_usage_tenant_target_period",
      columns: ["tenant_id", "target", "period_start_at"],
    },
    {
      name: "idx_quota_usage_quota_definition",
      columns: ["quota_definition_id"],
    },
    {
      name: "idx_quota_usage_hard_breach",
      columns: ["hard_limit_breached_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "quota_usage_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_RATE_LIMIT_DECISIONS: TableDefinition = {
  schema: "meta",
  name: "rate_limit_decisions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "decision_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "rate_limit_decisions_decision_id_key" },
      check: "decision_id ~ '^rld_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    /**
     * The `rlp_` identifier of the policy whose terms were applied, **declared** by the deployment
     * rather than referenced into `meta.rate_limit_policies` (ADR-0335).
     *
     * It was `UUID REFERENCES meta.rate_limit_policies(id) ON DELETE RESTRICT`, which has had
     * exactly one writable value since Phase 1 — NULL — because that table has never held a row. So
     * `api-gateway-pg`'s checker hardcoded both columns to NULL and a persisted decision could never
     * name the policy it applied. ADR-0334 left open whether the fix is a store or a declaration;
     * four facts in this repository answer it, none of them an opinion:
     *
     * - `RouteDefinition.rateLimitPolicyId` already exists as `^rlp_` TEXT, at ~20 construction
     *   sites, read by nothing. Which policy governs a route is a property of the route, and a route
     *   is compiled.
     * - **This catalog already spells a policy reference as TEXT almost everywhere.**
     *   `meta.gateway_routes.rate_limit_policy_id` — the one table persisting *which policy governs
     *   this route* — is TEXT with a `^rlp_` check and no foreign key, as are
     *   `meta.throttle_events` (for both ids), `meta.autoscaling_events` and `meta.backup_records`.
     *   Only this table and `meta.rate_limit_exceptions` used the surrogate.
     * - A policy *store* could not write a row today: `created_by` is NOT NULL into `meta.users`,
     *   and `status = 'active'` demands `activatedBy !== createdBy` — two fabricated distinct UUIDs,
     *   which is ADR-0331's refused argument one notch more absolute.
     * - The limit itself was a constructor argument on a class nothing constructed, so a stored
     *   limit would have been a second copy of a number with no first copy.
     *
     * TEXT also keeps the *other* future open: if policies are ever authored into
     * `meta.rate_limit_policies`, a decision row still only needs the identifier, which is stable
     * across both. The UUID surrogate foreclosed the declared answer and was empty in the authored
     * one. `quota_definition_id` is **dropped** rather than re-typed, because unlike a policy it has
     * no declaration site anywhere — no route, manifest or contract field carries an `rlq_` id — so
     * TEXT would be the same hole in a different type.
     */
    {
      name: "policy_id",
      type: "TEXT",
      check: "policy_id IS NULL OR policy_id ~ '^rlp_[a-z0-9]{8,40}$'",
    },
    { name: "scope_key", type: "TEXT", notNull: true },
    /**
     * TEXT and unreferenced (ADR-0335), for ADR-0318's and ADR-0321's reason plus one this table
     * adds: `USER_FK` is `ON DELETE RESTRICT` into `meta.users`, and **a principal is very often not
     * a `meta.users` row at all**. `subjectToUuid` derives an id from the IdP's subject at request
     * time, so for every JWT principal the reference was unsatisfiable by construction, not merely
     * by `meta.users` being empty. Measured live as a non-owner with the registry empty:
     *
     *   ERROR:  insert or update on table "rate_limit_decisions" violates foreign key constraint
     *           "rate_limit_decisions_principal_id_fkey"
     *   DETAIL:  Key is not present in table "users".
     *
     * And that rejection escaped the whole gateway: `GatewayRuntime.handleRequest` runs its 17
     * stages with no try/catch, so one resolvable principal took down **every** request rather than
     * losing one audit row.
     */
    { name: "principal_id", type: "TEXT" },
    {
      name: "api_key_prefix",
      type: "TEXT",
      check: "api_key_prefix IS NULL OR api_key_prefix ~ '^ce_(live|test)_[A-Za-z0-9]{8}$'",
    },
    // `route` holds the route's **operationId**, which its sibling
    // `meta.gateway_pipeline_executions.route_operation_id` says outright and this name does not
    // (ADR-0355). It is not a path and cannot be: `RouteDefinition` carries `pathSegments` of
    // literal/parameter/wildcard objects, the only consumer of that array compiles them to a
    // `RegExp`, and no path renderer exists in the workspace — so a `per_route` policy written as
    // `/v1/invoices/*` could never match a stored `invoice.list`.
    { name: "route", type: "TEXT" },
    { name: "decided_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check:
        "outcome IN ('allowed', 'allowed_with_warning', 'throttled_soft_delayed', 'denied_rate_limit_exceeded', 'denied_quota_exceeded', 'denied_concurrent_limit', 'denied_global_limit', 'denied_circuit_open', 'bypassed_critical_priority', 'bypassed_exempt_principal')",
    },
    {
      name: "cost_units",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "cost_units >= 1",
    },
    { name: "limit_total", type: "BIGINT", notNull: true, check: "limit_total >= 0" },
    {
      name: "remaining_after",
      type: "BIGINT",
      notNull: true,
      check: "remaining_after >= 0",
    },
    { name: "reset_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "retry_after_seconds",
      type: "INTEGER",
      check: "retry_after_seconds IS NULL OR retry_after_seconds >= 0",
    },
    {
      name: "soft_throttle_delay_ms",
      type: "INTEGER",
      check: "soft_throttle_delay_ms IS NULL OR soft_throttle_delay_ms >= 0",
    },
    { name: "applied_headers", type: "JSONB" },
    { name: "problem_details", type: "JSONB" },
    { name: "bypass_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_rate_limit_decisions_tenant_decided",
      columns: ["tenant_id", "decided_at"],
    },
    {
      name: "idx_rate_limit_decisions_policy",
      columns: ["policy_id"],
    },

    {
      name: "idx_rate_limit_decisions_outcome",
      columns: ["outcome"],
    },
    {
      name: "idx_rate_limit_decisions_scope_key",
      columns: ["scope_key"],
    },
    {
      name: "idx_rate_limit_decisions_principal",
      columns: ["principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "rate_limit_decisions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "rate_limit_decisions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "rate_limit_decisions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_RATE_LIMIT_EXCEPTIONS: TableDefinition = {
  schema: "meta",
  name: "rate_limit_exceptions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "exception_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "rate_limit_exceptions_exception_id_key" },
      check: "exception_id ~ '^rle_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "policy_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "rate_limit_policies",
        column: "id",
        onDelete: "RESTRICT",
      },
    },
    { name: "scope_key", type: "TEXT", notNull: true },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('principal_overage', 'tenant_burst_allowance', 'scheduled_event_uplift', 'compliance_override', 'incident_response_bypass', 'load_test_temporary')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('requested', 'approved', 'active', 'expired', 'rejected', 'revoked_early')",
    },
    {
      name: "multiplier",
      type: "NUMERIC(8, 4)",
      notNull: true,
      check: "multiplier BETWEEN 0.1 AND 100",
    },
    {
      name: "additive_burst",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "additive_burst BETWEEN 0 AND 1000000",
    },
    { name: "justification", type: "TEXT", notNull: true },
    { name: "requested_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "requested_by", type: "UUID", notNull: true, references: USER_FK },
    { name: "approved_at", type: "TIMESTAMPTZ" },
    { name: "approved_by", type: "UUID", references: USER_FK },
    { name: "rejected_at", type: "TIMESTAMPTZ" },
    { name: "rejected_by", type: "UUID", references: USER_FK },
    { name: "rejected_reason", type: "TEXT" },
    { name: "activated_at", type: "TIMESTAMPTZ" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "revoked_early_at", type: "TIMESTAMPTZ" },
    { name: "revoked_early_by", type: "UUID", references: USER_FK },
    { name: "revoked_early_reason", type: "TEXT" },
    { name: "related_incident_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_rate_limit_exceptions_tenant_status",
      columns: ["tenant_id", "status"],
    },
    {
      name: "idx_rate_limit_exceptions_policy_scope",
      columns: ["policy_id", "scope_key"],
    },
    {
      name: "idx_rate_limit_exceptions_expires",
      columns: ["expires_at"],
    },
    {
      name: "idx_rate_limit_exceptions_requested_by",
      columns: ["requested_by"],
    },
    {
      name: "idx_rate_limit_exceptions_approved_by",
      columns: ["approved_by"],
    },
    {
      name: "idx_rate_limit_exceptions_rejected_by",
      columns: ["rejected_by"],
    },
    {
      name: "idx_rate_limit_exceptions_revoked_early_by",
      columns: ["revoked_early_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "rate_limit_exceptions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "rate_limit_exceptions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "rate_limit_exceptions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "rate_limit_exceptions_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_THROTTLE_EVENTS: TableDefinition = {
  schema: "meta",
  name: "throttle_events",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "event_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "throttle_events_event_id_key" },
      check: "event_id ~ '^rlt_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('hard_limit_hit', 'soft_limit_hit', 'burst_consumed', 'quota_period_reset', 'policy_activated', 'policy_deactivated', 'exception_approved', 'exception_expired', 'circuit_opened', 'circuit_closed')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "policy_id", type: "TEXT" },
    { name: "quota_definition_id", type: "TEXT" },
    { name: "exception_id", type: "TEXT" },
    { name: "scope_key", type: "TEXT" },
    {
      name: "related_decision_outcome",
      type: "TEXT",
      check:
        "related_decision_outcome IS NULL OR related_decision_outcome IN ('allowed', 'allowed_with_warning', 'throttled_soft_delayed', 'denied_rate_limit_exceeded', 'denied_quota_exceeded', 'denied_concurrent_limit', 'denied_global_limit', 'denied_circuit_open', 'bypassed_critical_priority', 'bypassed_exempt_principal')",
    },
    { name: "actor_principal_id", type: "UUID", references: USER_FK },
    { name: "actor_system_id", type: "TEXT" },
    { name: "payload", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    {
      name: "notification_dispatched",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "incident_declared",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "related_incident_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_throttle_events_tenant_occurred",
      columns: ["tenant_id", "occurred_at"],
    },
    {
      name: "idx_throttle_events_kind",
      columns: ["kind"],
    },
    {
      name: "idx_throttle_events_actor",
      columns: ["actor_principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "throttle_events_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "throttle_events_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "throttle_events_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_GATEWAY_ROUTES: TableDefinition = {
  schema: "meta",
  name: "gateway_routes",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "route_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "gateway_routes_route_id_key" },
      check: "route_id ~ '^rt_[a-z0-9]{8,40}$'",
    },
    {
      name: "operation_id",
      type: "TEXT",
      notNull: true,
      check: "operation_id ~ '^[a-z][a-zA-Z0-9._]*$'",
    },
    {
      name: "method",
      type: "TEXT",
      notNull: true,
      check:
        "method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT')",
    },
    { name: "path_segments", type: "JSONB", notNull: true },
    {
      name: "api_version",
      type: "TEXT",
      notNull: true,
      check: "api_version ~ '^v[0-9]+$'",
    },
    { name: "is_deprecated", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "deprecated_since", type: "TIMESTAMPTZ", check: instantRangeCheck("deprecated_since") },
    { name: "sunset_at", type: "TIMESTAMPTZ", check: instantRangeCheck("sunset_at") },
    { name: "successor_operation_id", type: "TEXT" },
    {
      name: "required_scopes",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
    },
    {
      name: "rate_limit_policy_id",
      type: "TEXT",
      check: "rate_limit_policy_id IS NULL OR rate_limit_policy_id ~ '^rlp_[a-z0-9]{8,40}$'",
    },
    {
      name: "idempotency_required",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "request_schema_sha256",
      type: "CHAR(64)",
      check: "request_schema_sha256 IS NULL OR request_schema_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "response_schema_sha256",
      type: "CHAR(64)",
      check: "response_schema_sha256 IS NULL OR response_schema_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      /**
       * TEXT and unreferenced: this records **who did a thing**, which is history and must outlive the actor (ADR-0335). The strongest of the six: a route is registered by the *process* at boot, and
       * `upsert(route, createdByUserId)` has exactly one caller in the workspace — its own test. There
       * is no person in this story at any point.
       */
      name: "created_by",
      type: "TEXT",
      notNull: true,
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "gateway_routes_method_version_operation_key",
      columns: ["method", "api_version", "operation_id"],
    },
  ],
  indexes: [
    {
      name: "idx_gateway_routes_version_method",
      columns: ["api_version", "method"],
    },
    {
      name: "idx_gateway_routes_sunset",
      columns: ["sunset_at"],
    },
    {
      name: "idx_gateway_routes_created_by",
      columns: ["created_by"],
    },
  ],
};

export const META_GATEWAY_IDEMPOTENCY_RECORDS: TableDefinition = {
  schema: "meta",
  name: "gateway_idempotency_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "record_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "gateway_idempotency_records_record_id_key",
      },
      check: "record_id ~ '^idem_[A-Za-z0-9_-]{8,64}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "operation_id", type: "TEXT", notNull: true },
    {
      name: "method",
      type: "TEXT",
      notNull: true,
      check: "method IN ('POST', 'PUT', 'PATCH', 'DELETE')",
    },
    {
      name: "idempotency_key",
      type: "TEXT",
      notNull: true,
      check: "idempotency_key ~ '^[A-Za-z0-9_.:-]{8,255}$'",
    },
    {
      name: "request_hash_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "request_hash_sha256 ~ '^[0-9a-f]{64}$'",
    },
    /**
     * TEXT and unreferenced (ADR-0335), for ADR-0318's and ADR-0321's reason plus one this table
     * adds: `USER_FK` is `ON DELETE RESTRICT` into `meta.users`, and **a principal is very often not
     * a `meta.users` row at all**. `subjectToUuid` derives an id from the IdP's subject at request
     * time, so for every JWT principal the reference was unsatisfiable by construction, not merely
     * by `meta.users` being empty. Measured live as a non-owner with the registry empty:
     *
     *   ERROR:  insert or update on table "rate_limit_decisions" violates foreign key constraint
     *           "rate_limit_decisions_principal_id_fkey"
     *   DETAIL:  Key is not present in table "users".
     *
     * And that rejection escaped the whole gateway: `GatewayRuntime.handleRequest` runs its 17
     * stages with no try/catch, so one resolvable principal took down **every** request rather than
     * losing one audit row.
     */
    { name: "principal_id", type: "TEXT" },
    { name: "received_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('in_progress', 'completed_success', 'completed_error', 'expired')",
    },
    {
      name: "response_status",
      type: "INTEGER",
      check: "response_status IS NULL OR response_status BETWEEN 100 AND 599",
    },
    {
      name: "response_sha256",
      type: "CHAR(64)",
      check: "response_sha256 IS NULL OR response_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "response_storage_uri", type: "TEXT" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "error_code", type: "TEXT" },
    { name: "error_message", type: "TEXT" },
    // The replay. Without these a completed key replayed its status and an empty body, so a client
    // retrying a create learned that it had succeeded and not what it had created. Both nullable
    // with no default: NULL is "no body was retained" (a row written before these columns, or a
    // response over the gateway's stored-body cap), which the replay says in a header rather than
    // inventing an empty body.
    {
      name: "response_headers",
      type: "JSONB",
      check: "jsonb_typeof(response_headers) = 'object'",
    },
    { name: "response_body", type: "BYTEA" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "gateway_idempotency_records_tenant_op_key",
      columns: ["tenant_id", "operation_id", "idempotency_key"],
    },
  ],
  indexes: [
    {
      name: "idx_gateway_idempotency_expires",
      columns: ["expires_at"],
    },
    {
      name: "idx_gateway_idempotency_principal",
      columns: ["principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "gateway_idempotency_records_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_GATEWAY_PIPELINE_EXECUTIONS: TableDefinition = {
  schema: "meta",
  name: "gateway_pipeline_executions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "request_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "gateway_pipeline_executions_request_id_key",
      },
      check: "request_id ~ '^req_[A-Za-z0-9_-]{8,64}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "started_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("started_at"),
    },
    {
      name: "completed_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("completed_at"),
    },
    {
      name: "total_duration_ms",
      type: "INTEGER",
      notNull: true,
      check: "total_duration_ms BETWEEN 0 AND 300000",
    },
    {
      name: "final_stage",
      type: "TEXT",
      notNull: true,
      check:
        "final_stage IN ('receive', 'parse_request', 'validate_tls', 'parse_auth_credential', 'authenticate', 'resolve_principal', 'match_route', 'negotiate_version', 'negotiate_content', 'check_idempotency', 'check_rate_limit', 'validate_request_signature', 'validate_request_schema', 'dispatch_handler', 'transform_response', 'apply_security_headers', 'emit_audit')",
    },
    {
      name: "final_outcome",
      type: "TEXT",
      notNull: true,
      check:
        "final_outcome IN ('pass', 'deny', 'short_circuit_replay', 'redirect', 'fallthrough', 'error')",
    },
    {
      name: "final_response_status",
      type: "INTEGER",
      notNull: true,
      check: "final_response_status BETWEEN 100 AND 599",
    },
    { name: "stages", type: "JSONB", notNull: true },
    {
      name: "auth_outcome",
      type: "TEXT",
      notNull: true,
      check:
        "auth_outcome IN ('anonymous', 'authenticated', 'credential_malformed', 'credential_not_found', 'invalid_signature', 'expired_token', 'not_yet_valid_token', 'audience_mismatch', 'issuer_mismatch', 'tenant_mismatch', 'principal_not_found', 'principal_disabled', 'principal_locked', 'scope_insufficient', 'mfa_required', 'weak_tls_rejected', 'scheme_not_supported', 'credential_unrecognized', 'required_claim_absent')",
    },
    {
      name: "route_match_outcome",
      type: "TEXT",
      check:
        "route_match_outcome IS NULL OR route_match_outcome IN ('matched', 'no_route', 'method_not_allowed', 'version_not_supported', 'deprecated_version', 'sunset_version')",
    },
    {
      name: "idempotency_outcome",
      type: "TEXT",
      check:
        "idempotency_outcome IS NULL OR idempotency_outcome IN ('no_key_required', 'no_key_provided', 'first_seen', 'replay_hit_match', 'replay_hit_mismatch', 'replay_in_progress', 'replay_expired', 'replay_not_allowed_for_method')",
    },
    /**
     * TEXT and unreferenced (ADR-0335), for ADR-0318's and ADR-0321's reason plus one this table
     * adds: `USER_FK` is `ON DELETE RESTRICT` into `meta.users`, and **a principal is very often not
     * a `meta.users` row at all**. `subjectToUuid` derives an id from the IdP's subject at request
     * time, so for every JWT principal the reference was unsatisfiable by construction, not merely
     * by `meta.users` being empty. Measured live as a non-owner with the registry empty:
     *
     *   ERROR:  insert or update on table "rate_limit_decisions" violates foreign key constraint
     *           "rate_limit_decisions_principal_id_fkey"
     *   DETAIL:  Key is not present in table "users".
     *
     * And that rejection escaped the whole gateway: `GatewayRuntime.handleRequest` runs its 17
     * stages with no try/catch, so one resolvable principal took down **every** request rather than
     * losing one audit row.
     */
    { name: "principal_id", type: "TEXT", check: uuidShapeCheck("principal_id") },
    { name: "route_operation_id", type: "TEXT" },
    {
      name: "resolved_api_version",
      type: "TEXT",
      check: "resolved_api_version IS NULL OR resolved_api_version ~ '^v[0-9]+$'",
    },
    { name: "correlation_id", type: "TEXT" },
    { name: "rate_limit_decision_id", type: "TEXT" },
    {
      name: "bytes_in",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "bytes_in >= 0",
    },
    {
      name: "bytes_out",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "bytes_out >= 0",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_gateway_pipeline_tenant_started",
      columns: ["tenant_id", "started_at"],
    },
    {
      name: "idx_gateway_pipeline_final_outcome",
      columns: ["final_outcome"],
    },
    {
      name: "idx_gateway_pipeline_auth_outcome",
      columns: ["auth_outcome"],
    },
    {
      name: "idx_gateway_pipeline_principal",
      columns: ["principal_id"],
    },
    {
      name: "idx_gateway_pipeline_operation",
      columns: ["route_operation_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "gateway_pipeline_executions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "gateway_pipeline_executions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "gateway_pipeline_executions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_FEATURE_FLAG_TARGETING_RULES: TableDefinition = {
  schema: "meta",
  name: "feature_flag_targeting_rules",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "rule_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "feature_flag_targeting_rules_rule_id_key",
      },
      check: "rule_id ~ '^ftr_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    /**
     * The flag's **contract** id (`ff_…`), referencing `meta.feature_flags.flag_id` (ADR-0335).
     *
     * It was `UUID REFERENCES meta.feature_flags(id)` — the surrogate key — while
     * `TargetingRule.flagId` is `^ff_[a-z0-9]{8,32}$`, so the only value any store could supply was
     * rejected at the bind:
     *
     *   ERROR:  invalid input syntax for type uuid: "ff_checkout1"
     *
     * ADR-0289's class, and the **third** instance in this table family: `records.ts` had already
     * named the fix for the sibling kill-switch table and nobody carried it across. The reference
     * points at `flag_id` rather than `id` because that is the column a rule's author holds, and the
     * unique constraint ADR-0300 added to it is what makes it referenceable.
     */
    {
      name: "flag_id",
      type: "TEXT",
      notNull: true,
      check: "flag_id ~ '^ff_[a-z0-9]{8,32}$'",
      references: {
        schema: "meta",
        table: "feature_flags",
        column: "flag_id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "priority",
      type: "INTEGER",
      notNull: true,
      check: "priority BETWEEN 0 AND 1000",
    },
    { name: "label", type: "TEXT", notNull: true },
    { name: "condition", type: "JSONB", notNull: true },
    {
      name: "served_variant_key",
      type: "TEXT",
      check: "served_variant_key IS NULL OR served_variant_key ~ '^[a-z][a-z0-9_]*$'",
    },
    { name: "served_value_json", type: "TEXT" },
    { name: "is_exclusion", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "description", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // TEXT and unreferenced (ADR-0335): the same class as the columns Lane A's census named. With
    // the type above fixed by hand, this was the very next refusal —
    //   DETAIL: Key (created_by)=(…) is not present in table "users".
    // — and the sibling column `armed_by_user_id` on the kill-switch table had already been made
    // UUID-with-no-reference for exactly this reason.
    { name: "created_by", type: "TEXT", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_feature_flag_targeting_rules_flag_priority",
      columns: ["flag_id", "priority"],
    },
    {
      name: "idx_feature_flag_targeting_rules_tenant",
      columns: ["tenant_id"],
    },
    {
      name: "idx_feature_flag_targeting_rules_created_by",
      columns: ["created_by"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "feature_flag_targeting_rules_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "feature_flag_targeting_rules_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "feature_flag_targeting_rules_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_FEATURE_FLAG_KILL_SWITCHES: TableDefinition = {
  schema: "meta",
  name: "feature_flag_kill_switches",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "kill_switch_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "feature_flag_kill_switches_kill_switch_id_key",
      },
      check: "kill_switch_id ~ '^fks_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      // TEXT, not a `meta.feature_flags` foreign key. `KillSwitch.flagId` is an `ff_…` contract id
      // and `meta.feature_flags` has no column for one — only a UUID surrogate and a TEXT `key` —
      // so a UUID FK here made the table unable to store the only kill switches anything produces,
      // exactly as `declared_by` did for `meta.incidents` (ADR-0289). Matches
      // `slo_enforcement_actions.flag_id` and `feature_flag_evaluations.flag_id`, so the row the
      // SLO loop writes and the row it refers to finally name a flag the same way.
      name: "flag_id",
      type: "TEXT",
      notNull: true,
      check: "flag_id ~ '^ff_[a-z0-9]{8,32}$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('armed', 'triggered_active', 'released', 'expired')",
    },
    {
      name: "trigger_kind",
      type: "TEXT",
      notNull: true,
      check:
        "trigger_kind IN ('manual_admin', 'incident_response', 'security_event', 'data_quality_alert', 'performance_degradation', 'vendor_outage', 'compliance_directive', 'automated_metric_breach')",
    },
    { name: "justification", type: "TEXT", notNull: true },
    { name: "armed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      // UUID, because the contract types every actor on a kill switch as one — but *not* a
      // `meta.users` foreign key. Measured: the SLO loop arms its own rollback as the configured
      // `systemActorUserId`, which is a well-formed UUID that nothing creates a user row for, so the
      // insert failed with a foreign-key violation and the table could not store the only kill
      // switches anything produces. The ADR-0289 `declared_by` defect, with the type already right
      // and only the reference wrong. Four-eyes between these ids is still enforced, by
      // `KillSwitchSchema` — which is where a rule comparing two columns can live and a CHECK
      // constraint cannot.
      name: "armed_by_user_id",
      type: "UUID",
      notNull: true,
    },
    { name: "triggered_at", type: "TIMESTAMPTZ" },
    // The remaining actors lose their reference for the same reason.
    { name: "triggered_by_user_id", type: "UUID" },
    { name: "co_triggered_by_user_id", type: "UUID" },
    { name: "co_triggered_at", type: "TIMESTAMPTZ" },
    { name: "expires_at", type: "TIMESTAMPTZ" },
    { name: "released_at", type: "TIMESTAMPTZ" },
    { name: "released_by_user_id", type: "UUID" },
    { name: "released_reason", type: "TEXT" },
    { name: "expired_at", type: "TIMESTAMPTZ" },
    { name: "related_incident_id", type: "TEXT" },
    { name: "overridden_value_json", type: "TEXT", notNull: true },
    { name: "impact_scope_notes", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_feature_flag_kill_switches_flag_status",
      columns: ["flag_id", "status"],
    },
    {
      name: "idx_feature_flag_kill_switches_tenant",
      columns: ["tenant_id"],
    },
    {
      name: "idx_feature_flag_kill_switches_armed_by",
      columns: ["armed_by_user_id"],
    },
    {
      name: "idx_feature_flag_kill_switches_triggered_by",
      columns: ["triggered_by_user_id"],
    },
    {
      name: "idx_feature_flag_kill_switches_co_triggered_by",
      columns: ["co_triggered_by_user_id"],
    },
    {
      name: "idx_feature_flag_kill_switches_released_by",
      columns: ["released_by_user_id"],
    },
    {
      name: "idx_feature_flag_kill_switches_expires",
      columns: ["expires_at"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "feature_flag_kill_switches_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "feature_flag_kill_switches_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "feature_flag_kill_switches_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
      {
        name: "feature_flag_kill_switches_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_config_write', true) = 'on'",
      },
    ],
  },
};

export const META_FEATURE_FLAG_EVALUATIONS: TableDefinition = {
  schema: "meta",
  name: "feature_flag_evaluations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "evaluation_id",
      type: "TEXT",
      notNull: true,
      unique: {
        constraintName: "feature_flag_evaluations_evaluation_id_key",
      },
      check: "evaluation_id ~ '^fev_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "flag_key",
      type: "TEXT",
      notNull: true,
      check: "flag_key ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$'",
    },
    { name: "flag_id", type: "TEXT" },
    {
      name: "flag_version",
      type: "TEXT",
      check: "flag_version IS NULL OR flag_version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'",
    },
    {
      name: "environment",
      type: "TEXT",
      notNull: true,
      check: "environment IN ('preview', 'staging', 'production', 'sandbox')",
    },
    { name: "principal_id", type: "UUID", references: USER_FK },
    { name: "session_id", type: "TEXT" },
    { name: "evaluated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "evaluation_latency_us",
      type: "INTEGER",
      notNull: true,
      check: "evaluation_latency_us BETWEEN 0 AND 10000000",
    },
    {
      name: "reason",
      type: "TEXT",
      notNull: true,
      check:
        "reason IN ('default_returned', 'kill_switch_active', 'flag_not_found', 'flag_archived', 'flag_paused', 'flag_disabled_for_environment', 'specific_principal_match', 'specific_tenant_match', 'tenant_attribute_match', 'principal_attribute_match', 'percentage_bucket_match', 'segment_match', 'custom_predicate_match', 'exclusion_rule_hit', 'fallthrough_to_default', 'error_returned_default', 'expired_returned_default', 'all_users_match', 'rollout_bucket_match')",
    },
    { name: "matched_rule_id", type: "TEXT" },
    { name: "matched_segment_id", type: "TEXT" },
    { name: "served_variant_key", type: "TEXT" },
    { name: "served_value_json", type: "TEXT", notNull: true },
    { name: "kill_switch_id", type: "TEXT" },
    {
      name: "bucketing_value_sha256",
      type: "CHAR(64)",
      check: "bucketing_value_sha256 IS NULL OR bucketing_value_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "request_id", type: "TEXT" },
    { name: "correlation_id", type: "TEXT" },
    { name: "is_sampled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "error_code", type: "TEXT" },
    { name: "error_message", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_feature_flag_evaluations_tenant_evaluated",
      columns: ["tenant_id", "evaluated_at"],
    },
    {
      name: "idx_feature_flag_evaluations_flag_key",
      columns: ["flag_key"],
    },
    {
      name: "idx_feature_flag_evaluations_reason",
      columns: ["reason"],
    },
    {
      name: "idx_feature_flag_evaluations_principal",
      columns: ["principal_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "feature_flag_evaluations_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "feature_flag_evaluations_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "feature_flag_evaluations_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_FEATURE_FLAG_CHANGES: TableDefinition = {
  schema: "meta",
  name: "feature_flag_changes",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "change_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "feature_flag_changes_change_id_key" },
      check: "change_id ~ '^fch_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "flag_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "feature_flags",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "flag_key",
      type: "TEXT",
      notNull: true,
      check: "flag_key ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$'",
    },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('flag_created', 'flag_updated_metadata', 'flag_activated', 'flag_paused', 'flag_archived', 'default_value_changed', 'killed_value_changed', 'variant_added', 'variant_removed', 'variant_weight_changed', 'targeting_rule_added', 'targeting_rule_removed', 'targeting_rule_updated', 'rollout_stage_advanced', 'rollout_stage_paused', 'rollout_rolled_back', 'kill_switch_armed', 'kill_switch_triggered', 'kill_switch_released', 'segment_added', 'segment_updated', 'owner_transferred', 'expires_at_extended')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "actor_user_id", type: "UUID", references: USER_FK },
    { name: "actor_system_id", type: "TEXT" },
    { name: "co_actor_user_id", type: "UUID", references: USER_FK },
    { name: "co_actor_attested_at", type: "TIMESTAMPTZ" },
    { name: "before_value_json", type: "TEXT" },
    { name: "after_value_json", type: "TEXT" },
    { name: "change_reason", type: "TEXT", notNull: true },
    { name: "related_deployment_id", type: "TEXT" },
    { name: "related_incident_id", type: "TEXT" },
    { name: "related_targeting_rule_id", type: "TEXT" },
    { name: "related_kill_switch_id", type: "TEXT" },
    {
      name: "outcome",
      type: "TEXT",
      notNull: true,
      check: "outcome IN ('succeeded', 'rolled_back', 'blocked_by_policy', 'blocked_by_four_eyes')",
    },
    {
      name: "required_four_eyes",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    {
      name: "four_eyes_attested",
      type: "BOOLEAN",
      notNull: true,
      default: "false",
    },
    { name: "blocked_reason", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_feature_flag_changes_flag_occurred",
      columns: ["flag_id", "occurred_at"],
    },
    {
      name: "idx_feature_flag_changes_tenant",
      columns: ["tenant_id"],
    },
    {
      name: "idx_feature_flag_changes_kind",
      columns: ["kind"],
    },
    {
      name: "idx_feature_flag_changes_actor",
      columns: ["actor_user_id"],
    },
    {
      name: "idx_feature_flag_changes_co_actor",
      columns: ["co_actor_user_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "feature_flag_changes_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "feature_flag_changes_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "feature_flag_changes_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_CRYPTO_KEYS: TableDefinition = {
  schema: "meta",
  name: "crypto_keys",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "key_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "crypto_keys_key_id_key" },
      check: "key_id ~ '^key_(hmac-sha256|ed25519)_[0-9A-HJKMNP-TV-Z]{26}$'",
    },
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "algorithm",
      type: "TEXT",
      notNull: true,
      check: "algorithm IN ('hmac-sha256', 'ed25519')",
    },
    {
      name: "purpose",
      type: "TEXT",
      notNull: true,
      check:
        "purpose IN ('pack_signing', 'webhook_signing', 'evidence_sealing', 'tombstone_anchoring')",
    },
    { name: "public_key_base64", type: "TEXT" },
    {
      name: "fingerprint_sha256",
      type: "CHAR(64)",
      check: "fingerprint_sha256 IS NULL OR fingerprint_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "key_version",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "key_version >= 1",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'active'",
      check: "status IN ('active', 'rotating', 'revoked')",
    },
    {
      name: "rotated_from_key_id",
      type: "UUID",
      references: {
        schema: "meta",
        table: "crypto_keys",
        column: "id",
        onDelete: "SET NULL",
      },
    },
    { name: "created_by_user_id", type: "UUID", references: USER_FK },
    {
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
    { name: "rotated_at", type: "TIMESTAMPTZ" },
    { name: "revoked_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_crypto_keys_tenant", columns: ["tenant_id"] },
    { name: "idx_crypto_keys_purpose", columns: ["purpose"] },
    { name: "idx_crypto_keys_status", columns: ["status"] },
    { name: "idx_crypto_keys_rotated_from", columns: ["rotated_from_key_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "crypto_keys_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "crypto_keys_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "crypto_keys_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_key_write', true) = 'on'",
      },
      {
        name: "crypto_keys_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_key_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_key_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("crypto_keys"),
    ],
  },
};

export const META_CRYPTO_AUDIT: TableDefinition = {
  schema: "meta",
  name: "crypto_audit",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    {
      name: "key_id",
      type: "TEXT",
      check: "key_id IS NULL OR key_id ~ '^key_(hmac-sha256|ed25519)_[0-9A-HJKMNP-TV-Z]{26}$'",
    },
    {
      name: "algorithm",
      type: "TEXT",
      check: "algorithm IS NULL OR algorithm IN ('hmac-sha256', 'ed25519')",
    },
    {
      name: "purpose",
      type: "TEXT",
      check:
        "purpose IS NULL OR purpose IN ('pack_signing', 'webhook_signing', 'evidence_sealing', 'tombstone_anchoring')",
    },
    {
      name: "operation",
      type: "TEXT",
      notNull: true,
      check:
        "operation IN ('sign', 'verify', 'hmac', 'verify_hmac', 'hash', 'create_key', 'rotate_key', 'destroy_key', 'get_public')",
    },
    { name: "principal_user_id", type: "UUID", references: USER_FK },
    { name: "succeeded", type: "BOOLEAN", notNull: true },
    { name: "error_message", type: "TEXT" },
    {
      name: "duration_ms",
      type: "INTEGER",
      notNull: true,
      check: "duration_ms >= 0",
    },
    {
      name: "performed_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
    },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_crypto_audit_tenant", columns: ["tenant_id"] },
    { name: "idx_crypto_audit_key", columns: ["key_id"] },
    { name: "idx_crypto_audit_operation", columns: ["operation"] },
    { name: "idx_crypto_audit_performed_at", columns: ["performed_at"] },
    { name: "idx_crypto_audit_principal", columns: ["principal_user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "crypto_audit_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "crypto_audit_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "crypto_audit_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      tenantUndeletableRecord("crypto_audit"),
    ],
  },
};

export const META_ARCHITECT_SESSIONS: TableDefinition = {
  schema: "meta",
  name: "architect_sessions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "session_id", type: "TEXT", notNull: true },
    { name: "model", type: "TEXT", notNull: true },
    { name: "system_prompt_sha256", type: "CHAR(64)" },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "ended_at", type: "TIMESTAMPTZ" },
    {
      name: "turn_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "turn_count >= 0",
    },
    {
      name: "input_tokens",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "input_tokens >= 0",
    },
    {
      name: "output_tokens",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "output_tokens >= 0",
    },
    {
      name: "cached_input_tokens",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "cached_input_tokens >= 0",
    },
    {
      name: "cost_usd",
      type: "NUMERIC(12, 6)",
      notNull: true,
      default: "0",
      check: "cost_usd >= 0",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "architect_sessions_tenant_session_key",
      columns: ["tenant_id", "session_id"],
    },
  ],
  indexes: [
    { name: "idx_architect_sessions_tenant_started", columns: ["tenant_id", "started_at"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "architect_sessions_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_ARCHITECT_MESSAGES: TableDefinition = {
  schema: "meta",
  name: "architect_messages",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "session_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "architect_sessions", column: "id" },
    },
    {
      name: "turn_index",
      type: "INTEGER",
      notNull: true,
      check: "turn_index >= 0",
    },
    {
      name: "message_index",
      type: "INTEGER",
      notNull: true,
      check: "message_index >= 0",
    },
    {
      name: "role",
      type: "TEXT",
      notNull: true,
      check: "role IN ('system', 'user', 'assistant', 'tool')",
    },
    { name: "content", type: "TEXT", notNull: true },
    { name: "tool_call_id", type: "TEXT" },
    { name: "tool_uses", type: "JSONB" },
    {
      name: "input_tokens",
      type: "INTEGER",
      check: "input_tokens IS NULL OR input_tokens >= 0",
    },
    {
      name: "output_tokens",
      type: "INTEGER",
      check: "output_tokens IS NULL OR output_tokens >= 0",
    },
    {
      name: "cached_input_tokens",
      type: "INTEGER",
      check: "cached_input_tokens IS NULL OR cached_input_tokens >= 0",
    },
    {
      name: "cost_usd",
      type: "NUMERIC(12, 6)",
      check: "cost_usd IS NULL OR cost_usd >= 0",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_architect_messages_session",
      columns: ["session_id", "turn_index", "message_index"],
    },
    { name: "idx_architect_messages_tenant_created", columns: ["tenant_id", "created_at"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "architect_messages_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_ARCHITECT_TOOL_INVOCATIONS: TableDefinition = {
  schema: "meta",
  name: "architect_tool_invocations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "session_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "architect_sessions", column: "id" },
    },
    {
      name: "message_id",
      type: "UUID",
      references: { schema: "meta", table: "architect_messages", column: "id" },
    },
    { name: "tool_call_id", type: "TEXT", notNull: true },
    { name: "tool_name", type: "TEXT", notNull: true },
    { name: "input", type: "JSONB", notNull: true },
    { name: "output", type: "TEXT", notNull: true },
    { name: "is_error", type: "BOOLEAN", notNull: true, default: "false" },
    {
      name: "duration_ms",
      type: "INTEGER",
      check: "duration_ms IS NULL OR duration_ms >= 0",
    },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_architect_tool_invocations_session", columns: ["session_id", "started_at"] },
    { name: "idx_architect_tool_invocations_tool_name", columns: ["tool_name"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "architect_tool_invocations_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

export const META_ARCHITECT_PROPOSALS: TableDefinition = {
  schema: "meta",
  name: "architect_proposals",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "session_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "architect_sessions", column: "id" },
    },
    {
      name: "tool_invocation_id",
      type: "UUID",
      references: { schema: "meta", table: "architect_tool_invocations", column: "id" },
    },
    { name: "target_path", type: "TEXT", notNull: true },
    { name: "is_new", type: "BOOLEAN", notNull: true },
    { name: "old_hash", type: "CHAR(64)" },
    { name: "new_hash", type: "CHAR(64)", notNull: true },
    {
      name: "entities_added",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "entities_added >= 0",
    },
    {
      name: "entities_removed",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "entities_removed >= 0",
    },
    {
      name: "entities_modified",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "entities_modified >= 0",
    },
    {
      name: "decision",
      type: "TEXT",
      notNull: true,
      check:
        "decision IN ('auto_approved', 'interactive_approved', 'interactive_denied', 'no_changes', 'invalid_manifest')",
    },
    { name: "applied", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "denial_reason", type: "TEXT" },
    { name: "proposed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "decided_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_architect_proposals_session", columns: ["session_id", "proposed_at"] },
    { name: "idx_architect_proposals_target_path", columns: ["target_path"] },
    { name: "idx_architect_proposals_decision", columns: ["decision"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "architect_proposals_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_ARCHITECT_TENANT_COST: TableDefinition = {
  schema: "meta",
  name: "architect_tenant_cost",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "period_key",
      type: "TEXT",
      notNull: true,
      check: "period_key ~ '^[0-9]{4}-[0-9]{2}$'",
    },
    {
      name: "dollars_used",
      type: "NUMERIC(14,6)",
      notNull: true,
      default: "0",
      check: "dollars_used >= 0",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // How much of this month's AI use past the company's allowance has been reported to Stripe as
    // metered usage, in cents of charge (ADR-0526). The reporter sends only the difference.
    {
      name: "overage_billed_cents",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "overage_billed_cents >= 0",
    },
  ],
  primaryKey: ["tenant_id", "period_key"],
  rls: {
    enabled: true,
    policies: [{ name: "architect_tenant_cost_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * The learned correction to the AI cost estimator, per tenant (ADR-0330).
 *
 * **Its own table and not columns on `architect_tenant_cost`**, which is keyed
 * `(tenant_id, period_key)` — a figure stored there resets at every month boundary, which is the
 * forgetting ADR-0311 left open on a monthly cadence instead of a per-restart one. What this
 * measures is a tenant's prompt mix, which has nothing to do with a billing period.
 *
 * `inflation >= 1` is load-bearing rather than decorative: a factor below 1 would *deflate* the
 * estimate, and the estimate feeds a ceiling. `worst_observed` is kept beside the live factor
 * un-relaxed, because once the factor has relaxed "never saw anything bad" and "saw 40x and has
 * been re-measured since" are otherwise the same number. No indexes: the primary key is the only
 * access path either statement uses.
 */
export const META_ARCHITECT_ESTIMATE_INFLATION: TableDefinition = {
  schema: "meta",
  name: "architect_estimate_inflation",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "inflation",
      type: "NUMERIC(12,6)",
      notNull: true,
      default: "1",
      check: "inflation >= 1",
    },
    {
      name: "worst_observed",
      type: "NUMERIC(12,6)",
      notNull: true,
      default: "1",
      check: "worst_observed >= 1",
    },
    {
      name: "observations",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "observations >= 0",
    },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id"],
  rls: {
    enabled: true,
    policies: [
      {
        name: "architect_estimate_inflation_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

export const META_SLO_EVALUATIONS: TableDefinition = {
  schema: "meta",
  name: "slo_evaluations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "evaluation_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "slo_evaluations_evaluation_id_key" },
      check: "evaluation_id ~ '^sloe_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "slo_id", type: "TEXT", notNull: true },
    { name: "surface", type: "TEXT", notNull: true },
    { name: "breached", type: "BOOLEAN", notNull: true },
    {
      name: "worst_severity",
      type: "TEXT",
      check: "worst_severity IS NULL OR worst_severity IN ('sev1', 'sev2', 'sev3', 'sev4', 'sev5')",
    },
    { name: "worst_threshold_id", type: "TEXT" },
    {
      name: "target",
      type: "NUMERIC(8, 6)",
      notNull: true,
      check: "target > 0 AND target <= 1",
    },
    { name: "evaluations", type: "JSONB", notNull: true },
    { name: "evaluated_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_slo_evaluations_tenant_at", columns: ["tenant_id", "evaluated_at"] },
    { name: "idx_slo_evaluations_slo", columns: ["slo_id", "evaluated_at"] },
    { name: "idx_slo_evaluations_breached", columns: ["breached"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "slo_evaluations_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "slo_evaluations_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "slo_evaluations_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_SLO_ENFORCEMENT_ACTIONS: TableDefinition = {
  schema: "meta",
  name: "slo_enforcement_actions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "action_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "slo_enforcement_actions_action_id_key" },
      check: "action_id ~ '^sloa_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "slo_id", type: "TEXT", notNull: true },
    { name: "surface", type: "TEXT", notNull: true },
    {
      name: "signal",
      type: "TEXT",
      notNull: true,
      default: "'availability'",
      check: "signal IN ('availability', 'latency')",
    },
    {
      name: "decision",
      type: "TEXT",
      notNull: true,
      check: "decision IN ('breach_opened', 'breach_ongoing', 'recovered')",
    },
    {
      name: "severity",
      type: "TEXT",
      check: "severity IS NULL OR severity IN ('sev1', 'sev2', 'sev3', 'sev4', 'sev5')",
    },
    {
      name: "incident_id",
      type: "TEXT",
      notNull: true,
      check: "incident_id ~ '^INC-[0-9]{4}-[0-9]{4,8}$'",
    },
    {
      name: "kill_switch_id",
      type: "TEXT",
      check: "kill_switch_id IS NULL OR kill_switch_id ~ '^fks_[a-z0-9]{8,40}$'",
    },
    {
      name: "flag_id",
      type: "TEXT",
      check: "flag_id IS NULL OR flag_id ~ '^ff_[a-z0-9]{8,32}$'",
    },
    { name: "paged", type: "BOOLEAN", notNull: true, default: "false" },
    {
      name: "page_channel_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "page_channel_count >= 0",
    },
    { name: "threshold_id", type: "TEXT" },
    {
      // What became of the declared incident when its signal recovered. Set only on a `recovered`
      // row — the other two decisions have no close-out, and the record schema refuses a row that
      // says otherwise. `failed` is the one worth a column: the incident stays open and nobody was
      // told, which is invisible from the action row without it.
      name: "close_out",
      type: "TEXT",
      check: "close_out IN ('unpersisted', 'cancelled', 'human_owned', 'failed')",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_slo_enforcement_tenant_at", columns: ["tenant_id", "occurred_at"] },
    { name: "idx_slo_enforcement_incident", columns: ["incident_id"] },
    { name: "idx_slo_enforcement_decision", columns: ["decision"] },
    { name: "idx_slo_enforcement_signal", columns: ["signal"] },
    { name: "idx_slo_enforcement_slo", columns: ["slo_id", "occurred_at"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "slo_enforcement_actions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "slo_enforcement_actions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "slo_enforcement_actions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      tenantUndeletableRecord("slo_enforcement_actions"),
    ],
  },
};

export const META_SLO_LATENCY_EVALUATIONS: TableDefinition = {
  schema: "meta",
  name: "slo_latency_evaluations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "evaluation_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "slo_latency_evaluations_evaluation_id_key" },
      check: "evaluation_id ~ '^slle_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "slo_id", type: "TEXT", notNull: true },
    { name: "surface", type: "TEXT", notNull: true },
    { name: "breached", type: "BOOLEAN", notNull: true },
    {
      name: "worst_severity",
      type: "TEXT",
      check: "worst_severity IS NULL OR worst_severity IN ('sev1', 'sev2', 'sev3', 'sev4', 'sev5')",
    },
    { name: "worst_threshold_id", type: "TEXT" },
    {
      name: "worst_percentile",
      type: "TEXT",
      check: "worst_percentile IS NULL OR worst_percentile IN ('p50', 'p95', 'p99')",
    },
    {
      name: "sample_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "sample_count >= 0",
    },
    { name: "breaches", type: "JSONB", notNull: true },
    { name: "evaluated_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_slo_latency_eval_tenant_at", columns: ["tenant_id", "evaluated_at"] },
    { name: "idx_slo_latency_eval_slo", columns: ["slo_id", "evaluated_at"] },
    { name: "idx_slo_latency_eval_breached", columns: ["breached"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "slo_latency_evaluations_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "slo_latency_evaluations_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "slo_latency_evaluations_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
    ],
  },
};

export const META_OPERATE_ENTITY_RECORDS: TableDefinition = {
  schema: "meta",
  name: "operate_entity_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "entity",
      type: "TEXT",
      notNull: true,
      check: "entity ~ '^[A-Za-z][A-Za-z0-9_]{0,62}$'",
    },
    {
      name: "record_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(record_id) BETWEEN 1 AND 200",
    },
    { name: "document", type: "JSONB", notNull: true },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "operate_entity_records_tenant_entity_record_key",
      columns: ["tenant_id", "entity", "record_id"],
    },
  ],
  indexes: [{ name: "idx_operate_entity_records_tenant_entity", columns: ["tenant_id", "entity"] }],
  // `PostgresEntityStore` creates one partial unique expression index per declared `unique` field
  // of the manifest it serves (`DOCUMENT_RUNTIME_INDEX_PREFIX`), because one shared table cannot
  // carry per-entity DDL any other way.
  runtimeIndexPrefix: "operate_entity_records_rt_",
  rls: {
    enabled: true,
    policies: [{ name: "operate_entity_records_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_OPERATE_ENTITY_LINKS: TableDefinition = {
  schema: "meta",
  name: "operate_entity_links",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "left_entity",
      type: "TEXT",
      notNull: true,
      check: "left_entity ~ '^[A-Za-z][A-Za-z0-9_]{0,62}$'",
    },
    {
      name: "right_entity",
      type: "TEXT",
      notNull: true,
      check: "right_entity ~ '^[A-Za-z][A-Za-z0-9_]{0,62}$'",
    },
    {
      name: "left_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(left_id) BETWEEN 1 AND 200",
    },
    {
      name: "right_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(right_id) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "operate_entity_links_unique",
      columns: ["tenant_id", "left_entity", "right_entity", "left_id", "right_id"],
    },
  ],
  indexes: [
    {
      name: "idx_operate_entity_links_left",
      columns: ["tenant_id", "left_entity", "right_entity", "left_id"],
    },
    {
      name: "idx_operate_entity_links_right",
      columns: ["tenant_id", "left_entity", "right_entity", "right_id"],
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "operate_entity_links_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_OPERATE_SEQUENCES: TableDefinition = {
  schema: "meta",
  name: "operate_sequences",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "sequence_name",
      type: "TEXT",
      notNull: true,
      check: "char_length(sequence_name) BETWEEN 1 AND 120",
    },
    {
      name: "period_key",
      type: "TEXT",
      notNull: true,
      check: "char_length(period_key) BETWEEN 1 AND 32",
    },
    { name: "current_value", type: "BIGINT", notNull: true, default: "0" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "operate_sequences_tenant_name_period_key",
      columns: ["tenant_id", "sequence_name", "period_key"],
    },
  ],
  indexes: [{ name: "idx_operate_sequences_tenant_name", columns: ["tenant_id", "sequence_name"] }],
  rls: {
    enabled: true,
    policies: [{ name: "operate_sequences_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_OPERATE_TENANT_SETTINGS: TableDefinition = {
  schema: "meta",
  name: "operate_tenant_settings",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "settings", type: "JSONB", notNull: true, default: "'{}'::jsonb" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_by", type: "TEXT" },
  ],
  primaryKey: ["tenant_id"],
  rls: {
    enabled: true,
    policies: [{ name: "operate_tenant_settings_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_TENANT_RESIDENCY_PROFILES: TableDefinition = {
  schema: "meta",
  name: "tenant_residency_profiles",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "profile", type: "JSONB", notNull: true },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_by", type: "TEXT" },
  ],
  primaryKey: ["tenant_id"],
  rls: {
    enabled: true,
    policies: [
      { name: "tenant_residency_profiles_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

export const META_BILLING_SUBSCRIPTIONS: TableDefinition = {
  schema: "meta",
  name: "billing_subscriptions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true },
    { name: "plan_id", type: "TEXT", notNull: true },
    { name: "status", type: "TEXT", notNull: true },
    { name: "current_period_end", type: "TIMESTAMPTZ" },
    { name: "trial_end", type: "TIMESTAMPTZ" },
    { name: "max_records_per_entity", type: "INTEGER" },
    { name: "features", type: "JSONB" },
    { name: "stripe_subscription_id", type: "TEXT" },
    { name: "stripe_customer_id", type: "TEXT" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // Every line of the subscription, as the webhook read it (ADR-0524). Nullable with no default:
    // NULL is a row written before lines were recorded, or by a path that has none to state, and
    // `[]` would claim Stripe described a subscription with no lines.
    { name: "lines", type: "JSONB", check: "jsonb_typeof(lines) = 'array'" },
    // When access stopped being full, for a lapsed status; the read-only grace counts from it.
    { name: "lapsed_at", type: "TIMESTAMPTZ", check: instantRangeCheck("lapsed_at") },
    // When Stripe described the snapshot: an older event arriving late does not overwrite a newer one.
    { name: "stripe_event_at", type: "TIMESTAMPTZ", check: instantRangeCheck("stripe_event_at") },
    // The company brings its own AI key: no allowance and no AI charges (ADR-0526).
    { name: "ai_byok", type: "BOOLEAN", notNull: true, default: "false" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_billing_subscriptions_tenant_updated", columns: ["tenant_id", "updated_at"] },
    {
      name: "uq_billing_subscriptions_tenant_stripe_sub",
      columns: ["tenant_id", "stripe_subscription_id"],
      unique: true,
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "billing_subscriptions_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_DR_FAILOVER_EXECUTIONS: TableDefinition = {
  schema: "meta",
  name: "dr_failover_executions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "execution_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "dr_failover_executions_execution_id_key" },
      check: "execution_id ~ '^fov_[a-z0-9]{4,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "tier", type: "TEXT", notNull: true },
    { name: "trigger", type: "TEXT", notNull: true },
    { name: "status", type: "TEXT", notNull: true },
    { name: "from_region", type: "TEXT", notNull: true },
    { name: "to_region", type: "TEXT", notNull: true },
    { name: "triggered_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    {
      name: "actual_rpo_seconds",
      type: "INTEGER",
      check: "actual_rpo_seconds IS NULL OR actual_rpo_seconds >= 0",
    },
    {
      name: "actual_rto_seconds",
      type: "INTEGER",
      check: "actual_rto_seconds IS NULL OR actual_rto_seconds >= 0",
    },
    { name: "rpo_breached", type: "BOOLEAN" },
    { name: "rto_breached", type: "BOOLEAN" },
    { name: "incident_ticket_id", type: "TEXT" },
    { name: "record", type: "JSONB", notNull: true },
    { name: "recorded_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_dr_failover_executions_tenant_at", columns: ["tenant_id", "recorded_at"] },
    { name: "idx_dr_failover_executions_status", columns: ["status"] },
    { name: "idx_dr_failover_executions_tier", columns: ["tier"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "dr_failover_executions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "dr_failover_executions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "dr_failover_executions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      {
        name: "dr_failover_executions_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      tenantUndeletableRecord("dr_failover_executions"),
    ],
  },
};

export const META_DR_DRILL_EXECUTIONS: TableDefinition = {
  schema: "meta",
  name: "dr_drill_executions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "execution_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "dr_drill_executions_execution_id_key" },
      check: "execution_id ~ '^drl_[a-z0-9]{4,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "kind", type: "TEXT", notNull: true },
    { name: "tier", type: "TEXT", notNull: true },
    { name: "outcome", type: "TEXT" },
    { name: "passing", type: "BOOLEAN" },
    { name: "rpo_breached", type: "BOOLEAN" },
    { name: "rto_breached", type: "BOOLEAN" },
    { name: "scheduled_for", type: "TIMESTAMPTZ", notNull: true },
    { name: "executed_at", type: "TIMESTAMPTZ" },
    { name: "record", type: "JSONB", notNull: true },
    { name: "recorded_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_dr_drill_executions_tenant_at", columns: ["tenant_id", "recorded_at"] },
    { name: "idx_dr_drill_executions_outcome", columns: ["outcome"] },
    { name: "idx_dr_drill_executions_tier", columns: ["tier"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "dr_drill_executions_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "dr_drill_executions_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "dr_drill_executions_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      // ADR-0332 classified this table append-only by reading its store, which was INSERT-only —
      // the exact mistake it said it had avoided for `dr_failover_executions` by following the
      // contract's state machine instead. `DrillExecutor.recordDrillResult` amends an existing
      // record under the same id, so the record is mutable in the same way a failover's is; the
      // absent `DRILL_TRANSITIONS` map does not make it immutable, it only leaves which amendments
      // are legal to the store. Measured as a non-owner before this arm existed: the platform-scope
      // upsert raised `new row violates row-level security policy (USING expression)`, so a drill
      // result for the readiness default (`tenantId: null`) could be written once and never
      // completed.
      {
        name: "dr_drill_executions_platform_update",
        command: "UPDATE",
        using: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      tenantUndeletableRecord("dr_drill_executions"),
    ],
  },
};

export const META_DR_READINESS_SNAPSHOTS: TableDefinition = {
  schema: "meta",
  name: "dr_readiness_snapshots",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "snapshot_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "dr_readiness_snapshots_snapshot_id_key" },
      check: "snapshot_id ~ '^drr_[a-z0-9]{4,40}$'",
    },
    { name: "tenant_id", type: "UUID", references: TENANT_FK },
    { name: "ready", type: "BOOLEAN", notNull: true },
    { name: "total_issues", type: "INTEGER", notNull: true, check: "total_issues >= 0" },
    {
      name: "overdue_drills",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "overdue_drills >= 0",
    },
    {
      name: "stale_runbooks",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "stale_runbooks >= 0",
    },
    {
      name: "expired_backups",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "expired_backups >= 0",
    },
    {
      name: "unverified_backups",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "unverified_backups >= 0",
    },
    {
      name: "replication_violations",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "replication_violations >= 0",
    },
    {
      name: "failover_breaches",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "failover_breaches >= 0",
    },
    {
      name: "drill_breaches",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "drill_breaches >= 0",
    },
    // The axes this assessment had no evidence on, which is why `ready` is no longer
    // `total_issues = 0`: every count above is derived by *filtering* a supplied list, so an empty
    // list contributes zero issues and a deployment that recorded no backup, no drill and no
    // runbook scored READY with nothing examined. The seven counts still sum to `total_issues` —
    // this is a separate axis, not an eighth count — so `ready = false AND total_issues = 0` is
    // exactly "nothing wrong was found because nothing was looked at", and this column says which.
    //
    // Nullable with no default, which is the claim-versus-nobody-looked distinction (ADR-0331,
    // ADR-0371's `anchor_provenance_absent`): NULL means a row written before this check existed,
    // `{}` is the signed claim that every axis carried evidence. Defaulting it to `{}` would
    // retro-assert the second over every stored row, which is the falsely-true direction.
    //
    // No CHECK: an array-containment predicate is not a shape `check-admission.ts` can probe, and
    // `DrReadinessReportSchema`'s own `z.enum` is the fence — the argument the `report` JSONB
    // column beside it already rests on.
    { name: "unevidenced_axes", type: "TEXT[]" },
    { name: "report", type: "JSONB", notNull: true },
    { name: "generated_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_dr_readiness_snapshots_tenant_at", columns: ["tenant_id", "generated_at"] },
    { name: "idx_dr_readiness_snapshots_ready", columns: ["ready"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "dr_readiness_snapshots_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "dr_readiness_snapshots_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "dr_readiness_snapshots_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      tenantUndeletableRecord("dr_readiness_snapshots"),
    ],
  },
};

export const META_BILLING_USAGE_RECORDS: TableDefinition = {
  schema: "meta",
  name: "billing_usage_records",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "subscription_id", type: "UUID", notNull: true },
    {
      name: "meter",
      type: "TEXT",
      notNull: true,
      check: "meter IN ('ai_call', 'ai_token', 'storage_gb_month', 'integration_call', 'job_run')",
    },
    { name: "period_start", type: "TIMESTAMPTZ", notNull: true },
    { name: "period_end", type: "TIMESTAMPTZ", notNull: true },
    { name: "quantity", type: "NUMERIC(20, 4)", notNull: true, check: "quantity >= 0" },
    {
      name: "source",
      type: "TEXT",
      notNull: true,
      check:
        "source IN ('ai_provider_calls', 'job_costs', 'integration_calls', 'tenant_storage_usage', 'manual')",
    },
    { name: "recorded_at", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "idempotency_key",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "billing_usage_records_idempotency_key_key" },
    },
    { name: "record", type: "JSONB", notNull: true },
    { name: "synced_to_stripe_at", type: "TIMESTAMPTZ" },
    { name: "stripe_usage_record_id", type: "TEXT" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_billing_usage_records_tenant_period", columns: ["tenant_id", "period_start"] },
    { name: "idx_billing_usage_records_subscription", columns: ["subscription_id", "meter"] },
    { name: "idx_billing_usage_records_unsynced", columns: ["tenant_id", "synced_to_stripe_at"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "billing_usage_records_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

export const META_CERTIFICATION_REPORTS: TableDefinition = {
  schema: "meta",
  name: "certification_reports",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "report_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "certification_reports_report_id_key" },
      check: "report_id ~ '^cert_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "framework",
      type: "TEXT",
      notNull: true,
      check:
        "framework IN ('soc2_type2', 'iso27001', 'hipaa_security_rule', 'pci_dss_v4', 'gdpr_article_32', 'cfr_21_part_11', 'custom')",
    },
    { name: "certifiable", type: "BOOLEAN", notNull: true },
    { name: "controls_total", type: "INTEGER", notNull: true, check: "controls_total >= 0" },
    {
      name: "controls_satisfied",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "controls_satisfied >= 0",
    },
    {
      name: "controls_deficient",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "controls_deficient >= 0",
    },
    {
      name: "controls_not_assessed",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "controls_not_assessed >= 0",
    },
    {
      name: "sealed_sha256",
      type: "TEXT",
      notNull: true,
      check: "sealed_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "report", type: "JSONB", notNull: true },
    { name: "generated_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_certification_reports_tenant_at", columns: ["tenant_id", "generated_at"] },
    { name: "idx_certification_reports_framework", columns: ["framework", "generated_at"] },
    { name: "idx_certification_reports_certifiable", columns: ["certifiable"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        name: "certification_reports_tenant_or_platform",
        using: TENANT_ISOLATION_USING,
      },
      {
        name: "certification_reports_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        name: "certification_reports_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("certification_reports"),
    ],
  },
};

export const META_FORENSIC_CHAIN_ENTRIES: TableDefinition = {
  schema: "meta",
  name: "forensic_chain_entries",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "sequence_number", type: "BIGINT", notNull: true, check: "sequence_number >= 0" },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check:
        "kind IN ('audit_event', 'access_event', 'data_change', 'config_change', 'security_event', 'deletion_event', 'approval_decision')",
    },
    /**
     * The window `Iso8601` can render, and the column ADR-0373 **exempted by name** on this very
     * table (ADR-0374's addendum). That ADR fenced `actor_reference` and `signature` and called this
     * one "the TIMESTAMPTZ that `Iso8601` parses to" — which is false in the same way the sibling
     * table's `checkpointed_at` was: `recorded_at` is inside `canonicalEntryBytes`, so a tamper here
     * is signature-breaking exactly as `actor_reference` is, and `TIMESTAMPTZ` admits two infinities
     * and years to 294276 while `z.string().datetime({offset: true})` admits none of them. Measured
     * live as the non-owner `serving` role in tenant context: `SET recorded_at = 'infinity'` is
     * `UPDATE 1`, and the real `rowToChainEntry` then refuses the row.
     *
     * **The alarm was never buried here, and that is why this is a missing fence rather than a live
     * hole**: ADR-0373's own read-path fix covers it, so `loadChain` answers `entries=11
     * unreadable=1` and `unreadableEntryVerdict` grades it `compromised`. What was missing is only
     * the write fence, which is this.
     *
     * Three things about the expression are measured rather than chosen, and the second is the one
     * worth knowing before touching it.
     *
     * The lower bound is **1 BC and not 1 AD**, because `toISOString()` renders JS year 0 as
     * `0000-01-01T00:00:00.000Z` and zod **admits** it — and JS year 0 is Postgres 1 BC. An
     * `0001-01-01` AD bound refuses a value the reader accepts, which is the same defect ADR-0373
     * refused an upper bound for, pointing the other way.
     *
     * The explicit **`+00` on both bounds is load-bearing**: a bare literal is folded in the
     * *applying session's* `TimeZone`, so `'0001-01-01 BC'` under `Asia/Tokyo` lands at
     * `0001-12-31 … BC` — it crosses the era boundary and moves the bound by 9h18m59s — while the
     * offset-bearing form folds to the identical epoch under UTC, Tokyo and Los Angeles. The
     * reconciler stays clean either way (`pg_get_constraintdef` renders at read time, so both sides
     * render in one session and agree), which is exactly why the bare form would go unnoticed.
     *
     * The upper bound is **half-open** rather than `<= '9999-12-31T23:59:59.999999Z'`: both are
     * equivalent, and the inclusive form encodes Postgres's microsecond resolution as a magic number
     * where this one states the rule. There is deliberately no `isfinite()` clause — the range
     * bounds refuse both infinities on their own, so it could never fire — and deliberately no
     * `extract(year from …)` form, which Postgres *accepts* in a CHECK and which is **STABLE**, so
     * the constraint would mean different things in the writing session and a later validation
     * (`9999-12-31T23:30:00Z` is year 9999 under UTC and 10000 under Tokyo). `extract` does not
     * raise on infinity either; it returns `Infinity`.
     */
    {
      name: "recorded_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("recorded_at"),
    },
    /**
     * Non-empty, matching `ChainedLogEntrySchema`'s `z.string().min(1)` and no more (ADR-0373).
     *
     * This and `signature` below were the only two columns on this table carrying no CHECK, in the
     * one table whose purpose is to be checkable — every other one is a value set, a
     * `^[0-9a-f]{64}$` regex or a range. So `''` stored, and because the contract refuses it the
     * reader could not load the row: the entry's `actorReference` is inside `canonicalEntryBytes`,
     * so emptying it is a real signature-breaking tamper **whose own detector then cannot run**.
     * ADR-0289's class, and the one place where it disarms the detector rather than merely
     * admitting a row nobody can parse.
     *
     * `char_length(...) >= 1` is the catalog's existing spelling for this predicate (seven columns
     * write it as `char_length(x) BETWEEN 1 AND N`) with the upper bound left off, because the
     * contract declares no maximum and a CHECK that refuses what the contract permits is the same
     * defect pointing the other way.
     */
    {
      name: "actor_reference",
      type: "TEXT",
      notNull: true,
      check: "char_length(actor_reference) >= 1",
    },
    {
      name: "payload_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "payload_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "payload_size_bytes", type: "BIGINT", notNull: true, check: "payload_size_bytes >= 0" },
    {
      name: "prior_entry_hash",
      type: "CHAR(64)",
      notNull: true,
      check: "prior_entry_hash ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "entry_hash",
      type: "CHAR(64)",
      notNull: true,
      unique: { constraintName: "forensic_chain_entries_entry_hash_key" },
      check: "entry_hash ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "signing_key_fingerprint",
      type: "CHAR(64)",
      notNull: true,
      check: "signing_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    /**
     * Non-empty, matching `ChainedLogEntrySchema`'s `z.string().min(1)` and no more (ADR-0373).
     *
     * `actor_reference`'s reason above, and deliberately **no length or encoding bound**: the
     * contract says only that it is a non-empty string, and the signature's width is a property of
     * whichever algorithm `signing_key_fingerprint` resolves to rather than of this column, so a
     * bound here would be a second place for the two to disagree.
     */
    { name: "signature", type: "TEXT", notNull: true, check: "char_length(signature) >= 1" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "forensic_chain_entries_tenant_seq_key",
      columns: ["tenant_id", "sequence_number"],
    },
  ],
  indexes: [
    { name: "idx_forensic_chain_entries_tenant_seq", columns: ["tenant_id", "sequence_number"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        // Three policies rather than one, for ADR-0313's reason arriving on a second table. The
        // combined `tenant_id IS NULL OR tenant_id = <guc>` was `ALL`-scope, and on an `ALL` policy
        // the `USING` expression *also* serves as the `WITH CHECK` — so `tenant_id IS NULL` satisfied
        // it unconditionally and **a tenant session could append to the platform chain**. Verified
        // live as a non-owner role under a tenant's context: `INSERT 0 1`, and the next verification
        // reported `integrity BROKEN, signatures INVALID`. Poisoning rather than forgery, but a
        // tenant could make the platform chain read compromised on demand — which is the alarm this
        // whole stack exists to raise.
        name: "forensic_chain_entries_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        // The platform arm, read-only. Anyone may *read* the platform chain — an integrity pass
        // needs to — and a `SELECT` policy carries no `WITH CHECK`, so reading cannot become writing.
        name: "forensic_chain_entries_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        // And the write, on the same grant `meta.audit_log` uses: the chain anchors that trail, so
        // appending to one and appending to the other are one privilege, and a second flag would be
        // two things to configure for it. `PostgresChainLogStore`/`PostgresChainCheckpointStore` set
        // it per platform append, transaction-locally.
        name: "forensic_chain_entries_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_audit_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("forensic_chain_entries"),
    ],
  },
};

export const META_FORENSIC_CHAIN_CHECKPOINTS: TableDefinition = {
  schema: "meta",
  name: "forensic_chain_checkpoints",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    { name: "sequence_number", type: "BIGINT", notNull: true, check: "sequence_number >= 0" },
    { name: "root_hash", type: "CHAR(64)", notNull: true, check: "root_hash ~ '^[0-9a-f]{64}$'" },
    /**
     * `META_FORENSIC_CHAIN_ENTRIES.recorded_at`'s window — read that column's note for the three
     * measurements behind the expression — and the **third column of this table** carrying the
     * attack ADR-0374 is about, which that increment's first commit missed while asserting that its
     * two CHECKs "make the write itself fail".
     *
     * `'infinity'` is admitted by `TIMESTAMPTZ`, arrives from node-postgres as the **number**
     * `Infinity` (so `asIso`'s `instanceof Date` is false and `String()` yields `"Infinity"`), and
     * is then refused by `ChainCheckpointSchema` — identically for `-infinity`, `10000-01-01` and
     * `294276-01-01`, all verified live. Reachable as a non-owner for this table's own stated
     * reason: the isolation policy is `ALL`-scope, so its `USING` doubles as its `WITH CHECK`.
     *
     * Not a buried alarm, which is the one thing ADR-0374's addendum had to correct about its own
     * framing: `readOne` catches **any** throw from the mapper rather than only a `ZodError`, so a
     * row refused for this reason is graded `compromised` on both proof modes. The fence is what
     * was missing, not the detector. The *reader* has moved since: `proveScopeIntegrity` reads the
     * whole table through `auditAnchors` rather than `latest()`, so the grade no longer depends on
     * this row happening to be the newest (ADR-0375).
     */
    {
      name: "checkpointed_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("checkpointed_at"),
    },
    /**
     * Non-empty, matching `ChainCheckpointSchema`'s `z.string().min(1)` and no more (ADR-0374).
     *
     * This and `external_anchor_reference` below were the only two columns on this table carrying no
     * CHECK, and the consequence is one notch worse than the two ADR-0373 closed on
     * `forensic_chain_entries`: there a refused row makes an *entry* unreadable, and that increment
     * routed it into the verdict as `compromised`. Here a refused row makes the **anchor** unreadable,
     * and at the time `proveScopeIntegrity` awaited `checkpoints.latest(scope)` twice with no `try` —
     * once inside `verifyChainFromCheckpoint` and once for the truncation check — so `''` stored made
     * the hourly pass file `outcome: "error"`: no verdict, no `onFinding`, no stored row, no
     * escalation, no page. **The tamper disabled the detector**, which is ADR-0373's graded way (3)
     * on a read that increment did not route. (ADR-0375 removed **one** of those two — the
     * truncation read, which is a whole-table scan now. The one inside `verifyChainFromCheckpoint`
     * remains and is still reached on a bounded pass, guarded, where a refused anchor folds from
     * genesis under `fullBecause: "anchor_unreadable"`. So the sentence above is the history the
     * CHECK was added for; the surviving read is why `anchor_unreadable` is still a
     * `ChainFullReason`.)
     *
     * Reachable by the tenant and not only by an owner: this table's isolation policy is `ALL`-scope,
     * so its `USING` doubles as its `WITH CHECK` and a tenant-context session may `UPDATE` its own
     * checkpoint. Verified live as the non-owner `serving` role — `UPDATE 1`. The CHECK is the
     * fence, because the RLS arm cannot be narrowed here without a decision spanning the **78**
     * `meta` tables in the same state (see ADR-0374's reported finding; an earlier version of this
     * comment said 23, which is no census of anything and contradicted the figure in the ADR it
     * points the reader at).
     *
     * **What the blanking costs is stated from a measurement now, and that measurement corrected an
     * earlier version of this comment twice.** It claimed the hourly pass "went from `compromised` +
     * escalation to a single log line, so the blanking cancelled the alarm about a genuine chain
     * tamper one table over" — and no scope on the cluster held both tampers, so the claim was
     * asserted rather than taken. Performed on one scope holding both (a blanked `actor_reference` at
     * sequence 1 *and* its own anchor refused): pre-fix the refused anchor threw out of the pass, so
     * there was **no verdict at all** — which buries the chain-row finding for a sharper reason than
     * cancellation, since that finding is a field of a verdict that was never computed. Post-fix the
     * two coexist and both are named: `verdict=compromised chainRefused=1 anchorRefused=1`, with the
     * unattended line carrying `unreadable chain entry 1 (actorReference: too_small)` *and*
     * `unreadable checkpoint 3 (checkpointedAt: invalid_string)`. The second tamper does not cancel
     * the first on this code; it used to erase the pass that would have reported it.
     *
     * `char_length(...) >= 1` is this catalog's spelling for the predicate, with the upper bound left
     * off, because the contract declares no maximum and a CHECK refusing what the contract permits is
     * the same defect pointing the other way (ADR-0373's rule, inherited).
     */
    {
      name: "checkpointed_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(checkpointed_by) >= 1",
    },
    /**
     * `checkpointed_by`'s reason, for the column that was the **sibling in the same state** rather
     * than the one anybody was pointed at (ADR-0374).
     *
     * `ChainCheckpointSchema.externalAnchorReference` is `z.string().min(1).optional()`, and
     * `rowToCheckpoint` maps NULL to `undefined` and anything else through `String(...)` — so `''`
     * reaches the parse as the empty string and is refused exactly as a blanked `checkpointed_by` is.
     * Measured live: both blanked columns throw the same `ZodError` out of `latest()` and out of
     * `listRecent()`, and the resulting pass is indistinguishable.
     *
     * Nullable, and the CHECK is correct over NULL without a guard: a CHECK passes when its
     * expression is NULL, so `char_length(NULL) >= 1` admits the absent anchor — which is the
     * **claim** this column makes for every checkpoint that is not externally anchored — and refuses
     * only the empty string, which is the one value the contract cannot represent. Writing
     * `external_anchor_reference IS NULL OR char_length(...) >= 1` would be equivalent as a
     * constraint and redundant (ADR-0352 measured that prefix redundant on 29 catalogued checks).
     */
    {
      name: "external_anchor_reference",
      type: "TEXT",
      check: "char_length(external_anchor_reference) >= 1",
    },
    {
      name: "algorithm",
      type: "TEXT",
      notNull: true,
      default: "'sha256'",
      check: "algorithm IN ('sha256', 'sha512', 'blake3')",
    },
    // How this anchor came to be trusted (ADR-0371). A checkpoint-bounded verification folds only
    // the entries after the anchor and takes the prefix on trust — `verifyChainFromCheckpoint`
    // says so — and the one writer in the workspace used to read the tail and anchor it, verifying
    // nothing, so that premise was false for every checkpoint any deployment held.
    //
    // Nullable with no default, for `tenant_tombstones.record_storage`'s reason (ADR-0351): every
    // row written before this column predates the question, and all three values are claims, so
    // defaulting one would assert something about rows whose writer asserted nothing. NULL and
    // `unverified` both refuse to anchor a bounded proof; they differ in what an operator is told.
    {
      name: "provenance",
      type: "TEXT",
      check: "provenance IN ('verified_full', 'verified_suffix', 'unverified')",
    },
    /**
     * The chain signer's Ed25519 signature over `(scope, sequence_number, root_hash, provenance,
     * checkpointed_at)` and the fingerprint of the key that made it (H-18). Without it an anchor was
     * a row any session able to write this table could author — the isolation arm is `ALL`-scope, so
     * a tenant-context `INSERT` or `UPDATE` lands — and a bounded proof takes its prefix on trust
     * from the newest one, so an inserted `verified_full` anchor at the tail licensed skipping every
     * entry above the previous one.
     *
     * Nullable with no default, `provenance`'s reason: every row written before the columns existed
     * is unsigned, and an absent signature is a gap, not a forgery. The pair is all-or-nothing by
     * the table constraint below, and each half is non-empty or well-formed because `''` would read
     * back as a value the contract refuses (ADR-0374's rule, inherited).
     */
    {
      name: "signature",
      type: "TEXT",
      check: "char_length(signature) >= 1",
    },
    {
      name: "signing_key_fingerprint",
      type: "CHAR(64)",
      check: "signing_key_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      kind: "check",
      name: "forensic_chain_checkpoints_signature_pair",
      expression: "(signature IS NULL) = (signing_key_fingerprint IS NULL)",
    },
  ],
  uniqueConstraints: [
    {
      name: "forensic_chain_checkpoints_tenant_seq_key",
      columns: ["tenant_id", "sequence_number"],
    },
  ],
  indexes: [
    {
      name: "idx_forensic_chain_checkpoints_tenant_seq",
      columns: ["tenant_id", "sequence_number"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        // Three policies rather than one, for ADR-0313's reason arriving on a second table. The
        // combined `tenant_id IS NULL OR tenant_id = <guc>` was `ALL`-scope, and on an `ALL` policy
        // the `USING` expression *also* serves as the `WITH CHECK` — so `tenant_id IS NULL` satisfied
        // it unconditionally and **a tenant session could append to the platform chain**. Verified
        // live as a non-owner role under a tenant's context: `INSERT 0 1`, and the next verification
        // reported `integrity BROKEN, signatures INVALID`. Poisoning rather than forgery, but a
        // tenant could make the platform chain read compromised on demand — which is the alarm this
        // whole stack exists to raise.
        name: "forensic_chain_checkpoints_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
      {
        // The platform arm, read-only. Anyone may *read* the platform chain — an integrity pass
        // needs to — and a `SELECT` policy carries no `WITH CHECK`, so reading cannot become writing.
        name: "forensic_chain_checkpoints_platform_read",
        command: "SELECT",
        using: "tenant_id IS NULL",
      },
      {
        // And the write, on the same grant `meta.audit_log` uses: the chain anchors that trail, so
        // appending to one and appending to the other are one privilege, and a second flag would be
        // two things to configure for it. `PostgresChainLogStore`/`PostgresChainCheckpointStore` set
        // it per platform append, transaction-locally.
        name: "forensic_chain_checkpoints_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_audit_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("forensic_chain_checkpoints"),
    ],
  },
};

export const META_OPERATE_TENANT_MANIFESTS: TableDefinition = {
  schema: "meta",
  name: "operate_tenant_manifests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "name", type: "TEXT", notNull: true, check: "char_length(name) BETWEEN 1 AND 200" },
    { name: "description", type: "TEXT", notNull: true },
    { name: "manifest", type: "JSONB", notNull: true },
    { name: "manifest_hash", type: "TEXT", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'draft'",
      check: "status IN ('draft', 'active', 'archived')",
    },
    {
      name: "source",
      type: "TEXT",
      notNull: true,
      default: "'ai'",
      check: "source IN ('ai', 'manual')",
    },
    { name: "provider_label", type: "TEXT", notNull: false },
    // The principal that requested the design, which is what lets the review route refuse that
    // same principal's approval (H-28's four-eyes). TEXT and unreferenced on ADR-0335's rule — a
    // column recording who performed an act must not make the actor undeletable — and nullable
    // because every proposal stored before the column existed records nobody.
    {
      name: "designed_by",
      type: "TEXT",
      notNull: false,
      check: "char_length(designed_by) >= 1",
    },
    {
      name: "review_status",
      type: "TEXT",
      notNull: true,
      default: "'not_required'",
      check: "review_status IN ('not_required', 'pending', 'approved', 'rejected')",
    },
    { name: "reviewed_by", type: "TEXT", notNull: false },
    { name: "reviewed_at", type: "TIMESTAMPTZ", notNull: false },
    { name: "review_notes", type: "TEXT", notNull: false },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "activated_at", type: "TIMESTAMPTZ", notNull: false },
    // The proposal this one revises (ADR-0493), or NULL for a design from a description — and for
    // every proposal stored before the column existed. Unreferenced: it is a provenance note, nothing
    // deletes a proposal but the Article 17 erasure (which takes both rows, being one tenant's), and
    // the read path answers `base: null` for an id that names nothing rather than treating it as a
    // fault — a reference would add a constraint protecting no read.
    { name: "revises_id", type: "UUID", notNull: false },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_operate_tenant_manifests_tenant_status", columns: ["tenant_id", "status"] },
    {
      name: "uq_operate_tenant_manifests_active",
      columns: ["tenant_id"],
      unique: true,
      where: "status = 'active'",
    },
    {
      name: "idx_operate_tenant_manifests_review_queue",
      columns: ["created_at"],
      where: "review_status = 'pending'",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        // Three arms rather than one, which is ADR-0313's split arriving at the table its own
        // sibling's regression test declared the class empty without. That comment — on
        // `meta.audit_integrity_verdicts`, "the last member of that class, whose single `ALL`
        // policy ORed in the cross-tenant *read* grant and so let an elevated reader forge, flip
        // or delete a verdict at any scope" — is this defect word for word, and this table was a
        // surviving member: ADR-0332 swept the 29 tables spelling `tenant_id IS NULL OR`, and
        // here the OR joined a **GUC** instead, so it was outside that sweep's universe.
        //
        // The isolation arm must not carry the review grant. On an `ALL`-scope policy the `USING`
        // expression also serves as the `WITH CHECK`, so a session holding only the cross-tenant
        // read could rewrite any tenant's manifest body, activate it, move the row to another
        // tenant, forge a proposal for a tenant that never asked, or delete one. All five
        // succeeded live as the non-owner `serving` role before the split and none after.
        //
        // The name is kept and only the predicate narrows, which is `audit_integrity_verdicts`'
        // committed shape (`_tenant_or_platform_audit`, ALL, pure isolation) and not a
        // preference: a rename leaves the old permissive arm live and undeclared, the reconciler
        // never reaches `policy_removed`, and permissive policies are OR'd — so the fix would buy
        // nothing until an operator ran a manual `DROP`. The stated cost is ADR-0331's: a name
        // that no longer describes its policy, one sibling below a `_platform_review_read` that
        // does.
        name: "operate_tenant_manifests_tenant_or_platform_review",
        using: TENANT_ISOLATION_USING,
      },
      {
        // A platform reviewer must read + decide proposals across every tenant. Rather than
        // relying on the API connecting as the table owner (which bypasses RLS silently), the
        // cross-tenant path is an explicit, auditable opt-in: a transaction-scoped
        // `app.platform_review` flag the platform store sets and nothing else does.
        //
        // `SELECT`-scoped, so it carries no `WITH CHECK` and cannot authorise a write. That is
        // the whole of the fix and it costs the *decision* nothing: of the table's six write
        // statements exactly one was cross-tenant, and the route holds the proposal's tenant id
        // twelve lines before it, so `decide` learns the tenant under this arm and writes under
        // the isolation arm in the same transaction.
        name: "operate_tenant_manifests_platform_review_read",
        command: "SELECT",
        using: "current_setting('app.platform_review', true) = 'on'",
      },
      {
        // The cross-replica activation poller's own arm, and its own grant. `app.platform_review`
        // would serve it — the row set it needs is a subset — and reusing that grant would hand a
        // read-only scheduler every tenant's draft proposals and manifest bodies, because RLS is
        // row-level: a `SELECT` arm on any GUC grants every column of the admitted rows, so a
        // second grant cannot narrow the columns and column narrowing is unavailable through RLS
        // at all (`GRANT SELECT (cols)` is role-scoped, and both paths are the same serving role).
        //
        // What a second grant buys is a narrower **predicate**, and the poller's own
        // `WHERE status = 'active'` makes it free: measured as the non-owner `serving` role, this
        // arm reads 1 row where the review grant reads 2, and 0 drafts and 0 pending reviews
        // where the review grant reads 1 of each.
        //
        // Without it the poller read is admitted by **neither** arm and matches zero rows with no
        // error code, so cross-replica gateway invalidation is silently dead on any deployment
        // whose serving role does not own the table (ADR-0333's class). The module's own doc
        // comment cited `PostgresTenantSource` as precedent and the analogy is false:
        // `meta.tenants` carries no RLS and no policies at all.
        //
        // The predicate is `status = 'active'` and deliberately **not** the poller's own
        // `status = 'active' AND activated_at IS NOT NULL`, which would be narrower and was
        // refused on measurement. It is aligned with the **serving** predicate instead:
        // `activeManifestFor` reads `status = 'active'` with `ORDER BY activated_at DESC NULLS
        // LAST`, which *admits* a NULL, so an unstamped active row is served to the tenant and a
        // grant narrowed to the poller's query would hide a live manifest from the platform's only
        // grant over it — making *no active manifest* and *an active manifest the poller cannot
        // track* byte-identical to every holder (ADR-0331's conflation). The narrower form also
        // buys nothing even where it applies: RLS filters before the query's own `WHERE`, and the
        // read's `WHERE` already excludes that population, so the conjunct withholds no row, no
        // column and no caller. And a narrowed *policy* predicate is the one declaration class
        // with **no row-facing gate** — `changedPolicies` pushes `replace_policy` with
        // `guarded: false` unconditionally, where ADR-0363 gates a narrowed CHECK three ways — so
        // the rows it stopped admitting would answer exit 0 with no error and no warning. The
        // writer census (ADR-0402's floor 2) is the wrong floor here: a policy's predicate is
        // quantified over every session the policy admits, not over the writers in the workspace,
        // and a tenant-context session reaches the shape directly through the untouched `ALL`
        // arm's NULL `WITH CHECK` (measured: `UPDATE 1`, `INSERT 0 1`). If the invariant is wanted
        // it belongs in `TenantManifestRecordSchema` first, which parses the shape today.
        name: "operate_tenant_manifests_platform_activation_read",
        command: "SELECT",
        using:
          "status = 'active' AND " +
          "current_setting('app.platform_manifest_activation', true) = 'on'",
      },
    ],
  },
};

export const META_OPERATE_DESIGN_JOBS: TableDefinition = {
  schema: "meta",
  name: "operate_design_jobs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'queued'",
      check: "status IN ('queued', 'running', 'succeeded', 'failed')",
    },
    {
      name: "phase",
      type: "TEXT",
      notNull: true,
      default: "'queued'",
      check: "phase IN ('queued', 'generating', 'validating', 'retrying', 'done', 'error')",
    },
    { name: "attempt", type: "INTEGER", notNull: true, default: "0" },
    { name: "max_attempts", type: "INTEGER", notNull: true, default: "3" },
    { name: "name", type: "TEXT", notNull: true, check: "char_length(name) BETWEEN 1 AND 200" },
    { name: "description", type: "TEXT", notNull: true },
    { name: "output_chars", type: "INTEGER", notNull: true, default: "0" },
    { name: "issues", type: "JSONB", notNull: true, default: "'[]'::jsonb" },
    { name: "proposal_id", type: "UUID", notNull: false },
    { name: "provider_label", type: "TEXT", notNull: false },
    { name: "error", type: "TEXT", notNull: false },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  indexes: [
    { name: "idx_operate_design_jobs_tenant_updated", columns: ["tenant_id", "updated_at"] },
    {
      name: "idx_operate_design_jobs_sweep",
      columns: ["updated_at"],
      where: "status IN ('succeeded', 'failed')",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "operate_design_jobs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Which dispatches were pooled into a digest. `notification_digests` records only a count, which
 * is enough to hold a pool but not to render one — assembling a digest into a single message
 * needs to read back the notices it stands for.
 */
export const META_NOTIFICATION_DIGEST_ITEMS: TableDefinition = {
  schema: "meta",
  name: "notification_digest_items",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "digest_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "notification_digests",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "dispatch_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "notification_dispatches",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "recipient_address_sha256",
      type: "CHAR(64)",
      notNull: true,
      check: "recipient_address_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "added_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_digest_items_digest_dispatch_key",
      columns: ["digest_id", "dispatch_id"],
    },
  ],
  indexes: [
    { name: "idx_notification_digest_items_digest", columns: ["digest_id", "added_at"] },
    { name: "idx_notification_digest_items_dispatch", columns: ["dispatch_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_digest_items_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

/**
 * The readable projection of an audit-integrity verdict.
 *
 * The chain commitment remains the proof — this table makes the verdict *queryable*, which it was
 * not: ADR-0287 left "show me last month's verifications" unanswerable because the chain stores no
 * payload. `chain_entry_hash` ties a row back to its commitment, so a reader can tell the two agree;
 * a row with no matching chain entry proves nothing on its own.
 *
 * `tenant_id` is nullable because the platform chain has no tenant — the same constraint that stopped
 * a platform-scope escalation leaving a tenant-scoped audit row (ADR-0288). It still carries RLS,
 * because every `tenant_id`-bearing table does and the test suite enforces it. The policy is the
 * `operate_tenant_manifests` pattern, not the `feature_flag_kill_switches` one: plain tenant isolation
 * plus an explicit opt-in flag. `tenant_id = current_setting(...)` is false for a NULL, so a platform
 * verdict is invisible to every tenant session rather than visible to all of them — which an
 * `IS NULL OR …` policy would have made it, and a platform-chain tamper finding is the last thing to
 * broadcast. The flag is its own, not `app.platform_review`: reading every tenant's integrity
 * verdicts is a different privilege from reviewing design proposals, and one grant should not carry
 * the other.
 */
export const META_AUDIT_INTEGRITY_VERDICTS: TableDefinition = {
  schema: "meta",
  name: "audit_integrity_verdicts",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "verdict_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "audit_integrity_verdicts_verdict_id_key" },
      check: "verdict_id ~ '^aiv_[a-z0-9]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID" }, // platform record: deliberately no TENANT_FK (ADR-0335) — the cascade destroyed the record of the deletion; see TENANT_FK's note
    {
      name: "verdict",
      type: "TEXT",
      notNull: true,
      check: "verdict IN ('verified', 'unproven', 'compromised')",
    },
    {
      // Fenced because `rowToRecord` parses it against `Iso8601` and a tenant-context session can
      // `UPDATE` its own row here (the isolation arm is `ALL`-scope, so its `USING` is its `WITH
      // CHECK`): `'infinity'` was storable and every read of the row then failed (ADR-0481, register
      // P2.12b's named remainder from ADR-0374).
      name: "verified_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("verified_at"),
    },
    {
      name: "anchors_checked",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "anchors_checked >= 0",
    },
    {
      name: "anchors_verified",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "anchors_verified >= 0",
    },
    {
      name: "anchors_tampered",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "anchors_tampered >= 0",
    },
    {
      // The count that separates `unproven` from `verified` — `anchors.ok` also requires nothing
      // unanchored (ADR-0287). Without a column, "which tenants still have unanchored rows, and how
      // many" is unanswerable in SQL, which is the one thing this table exists for.
      //
      // All four anchor counts are `NOT NULL DEFAULT 0`, so a platform verdict — which has no anchor
      // half at all — reads as 0/0/0/0, the same as a tenant with nothing to check. `tenant_id IS
      // NULL` is what tells the two apart, and `report.anchors` is null for the former.
      name: "anchors_unanchored",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "anchors_unanchored >= 0",
    },
    { name: "chain_ok", type: "BOOLEAN" },
    { name: "truncated", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "report", type: "JSONB", notNull: true },
    { name: "chain_entry_hash", type: "TEXT" },
    {
      // `meta.audit_log` stores both the hash and the sequence for its anchor (ADR-0286), and a
      // reader checking that this row and its chain entry agree can then seek instead of scanning.
      // Nullable like the hash, since a pass configured not to record a verdict writes neither.
      name: "chain_sequence_number",
      type: "INTEGER",
      check: "chain_sequence_number >= 0",
    },
    {
      // What the chain entry actually committed to. `report` is JSONB, so a round trip reorders keys
      // and the digest cannot be recomputed from it reliably — the same reason `feature_flags`
      // keeps its default value as TEXT. With this a reader can confirm the row's content *equals*
      // what was committed, rather than only that it names an entry.
      name: "payload_sha256",
      type: "TEXT",
      check: "payload_sha256 IS NULL OR payload_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      // Read by the same mapper as `verified_at`, so fenced for the same reason (ADR-0481).
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
  ],
  primaryKey: ["id"],
  indexes: [
    {
      name: "idx_audit_integrity_verdicts_tenant_time",
      columns: ["tenant_id", "verified_at"],
    },
    { name: "idx_audit_integrity_verdicts_verdict", columns: ["verdict"] },
  ],
  rls: {
    enabled: true,
    policies: [
      {
        // The name is kept although it no longer describes the policy — `feature_flags_tenant_or
        // _platform`'s situation exactly, and for its reason: `planSchemaReconciliation` refuses to
        // drop a policy (dropping one loosens access, and `allowLoosening` reaches foreign keys
        // only), so a *renamed* policy needs a hand-run `DROP` in every deployment while a narrowed
        // predicate under the same name is one `replace_policy` statement. Measured live from the
        // shipped catalog: 1 replace + 2 creates, 0 unreconciled, applied 3/3, re-plan clean. There
        // is no `renamedFrom` for a policy.
        //
        // Isolation stays `ALL`-scope rather than narrowing to the 29-table shape, and that is not
        // a shortcut: a tenant-scope verdict is written under that tenant's context, and the write
        // grants are `PUBLIC`-scoped settings, so a write arm not ANDed with `tenant_id IS NULL`
        // would be a cross-tenant insert route for any session able to call `set_config`.
        //
        // `NULLIF(…, '')` is still load-bearing with the platform read moved out: a
        // transaction-local `set_config` leaves the GUC *defined* at `''` once the transaction
        // ends, and `''::UUID` raises, so a pooled connection that has served a tenant would fail
        // here without the guard.
        name: "audit_integrity_verdicts_tenant_or_platform_audit",
        using: TENANT_ISOLATION_USING,
      },
      {
        // ADR-0313's split, finally applied to the table ADR-0313 named and did not reach. Until
        // this, the isolation policy above ORed the read flag into its `USING` — and on an
        // `ALL`-scope policy the `USING` expression also serves as the `WITH CHECK`, so a session
        // holding only the cross-tenant **read** grant could insert a forged `verified` verdict at
        // any scope, flip a stored `compromised` one to `verified`, or delete it outright. Observed
        // live as a non-owner across a 90-case matrix: twelve successful forgeries from a read
        // grant (insert, update and delete at two tenant scopes and platform scope), all refused
        // afterwards.
        //
        // The read stays gated on the flag rather than becoming the 29-table `tenant_id IS NULL`
        // arm, because a platform-chain tamper verdict is the one row that must not be visible to
        // every tenant's gateway. Same nullable column as `feature_flags`, opposite intent, so
        // opposite policy.
        name: "audit_integrity_verdicts_platform_audit_read",
        command: "SELECT",
        using: "current_setting('app.platform_audit', true) = 'on'",
      },
      {
        // The only route to a platform-scope verdict, on the **record** grant and deliberately not
        // on `app.platform_audit_write` — ADR-0332's sharpest rule read in the direction it has to
        // be read here: a grant over the record must not reach the thing that validates the record.
        // `audit` appends to `meta.audit_log` and the two chain tables; a verdict is the recorded
        // claim that those appends verify, and it names the chain entry it was committed to, so one
        // grant carrying both would let the appender certify its own appends and make the lie
        // self-consistent. The same argument put `meta.crypto_audit` on `record` rather than `key`,
        // and this table is already in `PLATFORM_RECORD_TABLES`.
        //
        // No fifth grant: the verdict writer anchors every verdict in the chain, so it holds
        // `audit` necessarily, and a grant never held alone is a declaration with nobody to make it.
        //
        // `INSERT`-scoped with no `UPDATE` arm, because `verdict_id` is `aiv_` + the sha256 of the
        // canonical report: changing any field yields a *different row*, so there is no stable
        // handle to aim an `UPDATE` at, and an in-place edit would be ADR-0323's `scope_tampered`
        // in the one table whose purpose is to be checkable against the chain.
        //
        // `DELETE` is denied by the restrictive arm below rather than by the absence of a permissive
        // one, which matters more here than on the write-split tables carrying no such fence:
        // deleting a `compromised` verdict leaves no mismatch for anything to detect. This sentence
        // read *"`DELETE` is reachable by no policy, which matters more here than on the other 31"*
        // until ADR-0401, and both halves were wrong. The inference was the one ADR-0400 corrected
        // in `meta-schema.test.ts` for this very table and left standing here, six lines above the
        // arm it had just added: **an absent `DELETE` arm denies nothing while an `ALL`-scope
        // isolation policy is present**, because `FOR ALL` governs every command. And 31 was wrong
        // when written, not drifted — the comparison class is the tables carrying a platform
        // `INSERT` arm, which numbered 33 at every commit this comment has existed in, so "the
        // other" was 32 from the first keystroke. Derive any such figure from
        // `tenantDeleteFencedTables()` and the arm census rather than writing one down.
        name: "audit_integrity_verdicts_platform_write",
        command: "INSERT",
        check: "tenant_id IS NULL AND current_setting('app.platform_record_write', true) = 'on'",
      },
      retainedRecordNoTenantDelete("audit_integrity_verdicts"),
    ],
  },
};

/**
 * One row per notice a person actually opened, so "unread" stops being a guess.
 *
 * Before this the inbox approximated unread by recency (ADR-0273, ADR-0278), which cannot distinguish
 * "not read" from "read a while ago". First-read-wins on the unique tuple: `read_at` answers when you
 * first saw a notice, not when you last looked at it, so an upsert here does nothing on conflict.
 */
export const META_NOTIFICATION_READ_STATES: TableDefinition = {
  schema: "meta",
  name: "notification_read_states",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "read_state_id",
      type: "TEXT",
      notNull: true,
      unique: { constraintName: "notification_read_states_read_state_id_key" },
      check: "read_state_id ~ '^nrs_[A-Za-z0-9_-]{8,40}$'",
    },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      /**
       * Keeps its reference, under CASCADE: this names **whose thing this is**, a live relation whose integrity is the point (ADR-0335). The row *means* "this person saw this notice", so a dangling id is unattributable. ADR-0331
       * decided this direction already — it refused non-user principals rather than relaxing the
       * column — and that answer presumes the row, which is the gap ADR-0335 closes.
       */
      name: "user_id",
      type: "UUID",
      notNull: true,
      references: USER_OWNED_FK,
    },
    {
      // TEXT and referencing `notification_dispatches.dispatch_id`, not UUID referencing its `id`.
      //
      // Declared UUID and never written, this table had drifted behind its own contract in the way
      // ADR-0300 found for `meta.feature_flags` and ADR-0318 for `meta.tenant_tombstones` — and in
      // the same way, nothing noticed because nothing had ever tried to write a row.
      // `NotificationReadState.dispatchId` is `disp_[A-Za-z0-9_-]{8,40}`, which cannot be stored in
      // a UUID column at all, so the first `INSERT` would have failed on a schema that looked
      // correct.
      //
      // The dispatch's `dispatch_id` is the right target rather than its surrogate `id`: it is the
      // identifier the contract carries and it is unique-constrained, so it is a valid foreign key
      // target. Translating `disp_…` to a UUID in the store instead would put a join in front of
      // every write and turn a missing dispatch into a lookup miss rather than a constraint
      // violation — a worse failure, and a second spelling of the same identity to keep in step.
      name: "dispatch_id",
      type: "TEXT",
      notNull: true,
      check: "dispatch_id ~ '^disp_[A-Za-z0-9_-]{8,40}$'",
      references: {
        schema: "meta",
        table: "notification_dispatches",
        column: "dispatch_id",
        // CASCADE, because a read state has no meaning without the notice it is about. The
        // alternative would keep a row asserting that somebody read something that no longer
        // exists.
        onDelete: "CASCADE",
      },
    },
    { name: "read_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "source",
      type: "TEXT",
      notNull: true,
      check: "source IN ('user_action', 'bulk_mark_read', 'digest_rollup', 'system_backfill')",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_read_states_tenant_user_dispatch_key",
      columns: ["tenant_id", "user_id", "dispatch_id"],
    },
  ],
  indexes: [
    { name: "idx_notification_read_states_user", columns: ["tenant_id", "user_id"] },
    { name: "idx_notification_read_states_user_only", columns: ["user_id"] },
    { name: "idx_notification_read_states_dispatch", columns: ["dispatch_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_read_states_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

/**
 * "I have read everything up to here", one row per viewer.
 *
 * Not an optimisation for mark-all-read: it is the only shape that can answer for notices the reader
 * was never shown. Turning read state on in an existing deployment needs the backlog to read as read,
 * and as individual rows that backfill is unbounded — hence `system_backfill` as a source.
 */
export const META_NOTIFICATION_READ_WATERMARKS: TableDefinition = {
  schema: "meta",
  name: "notification_read_watermarks",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      /**
       * Keeps its reference, under CASCADE: this names **whose thing this is**, a live relation whose integrity is the point (ADR-0335). The same row per viewer rather than per notice. Two API keys sharing a placeholder id would
       * share a watermark, which ADR-0331 named as worse than the 503 it caused.
       */
      name: "user_id",
      type: "UUID",
      notNull: true,
      references: USER_OWNED_FK,
    },
    { name: "read_through_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "source",
      type: "TEXT",
      notNull: true,
      check: "source IN ('user_action', 'bulk_mark_read', 'digest_rollup', 'system_backfill')",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_read_watermarks_tenant_user_key",
      columns: ["tenant_id", "user_id"],
    },
  ],
  indexes: [{ name: "idx_notification_read_watermarks_user", columns: ["user_id"] }],
  constraints: [
    {
      kind: "check",
      name: "notification_read_watermarks_not_future_check",
      // A watermark ahead of its own last write would claim the reader has read into the future.
      expression: "read_through_at <= updated_at",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_read_watermarks_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

/**
 * A person's own quiet-hours window and timezone (ADR-0275 had tenant-wide only).
 *
 * Its own table rather than columns on `notification_preferences`, because that table is keyed
 * `(tenant, user, category, channel)` and a window is per-user — storing it there would repeat it once
 * per category/channel pair and let the copies disagree with each other.
 *
 * Every column is nullable because each field falls back to the tenant policy *independently*: a user
 * who sets only a timezone keeps the tenant's window. The two-column CHECK is what stops half a window
 * inheriting its other half and producing a span neither party asked for. An IANA timezone cannot be
 * validated in SQL — only the contract can — so this column is deliberately only length-bounded.
 */
export const META_NOTIFICATION_USER_QUIET_HOURS: TableDefinition = {
  schema: "meta",
  name: "notification_user_quiet_hours",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "user_id", type: "UUID", notNull: true, references: USER_FK },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    {
      name: "start_time",
      type: "TEXT",
      check: "start_time IS NULL OR start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'",
    },
    {
      name: "end_time",
      type: "TEXT",
      check: "end_time IS NULL OR end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'",
    },
    { name: "timezone", type: "TEXT", check: "timezone IS NULL OR length(timezone) <= 64" },
    {
      name: "behavior",
      type: "TEXT",
      check:
        "behavior IS NULL OR behavior IN ('deliver_anyway', 'defer_to_morning', 'batch_until_morning', 'drop_silently')",
    },
    // NULL means "inherit the tenant's list"; an empty array means "override it to nothing". The two
    // are different answers and the contract distinguishes them, so the column must too.
    { name: "bypass_categories", type: "TEXT[]" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "source",
      type: "TEXT",
      notNull: true,
      check: "source IN ('user_set', 'admin_set', 'import')",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_user_quiet_hours_tenant_user_key",
      columns: ["tenant_id", "user_id"],
    },
  ],
  indexes: [{ name: "idx_notification_user_quiet_hours_user", columns: ["user_id"] }],
  constraints: [
    {
      kind: "check",
      name: "notification_user_quiet_hours_window_pair_check",
      // Half a window is not a window: the missing half would be inherited and produce a span the
      // user never asked for.
      expression: "(start_time IS NULL) = (end_time IS NULL)",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_user_quiet_hours_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

/**
 * The consecutive-`fax` count ADR-0310 left open and ADR-0329 named the shape of.
 *
 * One row per (tenant, number), **not** an append-only log: what a threshold needs is the *current
 * run*, and a log would make "consecutive" a query rather than a column — and would grow without
 * bound for a fact its own next observation supersedes.
 *
 * A single `AnsweredBy=fax` is a detector's guess from a few hundred milliseconds of audio and must
 * never produce a suppression (ADR-0302's rule that a safety record never widens on an inference).
 * A *run* of them inside a window, with no answered call between, is what a threshold can be
 * crossed by — and the row is the evidence an operator reads before trusting the block.
 */
export const META_NOTIFICATION_FAX_OBSERVATIONS: TableDefinition = {
  schema: "meta",
  name: "notification_fax_observations",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    // Normalised by `normalizeRecipientAddress` before it gets here, so this key and the
    // suppression the run eventually justifies are derived from one string (ADR-0302).
    { name: "recipient_address", type: "TEXT", notNull: true },
    // `> 0`, because a run of zero *is* an absent row: a reset deletes rather than zeroing, since
    // the two would otherwise be two spellings of one fact.
    { name: "consecutive_count", type: "INTEGER", notNull: true, check: "consecutive_count > 0" },
    { name: "first_observed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_observed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // The `CallSid` the run last advanced on — the counter's only dedup key. Twilio retries a
    // callback that did not answer 2xx, and unlike a suppression (whose id commits to its content)
    // nothing about a count is naturally idempotent, so one call's retries would have walked a
    // number to the threshold on their own.
    { name: "last_call_sid", type: "TEXT" },
    // Which branch the last observation took. Stored rather than derived in `RETURNING`, because
    // `RETURNING` sees the *new* row while all four branches are statements about the old one.
    {
      name: "last_disposition",
      type: "TEXT",
      notNull: true,
      check: "last_disposition IN ('started', 'advanced', 'restarted', 'duplicate')",
    },
    // When a run first crossed a configured threshold. `COALESCE`-stamped so a run that keeps
    // growing past it does not walk this forward — the row has to be able to say when the block
    // began, not when it was last reconfirmed.
    { name: "suppressed_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  indexes: [
    // Total rather than predicated: the counter's `ON CONFLICT (tenant_id, recipient_address)`
    // needs exactly this arbiter, and there is only ever one run per number.
    {
      name: "notification_fax_observations_tenant_address_key",
      columns: ["tenant_id", "recipient_address"],
      unique: true,
    },
    { name: "idx_notification_fax_observations_suppressed", columns: ["suppressed_at"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_fax_observations_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

/**
 * The wrapped per-tenant data key for at-rest column encryption (ADR-0347).
 *
 * ADR-0338 derives that key — `HKDF(COLUMN_ENCRYPTION_SECRET, salt = tenantId, info = …)` — and
 * stores nothing, which is why it cannot be **destroyed**: the key exists wherever the deployment
 * secret does, so an Article 17 erasure that drops a tenant's schema leaves every backup's
 * ciphertext recoverable forever. This table is the half that makes destruction expressible: the key
 * is generated at random, wrapped under a KEK derived from the same deployment secret, and the
 * wrapped bytes are the only copy.
 *
 * **What destroying a row buys, stated precisely, because ADR-0338 overclaimed it.** It is not
 * "unrecoverable including from backups": the wrapped key and the ciphertext share this database, so
 * one backup holds both. It is a **bounded deletion horizon** — after the row is gone the data is
 * recoverable only from backups taken before that moment, and only until those expire — where a
 * derived key gives no horizon at all. That bound is the deployment's backup retention, and a KEK
 * held outside the backup set (a KMS, `KEY_MANAGEMENT_KINDS`' `customer-managed-byok`) is what would
 * remove it.
 *
 * `tenant_id` is **NOT NULL** and there is deliberately no platform arm: a data key is always one
 * tenant's, so `tenant_id IS NULL` would match nothing and ADR-0332's split would be three policies
 * where one is the whole truth. The isolation policy alone is therefore not the permissive shape
 * that sweep was about — there is no platform row to forge.
 *
 * It **cascades with the tenant**, which is the opposite of `PLATFORM_RECORD_TABLES`' rule and for
 * the same reason read the other way: a table whose purpose is to outlive the tenant must not
 * cascade, and this one's purpose is to *not* outlive it. The erasure deletes the row by name first
 * (it carries `tenant_id`, so `eraseSharedTablesWithin` reaches it), so the cascade is a second
 * fence rather than the mechanism.
 */
export const META_TENANT_DATA_KEYS: TableDefinition = {
  schema: "meta",
  name: "tenant_data_keys",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    /** The DEK's own generation. A rekey mints the next one; `1` is the first envelope key. */
    {
      name: "generation",
      type: "INTEGER",
      notNull: true,
      default: "1",
      check: "generation >= 1",
    },
    /**
     * `aeadSeal(kek, dek, dataKeyWrapAad(tenantId, generation))` — `nonce || ciphertext || tag`.
     * The AAD binds the wrap to this row's tenant and generation, so a row copied between tenants
     * fails to unwrap and `tenant_id` is not the only thing keeping them apart.
     */
    { name: "wrapped_key", type: "BYTEA", notNull: true },
    /**
     * Which KEK generation wrapped it. Recorded rather than assumed because a KEK rotation re-wraps
     * every DEK without re-encrypting a single column — the envelope's unambiguous win — and a
     * row's own answer is what makes that rotation checkable mid-flight.
     */
    {
      name: "kek_generation",
      type: "INTEGER",
      notNull: true,
      check: "kek_generation >= 1",
    },
    /**
     * Where the key came from, which is what decides whether destroying the row destroys anything.
     *
     * `random` is `generateDataKey()` and has no derivation path, so the row is the only copy.
     * `seeded_from_derived` is ADR-0338's derived key stored as-is, which keeps a tenant's existing
     * ciphertext readable through the switch and is **not shreddable** — the key is still
     * recomputable from the deployment secret. The distinction is a column and not an inference
     * because the shreddability claim is read off it, and a claim inferred from the key's bytes
     * would be unanswerable.
     */
    {
      name: "provenance",
      type: "TEXT",
      notNull: true,
      check: "provenance IN ('random', 'seeded_from_derived')",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "tenant_data_keys_tenant_generation_key",
      columns: ["tenant_id", "generation"],
    },
  ],
  indexes: [{ name: "idx_tenant_data_keys_tenant", columns: ["tenant_id"] }],
  rls: {
    enabled: true,
    policies: [
      {
        name: "tenant_data_keys_tenant_isolation",
        using: TENANT_ISOLATION_USING,
      },
    ],
  },
};

/**
 * A prospective customer's request for a workspace, submitted through the public intake and decided
 * by a platform operator (ADR-0464). Nothing is provisioned at submission; approval creates the
 * tenant, its first user, the membership, the credential and the settings in one transaction.
 *
 * Platform-wide and therefore **no `tenant_id` and no RLS**: a request exists *before* any tenant
 * does, and the tenant it becomes is recorded in `approved_tenant_id`. The row is operational, not
 * evidence — it is swept 30 days after a decision (or at `expires_at` if never decided) — so the
 * permanent record of which terms were accepted lives in the approval's `meta.audit_log` row, which
 * the Article 17 erasure retains.
 */
export const META_ACCESS_REQUESTS: TableDefinition = {
  schema: "meta",
  name: "access_requests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "company_name",
      type: "TEXT",
      notNull: true,
      check: "char_length(company_name) BETWEEN 1 AND 200",
    },
    {
      name: "requested_slug",
      type: "TEXT",
      check: "requested_slug ~ '^[a-z][a-z0-9-]{1,48}$'",
    },
    {
      name: "contact_name",
      type: "TEXT",
      notNull: true,
      check: "char_length(contact_name) BETWEEN 1 AND 200",
    },
    {
      // Lower-case is enforced here rather than trusted to the intake, because the partial unique
      // index below is what makes a re-submit idempotent, and two spellings of one address would be
      // two pending requests.
      name: "email",
      type: "TEXT",
      notNull: true,
      check: "char_length(email) BETWEEN 3 AND 254 AND email = lower(email)",
    },
    { name: "message", type: "TEXT", check: "char_length(message) <= 2000" },
    {
      name: "terms_version",
      type: "TEXT",
      notNull: true,
      check: "char_length(terms_version) BETWEEN 1 AND 64",
    },
    {
      name: "terms_accepted_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("terms_accepted_at"),
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'pending'",
      check: "status IN ('pending', 'approved', 'rejected')",
    },
    {
      // Checked unlike most siblings' `created_at`, because this one is read: the row mapper parses
      // it as an instant and the list cursor is minted from it outside the page's unreadable-row
      // handling, so an `infinity` here would fail the whole page rather than one row.
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
    {
      name: "expires_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("expires_at"),
    },
    { name: "decided_at", type: "TIMESTAMPTZ", check: instantRangeCheck("decided_at") },
    {
      // An actor column: TEXT with no reference, so the operator who decided stays deletable
      // (ADR-0335). The uuid shape is what the reference used to guarantee.
      name: "decided_by",
      type: "TEXT",
      check: uuidShapeCheck("decided_by"),
    },
    {
      name: "decision_reason",
      type: "TEXT",
      check: "char_length(decision_reason) BETWEEN 1 AND 500",
    },
    // No reference at all, deliberately. `ON DELETE SET NULL` would contradict
    // `access_requests_decision_pairing_check` (an approved row must carry this column), so a tenant
    // delete would raise on the request row rather than null it; and ADR-0335's rule is that a column
    // recording a past act must not make its subject undeletable, which `RESTRICT` would.
    { name: "approved_tenant_id", type: "UUID" },
    // A record of the past, so no reference (ADR-0335): the user may be retired independently.
    { name: "approved_user_id", type: "UUID" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      kind: "check",
      name: "access_requests_decision_pairing_check",
      expression:
        "(status = 'pending' AND decided_at IS NULL AND decided_by IS NULL AND decision_reason IS NULL AND approved_tenant_id IS NULL AND approved_user_id IS NULL)" +
        " OR (status = 'approved' AND decided_at IS NOT NULL AND decided_by IS NOT NULL AND approved_tenant_id IS NOT NULL AND approved_user_id IS NOT NULL)" +
        " OR (status = 'rejected' AND decided_at IS NOT NULL AND decided_by IS NOT NULL AND approved_tenant_id IS NULL AND approved_user_id IS NULL)",
    },
  ],
  indexes: [
    {
      // One pending request per address. A re-submit is absorbed by `ON CONFLICT … DO NOTHING`
      // against this index, and the intake answers it exactly as it answers a new one.
      name: "idx_access_requests_pending_email",
      columns: ["email"],
      unique: true,
      where: "status = 'pending'",
    },
    // `IndexSpec` columns are quoted identifiers, so no `DESC`; a btree is read backwards as cheaply.
    { name: "idx_access_requests_status_created", columns: ["status", "created_at"] },
    {
      name: "idx_access_requests_pending_expiry",
      columns: ["expires_at"],
      where: "status = 'pending'",
    },
  ],
};

/**
 * A tenant's OpenID Connect identity provider (ADR-0490): one per tenant, so `/v1/auth/oidc/start`
 * resolves the tenant's slug to exactly one issuer.
 *
 * A new table rather than `meta.sso_providers`, which is catalogued and has no writer, for three
 * measured reasons. Its `client_secret_sha256` is a digest, and a confidential client must *send*
 * its secret to the token endpoint, so the one column a confidential client needs cannot be stored
 * there. Its `created_by` is `UUID NOT NULL REFERENCES meta.users ON DELETE RESTRICT` — ADR-0335's
 * actor class — so the shipped bootstrap api-key (a principal naming no `meta.users` row) could
 * never write it, and dropping that reference is `--allow-loosening` on every existing deployment.
 * And its config contract (`OidcProviderConfigSchema`) stores the endpoints statically and
 * requires `jit_policy`, while this design discovers the endpoints from the issuer and refuses
 * just-in-time provisioning by construction.
 *
 * `client_secret_sealed` is the confidential client's secret sealed (AES-256-GCM) under a key derived
 * per tenant from `OIDC_SSO_SECRET`; NULL is a public client, which authenticates to the token
 * endpoint by PKCE alone. The secret is never stored in a form this table's reader can use without
 * the deployment secret.
 */
export const META_TENANT_OIDC_PROVIDERS: TableDefinition = {
  schema: "meta",
  name: "tenant_oidc_providers",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "tenant_id",
      type: "UUID",
      notNull: true,
      references: TENANT_FK,
      unique: { constraintName: "tenant_oidc_providers_tenant_id_key" },
    },
    {
      name: "issuer",
      type: "TEXT",
      notNull: true,
      check: "char_length(issuer) BETWEEN 8 AND 2048 AND issuer ~ '^https?://'",
    },
    {
      name: "client_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(client_id) BETWEEN 1 AND 512",
    },
    // The length is a `char_length` bound and not a regex repetition count:
    // Postgres caps a bound at 255 (RE_DUP_MAX) and compiles the regex when the
    // CHECK is EVALUATED, not when the table is created — so `{40,4096}` applied
    // cleanly and then raised on the first INSERT (found live, ADR-0490).
    {
      name: "client_secret_sealed",
      type: "TEXT",
      check:
        "char_length(client_secret_sealed) BETWEEN 40 AND 4096 AND client_secret_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    {
      name: "allowed_email_domains",
      type: "TEXT[]",
      notNull: true,
      check: "cardinality(allowed_email_domains) BETWEEN 1 AND 64",
    },
    {
      name: "scopes",
      type: "TEXT[]",
      notNull: true,
      check: "'openid' = ANY(scopes) AND 'email' = ANY(scopes) AND cardinality(scopes) <= 32",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // An actor column: TEXT with no reference, so the operator who configured it stays deletable
    // (ADR-0335), and a principal naming no `meta.users` row can still be recorded.
    { name: "updated_by", type: "TEXT", check: "char_length(updated_by) BETWEEN 1 AND 200" },
  ],
  primaryKey: ["id"],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_oidc_providers_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Which `meta.users` row an identity provider's subject signed in as, per tenant and issuer
 * (ADR-0490).
 *
 * OpenID Connect's stable identifier is `(iss, sub)` and an email address is not: an IdP may let an
 * address move to another account. So the address is used once, to *enrol* a subject against the
 * user who holds it, and every later sign-in by that subject is resolved through this row. A second
 * subject presenting an address whose user is already linked to a different subject is refused,
 * which is what stops a reassigned address from taking over the account it used to name.
 *
 * `user_id` cascades with the user, because a link is that person's own state (`USER_OWNED_FK`).
 */
export const META_TENANT_OIDC_SUBJECTS: TableDefinition = {
  schema: "meta",
  name: "tenant_oidc_subjects",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "issuer",
      type: "TEXT",
      notNull: true,
      check: "char_length(issuer) BETWEEN 8 AND 2048",
    },
    {
      name: "subject",
      type: "TEXT",
      notNull: true,
      check: "char_length(subject) BETWEEN 1 AND 255",
    },
    { name: "user_id", type: "UUID", notNull: true, references: USER_OWNED_FK },
    { name: "linked_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "tenant_oidc_subjects_subject_key", columns: ["tenant_id", "issuer", "subject"] },
    { name: "tenant_oidc_subjects_user_key", columns: ["tenant_id", "issuer", "user_id"] },
  ],
  indexes: [{ name: "idx_tenant_oidc_subjects_user", columns: ["user_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_oidc_subjects_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * A tenant's automated workers (ADR-0501): an identity per agent, so the audit trail says *which*
 * agent did what and one agent can be suspended or revoked without touching any other credential.
 *
 * Not a `meta.users` row, on purpose: an agent is not a person, so it must not satisfy any check
 * that asks for one (four-eyes, password, Article 17 verification) and must not receive a person's
 * notifications — and `meta.users.email` is required, which an agent does not have.
 *
 * `token_sha256` is the digest of a 256-bit random secret and never the secret: the token is shown
 * once at creation or rotation and is unrecoverable afterwards. A plain digest and not a password
 * KDF, because the input is uniformly random and so cannot be guessed from its hash, and because it
 * is checked on every request an agent makes.
 *
 * `automatic_writes` is the autonomy grant: `Entity.create` / `Entity.update` pairs this agent may
 * perform without a person's approval. Everything not named there that writes needs approval, and
 * deletes and lifecycle transitions are never automatic — the server decides that, not this column.
 */
export const META_AGENTS: TableDefinition = {
  schema: "meta",
  name: "agents",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "name",
      type: "TEXT",
      notNull: true,
      check: "char_length(name) BETWEEN 1 AND 100",
    },
    { name: "description", type: "TEXT", check: "char_length(description) <= 1000" },
    {
      name: "primary_role",
      type: "TEXT",
      notNull: true,
      check: "char_length(primary_role) BETWEEN 1 AND 200",
    },
    {
      name: "secondary_roles",
      type: "TEXT[]",
      notNull: true,
      default: "'{}'",
      check: "cardinality(secondary_roles) <= 32",
    },
    {
      name: "automatic_writes",
      type: "TEXT[]",
      notNull: true,
      default: "'{}'",
      check: "cardinality(automatic_writes) <= 400",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('active', 'suspended', 'revoked')",
    },
    {
      name: "token_sha256",
      type: "TEXT",
      notNull: true,
      check: "token_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "token_issued_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // Actor columns: TEXT with no reference, so the person who created or revoked an agent stays
    // deletable (ADR-0335).
    {
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(created_by) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_by", type: "TEXT", check: "char_length(updated_by) BETWEEN 1 AND 200" },
    // The agent's task (ADR-0502): what the server-side run loop asks the model to do for it, how
    // often, how many steps one run may take and what one calendar month of its runs may cost. A
    // null task is an agent that only ever acts through its own token.
    { name: "instructions", type: "TEXT", check: "char_length(instructions) BETWEEN 1 AND 8000" },
    {
      name: "run_every_minutes",
      type: "INTEGER",
      check: "run_every_minutes BETWEEN 15 AND 10080",
    },
    {
      name: "max_steps_per_run",
      type: "INTEGER",
      notNull: true,
      default: "12",
      check: "max_steps_per_run BETWEEN 1 AND 40",
    },
    {
      name: "monthly_budget_usd",
      type: "NUMERIC(10,2)",
      notNull: true,
      default: "5",
      check: "monthly_budget_usd BETWEEN 0 AND 10000",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "agents_tenant_name_key", columns: ["tenant_id", "name"] },
    { name: "agents_token_sha256_key", columns: ["token_sha256"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "agents_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * What an agent asked a person to do (ADR-0502). The exact request — operation, path parameters and
 * body — is stored, so what a person approves is what runs; approving runs it **as that person**,
 * through every check their own request would meet, and the row records the outcome.
 *
 * `agent_id` and `decided_by` carry no reference, by ADR-0335's actor rule: a record of who asked and
 * who decided is a record of the past.
 */
export const META_AGENT_PROPOSALS: TableDefinition = {
  schema: "meta",
  name: "agent_proposals",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "agent_id", type: "UUID", notNull: true },
    // The run that filed it, when the server's run loop did; null when the agent called the route itself.
    { name: "run_id", type: "UUID" },
    {
      name: "operation_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(operation_id) BETWEEN 1 AND 200",
    },
    { name: "entity", type: "TEXT", notNull: true, check: "char_length(entity) BETWEEN 1 AND 200" },
    {
      name: "action",
      type: "TEXT",
      notNull: true,
      check: "action IN ('create', 'update', 'delete', 'transition')",
    },
    { name: "transition", type: "TEXT", check: "char_length(transition) BETWEEN 1 AND 200" },
    {
      name: "params",
      type: "JSONB",
      notNull: true,
      default: "'{}'::jsonb",
      check: "jsonb_typeof(params) = 'object'",
    },
    { name: "body", type: "JSONB", check: "jsonb_typeof(body) = 'object'" },
    {
      name: "rationale",
      type: "TEXT",
      notNull: true,
      check: "char_length(rationale) BETWEEN 1 AND 2000",
    },
    {
      name: "request_sha256",
      type: "TEXT",
      notNull: true,
      check: "request_sha256 ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('pending', 'approved', 'failed', 'rejected', 'withdrawn', 'expired')",
    },
    {
      name: "expires_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("expires_at"),
    },
    { name: "decided_by", type: "TEXT", check: "char_length(decided_by) BETWEEN 1 AND 200" },
    { name: "decided_at", type: "TIMESTAMPTZ", check: instantRangeCheck("decided_at") },
    { name: "decision_note", type: "TEXT", check: "char_length(decision_note) BETWEEN 1 AND 2000" },
    { name: "result_status", type: "INTEGER", check: "result_status BETWEEN 100 AND 599" },
    { name: "result_error", type: "TEXT", check: "char_length(result_error) BETWEEN 1 AND 200" },
    {
      name: "result_record_id",
      type: "TEXT",
      check: "char_length(result_record_id) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      // The W3C `traceparent` of the request that queued this row (ADR-0632), so the work carried out
      // later can name its origin. Version 00 only, as this binary writes it; NULL when queued outside
      // a trace.
      name: "origin_traceparent",
      type: "TEXT",
      check: "origin_traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$'",
    },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // A pending proposal has no decision, and every other status has one: who and when.
      kind: "check",
      name: "agent_proposals_decision_pair_check",
      expression:
        "(status = 'pending') = (decided_by IS NULL) AND (status = 'pending') = (decided_at IS NULL)",
    },
  ],
  indexes: [
    { name: "idx_agent_proposals_tenant_status", columns: ["tenant_id", "status", "created_at"] },
    {
      // One pending copy of one request per agent: a scheduled run that wants the same thing again
      // finds the proposal it already filed rather than queueing a second.
      name: "idx_agent_proposals_pending_request",
      columns: ["tenant_id", "agent_id", "request_sha256"],
      unique: true,
      where: "status = 'pending'",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "agent_proposals_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * One run of an agent's task by the server's run loop (ADR-0502): what started it, how it ended, how
 * many steps it took and what it cost. `actions` names each step's act and outcome and carries no
 * field value, so the row says what the agent did without copying the tenant's data into it.
 */
export const META_AGENT_RUNS: TableDefinition = {
  schema: "meta",
  name: "agent_runs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "agent_id", type: "UUID", notNull: true },
    { name: "trigger", type: "TEXT", notNull: true, check: "trigger IN ('schedule', 'manual')" },
    { name: "requested_by", type: "TEXT", check: "char_length(requested_by) BETWEEN 1 AND 200" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('running', 'completed', 'stopped', 'failed')",
    },
    { name: "stop_reason", type: "TEXT", check: "char_length(stop_reason) BETWEEN 1 AND 200" },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "finished_at", type: "TIMESTAMPTZ", check: instantRangeCheck("finished_at") },
    {
      name: "steps",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "steps BETWEEN 0 AND 100",
    },
    { name: "writes", type: "INTEGER", notNull: true, default: "0", check: "writes >= 0" },
    { name: "proposals", type: "INTEGER", notNull: true, default: "0", check: "proposals >= 0" },
    {
      name: "cost_usd",
      type: "NUMERIC(12,6)",
      notNull: true,
      default: "0",
      check: "cost_usd >= 0",
    },
    { name: "summary", type: "TEXT", check: "char_length(summary) BETWEEN 1 AND 4000" },
    {
      name: "actions",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(actions) = 'array'",
    },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      kind: "check",
      name: "agent_runs_finished_pair_check",
      expression: "(status = 'running') = (finished_at IS NULL)",
    },
  ],
  indexes: [
    { name: "idx_agent_runs_agent_started", columns: ["tenant_id", "agent_id", "started_at"] },
    {
      // One run of one agent at a time, held by the database rather than by each process's memory,
      // so two replicas' schedulers cannot both start it.
      name: "idx_agent_runs_one_running",
      columns: ["tenant_id", "agent_id"],
      unique: true,
      where: "status = 'running'",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "agent_runs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Which industry pack a company is served (ADR-0523): one row per company that has ever been given
 * one. A deployment serves one boot manifest; a company assigned a pack that extends it is served the
 * pack instead, on the same server. `status` keeps a removed pack's row (`removed`) and a removal that
 * had to keep the pack readable (`lapsed`), so the activation poller sees every change and the trail
 * of who changed it outlives the change. `changed_by` is an actor column with no reference
 * (ADR-0335) and is null exactly when billing made the change, which names no person.
 *
 * Erased with the tenant's other shared-table rows by Article 17: a record of what a company was
 * sold is the company's data, and the platform's own record of the sale is the audit trail.
 */
export const META_TENANT_INDUSTRY_PACKS: TableDefinition = {
  schema: "meta",
  name: "tenant_industry_packs",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "pack", type: "TEXT", notNull: true, check: "pack ~ '^[a-z][a-z0-9-]{0,62}$'" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('active', 'lapsed', 'removed')",
    },
    { name: "source", type: "TEXT", notNull: true, check: "source IN ('operator', 'billing')" },
    { name: "changed_by", type: "TEXT", check: "char_length(changed_by) BETWEEN 1 AND 200" },
    { name: "reason", type: "TEXT", check: "char_length(reason) BETWEEN 1 AND 500" },
    { name: "assigned_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "revision", type: "INTEGER", notNull: true, default: "1", check: "revision >= 1" },
  ],
  primaryKey: ["tenant_id"],
  constraints: [
    {
      kind: "check",
      name: "tenant_industry_packs_actor_matches_source",
      expression: "(source = 'operator') = (changed_by IS NOT NULL)",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "tenant_industry_packs_tenant_isolation", using: TENANT_ISOLATION_USING },
      {
        // The activation poller's cross-tenant watermark read (ADR-0409's grant), so a pack assigned
        // or removed on one replica invalidates the others' cached gateways.
        name: "tenant_industry_packs_platform_activation_read",
        command: "SELECT",
        using: "current_setting('app.platform_manifest_activation', true) = 'on'",
      },
    ],
  },
};

/**
 * The trial a company's approval starts in Stripe, and where that step has got to (ADR-0525).
 *
 * Approving a sign-up must never fail because Stripe is down, so the trial is a step recorded here
 * and carried out after the approval commits, then retried until Stripe answers. Platform-wide, like
 * `meta.access_requests` and for its reason: the retry is the platform's own work across every
 * company, and no tenant reads it. The company is named by `erp_tenant_id` — the metadata name the
 * Stripe customer carries — with no reference, because the row is an operational record and a
 * tenant's retirement must not depend on it. It holds no personal data: the contact's address and
 * the company's name are read at retry time from `meta.users` and `meta.tenants`.
 */
export const META_BILLING_TRIAL_STARTS: TableDefinition = {
  schema: "meta",
  name: "billing_trial_starts",
  columns: [
    { name: "erp_tenant_id", type: "UUID", notNull: true },
    // A record of who the company's first administrator was: no reference (ADR-0335).
    { name: "contact_user_id", type: "UUID", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'pending'",
      check: "status IN ('pending', 'customer_created', 'started')",
    },
    {
      name: "stripe_customer_id",
      type: "TEXT",
      check: "char_length(stripe_customer_id) BETWEEN 1 AND 255",
    },
    {
      name: "stripe_subscription_id",
      type: "TEXT",
      check: "char_length(stripe_subscription_id) BETWEEN 1 AND 255",
    },
    { name: "attempts", type: "INTEGER", notNull: true, default: "0", check: "attempts >= 0" },
    { name: "last_error", type: "TEXT", check: "char_length(last_error) BETWEEN 1 AND 500" },
    {
      name: "next_attempt_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("next_attempt_at"),
    },
    {
      name: "created_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("created_at"),
    },
    {
      name: "updated_at",
      type: "TIMESTAMPTZ",
      notNull: true,
      default: "now()",
      check: instantRangeCheck("updated_at"),
    },
  ],
  primaryKey: ["erp_tenant_id"],
  indexes: [{ name: "idx_billing_trial_starts_due", columns: ["status", "next_attempt_at"] }],
  constraints: [
    {
      kind: "check",
      name: "billing_trial_starts_progress_pairing_check",
      expression:
        "(status = 'pending') OR (status = 'customer_created' AND stripe_customer_id IS NOT NULL) OR " +
        "(status = 'started' AND stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL)",
    },
  ],
};

// ── E-invoicing (ADR-0530, ADR-0531) ── begin ──────────────────────────────────────────────────────

/**
 * One e-invoicing unit per tenant registration (ADR-0530): for Saudi Arabia a ZATCA "EGS unit" — the
 * device or solution that signs, with its own ECDSA key, its CSIDs and its own hash chain — and for the
 * UAE the connection to the tenant's accredited service provider (ADR-0531).
 *
 * **Every secret is sealed**, never stored in the clear: the private key, both CSID tokens with their
 * API secrets, and an ASP's credentials, each AES-256-GCM under a key derived per tenant from
 * `EINVOICE_SECRET` with the tenant, the unit and the field in the associated data, so a sealed value
 * copied to another row or another tenant does not open there. The certificate is public and stored
 * as issued. `last_icv` / `last_invoice_hash` are the chain head, advanced only under a row lock in the
 * transaction that stores the document they chain to, so one unit has exactly one chain however many
 * invoices are issued at once. At most one active unit per tenant.
 *
 * An Egyptian unit (jurisdiction `EG`, ADR-0545) is the taxpayer's ERP system registered with ETA: its
 * OAuth client id and secret (and, when the signing key is on a token, the signing service's address
 * and credential) are sealed in `production_token_sealed` — the credential the unit uses in production,
 * as a ZATCA unit's production CSID is — a software signing key in `private_key_sealed`, and the
 * signing certificate in `certificate`. ETA keeps no hash chain, so the chain head never moves.
 */
export const META_EINVOICE_UNITS: TableDefinition = {
  schema: "meta",
  name: "einvoice_units",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "unit_id",
      type: "TEXT",
      notNull: true,
      check: "unit_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'",
    },
    {
      name: "jurisdiction",
      type: "TEXT",
      notNull: true,
      check: "jurisdiction IN ('SA', 'AE', 'EG')",
    },
    {
      name: "environment",
      type: "TEXT",
      notNull: true,
      check: "environment IN ('sandbox', 'simulation', 'production')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('onboarding', 'active', 'retired')",
    },
    {
      name: "endpoint",
      type: "TEXT",
      notNull: true,
      check: "char_length(endpoint) BETWEEN 1 AND 500",
    },
    { name: "egs_serial", type: "TEXT", check: "char_length(egs_serial) BETWEEN 1 AND 200" },
    { name: "certificate", type: "TEXT", check: "certificate ~ '^[A-Za-z0-9+/=]+$'" },
    { name: "private_key_sealed", type: "TEXT", check: "private_key_sealed ~ '^[A-Za-z0-9_-]+$'" },
    {
      name: "compliance_token_sealed",
      type: "TEXT",
      check: "compliance_token_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    {
      name: "production_token_sealed",
      type: "TEXT",
      check: "production_token_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    {
      name: "asp_credentials_sealed",
      type: "TEXT",
      check: "asp_credentials_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    { name: "last_icv", type: "BIGINT", notNull: true, default: "0", check: "last_icv >= 0" },
    {
      name: "last_invoice_hash",
      type: "TEXT",
      notNull: true,
      // base64(hex(sha256("0"))): ZATCA's stated previous-invoice hash for a unit's first document.
      default:
        "'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ=='",
      check: "last_invoice_hash ~ '^[A-Za-z0-9+/=]{1,200}$'",
    },
    { name: "created_by", type: "TEXT", check: "char_length(created_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "unit_id"],
  indexes: [
    {
      name: "uq_einvoice_units_one_active",
      columns: ["tenant_id"],
      unique: true,
      where: "status = 'active'",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "einvoice_units_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * One e-invoice per issue of an ERP invoice or credit note (ADR-0530, ADR-0531): the document this
 * platform built (and, in Saudi Arabia, signed), what the authority answered, and where it stands.
 *
 * `document_xml` is what was submitted, never rewritten; `authority_xml` is ZATCA's cleared document,
 * which is the one the buyer must be given for a standard invoice. `icv` is the unit's counter, unique
 * per unit, so a retry resubmits the stored document rather than taking a new link. A rejected
 * document keeps its place in the chain — its counter and hash are spent — and a new issue of the same
 * invoice is a new row; at most one row per source is anything but rejected.
 */
export const META_EINVOICE_DOCUMENTS: TableDefinition = {
  schema: "meta",
  name: "einvoice_documents",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "document_id",
      type: "TEXT",
      notNull: true,
      check: "document_id ~ '^edoc_[0-9a-f]{32}$'",
    },
    {
      name: "unit_id",
      type: "TEXT",
      notNull: true,
      check: "unit_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'",
    },
    {
      name: "source_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(source_id) BETWEEN 1 AND 200",
    },
    {
      name: "source_number",
      type: "TEXT",
      notNull: true,
      check: "char_length(source_number) BETWEEN 1 AND 200",
    },
    {
      name: "document_kind",
      type: "TEXT",
      notNull: true,
      check: "document_kind IN ('zatca_standard', 'zatca_simplified', 'pint_ae', 'eta')",
    },
    {
      name: "document_type",
      type: "TEXT",
      notNull: true,
      // `debit_note` since ADR-0539 (ZATCA type 383) and ADR-0545 (ETA type D), both from
      // `Invoice.document_type`. A widening, so the reconciler plans it on a populated table
      // (ADR-0363) and an existing deployment needs no manual SQL.
      check: "document_type IN ('invoice', 'credit_note', 'debit_note')",
    },
    { name: "icv", type: "BIGINT", check: "icv >= 1" },
    { name: "document_uuid", type: "UUID", notNull: true },
    {
      name: "previous_invoice_hash",
      type: "TEXT",
      check: "previous_invoice_hash ~ '^[A-Za-z0-9+/=]{1,200}$'",
    },
    { name: "invoice_hash", type: "TEXT", check: "invoice_hash ~ '^[A-Za-z0-9+/=]{1,200}$'" },
    { name: "document_xml", type: "TEXT", notNull: true, check: "char_length(document_xml) >= 1" },
    { name: "authority_xml", type: "TEXT", check: "char_length(authority_xml) >= 1" },
    { name: "qr", type: "TEXT", check: "qr ~ '^[A-Za-z0-9+/=]+$' AND char_length(qr) <= 700" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check:
        "status IN ('pending', 'cleared', 'reported', 'accepted', 'rejected', 'submitted', 'valid', 'cancelled')",
    },
    {
      name: "messages",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(messages) = 'array'",
    },
    { name: "attempts", type: "INTEGER", notNull: true, default: "0", check: "attempts >= 0" },
    { name: "last_attempt_at", type: "TIMESTAMPTZ" },
    { name: "last_failure", type: "TEXT", check: "char_length(last_failure) BETWEEN 1 AND 500" },
    { name: "report_deadline_at", type: "TIMESTAMPTZ" },
    { name: "decided_at", type: "TIMESTAMPTZ" },
    { name: "created_by", type: "TEXT", check: "char_length(created_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // What ETA assigned an Egyptian document when it accepted it for validation (ADR-0545): its UUID
    // (26 characters), the long ID a printout and the public share link carry, and the submission it
    // arrived in. Null until ETA has accepted the document, and for every other jurisdiction.
    { name: "authority_uuid", type: "TEXT", check: "authority_uuid ~ '^[A-Za-z0-9]{1,64}$'" },
    {
      name: "authority_long_id",
      type: "TEXT",
      check: "authority_long_id ~ '^[A-Za-z0-9]{1,100}$'",
    },
    { name: "submission_id", type: "TEXT", check: "submission_id ~ '^[A-Za-z0-9]{1,64}$'" },
  ],
  primaryKey: ["tenant_id", "document_id"],
  indexes: [
    {
      name: "uq_einvoice_documents_unit_icv",
      columns: ["tenant_id", "unit_id", "icv"],
      unique: true,
      where: "icv IS NOT NULL",
    },
    {
      name: "uq_einvoice_documents_live_source",
      columns: ["tenant_id", "source_id"],
      unique: true,
      // A cancelled Egyptian document frees its invoice as a rejected one does (ADR-0545): ETA's
      // remedy for wrong buyer or invoice details is to cancel, correct and issue again.
      where: "status NOT IN ('rejected', 'cancelled')",
    },
    {
      name: "idx_einvoice_documents_pending",
      columns: ["tenant_id", "created_at"],
      where: "status = 'pending'",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "einvoice_documents_tenant_isolation", using: TENANT_ISOLATION_USING },
      // Statutorily retained (ADR-0538): a tenant's issued e-invoices outlive an Article 17 erasure
      // under the Saudi and UAE tax-record rules, so a tenant may not delete them either — the same
      // fence `meta.invoices` carries, for the same reason. Nothing in the workspace deletes from this
      // table; a rejected document keeps its row because its ICV and hash are spent.
      retainedRecordNoTenantDelete("einvoice_documents"),
    ],
  },
};

/**
 * A supplier's e-invoice this tenant received and recorded as a bill (ADR-0577): the original document
 * exactly as it arrived, the facts that identify it, the result of every check run on it, and the bill
 * it became. One row per supplier document — the unique key is the format, the supplier's tax number,
 * the document type and the supplier's own number — so the same document cannot be billed twice, and
 * the row is written in the bill's own transaction, so a bill recorded from an e-invoice always has its
 * original beside it.
 *
 * **Statutorily retained**, like the e-invoices this tenant issues (ADR-0538): a received tax invoice
 * is the buyer's evidence for deducting its input VAT, and the Saudi, UAE and Egyptian rules keep it
 * for the same periods as an issued one, so it outlives an Article 17 erasure under the obligation its
 * format names and a tenant may not delete it either.
 */
export const META_RECEIVED_EINVOICES: TableDefinition = {
  schema: "meta",
  name: "received_einvoices",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "received_id",
      type: "TEXT",
      notNull: true,
      check: "received_id ~ '^rein_[0-9a-f]{32}$'",
    },
    {
      name: "document_format",
      type: "TEXT",
      notNull: true,
      check: "document_format IN ('zatca', 'pint_ae', 'eta')",
    },
    {
      name: "document_type",
      type: "TEXT",
      notNull: true,
      check: "document_type IN ('invoice', 'credit_note', 'debit_note')",
    },
    {
      name: "supplier_tax_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(supplier_tax_id) BETWEEN 1 AND 64",
    },
    { name: "supplier_name", type: "TEXT", check: "char_length(supplier_name) BETWEEN 1 AND 500" },
    {
      name: "document_number",
      type: "TEXT",
      notNull: true,
      check: "char_length(document_number) BETWEEN 1 AND 200",
    },
    { name: "document_uuid", type: "TEXT", check: "char_length(document_uuid) BETWEEN 1 AND 64" },
    {
      name: "issue_date",
      type: "TEXT",
      notNull: true,
      check: "issue_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'",
    },
    { name: "currency", type: "TEXT", notNull: true, check: "currency ~ '^[A-Z]{3}$'" },
    {
      name: "content_sha256",
      type: "TEXT",
      notNull: true,
      check: "content_sha256 ~ '^[0-9a-f]{64}$'",
    },
    { name: "content", type: "TEXT", notNull: true, check: "char_length(content) >= 1" },
    {
      name: "content_media_type",
      type: "TEXT",
      notNull: true,
      check: "content_media_type IN ('application/xml', 'application/json')",
    },
    {
      name: "checks",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(checks) = 'array'",
    },
    {
      name: "bill_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(bill_id) BETWEEN 1 AND 200",
    },
    // Who recorded it: a record of the past, so no foreign key (ADR-0335).
    {
      name: "received_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(received_by) BETWEEN 1 AND 200",
    },
    { name: "received_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "received_id"],
  indexes: [
    {
      name: "uq_received_einvoices_document",
      columns: [
        "tenant_id",
        "document_format",
        "supplier_tax_id",
        "document_type",
        "document_number",
      ],
      unique: true,
    },
    { name: "idx_received_einvoices_bill", columns: ["tenant_id", "bill_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "received_einvoices_tenant_isolation", using: TENANT_ISOLATION_USING },
      // Retained under the tax-record rules (ADR-0577, ADR-0538's fence): a tenant may not delete the
      // original of a bill it recorded.
      retainedRecordNoTenantDelete("received_einvoices"),
    ],
  },
};

// ── E-invoicing ── end ───────────────────────────────────────────────────────────────────────────

// ── Drug track-and-trace reporting (ADR-0543) ── begin ──────────────────────────────────────────────

/**
 * A tenant's connection to one national drug track-and-trace system (ADR-0543): Saudi Arabia's RSD
 * (SFDA's Drug Track and Trace System), the UAE's Tatmeen, or Egypt's track-and-trace (EDA). One row
 * per tenant and authority. `sender_gln` is the GLN the authority registered the distributor under.
 *
 * **The credentials are sealed**, never stored in the clear: a JSON of whatever the authority issues
 * (a username and password, a bearer token, an API key), AES-256-GCM under a key derived per tenant
 * from `TRACK_TRACE_SECRET`, with the tenant, the authority and the field as associated data — the
 * construction ADR-0530 uses for e-invoicing credentials.
 */
export const META_TRACK_TRACE_CONNECTIONS: TableDefinition = {
  schema: "meta",
  name: "track_trace_connections",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "authority",
      type: "TEXT",
      notNull: true,
      check: "authority IN ('rsd', 'tatmeen', 'eda')",
    },
    {
      name: "environment",
      type: "TEXT",
      notNull: true,
      check: "environment IN ('test', 'production')",
    },
    {
      name: "endpoint",
      type: "TEXT",
      notNull: true,
      check: "char_length(endpoint) BETWEEN 1 AND 500",
    },
    { name: "sender_gln", type: "TEXT", notNull: true, check: "sender_gln ~ '^[0-9]{13}$'" },
    {
      name: "credentials_sealed",
      type: "TEXT",
      notNull: true,
      check: "credentials_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    { name: "status", type: "TEXT", notNull: true, check: "status IN ('active', 'disabled')" },
    { name: "created_by", type: "TEXT", check: "char_length(created_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "authority"],
  rls: {
    enabled: true,
    policies: [{ name: "track_trace_connections_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * The reporting outbox (ADR-0543): one row per supply-chain event a tenant owes an authority — packs
 * received, dispatched, returned or decommissioned — written **in the transaction of the document
 * that moved them**, so a posted receipt or a shipped shipment and its report commit or roll back
 * together, and drained afterwards with retries.
 *
 * `payload` is the message as built at the moment of the event (an EPCIS document, or the scheme's
 * own envelope) and is never rewritten: a retry resends it. `dedupe_key` names the document and the
 * kind, so a write replayed cannot queue the same event twice. `claim_token` / `claimed_until` let one
 * drainer at a time submit a row without holding a lock across the HTTP call; `status` ends at
 * `accepted`, at `rejected` (the authority refused the content) or at `dead` (retries exhausted), and
 * a person may queue a rejected or dead row again.
 */
export const META_TRACK_TRACE_EVENTS: TableDefinition = {
  schema: "meta",
  name: "track_trace_events",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "event_id", type: "TEXT", notNull: true, check: "event_id ~ '^tte_[0-9a-f]{32}$'" },
    {
      name: "authority",
      type: "TEXT",
      notNull: true,
      check: "authority IN ('rsd', 'tatmeen', 'eda')",
    },
    {
      name: "event_kind",
      type: "TEXT",
      notNull: true,
      check:
        "event_kind IN ('receive', 'dispatch', 'return_receive', 'return_dispatch', 'decommission', 'aggregate', 'disaggregate')",
    },
    {
      name: "dedupe_key",
      type: "TEXT",
      notNull: true,
      check: "char_length(dedupe_key) BETWEEN 1 AND 300",
    },
    {
      name: "source_entity",
      type: "TEXT",
      notNull: true,
      check: "char_length(source_entity) BETWEEN 1 AND 100",
    },
    {
      name: "source_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(source_id) BETWEEN 1 AND 200",
    },
    { name: "occurred_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "pack_count", type: "INTEGER", notNull: true, check: "pack_count >= 1" },
    { name: "payload", type: "TEXT", notNull: true, check: "char_length(payload) >= 1" },
    {
      name: "content_type",
      type: "TEXT",
      notNull: true,
      check: "char_length(content_type) BETWEEN 1 AND 100",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('pending', 'accepted', 'rejected', 'dead')",
    },
    { name: "attempts", type: "INTEGER", notNull: true, default: "0", check: "attempts >= 0" },
    { name: "next_attempt_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "claim_token", type: "TEXT", check: "claim_token ~ '^[0-9a-f]{32}$'" },
    { name: "claimed_until", type: "TIMESTAMPTZ" },
    { name: "last_attempt_at", type: "TIMESTAMPTZ" },
    {
      name: "authority_reference",
      type: "TEXT",
      check: "char_length(authority_reference) BETWEEN 1 AND 200",
    },
    {
      name: "messages",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(messages) = 'array'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "event_id"],
  indexes: [
    {
      name: "uq_track_trace_events_dedupe",
      columns: ["tenant_id", "authority", "dedupe_key"],
      unique: true,
    },
    {
      name: "idx_track_trace_events_due",
      columns: ["tenant_id", "next_attempt_at"],
      where: "status = 'pending'",
    },
    { name: "idx_track_trace_events_status", columns: ["tenant_id", "status", "created_at"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "track_trace_events_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

// ── Drug track-and-trace reporting ── end ───────────────────────────────────────────────────────────

// ── Team chat (ADR-0566) ── begin ────────────────────────────────────────────────────────────────────

/**
 * A conversation inside one company (ADR-0566): a public or private channel, a direct conversation
 * between up to eight people, or the discussion attached to one record. The tenant's own data, erased
 * with it by Article 17 and fenced against no `DELETE`.
 *
 * `last_seq` is the channel's change counter: every message takes the next value as its `seq`, and an
 * edit, a delete or a reply moves the changed message's `change_seq` to the next value too, so a
 * client polling "what changed after N" sees new messages and changed ones from one number. It is
 * advanced by `UPDATE … RETURNING` inside the posting transaction, so two posts to one channel are
 * numbered one after the other.
 *
 * `direct_key` is the digest of a direct conversation's sorted member ids, so asking for the same
 * people twice finds the conversation already there. `created_by` is an actor column with no
 * reference (ADR-0335).
 */
export const META_CHAT_CHANNELS: TableDefinition = {
  schema: "meta",
  name: "chat_channels",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "kind",
      type: "TEXT",
      notNull: true,
      check: "kind IN ('public', 'private', 'direct', 'record')",
    },
    { name: "name", type: "TEXT", check: "name ~ '^[a-z0-9][a-z0-9_-]{0,79}$'" },
    { name: "topic", type: "TEXT", check: "char_length(topic) BETWEEN 1 AND 500" },
    { name: "record_entity", type: "TEXT", check: "record_entity ~ '^[A-Z][A-Za-z0-9]{0,99}$'" },
    { name: "record_id", type: "TEXT", check: "char_length(record_id) BETWEEN 1 AND 200" },
    { name: "direct_key", type: "TEXT", check: "direct_key ~ '^[0-9a-f]{64}$'" },
    {
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(created_by) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "last_seq", type: "BIGINT", notNull: true, default: "0", check: "last_seq >= 0" },
    { name: "last_message_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // A named channel has a name and nothing else identifies it; a direct conversation has its
      // member digest; a record discussion names its record.
      kind: "check",
      name: "chat_channels_kind_fields_check",
      expression:
        "(kind IN ('public', 'private')) = (name IS NOT NULL) AND (kind = 'direct') = (direct_key IS NOT NULL) AND (kind = 'record') = (record_entity IS NOT NULL AND record_id IS NOT NULL)",
    },
  ],
  indexes: [
    {
      name: "idx_chat_channels_name",
      columns: ["tenant_id", "name"],
      unique: true,
      where: "kind IN ('public', 'private')",
    },
    {
      name: "idx_chat_channels_direct",
      columns: ["tenant_id", "direct_key"],
      unique: true,
      where: "kind = 'direct'",
    },
    {
      name: "idx_chat_channels_record",
      columns: ["tenant_id", "record_entity", "record_id"],
      unique: true,
      where: "kind = 'record'",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "chat_channels_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Who belongs to a conversation, and how far each has read (ADR-0566). A public channel's readers
 * need no row; a row is what puts a channel in a person's list and counts its unread messages.
 * `user_id` carries no reference: a membership is a record of participation, and a person's later
 * removal from the company is answered by joining their active membership, not by a cascade.
 */
export const META_CHAT_MEMBERS: TableDefinition = {
  schema: "meta",
  name: "chat_members",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "channel_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "chat_channels", column: "id", onDelete: "CASCADE" },
    },
    { name: "user_id", type: "UUID", notNull: true },
    { name: "role", type: "TEXT", notNull: true, check: "role IN ('owner', 'member')" },
    {
      name: "last_read_seq",
      type: "BIGINT",
      notNull: true,
      default: "0",
      check: "last_read_seq >= 0",
    },
    { name: "joined_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["channel_id", "user_id"],
  indexes: [{ name: "idx_chat_members_user", columns: ["tenant_id", "user_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "chat_members_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * One message (ADR-0566). A delete is soft and empties the text: `body` is null exactly when
 * `deleted_at` is set, so a thread keeps its shape and the words are gone. `thread_parent_id` names
 * the top-level message a reply belongs to and carries no reference, because a table cannot reference
 * itself in this catalog's declaration order; the store refuses a reply to a reply.
 */
export const META_CHAT_MESSAGES: TableDefinition = {
  schema: "meta",
  name: "chat_messages",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "channel_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "chat_channels", column: "id", onDelete: "CASCADE" },
    },
    { name: "seq", type: "BIGINT", notNull: true, check: "seq >= 1" },
    { name: "change_seq", type: "BIGINT", notNull: true, check: "change_seq >= 1" },
    { name: "author_id", type: "UUID", notNull: true },
    { name: "body", type: "TEXT", check: "char_length(body) BETWEEN 1 AND 4000" },
    { name: "thread_parent_id", type: "UUID" },
    {
      name: "reply_count",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "reply_count >= 0",
    },
    { name: "last_reply_at", type: "TIMESTAMPTZ" },
    {
      name: "mentions",
      type: "UUID[]",
      notNull: true,
      default: "'{}'",
      check: "cardinality(mentions) <= 20",
    },
    { name: "edited_at", type: "TIMESTAMPTZ" },
    { name: "deleted_at", type: "TIMESTAMPTZ" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      kind: "check",
      name: "chat_messages_deleted_body_check",
      expression: "(deleted_at IS NULL) = (body IS NOT NULL)",
    },
  ],
  indexes: [
    { name: "idx_chat_messages_channel_seq", columns: ["channel_id", "seq"], unique: true },
    { name: "idx_chat_messages_channel_change", columns: ["channel_id", "change_seq"] },
    {
      name: "idx_chat_messages_thread",
      columns: ["thread_parent_id", "seq"],
      where: "thread_parent_id IS NOT NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "chat_messages_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * The words of each live message, the index chat search reads (ADR-0574). A row is one distinct word
 * of one message, folded (lowercased, combining marks and tatweel removed) and stored as its UTF-8
 * **bytes**, because the bytea comparisons are LEAKPROOF and byte order makes a prefix a range: so
 * `term >= $w AND term < succ($w)` is an index condition for the confined serving role, under RLS.
 * A trigram GIN index on `chat_messages.body` would be read by nothing in a deployment that serves as
 * a non-owner: `texticlike` (ILIKE), `ts_match_vq` and `arraycontains` are not LEAKPROOF, so the
 * planner may not evaluate them before the isolation policy and falls back to a sequential scan
 * (ADR-0472's measurement on the column store, repeated here). Written in the message's own
 * transaction on post and edit, emptied on delete, and gone with the message by its cascade.
 */
export const META_CHAT_MESSAGE_TERMS: TableDefinition = {
  schema: "meta",
  name: "chat_message_terms",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "message_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "chat_messages", column: "id", onDelete: "CASCADE" },
    },
    { name: "term", type: "BYTEA", notNull: true, check: "octet_length(term) BETWEEN 1 AND 128" },
  ],
  primaryKey: ["message_id", "term"],
  indexes: [{ name: "idx_chat_message_terms_term", columns: ["tenant_id", "term"] }],
  rls: {
    enabled: true,
    policies: [{ name: "chat_message_terms_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

// ── Team chat ── end ─────────────────────────────────────────────────────────────────────────────────

// ── Web Push (ADR-0579) ─────────────────────────────────────────────────────────────────────────────

/**
 * Each browser a person turned push notifications on in, per tenant: the `PushSubscription` the
 * browser handed over (its push service endpoint, its P-256 public key and its 16-byte authentication
 * secret). Not sealed: every subscription is made with this deployment's VAPID public key, so a push
 * service accepts a message for it only under a JWT signed with the matching private key, which lives
 * in the environment and never here. One endpoint per tenant — a browser shared by two people in turn
 * follows whoever turned notifications on in it last.
 */
export const META_NOTIFICATION_PUSH_SUBSCRIPTIONS: TableDefinition = {
  schema: "meta",
  name: "notification_push_subscriptions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      /** The person's own device, so it goes when they do (ADR-0335's `USER_OWNED_FK`). */
      name: "user_id",
      type: "UUID",
      notNull: true,
      references: USER_OWNED_FK,
    },
    {
      name: "endpoint",
      type: "TEXT",
      notNull: true,
      check: "char_length(endpoint) BETWEEN 1 AND 2048",
    },
    { name: "p256dh", type: "TEXT", notNull: true, check: "p256dh ~ '^[A-Za-z0-9_-]{87}$'" },
    {
      name: "auth_secret",
      type: "TEXT",
      notNull: true,
      check: "auth_secret ~ '^[A-Za-z0-9_-]{22}$'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_push_subscriptions_tenant_endpoint_key",
      columns: ["tenant_id", "endpoint"],
    },
  ],
  indexes: [
    { name: "idx_notification_push_subscriptions_person", columns: ["tenant_id", "user_id"] },
    { name: "idx_notification_push_subscriptions_user", columns: ["user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_push_subscriptions_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

// ── Web Push ── end ─────────────────────────────────────────────────────────────────────────────────

// ── Native push device tokens (ADR-0624) ───────────────────────────────────────────────────────────

/**
 * Each phone app a person signed in to, per tenant: the device token the platform push service gave
 * the app (APNs, Expo or FCM), and which of the three it is for. The drain reads a person's tokens
 * for the deployment's push provider and sends one notice to each; a token the provider reports gone
 * is deleted there and then.
 *
 * Not sealed, for Web Push's reason one provider over: a push service accepts a message for a token
 * only under this deployment's provider credential (an APNs key, an Expo access token, an FCM service
 * account), which lives in the environment and never here, so a reader of this table cannot push to
 * anybody. What a row discloses is that a person has the app on some device, which its existence says
 * however it is stored. Unique per tenant on (provider, token): a phone handed from one person to the
 * next follows whoever signed in on it last.
 */
export const META_NOTIFICATION_DEVICE_TOKENS: TableDefinition = {
  schema: "meta",
  name: "notification_device_tokens",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      /** The person's own device, so it goes when they do (ADR-0335's `USER_OWNED_FK`). */
      name: "user_id",
      type: "UUID",
      notNull: true,
      references: USER_OWNED_FK,
    },
    {
      name: "provider",
      type: "TEXT",
      notNull: true,
      check: "provider IN ('apns', 'expo', 'fcm')",
    },
    {
      name: "token",
      type: "TEXT",
      notNull: true,
      check: "char_length(token) BETWEEN 1 AND 4096",
    },
    {
      /** What the app said it is, for the person's own device list; never used to route. */
      name: "label",
      type: "TEXT",
      check: "char_length(label) BETWEEN 1 AND 120",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "notification_device_tokens_tenant_provider_token_key",
      columns: ["tenant_id", "provider", "token"],
    },
  ],
  indexes: [
    { name: "idx_notification_device_tokens_person", columns: ["tenant_id", "user_id"] },
    { name: "idx_notification_device_tokens_user", columns: ["user_id"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "notification_device_tokens_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

// ── Native push device tokens ── end ────────────────────────────────────────────────────────────────

/**
 * A person's phone-number confirmation (ADR-0572): the code a text carried, how often it has been
 * tried and sent, and whether the number on `meta.users` was confirmed.
 *
 * `meta.users.phone_e164` was usable for SMS the moment anybody typed it (ADR-0569), so a mistyped
 * number received that person's texts, security alerts included. A number is now addressed by SMS
 * and voice only while this row says it was confirmed **and** names the same number — so changing
 * the number, by any writer, unconfirms it with no second write to remember, and an operator's
 * provisioning (which writes the column directly) is unconfirmed until the person confirms it.
 *
 * One row per person, keyed by the person, because a pending code is for the number they hold now;
 * a new code replaces the old. No `tenant_id` and so no RLS, like `meta.users` itself (ADR-0358): a
 * phone number and its confirmation belong to the person and not to any one company. The code is
 * never stored: `code_hash` is `<pepper version>.<HMAC-SHA256 hex>` under a key derived from the
 * credential pepper and the person (`derivePhoneVerificationKey`), over the number as well as the
 * code, so a code sent to one number cannot confirm another.
 */
export const META_USER_PHONE_VERIFICATIONS: TableDefinition = {
  schema: "meta",
  name: "user_phone_verifications",
  columns: [
    // The person's own state, so it goes when they do (ADR-0335's owned-row case).
    { name: "user_id", type: "UUID", notNull: true, references: USER_OWNED_FK },
    {
      // The number the code was sent to, or the number that was confirmed.
      name: "phone_e164",
      type: "TEXT",
      notNull: true,
      check: "phone_e164 ~ '^\\+[1-9][0-9]{6,14}$'",
    },
    {
      name: "code_hash",
      type: "TEXT",
      check: "code_hash ~ '^[1-9][0-9]{0,5}\\.[0-9a-f]{64}$'",
    },
    { name: "code_expires_at", type: "TIMESTAMPTZ", check: instantRangeCheck("code_expires_at") },
    {
      // Wrong codes against the pending one. Advanced in one UPDATE, so a race cannot admit an extra
      // guess (`credential_failed_attempts`' reasoning, ADR-0358).
      name: "failed_attempts",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "failed_attempts >= 0",
    },
    { name: "last_sent_at", type: "TIMESTAMPTZ", check: instantRangeCheck("last_sent_at") },
    {
      // Codes sent since `send_window_started_at`: the daily ceiling a re-send is held to, so a held
      // session cannot turn this route into a way of texting somebody without limit.
      name: "sends_in_window",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "sends_in_window >= 0",
    },
    {
      name: "send_window_started_at",
      type: "TIMESTAMPTZ",
      check: instantRangeCheck("send_window_started_at"),
    },
    { name: "confirmed_at", type: "TIMESTAMPTZ", check: instantRangeCheck("confirmed_at") },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["user_id"],
  constraints: [
    {
      // A pending code has an expiry and a confirmed row has neither: confirming clears the code.
      kind: "check",
      name: "user_phone_verifications_code_pairing_check",
      expression:
        "(code_hash IS NULL AND code_expires_at IS NULL) OR (code_hash IS NOT NULL AND code_expires_at IS NOT NULL AND confirmed_at IS NULL)",
    },
  ],
};
// ── SCIM user provisioning (ADR-0575) ──────────────────────────────────────────────────────────────

/**
 * A company's SCIM 2.0 connection (ADR-0575): one row per tenant, holding the SHA-256 of the bearer
 * token its identity provider presents and the role a provisioned person is granted. The token names
 * its own tenant, so the lookup runs under that tenant's row-level context and no cross-tenant read
 * grant exists for anybody to misuse (ADR-0501's design for agent tokens). `token_sha256` is null
 * when no token has been issued or the last one was revoked. The actor columns carry no reference
 * (ADR-0335).
 */
export const META_SCIM_CONNECTIONS: TableDefinition = {
  schema: "meta",
  name: "scim_connections",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "token_sha256", type: "TEXT", check: "token_sha256 ~ '^[0-9a-f]{64}$'" },
    { name: "token_issued_at", type: "TIMESTAMPTZ" },
    { name: "token_revoked_at", type: "TIMESTAMPTZ" },
    {
      name: "default_role",
      type: "TEXT",
      notNull: true,
      check: "char_length(default_role) BETWEEN 1 AND 200",
    },
    // Throttled to one write every few minutes, so the console can say when the provider last came.
    { name: "last_used_at", type: "TIMESTAMPTZ" },
    {
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(created_by) BETWEEN 1 AND 200",
    },
    {
      name: "updated_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(updated_by) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "scim_connections_tenant_key", columns: ["tenant_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "scim_connections_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Which of a company's members its identity provider manages, and the provider's own values for them
 * (ADR-0575): the `userName` it uses to find the person, its `externalId`, and the given and family
 * names `meta.users` does not hold. A person stays a `meta.users` row and a membership; this row is
 * the provisioning link, erased with the company. `user_id` carries no reference: a user row is never
 * deleted (retirement is a status), so a reference could never fire, and chat's members table is the
 * precedent.
 */
export const META_SCIM_USERS: TableDefinition = {
  schema: "meta",
  name: "scim_users",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "user_id", type: "UUID", notNull: true },
    {
      name: "user_name",
      type: "TEXT",
      notNull: true,
      check: "char_length(user_name) BETWEEN 1 AND 320",
    },
    { name: "external_id", type: "TEXT", check: "char_length(external_id) BETWEEN 1 AND 512" },
    { name: "given_name", type: "TEXT", check: "char_length(given_name) BETWEEN 1 AND 200" },
    { name: "family_name", type: "TEXT", check: "char_length(family_name) BETWEEN 1 AND 200" },
    // The secondary roles this company's mapped groups added to the person's membership (ADR-0580),
    // which only a group change may take away: a role granted by hand is not in it and survives the
    // person leaving every group. Empty for a member no group has given anything.
    {
      name: "group_roles",
      type: "TEXT[]",
      notNull: true,
      default: "ARRAY[]::TEXT[]",
      check: "cardinality(group_roles) <= 64",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "user_id"],
  uniqueConstraints: [
    { name: "scim_users_tenant_user_name_key", columns: ["tenant_id", "user_name"] },
  ],
  indexes: [{ name: "idx_scim_users_external_id", columns: ["tenant_id", "external_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "scim_users_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * A group a company's identity provider pushes over SCIM (ADR-0580). It grants nothing by itself: a
 * company administrator maps it — by `external_id` or `display_name`, in `meta.scim_group_roles` — to
 * one role, and its members then hold that role in this company. The display name is unique within
 * the company, so a provider's `displayName eq` lookup finds one group and a mapping by name names
 * one. Since ADR-0602 that uniqueness ignores case: `display_name_key` holds the fold the server
 * compares names by (`displayNameKey`), unique per company. It is nullable so the column lands on a
 * populated table; a group stored before it is given its key under the company's SCIM lock on the
 * next group change, and a later group whose name differs from an earlier one only in case keeps
 * none. The exact-name constraint stays, as it was. Erased with the company.
 */
export const META_SCIM_GROUPS: TableDefinition = {
  schema: "meta",
  name: "scim_groups",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "display_name",
      type: "TEXT",
      notNull: true,
      check: "char_length(display_name) BETWEEN 1 AND 256",
    },
    { name: "external_id", type: "TEXT", check: "char_length(external_id) BETWEEN 1 AND 512" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // The case-folded display name (ADR-0602); nullable only for groups stored before it existed.
    {
      name: "display_name_key",
      type: "TEXT",
      check: "char_length(display_name_key) BETWEEN 1 AND 1024",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "scim_groups_tenant_display_name_key", columns: ["tenant_id", "display_name"] },
    {
      name: "scim_groups_tenant_display_name_folded_key",
      columns: ["tenant_id", "display_name_key"],
    },
  ],
  indexes: [{ name: "idx_scim_groups_external_id", columns: ["tenant_id", "external_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "scim_groups_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Who is in a SCIM group (ADR-0580). A member is a person the provider may see in this company;
 * `user_id` carries no reference, for `meta.scim_users`' reason (a user row is never deleted). A
 * person the provider deletes leaves every group in the same transaction.
 */
export const META_SCIM_GROUP_MEMBERS: TableDefinition = {
  schema: "meta",
  name: "scim_group_members",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "group_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "scim_groups", column: "id", onDelete: "CASCADE" },
    },
    { name: "user_id", type: "UUID", notNull: true },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "group_id", "user_id"],
  indexes: [
    { name: "idx_scim_group_members_user", columns: ["tenant_id", "user_id"] },
    { name: "idx_scim_group_members_group", columns: ["group_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "scim_group_members_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Which SCIM groups sit inside which (ADR-0592). A group the provider names as a member of type
 * Group is stored here, not in `meta.scim_group_members`, so a user id and a group id never share a
 * column. A person in the inner group inherits the role every outer group carries. Both ends belong
 * to one company and cascade with their group; a group cannot contain itself, and a longer cycle is
 * refused before the write (`applyGroupChange`). Erased with the company.
 */
export const META_SCIM_GROUP_CHILDREN: TableDefinition = {
  schema: "meta",
  name: "scim_group_children",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "parent_group_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "scim_groups", column: "id", onDelete: "CASCADE" },
    },
    {
      name: "child_group_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "scim_groups", column: "id", onDelete: "CASCADE" },
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "parent_group_id", "child_group_id"],
  constraints: [
    {
      kind: "check",
      name: "scim_group_children_not_self_check",
      expression: "parent_group_id <> child_group_id",
    },
  ],
  indexes: [
    { name: "idx_scim_group_children_parent", columns: ["parent_group_id"] },
    { name: "idx_scim_group_children_child", columns: ["child_group_id"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "scim_group_children_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * A company administrator's mapping of a SCIM group to one role (ADR-0580): the group is named by
 * the provider's `external_id` or its `display_name`, and may be mapped before the provider pushes
 * it. When both kinds name one group, the `external_id` mapping decides. The role was one the
 * company served, not a platform authority, and held by the administrator when it was chosen; it is
 * checked again at each recalculation. The actor columns carry no reference (ADR-0335).
 * `removing_since` is set while a removal too wide for one transaction is finished in batches
 * (ADR-0602); a mapping carrying it grants nothing, and the last batch deletes the row.
 */
export const META_SCIM_GROUP_ROLES: TableDefinition = {
  schema: "meta",
  name: "scim_group_roles",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "match_kind",
      type: "TEXT",
      notNull: true,
      check: "match_kind IN ('external_id', 'display_name')",
    },
    {
      name: "match_value",
      type: "TEXT",
      notNull: true,
      check: "char_length(match_value) BETWEEN 1 AND 512",
    },
    { name: "role", type: "TEXT", notNull: true, check: "char_length(role) BETWEEN 1 AND 200" },
    {
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(created_by) BETWEEN 1 AND 200",
    },
    {
      name: "updated_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(updated_by) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // Set while a wide removal is finished in batches (ADR-0602); the mapping grants nothing then.
    { name: "removing_since", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "scim_group_roles_tenant_match_key",
      columns: ["tenant_id", "match_kind", "match_value"],
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "scim_group_roles_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

// ── SCIM user provisioning ── end ──────────────────────────────────────────────────────────────────

/**
 * A person's saved report (ADR-0578): the definition of a tabular report over one entity, who owns
 * it and who it is shared with. It stores **no figures** — every viewer runs it under their own
 * grants, so a stored answer would be one person's view handed to another. `owner_id` and
 * `updated_by` are actor columns and carry no reference (ADR-0335): a report outliving its author's
 * removal is a record of who made it, not a constraint that makes the author undeletable. `version`
 * is what an edit is conditional on, so a shared link keeps naming the same report across edits.
 */
export const META_SAVED_REPORTS: TableDefinition = {
  schema: "meta",
  name: "saved_reports",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "name", type: "TEXT", notNull: true, check: "char_length(name) BETWEEN 1 AND 200" },
    { name: "description", type: "TEXT", check: "char_length(description) BETWEEN 1 AND 2000" },
    { name: "entity", type: "TEXT", notNull: true, check: "entity ~ '^[A-Z][A-Za-z0-9]{0,99}$'" },
    {
      name: "owner_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(owner_id) BETWEEN 1 AND 200",
    },
    {
      name: "sharing",
      type: "TEXT",
      notNull: true,
      check: "sharing IN ('private', 'entity_readers', 'roles')",
    },
    { name: "shared_roles", type: "TEXT[]", notNull: true, default: "ARRAY[]::TEXT[]" },
    {
      name: "definition",
      type: "JSONB",
      notNull: true,
      check: "jsonb_typeof(definition) = 'object'",
    },
    { name: "version", type: "INTEGER", notNull: true, default: "1", check: "version >= 1" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    {
      name: "updated_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(updated_by) BETWEEN 1 AND 200",
    },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // A report shared with named roles names at least one; any other sharing names none.
      kind: "check",
      name: "saved_reports_roles_pair",
      expression: "(sharing = 'roles') = (cardinality(shared_roles) >= 1)",
    },
  ],
  indexes: [{ name: "idx_saved_reports_tenant_updated", columns: ["tenant_id", "updated_at"] }],
  rls: {
    enabled: true,
    policies: [{ name: "saved_reports_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * A tenant's SAML 2.0 identity provider (ADR-0576): the entity ID its assertions must be issued by,
 * the HTTP-Redirect single sign-on URL a browser is sent to, and the signing certificates an
 * assertion's XML Signature must verify under. One row per tenant, configured by the tenant's own
 * administrators (`--saml-admin-role`).
 *
 * Not `meta.sso_providers`, for ADR-0490's reasons — that table's `created_by` references
 * `meta.users ON DELETE RESTRICT` (ADR-0335's actor class) and its contract requires a JIT policy this
 * design refuses. And not a column set on `meta.tenant_oidc_providers`: an OIDC client and a SAML
 * identity provider share no field but the allowed domains, and a tenant may hold both.
 *
 * `certificates` is the DER of each certificate as base64, the form SAML metadata carries it in.
 *
 * Since ADR-0581 the row also holds this tenant's **service-provider** credentials: a signing key (its
 * logout messages are signed with it) and an encryption key (an identity provider encrypts assertions
 * to it), each a self-signed certificate published in the SP metadata beside a private key sealed with
 * AES-256-GCM under a key derived per tenant from `SAML_SSO_SECRET` (the use and the tenant in the
 * associated data, so a sealed value copied between columns or rows does not open). During a rotation
 * the previous encryption key is kept, so assertions an identity provider still encrypts to the old
 * certificate decrypt until an administrator retires it. They live on the provider row, not a table of
 * their own: removing the provider removes them, which is the stated cost. `require_encrypted_assertions`
 * refuses an assertion sent in the clear, and cannot be set without an encryption key.
 */
export const META_TENANT_SAML_PROVIDERS: TableDefinition = {
  schema: "meta",
  name: "tenant_saml_providers",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    {
      name: "tenant_id",
      type: "UUID",
      notNull: true,
      references: TENANT_FK,
      unique: { constraintName: "tenant_saml_providers_tenant_id_key" },
    },
    {
      name: "idp_entity_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(idp_entity_id) BETWEEN 1 AND 1024",
    },
    {
      name: "sso_url",
      type: "TEXT",
      notNull: true,
      check: "char_length(sso_url) BETWEEN 8 AND 2048 AND sso_url ~ '^https?://'",
    },
    {
      name: "certificates",
      type: "TEXT[]",
      notNull: true,
      check: "cardinality(certificates) BETWEEN 1 AND 8",
    },
    {
      name: "allowed_email_domains",
      type: "TEXT[]",
      notNull: true,
      check: "cardinality(allowed_email_domains) BETWEEN 1 AND 64",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // An actor column: TEXT with no reference (ADR-0335).
    { name: "updated_by", type: "TEXT", check: "char_length(updated_by) BETWEEN 1 AND 200" },
    // ADR-0581: Single Logout and encrypted assertions.
    { name: "require_encrypted_assertions", type: "BOOLEAN", notNull: true, default: "false" },
    {
      name: "slo_url",
      type: "TEXT",
      check: "char_length(slo_url) BETWEEN 8 AND 2048 AND slo_url ~ '^https?://'",
    },
    {
      name: "sp_signing_certificate",
      type: "TEXT",
      check:
        "char_length(sp_signing_certificate) BETWEEN 100 AND 16384 AND sp_signing_certificate ~ '^[A-Za-z0-9+/]+={0,2}$'",
    },
    {
      name: "sp_signing_key_sealed",
      type: "TEXT",
      check:
        "char_length(sp_signing_key_sealed) BETWEEN 100 AND 16384 AND sp_signing_key_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    {
      name: "sp_encryption_certificate",
      type: "TEXT",
      check:
        "char_length(sp_encryption_certificate) BETWEEN 100 AND 16384 AND sp_encryption_certificate ~ '^[A-Za-z0-9+/]+={0,2}$'",
    },
    {
      name: "sp_encryption_key_sealed",
      type: "TEXT",
      check:
        "char_length(sp_encryption_key_sealed) BETWEEN 100 AND 16384 AND sp_encryption_key_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    {
      name: "sp_previous_encryption_certificate",
      type: "TEXT",
      check:
        "char_length(sp_previous_encryption_certificate) BETWEEN 100 AND 16384" +
        " AND sp_previous_encryption_certificate ~ '^[A-Za-z0-9+/]+={0,2}$'",
    },
    {
      name: "sp_previous_encryption_key_sealed",
      type: "TEXT",
      check:
        "char_length(sp_previous_encryption_key_sealed) BETWEEN 100 AND 16384" +
        " AND sp_previous_encryption_key_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    { name: "sp_keys_generated_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      kind: "check",
      // Each certificate travels with its sealed key, the signing and encryption pairs are generated
      // together (and stamped), and a previous encryption key exists only beside a current one.
      name: "tenant_saml_providers_sp_key_pairs_check",
      expression:
        "(sp_signing_certificate IS NULL) = (sp_signing_key_sealed IS NULL)" +
        " AND (sp_encryption_certificate IS NULL) = (sp_encryption_key_sealed IS NULL)" +
        " AND (sp_previous_encryption_certificate IS NULL) = (sp_previous_encryption_key_sealed IS NULL)" +
        " AND (sp_signing_certificate IS NULL) = (sp_encryption_certificate IS NULL)" +
        " AND (sp_keys_generated_at IS NULL) = (sp_signing_certificate IS NULL)" +
        " AND (sp_previous_encryption_certificate IS NULL OR sp_encryption_certificate IS NOT NULL)",
    },
    {
      kind: "check",
      // Requiring encryption with no key to decrypt would refuse every sign-in.
      name: "tenant_saml_providers_encryption_needs_key_check",
      expression: "NOT require_encrypted_assertions OR sp_encryption_key_sealed IS NOT NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_saml_providers_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Which `meta.users` row a SAML subject signed in as, per tenant and identity provider (ADR-0576) —
 * `meta.tenant_oidc_subjects`' rule for SAML's stable identifier, the `NameID`. The address an
 * assertion carries enrols a `NameID` once; every later sign-in by that `NameID` is resolved through
 * this row, and a second `NameID` presenting the address of a user already linked is refused.
 */
export const META_TENANT_SAML_SUBJECTS: TableDefinition = {
  schema: "meta",
  name: "tenant_saml_subjects",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "idp_entity_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(idp_entity_id) BETWEEN 1 AND 1024",
    },
    {
      name: "name_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(name_id) BETWEEN 1 AND 1024",
    },
    { name: "user_id", type: "UUID", notNull: true, references: USER_OWNED_FK },
    { name: "linked_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // ADR-0581: what the latest sign-in asserted, which a LogoutRequest to the IdP must name.
    {
      name: "name_id_format",
      type: "TEXT",
      check: "char_length(name_id_format) BETWEEN 1 AND 1024",
    },
    { name: "session_index", type: "TEXT", check: "char_length(session_index) BETWEEN 1 AND 1024" },
    { name: "last_signed_in_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "tenant_saml_subjects_name_id_key",
      columns: ["tenant_id", "idp_entity_id", "name_id"],
    },
    { name: "tenant_saml_subjects_user_key", columns: ["tenant_id", "idp_entity_id", "user_id"] },
  ],
  indexes: [{ name: "idx_tenant_saml_subjects_user", columns: ["user_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_saml_subjects_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Every `AuthnRequest` this deployment issued, until it is answered or expires (ADR-0576).
 *
 * OIDC needs no such table (ADR-0490): its code is single-use at the provider and bound by PKCE to a
 * verifier only this server holds. A SAML `Response` has neither property — it is a signed document a
 * browser carries, and replaying it is replaying a valid signature — so the one-time use has to be
 * enforced here. An assertion is accepted only as the answer to a row in this table (`InResponseTo`),
 * and `consumed_at` is set by a conditional `UPDATE` before a session is minted, so a response answers
 * one request once. The row also holds the browser binding's digest (login CSRF) and a fingerprint of
 * the provider the request was sent to.
 *
 * Rows are swept per tenant a day after they expire, by the start route that writes the next one.
 */
export const META_TENANT_SAML_REQUESTS: TableDefinition = {
  schema: "meta",
  name: "tenant_saml_requests",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "request_id", type: "TEXT", notNull: true, check: "request_id ~ '^_[0-9a-f]{40}$'" },
    {
      name: "binding_hash",
      type: "TEXT",
      notNull: true,
      check: "binding_hash ~ '^[A-Za-z0-9_-]{43}$'",
    },
    {
      name: "provider_fingerprint",
      type: "TEXT",
      notNull: true,
      check: "provider_fingerprint ~ '^[0-9a-f]{64}$'",
    },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
    { name: "consumed_at", type: "TIMESTAMPTZ" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "tenant_saml_requests_request_key", columns: ["tenant_id", "request_id"] },
  ],
  indexes: [{ name: "idx_tenant_saml_requests_expiry", columns: ["tenant_id", "expires_at"] }],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_saml_requests_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * A saved report's schedule (ADR-0582): when it runs — daily, on a weekday, or on a day of the month,
 * at a local time in an IANA time zone — and who besides its owner is sent the result. One per
 * report, removed with it. `next_run_at` is the instant the next run is due, computed from the rule in
 * the server; a replica claims a due run by advancing it in a conditional `UPDATE`, so two replicas
 * cannot both run one slot. `recipients` are `meta.users` ids with no reference (ADR-0335): a person
 * leaving the company is skipped at run time, not a constraint on removing them. Actor columns carry
 * no reference either.
 */
export const META_SAVED_REPORT_SCHEDULES: TableDefinition = {
  schema: "meta",
  name: "saved_report_schedules",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "report_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "saved_reports", column: "id", onDelete: "CASCADE" },
      unique: { constraintName: "saved_report_schedules_report_id_key" },
    },
    {
      name: "frequency",
      type: "TEXT",
      notNull: true,
      check: "frequency IN ('daily', 'weekly', 'monthly')",
    },
    { name: "weekday", type: "INTEGER", check: "weekday BETWEEN 0 AND 6" },
    { name: "day_of_month", type: "INTEGER", check: "day_of_month BETWEEN 1 AND 28" },
    {
      name: "local_time",
      type: "TEXT",
      notNull: true,
      check: "local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'",
    },
    {
      name: "time_zone",
      type: "TEXT",
      notNull: true,
      check: "char_length(time_zone) BETWEEN 1 AND 64",
    },
    {
      name: "recipients",
      type: "TEXT[]",
      notNull: true,
      default: "ARRAY[]::TEXT[]",
      check: "cardinality(recipients) <= 25",
    },
    { name: "enabled", type: "BOOLEAN", notNull: true, default: "true" },
    { name: "next_run_at", type: "TIMESTAMPTZ" },
    { name: "last_run_at", type: "TIMESTAMPTZ" },
    { name: "version", type: "INTEGER", notNull: true, default: "1", check: "version >= 1" },
    {
      name: "created_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(created_by) BETWEEN 1 AND 200",
    },
    {
      name: "updated_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(updated_by) BETWEEN 1 AND 200",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // A weekday names the weekly rule and only it; a day of the month names the monthly rule and only it.
      kind: "check",
      name: "saved_report_schedules_weekday_pair",
      expression: "(frequency = 'weekly') = (weekday IS NOT NULL)",
    },
    {
      kind: "check",
      name: "saved_report_schedules_day_pair",
      expression: "(frequency = 'monthly') = (day_of_month IS NOT NULL)",
    },
    {
      // A disabled schedule is due never; an enabled one always names when.
      kind: "check",
      name: "saved_report_schedules_due_pair",
      expression: "enabled = (next_run_at IS NOT NULL)",
    },
  ],
  indexes: [{ name: "idx_saved_report_schedules_due", columns: ["tenant_id", "next_run_at"] }],
  rls: {
    enabled: true,
    policies: [{ name: "saved_report_schedules_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * One run of a saved report (ADR-0582), scheduled or started by its owner: when it was due, who it
 * ran as (the owner, with the owner's roles at the moment it ran), and how it ended — `delivered`,
 * `refused` (the owner may no longer run it, so nothing was sent to anyone) or `failed`. A partial
 * unique index holds one `running` row per report, so two replicas cannot run one report at once;
 * a run that died with its process is failed after an hour so it cannot block the report for ever.
 */
export const META_SAVED_REPORT_RUNS: TableDefinition = {
  schema: "meta",
  name: "saved_report_runs",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "report_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "saved_reports", column: "id", onDelete: "CASCADE" },
    },
    { name: "trigger", type: "TEXT", notNull: true, check: "trigger IN ('schedule', 'manual')" },
    { name: "scheduled_for", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "owner_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(owner_id) BETWEEN 1 AND 200",
    },
    { name: "requested_by", type: "TEXT", check: "char_length(requested_by) BETWEEN 1 AND 200" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('running', 'delivered', 'refused', 'failed')",
    },
    { name: "refusal_code", type: "TEXT", check: "refusal_code ~ '^[a-z][a-z0-9_]{0,63}$'" },
    {
      name: "refusal_detail",
      type: "TEXT",
      check: "char_length(refusal_detail) BETWEEN 1 AND 500",
    },
    {
      name: "recipients_delivered",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "recipients_delivered >= 0",
    },
    {
      name: "recipients_skipped",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "recipients_skipped >= 0",
    },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "finished_at", type: "TIMESTAMPTZ" },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // A finished run says when; a running one has not finished.
      kind: "check",
      name: "saved_report_runs_finished_pair",
      expression: "(status = 'running') = (finished_at IS NULL)",
    },
  ],
  indexes: [
    { name: "idx_saved_report_runs_report", columns: ["tenant_id", "report_id", "started_at"] },
    {
      name: "saved_report_runs_one_running",
      columns: ["report_id"],
      unique: true,
      where: "status = 'running'",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "saved_report_runs_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * What one run left for one person (ADR-0582): the report's result as that person was allowed to see
 * it when it ran — computed under **their own** roles, never the owner's, so sharing a schedule widens
 * nothing — as a CSV body of bounded size, with the columns it shows and the ones it withheld. Only
 * that person opens it, and only while they may still read the report. Swept after the deployment's
 * retention period (`expires_at`), and removed with the report.
 */
export const META_SAVED_REPORT_DELIVERIES: TableDefinition = {
  schema: "meta",
  name: "saved_report_deliveries",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "run_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "saved_report_runs", column: "id", onDelete: "CASCADE" },
    },
    {
      name: "report_id",
      type: "UUID",
      notNull: true,
      references: { schema: "meta", table: "saved_reports", column: "id", onDelete: "CASCADE" },
    },
    {
      name: "recipient_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(recipient_id) BETWEEN 1 AND 200",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('delivered', 'too_large', 'skipped')",
    },
    { name: "skip_reason", type: "TEXT", check: "skip_reason ~ '^[a-z][a-z0-9_]{0,63}$'" },
    { name: "csv_body", type: "TEXT", check: "octet_length(csv_body) <= 4194304" },
    { name: "rows_total", type: "INTEGER", check: "rows_total >= 0" },
    { name: "truncated", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "columns_shown", type: "TEXT[]", notNull: true, default: "ARRAY[]::TEXT[]" },
    { name: "columns_withheld", type: "TEXT[]", notNull: true, default: "ARRAY[]::TEXT[]" },
    { name: "locale", type: "TEXT", notNull: true, check: "char_length(locale) BETWEEN 2 AND 35" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // A delivered result carries its body; a result too large to keep, or a skipped person, carries none.
      kind: "check",
      name: "saved_report_deliveries_body_pair",
      expression: "(status = 'delivered') = (csv_body IS NOT NULL)",
    },
    {
      kind: "check",
      name: "saved_report_deliveries_skip_pair",
      expression: "(status = 'skipped') = (skip_reason IS NOT NULL)",
    },
  ],
  uniqueConstraints: [
    { name: "saved_report_deliveries_run_recipient_key", columns: ["run_id", "recipient_id"] },
  ],
  indexes: [
    {
      name: "idx_saved_report_deliveries_recipient",
      columns: ["tenant_id", "recipient_id", "created_at"],
    },
    { name: "idx_saved_report_deliveries_expiry", columns: ["tenant_id", "expires_at"] },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "saved_report_deliveries_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Who a company's notices come from (ADR-0587): its own email domain, verified in the platform's SES
 * account, and either a platform-owned Twilio number assigned to it or its own Twilio subaccount.
 * One row per company, erased with it.
 *
 * `email_mode` and `sms_mode` are what the drain obeys; the domain, its identity status and the
 * subaccount are configuration that only takes effect once a mode names it. `own_domain` may be
 * chosen only while the identity is verified, and once chosen nothing falls back to the platform's
 * address: a company that switched to its own domain is never silently sent from somebody else's.
 *
 * The two unique partial indexes are the cross-company fences and the reason they are indexes rather
 * than reads: a domain identity is account-wide in SES, so two companies claiming one domain would
 * share its verified status without either proving it, and one platform number serves one company. A
 * unique index is enforced across tenants whatever row security a session is under, so the claim is
 * decided by the database and never by a read this session's policy could narrow.
 *
 * `sms_subaccount_token_sealed` is the subaccount's auth token sealed with AES-256-GCM under a key
 * derived from `MESSAGE_SENDER_SECRET` and the tenant (`deriveMessageSenderSealingKey`), bound to the
 * tenant and the account SID, so a copied row does not open. No route returns it.
 */
export const META_TENANT_MESSAGE_SENDERS: TableDefinition = {
  schema: "meta",
  name: "tenant_message_senders",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "email_mode",
      type: "TEXT",
      notNull: true,
      default: "'platform'",
      check: "email_mode IN ('platform', 'own_domain')",
    },
    {
      name: "email_domain",
      type: "TEXT",
      check:
        "email_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$' AND char_length(email_domain) <= 253",
    },
    {
      name: "email_from_address",
      type: "TEXT",
      check: "char_length(email_from_address) BETWEEN 3 AND 320",
    },
    {
      name: "email_from_name",
      type: "TEXT",
      check: "char_length(email_from_name) BETWEEN 1 AND 120",
    },
    {
      name: "email_reply_to",
      type: "TEXT",
      check: "char_length(email_reply_to) BETWEEN 3 AND 320",
    },
    {
      name: "email_identity_status",
      type: "TEXT",
      check:
        "email_identity_status IN ('pending', 'verified', 'failed', 'temporary_failure', 'not_started')",
    },
    // The three DKIM tokens SES issued; the console turns each into a CNAME record to add.
    { name: "email_dkim_tokens", type: "JSONB" },
    { name: "email_claimed_at", type: "TIMESTAMPTZ" },
    { name: "email_checked_at", type: "TIMESTAMPTZ" },
    {
      name: "sms_mode",
      type: "TEXT",
      notNull: true,
      default: "'platform'",
      check: "sms_mode IN ('platform', 'assigned_number', 'subaccount')",
    },
    // Set by the platform operator only: a number the platform's own Twilio account owns.
    {
      name: "sms_assigned_number",
      type: "TEXT",
      check: "sms_assigned_number ~ '^\\+[1-9][0-9]{6,14}$'",
    },
    { name: "sms_subaccount_sid", type: "TEXT", check: "sms_subaccount_sid ~ '^AC[0-9a-f]{32}$'" },
    {
      name: "sms_subaccount_token_sealed",
      type: "TEXT",
      check: "char_length(sms_subaccount_token_sealed) BETWEEN 1 AND 512",
    },
    {
      name: "sms_subaccount_from_number",
      type: "TEXT",
      check: "sms_subaccount_from_number ~ '^\\+[1-9][0-9]{6,14}$'",
    },
    { name: "sms_subaccount_checked_at", type: "TIMESTAMPTZ" },
    { name: "revision", type: "INTEGER", notNull: true, default: "1", check: "revision >= 1" },
    { name: "updated_by", type: "TEXT", check: "char_length(updated_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "tenant_message_senders_tenant_key", columns: ["tenant_id"] }],
  indexes: [
    {
      name: "idx_tenant_message_senders_email_domain",
      columns: ["email_domain"],
      unique: true,
      where: "email_domain IS NOT NULL",
    },
    {
      name: "idx_tenant_message_senders_assigned_number",
      columns: ["sms_assigned_number"],
      unique: true,
      where: "sms_assigned_number IS NOT NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_message_senders_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * A company's connection to its own payment gateway (ADR-0604, ADR-0622): a Stripe account or an
 * Adyen merchant account, read by `erp-core-payment-gateway-sync` to record the company's settled
 * card payments against the invoices they name, and the refunds made on them. One row per company
 * and provider.
 *
 * `key_sealed` is a Stripe **restricted** key sealed under the deployment's `PAYMENT_GATEWAY_SECRET`
 * with a key derived per tenant; `key_hint` is its last four characters, so a person can tell which key
 * is connected without the key being readable. `synced_through` is the watermark: the creation time of
 * the latest charge the sync has examined, from which the next run re-reads (a charge recorded twice is
 * found by its reference and skipped). Erased with the company, because the key is the company's.
 */
export const META_TENANT_PAYMENT_GATEWAYS: TableDefinition = {
  schema: "meta",
  name: "tenant_payment_gateways",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "provider", type: "TEXT", notNull: true, check: "provider IN ('stripe', 'adyen')" },
    { name: "environment", type: "TEXT", notNull: true, check: "environment IN ('test', 'live')" },
    { name: "key_sealed", type: "TEXT", notNull: true, check: "key_sealed ~ '^[A-Za-z0-9_-]+$'" },
    { name: "key_hint", type: "TEXT", notNull: true, check: "key_hint ~ '^[A-Za-z0-9]{4}$'" },
    { name: "status", type: "TEXT", notNull: true, check: "status IN ('active', 'disabled')" },
    { name: "synced_through", type: "TIMESTAMPTZ" },
    // ADR-0622: Stripe's refund watermark (the creation time of the latest `charge.refunded` event
    // examined), and Adyen's cursor (the latest settlement batch read in full).
    { name: "refunds_synced_through", type: "TIMESTAMPTZ" },
    {
      name: "settled_batch_through",
      type: "INTEGER",
      check: "settled_batch_through >= 0",
    },
    // ADR-0649: Stripe's payout watermark — the creation time from which the next run reads the
    // company's payouts, to move the card payments each one paid out from the gateway clearing
    // account to cash. Null until the first run that found the clearing account set.
    { name: "payouts_synced_through", type: "TIMESTAMPTZ" },
    // ADR-0658: what a traced payout carried that the ERP could not act on yet — a charge it never
    // recorded, a refund or dispute it had not applied — looked at again on every run so a payment
    // recorded later is marked paid out by the payout that really carried it. Bounded by the store.
    {
      name: "payout_items_pending",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(payout_items_pending) = 'array'",
    },
    { name: "last_synced_at", type: "TIMESTAMPTZ" },
    {
      name: "last_sync_error",
      type: "TEXT",
      check: "char_length(last_sync_error) BETWEEN 1 AND 500",
    },
    { name: "created_by", type: "TEXT", check: "char_length(created_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "provider"],
  rls: {
    enabled: true,
    policies: [{ name: "tenant_payment_gateways_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * The payment disputes (chargebacks) `erp-core-payment-gateway-sync` has seen on a company's own
 * gateway (ADR-0630): a Stripe dispute, or one Adyen chargeback row. `status` is the ERP's view —
 * `open` moves no money, `won` closes it, `lost` reverses the recorded payment — and never goes
 * back to `open` once closed. `fee_journal_entry_id` names the journal entry a closed dispute's fee
 * was booked in, so the fee is booked once whatever runs read it again. Erased with the company.
 */
export const META_PAYMENT_GATEWAY_DISPUTES: TableDefinition = {
  schema: "meta",
  name: "payment_gateway_disputes",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "provider", type: "TEXT", notNull: true, check: "provider IN ('stripe', 'adyen')" },
    {
      name: "dispute_ref",
      type: "TEXT",
      notNull: true,
      check: "dispute_ref ~ '^[A-Za-z0-9_~]{1,140}$'",
    },
    {
      name: "payment_ref",
      type: "TEXT",
      notNull: true,
      check: "payment_ref ~ '^[A-Za-z0-9_]{1,120}$'",
    },
    { name: "status", type: "TEXT", notNull: true, check: "status IN ('open', 'won', 'lost')" },
    {
      name: "fee_journal_entry_id",
      type: "TEXT",
      check: "char_length(fee_journal_entry_id) BETWEEN 1 AND 64",
    },
    // The gateway's own reference for the whole dispute, shared by every stage of it (ADR-0639):
    // Adyen's `Dispute Reference` settlement column, which a `ChargebackReversed` row carries too, so
    // the reversal closes the chargeback it reverses. Null when the report did not carry the column.
    {
      name: "gateway_dispute_ref",
      type: "TEXT",
      check: "gateway_dispute_ref ~ '^[A-Za-z0-9]{1,32}$'",
    },
    // On an Adyen `ChargebackReversed` row: the `dispute_ref` of the chargeback it reverses, named
    // once when the reversal is first read so every later run settles the same one (ADR-0639).
    {
      name: "reverses_ref",
      type: "TEXT",
      check: "reverses_ref ~ '^[A-Za-z0-9_~]{1,140}$'",
    },
    // ADR-0649: the journal entry that reversed a fee the gateway returned after it was booked (a
    // Stripe dispute won after it was lost), named before its lines are written so the reversal is
    // booked once, as the fee was.
    {
      name: "fee_reversal_journal_entry_id",
      type: "TEXT",
      check: "char_length(fee_reversal_journal_entry_id) BETWEEN 1 AND 64",
    },
    // ADR-0649: the money an Adyen chargeback row took, in its gross currency, so a
    // `ChargebackReversed` row from a report without the `Dispute Reference` column is matched to the
    // one open chargeback of its payment with the same amount and currency — and to none when more
    // than one fits. Null on a Stripe dispute and on a row recorded before this column.
    { name: "chargeback_amount", type: "NUMERIC(18, 3)", check: "chargeback_amount > 0" },
    { name: "chargeback_currency", type: "TEXT", check: "chargeback_currency ~ '^[A-Z]{3}$'" },
    // ADR-0664: the journal entries that moved this dispute's fee between the gateway clearing account
    // and cash as gateway payouts carried it — `{payout, direction: "out" | "back", entry}`, one per
    // payout and direction, each named before its lines are written so a move is booked once. A
    // payout that carried the fee out and then failed has a `back` entry beside its `out` entry.
    {
      name: "fee_payout_moves",
      type: "JSONB",
      notNull: true,
      default: "'[]'::jsonb",
      check: "jsonb_typeof(fee_payout_moves) = 'array'",
    },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "provider", "dispute_ref"],
  // A reversal finds the chargeback it reverses among the disputes of one payment (ADR-0639).
  indexes: [
    {
      name: "idx_payment_gateway_disputes_payment",
      columns: ["tenant_id", "provider", "payment_ref"],
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "payment_gateway_disputes_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

/**
 * One job worker's heartbeat (ADR-0639): which jobs its poll loop executes and when it last polled.
 * Written by the worker's own poll loop at most once per `beat_every_ms`, so a fresh row means the
 * loop is turning rather than that a process once claimed a run; a row older than three beats is a
 * worker that stopped. Read by a request that would only enqueue a run (the payment-gateway re-sync,
 * ADR-0630) to ask whether anything will claim it. Platform-wide, because a worker serves every
 * company: it names a host and a process id and no tenant data. A worker deletes its row when it
 * stops; rows a crashed worker left are swept a day after their last beat.
 */
export const META_JOB_WORKER_HEARTBEATS: TableDefinition = {
  schema: "meta",
  name: "job_worker_heartbeats",
  columns: [
    {
      name: "worker_id",
      type: "TEXT",
      notNull: true,
      check: "worker_id ~ '^[A-Za-z0-9_.:-]{1,200}$'",
    },
    { name: "job_ids", type: "TEXT[]", notNull: true },
    {
      name: "beat_every_ms",
      type: "INTEGER",
      notNull: true,
      check: "beat_every_ms BETWEEN 1000 AND 86400000",
    },
    { name: "started_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "beat_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["worker_id"],
};

// ── Bank feeds (ADR-0616) ── begin ─────────────────────────────────────────────────────────────────

/**
 * A company's connection to one bank-feed source (ADR-0616): an open-banking consent held at Lean
 * (Saudi Arabia, UAE), TrueLayer, Yapily, Plaid or Tink (UK), or an SFTP drop a bank leaves statement files
 * in (Egypt and any bank with no API). One row per connection; a connection can serve several of the
 * company's bank accounts, each a `meta.bank_feed_accounts` row.
 *
 * **Everything the provider issued is sealed**, never stored in the clear: the Lean customer and
 * entity ids, TrueLayer's access and refresh tokens, Yapily's consent token, Plaid's access token, an
 * SFTP password or private key with its pinned host key. AES-256-GCM under a key derived per tenant
 * from `BANK_FEED_SECRET`, with the tenant, the connection and the provider as associated data, so a
 * row copied to another tenant or another connection does not open.
 *
 * `lookup_digest` is a keyed digest (HMAC under a key derived from the same secret) of the provider's
 * own handle for the connection — a Lean customer id, a Plaid item id — so a webhook naming that handle
 * finds its row inside the tenant it was routed to without the handle being stored readable.
 */
export const META_BANK_FEED_CONNECTIONS: TableDefinition = {
  schema: "meta",
  name: "bank_feed_connections",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "connection_id",
      type: "TEXT",
      notNull: true,
      check: "connection_id ~ '^bfc_[0-9a-f]{32}$'",
    },
    {
      name: "provider",
      type: "TEXT",
      notNull: true,
      check: "provider IN ('lean', 'truelayer', 'yapily', 'plaid', 'tink', 'sftp')",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('pending', 'active', 'consent_ended', 'disabled')",
    },
    {
      name: "credentials_sealed",
      type: "TEXT",
      notNull: true,
      check:
        "char_length(credentials_sealed) BETWEEN 1 AND 32768 AND credentials_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    { name: "lookup_digest", type: "TEXT", check: "lookup_digest ~ '^[0-9a-f]{64}$'" },
    { name: "consent_expires_at", type: "TIMESTAMPTZ" },
    { name: "status_reason", type: "TEXT", check: "char_length(status_reason) BETWEEN 1 AND 300" },
    { name: "status_changed_at", type: "TIMESTAMPTZ" },
    // When the bank asks the person to reconfirm the consent (Yapily's `reconfirmBy`, ADR-0631):
    // kept apart from `consent_expires_at`, because a regulated provider may keep reading past it,
    // while past the expiry nothing is read.
    { name: "consent_reconfirm_by", type: "TIMESTAMPTZ" },
    // When the provider last stated the consent's dates under the two-date model (ADR-0652): set on a
    // connect, a sync or a consent check that read the consent resource. Null on a row stored before
    // ADR-0631, whose `consent_expires_at` may hold the reconfirm-by date instead — so the console says
    // the date is unconfirmed rather than that the consent has ended.
    { name: "consent_stated_at", type: "TIMESTAMPTZ" },
    // A revocation at the provider that failed when the connection was disconnected and is retried
    // (ADR-0631): `pending` while it is, `given_up` after the last attempt failed, `abandoned` when a
    // person stopped the retries. Null when no revocation is owed. While `pending`, the credentials
    // are kept sealed for that one call and nothing else; they are forgotten in every other state.
    {
      name: "revocation_status",
      type: "TEXT",
      check: "revocation_status IN ('pending', 'given_up', 'abandoned')",
    },
    {
      name: "revocation_attempts",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "revocation_attempts BETWEEN 0 AND 100",
    },
    { name: "revocation_next_at", type: "TIMESTAMPTZ" },
    {
      name: "revocation_last_error",
      type: "TEXT",
      check: "char_length(revocation_last_error) BETWEEN 1 AND 300",
    },
    // Who connected it: a record of the past, so no foreign key (ADR-0335).
    { name: "created_by", type: "TEXT", check: "char_length(created_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["tenant_id", "connection_id"],
  indexes: [
    {
      name: "idx_bank_feed_connections_lookup",
      columns: ["tenant_id", "provider", "lookup_digest"],
      where: "lookup_digest IS NOT NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [{ name: "bank_feed_connections_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * One of the company's `BankAccount` records fed by a connection (ADR-0616): the provider's account,
 * sealed, and the `BankAccount` record its lines are written into. One provider account to one bank
 * account, both ways, by the two unique constraints — a second feed for an account would write the same
 * money twice under two sets of external ids.
 *
 * `sync_state` is the provider's own cursor, opaque here: a date for Lean and TrueLayer, an offset
 * window for Yapily, Plaid's `/transactions/sync` cursor for that one account (ADR-0631: the stream
 * is asked per `account_id`, so each linked account has its own), and for an SFTP drop the files already
 * picked up (name, size and modification time) with their outcomes. `sync_lease_until` is held while a
 * sync runs, so the hourly job, a webhook and a person's "Sync now" never run one account at once.
 */
export const META_BANK_FEED_ACCOUNTS: TableDefinition = {
  schema: "meta",
  name: "bank_feed_accounts",
  columns: [
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    { name: "link_id", type: "TEXT", notNull: true, check: "link_id ~ '^bfl_[0-9a-f]{32}$'" },
    {
      name: "connection_id",
      type: "TEXT",
      notNull: true,
      check: "connection_id ~ '^bfc_[0-9a-f]{32}$'",
    },
    {
      name: "bank_account_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(bank_account_id) BETWEEN 1 AND 200",
    },
    {
      name: "provider_account_digest",
      type: "TEXT",
      notNull: true,
      check: "provider_account_digest ~ '^[0-9a-f]{64}$'",
    },
    {
      name: "provider_account_sealed",
      type: "TEXT",
      notNull: true,
      check:
        "char_length(provider_account_sealed) BETWEEN 1 AND 4096 AND provider_account_sealed ~ '^[A-Za-z0-9_-]+$'",
    },
    { name: "currency", type: "TEXT", notNull: true, check: "currency ~ '^[A-Z]{3}$'" },
    { name: "status", type: "TEXT", notNull: true, check: "status IN ('active', 'stopped')" },
    { name: "stop_reason", type: "TEXT", check: "char_length(stop_reason) BETWEEN 1 AND 300" },
    { name: "sync_state", type: "TEXT", check: "char_length(sync_state) BETWEEN 1 AND 262144" },
    { name: "sync_lease_until", type: "TIMESTAMPTZ" },
    { name: "last_synced_at", type: "TIMESTAMPTZ" },
    { name: "last_result", type: "JSONB", check: "jsonb_typeof(last_result) = 'object'" },
    { name: "created_by", type: "TEXT", check: "char_length(created_by) BETWEEN 1 AND 200" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // The least time between two scheduled syncs of this link, in minutes (ADR-0619); null syncs on
    // every run of the job. A floor and not a schedule: the job's own cron still decides when a run
    // happens, so an interval shorter than that cadence syncs on every run. The 60-minute minimum is
    // the shipped job's own cadence (hourly).
    {
      name: "sync_interval_minutes",
      type: "INTEGER",
      check: "sync_interval_minutes BETWEEN 60 AND 10080",
    },
  ],
  primaryKey: ["tenant_id", "link_id"],
  uniqueConstraints: [
    { name: "bank_feed_accounts_bank_account_key", columns: ["tenant_id", "bank_account_id"] },
    {
      name: "bank_feed_accounts_provider_account_key",
      columns: ["tenant_id", "provider_account_digest"],
    },
  ],
  indexes: [{ name: "idx_bank_feed_accounts_connection", columns: ["tenant_id", "connection_id"] }],
  rls: {
    enabled: true,
    policies: [{ name: "bank_feed_accounts_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * Webhook deliveries already acted on (ADR-0619), so a provider's retry or a replayed delivery is
 * answered and not acted on twice. Platform-wide, with no `tenant_id`: a delivery is recognised
 * **before** it is routed to a company (a Lean event is routed by asking Lean which customer it
 * names, which a replay must not cost), and a row holds nothing about any company — only a keyed
 * digest of the provider's own delivery id (Lean's `event_id`, or a Tink delivery's signed timestamp
 * and body), under a key derived from `BANK_FEED_SECRET`, and when it arrived.
 *
 * Rows are kept 24 hours and then swept by the receiver, longer than either provider's replay window
 * (Lean retries for 180 minutes and an event older than four hours is refused; Tink's signed timestamp
 * must be within five minutes), so a replay is refused either by this table or by its age.
 */
export const META_BANK_FEED_WEBHOOK_DELIVERIES: TableDefinition = {
  schema: "meta",
  name: "bank_feed_webhook_deliveries",
  columns: [
    { name: "provider", type: "TEXT", notNull: true, check: "provider IN ('lean', 'tink')" },
    {
      name: "delivery_digest",
      type: "TEXT",
      notNull: true,
      check: "delivery_digest ~ '^[0-9a-f]{64}$'",
    },
    { name: "received_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
  ],
  primaryKey: ["provider", "delivery_digest"],
  indexes: [{ name: "idx_bank_feed_webhook_deliveries_received", columns: ["received_at"] }],
};

// ── Bank feeds ── end ───────────────────────────────────────────────────────────────────────────────

/**
 * A record a person's GDPR Article 17 erasure kept under a legal obligation, and when the obligation
 * ends (ADR-0621). The erasure writes one row per retained record whose obligation has a fixed period,
 * in the erasure's own transaction; a deployment sweep deletes the record through the gateway's own
 * handlers once `retain_until` has passed and records the outcome here.
 *
 * Names records by entity and id and the obligation by name, never a value of the person — which is
 * also why it is erased with the tenant rather than retained: it is a schedule for the tenant's own
 * records, which a whole-tenant erasure destroys anyway. `depth` is where the erasure's walk found the
 * record, so the sweep deletes deepest first and a cascade never removes a record before its own
 * scheduled deletion is made and recorded.
 */
export const META_SUBJECT_ERASURE_RETENTIONS: TableDefinition = {
  schema: "meta",
  name: "subject_erasure_retentions",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "request_id",
      type: "TEXT",
      notNull: true,
      check: "request_id ~ '^sar_[a-z0-9]{8,40}$'",
    },
    { name: "entity", type: "TEXT", notNull: true, check: "entity ~ '^[A-Z][A-Za-z0-9]{0,99}$'" },
    {
      name: "record_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(record_id) BETWEEN 1 AND 200",
    },
    {
      name: "obligation",
      type: "TEXT",
      notNull: true,
      check: "obligation ~ '^[a-z][a-z0-9_]{0,63}$'",
    },
    {
      name: "retain_until",
      type: "TIMESTAMPTZ",
      notNull: true,
      check: instantRangeCheck("retain_until"),
    },
    { name: "depth", type: "INTEGER", notNull: true, default: "0", check: "depth >= 0" },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      default: "'scheduled'",
      check: "status IN ('scheduled', 'deleted', 'gone', 'failed', 'closed')",
    },
    { name: "attempts", type: "INTEGER", notNull: true, default: "0", check: "attempts >= 0" },
    { name: "last_error", type: "TEXT", check: "char_length(last_error) BETWEEN 1 AND 300" },
    { name: "completed_at", type: "TIMESTAMPTZ" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // ADR-0629: `delete` deletes the record when `retain_until` passes; `review` (an obligation with
    // no fixed period, pharmacovigilance) puts it in front of a person then and moves the date on.
    {
      name: "action",
      type: "TEXT",
      notNull: true,
      default: "'delete'",
      check: "action IN ('delete', 'review')",
    },
    // ADR-0629: the replica working on the row, until when. A second replica skips a claimed row
    // until its claim lapses, so one deletion is made once.
    { name: "claimed_by", type: "TEXT", check: "char_length(claimed_by) BETWEEN 1 AND 200" },
    { name: "claim_expires_at", type: "TIMESTAMPTZ" },
    // ADR-0629: how many review reminders a `review` row has raised.
    {
      name: "reminders_sent",
      type: "INTEGER",
      notNull: true,
      default: "0",
      check: "reminders_sent >= 0",
    },
    // ADR-0638: the period a `delete` row's date was counted with, so a lengthened period can move
    // the date by exactly the difference. NULL on a row scheduled before the column, which a re-date
    // reads as the obligation's statutory period.
    {
      name: "period_years",
      type: "INTEGER",
      check: "period_years BETWEEN 1 AND 50",
    },
    // ADR-0638: who closed the row and when — a failed deletion a person dealt with, or a review
    // whose obligation ended — and why. The reason stays on the row, erased with the tenant; the audit
    // row names the act and never the reason, which may name a person.
    { name: "closed_by", type: "TEXT", check: uuidShapeCheck("closed_by") },
    { name: "closed_at", type: "TIMESTAMPTZ", check: instantRangeCheck("closed_at") },
    { name: "close_reason", type: "TEXT", check: "char_length(close_reason) BETWEEN 1 AND 500" },
    // ADR-0657: the request whose erasure set the date the row now holds. `request_id` follows the
    // latest erasure to reach the record while `retain_until` keeps the later of the dates, so the two
    // can name different requests; this column goes with the date. NULL on a row scheduled before the
    // column, which nothing back-fills: no record says which request set an older date.
    {
      name: "retain_until_request_id",
      type: "TEXT",
      check: "retain_until_request_id ~ '^sar_[a-z0-9]{8,40}$'",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "subject_erasure_retentions_record_key",
      columns: ["tenant_id", "entity", "record_id"],
    },
  ],
  constraints: [
    {
      // A deleted or gone record says when; a scheduled or failed one has not completed.
      kind: "check",
      name: "subject_erasure_retentions_completed_pair",
      expression: "(status IN ('deleted', 'gone')) = (completed_at IS NOT NULL)",
    },
    {
      // A claim names its holder and its end together, or neither.
      kind: "check",
      name: "subject_erasure_retentions_claim_pair",
      expression: "(claimed_by IS NULL) = (claim_expires_at IS NULL)",
    },
    {
      // A review row is never deleted by the sweep, so it never completes.
      kind: "check",
      name: "subject_erasure_retentions_review_open",
      expression: "action = 'delete' OR status IN ('scheduled', 'failed', 'closed')",
    },
    {
      // ADR-0638: a closed row names who closed it, when and why; any other row names none of them.
      kind: "check",
      name: "subject_erasure_retentions_closed_triple",
      expression:
        "(status = 'closed') = (closed_at IS NOT NULL) AND (closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NULL) = (close_reason IS NULL)",
    },
  ],
  indexes: [
    {
      name: "idx_subject_erasure_retentions_due",
      columns: ["tenant_id", "retain_until"],
      where: "status = 'scheduled'",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "subject_erasure_retentions_tenant_isolation", using: TENANT_ISOLATION_USING },
      // ADR-0629: a tenant-context DELETE would cancel a deletion a person's erasure promised, and
      // keep that person's record past its obligation with nothing left saying it was due. The sweep
      // never deletes a row (it marks it), and a whole-tenant erasure runs as the deletion role,
      // which RLS does not confine, so this fence stops nothing legitimate.
      tenantUndeletableRecord("subject_erasure_retentions"),
    ],
  },
};

/**
 * A company's own retention period for an obligation, longer than the statutory one (ADR-0629). A
 * person's erasure that keeps a record under `obligation` schedules its deletion `period_years` (plus
 * the margin) after the erasure. Rows already scheduled keep their date unless the change that
 * lengthens the period asks for them to be re-dated (ADR-0638), which only ever moves a date later.
 * Only lengthening is admitted, checked by the route against the period the
 * obligation's own name states (`ERASURE_RETENTION_PERIOD_YEARS`); the column's bound is a ceiling, not
 * that floor, because the floor is a fact about the obligation and lives beside it.
 *
 * Since ADR-0638 a row may instead carry `review_every_months`, the company's own review interval for
 * an obligation with no fixed period; a row carries at most one of the two, and one carrying neither
 * means the company returned to the statutory period (the route clears the column rather than
 * deleting the row).
 *
 * Erased with the tenant: it is the tenant's own setting. Fenced against a tenant `DELETE` since
 * ADR-0638: a delete would change how long a person's data is kept, or how often it is looked at,
 * without the route's audit row, and nothing in the workspace deletes a row here.
 */
export const META_SUBJECT_ERASURE_RETENTION_PERIODS: TableDefinition = {
  schema: "meta",
  name: "subject_erasure_retention_periods",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "obligation",
      type: "TEXT",
      notNull: true,
      check: "obligation ~ '^[a-z][a-z0-9_]{0,63}$'",
    },
    {
      name: "period_years",
      type: "INTEGER",
      check: "period_years BETWEEN 1 AND 50",
    },
    { name: "set_by", type: "TEXT", notNull: true, check: uuidShapeCheck("set_by") },
    { name: "set_at", type: "TIMESTAMPTZ", notNull: true, check: instantRangeCheck("set_at") },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "updated_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    // ADR-0638: the company's own review interval for an obligation with no fixed period.
    {
      name: "review_every_months",
      type: "INTEGER",
      check: "review_every_months BETWEEN 1 AND 36",
    },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    {
      name: "subject_erasure_retention_periods_obligation_key",
      columns: ["tenant_id", "obligation"],
    },
  ],
  constraints: [
    {
      // ADR-0638: an obligation has a period or a review interval, never both.
      kind: "check",
      name: "subject_erasure_retention_periods_one_setting",
      expression: "period_years IS NULL OR review_every_months IS NULL",
    },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "subject_erasure_retention_periods_tenant_isolation", using: TENANT_ISOLATION_USING },
      // ADR-0638: a tenant-context DELETE would return an obligation to its statutory period, or its
      // review interval to the default, without the route's audit row. The route clears a column
      // instead of deleting, and a whole-tenant erasure runs as the deletion role.
      tenantUndeletableRecord("subject_erasure_retention_periods"),
    ],
  },
};

/**
 * One slot of a declared report's schedule (ADR-0628), claimed once across every replica. A manifest's
 * declared report has no owner and no saved-report row, so it cannot borrow `saved_report_runs`; the
 * slot is its own row, and `UNIQUE (tenant_id, report_id, slot)` is the claim: of two replicas reaching
 * one slot, exactly one `INSERT` lands. A claim left `running` past an hour (its process died) or
 * `released` (the company's gateway could not answer) is taken again by a conditional `UPDATE`, so a
 * slot is neither run twice nor lost. Swept after the deployment's retention period with what it left.
 */
export const META_DECLARED_REPORT_SLOTS: TableDefinition = {
  schema: "meta",
  name: "declared_report_slots",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "report_id",
      type: "TEXT",
      notNull: true,
      check: "report_id ~ '^[A-Za-z0-9_-]{1,100}$'",
    },
    { name: "slot", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('running', 'finished', 'released')",
    },
    {
      name: "claimed_by",
      type: "TEXT",
      notNull: true,
      check: "char_length(claimed_by) BETWEEN 1 AND 200",
    },
    { name: "claimed_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "finished_at", type: "TIMESTAMPTZ" },
    { name: "delivered", type: "INTEGER", notNull: true, default: "0", check: "delivered >= 0" },
    { name: "skipped", type: "INTEGER", notNull: true, default: "0", check: "skipped >= 0" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [
    { name: "declared_report_slots_slot_key", columns: ["tenant_id", "report_id", "slot"] },
  ],
  constraints: [
    {
      // A finished slot says when; a running or released one has not finished.
      kind: "check",
      name: "declared_report_slots_finished_pair",
      expression: "(status = 'finished') = (finished_at IS NOT NULL)",
    },
  ],
  indexes: [{ name: "idx_declared_report_slots_expiry", columns: ["tenant_id", "expires_at"] }],
  rls: {
    enabled: true,
    policies: [{ name: "declared_report_slots_tenant_isolation", using: TENANT_ISOLATION_USING }],
  },
};

/**
 * What one declared report's slot left for one destination (ADR-0628): for a person, the result as
 * the report answered **them** — run as them, under their own roles, so a schedule widens nothing — as
 * the run's own response body of bounded size, which only that person opens and only while every
 * column it shows is one they may still read; for an object in the deployment's storage or a webhook
 * endpoint, what was sent and as whom, without the body. `delivery_key` names the destination once
 * per slot, so a slot taken again after a crash delivers each destination at most once.
 */
export const META_DECLARED_REPORT_DELIVERIES: TableDefinition = {
  schema: "meta",
  name: "declared_report_deliveries",
  columns: [
    { name: "id", type: "UUID", notNull: true, default: "uuid_generate_v7()" },
    { name: "tenant_id", type: "UUID", notNull: true, references: TENANT_FK },
    {
      name: "slot_id",
      type: "UUID",
      notNull: true,
      references: {
        schema: "meta",
        table: "declared_report_slots",
        column: "id",
        onDelete: "CASCADE",
      },
    },
    {
      name: "report_id",
      type: "TEXT",
      notNull: true,
      check: "report_id ~ '^[A-Za-z0-9_-]{1,100}$'",
    },
    { name: "slot", type: "TIMESTAMPTZ", notNull: true },
    {
      name: "channel",
      type: "TEXT",
      notNull: true,
      check: "channel IN ('person', 'r2', 'webhook')",
    },
    {
      name: "delivery_key",
      type: "TEXT",
      notNull: true,
      check: "char_length(delivery_key) BETWEEN 1 AND 300",
    },
    {
      name: "recipient_id",
      type: "TEXT",
      notNull: true,
      check: "char_length(recipient_id) BETWEEN 1 AND 200",
    },
    {
      name: "destination",
      type: "TEXT",
      check: "char_length(destination) BETWEEN 1 AND 1024",
    },
    // ADR-0647: the bucket an object destination's key is in, so the sweep deletes where the run
    // wrote rather than wherever the deployment points now. NULL on every row written before it, and on
    // any destination that is not an object key; the sweep reads NULL as the configured bucket.
    {
      name: "object_bucket",
      type: "TEXT",
      check: "object_bucket ~ '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'",
    },
    {
      name: "status",
      type: "TEXT",
      notNull: true,
      check: "status IN ('delivered', 'too_large', 'suppressed', 'skipped', 'refused')",
    },
    { name: "reason", type: "TEXT", check: "reason ~ '^[a-z][a-z0-9_]{0,63}$'" },
    { name: "result_json", type: "TEXT", check: "octet_length(result_json) <= 4194304" },
    { name: "rows_total", type: "INTEGER", check: "rows_total >= 0" },
    { name: "truncated", type: "BOOLEAN", notNull: true, default: "false" },
    { name: "columns_shown", type: "TEXT[]", notNull: true, default: "ARRAY[]::TEXT[]" },
    { name: "columns_withheld", type: "TEXT[]", notNull: true, default: "ARRAY[]::TEXT[]" },
    { name: "locale", type: "TEXT", notNull: true, check: "char_length(locale) BETWEEN 2 AND 35" },
    { name: "created_at", type: "TIMESTAMPTZ", notNull: true, default: "now()" },
    { name: "expires_at", type: "TIMESTAMPTZ", notNull: true },
  ],
  primaryKey: ["id"],
  constraints: [
    {
      // Only a person's delivered result keeps a body; nothing sent elsewhere is kept twice.
      kind: "check",
      name: "declared_report_deliveries_body_pair",
      expression: "(channel = 'person' AND status = 'delivered') = (result_json IS NOT NULL)",
    },
    {
      kind: "check",
      name: "declared_report_deliveries_reason_pair",
      expression: "(status IN ('skipped', 'refused')) = (reason IS NOT NULL)",
    },
    {
      // A person's delivery is theirs alone; an object or an endpoint is named.
      kind: "check",
      name: "declared_report_deliveries_destination_pair",
      expression: "(channel = 'person') = (destination IS NULL)",
    },
  ],
  uniqueConstraints: [
    { name: "declared_report_deliveries_slot_key", columns: ["slot_id", "delivery_key"] },
  ],
  indexes: [
    {
      name: "idx_declared_report_deliveries_recipient",
      columns: ["tenant_id", "recipient_id", "created_at"],
    },
    { name: "idx_declared_report_deliveries_expiry", columns: ["tenant_id", "expires_at"] },
  ],
  rls: {
    enabled: true,
    policies: [
      { name: "declared_report_deliveries_tenant_isolation", using: TENANT_ISOLATION_USING },
    ],
  },
};

export const META_TABLES: readonly TableDefinition[] = [
  META_TENANTS,
  META_USERS,
  META_USER_TENANT_MEMBERSHIP,
  META_MANIFESTS,
  META_AI_CONVERSATIONS,
  META_EVENTS,
  META_AUDIT_LOG,
  META_COMPLIANCE_ATTESTATIONS,
  META_AI_PROVIDER_CALLS,
  META_INTEGRATION_CALLS,
  META_JOB_RUNS,
  META_DEAD_LETTER_JOBS,
  META_JOB_COSTS,
  META_FILES,
  META_TENANT_STORAGE_USAGE,
  META_REGIONS,
  META_REPORT_RUNS,
  META_SCHEDULED_EXPORTS,
  META_CDC_CHECKPOINTS,
  META_PLANS,
  META_SUBSCRIPTIONS,
  META_INVOICES,
  META_TENANT_CREDITS,
  META_BILLING_EVENTS,
  META_TENANT_AI_SETTINGS,
  META_FEATURE_FLAGS,
  META_DEPLOYMENTS,
  META_BACKUP_RECORDS,
  META_FAILOVER_RECORDS,
  META_DR_DRILLS,
  META_AUTOSCALING_EVENTS,
  META_BUDGET_BREACHES,
  META_API_KEYS,
  META_WEBHOOK_ENDPOINTS,
  META_WEBHOOK_DELIVERIES,
  META_IDEMPOTENCY_RECORDS,
  META_EXTENSION_PACKS,
  META_PACK_VERSIONS,
  META_PACK_INSTALLATIONS,
  META_PACK_REVIEWS,
  META_IMPORT_SOURCES,
  META_BACKFILL_JOBS,
  META_BACKFILL_LEDGER,
  META_ONBOARDING_RUNS,
  META_ML_CONSENT,
  META_ML_DATASETS,
  META_ML_EVALSETS,
  META_ML_TRAINING_RUNS,
  META_ML_EVALUATIONS,
  META_ML_MODELS,
  META_COST_ATTRIBUTION,
  META_COST_BUDGETS,
  META_TENANT_UNIT_ECONOMICS,
  META_CHARGEBACK_STATEMENTS,
  META_TENANT_LIFECYCLE_EVENTS,
  META_GDPR_DELETION_REQUESTS,
  META_TENANT_DATA_EXPORTS,
  META_TENANT_TOMBSTONES,
  META_INCIDENTS,
  META_INCIDENT_RUNBOOK_EXECUTIONS,
  META_INCIDENT_POSTMORTEMS,
  META_INCIDENT_COMMUNICATIONS,
  META_FORENSIC_EVIDENCE,
  META_CHAIN_OF_CUSTODY,
  META_LEGAL_HOLDS,
  META_EDISCOVERY_REQUESTS,
  META_AA_TOPOLOGY,
  META_AA_CONFLICTS,
  META_AA_SPLIT_BRAIN_EVENTS,
  META_SDK_CLIENT_RELEASES,
  META_SDK_CLIENT_INSTALLATIONS,
  META_SSO_PROVIDERS,
  META_SSO_LOGINS,
  META_SSO_SESSIONS,
  META_SCIM_CLIENTS,
  META_SCIM_PROVISIONING,
  META_NOTIFICATION_TEMPLATES,
  META_NOTIFICATION_PREFERENCES,
  META_NOTIFICATION_SUPPRESSIONS,
  META_NOTIFICATION_DISPATCHES,
  META_NOTIFICATION_DELIVERIES,
  META_NOTIFICATION_DIGESTS,
  META_ACCESS_REVIEW_TEMPLATES,
  META_ACCESS_REVIEW_CAMPAIGNS,
  META_ACCESS_REVIEW_ITEMS,
  META_ACCESS_REVIEW_DECISIONS,
  META_ACCESS_REVIEW_EXCEPTIONS,
  META_ACCESS_REVIEW_EVIDENCE,
  META_WORKFLOW_DEFINITIONS,
  META_WORKFLOW_INSTANCES,
  META_WORKFLOW_ACTIVITIES,
  META_WORKFLOW_SIGNALS,
  META_WORKFLOW_TIMERS,
  META_WORKFLOW_EVENTS,
  META_LINEAGE_NODES,
  META_LINEAGE_EDGES,
  META_PROVENANCE_RECORDS,
  META_DATA_SUBJECTS,
  META_SUBJECT_NODE_OCCURRENCES,
  META_SUBJECT_ACCESS_REQUESTS,
  META_RATE_LIMIT_POLICIES,
  META_QUOTA_DEFINITIONS,
  META_QUOTA_USAGE,
  META_RATE_LIMIT_DECISIONS,
  META_RATE_LIMIT_EXCEPTIONS,
  META_THROTTLE_EVENTS,
  META_GATEWAY_ROUTES,
  META_GATEWAY_IDEMPOTENCY_RECORDS,
  META_GATEWAY_PIPELINE_EXECUTIONS,
  META_FEATURE_FLAG_TARGETING_RULES,
  META_FEATURE_FLAG_KILL_SWITCHES,
  META_FEATURE_FLAG_EVALUATIONS,
  META_FEATURE_FLAG_CHANGES,
  META_CRYPTO_KEYS,
  META_CRYPTO_AUDIT,
  META_ARCHITECT_SESSIONS,
  META_ARCHITECT_MESSAGES,
  META_ARCHITECT_TOOL_INVOCATIONS,
  META_ARCHITECT_PROPOSALS,
  META_ARCHITECT_TENANT_COST,
  META_ARCHITECT_ESTIMATE_INFLATION,
  META_SLO_EVALUATIONS,
  META_SLO_ENFORCEMENT_ACTIONS,
  META_SLO_LATENCY_EVALUATIONS,
  META_OPERATE_ENTITY_RECORDS,
  META_OPERATE_ENTITY_LINKS,
  META_OPERATE_SEQUENCES,
  META_OPERATE_TENANT_SETTINGS,
  META_TENANT_RESIDENCY_PROFILES,
  META_BILLING_SUBSCRIPTIONS,
  META_DR_FAILOVER_EXECUTIONS,
  META_DR_DRILL_EXECUTIONS,
  META_DR_READINESS_SNAPSHOTS,
  META_BILLING_USAGE_RECORDS,
  META_CERTIFICATION_REPORTS,
  META_FORENSIC_CHAIN_ENTRIES,
  META_FORENSIC_CHAIN_CHECKPOINTS,
  META_OPERATE_TENANT_MANIFESTS,
  META_OPERATE_DESIGN_JOBS,
  META_NOTIFICATION_DIGEST_ITEMS,
  META_AUDIT_INTEGRITY_VERDICTS,
  META_NOTIFICATION_READ_STATES,
  META_NOTIFICATION_READ_WATERMARKS,
  META_NOTIFICATION_USER_QUIET_HOURS,
  META_NOTIFICATION_FAX_OBSERVATIONS,
  META_TENANT_DATA_KEYS,
  META_ACCESS_REQUESTS,
  META_TENANT_OIDC_PROVIDERS,
  META_TENANT_OIDC_SUBJECTS,
  META_AGENTS,
  META_AGENT_PROPOSALS,
  META_AGENT_RUNS,
  META_TENANT_INDUSTRY_PACKS,
  META_BILLING_TRIAL_STARTS,
  META_EINVOICE_UNITS,
  META_EINVOICE_DOCUMENTS,
  META_TRACK_TRACE_CONNECTIONS,
  META_TRACK_TRACE_EVENTS,
  META_CHAT_CHANNELS,
  META_CHAT_MEMBERS,
  META_CHAT_MESSAGES,
  META_RECEIVED_EINVOICES,
  META_CHAT_MESSAGE_TERMS,
  META_USER_PHONE_VERIFICATIONS,
  META_SCIM_CONNECTIONS,
  META_SCIM_USERS,
  META_SAVED_REPORTS,
  META_TENANT_SAML_PROVIDERS,
  META_TENANT_SAML_SUBJECTS,
  META_TENANT_SAML_REQUESTS,
  META_NOTIFICATION_PUSH_SUBSCRIPTIONS,
  META_SAVED_REPORT_SCHEDULES,
  META_SAVED_REPORT_RUNS,
  META_SAVED_REPORT_DELIVERIES,
  META_SCIM_GROUPS,
  META_SCIM_GROUP_MEMBERS,
  META_SCIM_GROUP_ROLES,
  META_SCIM_GROUP_CHILDREN,
  META_TENANT_MESSAGE_SENDERS,
  META_TENANT_PAYMENT_GATEWAYS,
  META_BANK_FEED_CONNECTIONS,
  META_BANK_FEED_ACCOUNTS,
  META_BANK_FEED_WEBHOOK_DELIVERIES,
  META_SUBJECT_ERASURE_RETENTIONS,
  META_NOTIFICATION_DEVICE_TOKENS,
  META_SUBJECT_ERASURE_RETENTION_PERIODS,
  META_PAYMENT_GATEWAY_DISPUTES,
  META_DECLARED_REPORT_SLOTS,
  META_DECLARED_REPORT_DELIVERIES,
  META_JOB_WORKER_HEARTBEATS,
];

/**
 * The tables whose catalogued policies deny a tenant-context `DELETE` — **derived from the catalog**
 * rather than listed beside it, so the set and the policies that implement it cannot drift apart.
 *
 * The predicate is `permissive === false && command === "DELETE"` and deliberately not the policy's
 * *name*: a name is a convention and this is a property of the emitted SQL. ADR-0399 is the reason
 * that distinction is spelled out here — the structural census of the exposed tables is **115** while
 * the subset whose policy name ends `_tenant_isolation` is 78, and a figure filtered by name was
 * carried in this repository's own notes for two increments.
 *
 * `@crossengin/kernel` cannot import the erasure's retention sets, which live in a package that
 * depends on it, so the two halves are compared **from disk in both directions** by
 * `packages/testing/src/strategy/pg-record-retention.ts` — the rule that already owns exactly this
 * cross-package comparison, for the reason ADR-0335 gave it: a one-way comparison is what ADR-0288's
 * maintained list was made of.
 *
 * What that rule compares is `RETAINED_SHARED_TABLES`, the erasure's own derived union of both
 * retention sets, and **not** `PLATFORM_RECORD_TABLES` alone (ADR-0401). The distinction is not
 * pedantic: it was the narrower comparison for one increment, during which the asserted
 * biconditional *forbade* fencing the two statutory tables — the right-to-left arm would have
 * reported them `fenced_table_not_protected` — while CLAUDE.md claimed the wider one. A rule
 * narrower than the invariant it is cited for is worse than no rule, because it passes.
 *
 * Since the M-01 slice the census is that union **plus** the tables declared with
 * `tenantUndeletableRecord` — not retained, carrying a declared reason, and with no tenant-context
 * `DELETE` writer — and the rule compares all three sets both ways.
 */
export function tenantDeleteFencedTables(): readonly string[] {
  return META_TABLES.filter((table) =>
    (table.rls?.policies ?? []).some(
      (policy) => policy.permissive === false && policy.command === "DELETE",
    ),
  ).map((table) => table.name);
}

/**
 * Every table-level constraint whose name takes the shape Postgres derives for a *column* CHECK.
 *
 * `emitColumn` writes a column's `check` inline and unnamed, so Postgres names it
 * `<table>_<column>_check` when the expression references exactly one column — the naming family
 * `column-check.ts` exists to predict (ADR-0330). A table-level constraint declared under that same
 * name collides at `CREATE TABLE` with `check constraint "…" already exists`.
 *
 * Four of ADR-0402's seventeen did, and the shape is what is fenced rather than the collision,
 * because only **two** of the four collided at the time: the other two named columns carrying no
 * CHECK, so they applied cleanly and would have broken the apply the day somebody added one. A
 * present-tense check would have passed on exactly the two that are latent, which is the direction
 * that makes a fence worse than none.
 *
 * It is a function over the catalog rather than a list, so a new constraint is covered by writing
 * nothing — the inverse of a maintained exemption list, and the same reason
 * `tenantDeleteFencedTables` derives its set.
 */
export function tableConstraintNamesAvoidColumnFamily(): readonly string[] {
  const offenders: string[] = [];
  for (const table of META_TABLES) {
    const columns = new Set(table.columns.map((column) => column.name));
    for (const constraint of table.constraints ?? []) {
      const suffix = constraint.name.startsWith(`${table.name}_`)
        ? constraint.name.slice(table.name.length + 1)
        : null;
      if (suffix === null || !suffix.endsWith("_check")) continue;
      if (columns.has(suffix.slice(0, -"_check".length))) offenders.push(constraint.name);
    }
  }
  return offenders;
}
