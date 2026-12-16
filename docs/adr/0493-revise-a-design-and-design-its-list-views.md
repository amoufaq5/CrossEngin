# ADR-0493: Revise a design instead of starting over, and design its list views

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0267, ADR-0330, ADR-0331, ADR-0335, ADR-0357, ADR-0361, ADR-0368, ADR-0435, ADR-0464, ADR-0470, ADR-0485, ADR-0492 |

## Context

AI Studio (`apps/operate-web/app/setup`) turns a business description into a manifest proposal
through `/v1/ai/design/jobs`, and every design starts from nothing. A tenant that has a design — a
draft under review, or the manifest it is served — and wants one more field had to describe the
whole business again and hope the model produced the same entities, which it is not obliged to.

Measured before designing:

- **What exists to reuse.** The Architect CLI's chat agent edits a manifest with tools, and those
  tools are file-based (`read_file`, `propose_manifest_edit`) behind a human approver at the terminal
  (ADR-0436); none of it belongs in the server. What *is* reusable is a shape:
  `packages/ai-architect`'s `proposeManifestPatch` tool carries the kernel's `ManifestPatch`, which is
  `{baseHash, manifest}` — a **full** manifest anchored to the one it revises, not a delta. That is
  exactly what a revision answers with, and it means the designer's entire loop (output
  classification, normalisation, schema parse, ADR-0464's `parentLineageIssues`, cross-validation,
  corrective retries, the per-request ceiling, the monthly reservation, residency, the pseudonym)
  applies to a revision unchanged.
- **The proposal store.** `meta.operate_tenant_manifests` rows are never rewritten after insert:
  `setStatus`, `activate` and the review decision move status and review columns only. So a base is
  identified by its id and no base-hash comparison is owed.
- **List views.** The design spec named sixteen manifest sections and taught none of `views`, so no AI
  design has ever declared one. A design that does validates (`tryValidateManifest` → `{ok: true}` on
  the worked example plus two list views) and a view naming a field the entity lacks is refused
  (`view references unknown field 'nope' on entity 'Customer'`). `listConfigForEntity` reads a view's
  sort, page size and sortable/filterable columns. **But the console never drew a view's columns**:
  `buildUiSchema` called `pickListColumns(entity, [])` for every entity, so `listColumns` came from a
  name heuristic. Measured on a design declaring `ServiceVisit` columns `title, status, customer`, the
  served list showed `title, status`. On the shipped `erp-core`, 17 list views are declared and **16 of
  51 entities'** default columns differ from what their own view declares.

## Decision

**1. A revision is a design.** `POST /v1/ai/manifests/{id}/revise` takes `{instruction, name?,
allowRemovals?}` and answers 202 with a design job, polled through the existing
`GET /v1/ai/design/jobs/{id}`. It runs the same `ManifestDesigner` with a `revision: {previous,
allowRemovals}` input: the user prompt carries the base manifest (compact JSON) and the instruction
and asks for the **complete** revised manifest, keeping `meta.slug` and `meta.extends`. Everything
after the model answers is the design loop as it was. It is **not** an `AiAssist` feature (ADR-0492):
that module is one bounded question and one answer, and a revision needs the loop.

**2. The base is never written.** The result is a new draft carrying `revisesId`. Revising the
**active** manifest therefore leaves the tenant served exactly what it was; the new draft goes
through `--require-design-review` (it is created `pending` like any design, and the designer's own
`designedBy` makes it unapprovable by them, H-28) and through ADR-0470's activation check. An
archived base is refused (`409 revision_base_archived`); another tenant's id reads as not found.

