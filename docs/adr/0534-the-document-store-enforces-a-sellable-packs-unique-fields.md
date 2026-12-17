# ADR-0534: The document store enforces a sellable pack's unique fields

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0360 (`unique` is enforced), ADR-0423 (the document store's integrity), ADR-0523 (industry packs per company), ADR-0533 (the pharmaceutical distribution pack) |

## Context

ADR-0423 made `--store pg` enforce a declared `unique` field: one partial expression index per
(entity, field, scope) on the shared `meta.operate_entity_records`, `WHERE entity = '…'`, built by
the owner's `document-indexes` one-shot because a non-owner cannot `CREATE INDEX`. The one-shot
planned those indexes from the **deployment's** manifest.

ADR-0523 then serves a company that holds an industry pack from the **pack's** manifest, on the same
shared table. A pack's own unique fields — a pharmaceutical product's GTIN, a batch number within its
product, a recall number — were therefore declared, validated and enforced by nothing on the
document store, while the column store (which creates the pack's tables with their unique indexes in
the company's own schema) refused the same duplicate. One request, two answers, decided by the store
flag. The per-pack store the gateway already builds (`packDocumentStore`) plans integrity from the
pack's manifest, so a `23505` from such an index would already be attributed and answered 409; what
was missing was the index.

Measured on the merged branch before this change, by dropping the one index this ADR adds: on
`--store pg`, the second `POST /v1/pharma-products` with an existing GTIN answered **201** and both
rows were stored; on `--store pg-columns` it answered **409 `unique_violation`**.

## Decision

`document-indexes`, and the boot survey beside it, plan the unique indexes of **every pack sellable
on this deployment** as well as the deployment's own. "Sellable" is the industry-pack catalog's own
predicate: a built-in pack whose ancestry contains the deployment's slug (`planSellablePackUniqueIndexes`
in `apps/operate-server/src/pack-document-indexes.ts`, fed by the same `BUILTIN_PACK_NAMES` /
`builtinPackAncestry` the catalog uses). It runs whether or not `--industry-packs` is passed to the
API, because the one-shot does not know the API's flags and an index nobody uses costs a write
amplification on one entity's rows and nothing else.

Three rules carry it.

1. **An index already in the deployment's plan is not planned twice.** An index's name derives from
   (entity, field, scope) alone, so a pack that inherits a deployment field's uniqueness adds nothing.
2. **A pack index is withheld, and named, when another manifest on the deployment carries the same
   field without that uniqueness.** The index is over every company's rows of that entity, not only
   the pack's companies, because the table is shared and the predicate is the entity. Where another
   manifest does not carry the field, its rows hold no value and NULLs never collide; where it
   declares the same scope, the index is the same index. Where it carries the field without the
   uniqueness, the index would refuse that manifest's companies a duplicate their own manifest
   permits — and as a 500 their store cannot attribute. Over-enforcement is a wrong answer; an
   unenforced pack field is the state ADR-0360 already reports. Packs are read in alias order, so
   every replica plans the same set. On `erp-core` today **25** pack indexes are planned and **0**
   withheld.
3. **Both surfaces say it.** The one-shot prints each pack index as `<pack>:<Entity>.<field>` and a
   summary `N declared unique field(s) (M from sellable industry packs); K enforced`; the API's
   `[unique]` boot line (under `--industry-packs`) says how many pack fields are enforced and names
   each one that is not, with `run operate-server document-indexes as the table's owner` as the
   remedy, and names each withheld one with the manifest it conflicts with. The per-tenant manifest
   survey counts a sellable pack's indexes as built, so it no longer reports them as a document-store
   gap.

## Alternatives considered

- **Build pack indexes only for packs assigned to some company.** Refused: assignment is a runtime
  act, and the one-shot runs before any company exists (and on every `up`). An assignment would then
  need an index build behind it, which a confined role cannot do, so the first company to buy the
  pack would be unprotected until an operator reran the one-shot.
- **A unique index scoped to the pack's companies (`WHERE entity = … AND tenant_id IN (…)`).**
  Refused for the same reason, and because the predicate would change on every assignment, which
  means a rebuild per sale.
- **Build every pack index unconditionally, without the withholding rule.** Refused: measured empty
  today, but the first deployment manifest (or a second pack) carrying a pack's field without the
  uniqueness would get its companies' legitimate duplicates refused with a 500.

## Verification

Live on PostgreSQL 16 (port 55506), the API connecting as the confined `crossengin_app`, through the
real compiled server, both stores:

- `document-indexes --pack erp-core` as the owner: `60 declared unique field(s) (25 from sellable
  industry packs); 60 enforced`, including `erp-pharma:PharmaProduct.gtin`.
- `--store pg`, the GTIN index dropped to reproduce the pre-change store: the boot line reads
  `sellable industry packs declare 25 unique field(s) the deployment's manifest does not; 24 enforced`
  and `NOT enforced: erp-pharma:PharmaProduct.gtin — run operate-server document-indexes …`; a
  duplicate GTIN on the pharma-assigned company answered **201, 201**.
- After rerunning `document-indexes` and rebooting: `25 enforced`, and the same duplicate answered
  **201 then 409 `unique_violation`** (`'gtin' must be unique within this tenant on 'PharmaProduct'`).
- `--store pg-columns`: **201 then 409 `unique_violation`**, unchanged.

The same run checked the merged branch it sits on: a KWD invoice with 5% VAT posted
AR 105.112 / revenue −100.107 / VAT −5.005 in fils on both stores, with a four-place KWD amount
refused 422; `erp-pharma` was assignable to one company and not served to another, and issuing from
an unreleased batch was 409 `pharma_lot_not_released` until a qualified person released it;
`--einvoicing` booted with `EINVOICE_SECRET`; and `/v1/meta/schema?locale=ar` labelled `Invoice`
`الفواتير` where the unlocalised schema says `Invoices`.

## Open questions

- **A tenant's own activated manifest** (an Architect design) declaring a unique field that neither
  the deployment nor any pack declares is still unenforced on `--store pg`; ADR-0360's per-tenant
  survey reports it. Building it would need the same withholding rule over every activated manifest,
  and an index build per activation.
- **A field the deployment declares unique and a pack carries without uniqueness** is the mirror of
  rule 2: the deployment's index applies to the pack's companies. It has no member today.
- **A pack added to the build** needs `document-indexes` rerun before its companies are protected; the
  compose runs it on every `up`, and the boot line names any index that is missing.
