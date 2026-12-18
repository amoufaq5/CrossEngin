# ADR-0557: A refused industry-pack assignment leaves no schema behind

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0314, ADR-0491, ADR-0523, ADR-0547 |

## Context

On `--store pg-columns` a company given an industry pack (ADR-0523) is served from its own `t_<hex>`
schema (ADR-0314), created as `crossengin_tenant_schemas` (ADR-0491, ADR-0547). The assignment ran in
two transactions. `IndustryPackService.assign` called `storage.prepare`, which ran
`TenantColumnStoreRegistry.ensureServing` → `applyTenantManifestSchema`: a transaction of its own that
created the schema, every table, the policies and the grants, and **committed**. Only then did
`commit` open the write's transaction: lock the assignment row, compare revisions, move the company's
rows, write the row. Every refusal raised in that second transaction rolled back the move and the row,
and left the committed schema where it was — while the refusal's own detail said *"nothing was
changed"*.

Reproduced live before the fix on PG 16, the API as the confined `crossengin_app`, `--store pg-columns
--industry-packs`, assigning `erp-pharma` to a fresh tenant each time and listing `pg_namespace`
before and after:

| Refusal | Raised where | Left behind |
|---|---|---|
| `industry_pack_storage_not_permitted` (`INSERT` on `meta.tenant_industry_packs` withheld) | `writeWithin`, after the move | `t_<hex>` with **78** empty tables |
| `industry_pack_storage_not_permitted` (`SELECT` on `public.account` withheld) | the relocation's row count | `t_<hex>` with its tables |
| `industry_pack_records_not_relocatable` (the shared `public.account` drifted by one column, the tenant holding one account) | `relocateTenantRecords` | `t_<hex>` with its tables |
| `concurrent_change` (`erp-pharma` and `erp-education` assigned at once) | the revision check | the loser's tables (`course`, `enrollment`, `student`) **inside the winner's schema**: 81 tables against the winner's 78 |
| `tenant_schema_owner_unset` (owner marker removed) | `CREATE SCHEMA`, inside `prepare`'s own transaction | nothing |

`industry_pack_storage_unavailable` from a `RelocationIncomplete` sits on the same path as the first
four and leaves the same thing; it was not provoked live. Refusals decided before `prepare` —
`industry_pack_replaces_held_records`, a pack the deployment cannot encrypt, `audit_unavailable`, a
manifest the column store cannot plan — never reached the DDL and left nothing, before or after.

A leftover is not only untidy. The registry asks `pg_tables` whether a tenant's schema holds tables
when an application of that tenant's own design is refused, and answers *stranded* (a 503 on every
request) rather than *refused* (served from the fallback) when it does — so a company whose pack
assignment was refused, and whose later design redefines an entity the leftover tables already carry,
is refused service by tables nothing ever used.

## Decision

**The company's schema is created by the transaction that records its assignment.** A refusal anywhere
in it rolls the schema back with the move and the row.

- `applyTenantManifestSchema` is split, with no behaviour change for its existing callers:
  `prepareTenantManifestSchema` runs **outside** any transaction and creates nothing in the tenant's
  schema — the plan (a manifest the store cannot plan is still answered as a refusal) and the
  database-wide extensions; `applyTenantManifestSchemaWithin(tx, …)` runs the DDL on a transaction the
  **caller** holds. With an owner role it `SET LOCAL ROLE`s to it for the DDL and issues
  `SET LOCAL ROLE NONE` before returning, so the caller's following statements (the relocation, the
  assignment row) run as the serving role, as they did; the self-contained form keeps ending the role
  with its own commit. Both run the same statements, which a test asserts.
- `TenantColumnStoreRegistry.prepare` and `.applyWithin` call those with the registry's own schema,
  prefix and owner (one private `optionsFor`, shared with `apply`), and **remember nothing**: the
  caller's transaction may still roll back, and a memo of an application that did not commit would
  hand out a store bound to tables that do not exist. After a successful assignment the service's
  existing `onChanged` already calls `forgetApplication`, so the next gateway build re-applies — a
  no-op against the tables just created.
- `IndustryPackStorage` gains `provisionWithin(tx, tenantId, residence)`; `prepare` keeps its place
  before the transaction but no longer creates anything. A withheld privilege in either half is named
  as before (`tenant_schema_owner_unset` with no owner, `privilege_missing` otherwise); a blocking
  change is **thrown** from `provisionWithin`, so the transaction rolls back, and its message names
  each blocking change — neither half goes through the registry's `ensure`, which is what writes the
  `[tenant-schema]` log line the old message pointed at.
- `commit` provisions **after** the revision check, so a raced change creates nothing at all, and
  before the relocation, which reads its target's shape. The per-tenant advisory lock the DDL takes is
  transaction-scoped, so it is now held to the assignment's commit — which is what makes a losing
  concurrent assignment's tables roll back rather than land in the winner's schema.

Nothing is ever dropped: no code path decides whether a schema "was created by this attempt", because
none is needed.

The deploy documents are corrected in the same change: the ADR-0505, ADR-0522, ADR-0528 (and ADR-0467
and ADR-0529) upgrade notes in `deploy/README.md` told operators to run `column-schema` by hand, which
the compose's one-shot step has done on every `up`, as the owner, before the API, since ADR-0547. Each
now says so, keeps the by-hand command for a deployment that still edits `--store` in the command, and
keeps what is still the operator's (dropping ADR-0504's unique index; running the ADR-0528 widening's
`up` in a quiet window). `deploy/README.md` also says what an upgraded deployment may already hold and
how to remove it.

