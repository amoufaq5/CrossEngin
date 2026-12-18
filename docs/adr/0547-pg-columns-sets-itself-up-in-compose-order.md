# ADR-0547: `--store pg-columns` sets itself up in compose order

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0440, ADR-0458, ADR-0474, ADR-0491, ADR-0523 |

## Context

The last batch's live check (ADR-0535 – ADR-0545) needed two manual steps on `--store pg-columns`, and
without them assigning an industry pack answered an unclassified 500. Both were reproduced on a fresh
PG 16 cluster in compose order before anything was changed, with the API as the confined
`crossengin_app`, `--industry-packs` on, `DELETION_PGUSER=crossengin_eraser`, and `column-schema` run
by hand after the role steps, as `deploy/README.md` said to:

1. **The deletion role held no grant on the entity tables.** `eraser-role.sql` derives its grants on
   the boot schema's entity tables from the catalog (the `<table>_tenant_isolation` policy the column
   emitter writes). It ran before `column-schema` had created those tables, so it granted on none:
   measured `DELETE` on **0 of 54** `public` tables, every Article 17 deletion on that store then
   refused `table_privilege_missing` until `eraser-role` was run again.
2. **No role could create a company's own schema.** On `--store pg-columns` a company with a pack is
   served from its own `t_<hex>` schema (ADR-0523). The confined app role holds no `CREATE` on the
   database, and with `TENANT_SCHEMA_OWNER` unset (ADR-0491 made it opt-in) nobody else did.
   `applyTenantManifestSchema` runs `CREATE SCHEMA` inside a transaction it does not catch, so the
   `42501` escaped `ensureServing`, then `columnIndustryPackStorage.prepare`, then the service's
   `guarded` (which classifies only its own error types), and the route answered
   `500 internal-server-error` with `[5xx] … handler_threw: permission denied for database crossengin`.
   The README said this case answered `503 industry_pack_storage_unavailable`; it did not.

Underneath both is that **the compose did not express the store at all**: `--store pg` was a literal
in the `api` command, an operator switching edited that line by hand, and none of the one-shot steps
knew which store the API would serve. So nothing could put `column-schema` in the right place, and
nothing could tell the role steps that a per-tenant schema owner was needed.

## Decision

1. **The store is one variable, `OPERATE_STORE`** (default `pg`), read by four services: the `api`
   command (`--store ${OPERATE_STORE:-pg}`), a new `column-schema` one-shot, `app-role` and
   `eraser-role` (`CROSSENGIN_STORE`). `.env.example` carries it commented; the README tells an
   operator never to edit `--store` in the command.
2. **`column-schema` is a compose step**, run as the owner on every `up` after `app-role` (it grants
   that role) and **before `eraser-role`** (whose grants it makes possible). The `api` and the AI
   overlay's `api` wait on it. It takes `--store`; on `pg` or `memory` it prints that there is nothing
   to apply and exits 0, so the stack has one shape. A mistyped store is a usage error naming
   `OPERATE_STORE`.
3. **On `--store pg-columns` an unset `TENANT_SCHEMA_OWNER` means `crossengin_tenant_schemas`.** Both
   role scripts apply the default, so `app-role` provisions the narrow owner and `eraser-role` joins
   it. On `--store pg` unset still means none: that store creates no per-tenant schema, and the role
   would only give the app a `SET ROLE` to something holding `CREATE` on the database. `eraser-role`
   does not default when the API connects as the owner, because `app-role` provisions nothing then and
   the eraser would refuse the role as unprovisioned.
4. **The API adopts that role only after asking Postgres** (`adoptProvisionedTenantSchemaOwner`):
   with the variable unset on `pg-columns` it uses `crossengin_tenant_schemas` when the role exists
   *and* carries `app-role`'s `crossengin:tenant-schema-owner` marker. The binary does not default the
   name blindly, because an owner-run deployment with no such role would otherwise turn a schema it
   can create today into a refused `SET ROLE`. The `[tenant-schema]` boot line says it was adopted.
