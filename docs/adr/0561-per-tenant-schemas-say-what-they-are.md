# ADR-0561: Per-tenant schemas say what they are, and the deploy notes say what the compose does

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-19 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0314, ADR-0397, ADR-0409, ADR-0458, ADR-0491, ADR-0547, ADR-0557 |

## Context

Four open questions from ADR-0547 and ADR-0557 concern the per-tenant `t_<hex>` schemas that
`--store pg-columns` creates for a tenant's own design (ADR-0314) or a company's industry pack
(ADR-0523), created as a narrow owner role (ADR-0491). Each was measured before anything was changed.

**1. What a tenant's design gets when nobody may create its schema (ADR-0547 Q1).** Three sentences
said such a tenant was *"refused to the JSONB fallback"*: the `[tenant-schema]` boot line when
`TENANT_SCHEMA_OWNER` is unset, the same line when the owner is configured but not usable, and the
comments in `tenant-schema-owner.ts` and `tenant-schema-apply.ts` (ADR-0491 says it too). The
registry's fallback arm exists only for a *refused application* — a schema change the API declines
to make, answered and remembered. A refused privilege is not that: `CREATE SCHEMA` (or `SET LOCAL ROLE`)
runs inside `applyTenantManifestSchema`'s transaction and **throws**, out of `ensureServing` and out of
the gateway build.

Measured on PG 16 as the confined `crossengin_app` role, `--store pg-columns --per-tenant-manifests`,
one tenant with an activated design, in three configurations:

| Configuration | Boot line said | Request answered | Log said |
|---|---|---|---|
| No owner, role holds no `CREATE` | design "cannot be applied" | **503 `unknown`** | *"nothing about their manifest was established"*, `permission denied for database` |
| `TENANT_SCHEMA_OWNER` names a role that does not exist | *"served from the JSONB fallback"* | **503 `unknown`** | same, `role "role_absent" does not exist` (`22023`) |
| Owner exists, settable, no `CREATE` | *"served from the JSONB fallback"* | **503 `unknown`** | same, `permission denied for database` |

So the boot line was false in two of three cases, the 503 named no cause, and the log line was false
too: the manifest had parsed and validated (the failure is in the build, after both gates). Worse,
`unknown` is never memoised, so every request re-ran the extensions check and a failing DDL
transaction — two requests, two log lines.

**2. Leftover schemas (ADR-0557 Q1).** Before ADR-0557 a refused pack assignment committed the
company's schema first, leaving a schema of empty tables nothing removes. The README carried a query
for an operator to run; nothing said at boot that one was there.

**3. The deletion probe's `futureSchemaCreator` condition (ADR-0547 Q3).** It was
`options.perTenantManifests || options.tenantErasureRoutes`. `--industry-packs` sets
`perTenantManifests` in `cli.ts`, so packs were covered — but the condition read as if they were not.
Measuring it found a real gap: the condition never asked the **store**. On `--store pg`, which creates
no per-tenant schema (designs and packs are served from `meta.operate_entity_records`), the boot line
`[deletion] … it can drop no per-tenant schema: they are created by crossengin_app, which it neither is
nor inherits …` was printed, measured live with `--deletion-runner-ms` and `DELETION_PGUSER`. It
describes schemas that deployment never creates.

**4. The upgrade notes (ADR-0547 Q4).** The premise is **wrong**: the notes for ADR-0505, ADR-0522 and
ADR-0528 (and ADR-0466, ADR-0467, ADR-0529) already say the compose's `column-schema` step does the
work on every `up`, and keep the by-hand command only for a deployment that still edits `--store` in
the command. `git log -S "nothing to run by hand"` puts the rewrite in ADR-0557's commit (`d3de09f0`),
after ADR-0547 recorded the question. Nothing to change there.

## Decision

1. **A refused privilege on a tenant's own schema is a named, remembered 503.** `ensureTenantServing`
   (`apps/operate-server/src/tenant-schema-privilege.ts`) wraps `registry.ensureServing` and turns a
   refused privilege into `TenantSchemaPrivilegeRefused`, with one of three reasons decided from the
   SQLSTATE: `42501` with no owner is `tenant_schema_owner_unset`, `42501` with an owner is
   `privilege_missing`, and `22023` is `owner_role_absent` **only** when the message is exactly
   `role "<the configured owner>" does not exist` (`22023` is Postgres's generic invalid-parameter
   code, so nothing broader may claim it). Anything else is rethrown untouched and stays `unknown`.
   The gateway cache classifies it `tenant_schema_privilege_refused`, **permanent** in ADR-0397's
   sense: identified, a fact about the deployment, remembered for the cache's refusal window (60 s),
   which is what picks up a fixed grant without a restart. A source failure or an unidentified throw
   is still `unknown` and still unremembered. The log line now says the manifest is valid and names
   the cause and the remedy.
