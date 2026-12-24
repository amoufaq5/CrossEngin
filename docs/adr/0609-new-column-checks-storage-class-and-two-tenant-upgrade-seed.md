# ADR-0609: A CHECK over new columns is planned, the off-host copy takes a storage class, and the upgrade test seeds a company schema and a second tenant

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | — |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0299, ADR-0301, ADR-0363, ADR-0523, ADR-0533, ADR-0581, ADR-0588, ADR-0596 |

## Context

ADR-0596 left four questions open.

1. **The reconciler would not add ADR-0581's SAML CHECKs to a populated table.** ADR-0581 added
   eight columns to `meta.tenant_saml_providers` and two table-level CHECKs over them. On a database
   that already held provider rows, `crossengin apply` added the columns and reported each CHECK as
   unreconciled, so an operator had to run SQL by hand. ADR-0363 plans a new CHECK on a populated
   table only when Postgres proves the live constraints imply it, or when the table is empty. Neither
   holds here. The probe that tells the planner which columns a CHECK references runs against the
   table as it is, so a CHECK over a column the plan has not added yet does not parse (`42703`) and
   nothing is known about it. ADR-0596's upgrade test found the gap, because it was the first run to
   put a row in that table, and listed both CHECKs in `deploy/migration-upgrade-allowed.txt`.
2. **The off-host copy had no storage class.** Every copy went to the bucket's default class, so a
   deployment that wanted a cheaper class for dumps it only reads in an emergency had no way to ask.
3. **The upgrade test covered `--store pg`'s tables only.** On `--store pg-columns` a company's
   records also sit in entity tables in `public` and, for a company sold an industry pack (ADR-0523),
   in that company's own schema `t_<hex>`. The test seeded one tenant, so it could not see a
   migration that moved a row from one company to another.
4. **The streamed multipart upload had never been run against a real provider.** ADR-0596 tested it
   against a local stand-in only.

## Decision

**A new table-level CHECK over nothing but columns the same plan adds is planned on a populated
table, guarded.** `planSchemaReconciliation` gains a third sufficient gate beside "the live
constraints imply it" and "the table is empty": Postgres says every column the CHECK references is
one this plan adds. When the step runs, those columns hold only the default or NULL that their
`ADD COLUMN` wrote, because the live schema had no such columns for any write to set. So the step's
existing violation-count guard (`emitAddTableConstraintIfUnviolated`) decides the whole question: it
counts the rows that break the CHECK and refuses with the count if there are any. No write the live
schema allowed can be refused by the new rule, because no such write could name these columns.
Like the empty-table gate, it is refused for a session whose count is confined by row security.

The planner learns which columns a CHECK references from Postgres, not from the expression's text.
`columnsReferencedAfterAdding` (`packages/kernel-pg/src/expression-render.ts`) copies the table into
a session-private temp table (`CREATE TEMP TABLE … (LIKE …)`), adds the columns the plan is about to
add, attaches the CHECK `NOT VALID`, and reads back its `conkey`, the column set from the parser that
will store the real constraint. Each answer is the column list or null. Null means the columns are not
known: the copy failed, a column type was not safe to interpolate, or the expression did not parse
against the copy. A null answer plans nothing. The transaction is always rolled back and takes only
`ACCESS SHARE` on the real table.

The gate applies only to a new CHECK, never to a changed one. A column the plan refuses to add (a
`NOT NULL` column with no default on a populated table) is not in the plan's added set, so a CHECK
over it is still reported.

**`BACKUP_S3_STORAGE_CLASS` names the class for each off-host copy.** `offsite.sh` sends it as
`x-amz-storage-class` on the request that creates the object: the single `PUT`, or
`CreateMultipartUpload` for a streamed copy. It is never sent on `UploadPart`. The script refuses
only values it can state a rule for, and exits 2 for them:

