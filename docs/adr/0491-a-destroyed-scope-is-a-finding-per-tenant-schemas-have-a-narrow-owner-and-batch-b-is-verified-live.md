# ADR-0491: A destroyed scope is a finding, per-tenant schemas have a narrow owner, and batch B is verified live

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0481 (verify-chain reads the deployment's memory; open questions 5 and 6), ADR-0477 (deletion preflight; the `schema_not_droppable` open question), ADR-0483 (replay default selection), ADR-0399 (witness memory), ADR-0407 (read order), ADR-0400 (DELETE fences), ADR-0314 (per-tenant schemas), ADR-0440 (the confined app cannot create a schema), ADR-0453 / ADR-0458 (the deletion role), ADR-0363 (check reconciliation), ADR-0406 (tenant statuses a sweep covers) |

## Context

Three residuals of batch B (ADR-0477 – ADR-0484), re-measured against the tree before design.

**1. The hourly integrity pass discards a destroyed scope (ADR-0481 Q5, Q6).** ADR-0481 made
`verify-chain` read a *count* of stored verdicts, so an empty chain beside a non-zero count reads
`HISTORY CONTRADICTED`. The hourly pass did not use it: `isEmptyScope` discards a report whose verdict
is `verified` over an empty chain unless `witnessMemoryShowsHistory`, and that reads only the
*baseline* (`latestBaseline`, filtered `verdict = 'verified'`). A tenant-context session can `UPDATE`
that table's `verdict` column (its isolation arm is `ALL`-scope), so flipping every verdict row to
`compromised` empties the baseline, and a scope whose chain and anchors are then destroyed is
`skipped_empty`: no row, no finding, no page. Q6 is the partial form: the count says nothing when the
chain is not empty, so cutting entries and flipping the baseline was invisible to both surfaces.

**2. The deletion role cannot drop a per-tenant schema (ADR-0477's open question).** Measured on PG 16
as the shipped roles, with `--store pg-columns` and `--per-tenant-manifests`:

| Arm | Result |
|---|---|
| app role applies a tenant manifest, no extra grant | `42501 permission denied for database crossengin` — no tenant schema can be created at all, so every activated manifest is served from the JSONB fallback (ADR-0440's open item) |
| app role granted `CREATE ON DATABASE` by hand | applied; schema `t_<hex>` **and** its table owned by `crossengin_app` |
| eraser vs that schema | `pg_has_role('crossengin_eraser', 'crossengin_app', 'USAGE') = f`, so `DROP SCHEMA` is refused; the only route is membership in the app role, i.e. `UPDATE` on every `meta` table beside `BYPASSRLS` |

So the owner of a per-tenant schema was either nobody (it could not be created) or the app role, and
the eraser's grant set could not reach it without becoming broad.

**3. Batch B's shared edits had never run against a live database**: the deletion preflight at both
`deleteTenantAtomically` call sites, `operate-server replay`'s default selection, and the new CHECKs
on `meta.gdpr_deletion_requests`, `meta.incidents.postmortem_id` and `meta.audit_integrity_verdicts`.

## Decision

### 1. The hourly pass reads every stored verdict's binding to the chain

**Rule: a verdict row this deployment stored commits to chain content; a chain that no longer holds
that content was cut, whatever the projection columns now say.** `record()` appends the verdict's own
chain entry (payload `integrityVerdictPayload`) and only then stores the row with
`payload_sha256 = sha256(canonicalStoredReport(report))`, which equals the entry's `payloadSha256`
(the parity is pinned by a test). So each row carries two digests — the recorded one and one
recomputed from its `report` — and both must be carried by some entry of the scope's chain.

- `PostgresIntegrityVerdictStore.chainClaims(scope)` reads `verdict_id, payload_sha256, report` for
  the whole scope (no `LIMIT`: a row outside a window is a row the census never sees) through
  `readRowsWithUnreadable`, so a row the contract refuses is kept as an all-null claim rather than
  dropped or thrown.
- `stored-verdict-census.ts` compares them. Six outcomes over three grades: `absent_from_chain`
  **disproves**; `census_unreadable` and `unbound_rows` (a row whose recomputed digest is missing or
  differs from the recorded one) are **unproven**; `not_recorded`, `unverifiable_here` (a bounded
  pass, whose chain starts above genesis) and `consistent` carry no claim.
- `stored_verdict_absent_from_chain` is a new `COMPROMISE_CAUSES` member, appended last, so the total
  maps forced its predicate, its escalation payload key (`storedVerdicts`) and both fixtures.
- It ignores the projection columns (`verdict`, `verified_at`, the anchor), so the flip that empties
  the baseline does not touch it. Rows the flip *did* make unreadable would land in `unbound_rows`.

`isEmptyScope` needs no change: it asks `integrityVerdictFor`, which is now `compromised` for the
destroyed scope. `verify-chain` uses the same census in place of ADR-0481's count, which makes that
command's partial-cut case a finding too.

**Read order (ADR-0407).** The census is a claim side: each row names an entry the chain must
contain. It is read right after the prior verdict, before the audit rows and the chain, and a test
pins that ordering.

### 2. Per-tenant schemas are owned by a narrow NOLOGIN role

**Rule: the role that owns the per-tenant schemas owns nothing else, the app may become it for one
transaction and inherits nothing from it, and the deletion role inherits it and cannot become it.**

- `TENANT_SCHEMA_OWNER` (opt-in; the shipped name is `crossengin_tenant_schemas`) is read by the API
  and passed to the `app-role` and `eraser-role` steps.
- `app-role.sql` creates the role `NOLOGIN` and marks it. It re-asserts `NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE` and grants `CREATE ON DATABASE` and `USAGE` on `public`. It grants the role
  to the app `WITH INHERIT FALSE, SET TRUE` on PG 16; on older versions it uses a plain grant and makes
  the app `NOINHERIT`. It moves any `t_<hex>` schema the app owns, with its tables, to the new role,
  and re-grants the app `USAGE` and DML on every such schema.
- Before touching anything, `app-role.sql` refuses: a name that is not a role name, the app or owner
  role, a role this step did not create, and a role that has gained a membership or a table in
  `meta`/`public`.
- `applyTenantManifestSchema(…, {ownerRole})` issues `SET LOCAL ROLE` first in its one transaction,
  then grants the serving role (`SESSION_USER`) `USAGE` and DML on the schema after the DDL. The name
  is quoted before the extensions are touched, so an unsafe name throws having issued nothing.
  `TenantColumnStoreRegistry.schemaOwnerRole` carries the role, and the boot line reads it back.
- `eraser-role.sql` grants the eraser membership in that role `WITH INHERIT TRUE, SET FALSE`, inside
  the transaction that recomputes every grant.
- The eraser's membership refusal now exempts a membership in a *marked, still-narrow* tenant-schema
  owner, and refuses every other membership as before. A membership the variable no longer pairs is
  revoked on the next `up`, so unsetting the variable is not a dead end.
- `probeDeletionConnection` takes `tenantSchemaOwner`. When that role is still narrow (asked of
  Postgres: `NOLOGIN`, no super, no bypass, a member of nothing, owning nothing outside the per-tenant
  schemas and their `pg_toast`), it drops the membership from the breadth list. It asks the
  future-schema question about that role rather than the serving role.
- The `[tenant-schema]` boot line says which role owns the schemas, and whether the API can `SET ROLE`
  to it and that role holds `CREATE`.
- The preflight's `schema_not_droppable` detail names the remedy.

What this does to the app role's isolation is stated rather than implied: the app no longer owns the
tenant tables, so row-level security now confines its **ordinary** statements there (measured: 1 row
with the tenant's context, 0 without). A session that issues `SET ROLE` is their owner, which is the
reach the app had when it owned the schemas outright, and the boot line says so.

### 3. Defects the live run found

- **`replay --all-tenants` exited 1 on a deployment with no active tenant.** The sweep enumerated
  `active` tenants only (`PostgresTenantSource`'s cron default). With every tenant retired it reported
  `access_reviews [unscoped]: NOT READ — no scope in this sweep can serve this subsystem` and exited 1
  on a clean database. A retired tenant's projections were also never examined.
- The fix enumerates every status (`REPLAY_TENANT_STATUSES`, derived from `TENANT_STATUSES`). It asks
  "unreached" of the coverage *kinds* the sweep visited (`unreachableInSweep`), so a tenant loop over
  zero tenants is a complete read of nothing rather than a gap.
- A `[replay] --all-tenants: N tenant(s) of any status` line says how many tenants were read.

## Alternatives refused

- **A count comparison for the hourly pass, as `verify-chain` had.** It cannot see a partial cut, and
  the census subsumes it: an empty chain beside any stored row reads `absent_from_chain` for every row.
- **`storedReportMismatches` as the census's row check.** It compares projection columns against the
  report, so the verdict flip itself would make every row unreadable. That is the wrong cause, and it
  would hand the tamperer a way to make rows read as merely corrupt.
- **A SQL anti-join against `meta.forensic_chain_entries`.** It would read the chain a second time at
  a different moment, against the read-order rule, and cannot recompute the report digest.
- **Granting the eraser membership in the app role**, ADR-0477's literal remedy. Measured breadth:
  `UPDATE` on every `meta` table with `BYPASSRLS`, which is exactly what ADR-0458's refusals exist to
  prevent.
- **Granting the app `CREATE ON DATABASE` and letting it own the schemas.** That is the measured
  status quo of arm 2 above. The eraser still could not drop them without the app's breadth.
- **`FORCE ROW LEVEL SECURITY` on the tenant tables**, so that the owner is confined too. It would
  close the `SET ROLE` reach, but the planner's confinement guards (ADR-0363) refuse a type change on
  a confined table and would have to be re-measured on this path. Recorded as an open question.
- **Membership `WITH INHERIT FALSE, SET TRUE` for the eraser** and a `SET LOCAL ROLE` in the pipeline.
  This avoids inheriting `CREATE` but needs a code change in the pipeline's drop. Inheriting reaches
  the same objects, and the cost is named below.

## Verified live

PG 16.15 at 127.0.0.1:55437. The catalog was applied by the owner (994/994). `app-role.sql`
(`crossengin_app`), `eraser-role.sql` (`crossengin_eraser`, `superuser=f bypassrls=t`, SELECT 101 /
DELETE 97 meta, DELETE 0 retained, UPDATE 0, INSERT 3 of 3) and `operate-server column-schema --pack
erp-core --grant-to crossengin_app` were run as the owner. The API ran from `dist` as
`crossengin_app` on `--store pg-columns --per-tenant-manifests`, with deletions as
`crossengin_eraser`.

**Item 2: the narrow owner.**

| Arm | Measurement |
|---|---|
| `app-role.sql` with the variable, over a pre-existing app-owned `t_1111…` schema | schema, table and both indexes moved to `crossengin_tenant_schemas`; role `NOLOGIN`, not super, no bypass; app membership `inherit=f set=t`; the role holds CREATE on the database and the app does not |
| `eraser-role.sql` with the variable, then again | `memberships=1 … drops per-tenant schemas through crossengin_tenant_schemas`; eraser membership `inherit=t set=f`; the re-run is idempotent |
| Control: the owner widened with `LOGIN` | refused `eraser-role: crossengin_eraser is a member of crossengin_tenant_schemas …`, exit 3; restored |
| Control: the owner made owner of `meta.plans` | the same refusal |
| Variable unset | the membership is revoked (`no role (TENANT_SCHEMA_OWNER unset)`); setting it again re-grants |
| App applies a tenant manifest **without** the owner (control) | `42501 permission denied for database crossengin` |
| App applies it **with** the owner | applied, schema and table owned by `crossengin_tenant_schemas`; a second application is clean |
| App on the new tenant table | `row_security_active = t`; inside the tenant's context 1 row, outside it 0 |
| Dropping the schema | the app gets `must be owner of schema`; the eraser `DROP SCHEMA … CASCADE` succeeds (rolled back); the eraser's `SET ROLE crossengin_tenant_schemas` gets `permission denied to set role` |
| Boot lines | `[tenant-schema] … created as and owned by crossengin_tenant_schemas, which this session may SET ROLE to and inherits nothing from` and `[deletion] … crossengin_eraser … a dedicated role … can complete` |
| Boot without the API variable but with the membership in place | `[deletion]` warns `broader than the erasure needs: a member of crossengin_tenant_schemas`, and `[tenant-schema]` names the variable |

**Item 3a: the deletion preflight at both call sites.** Tenants A and B each had a per-tenant schema
owned by the narrow role, and a verified request inserted by the owner (verifier distinct from the
executing api-key principal).

| Call site | Without the eraser's membership | With it |
|---|---|---|
| Synchronous `POST /v1/platform/tenants/A/delete` | 409 `deletion_refused`, `preflight/schema_not_droppable`, `retryable: true`, request `verified` with `last_attempt_refusal = preflight/schema_not_droppable`, `release_count 1`, tenant `pending_deletion`, both rows still in `t_aaaa….note`, no tombstone | 200 `deleted: true`, `erased.rowCount 2`, request `completed`, tenant `deleted`, schema gone, tombstone `tenant_deletion` v4 |
| Runner `--deletion-runner-ms 2000` | `dreq_live0491runB → refused_retryable — released for retry: preflight/schema_not_droppable`, backoff set, schema intact | after `retry_not_before` elapsed: `→ completed tomb_a008…`, tenant `deleted`, schema gone |

**Item 1: the destroyed scope.** Three passes (`--checkpoints --integrity-proof`) gave A and B three
`verified` rows each. As `crossengin_app`, with the tenant's context set, `UPDATE … SET
verdict='compromised'` changed 3 rows per tenant. A `DELETE` in the same transaction was refused
`permission denied`, which is the control showing that the fence holds. As the owner, A's whole chain
and checkpoints were deleted, and B's entries from sequence 2 up.

| Surface | Result |
|---|---|
| `verify-chain --tenant A` (empty chain) | `stored verdicts: HISTORY DESTROYED — 3 of 3 …`, `verdict: HISTORY CONTRADICTED`, exit 1 |
| `verify-chain --tenant B` (partial cut, chain non-empty: Q6) | the same, exit 1 |
| hourly pass | `scope=A verdict=compromised` and `scope=B verdict=compromised`, each `stored verdicts: HISTORY DESTROYED — 3 of 3` |
| second pass over B | still `compromised`: its own new row is bound, the three old ones are not |
| control: A's verdict rows, chain **and** audit rows all deleted by the owner | no line and no row (`skipped_empty`); that is the bound, see Q1 |

Note that the `chain verification … — OK` header on `verify-chain` reports the fold alone. The
decision is the `verdict:` line and the exit code.

**Item 3b: `replay`'s default selection.**

| Invocation | Result |
|---|---|
| `--platform`, as the app | default `dr, slo, gateway`; it names `access_reviews` and `incidents` (scope cannot serve them) and `workflow` (no runner); exit 0 |
| `--tenant B`, as the app | `dr, slo, access_reviews, gateway`; exit 0 |
| `--all-tenants`, as the owner, **before the fix** | `access_reviews [unscoped]: NOT READ`, exit 1 on a clean database whose only tenants were deleted |
| `--all-tenants`, **after** | `2 tenant(s) of any status`, every section complete, exit 0 |

**Item 3c: the new CHECKs.**

On the fresh bootstrap above, all thirteen `gdpr_deletion_requests_*_check` constraints,
`incidents_postmortem_id_check` and both verdict instant ranges are present.

A pre-batch database was built in a second database on the same cluster. The current catalog was
applied, and exactly the 16 constraints batch B added were dropped. The catalog diff
`27a531b..c1ad64e` is those 16 CHECKs and nothing else.

A populated request row and one with `deferral_reason = ''` were then inserted. `crossengin apply
--plan` reported:

- **3 statements**, `add_column_check [guarded]`: `incidents.postmortem_id` and both verdict columns,
  all on empty tables.
- **13 left alone**: 12 `constraint_widening_unproven` with the `BEGIN`/`ALTER`/`COMMIT` triple, and
  `deferral_reason` as `constraint_violated_by_existing_rows` with the violator query alone.

`apply --confirm` executed 3 and failed 0, and the re-plan reported the same 13. Pasting one triple
by hand took it to 12. So the CHECKs are standing manual SQL on an upgraded deployment, as ADR-0363
describes.

**Mutation checks.**

| Mutation | Result |
|---|---|
| census never passed to the comparison | 2 tests fail |
| the lifecycle not wiring the census | survived at first; a text fence was added, then 1 fails |
| the comparison ignoring the report digest | 2 fail |
| the probe not exempting the narrow owner | 2 fail |
| the probe exempting it without asking narrowness | 1 fails |
| `applyTenantManifestSchema` not setting the role | 2 fail |

## Open questions

1. **An owner-level `DELETE` of the verdict rows defeats the census.** This is measured above. The
   table is fenced against a tenant's `DELETE` (ADR-0400), so the census holds against the tenant and
   not against the catalog owner, who can also delete the chain and the audit rows. Closing it needs
   evidence outside this database (an external anchor), which is ADR-0375's open end.
2. **The census reads every verdict row of a scope on every pass, parsing each report.** Hourly, that
   is about 8,760 rows per scope per year, unbounded. It was not measured at scale. A bounded pass
   reads them and answers `unverifiable_here`, so the read is wasted there. A stored report digest
   column (written by `record()`) would make it one indexed read.
3. **`FORCE ROW LEVEL SECURITY` on the tenant tables** would confine even a session that has `SET
   ROLE`d to the owner. It needs ADR-0363's guards re-measured on the per-tenant path.
4. **The eraser inherits the owner's `CREATE ON DATABASE`** (measured: it can `CREATE SCHEMA`). Using a
   `SET`-only membership and a `SET LOCAL ROLE` around the drop would remove that, at the cost of a
   pipeline change.
5. **Renaming `TENANT_SCHEMA_OWNER`** leaves the old marked role owning the existing schemas and the
   new one owning none. There is no automatic transfer between two owners.
6. **The schema pattern in the role scripts is `^t_[0-9a-f]{32}$`**, the default prefix. A deployment
   with a custom prefix is not migrated by `app-role.sql`.
7. **`replay --all-tenants` with zero tenants** reads nothing for a tenant-only subsystem, and says so
   in its line count. Rows written under a tenant id with no `meta.tenants` row are not visited.
   They are reachable as the owner only by an unscoped read, which those subsystems refuse.
8. **The new boot line and the ownership change were verified by applying the manifest directly as
   the app role.** The full activation route through the per-tenant gateway was not driven over HTTP;
   that path is covered by the registry's unit tests.
