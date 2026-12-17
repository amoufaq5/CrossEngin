# ADR-0523: An industry pack is sold to one company on a shared server

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0314 (per-tenant manifests), ADR-0338 (at-rest PHI), ADR-0365 (membership fence), ADR-0368 (lineage), ADR-0409 (activation grant), ADR-0470 (activation check), ADR-0491 (tenant schema owner), ADR-0501 (agents), H-28 (design review lineage) |

## Context

The owner decided that the vertical packs (retail, grocery, healthcare, construction, education,
government) are **add-ons to ERP Core sold per company**, on one shared server. Until now a pack was
a deployment decision: `--pack erp-retail` served retail to every company on the server, and the only
per-company mechanism was a company's own AI design (ADR-0314), whose lineage was fixed to the
deployment's own manifest (ADR-0368's `TENANT_PARENT_POLICY`). So the server could sell exactly one
pack, to everyone.

Measured before designing, on an `erp-core` deployment, from the resolved packs:

| pack | adds entities | redefines (column plan differs from core) | adds roles |
|---|---|---|---|
| retail | Product, Store, OrderLine | **SalesOrder** (`order_number`/`store_id`/`channel` vs `so_number`/`account_id`) | 4 |
| grocery | + Supplier, PerishableLot | **SalesOrder** | 6 |
| construction | Subcontractor | **WorkOrder, Project** | 3 |
| healthcare | 3 | none | 4 |
| government | 3 | none | 4 |
| education | 3 | none | 4 |

Resolved manifests carry no `meta.extends` (it is stripped by resolution), so a pack's ancestry is
read from the unresolved builders (`builtinPackAncestry`): grocery's is retail then core.

## Decision

**A company is assigned at most one pack, in a durable per-company record, and is served the
resolved pack as its manifest.** Five pieces.

### 1. The record, the routes and the billing seam

`meta.tenant_industry_packs` (153rd table): one row per company, `pack`, `status`
(`active` / `lapsed` / `removed`), `source` (`operator` / `billing`), `changed_by`, `reason`,
`revision`, with `(source = 'operator') = (changed_by IS NOT NULL)` as a table CHECK, tenant isolation
plus a `SELECT` arm on ADR-0409's `app.platform_manifest_activation` grant so the watermark poller can
read every company's row. It is the company's own row and the Article 17 erasure deletes it; the record
of who changed it is the audit row, which is retained.

`buildIndustryPackService` (`industry-pack-service.ts`) is **the billing seam**:
`assign(tenantId, pack, {source, personId, reason})` and `remove(tenantId, actor)`, returning a
discriminated result (`changed` / `unchanged` / `refused` with a code from `INDUSTRY_PACK_REFUSALS`).
Every change is recorded in `meta.audit_log` (`platform.industry_pack_changed`, tenant scope) **before**
it is written, and is refused `503 audit_unavailable` when it cannot be. The write takes a row lock and
compares the revision it read (`409 concurrent_change`), so two writers cannot both win.