5. **A missing owner is a named refusal and a warning, not a 500.** With no owner and a serving role
   that holds no `CREATE`, the boot line warns and names the variable. `prepare` turns a `42501` from
   `ensureServing` into `IndustryPackStoragePrivilegeRefused`, and the service classifies any `42501`
   around the whole change (counts, prepare, relocation, the assignment row): `503
   tenant_schema_owner_unset` when no owner is configured, otherwise `503
   industry_pack_storage_not_permitted`. The body names the remedy and no object; the redacted cause
   (`describeFaultError`, ADR-0474, plus the privilege message, which names an object and never a
   value) is logged as `[industry-pack] <request id> <code>: <cause>`. Both codes are declared on the
   two write routes and have English and Arabic console entries.
6. **`--store pg` warns when the database holds the other store's tables**, because an upgrade that
   kept a hand-edited `--store pg-columns` out of the new compose file would otherwise flip back to
   `pg` and answer 200 with every record missing.

## Alternatives considered

- **Have `eraser-role.sql` grant on `public` by default privileges.**
  - **Pros:** no ordering needed; a table created later is covered.
  - **Cons:** grants on every future table in `public`, including tables that are not ours; the
    script dropped default privileges deliberately (ADR-0458) so that the absence of a grant is the
    only fence a `BYPASSRLS` role has.
  - **Why not:** ordering is the honest fix. The grants stay derived from what exists.
- **Default `TENANT_SCHEMA_OWNER` to the shipped name on every store.**
  - **Pros:** one compose default, no store variable in the role scripts.
  - **Cons:** on `--store pg` it gives the confined app a `SET ROLE` to a role holding `CREATE` on the
    database, for a capability that store never uses.
  - **Why not:** a privilege the store never uses is not granted.
- **Default the name in the binary when the store is `pg-columns`.**
  - **Why not:** an owner-run `pg-columns` deployment outside the compose has no such role and would
    start failing `SET ROLE`; adopting only a marked role keeps it working.
- **Keep `column-schema` manual and document the re-run of `eraser-role`.**
  - **Why not:** that is the state that needed two manual steps; the compose could not do better only
    because it did not know the store.

## Consequences

- **Positive:** a fresh `pg-columns` stack and an upgrade both end with the right tables, grants and
  owner after `docker compose up`, with no manual step. The pack-assignment 500 is gone.
- **Negative:** `--store pg-columns` deployments that edited the command by hand must move to
  `OPERATE_STORE`; until they do, the new compose serves `pg` (the boot warning says so). Every `up`
  runs one more one-shot container (a no-op on `pg`).
- **Neutral:** `@crossengin/operate-runtime` now exports `describeFaultError`.
- **Reversibility:** revert the compose and scripts; the role and grants created remain and are
  harmless.

## Implementation notes

- `apps/operate-server/src/cli.ts`: `column-schema --store`, `columnSchemaSkipReason`;
  `bin/operate-server.ts` prints the skip and exits 0 before connecting.
- `tenant-schema-owner.ts`: `TENANT_SCHEMA_OWNER_MARKER`, `adoptProvisionedTenantSchemaOwner`,
  `servingRoleCreatesSchemas`, and a third argument to `formatTenantSchemaOwner`.
- `industry-pack-storage.ts` / `industry-pack-service.ts` / `industry-packs.ts` /
  `industry-pack-routes.ts`: the privilege refusal, its two codes and the request-id log line.
- `deploy/docker-compose.yml`, `docker-compose.ai.yml`, `postgres/roles/app-role.sql`,
  `postgres/roles/eraser-role.sql`, `.env.example`, `README.md`, `ORACLE.md`; fenced in
  `deployment-defaults.test.ts` ("--store pg-columns sets itself up in compose order").

**Verified live** on PG 16 at port 55622, compose order simulated step by step (no Docker daemon in
this environment), API as `crossengin_app` with the shipped compose's full command:

- Before: `eraser-role` then `column-schema` by hand left the eraser `DELETE` on 0 of 54 entity
  tables; assigning `erp-pharma` answered `500` (`permission denied for database crossengin`).