**3. Removals are the person's decision, enforced deterministically.** The model cannot be trusted to
keep what it was not asked to touch, and whether an instruction "plainly asks" to remove something is
a judgement a keyword match would get wrong in both directions. So the person says it: `allowRemovals`
(a checkbox in AI Studio, false by default — the refusing direction). With it false, the prompt says
nothing may be removed or renamed, and after an attempt validates, `revisionRemovals(base, next)`
compares the two by name — entities, fields (over `resolvedFieldNames`, each side against its own
traits, ADR-0361), roles, workflows and views. Any removal is a `revision_removed_content` attempt
failure fed back as a corrective message naming each one; if the model keeps dropping it, the job
fails with the removals as its issues. With it true, removals are accepted — and reported.

**4. What a revision removed is shown, recomputed on read.** `revisionFragmentFor` produces
`{revisesId, base: {id, name, status} | null, removed: RevisionRemoval[] | null}`, returned beside the
proposal on `GET /v1/ai/manifests/{id}`, on the finished job poll, and on the platform reviewer's
`GET /v1/platform/design-reviews/{id}`. The reviewer needs it most: their diff compares a proposal with
what the tenant is *served*, which for a revision of a draft is not what it was revised from, so a
removal relative to the base would otherwise reach nobody who approves it. The reviewer's base is read
through the cross-tenant review scope and admitted only when it belongs to the proposal's own tenant.
`base: null` and `removed: null` are kept distinct from `removed: []` all the way to the screen
(`revisionStanding`): "could not compare" must not read as "removes nothing".

**5. Three new design failure kinds**, in the total map `DESIGN_FAILURE_FAULT`:
`revision_base_unreadable` and `revision_base_too_large` (fault `request`, refused before any call and
so free) and `revision_removed_content` (fault `manifest_content`). The size bound is
`min(MAX_DESIGN_RESPONSE_CHARS, maxOutputTokens × ESTIMATED_CHARS_PER_TOKEN)` — 28,672 characters at
the default 8,192 tokens, against 2,943 for the worked example — because a base whose JSON alone
needs more output tokens than an attempt may produce can only come back as a paid `truncated_json`,
three times. It over-counts tokens, so it refuses a revision that might have fitted rather than admit
one that cannot.

**6. The design spec teaches list views, and the console draws them.** Three spec lines and one view
per entity in `DESIGN_EXAMPLE_MANIFEST`: one list view per entity, 3–6 of its own fields as columns,
and a classified field shown but `sortable: false, filterable: false` and never in `sort`, so its value
does not ride in a paging cursor or answer a filter probe (ADR-0357). `listViewVisibleColumns` is
exported beside `listConfigForEntity` (the one `listViewFor` lookup now serves both) and `buildUiSchema`
passes it to the column picker, which keeps its heuristic for an entity with no view.

**7. `meta.operate_tenant_manifests.revises_id`**, `UUID` nullable with no default and no reference.
NULL is a design from a description, and every row stored before the column existed. Unreferenced: it
is a provenance note, nothing deletes a proposal but the Article 17 erasure (which takes both rows of
one tenant), and the read path answers `base: null` for an id that names nothing. `revisesId` is
**required and nullable** on `CreateManifestProposalInput`, `AiManifestCreateInput` and the runner's
`DesignRunnerInput.revision`, for `designedBy`'s reason: an omitted key would let a writer forget the
one fact that tells a revision from a fresh design.

What is deterministic and what is the model's: the model writes the revised manifest. Everything that
decides whether it is kept — the parse, the lineage, validation, the removal comparison, the size
bound, the fragment shown to the person and the reviewer — is deterministic code.

## Alternatives considered

- **Ask the model for a delta (RFC 6902 or a field-level patch) instead of the whole manifest.**
  - **Pros:** a much smaller answer for a one-field change.
  - **Why not:** every check in the loop runs on a whole manifest, so a delta would be applied before
    any of them and adds a failure surface (paths that do not exist) with its own corrective messages;
    and the repo's own patch shape, the kernel's `ManifestPatch`, is already a whole manifest. The
    size bound in decision 5 is what makes the whole-manifest answer safe.
- **Reuse the CLI's tool-calling agent server-side.**
  - **Why not:** its tools read and write files and its approval is a person at a terminal; a background
    job has neither, and the server's designer path is single-turn JSON over `DesignCompletionProvider`.
