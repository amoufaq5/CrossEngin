# ADR-0540: A tenant's own design is held to its unique fields on the document store

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0314 (per-tenant manifests), ADR-0360 (unique on the column store; caller-supplied keys), ADR-0423 (unique and references on the document store; open question 1), ADR-0424 (the confined role cannot build an index), ADR-0472 (the per-tenant survey's document-store gap), ADR-0523 (industry packs), ADR-0534 (sellable packs' unique indexes, and the withheld ones) |

## Context

On `--store pg` — the shipped default — every company's records live in one JSONB table,
`meta.operate_entity_records`. ADR-0423 enforces a declared `unique` field there with one partial
expression index per (entity, field, scope), and ADR-0424 made the API a non-owner, so the indexes
are built by the owner's one-shot `document-indexes` from the **deployment's** manifest; ADR-0534
added the packs this deployment sells. A tenant's **own** activated design (ADR-0314, designed by the
Architect and approved) is compiled at runtime, and on `--store pg` its gateway was handed the
deployment's boot store, whose integrity plan is the deployment's manifest. So a unique field the
tenant authored had no index and no check: measured live as `crossengin_app`, two creates of one
`Patron.card_number` in a tenant-designed entity answered **201, 201**, and a third sequential one
201 again. The same design on `--store pg-columns` answers 409, because its own schema carries the
index. ADR-0423 recorded this as its first open question; ADR-0472's per-tenant survey reported it
as `unindexedUnique`. The same boot store also checked none of the references a tenant's own
entities declare.

## Decision

**A store serving a tenant's own design — or an industry pack, or a design over one — is built from
the manifest actually served, and enforces by lock-and-check every declared unique field that no
index on the shared table covers.** No DDL, so it works as the confined role and from the moment the
design is activated.

- `planDocumentIntegrity(…, {uniqueByLock: {indexed}})` puts every declaration whose derived index
  name is not in `indexed` into `plan.lockedUnique`. `indexed` is the set of unique indexes the boot
  **read back** as present and valid (deployment's and sellable packs'), never the planned set, so a
  missing owner index is covered by the lock instead of trusted.
- `enforceLockedUnique` runs inside the write's own transaction, **after** the row is written:
  read the key's `document ->> 'f'` texts from the written row (the index's own expression, so the
  JSON string `"5"` and the number `5` collide exactly as they would under the index), take
  `pg_advisory_xact_lock(hashtext('operate_entity_unique'), hashtext(<tenant, entity, field, scope,
  values>))` in sorted order, then — as a **separate statement**, so its snapshot is taken after the
  lock is granted — ask whether another row of this tenant's entity carries the key. A hit throws
  `UniqueViolation(entity, field)`, the error a `23505` from an index becomes, so the handler's
  **409 `unique_violation`** body and ADR-0360's caller-supplied-key rule (409 for a value the caller
  sent, the fixed 500 for an allocator collision on a sequence-defaulted field) apply unchanged.
