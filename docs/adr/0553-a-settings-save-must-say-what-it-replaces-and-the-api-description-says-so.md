# ADR-0553: A settings save must say which document it replaces, and the API description says so

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0465, ADR-0471, ADR-0485, ADR-0495, ADR-0546 |

## Context

ADR-0546 made `GET /v1/admin/settings` answer a strong `ETag` (the document's revision) and `PUT`
with `If-Match` a compare-and-swap: a stale tag is **412 `settings_changed`** with nothing written,
a malformed header **400 `invalid_if_match`**, and `If-Match: *` unconditional. It left two things
open, as its open questions 3 and 4.

1. **A `PUT` with no `If-Match` still replaced the whole document blindly.** That is exactly the save
   ADR-0546 was written to stop: a body built from a read taken before another administrator's
   change, or before the starter chart filled the finance account codes (ADR-0465), erases that
   change and answers 200. ADR-0546 kept it to avoid breaking documented scripts. Measured against
   this tree, there are none to break: no file in `deploy/`, `apps/` or `packages/` issues a settings
   `PUT` outside the console, and the console already sends its tag. The deploy documents name the
   route twice (`deploy/README.md`'s e-invoicing and tax-remittance sections) as a place to write a
   setting, with no command beside either.
2. **The 412 and 400 were not in the API description.** The settings routes are registered by
   `compileOperateServer` with no `RouteSpec`, so `/v1/meta/openapi` described `admin.settings.update`
   by its 401, 403 and 503 alone. ADR-0485's route-level refusal mechanism existed, but its statuses
   were limited to 403 and 503 — the two entries the emitter already builds — so none of the
   settings write's own codes could be declared.

## Decision

- **A settings `PUT` with no `If-Match` is refused 428 `if_match_required`** (RFC 6585 §3), writing
  nothing. The detail names both remedies: send the `ETag` that `GET` served, or `If-Match: *` to
  replace whatever is stored. A caller that really owns the whole document says so with `*`; nothing
  is replaced by omission any more. The check runs right after authorization and before the body is
  parsed, so a script missing the header learns that first rather than after fixing a body the
  server would still refuse. 401 and 403 still come first.
- **The settings write declares what it answers.** `adminSettingsUpdateRefusals` in
  `operate-runtime/src/admin-handlers.ts`, beside the handler, lists `428 if_match_required`,
  `400 invalid_if_match`, `400 invalid_settings` (whose `detail` is the issue list, declared as an
  array), `412 settings_changed` (with `currentRevision`) and — only when the manifest declares
  `TaxJurisdiction`, the same predicate that wires the handler's check — `422
  tax_jurisdiction_unresolved`. `compileOperateServer` puts it in the document's `routeRefusals`
  exactly when the route is mounted. `ADMIN_SETTINGS_UPDATE_OPERATION_ID` is the one spelling of the
  operation id, read by the route registration, the handler registration and the declaration.
- **`OPENAPI_ROUTE_REFUSAL_STATUSES` gains 400, 412, 422 and 428**, each an entry only a declaration
  builds. The 400 also admits the gateway's own 400 problem (a refused TLS version, a missing required
  `Idempotency-Key`), as the declared 503 already admits the gateway's 503; the other three only the
  route's handler answers. A declaration on a status the route's own `RouteSpec` already describes (a
  list route's 400, an entity write's 422) is refused as `declared_refusal_conflict`, because one
  entry would need two descriptions. `routeRefusalSchema` de-duplicates `required`, so a declaration
  that restates `detail` names it once.
- **The refusal catalog explains `if_match_required`** in English and Arabic (ADR-0495), and the
  sixteenth workspace rule finds the new code in the handler and the entry in both catalogs.

## Alternatives considered

- **Keep the unconditional `PUT` and only document it (ADR-0546's position).**
  - **Pros:** nothing a caller does today changes.
  - **Cons:** the one save the precondition exists to stop stays one header away, and an operator's
    hand-written script is the likeliest caller to omit it.
  - **Why not:** the cost ADR-0546 weighed — breaking documented scripts — does not exist in this tree;
    the remedy is one header and the 428 names it.
- **Make a bare `PUT` a merge instead of a replacement.**
  - **Why not:** two meanings for one method depending on a header, and the schema has no
    null-means-delete convention to clear a key with (ADR-0546's reason against a `PATCH`).
- **Declare the refusals inside the emitter by operation id** (as `SUBJECT_ACCESS_OPERATION_ID` is
  special-cased there).
  - **Why not:** the codes would then be spelled in two modules; ADR-0485's rule is that the module
    building the handler declares them beside it.
- **Declare 422 unconditionally.**
  - **Why not:** on a manifest with no `TaxJurisdiction` the handler cannot produce it, and a declared
    response a route cannot answer is the falsely-complete direction (ADR-0337).

## Consequences

- **Positive:** no settings save replaces the document without naming what it replaces; a generated
  client learns the 400s, 412, 422 and 428 from `/v1/meta/openapi`; the route-level mechanism can now
  carry the statuses the AI routes listed as undeclarable (ADR-0499's 400/422), though none is moved
  here.
- **Negative:** a script that `PUT`s settings without `If-Match` now gets 428 and must add the header
  (`deploy/README.md`'s ADR-0546 upgrade section, amended, has the read-edit-write commands).
- **Reversibility:** one branch in one handler; removing it restores ADR-0546's behaviour.

## Implementation notes

- Files: `packages/operate-runtime/src/admin-handlers.ts` (the 428, the declaration, the operation-id
  constant), `compile.ts` (the declaration wired with the route; the jurisdiction predicate hoisted so
  the handler and the declaration read one value), `openapi.ts` (the four statuses, the gateway 400
  arm, the conflict check, the de-duplicated `required`), `apps/operate-web/lib/refusal-catalog.ts`
  and `refusal-catalog-ar.ts`, `apps/operate-web/lib/api.ts` (comment only),
  `apps/operate-server/src/route-refusal-agreement.test.ts`, `deploy/README.md`.
- Tests: the 428 writes nothing and names both remedies; it precedes body validation and follows the
  role check; every declared code is one the handler really answers at the declared status (driven
  through the handler); the compiled server answers 428 to a bare `PUT`; the document declares the
  four statuses on `admin.settings.update` and on no other operation, refuses a declaration on a
  list route's 400, and builds the 400 beside the gateway's problem. Mutation: with the 428 branch
  disabled, four tests fail across `admin-handlers.test.ts` and `auto-number.test.ts`; removing the
  catalog entry fails the refusal-code rule.
- Counts: operate-runtime 2,348 tests (84 files), operate-server 7,925 (243), testing 837 (24),
  operate-web 3,564 (31); `typecheck` clean for operate-runtime and operate-server, `tsc` and
  `next build` clean for operate-web.

## Verified live

PostgreSQL 16 in compose order: `deploy/supabase/00-uuidv7.sql` plus `pgcrypto`/`unaccent` (this
environment has no `pg_uuidv7` binary, and the applier accepts the SQL function), `crossengin apply
--confirm` (1040 statements, 0 failed), `app-role.sql` (`crossengin_app`: superuser=f, bypassrls=f,
owns 0 tables), `document-indexes --pack erp-core` (69 of 69). API on `--store pg --pack erp-core` as
`crossengin_app` (boot line: confined on all 125 policied tables), a tenant created through
`POST /v1/platform/tenants`, real HTTP with an `erp_admin` api-key:

- `GET` → 200 with `etag`; `PUT` with `If-Match: *` → 200 (seeded `company` and `finance.arAccountCode`).
- `PUT` with no `If-Match` → **428 `if_match_required`**, and the stored row (read as the owner) was
  unchanged; a bare `PUT` with an invalid body is also 428.
- `PUT` with the current `ETag` → 200 with the new `etag`; with the first, stale tag → **412
  `settings_changed`** with `currentRevision`, row unchanged; `If-Match: nope` → **400
  `invalid_if_match`**; `If-Match: *` → 200 and the row replaced; `*` with
  `finance.defaultTaxJurisdiction: "XX"` → 422 `tax_jurisdiction_unresolved`.
- `/v1/meta/openapi`: `PUT /v1/admin/settings` lists 400, 401, 403, 412, 422, 428 and 503; the 400 is
  `RefusalInvalidIfMatch | RefusalInvalidSettings` beside `Problem`; the `GET` lists none of the new
  statuses.

Not verified live: `--store pg-columns` (the handler and settings store are store-independent here, but
it was not booted), and the console in a browser (its proxy forwards `If-Match` already; covered by
`tsc`, `next build` and the operate-web suite).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The document still describes no `200` for either settings operation and does not declare the `If-Match` request header or the `ETag` response header; a parameter/header mechanism beside `routeRefusals` would let it. | CrossEngin engineering | 2027-01-31 |
| The AI and import routes' 400/422 refusals (ADR-0499, ADR-0497) are now declarable through the same mechanism and are not yet declared. | CrossEngin engineering | 2027-01-31 |
| A deployment's own scripts outside this repository that `PUT` settings will start answering 428 on upgrade; the upgrade note is the only notice. | Operators | at upgrade |

## References

- RFC 6585 §3 (428 Precondition Required); RFC 9110 §13.1.1 (`If-Match`), §8.8.3 (`ETag`).
- ADR-0546 (the conditional save), ADR-0485 (route-level refusals), ADR-0471 (handler refusals in the
  API description), ADR-0495 (the refusal catalog and its rule).
