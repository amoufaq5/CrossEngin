# ADR-0546: A settings save is conditional on what it read, and a collection path is spelled correctly

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0103, ADR-0465, ADR-0478, ADR-0523, ADR-0533, ADR-0543; register P3.9 |

## Context

Two small defects, taken together because both are about a client being told something false.

### 1. Saving the settings page could erase settings

`PUT /v1/admin/settings` replaces the tenant's whole settings document
(`PostgresSettingsStore.putWithin` is `ON CONFLICT … DO UPDATE SET settings = EXCLUDED.settings`).
The report was that saving the settings page after the starter chart (ADR-0465) filled the
`finance.*AccountCode` settings erases them. Measured before designing, the premise is **narrower
than stated in one direction and wider in another**.

- The form already sends the **whole** document. It starts from the document it loaded, rebuilds the
  six sections it owns, and carries every finance key it does not show (`unmanagedFinance`, ADR-0478).
  It shows **all 21** account-code settings the schema has (`ACCOUNT_CODE_FIELDS` against
  `FINANCE_ACCOUNT_CODE_KEYS`). So a page loaded **after** the chart ran keeps the codes: the stated
  case does not lose them.
- A page loaded **before** the chart ran does. Its loaded document has no codes, so its save — the
  whole document — has none, and `PUT` writes that. The same is true of any change between a load and
  a save: a second administrator's save, a provisioning run on the tenant page. Reproduced live on both
  stores (step 6 below): a save built from a stale load and sent with no precondition leaves **0** of
  the 21 codes. Two administrators saving at once lost the earlier save silently, every time.
- And one loss needed no race at all: the form shows numbering overrides for **8** sequences
  (`KNOWN_SEQUENCES`), the seven packs number **17**, and the form rebuilt `numbering` from its own rows
  alone. So every save from the page erased an override for `erp.sales_order`, `erp.quote`,
  `erp.shipment`, `erp.work_order` or any of the other nine — settable only through the API, and gone
  the next time anybody saved the page.
- `deploy/GO-LIVE.md` still said the form shows 12 of 18 codes; it shows 21 of 21.

### 2. Five collections were served under a misspelled path

`resourceSlug` pluralised by appending `s`. Over the 92 entity names in the seven packs that misspells
exactly **five**: `Currency` → `/v1/currencys`, `JournalEntry` → `/v1/journal-entrys`,
`Opportunity` → `/v1/opportunitys`, `BillOfMaterials` → `/v1/bill-of-materialss` (all `erp-core`, so
every pack inherits them) and the pharma pack's `TrackTraceParty` → `/v1/track-trace-partys`.
Register P3.9 named the four `erp-core` ones and recorded that correcting them is a breaking change,
because the paths are in every client's URLs, the OpenAPI document and the console's routes.

## Decision

### Settings: `PUT` is conditional on a revision, through `ETag` / `If-Match`

- **A settings document has a revision**: `settingsRevision(settings)`, the first 128 bits of the
  SHA-256 of the document with its keys sorted — a function of the document `get` answers, so the
  in-memory and Postgres stores cannot disagree about it and no column or catalog change is needed.
  `GET /v1/admin/settings` answers it as a strong `ETag`. The one thing a content digest cannot tell
  apart — the document changed and changed back — is harmless for the question asked: replacing a
  document identical to the one the caller read loses nothing.