- **Upgrade** of that same cluster with the new order and `OPERATE_STORE=pg-columns`: `app-role`
  provisioned `crossengin_tenant_schemas`; `column-schema` applied and granted 55 statements;
  `eraser-role` reported `DELETE on 54 boot-schema tables … drops per-tenant schemas through
  crossengin_tenant_schemas`; the API adopted the owner; the company that had failed was assigned
  `erp-pharma` (200), two more were assigned `erp-retail` and `erp-pharma`; all three `t_<hex>`
  schemas are owned by `crossengin_tenant_schemas`; a pharma company's account write landed in its own
  schema (1 row there, 0 in `public`).
- **Fresh** cluster, new order, no manual step: same lines; `erp-pharma` and `erp-retail` assigned
  (200); a company holding a shared-table record was assigned `erp-pharma` and its row moved
  (`movedRows 1`, `public.account` 0, own schema 1).
- **Misconfigured** (the role's marker removed, so nothing is adopted): boot warns naming
  `tenant_schema_owner_unset` and the variable; the assignment answers
  `503 tenant_schema_owner_unset`, and the log reads `[industry-pack] req_… tenant_schema_owner_unset:
  error sqlstate=42501 (permission denied for database crossengin)`. With `INSERT, UPDATE` on
  `meta.tenant_industry_packs` revoked from the app: `503 industry_pack_storage_not_permitted`, logged
  `(permission denied for table tenant_industry_packs)`; re-granting and retrying assigned it.
- **`--store pg` unchanged**: fresh cluster with `OPERATE_STORE` unset — `column-schema` printed the
  no-op, no owner role, eraser 0 boot-schema grants, no `[store]` or `[tenant-schema]` line, packs
  assigned (200). The API on `--store pg` against the pg-columns cluster printed the `[store]` warning
  naming 54 tables.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The pre-existing unset-owner boot line, and ADR-0491, say a tenant's activated design is "refused to the JSONB fallback". With `CREATE SCHEMA` inside `applyTenantManifestSchema`'s transaction the `42501` throws out of `ensureServing`, which the gateway cache classifies `unknown` (a 503) rather than a fallback. Not measured here; the new warning avoids the claim. | maintainers | 2027-01-31 |
| `prepare` runs outside the assignment's transaction, so a refused assignment can leave an empty, owned `t_<hex>` schema behind (measured once). Harmless and reused, but not cleaned up. | maintainers | 2027-01-31 |
| The deletion probe's `futureSchemaCreator` is passed for `--per-tenant-manifests` or `--tenant-erasure-routes`; `--industry-packs` sets the former, so it is covered, but the condition reads as if packs were not considered. | maintainers | 2027-01-31 |
| The upgrade notes for ADR-0505, ADR-0522 and ADR-0528 still say "run `column-schema` once"; the ADR-0466 note now says the compose does it, but the later notes were not each rewritten. | maintainers | 2027-01-31 |
| Not verified with a real `docker compose up`: no Docker daemon was available. `docker compose config` resolved the new services and variables on both compose files. | maintainers | 2027-01-31 |

## References

- ADR-0440 (`column-schema` as the owner), ADR-0458 (the eraser role), ADR-0474 (fixed-body
  refusals log their cause), ADR-0491 (per-tenant schema owner), ADR-0523 (industry packs per company).

## Addendum: the merge (2026-12-18)

Verified again after the six-slice merge, on a fresh cluster in the full compose order (`extensions`,
`migrate`, `app-role`, `column-schema`, `eraser-role`, `document-indexes`) with `OPERATE_STORE=pg-columns`
and `TENANT_SCHEMA_OWNER` unset: `app-role` provisioned `crossengin_tenant_schemas` with its marker,
`column-schema` granted 55 statements, `eraser-role` reported DELETE on 54 boot-schema tables through
that owner, and the API (as `crossengin_app`, the shipped compose's full command) adopted it.
`erp-pharma` was then assigned to three companies and `erp-retail` to a fourth with no manual step,
each `t_<hex>` schema owned by `crossengin_tenant_schemas`. The pharma slice (ADR-0549) added two
`--read-state-role` lines and this slice changed `--store`; the merged compose carries both, and
`deployment-defaults.test.ts` holds both pins. Still not run under a real `docker compose up`.
