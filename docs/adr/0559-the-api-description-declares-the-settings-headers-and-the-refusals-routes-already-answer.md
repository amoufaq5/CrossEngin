# ADR-0559: The API description declares the settings headers and the refusals routes already answer

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-19 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0485, ADR-0497, ADR-0499, ADR-0546, ADR-0553, ADR-0554 |

## Context

Three open questions from earlier increments were about one gap: the API description
(`GET /v1/meta/openapi`) said less than the server does.

1. **ADR-0553.** `PUT /v1/admin/settings` refuses a request without `If-Match` with a 428, and the
   tag it wants is the `ETag` the `GET` sends. The document declared neither header and described no
   200 for either settings operation. A generated client could learn the 428 and not how to avoid it.
2. **ADR-0553 and ADR-0554.** The AI routes, the import routes and the job invoke route answer 400,
   404, 409 and 422 refusals that were not declared, because a route-level declaration could only
   carry 400, 403, 412, 422, 428 and 503 and most of these routes declared only their 403s and 503s.
3. **ADR-0546.** A request at a deprecated collection path (`/v1/currencys`) got RFC 9745's
   `Deprecation` header only on a success, because the gateway added it in the
   `apply_security_headers` stage and a refusal never reaches that stage.

Measured before the change, against the tree at `35b9e958`:

- The settings pair were the only registry routes with a 428 and a 412 that described no success
  body; both were listed in the document's `undeclared_success_response` gap.
- The job invoke handler answers 400 `invalid_request`, 404 `no_job_for_action`, 409
  `job_not_served` and 503 `job_queue_unavailable`; only 403 `job_invoke_role_required` was declared.
- The record-query route answers fifteen 422 codes from `validateRecordQueryAnswer`; none was declared.
- Every route that calls the AI assist guard can answer 422 `request_cost_ceiling` and 503
  `provider_unpriced` through `aiAssistRefusalOutput`. Only the design narrative declared the second,
  and nobody declared the first.
- Four handlers answer `invalid_request` with three different `detail` shapes (a sentence, zod's issue
  list, a list of strings), and five answer `tenant_required` with **no** `detail` at all. The
  declaration shape always required `detail`, so a declared `tenant_required` would have described a
  field the body does not carry.

## Decision

**A route with no `RouteSpec` can describe its success and its headers.** `OpenApiEmitInput` gains a
required `routeDescriptions` map, beside `routeRefusals`. An `OpenApiRouteDescription` names the
success status (200, 201, 202 or 204), its description, its body's media type and schema, the
response headers it sets, an optional request body, and the request headers it reads. A request
header becomes a header Parameter Object; a response header becomes a Header Object on the success
response. `ExtraGatewayRoute` gains an optional `description`, and `compileOperateServer` fills the map
from the injected routes and from the settings pair.

The emitter refuses a description it cannot carry honestly, rather than emitting part of it:

- `route_description_conflict` — the operation already has a success this emitter describes (an
  entity route, the document itself, or the subject-access export).
- `route_description_invalid` — a 204 with a body, a non-204 without one, a header name that is not
  an HTTP token, a header named twice (case-insensitively), or a header OpenAPI 3.1 says to ignore
  (`Accept`, `Content-Type` and `Authorization` as request parameters, `Content-Type` as a response
  header).

**The settings pair declare their 200, `ETag` and `If-Match`.** Both 200s carry a required `ETag`
whose schema is the 32-hex quoted tag `settingsEtag` produces. The `PUT` takes a required `If-Match`
header and a required request body. The settings body schema is derived from
`TenantSettingsSchema.shape`, so a new top-level section appears with no second list; each section is
typed as an object and its fields are not enumerated (open question 1).

**404 and 409 are declarable.** `OPENAPI_ROUTE_REFUSAL_STATUSES` adds `404` and `409`. On a route with
no `RouteSpec` they build entries from the declarations alone. On an entity route they collide with the
handler's own 404 and 409, so such a declaration is refused as `declared_refusal_conflict`, as a list
route's 400 and a write's 422 already were. The 409 check is deliberately over-approximated: it refuses
a declaration on any action whose handler can answer a 409, without first deciding whether this
entity's state-conditioned or referenced arms apply.

**A declared refusal may say its body has no `detail`.** `OpenApiRouteRefusal.withoutDetail` drops
`detail` from the schema. It is used by `tenant_required` and by the designer's `design_failed`
(`{error, issues, attempts}`).

**Shared codes have one declaration.** `SHARED_AI_ROUTE_REFUSALS` adds `requestCostCeiling` (422) and
`providerUnpriced` (503). A new `SHARED_ROUTE_REFUSALS` holds `invalidRequest` (400, whose `detail`
admits any shape) and `tenantRequired` (400, no `detail`). Routes that answer one of these codes
reference the shared object, because the document has one schema component per code and two routes
declaring one code with two bodies make it refuse itself.

