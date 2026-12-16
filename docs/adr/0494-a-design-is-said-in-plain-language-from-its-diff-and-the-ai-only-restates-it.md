# ADR-0494: A design is said in plain language from its diff, and the AI only restates it

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0331, ADR-0337, ADR-0361, ADR-0388, ADR-0435, ADR-0462, ADR-0470, ADR-0485, ADR-0492 |

## Context

The person approving an AI design (Platform → Design Reviews) and the tenant who asked for it (AI
Studio) are both shown `DiffView`: a census of seventeen sections, eleven detail arrays, warning
codes and an impact chip. It is complete and it is written for someone who reads manifests. The
owner asked for one paragraph a business person can read — "adds 3 record types (Rental, Asset,
MaintenanceVisit); Rental.deposit is marked commercially sensitive; only erp_admin can approve a
rental; removes nothing" — for both audiences.

What was measured before designing, against the real `diffManifests` over a design extending the
shipped `erp-core` pack and live on PG 16:

- **Every fact the paragraph needs is already on the view or the proposal.** Added/removed record
  types, field changes (eight kinds), grants granted and revoked per operation (including
  `transitions.<name>` and `fields.<f>.<arm>`), ABAC obligations, relations, roles and inheritance,
  lifecycles, the section census with member keys, and the baseline. Nothing needs judgement except
  the *order* and the *wording*, both of which are deterministic choices.
- **The view rates every first activation of an AI design `breaking`, with nothing removed.** Two
  gradings cause it: `permissionLayer` reports a new record type's grants as `granted`, and a
  destructive `update`/`delete` grant is a breaking `permission_granted` warning; and every design's
  `meta` differs from the deployment's (name, slug, version, description), which the census rates
  `mayWithhold` with no detail layer. Live, the shipped designer's output read `impact: breaking` with
  zero removals. A summary that only restated the impact would tell every reviewer to fear every
  first design.
- **The live designer re-declares an inherited role.** Its output carries
  `roles.erp_admin = {label, description: "Deployment operator role (auto-granted)."}`, so the census
  reports `roles` changed on `erp_admin` and no detail layer says what — a `roles` change inside a
  section the summary otherwise describes.