- A key with a NULL part is not checked (the index's `NULLS DISTINCT`). An update re-checks only a
  declaration whose key it changed, so a record holding a duplicate written before the declaration
  existed can still be edited — `checkReferences`' rule for a pre-existing dangling id.
- `attributeIndexes`: the shared indexes cover every company's rows of their entity, so a tenant whose
  design dropped a uniqueness the deployment indexes is still refused; the per-tenant store maps that
  index's `23505` to a 409 naming the field rather than an unattributable 500.
- `node.ts`: `documentStoreFor(served)` is the per-gateway store on `--store pg` and the JSONB fallback
  on `--store pg-columns`, built with `enforceReferences: !--allow-dangling-references`, so the
  tenant's own references are checked too. The per-pack cache (`packDocumentStore`) is deleted: a
  store per compiled gateway is a plan and a connection, and the gateway cache memoises it.
- The per-tenant survey's `DocumentStoreGap` becomes `{uniqueByLock, overEnforced}`. Its old members
  (`unindexedUnique`, `uncheckedReferences`) can no longer have a member and are deleted rather than
  relaxed; the finding is now the other direction — a shared index refusing a duplicate in a field
  this tenant does not declare unique (or declares in another scope), whose remedy is the operator's.
  The context takes `documentUniqueIndexes` (required, `[]` is the claim) in place of
  `packUniqueIndexes`. The `[unique]` pack lines say a not-yet-built or withheld pack field is held
  per company by the lock meanwhile.

### Why the lock closes the race

A check-then-insert under READ COMMITTED is racy: measured on PG 16 with two sessions interleaved by
`pg_sleep`, each saw `0` other rows and both committed. With the lock taken before the check, the
second session blocked until the first committed and then saw `1`. Postgres makes a commit visible
before it releases the transaction's locks, so whoever holds the key's lock next always sees the
previous holder's row; and of a simultaneous pair, the winner checks while the loser's row is still
uncommitted, so the loser — who waited — is the one refused.

## Alternatives considered

- **A per-tenant partial index built by an owner-side worker** (`WHERE tenant_id = '<uuid>' AND
  entity = 'E'`). Exact and index-fast, but the guarantee arrives only when an owner process runs
  after the activation — until then a design is served unenforced, which is today's defect with a
  delay — and it costs one index per (tenant, field), growing the catalog and every write's index
  maintenance on the shared table with the tenant count. It also needs a new owner-run surface that
  watches activations.
- **A shared index per tenant-declared field** (ADR-0534's shape). Wrong across tenants: the index
  covers every company's rows of the entity, so it would refuse another company a duplicate its own
  manifest permits (ADR-0534's withheld case, now for every tenant design).
- **Refuse activating a design whose unique fields no index covers.** Unservable on `--store pg`, the
  shipped default, for every design that declares one — a refusal with no remedy the tenant can take.
- **Check without the lock.** Measured racy above.

## Consequences

- On `--store pg` a tenant's own unique fields are enforced from activation, per tenant, as the
  confined role; another tenant with the same value is unaffected (the check carries
  `tenant_id = $1` beside RLS).
- **Cost**: one key read, one lock and one check per changed unique key per write. The check has no
  index (an expression index per tenant field is exactly the DDL this avoids), so it scans the
  tenant's rows of that entity: measured at 100,000 rows the check is a 26 ms sequential scan, and a
  create's p50 went from 14.6 ms (empty entity) to 33.2 ms. A declaration an index covers pays
  nothing.
- **Weaker than an index in three stated ways.** It does not detect duplicates already in the table
  at activation (it prevents new ones). A write concurrent with a delete or a rename that frees the
  same value is refused 409 rather than waiting (the freeing row is still visible); a retry succeeds.
  And two units of work writing the same two keys in opposite order across separate writes can
  deadlock (`40P01`, a 500); within one write the locks are sorted.
- References declared by a tenant's own entities are now checked on `--store pg` and on the
  `pg-columns` fallback (422 `reference_not_found` for a dangling one), which a working deployment
  could not do before.

## Implementation notes

Verified live on PG 16 in compose order — `migrate` (1030 statements), `app-role`, `document-indexes`
as the owner (60 of 60) — with the API as `crossengin_app` (`row-level security: confined on all
123 policied tables`) on `--store pg --per-tenant-manifests`, two tenants each with an activated
design extending `erp-core` and adding `Patron {card_number unique, branch, locker unique within
branch}`:

- Pre-fix control (the compiled `node.js` mutated back to the boot store): 2 concurrent creates of one
  value → **201, 201**, a third → 201.
- Fixed: 2 concurrent → **one 201, one 409** `unique_violation` naming `card_number`; 10 concurrent →
  **1 × 201, 9 × 409**; tenant B with the same value → 201 each time.
- Editing one of the three legacy duplicates without touching its key → 200; moving another record's
  key onto a taken value → 409, onto a free one → 200; scoped `locker` (north, north, south, null,
  null) → 201, 409, 201, 201, 201.
- The interleaved two-session race above, without and with the lock.

Tests: `operate-runtime-pg` 987 (9 new, the fake now serves the key read, the lock and the check),
`operate-server` 7,688 (survey rewritten; three text fences in `node.test.ts` on the per-tenant
store's wiring), `packages/testing` 837. `--store pg-columns`' fallback path was not booted live.

## Open questions

1. Duplicates already present when a design is activated are neither refused nor reported; a
   one-statement count per declaration at activation would say so (the activation check of
   ADR-0470 is the place).
2. The check is a scan of the tenant's entity rows; a declared lookup index (ADR-0444) on the field
   would make it an index probe, but those too are built from the deployment's manifest.
3. `indexed` is the boot's read-back; an index dropped after boot is still trusted until restart —
   the same staleness the `[unique]` boot line already has.
4. The deployment's boot store still relies on its indexes alone, so on a deployment whose owner never
   ran `document-indexes` a tenant with **no** design is unenforced while one with a design is held by
   the lock. Giving the boot store `uniqueByLock` too would close it at the same cost.

## References

`packages/operate-runtime-pg/src/document-integrity.ts` (`enforceLockedUnique`,
`UNIQUE_KEY_LOCK_SQL`), `entity-ops.ts`, `entity-store.ts`;
`apps/operate-server/src/node.ts` (`documentStoreFor`), `tenant-manifest-survey.ts`,
`pack-document-indexes.ts`.

## For CLAUDE.md

**A tenant's own design is held to its unique fields on `--store pg` (ADR-0540).** A per-tenant
gateway's document store is built from the manifest it serves (a design, a pack, or a design over
one; also the `pg-columns` JSONB fallback), and every declared unique field no live index on the
shared table covers is enforced by lock-and-check in the write's transaction:
`pg_advisory_xact_lock(hashtext('operate_entity_unique'), …)` on the key, then a separate-statement
check, so READ COMMITTED cannot admit both of a concurrent pair (measured: 10 concurrent → 1 × 201,
9 × 409; another tenant's same value 201). The 409 is the index path's `UniqueViolation`. It needs no
DDL and works as the confined role from activation; the cost is a scan of the tenant's entity rows
per changed key (26 ms at 100k rows), it does not detect duplicates present at activation, and a
value freed by a concurrent delete is refused rather than awaited. The tenant's own references are
checked on that store too. The per-tenant survey's document-store finding is now a shared index
over-enforcing the tenant's design (`overEnforced`); `unindexedUnique`/`uncheckedReferences` are gone.