**Routes now declaring refusals they already answered:**

| Route | Added |
|---|---|
| `POST /v1/meta/jobs/invoke` | 400 `invalid_request`, 404 `no_job_for_action`, 409 `job_not_served`, 503 `job_queue_unavailable` |
| the three import steps | 400 `import_request_invalid`, 404 `import_entity_unknown`, 422 `csv_unreadable`; suggest adds 422 `request_cost_ceiling` and 503 `provider_unpriced`; preview adds 400 `import_mapping_invalid` and five mapping 422s |
| bill extraction | 400 `bill_extraction_request_invalid`, 400 `document_invalid`, 422 `request_cost_ceiling`, 503 `provider_unpriced` |
| unusual-entries narrative | 400 `unusual_entries_request_invalid`, 422 `request_cost_ceiling`, 503 `provider_unpriced` |
| record query | 400 `question_invalid`, every one of the fifteen translation refusals at 422 (from a total map over `RECORD_QUERY_REFUSALS`), 422 `request_cost_ceiling`, 503 `provider_unpriced` |
| refusal explanation | 400 `invalid_request`, 403 `principal_names_no_person`, 422 `request_cost_ceiling`, 503 `ai_unavailable`, `provider_unpriced`, `unrecordable` (it declared nothing before) |
| design narrative | split into a reviewer list (adds 404 `review_not_found`) and a tenant list (adds 400 `tenant_required`, 404 `proposal_not_found`); both add 422 `request_cost_ceiling` |
| every AI design route | `tenant_required` everywhere; `invalid_request`, `design_failed`, `async_unavailable`, `ai_budget_unavailable`, `job_not_found`, `proposal_not_found`, `illegal_transition`, `review_required`, `activation_unservable`, `activation_check_unavailable`, `revision_base_archived` and `revision_base_unreadable` where each handler answers them (seven of the eight routes declared nothing before) |

**`Deprecation` rides on refusals too.** `GatewayRuntime.handleRequest` now applies
`withDeprecationHeader` to the final response after the stage loop, next to where it already merges
the security headers. So every response at a deprecated path carries `Deprecation` once the route has
matched: a success, a handler's 403, 404 or 422, and the 401 an anonymous request gets from the
handler. A refusal before `match_route` (a credential `authenticate` rejects) names no route and
carries none. No stage's recorded result changes: the call sits outside every stage, and a test
compares the stage list of a refusal at a live path and at a deprecated one. The document declares the
header on the success responses of each alias operation. It cannot declare it on the refusals, which
are shared components referenced by `$ref` (open question 3).

## Alternatives considered

- **Describe the settings body by translating the zod schema in full.**
  - **Pros:** a generated client would learn every field.
  - **Cons:** there is no zod-to-JSON-Schema converter in the workspace, and a hand-written copy of
    nine nested sections is the copy that drifts.
  - **Why not:** the top level is derived from the schema itself and is exact; the nested fields are
    left as an open question rather than restated.
- **Put the request headers on `OpenApiRouteRefusal`, since the 428 is what needs `If-Match`.**
  - **Why not:** a header is a fact about the request, not about one refusal, and the `ETag` belongs
    to the success. One description object per route keeps the facts where a reader looks for them.
- **Let one code carry different bodies on different routes.**
  - **Why not:** OpenAPI has one schema per component, and keying components by route would give a
    client two names for one code. A shared declaration whose `detail` admits any shape is one honest
    body.
- **Add `Deprecation` to every refusal entry in the document as well.**
  - **Why not:** the refusal entries are shared `components.responses`; adding a header for the alias
    operations would mean forking each one. Recorded as open question 3.
- **Add `Deprecation` inside each stage that can deny.**
  - **Why not:** it would touch many stages and move their results; one call after the loop reaches
    every response and moves nothing.

## Consequences

- **Positive:** a generated client learns the settings `ETag`/`If-Match` round trip and every refusal
  the job invoke, import, AI assist and design routes answer at a declarable status. The route-refusal
  agreement test now reads twenty-three declarations (it read eleven) and asserts every declared status
  is one a declaration may carry.
- **Negative:** the document is larger (about 1.1 MB on the measured deployment). A deployment that
  injects a route with a malformed description now gets a refused document instead of a silently
  partial one.
- **Neutral:** a client on an old collection path now sees `Deprecation` on refusals as well as on
  successes.
- **Reversibility:** easy. The description map can be emptied and the declarations reverted; nothing
  is stored.

## Implementation notes