- **The schema projection is narrow.** `projectManifestView` reads an entity's own `fields`, so a
  classified field a custom trait contributes is absent from it (measured in a test: `Rental.phone`
  from a `contactable` trait is not among the projection's fields) — ADR-0361's narrow side, on the
  sentence that says what data a new type holds.
- **A manifest has no record values.** The facts name entities, fields, roles and classes; the only
  literals are field defaults the designer chose. So ADR-0492's classified-value rule has nothing to
  withhold here.

## Decision

The summary is deterministic code; the model is optional and only restates it.

1. **`design-change-summary.ts` says the diff in sentences.** `summarizeDesignChanges({diff, risk?,
   schema?, classified?})` is pure. Every `SummaryFact` carries a `source` naming the input it came
   from (`diff.fieldChanges[3]`, `risk.findings[0]`, `classified.Rental`), and a test resolves every
   source against the real inputs. Facts are split into `leads` (removals, revocations, narrowed or
   conditioned grants, classification lowerings and moves between sensitive classes, retypes, a field
   made required, a lost data-subject marker, removed or modified links, removed roles, inheritance
   changes, lifecycles the view's own `lifecycle_changed` warning rates breaking) and `changes`; the
   reviewer's summary also carries the proposal's `risk` findings, the tenant's does not.
2. **What it cannot describe it lists.** `notCovered` names every section the census reports changed
   that no sentence covers, with its member keys and the census's `mayWithhold`, and an entity the
   kernel reports modified with no sentence about it. `removesNothing` is true only when the
   comparison ran, no fact removes anything and no undescribed section change removes a member — so
   "removes nothing" is a claim about the whole manifest, never about the part this summary reads.
   `meta` is described member by member: its four label keys (`META_KEY_IS_LABEL`, total over
   `ManifestMeta`) are one sentence, and `extends`, `compliancePacks`, `compliancePackParameters` and
   `manifestResolution` changes are listed as undescribed.
3. **Totality is fenced at compile time and at run time.** `DIFF_VIEW_COVERAGE` is a total map over
   `keyof ManifestDiffViewLike` (a type fence in the test asserts both directions against the real
   view); `FIELD_CHANGE_WEIGHT` over `FieldChange["change"]`; `WARNING_RENDERING` over
   `DiffWarningCode` (`lineage_unresolved` is the one said from its message); `SUMMARY_SECTION_DESCRIBED`
   over `ManifestSectionName`; `CLASSIFICATION_WORDS` over `DataClassification`. The route mirror
   types `change` and `code` as `string`, so a value this build does not know (a newer differ) is
   rendered rather than dropped: an unknown field change is listed under `notCovered` with
   `mayWithhold: true`, an unknown warning code becomes a leading fact from its own message.
4. **The view's impact is the authority and is never left unexplained.** The summary grades four
   places differently from the view, all stated: two stricter (a removed default leads even on an
   optional field, because `FieldChange` does not carry `required`; a modified link always leads,
   because the view's `detail` is prose this module will not parse) and two more lenient (a
   change/delete grant on a type that does not exist yet takes nothing from anyone; `meta` label
   keys). When the view says `breaking` and nothing leads and nothing undescribed may withhold,
   `impactNote` names which of the two lenient gradings the diff contains; if neither, an
   `impact_unattributed` fact leads.
5. **Classified fields of a new type come from the kernel's resolution** (`classifiedFieldsOf`, over
   `resolvedClassifiedFields` and the proposal's own traits), never from the schema projection.
6. **The summary rides on every proposal read.** `changeSummaryFragment` adds `changeSummary` to
   `GET /v1/platform/design-reviews/{id}`, `GET /v1/ai/manifests/{id}` and the finished design job's
   poll, said from the diff that response already computed; absent when no differ is wired. The
   summarizer is injected (`summarizeChanges`), so the route layer stays free of the vocabulary.
7. **The AI paragraph is optional, on request, and written from the facts alone.**
   `POST /v1/platform/design-reviews/{id}/narrative` (reviewer roles) and
   `POST /v1/ai/manifests/{id}/narrative` (AI Studio roles) send the summary's sentences — never the
   manifest or the diff — through `AiAssist.complete` as `design_summary`, at
   `AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS.design_summary`. They require a principal that names a
   person (`principalUserId`; a bare api-key is 403 `principal_names_no_person`), record every call —
   answered or refused — with `buildAiActionRecorder` before answering and refuse with 503
   `ai_action_unrecorded` when the record throws, answer 503 `ai_unavailable` with no provider and
   503 `ai_audit_unavailable` with no audit trail, answer a refused call through
   `aiAssistRefusalOutput`, and refuse an empty answer as 502 `narrative_empty`. The response is
   `{narrative: {text, aiWritten: true, writtenFrom: "summary_facts", providerLabel, model},
   changeSummary}` — the facts it was written from, which the page then shows above it. The paragraph
   is never stored. The reviewer route answers for the **proposal's** tenant: its residency profile,
   its month and its audit scope apply, because the facts sent describe that tenant's design.
8. **The page shows facts first.** `components/DesignSummary.tsx` renders the headline, the basis and
   impact lines, "Read first", "Also changes", "Not described here" and (reviewer only) "About the
   proposal as a whole"; the button asks for the paragraph, which appears beneath, labelled "Written
   by AI from the facts above"; a refusal is one sentence naming it, with the facts unchanged.

Which parts are which: everything in 1–6 and 8 is deterministic and gives the exact answer; the model
is used only in 7, where the only thing it adds is prose.

## Alternatives considered

- **Let the model write the summary from the manifest or the diff.**
  - **Why not:** the facts would then be the model's, untraceable and able to omit a removal; the
    point of the feature is that a removal cannot be left out. Measured: every sentence the owner's
    example contains is derivable from the view with no judgement.
- **Restate the view's warnings.**
  - **Why not:** the warnings are a different audience's sentences and, measured, every first design
    carries breaking warnings for additions (destructive grants on new types), so leading with them
    tells a reviewer that nothing-removed is dangerous.
- **Read sensitive fields of new types off the schema projection.**
  - **Why not:** it reads own fields only; a trait-contributed `pii` field was missing in the test
    that pins it.
- **Parse `RelationChange.detail` to grade a modified link as the view does.**
  - **Why not:** it is prose; over-leading a modified link costs a reader a look, under-leading costs
    them a cascade they were not shown.
- **Store the AI paragraph on the proposal.**
  - **Why not:** it would become a second account of the design that outlives the facts it was
    written from; each ask is one recorded, budgeted call instead.

## Verification

Unit (operate-server): `design-change-summary.test.ts` 22 tests over real `erp-core`-extending
manifests through `diffFragment` with the real lineage — add (three types, sensitive fields, a
lifecycle, grants, a role, `removesNothing`, the `impactNote` naming both lenient gradings), remove,
retype, classification lowered and moved and raised, grant narrowed, link removed and link `onDelete`
changed, role removed, view added and view removed (census-only removal withholds "removes nothing"),
the re-declared inherited role listed as undescribed, a trait-contributed classified field on a new
type, an unchanged design, an incomparable diff, a lineage warning, unknown kinds, and source
traceability; every probe asserts `comparable` first. Mutation-checked eight ways, all caught
(relation weight, the census-removal clause, `between_sensitive`, the described-section guard, the
impact guard, new-type grant routing, warning rendering, the removed type's permission section).
`design-change-narrative.test.ts` 11 tests through the real `buildAiAssist` (facts not manifest in
the prompt, the proposal's tenant, record-before-answer, unrecordable, no audit, no provider, person
and role refusals, 404, residency and ceiling refusals recorded, empty answer, declared refusals).
Route tests for `changeSummary` on both GETs. operate-server: typecheck clean, 7,204 tests in 201
files. operate-web: typecheck, 219 tests in 14 files (4 new), `next build` green. testing: 825.

Live on PG 16 (catalog applied with `crossengin apply`, 1,001 statements; API as `crossengin_app`,
`superuser=f bypassrls=f`, owning nothing; `--store pg --ai-design --design-review
--require-design-review`; `LOCAL_LLM_BASE_URL` at a fake OpenAI-compatible server that answers a
canned manifest to the designer and a canned paragraph to the narrative), tenant user `erp_admin`,
reviewer `platform_admin`, both signed in by password:

- `POST /v1/ai/design` stored a real proposal through the real designer. `GET` review: 200,
  headline "Adds 3 record types (Rental, Asset, MaintenanceVisit); Rental.deposit is commercially
  sensitive; a Rental moves through 2 states: draft, approved; and 4 more changes; 1 change this
  summary does not describe; removes nothing.", `impact: breaking`, zero leads, `notCovered` = the
  designer's re-declared `erp_admin`, one risk finding. Tenant `GET`: the same headline, 0 risks.
- Narrative: reviewer 200 and tenant 200, `aiWritten: true`; the fake's log shows both prompts held
  the facts and no `manifestVersion`. Two `meta.audit_log` rows `ai.design_summary`, entity
  `ManifestProposal`, actor the person, tenant the proposal's, `{provider, model, outcome, tokens,
  cost}` and no content.
- Controls: a bare api-key 403 `principal_names_no_person`; the tenant on the reviewer route 403
  `forbidden`; the fake answering empty — 502 `narrative_empty` on both; a declared price of
  `1000:1000` with `--ai-feature-ceiling design_summary=0.001` — 422 `request_cost_ceiling`
  ("estimated at $0.9200" reviewer, "$0.8710" tenant: the reviewer's prompt carries the risk
  findings) while the GET still served the summary; a residency profile permitting `vendor:eu` with
  `--ai-provider-ref local:onprem` — 403 `ai-provider-residency-forbidden`, "nothing was sent". The
  fake saw exactly 4 narrative requests (2 answered, 2 empty), none from the refused arms; the audit
  log held `answered 4`, `request_cost_ceiling 2`, `residency_refused 2`.
- The OpenAPI document lists both routes with their declared 403/503 codes.

## Open questions

1. **Who pays for a reviewer's paragraph.** It is charged to the proposal tenant's monthly budget,
   because residency, budget and audit scope travel together in `AiAssist.complete`. A platform
   reviewer can therefore spend a tenant's month; a per-request reviewer budget needs `AiAssist` to
   split the charging tenant from the residency tenant.
2. **Section granularity.** A section counts as described when any sentence describes it, so a
   `workflows` change that both alters an existing lifecycle (described) and adds an orchestration
   workflow (not) lists nothing undescribed — the same limitation ADR-0388 measured for the view.
   `meta` is member-level; the others are not.
3. **The view's own grading.** The view rates every first AI design `breaking`; this summary explains
   why in `impactNote`, but the reviewer's chip still says breaking. Whether a destructive grant on a
   new type should be `additive` in the view is a decision for `manifest-diff.ts`.
4. **The schema projection reads own fields** (`manifest-view.ts`), which this summary now avoids for
   classification; the `SchemaView` the reviewer is shown still omits trait-contributed fields.
5. **The OpenAPI emitter declares only 403/503 route refusals**, so the 402, 404, 422 and 502 these
   routes answer are undeclared; and neither route declares its 200.
6. **An `answered` record does not say the answer was empty** (502 `narrative_empty` is recorded as
   `answered`, which is what the provider did).
