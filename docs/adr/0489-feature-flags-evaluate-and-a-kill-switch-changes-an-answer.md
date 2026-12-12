# ADR-0489: Feature flags evaluate, and a recorded kill switch changes an answer

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-12 |
| **Authors** | CrossEngin platform |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0336 (nothing evaluates a flag), ADR-0300 (the flag store), ADR-0335 (the targeting-rule store), ADR-0415 (the SLO loop's kill switch, never released), ADR-0313 (record a privileged write before it lands), ADR-0331 (the viewer is the credential; claim versus gap), ADR-0375 (a judgement with no case left), ADR-0334 (503 versus 403) |

## Context

Register P1.15 and ADR-0336: **nothing in the workspace evaluated a feature flag.** `@crossengin/feature-flags`
modelled every ingredient (`isFlagActive`, `isFlagInEnvironment`, `parseDefaultValue`, `findActiveKillSwitch`,
`chooseTargetingRule`, `computeStableBucket`) and composed none; `FLAG_EVALUATION_REASON_PRODUCERS` answered
`"none"` for all 17 reasons. The only `evaluateFlag()` was in `packages/deploy/src/feature-flags.ts`, a second,
incompatible flag subsystem (4 kinds against 7, `hash*31` bucketing against FNV-1a, six colliding exported
names) with **zero importers** — re-measured: the only references to `packages/deploy`'s module were its own
test, its `index.ts`, and prose in `pg-unreachable-stores.ts`. And the SLO loop's kill switch (ADR-0415) was a
row nothing read: `KILL_SWITCH_ENFORCEMENT_GAP.enforced` was `false` and the `[slo]` line said so.

The owner's decisions: keep `@crossengin/feature-flags` as the model and add the evaluator there; delete
`packages/deploy`'s copy; serve flags from the three Postgres stores that already exist, behind opt-in routes;
make a recorded kill switch change an evaluation's answer; give a switch a release route.

Three measurements before designing changed the shape:

1. **Two targeting outcomes had no reason.** An `all_users` rule matching, and a multivariate/percentage-rollout
   flag serving a variant by its own weights, were both inexpressible — every reason in `EVALUATION_REASONS`
   was either terminal or a rule-kind it was not. `percentage_bucket_match` was the near miss and is wrong for
   the second: `FlagEvaluationSchema` requires it to name a rule, and a flag-level bucket has none.
2. **`chooseTargetingRule` failed open on an exclusion it could not evaluate.** A `custom_predicate` condition
   (nothing evaluates a predicate string) and a `segment_match` with no resolver both answered `false`, so an
   *exclusion* rule of either kind read as "this principal is not in the withheld cohort" — the flag served to
   exactly the people it was written to keep out. There is no segment table and no predicate evaluator, so
   this was every such exclusion in every deployment that would ever evaluate.
3. **The kill-switch contract already demands four-eyes for two trigger kinds**, and a co-trigger distinct from
   both the arming and the triggering user, so a one-request "activate a switch" route cannot produce a valid
   `manual_admin` switch at all.

## Decision

**The evaluator.** `evaluateFlag(lookup, context, {rules, killSwitches, now, segmentResolver})` in
`@crossengin/feature-flags` (`evaluate.ts`), pure, returning a `FlagDecision`. Precedence:
scope (another tenant's flag is `flag_not_found`) > kill switch > status (`FLAG_STATUS_EVALUATION`, a total
map; `draft` answers `default_returned`) > expiry > environment > targeting (first match, `RULE_MATCH_REASON`
a total map over the ten rule kinds) > the flag's own rollout bucket > default. Every input it cannot establish
is a `FlagInputFault` value, never `[]`: an unreadable switch list read as empty would serve a flag somebody
killed. Every refusal to answer is `error_returned_default` serving the default, never a throw, so one bad row
costs one key. `FLAG_KIND_SERVES` refuses a rule or variant value a flag's kind cannot carry (a boolean flag
answering `"yes"`); a kill switch's value is deliberately not checked.