- `packages/operate-runtime/src/openapi.ts`: `OpenApiRouteDescription`, `OpenApiRouteHeader`,
  `routeDescriptionProblem`, the two new refusal kinds, `SHARED_ROUTE_REFUSALS`, the 404/409 branches
  and the alias `Deprecation` header. `JsonSchema` gains `minLength` and `examples`.
- `packages/operate-runtime/src/admin-handlers.ts`: `ADMIN_SETTINGS_ROUTE_DESCRIPTIONS`,
  `tenantSettingsJsonSchema`, `ADMIN_SETTINGS_READ_OPERATION_ID`.
- `packages/api-gateway-runtime/src/runtime.ts`: the `withDeprecationHeader` call after the loop.
- The refusal catalog in `apps/operate-web` gains the two new `openapi_*` codes in English and Arabic,
  because the refusal-codes workspace rule reads `OPENAPI_REFUSALS` as codes the request path can
  answer.
- `packages/api-gateway-runtime/src/runtime.ts` already had three `consistent-type-imports` lint
  errors at `35b9e958` against a suppression count of two; this change adds none.

## Verified live

PostgreSQL 16 in compose order: `deploy/supabase/00-uuidv7.sql` with `pgcrypto` and `unaccent`,
`crossengin apply --confirm` (1041 statements, 0 failed), `app-role.sql` (`crossengin_app`,
superuser=f, bypassrls=f, owns 0 tables). The API on `--store pg --pack erp-core
--enable-job-invoke --ai-design` as `crossengin_app`, an `erp_admin` api-key from
`OPERATE_API_KEY_SPECS`, and its tenant row inserted by the owner (the tenant-status gate answered 403
`tenant_not_provisioned` until then). Real HTTP:

- The boot line described 409 of 409 registered routes and the document built (200, 1.1 MB).
- `/v1/admin/settings`: both 200s declare the required `ETag` with pattern `^"[0-9a-f]{32}"$`; the
  `PUT` declares the required `If-Match` header parameter and a request body; neither operation is in
  `undeclared_success_response`. A real `GET` returned `etag: "44136fa355b3678a1146ad16f7e8649e"`,
  which the published pattern admits. A `PUT` with no `If-Match` answered 428 `if_match_required`.
- `/v1/meta/jobs/invoke` declares 400/401/403/404/409/503. Without an action it answered 400
  `invalid_request`; with an unknown action, 404 `no_job_for_action`.
- `/v1/ai/design`, `/v1/ai/manifests/{id}/activate` and `/v1/ai/manifests/{id}/revise` carry their
  new entries; the `tenant_required` schema requires only `error`.
- `/v1/currencys` (an alias) declares `Deprecation` on its 200. Live: its 200, a 404 for a missing id,
  a 422 for an undeclared body field and an anonymous 401 all carried `deprecation: @1797552000`; the
  same 404 at `/v1/currencies` carried none; a 401 for a rejected api-key or bearer at the alias
  carried none, because `authenticate` refused it before the route matched.

Not verified live: `--store pg-columns` (nothing here touches storage), and a deployment with an AI
provider or a served job handler (the declarations for those codes are checked against each handler
in unit tests).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The settings body schema names each top-level section and does not enumerate the fields inside it. A zod-to-JSON-Schema step, or hand-written section schemas fenced against `TenantSettingsSchema`, would close it. | CrossEngin engineering | 2027-02-28 |
| The assist guard's 402 (`monthly_budget_exhausted`), 413/415 (document size and type) and 502 refusals, the designer's 402 `ai_budget_exceeded` and the AI list route's 500 are still undeclarable, because `OPENAPI_ROUTE_REFUSAL_STATUSES` does not admit those statuses. | CrossEngin engineering | 2027-02-28 |
| `Deprecation` is declared on an alias operation's success only; its refusal entries are shared components and do not declare it, although the gateway now sends it on them. | CrossEngin engineering | 2027-02-28 |
| A refusal before `match_route` at a deprecated path (a rejected credential, a refused TLS version) still carries no `Deprecation`, because no route has matched. | CrossEngin engineering | open |
| Most other injected routes (platform, incidents, files, flags, bank statements, agents) still describe only their denials; the description mechanism is now there for each of them. | CrossEngin engineering | 2027-03-31 |

## References

- OpenAPI 3.1.0 §4.8.12 (Parameter Object), §4.8.17 (Response Object), §4.8.21 (Header Object).
- RFC 9110 §8.8.3 (`ETag`), §13.1.1 (`If-Match`); RFC 6585 §3 (428); RFC 9745 (`Deprecation`).
- ADR-0485 (route-level refusals), ADR-0497 (import), ADR-0499 (unusual entries), ADR-0546 (aliases
  and the conditional save), ADR-0553 (the required `If-Match`), ADR-0554 (job invoke roles).