- a value that is not the S3 header's shape (`^[A-Z][A-Z0-9_]{0,63}$`);
- `GLACIER` and `DEEP_ARCHIVE`, because a `GET` of an archived object fails until it is restored,
  and the script reads every copy back to compare digests. The message names `GLACIER_IR` and
  `STANDARD_IA` instead.

Every other value is passed through, because each provider has its own list. After the copy, if the
provider reports a different class, the script warns and does not fail.

**The upgrade test seeds `--store pg-columns`' tables and a second tenant.** Before the seed,
`deploy/ci-migration-upgrade.sh` runs the base tree's own column-store code to create the boot pack's
entity tables in `public` (`MIGRATION_COLUMN_PACK`, default `erp-core`) and a company schema for the
second tenant (`MIGRATION_COMPANY_PACK`, default `erp-pharma`). The generic seed
(`deploy/migration-upgrade-seed.mjs`) now walks three kinds of schema (`meta`, `public` and
`t_<32 hex>`) and runs twice: once for the first tenant over `meta` and `public`, and once for a
second tenant over every table that carries a `tenant_id` plus that tenant's own company schema.
After this tree's `apply`, this tree's column-store code migrates both schemas. The comparison keeps
its whole-table digests and adds a digest per tenant, so a row moved from one tenant to another fails
by name. `MIGRATION_SKIP_COLUMN_STORE=1` leaves the stage out.

The column-store code runs through a small driver, `deploy/migration-upgrade-columns.mjs`, rather
than `operate-server column-schema`. The driver resolves the pack over every built pack in the tree
and calls `ColumnMappedEntityStore.ensureSchema()` as the owner, as `runColumnSchema` does. This
needs three more packages in each tree's build (the column store and the two packs) instead of the
43 more the serving binary needs. Without it, the job would not fit CI's 10-minute fast budget. The
current tree's run fails if it leaves any unique index unbuilt.

**`crossengin-offsite-verify` checks a provider by hand.** The new script
`deploy/postgres/backup/verify-remote.sh` is installed in the backup image under that name. It
uploads a single-request copy, a one-part copy and a multipart copy, each both plain and
age-encrypted (with a key it creates and discards). It fetches each one, checks it byte for byte
(decrypting the encrypted ones), and removes it. Everything is written under a fresh
`verify-<time>-<random>/` sub-prefix, and the script removes only keys it wrote. `--dry-run` checks
the configuration and touches nothing; `--both-checksums` repeats the run with the other checksum
mode. Exit status is 0 when every case passes, 1 when one fails, and 2 for a usage error.
`offsite.sh` gains a `remove <key>` subcommand for it, limited to the keys it is allowed to prune.

## Alternatives considered

- **Leave ADR-0581's CHECKs as documented manual SQL**
  - **Pros:** No change to the planner.
  - **Cons:** Every deployment upgrading from before ADR-0581 would carry standing manual SQL for a
    rule that cannot narrow anything, and the next table CHECK added beside its columns would add more.
  - **Why not:** The guard can decide the question, so asking an operator to do it is cost without a
    reason.

- **Read the referenced columns out of the CHECK's text**
  - **Pros:** No temp table and no second transaction.
  - **Cons:** It means writing a SQL parser, which ADR-0292 refused. Text matching misses a quoted
    identifier or a function argument, and can find a word that is not a column.
  - **Why not:** Postgres already answers this question exactly, through `conkey`. The same trick is
    how `renderExpressions` names a column CHECK (ADR-0330).

- **Plan any new table CHECK on a populated table, relying on the guard alone**
  - **Pros:** Simpler.
  - **Cons:** For a CHECK over existing columns, a guard count of zero says nothing about whether the
    rule narrows what writes may do. That is exactly the case ADR-0363 corrected.
  - **Why not:** The argument here holds only for columns no existing write could set.