It returns a decision and not a `FlagEvaluation`, which is a deviation from the brief, argued: an
`fev_…` id, a measured latency and a request id are facts about a *recording*, and a pure function asked for
them can only invent them. `toFlagEvaluation(decision, facts)` builds the record, and its test parses a record
for every scenario — the proof that every decision is representable against the contract's reason ↔ field
refinements. Nothing writes one: `meta.feature_flag_evaluations` keeps no writer (ADR-0336's 124 TB/yr).

Bucketing is unchanged FNV-1a (`computeStableBucket`), pinned by four known-answer vectors computed
independently. The rollout tier buckets principal, then tenant, then session, salted with the flag's own id.

**Two reasons added**, appended so stored meaning is untouched: `all_users_match` (a rule-match reason,
requires the rule) and `rollout_bucket_match` (requires a variant, refuses a rule). The catalog's
`meta.feature_flag_evaluations.reason` CHECK is widened to match, so `pg-value-set-domains.ts`' `mirrors`
equality holds.

**`chooseTargetingRule` gained `unevaluable`** (required, `null` when nothing stopped the walk) and
`isConditionEvaluable`: an inclusion it cannot evaluate is skipped, an exclusion stops the walk and the
evaluator answers `error_returned_default` with `exclusion_unevaluable`. Fail closed.

**The producer census is tested against the evaluator, not asserted.** `FLAG_EVALUATION_REASON_PRODUCERS` is
`"none" | "evaluate_flag"`; the reserved `stored_flags` / `declared_flags` are deleted with the decision taken
(ADR-0375). `evaluate.test.ts` runs one scenario per reason with no segment source and requires the produced
set to equal the set mapped `evaluate_flag` — mutation-checked: flipping `segment_match` fails it. Two reasons
stay `"none"`: `segment_match` (no segment source anywhere) and `custom_predicate_match` (no predicate evaluator).

**Served from the stores.** `evaluateStoredFlag` (`feature-flags-pg`) reads the flag by key, the active
switches and the resolved rules in the caller's tenant scope through the stores' inclusive reads; a row the
contract refuses becomes that key's error (`FlagRowUnreadableError` is new, so a single-row refusal is typed
apart from an unreachable database), and an unreachable database propagates.

**Routes** (`--flag-routes`, `apps/operate-server/src/flag-routes.ts`):

- `POST /v1/meta/flags/evaluate` — up to 100 keys, for the caller's own context. **The context comes from the
  credential**: a body naming a tenant, principal, attributes or environment is 400, not ignored (a client
  asserting its own attributes could target itself into a cohort). The one client input is `sessionId`, which
  grants nothing a client does not already have. Server-derived principal attributes are exactly
  `primaryRole` and `principalKind`; there is no tenant-attribute source, so `tenant_attribute_*` rules match
  nothing yet. Granted by `--flag-evaluate-role` (fail-closed). A database failure is 503 for the whole request.
  Not recorded.
- Under `--flag-admin-role` (classified a platform authority in `ROLE_OPTION_IS_PLATFORM_AUTHORITY`):
  list, read (flag + targeting survey + active switches), create (always `draft`), update (`updatedAt`-guarded),
  status, add rule (row first, then the flag's list — between the two the row is `rule_unreferenced`, which
  evaluates past, where the other order would be `rule_missing`, which refuses the flag), detach rule, arm a
  switch, trigger an armed switch, release a switch. Every write is recorded in `meta.audit_log` **before** it
  lands and refused 503 when it cannot be (ADR-0313); the actor is the credential's person, and a credential
  naming nobody is refused `principal_names_no_person`. `?tenantId=` names the scope of a path id.
  A condition this deployment cannot evaluate is refused at authoring (`condition_unevaluable`).