- **Detect removals with the kernel's `computeManifestDiff`.**
  - **Why not, measured:** it throws `UnsupportedDiffChangeError` when a field's type kind changes, and
    retyping a field is an ordinary thing to ask a revision for. A removal report must not refuse a
    legitimate revision; the name-level comparison does not throw (pinned by a test).
- **Decide from the instruction text whether removals were asked for.**
  - **Why not:** a keyword match ("remove", "drop", "rename", "instead of"…) is wrong in both
    directions and the direction that matters — silently accepting a dropped field — is the one it
    gets wrong on paraphrase. The person knows; the checkbox asks them.
- **Store the removals on the new proposal.**
  - **Why not:** both manifests are immutable rows, so the comparison is a function of data that exists;
    a stored copy could only come to disagree with it.
- **A self-referencing foreign key on `revises_id`.**
  - **Pros:** admissible — meta-schema invariant 2's test allows a self-reference.
  - **Why not:** it would protect no read (the fragment already answers a dangling id as `base: null`),
    and with the default `RESTRICT` a base would become undeletable by having been revised — ADR-0335's
    rule about a record of the past constraining what it names, one table in.

## Consequences

- **Positive:** a tenant changes one thing without redesigning; the change goes through the same
  guards, review and activation check as a design; a reviewer sees what a revision took away.
  Designs declare list views, and every manifest's declared views now decide the console's columns.