- **Run `operate-server column-schema` in the upgrade test**
  - **Pros:** It is the exact one-shot the compose runs, with nothing to mirror.
  - **Cons:** The serving binary's closure is 81 packages against the CLI's 38. Measured locally,
    the build went from 59 s to 106 s per tree. Scaled by ADR-0588's ratio between CI and local
    builds, the job came to about 880 s, past the 600 s fast budget the CI rules enforce.
  - **Why not:** The driver adds 7.4 s per tree locally and keeps the job inside the budget. Its cost
    is a second spelling of a few lines of `runColumnSchema` (see open questions).

- **Pick a storage-class allow-list per provider**
  - **Pros:** Catches a typo before the first upload.
  - **Cons:** Each provider has its own list, and the lists change. A stale allow-list refuses a value
    the provider accepts.
  - **Why not:** The provider refuses an unknown class on the first upload. The script refuses only
    the two values whose rule it can state, which no provider list can make safe.

## Consequences

- **Positive:** An upgrade straight from a version before ADR-0581 needs no SAML SQL. The upgrade
  test now covers the column store, a company schema and cross-tenant movement. Operators can choose
  a cheaper storage class and can check their provider with one command.
- **Negative:** The planner has a third gate whose soundness depends on an argument (no existing
  write can set a column that does not exist) and not only on a proof. The upgrade test's driver
  mirrors part of `runColumnSchema`, and it drifts if that changes. The CI job figure rose from 521 s
  to 580 s, with less headroom under the 600 s budget.
- **Neutral:** `deploy/migration-upgrade-allowed.txt` is empty again. A deployment that already ran
  `migrate` with a version between ADR-0581 and this one still owes the SQL, because its columns
  exist and the CHECKs are no longer new-over-new. `deploy/README.md` keeps the SQL for it.
- **Reversibility:** Easy. Removing the gate returns the reconciler to reporting. The storage-class
  variable is optional, and the upgrade test's new stage can be turned off with
  `MIGRATION_SKIP_COLUMN_STORE=1`.

## Implementation notes

**Reconciler** (`packages/kernel-pg/src/reconcile.ts`). `ReconciliationProbe.addedCheckColumns` is
required and keyed by `wideningProofKey(table, "table_constraint", name)`. `askAddedCheckColumns`
asks only for tables gaining columns, and adds every declared column the live table lacks, including
one the plan will refuse. `planTableConstraints` then compares the answer against the columns the
plan really adds. `decideCheckPlan` checks the new gate after the implication and empty-table gates.
Column-level CHECKs pass `false`, because a column CHECK on an added column rides along on its
`ADD COLUMN`.

**Backup** (`deploy/postgres/backup/offsite.sh`, `verify-remote.sh`, `Dockerfile`). The compose
forwards `BACKUP_S3_STORAGE_CLASS` to the backup service, `.env.example` carries it commented out,
and `deployment-defaults.test.ts` fences the forwarding and the header.