**Four-eyes: not on every enablement, decided and argued.** The contract already decides it per flag:
`requiresFourEyesToToggle`, chosen by the flag's author and forced for `kill_switch` kinds. Imposing it per
environment would decide a question the model decides per flag, and a flag change is reversible in one recorded
write. Where it *is* declared: a status change is refused after `draft` (`four_eyes_required`) because there is
no pending-change store, and the refusal names the kill switch as the four-eyes path; the declaration is a
ratchet (an update cannot turn it off). A switch of a `REQUIRES_FOUR_EYES` kind, or any switch on such a flag,
is armed by one person and triggered by another (`four_eyes_same_principal` refuses the arming person);
`PostgresKillSwitchStore.trigger` is the guarded `armed → triggered_active` write. `automated_metric_breach` is
the SLO loop's alone and an operator cannot arm one.

**A recorded kill switch changes an answer.** `KILL_SWITCH_ENFORCEMENT_GAP.enforced` is `true`, naming the
evaluator and the route. The `[slo]` rollback line is per deployment: `killSwitchApplied` is true only when the
switch is stored **and** `--flag-routes` is mounted with an evaluate grant. The release route closes ADR-0415's
"never-released switches accumulate" for an operator; the SLO engines' own `releaseActive` on recovery is
unchanged.

**Deleted**: `packages/deploy/src/feature-flags.ts` and its test (zero importers, verified); the callerless
declarations for `PostgresFeatureFlagStore` and `PostgresTargetingRuleStore` in both
`pg-unreachable-stores.ts` and `subsystem-survey.ts`, with `surveyFlagSubsystem` and its three findings (all
retired), and `pg-unreachable-stores.ts`' second-list comparison (`auditCallerlessFlagLists`), which had no list
left to compare — a fence over an empty declaration fences nothing. One vacuity floor moved 5 → 4 with that
reason written beside it.

## Alternatives considered

- **Return `FlagEvaluation` from `evaluateFlag` as briefed.** Refused: three of its fields are recording facts a
  pure function would have to invent; the split keeps the record honest and still proves representability.
- **Map `all_users` to an existing reason.** Every candidate is false (`custom_predicate_match`) or terminal
  (`fallthrough_to_default` means *no rule matched*). A new reason costs a catalog CHECK widening on a table
  with no writer — provable as a widening (ADR-0363), so `apply` plans it.
- **Model the flag-level rollout as a `percentage_bucket` rule.** Then the owner's precedence
  (targeting > rollout) collapses into one tier, and a flag's variant weights would be served by nothing.
- **Default the deployment's environment to `production`.** Refused: a staging deployment would serve every
  production-only flag. `--flag-environment` is required with the routes.
- **Accept declared custom attributes in the evaluation body.** Deferred, not refused forever: an attribute a
  client asserts is a targeting decision it makes about itself; a declaration (which attributes, from which
  trusted source) is a design the owner has not taken.
- **Four-eyes for every production toggle via an `approvedBy` body field.** Refused: an attestation typed by the
  first person is not a second person, and the contract already carries the per-flag declaration.

## Verified live

PG 16 on a throwaway cluster, catalog applied by `crossengin apply --confirm` (994 statements, 0 failed), the
server running as `crossengin_app` (`NOSUPERUSER NOBYPASSRLS`, owns 0 tables) via `deploy/postgres/roles/app-role.sql`,
`--store pg --pack erp-core --flag-routes --flag-environment production --flag-evaluate-role erp_viewer
--flag-admin-role platform_admin`. Three viewer principals: p1, p2 in tenant A, p3 in tenant B; buckets predicted
from `computeStableBucket` against the real flag id as 9979, 7473, 9863.

- Boot printed the `[flags]` line. `GET /v1/meta/openapi` lists all ten paths.
- Platform `percentage_rollout` flag, variant `on` at weight 5000, activated: p1 ×3 and p2 ×3 each
  `fallthrough_to_default false` (both buckets ≥ 5000). PATCH to weight 8000: p1 ×3 still `fallthrough` (9979),
  p2 ×3 `rollout_bucket_match true` (7473) — stable across calls, and the two principals differ as predicted.