2. **Every sentence that described it says what happens.** The `[tenant-schema]` boot line names the
   503 in each configuration; when the serving role holds `CREATE` (an owner-run session) it says that
   the role owns the tables and is not confined by row-level security on them; when the privilege
   could not be read it warns and names both outcomes rather than reporting info. The comments in
   `tenant-schema-owner.ts`, `tenant-schema-apply.ts` and `activation-check.ts` are corrected, and
   `deploy/README.md`'s *The database roles* says what a design gets.
3. **A boot line names leftover schemas, read-only.** `surveyLeftoverTenantSchemas`
   (`tenant-schema-leftovers.ts`) lists `t_<32 hex>` schemas and calls one a leftover when its tenant
   has no active or lapsed pack, no active design, and every table holds no row of that tenant's. The
   two catalog reads run under `app.platform_manifest_activation` (ADR-0409's read grant, which both
   tables admit); without it a confined role reads **0 rows** from `meta.tenant_industry_packs` with no
   error (measured: 0 without the grant, 1 with it), so every assigned company would read as a
   leftover. The emptiness check runs under each tenant's own context for the same reason. It never
   drops anything, never throws (a refused catalog read is a warning), reads at most 50 candidate
   schemas table by table and counts the rest, and is said either way: `N per-tenant schema(s), none a
   leftover` or `K of N … are leftovers — … (names) … DROP SCHEMA … as the database owner`.
4. **The deletion probe asks the structural question only where schemas are created.**
   `createsTenantSchemasAfterBoot` is `store === "pg-columns" && (perTenantManifests || industryPacks)`,
   naming packs explicitly. `--tenant-erasure-routes` no longer passes the serving connection: erasing
   creates no schema, and the existing ones are already covered by the probe's snapshot of
   undroppable schemas.

## Alternatives considered

- **Answer a refused privilege as a refused application, so the tenant really is served from the
  JSONB fallback** — the behaviour the old sentences described.
  - **Pros:** no new refusal kind; the sentences would become true.
  - **Cons:** ADR-0314 accepts the fallback for a design whose schema change the API declines, where
    the tenant's rows have nowhere else to be. Here the remedy is a grant an operator can make in a
    minute, and serving the design from another table meanwhile puts the tenant's first records where
    the later schema will not look — ADR-0314's "their data is in a different place than they think",
    caused by a configuration fault.
  - **Why not:** a named 503 is the honest answer for a fault the operator must fix, and the 503 was
    already what happened.
- **Keep the throw `unknown`, and only reword the messages.**
  - **Why not:** `unknown` is unremembered, so every request re-ran a failing DDL transaction, and the
  503 body named no cause. The cause is identifiable by SQLSTATE, which is exactly when ADR-0397 says
  to name it.
- **Two refusal kinds (owner unset / privilege missing) in the 503 body.**
  - **Why not:** the client's action is the same; the remedy is the operator's and lives in the log
    line, where all three reasons are distinguished.
- **Count rows for leftovers with an unscoped `count(*)`, or with `reltuples`.**
  - **Why not:** an unscoped count as a confined role sees no rows anywhere (every table would read
    empty), and `reltuples` is an estimate; a claim that a schema is empty must not rest on either.
- **Keep `--tenant-erasure-routes` in the deletion-probe condition.**
  - **Why not:** it was measured to produce the same false clause on `--store pg`; erasure creates no
    schema.

## Consequences

- **Positive:** a tenant whose schema cannot be created gets `503 tenant_schema_privilege_refused`,
  logged once a minute with the remedy, instead of an unnamed 503 and a failing transaction per
  request. An operator sees leftover schemas at boot. The `[deletion]` line stops describing schemas
  `--store pg` never creates.
- **Negative:** a fixed grant takes up to a minute to be noticed (the refusal window), where the
  unremembered `unknown` retried on the next request. A change to `TENANT_SCHEMA_OWNER` needs a
  restart either way.