## Alternatives considered

- **Drop the schema the refused attempt created.**
  - **Pros:** a smaller change to `industry-pack-service.ts`.
  - **Cons:** "created by this attempt" is not knowable without a race. A probe before `prepare` and a
    `DROP SCHEMA … CASCADE` after a refusal must decide under a lock the competing assignment also
    takes, and a first assignment has no assignment row to lock (`getWithin … FOR UPDATE` on a missing
    row locks nothing). Measured live, two concurrent first assignments share the schema; the loser
    dropping it would destroy the winner's records, and "only if empty" is true of a winner that held
    none.
  - **Why not:** a drop that can be wrong destroys data; a rollback cannot.
- **Do every refusing check before any DDL.**
  - **Pros:** no change to the DDL path.
  - **Cons:** three of the four refusals that left a schema are not decidable beforehand: a raced
    revision, a privilege withheld on a statement not yet issued, and a relocation that reads the
    target's real shape.
  - **Why not:** it closes the cheap cases and leaves the rest.
- **Run the registry's `ensureServing` inside the write's transaction.**
  - **Why not:** `ensureServing` memoises the application and builds a store; both outlive a
    rollback. The caller-held entry points remember nothing by design.

## Consequences

- **Positive:** every refusal an assignment answers leaves `pg_namespace` and the schema's tables as it
  found them, so *"nothing was changed"* is true. A losing concurrent assignment no longer adds its
  pack's tables to the winner's schema. A leftover can no longer turn a later design into a 503.
- **Negative:** the per-tenant schema lock is held across the relocation, so another replica building
  that company's gateway waits for the assignment to commit; an assignment of a large company holds
  it longer than before. The extensions are still installed outside the transaction (shared ground,
  as before), and on the shipped stack they already exist.
- **Neutral:** detaching a pack still leaves the company's emptied schema in place; a later
  re-assignment applies over it (measured live). That is not a refusal and is unchanged here.
- **Reversibility:** a revert restores the two-transaction order; nothing persisted depends on it.

## Implementation notes

- `packages/operate-runtime-pg/src/tenant-schema-apply.ts`: `planTenantManifestSchema` (private),
  `prepareTenantManifestSchema`, `applyTenantManifestSchemaWithin`, `runPlannedApplication` (private,
  `restoreRole`). `applyTenantManifestSchema` is now plan → extensions → `conn.transaction(run)`.
- `packages/operate-runtime-pg/src/tenant-store-registry.ts`: `prepare`, `applyWithin`, `optionsFor`.
- `apps/operate-server/src/industry-pack-storage.ts`: `provisionWithin`, `privilegeRefusedOr`,
  `unprepared`; `apps/operate-server/src/industry-pack-service.ts`: `commit`'s `provision`.
- `apps/operate-server/src/node.ts`: one line wiring `provisionWithin` into the column storage.
- Tests: 7 in `tenant-schema-apply.test.ts`, 2 in `tenant-store-registry.test.ts`, 7 for the service
  plus one storage test rewritten and one added in `industry-pack-service.test.ts`. Mutation-checked: moving provisioning back outside the
  transaction fails 5; dropping `SET LOCAL ROLE NONE` fails 3; installing extensions inside the
  caller's transaction fails 2.

### Verification

Live on PG 16 in compose order for `pg-columns` (the pure-SQL `uuid_generate_v7`, the extensions,
`crossengin apply --confirm` 1040 statements, `app-role` with `CROSSENGIN_STORE=pg-columns` and the
owner unset — so it provisioned `crossengin_tenant_schemas`, `column-schema`, `eraser-role`,
`document-indexes`), the API as `crossengin_app` with `--store pg-columns --industry-packs`, a fresh
tenant per case, after the fix:

- each of the four refusals in the table answered the same status and code as before, and
  `pg_namespace` was **identical** before and after (diffed by oid); the concurrent pair left the
  winner's schema at exactly 57 tables (core plus the winning pack's three), with none of the loser's;
- `tenant_schema_owner_unset` still answered 503 and still left nothing;
- a successful assignment of a tenant holding an account moved it (shared 1 → 0, own 0 → 1), the schema
  and its tables were owned by `crossengin_tenant_schemas`, `crossengin_app` held `USAGE` and DML and
  `crossengin_eraser` `USAGE`; after a restart an `erp_admin` key for that tenant read its account and
  an empty pharma collection with 200, the registry re-applying 2094 idempotent statements;
- detaching and re-assigning the same company over its existing schema both answered 200.

Not verified: `industry_pack_storage_unavailable` from a `RelocationIncomplete` (unit-tested path
only), a real `docker compose up`, and anything on `--store pg`, where `prepare` and `provisionWithin`
do nothing.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should the boot survey name leftover `t_<hex>` schemas an upgraded deployment already holds (no assignment, no design, every table empty), rather than leaving them to the README's query? | CrossEngin engineering | 2027-03-31 |
| Should a detached company's emptied schema be dropped (as the owner, under the schema lock and the assignment row) rather than left for a later re-assignment? | CrossEngin engineering | 2027-03-31 |
| The relocation now runs under the per-tenant schema lock; is a gateway build waiting on a large company's assignment acceptable, or should the lock be released after the DDL? | CrossEngin engineering | 2027-03-31 |

## References

- ADR-0314 (a tenant's own schema), ADR-0491 (`TENANT_SCHEMA_OWNER`), ADR-0523 (industry packs per
  company), ADR-0547 (`column-schema` on every `up`, the owner default and the named refusals).