- **Negative:** a revision's prompt carries the whole base, so it costs more input than the instruction
  alone suggests (the per-request ceiling still bounds it). The system prompt grew by 1,566 characters
  (10,021 → 11,587 with a 51-name parent, measured on the built prompt either side; the size test's budget moves 10,500 → 12,000).
- **Neutral, and worth knowing at merge:** on every shipped deployment the console's **default list
  columns change** for entities whose pack declares a list view — 16 of `erp-core`'s 51 — from the name
  heuristic to the view's own columns. That is the view being honoured, not a regression, but a
  person will see different columns after the upgrade. A column the browser does not know (a trait
  field such as `created_at`) is dropped by the page's own field check.
- **Reversibility:** the route and the fragment are additive; `revises_id` is a nullable column the
  reconciler adds in one step.

## Implementation notes

- New: `apps/operate-server/src/design-revision.ts` (removals, prompt, bound, fragment),
  `apps/operate-web/lib/revision.ts`, `apps/operate-web/components/RevisionNotice.tsx`.
- Changed: `ai-design.ts` (revision input, three failure kinds, view spec and example),
  `ai-design-routes.ts` (revise route, `RevisionRequestSchema`, fragment on GET and job poll — the
  route table is eight routes), `design-runner.ts` (forwards the revision, records `revisesId`, names
  the cause of a zero-attempt failure instead of "failed after 0 attempts"), `tenant-manifests.ts`,
  `design-review-store.ts`, `design-review-routes.ts`, `operate-runtime`'s `list-query.ts` and
  `ui-schema.ts`, the kernel catalog, AI Studio (a **Revise** action on draft and active proposals,
  an instruction box, the removals checkbox, the same job progress, a revision notice on the result)
  and the platform review page.
- `node.ts` needed **no** change: `startJob` forwards `DesignRunnerInput` whole and the designer is
  the same instance.
- The revise route declares its three 503s (`ai_unavailable`, `async_unavailable`,
  `ai_budget_unavailable`) through `ExtraGatewayRoute.refusals`; its 400/402/404/409/422 are not
  declarable, because `OPENAPI_ROUTE_REFUSAL_STATUSES` is `["403", "503"]`.
- **Migration**, measured on PG 16 with the column dropped from a populated table: `apply --plan`
  answers `1 statement(s): add_column operate_tenant_manifests.revises_id`, `apply --confirm` executes
  1 with 0 failed, the re-plan is clean, and the pre-existing row reads `revises_id IS NULL`.

### Verified live

PG 16, catalog applied with `crossengin apply --confirm` (1001 statements), the server run as the
non-owner `crossengin_app` (`superuser=f bypassrls=f`, owns 0 tables) with `--store pg --ai-design
--require-design-review`, and `LOCAL_LLM_BASE_URL` pointed at a fake OpenAI-compatible stream that
answers a design with the worked example (extending `operate-erp/core`) and a revision by editing the
manifest in its prompt. Two api-keys naming distinct principals: an `erp_admin` designer and a
`platform_admin` reviewer.

- A fresh design produced a draft with `views: ["customer.list", "service_visit.list"]`, created
  `pending`; approved by the reviewer and activated. `GET /v1/meta/schema` then served
  `ServiceVisit.listColumns = [title, status, customer, quoted_price]` with `quoted_price` absent from
  `sortableFields` and `filterableFields` — the view's columns, where the heuristic would have given
  `[title, status]`.
- **Revising the active manifest** ("add a due date to service visits") produced a new draft with
  `revisesId` = the base, `revision.removed: []`, and `ServiceVisit` fields
  `title, status, customer, quoted_price, due_date`. The base was still `active` with the same hash,
  and the served columns were still the base's. The designer's activation of the revision was
  `403 review_required` (`pending`); the reviewer's detail carried the same revision fragment; after
  approval and activation the served list was `[title, due_date, status, customer, quoted_price]` and
  `GET /v1/service-visits?sort=due_date` answered 200.
- **Control — garbage:** the fake answered prose; the job failed after 3 attempts with
  `reply contains no JSON value — the model answered in prose`, and the model log shows the designer's
  corrective turns (`turns` 2 → 4 → 6).
- **Control — an unasked removal:** "drop customers" without `allowRemovals` failed after 3 attempts
  with `revision removed entity Customer`, `… field ServiceVisit.customer`, `… view customer.list`, the
  log showing the removal corrective message on turns 4 and 6, and **no proposal was stored**. The same
  instruction with `allowRemovals: true` succeeded and the fragment named all three removals.
- **Refusals:** an archived base `409 revision_base_archived`, an unknown id `404 proposal_not_found`,
  a blank instruction and an unknown body key `400`. The OpenAPI document lists the route with 401,
  403 and 503.
- Stored rows, read as the owner: `archived|approved|f`, `active|approved|t`, `draft|pending|t`
  (status, review, has `revises_id`).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The removal comparison is by name: a field that keeps its name and changes type (`text` → `integer`) is not reported, and on `--store pg-columns` the additive migrator cannot convert it. Report retypes beside removals, or leave it to the reviewer's diff? | CrossEngin engineering | 2027-01-31 |
| `OPENAPI_ROUTE_REFUSAL_STATUSES` admits only 403 and 503, so the revise route's 404/409/422 (and every AI design route's 400/402) are undeclared. Widen the union with emitter branches? | CrossEngin engineering | 2027-01-31 |
| A revision of a base that itself revised something shows one hop; nothing walks the chain. Is a lineage view wanted? | CrossEngin engineering | 2027-02-28 |
| The design spec asks for exactly one list view per entity and nothing validates that a design declares any; a design without views is still accepted. Should a missing view be a corrective retry? | CrossEngin engineering | 2027-02-28 |
| `apps/operate-server/src/ai-design.ts` has a pre-existing `@typescript-eslint/no-base-to-string` error at `String(streamError)` with no suppression entry, so `eslint` over that file is red independently of this change. | CrossEngin engineering | 2027-01-31 |

## References

- ADR-0464 (`parentLineageIssues`), ADR-0470 (activation check, design review decisions), ADR-0435
  (designer may not approve), ADR-0492 (why a revision is not an assist call), ADR-0357 (classified
  values in cursors), ADR-0361 (resolved fields), ADR-0485 (route refusals in the API description).