- **`PUT` with `If-Match` is a compare-and-swap.** `SettingsStore.replaceIfRevision` is a required
  member of the store interface: the Postgres store reads the row `FOR UPDATE` inside the tenant's
  context, compares the revision of the document as `get` would read it, and writes only on a match; a
  tenant with no row is inserted with `ON CONFLICT DO NOTHING` and a lost race is re-read rather than
  overwritten (`fillUnsetFinanceAccountCodes`' own two-pass shape). A mismatch is **412
  `settings_changed`** with `currentRevision`, and nothing is written. `If-Match: *` is unconditional; a
  weak tag never matches (`If-Match` compares strongly); a malformed header is **400
  `invalid_if_match`**. The response to a write carries the new `ETag`.
- **`PUT` without `If-Match` keeps its meaning** — an unconditional replacement — so every operator
  script the deploy documents tell to `PUT /v1/admin/settings` keeps working. It is the client that
  opts into the condition, and the console always does: it keeps the `ETag` of its load, sends it on
  save, takes the new one from the response (so a second save from the same page is not refused as
  somebody else's change), and the refusal catalog explains `settings_changed` in English and Arabic
  ("reload, make your changes again and save"). The console's proxy forwards `If-Match`.
- **The form carries numbering overrides it does not list**, as it already did finance keys.

### Collections: correct English plurals, with the old spelling served as a deprecated alias

- `resourceSlug` applies the regular English rules to the last word (`-y` after a consonant → `-ies`;
  `s`, `x`, `z`, `ch`, `sh` → `-es`; else `-s`) and, for an `-of-` phrase, pluralises the head noun:
  `currencies`, `journal-entries`, `opportunities`, `bills-of-materials`, `track-trace-parties`. 87 of
  the 92 names are unchanged. Irregular plurals are not attempted.
- `legacyResourceSlug` is the old spelling and `slugAliasMap` the aliases that differ, dropping one that
  is another entity's canonical slug (`Partie`'s old `parties` would shadow `Party`).
- `compileOperateServer` registers every route of an aliased collection a second time at the old
  spelling — entity routes at path index 1, association routes at 1 and 3, never a transition name —
  as a **deprecated route of the same operationId** (`isDeprecated`, `deprecatedSince
  2026-12-18`, `successorOperationId` = itself, which `isPathAliasRoute` reads and nothing else in the
  workspace matches). Same operationId means same handler, grants, write mask, redaction spec,
  tenant-status and agent gates, audit row — no list beside the routes to keep in step.
- The gateway stamps RFC 9745's `Deprecation: @<epoch>` on every success served by a deprecated route
  (`withDeprecationHeader`), so a client still on an old path learns it from its own responses.
- The OpenAPI document describes each alias as a separate, `deprecated: true` operation with its own
  operationId (`currency.list.alias.currencys`; OpenAPI requires them unique) and
  `x-crossengin-alias-of` naming the operation it serves, with the canonical operation's responses.
- The UI schema serves the canonical `slug` and a `legacySlug`; every link the console builds uses
  `slug`, and `entityBySlug` falls back to `legacySlug`, so a bookmark to `/e/currencys` still opens.
  The one hard-coded old slug in the console (`journal-entrys` in the period-close panel) is corrected.

## Alternatives considered

- **A merging `PATCH /v1/admin/settings`.**
  - **Pros:** keys the client did not send survive without the client having to carry them.
  - **Cons:** the console sends every field it *shows*, so a stale page would still write the old value
    of a field another administrator had just changed — a silent loss of exactly the kind this fixes —
    and clearing a setting would need a null-means-delete convention the schema does not have.
  - **Why not:** it fixes the unshown keys and not concurrent edits of shown ones; a precondition fixes
    both, and `PUT` keeps one meaning.
- **Refuse a `PUT` with no `If-Match` (428).**
  - **Pros:** no client could blind-overwrite.
  - **Cons:** breaks every documented `curl` of the route, and the deploy documents tell operators to use
    it by hand for e-invoicing and remittance settings.
  - **Why not:** nothing that works today may break. Recorded as open.
- **A revision counter or `updated_at` as the version.**
  - **Cons:** a counter needs a catalog column (a shared-file change and a migration); `updated_at` is
    one transaction's `now()`, and the in-memory store has none. Neither tells a caller anything a
    digest of the document does not.
- **Keep the misspellings (register P3.9's status quo), or correct them without an alias.**
  - **Why not:** the first leaves a defect visible in every URL and every generated client; the second
    breaks every integration on the old paths.
- **An alias as its own operationId** (`currency.list.legacy` registered beside `currency.list`).
  - **Cons:** every operation-keyed consumer — the redaction registry, the tenant-status and residency
    gates, the agent autonomy gate, audit — would need to learn the alias or silently serve it
    unredacted and ungated.
  - **Why not:** sharing the operationId makes the alias the same operation by construction; only the
    API description, which requires unique ids, names it separately.

## Consequences

- **Positive:** a settings save can no longer erase another administrator's change or the starter
  chart's codes without saying so; numbering overrides for unlisted sequences survive a save; five
  collection paths are spelled correctly and the old ones still work, marked deprecated in the
  response header, the API description and the route registry.
- **Negative:** a script that `PUT`s settings without `If-Match` still replaces blindly; the route
  registry grows by 27 deprecated routes on `erp-core` (381 → 408), which the OpenAPI document
  describes; `SettingsStore` gained a required member, so every implementation (and test fake typed as
  one) had to add it.

## Verified live

PostgreSQL 16 at the compose order (`crossengin-pg apply` 1040 statements, `app-role`, `eraser-role`,
`document-indexes`; for `pg-columns` the owner's `column-schema --grant-to crossengin_app`), API as the
confined `crossengin_app` role (boot line: confined on all 125 policied tables), real HTTP:

- **Settings, on `--store pg` and again on `--store pg-columns`, identical results:** a load (`ETag`,
  body `{}`) → the starter chart fills 21 codes → saving the body built from that load with its `ETag` is
  **412 `settings_changed`**, 21 codes still there → reload and save the form-shaped body (loaded
  document + company + an `erp.sales_order` numbering override) with the new `ETag` is **200**, 21 codes
  kept → two administrators load one revision: A **200**, B **412**, A's change kept → `If-Match: nope`
  is **400** → the pre-fix console's request (stale body, no `If-Match`) is **200** and leaves **0** codes,
  which is the defect reproduced. Eight concurrent conditional saves from one revision on `pg`: **1 × 200,
  7 × 412**.
- **Slugs, `--pack erp-core --store pg`:** `POST /v1/currencies` 201 and `POST /v1/currencys` 201; both
  lists return both records; `GET` and `PATCH /v1/currencys/{id}` 200, the change read back through
  `/v1/currencies/{id}`; `/v1/journal-entries`, `/v1/opportunities`, `/v1/bills-of-materials` and their
  old spellings all 200; every alias response carries `deprecation: @1797552000`, no canonical one does;
  `/v1/invoicess` stays 404. `/v1/meta/openapi`: 408 operations, 408 unique ids, 27 deprecated, e.g.
  `/v1/currencys` `get: currency.list.alias.currencys deprecated`. `/v1/meta/schema`: the four entities
  carry their `legacySlug`.
- **Pharma (`--pack erp-pharma --store pg`):** `POST /v1/track-trace-parties` 201 and
  `POST /v1/track-trace-partys` 201 (with `Deprecation`); both lists return both parties; the UI schema
  serves `track-trace-parties` with `legacySlug` `track-trace-partys`.

Not verified live: the console itself (no `next build` in this slice — disk), so the proxy's `If-Match`
forwarding and the page's 412 sentence are covered by `tsc` and the operate-web suite, not a browser.

## Open questions

1. **When do the aliases end?** No `sunsetAt` is set; retiring them is an owner's decision about
   integrations this repository cannot see. Setting one makes the gateway's route matcher answer
   `sunset_version` past it.
2. **English display labels still pluralise naively** — `entityPluralWords` in
   `packages/kernel/src/manifest/labels.ts` says "Currencys" where no Arabic or explicit label is
   given. A kernel change, left out of this slice.
3. **A `PUT` without `If-Match` still replaces blindly.** Making the precondition required (428) would
   close it and break documented scripts; the deploy README now tells a script to send the tag it read.
4. **The 412 and 400 are not declared in the API description** — the settings routes carry no
   `RouteSpec`, so the document already describes them with their denials only.
5. **`Deprecation` rides on successes only**, because the gateway adds response headers only to a
   response it carries through `apply_security_headers`; a refusal at an old path carries none.
6. **Irregular plurals** (`person` → `people`) are not attempted; a tenant's own design naming one gets
   a regular, stable slug.

## Addendum: the merge (2026-12-18)

Open question 2 is closed by the merge of this batch. The plural rule moved into the kernel
(`pluralEnglishWord` and `pluralEnglishPhrase` in `packages/kernel/src/manifest/labels.ts`), and both
`entityPluralWords` and `resourceSlug` read it, so the English label and the route agree: "Currencies"
over `/v1/currencies`, "Bills Of Materials" over `/v1/bills-of-materials`. Every slug pin in this slice
held unchanged; pharma's `LogisticUnit` (ADR-0549) is `logistic-units` under either rule, so it has no
alias. Verified live after the merge on both stores as `crossengin_app`: a stale `If-Match` is 412 with
the 21 starter-chart codes kept, the current tag 200, and `/v1/currencys`, `/v1/journal-entrys` and
`/v1/bill-of-materialss` answer with `Deprecation: @1797552000` while the canonical paths carry none.