- **Neutral:** one more boot line on `--store pg-columns --per-tenant-manifests`; one more refusal kind,
  which the activation check cannot raise (it does not provision) but carries a sentence for.
- **Reversibility:** all four changes are local and reversible; nothing is stored differently.

## Implementation notes

- New: `apps/operate-server/src/tenant-schema-privilege.ts` and `tenant-schema-leftovers.ts`, each with
  tests. `createsTenantSchemasAfterBoot` is in `deletion-owner-connection.ts`.
- `apps/operate-server/src/node.ts` (shared file, three small edits): the gateway build calls
  `ensureTenantServing`; the leftover line is printed after the `[tenant-schema]` owner line; the
  deletion probe uses `createsTenantSchemasAfterBoot(options)`. Plus two imports.
- `tenant-gateway-cache.ts` gains the kind in all three total maps; `activation-check.ts` in its two.
  Its comment said "Two of the seven" refusal kinds cannot arise from the check; with this kind there
  are ten sentences, and three (all store-raised) cannot arise.
- `index.ts` is unchanged: neither new module needs exporting from the package.
- Mutation-checked: dropping the activation grant from the leftover survey makes an assigned company a
  leftover (1 test fails); reading tables without the tenant's context calls a schema with rows a
  leftover (1 fails); removing the error-name mapping makes the refusal `unknown` (1 fails); dropping
  the store test from `createsTenantSchemasAfterBoot` fails its test.

### Verified live

PG 16.15, a throwaway cluster in compose order (`extensions` as the pure-SQL `uuid_generate_v7`,
`crossengin apply`, `app-role.sql`, `column-schema` as the owner, `eraser-role.sql`), the API as
`crossengin_app`.

- **Item 1, before and after**, owner role not provisioned (`app-role.sql` run with the store unset),
  `--store pg-columns --per-tenant-manifests`: before, 503 `unknown` in all three configurations in the
  table above, one log line per request. After, 503 `tenant_schema_privilege_refused` in all three,
  **one** log line for three requests, naming the cause and the remedy; the boot line names the 503.
  Then, with the owner existing and settable but without `CREATE`, granting `CREATE` while the API ran:
  503 at once (remembered), **200** 62 s later with no restart, and the tenant's schema applied.
- **Item 2**, owner provisioned (`crossengin_tenant_schemas`), four `t_<hex>` schemas: tenant A with an
  active design (schema applied), company B assigned `erp-pharma` with no records (empty tables),
  C a deliberately created schema of two empty tables with no assignment or design, D an unassigned
  schema whose one table holds D's row. The boot line read `1 of 4 per-tenant schema(s) are leftovers
  — … (t_3333…)`: C alone, not the assigned-but-empty B, not A, not D. On a database with none it read
  `0 per-tenant schema(s), none a leftover`.
- **Item 3**, `--store pg --per-tenant-manifests --deletion-runner-ms` with `DELETION_PGUSER`: before,
  the `[deletion]` line said *"it can drop no per-tenant schema: they are created by crossengin_app"*;
  after, the clause is absent. Control: on `--store pg-columns` with the owner set to a role the
  eraser does not inherit, the clause still appears.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A refused privilege after an earlier successful application in the same process (a grant revoked later) is now a 503, although a coherent retained pair exists; should `ensureTenantServing` serve the retained pair, as a refused application does? | CrossEngin engineering | 2027-03-31 |
| The industry-pack path classifies only `42501` (`privilegeRefusedOr`); an owner role that does not exist (`22023`) reaches an assignment unclassified. Not measured here. Should it reuse `tenantSchemaPrivilegeReason`? | CrossEngin engineering | 2027-03-31 |
| ADR-0491 still says an activated manifest was "refused to the JSONB fallback"; it is a historical record and is not edited — this ADR is the correction. | CrossEngin engineering | 2027-03-31 |
| The leftover survey runs only with `--per-tenant-manifests` on `--store pg-columns`; a deployment that turned both off keeps its schemas and is told nothing. | CrossEngin engineering | 2027-03-31 |
| Not run under a real `docker compose up`: the cluster was assembled by hand in compose order. | CrossEngin engineering | 2027-03-31 |

## References

- ADR-0314 (a tenant's own schema), ADR-0397 (named refusals and what is remembered), ADR-0409
  (`app.platform_manifest_activation`), ADR-0458 (the deletion probe), ADR-0491 (the per-tenant schema
  owner), ADR-0547 (its open questions 1, 3 and 4), ADR-0557 (its open question 1).