**Upgrade test** (`deploy/ci-migration-upgrade.sh`, `migration-upgrade-seed.mjs`,
`migration-upgrade-columns.mjs`). The seed's foreign-key handling learned two things about the column
store. A composite `(tenant_id, x_id)` key is nullable through its non-tenant column (`MATCH SIMPLE`).
A parent row of another tenant is no parent for a composite tenant key. The second tenant is created
if the base seed did not make one. `packages/testing/src/strategy/ci.ts` records the job at 580 s:
521 s, plus 28 s per tree for the three packages (7.4 s locally scaled by ADR-0588's ratio), plus 3 s
for the database half.

**Tests.**

- `kernel-pg`: 961 passed, with 10 new reconciler cases and 4 new probe cases.
- `testing`: 840 passed.
- `architect-cli`: 352 passed.
- `operate-server`'s `deployment-defaults.test.ts`: 184 passed.
- Typecheck is clean for all four packages.

**Verified live** on PG 16, on a cluster under `/var/tmp`, port 57009:

- **SAML CHECKs.** The catalog was applied, then two tenants and two SAML provider rows were inserted.
  Dropping both CHECKs and the eight ADR-0581 columns reproduced a database from before ADR-0581.
  The previous binary's plan reported both CHECKs as `constraint_needs_validation`. The new plan was
  9 `add_column` steps and 2 guarded `add_table_constraint` steps; it executed 11 statements with 0
  failures, the re-plan was empty, and both rows remained.
- **Controls** on a populated scratch table:
  - a CHECK over a new column whose default breaks it was planned guarded, and the guard refused
    with "5 row(s) violate";
  - a CHECK over a new column the default satisfies was planned and applied;
  - a CHECK naming an existing column was reported.
- **Upgrade test.** `ci-migration-upgrade.sh` was run locally with the base tree equal to this tree,
  so it was a self-upgrade and no real migration ran. It passed in 39 s:
  - the first tenant filled 239 of 240 tables;
  - the second tenant filled 289 of 291, including 84 tables in its company schema;
  - 323 of 325 tables were snapshotted, 205 of them holding two tenants' rows.
- **Seed mutation controls.**
  - Moving one audit row between tenants failed with named per-tenant findings.
  - Deleting a company-schema row and editing a vendor name each failed.
  - Adding columns with defaults passed.
- **Backup**, against a local S3 stand-in that checks signing, `Content-MD5`, chunked bodies and the
  storage-class header:
  - `verify-remote.sh` passed all 12 cases with `STANDARD_IA` and `--both-checksums`, and left the
    bucket empty;
  - `GLACIER`, `DEEP_ARCHIVE`, `standard_ia` and `STANDARD IA` were each refused with exit 2;
  - a `GLACIER_IR` copy read back with that class;
  - a stand-in that rejects `STANDARD_IA` failed 6 cases with exit 1;
  - `remove` refused a foreign key.

**Not verified:**

- any real provider (AWS S3, Cloudflare R2, Oracle Object Storage, Backblaze B2). `deploy/README.md`'s
  per-provider notes come from the providers' documentation;
- the backup image build and the compose tmpfs;
- an upgrade from a real older base. The pre-ADR-0581 database was reproduced by dropping columns;
- the 580 s CI figure, which is an estimate from local measurements.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The guard's refusal says "the declaration is a narrowing", which is wrong for the new gate: there a refusal means the added columns' defaults break the CHECK, a catalog defect. Give the guard a message per gate. | CrossEngin engineering | 2027-03-31 |
| `deploy/migration-upgrade-columns.mjs` mirrors `runColumnSchema` and `loadBuiltinPack`; nothing compares them. A text fence, or a smaller entry point both share. | CrossEngin engineering | 2027-03-31 |
| Re-measure the upgrade job in CI and correct the 580 s figure. | CrossEngin engineering | 2027-01-31 |
| The seed still skips `meta.scim_group_children` (its `not_self` CHECK cannot be met by a generated row) and the company schema's `controlled_drug_approval`. | CrossEngin engineering | 2027-03-31 |
| A provider reporting a different storage class only warns. Should it fail the copy? | CrossEngin engineering | 2027-03-31 |
| Run `crossengin-offsite-verify` against AWS S3, R2, Oracle and B2 and record the results in `deploy/README.md`. | CrossEngin engineering | 2027-01-31 |

## References

- ADR-0596, which left these four questions open; ADR-0588, the upgrade test and the off-host copy.
- ADR-0363, the widening gate; ADR-0299, the empty-table gate; ADR-0581, the SAML columns and CHECKs.
- ADR-0523 and ADR-0533, the industry pack and the pharmaceutical pack used for the company schema.
- PostgreSQL documentation: `pg_constraint.conkey`, `ALTER TABLE … ADD CONSTRAINT … NOT VALID`.
- Amazon S3 API: `x-amz-storage-class`, `CreateMultipartUpload`, storage classes.