- Rule `specific_principals [p1]` at priority 1: p1 `specific_principal_match true` (the rule beats the rollout),
  p2 unchanged.
- Single-person switch (`vendor_outage`): p1 and p2 both `kill_switch_active false` with the switch id; released
  by a second admin → both back to their prior answers; releasing again → 409 `kill_switch_not_active`.
- `manual_admin` switch: armed (p2 unaffected while armed); trigger by the arming admin → 403
  `four_eyes_same_principal`; by the other → 200 with `triggeredBy` = armer, `coTriggeredBy` = second; p2 then
  `kill_switch_active`; released → restored.
- **The SLO loop's write path**: a switch built by `planKillSwitchActivation` and stored by
  `PostgresKillSwitchStore.record` as `crossengin_app` (`automated_metric_breach`, platform scope) — p1, p2 and
  p3 (other tenant) all `kill_switch_active`; released through the route → p2 back to `rollout_bucket_match`.
- Isolation: a tenant-B flag `globex.beta` answered `default_returned true` to p3 and `flag_not_found` to p1;
  the platform flag answered p3 `fallthrough_to_default` (inclusive read, not `flag_not_found`). Reading the
  tenant flag on the admin route without `?tenantId=` → 404. As `crossengin_app` under tenant B's context with
  no platform grant, `UPDATE meta.feature_flags … WHERE key='checkout.new_flow'` → `UPDATE 0`.
- Refusals: a principal-less api-key creating a flag → 403 `principal_names_no_person`; an evaluation body
  naming `tenantId` → 400 `context_from_credential`; an evaluation by `platform_admin` (no evaluate grant) → 403.
- Owner-side: 12 `meta.audit_log` rows across the nine operations, tenant-B flag rows filed under tenant B, the
  rest platform; `meta.feature_flag_evaluations` held **0** rows after 28 key evaluations; the three switch rows
  carry the arming, co-triggering and releasing users.

Tests: `feature-flags` 187, `feature-flags-pg` 219, `operate-server` 6915 on the full run (35 of them `flag-routes`), plus 8 `cli`
tests added after it, `testing` 825, `kernel` 986, `observability-runtime` 226, `observability-runtime-pg` 176, `deploy` 129;
typecheck clean on each; lint clean on the changed files.

## Open questions

1. **No pending-change ledger**, so a `requiresFourEyesToToggle` flag cannot be paused or archived over HTTP —
   only killed. `meta.feature_flag_changes` with a `recordWithin(tx, …)` seam is the shape (ADR-0336 named it).
2. **The audit row is written before the store write**, so a write that then 409s leaves a row claiming a change
   that did not land (ADR-0313's ordering; the alternative leaves a landed change unrecorded). The `after` carries
   the attempted change; nothing marks it as refused.
3. **No tenant-attribute source**: `tenant_attribute_*` rules match nothing. `meta.tenants`' tier and region are
   the wrong vocabulary (register P2.8); a declared attribute source is a product decision.
4. **Evaluation cost**: three transactions per key, up to 100 keys — 300 round trips at the ceiling. A batched
   read is the obvious next step if a client asks for many flags per request.
5. **An armed switch cannot be cancelled**: `KILL_SWITCH_TRANSITIONS` has no `armed → released`, only
   `armed → expired`, and nothing expires one. An abandoned arm lingers inert.
6. **`operate-web` does not read flags.** Exposing evaluated flags on `UiSchema` needs a declared key list per
   deployment and a decision about who may see which flag; not cheap, left.
7. **`KILL_SWITCH_ENFORCEMENT_GAP`** keeps its name for its importers although it now records enforcement; a
   rename is mechanical across three packages.
8. The compose passes none of the new flags; whether a reference deployment should mount `--flag-routes` is
   P0.3's per-flag question (clause 6 — it changes nothing until a flag exists, so it is cheap to default on).