Five routes, under `--industry-packs`: `GET /v1/platform/industry-packs`,
`GET|PUT /v1/platform/tenants/{id}/industry-pack`, `POST …/industry-pack/remove` (platform-admin grant;
the two writes need a credential naming a person), and `GET /v1/admin/industry-pack` (the company's own
pack under `--admin-role`, without the operator's id).

### 2. What may be sold, and what is refused

The catalog is **derived**, not configured: a pack is sellable iff its ancestry contains the
deployment's slug. On `erp-core` that is all six; on `erp-retail` only grocery. Assignment is refused:

- **`industry_pack_replaces_held_records` (409)** while the company holds records in an entity the pack
  redefines, naming the entity and count. Serving retail's `SalesOrder` to a company holding core
  `SalesOrder` rows would change what those rows mean; a migration that maps one shape to the other is
  a domain decision, not a storage one.
- **`active_design_extends_other_parent` (409)** while the company's active design extends a different
  parent.
- **`industry_pack_not_assignable` (422)** for a pack the deployment cannot serve — see section 4.

### 3. Removal never destroys data

`decideRemoval`: with no records in the pack's own entities and no active design extending it, the pack
is **detached** (`removed`) and the company is served the deployment's manifest. Otherwise it **lapses**
(`lapsed`): the pack is still served, records stay readable, and every write to an entity the pack
contributed is refused `409 industry_pack_lapsed` by `applyLapsedPackGate` (a total map over route
actions). Assigning the pack again reactivates it. Removal itself is never refused — billing must always
be able to stop selling — so the honest answer to "the company holds data" is read-only, not a refusal.

### 4. Storage, measured on both stores

- **`--store pg`**: every manifest's records share `meta.operate_entity_records` keyed by
  `(tenant_id, entity, record_id)`, so **nothing moves**. A pack company's gateway gets its own
  `PostgresEntityStore` built from the **catalog's** pack manifest (keyed by alias, never by a
  company's design) so the pack's unique and reference declarations are enforced (ADR-0423).
- **`--store pg-columns`**: the deployment's manifest lives in the shared `public` schema and a
  per-tenant manifest in the company's own `t_<hex>` schema (ADR-0314). Serving a pack from the shared
  schema is impossible (the tables there are core's), and leaving the company's core records behind
  would strand them. So **the company's records move with the assignment**: `relocateTenantRecords`
  copies and deletes in the same transaction as the assignment row, in reverse erasure order, with
  `set_null` references inserted NULL and filled afterwards, and refuses (`409
  industry_pack_records_not_relocatable`) when a table whose shape differs between the two sides holds
  rows. Detach moves them back. A row a stale replica wrote to the old location is swept across when that
  company's gateway is next built.
- **PHI.** Healthcare declares 10 `phi`/`regulated` fields and government 1, and the deployment's
  manifest decision (ADR-0338) applies to a pack too. **Found live**: on `pg-columns` with no
  `COLUMN_ENCRYPTION_SECRET`, assigning government was an unclassified **500**
  (`ColumnEncryptionUnavailable`); and on `pg` it would have stored `Citizen.national_id` in the clear.
  `buildIndustryPackCatalog` takes a `cannotServe` predicate built from `decidePhiStorage`, so such a pack
  is listed *cannot be sold here* at boot with the remedy and refused `422 industry_pack_not_assignable`.
  And because an `erp-core` deployment's own manifest declares no PHI, `resolveStore` used to build no
  column key even with the secret set; with `--industry-packs` on `pg-columns` the key is now **kept for
  the packs**, so government is sellable there and `national_id` is ciphertext in the company's schema.

### 5. Every per-company consumer reads the effective manifest

`buildTenantServingResolver` is the one answer to *what is this company served* (its design, else its
pack, else the deployment's manifest) and *what may its design extend* (its pack, else the deployment):

- **gateway cache**: compiles the pack (or the design over the pack); a pack this deployment no longer
  sells is refused `industry_pack_unservable` (a new permanent refusal kind);
- **lineage**: `TENANT_PARENT_POLICY` is widened to "the company's pack, else the deployment's manifest",
  never an arbitrary pack;
- **activation check** and **designer**: the lineage and the parent named to the Architect (with its
  entity names) are per company;
- **design review diff**: `DiffLineage.forTenant` diffs against the company's pack;
- **role directory / membership fence** (ADR-0365): reads the effective manifest, so `cashier` is
  declared in a retail company and warned `not_declared` in a core one;
- **agent management** (ADR-0501): role checks against the served manifest;
- **UI schema and OpenAPI**: per company already, because each is served by the company's compiled
  server;
- **cache invalidation across replicas**: the activation watermark poller reads a combined source, the
  designs' watermark plus `pack:status:revision` per company.

The console's tenant page shows the company's pack and assigns or removes it behind a confirmation that
names what the company gains, what it redefines, and both removal outcomes; the company's Settings page
shows its own pack, read-only.

## Verified live

PG 16 on port 55480, API as the confined `crossengin_app` with `TENANT_SCHEMA_OWNER`, an `erp-core`
deployment with `--industry-packs --ai-design`, **two server processes** with `--manifest-refresh-ms
1000`, on both stores. Identical results on both:

- A assigned retail (200, one audit row written first); assigning again `already_assigned`; B holding a
  core `SalesOrder` refused `409 industry_pack_replaces_held_records {SalesOrder: 1}`.
- A's `store_manager` lists and creates `Product` (201); A's `erp_admin` gets 403 (retail grants it no
  Product operation, which is the pack's own permission); B gets **404** on `/v1/products`; A's existing
  `Account` and B's `SalesOrder` still read back; `/v1/meta/schema` lists `Product` for A and not B.
- **Replica 2**: `/v1/products` for A was 404 before the assignment and 200 (with the product) 2.5 s
  after it was made on replica 1.
- Membership fence: granting `cashier` in A raises no warning; in B it warns `not_declared`.
- Designs: one extending `operate-erp/healthcare` refused `422 activation_unservable` ("this deployment
  permits extending only 'operate-erp/retail'"); one extending retail activated and served its own
  entity beside the pack's.
- Removal: C given education with nothing held → `detached`, `/v1/students` 404 afterwards; A with a
  Product and a design extending retail → `retained_read_only {Product: 1}`, reads 200, a Product write
  `409 industry_pack_lapsed`, a core write 201; reassigning → `reactivated` and writes again.
- **pg-columns relocation**: A's account moved to `t_a…` on assignment (`moved: account 1`); C's two
  accounts moved to `t_c…`, a write from replica 2 landed there (3), and detach moved all three back to
  `public` with replica 2 serving them from there 2.5 s later.
- PHI: with no secret, healthcare and government were listed *cannot be sold here* on both stores and an
  assignment refused 422; with the secret on `pg-columns`, government was assigned to B (its account and
  sales order relocated), a `gov_admin` created a `Citizen`, and `national_id` reads back to that role
  while the stored bytes begin `c30d04` and do not contain the value.

A defect was found live and fixed: the tenant routes' UUID segment pattern was anchored (`^…$`), and
`InMemoryRouteRegistry` splices a pattern mid-regex, so every tenant route answered 404 "no route" while
the handler tests passed. A test now resolves every route through the registry the gateway uses
(mutation-checked: re-anchoring fails it).

## Consequences

- The shipped compose passes `--industry-packs`. On its `--store pg`, healthcare and government are not
  sellable until the operator chooses `--allow-plaintext-phi` or the column store with a secret.
- `--industry-packs` requires a Postgres store and `--platform-admin`, and implies per-tenant manifests.
- `deploy/README.md` gains *Industry packs per company*.

## Open questions

1. **Jobs and the job survey read the deployment's manifest.** A retail company's
   `erp-retail-low-stock-reminder` is never enqueued (the per-tenant boot line says so), and on
   `pg-columns` a core job writing for a pack company writes through the boot gateway into the shared
   schema, where the row waits for the next gateway build's straggler sweep.
2. **The starter-chart route** writes through the boot gateway too, so on `pg-columns` a pack company's
   accounts land in the shared schema until the sweep moves them.
3. **`409 industry_pack_lapsed`** is not declared in the API description (only 403/503 are declarable).
4. **One pack per company.** Two packs that each extend core would need a merged manifest, which
   `meta.extends` cannot express.
5. **Removal and design races.** A design activated between a removal's read and its write is not seen
   by that removal; the next removal sees it.
6. **Detach window on `pg-columns`.** Between a detach and a stale replica's reload, that replica writes
   into the company's own schema; the sweep recovers on the next build of *that* replica's gateway only.
7. **Associations** (`many_to_many`) are not covered by the lapsed gate; no pack declares one.
8. **A design company on `--store pg`** keeps the boot document store's integrity indexes; only a pack
   company gets the pack's.
9. **The console** was checked by `tsc`, unit tests and `next build`, not in a browser.
