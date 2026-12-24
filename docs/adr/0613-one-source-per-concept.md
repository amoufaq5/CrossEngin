# ADR-0613: One source per concept, and an explicit map where two genuinely differ

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0337, ADR-0340, ADR-0341, ADR-0353, ADR-0354, ADR-0489, ADR-0567 |

## Context

Register item P3.2 listed seven concepts the workspace models several times over. A second spelling
of a concept is a place for two copies to drift, and where two copies genuinely differ, the first
code that bridges them will choose a mapping at its own call site. Each concept was re-measured
against the tree before anything was changed.

1. **Data classification**: five declarations. Four were the same six values
   (`@crossengin/types`' `DATA_CLASSIFICATIONS`, plus `DATA_CLASSES` in `jobs`, `dr` and
   `ml-training`). The fifth, `data-lineage`'s `DATA_CLASSIFICATIONS`, shares `public` and `internal`
   and then differs (`confidential`, `pii_personal`, `phi_protected`, `regulated_financial`).
2. **Environment**: three sets that do not nest. `deploy`'s `ENVIRONMENTS` has `local` and no
   `sandbox`, `feature-flags`' `FLAG_ENVIRONMENTS` has `sandbox` and no `local`, and `finops` wrote
   their union inline. Inside `feature-flags`, `FlagEvaluationSchema.environment` restated
   `FLAG_ENVIRONMENTS` as an inline literal.
3. **ABAC**: nine declarations. `views`' `PermissionVerdict.requiresAbac` had no producer and no
   reader anywhere. It also kept the name of the field ADR-0340 deleted from `@crossengin/auth`'s
   decision, on that ADR's own rule that such a field must not survive under its old name.
   `workflow-engine`'s `ABAC_CHECK_GUARD.policyKey` bounded the policy key with a literal `200`
   rather than `auth`'s `MAX_ABAC_POLICY_KEY_LENGTH`.
4. **Feature flags**: ADR-0489 deleted `packages/deploy`'s flag module, so only one vocabulary is
   left. Measured: no `FLAG_KINDS`, evaluator or targeting rule exists outside
   `@crossengin/feature-flags`. Its residual is item 2's inline environment enum.
5. **Runbooks**: two contracts, `dr`'s `RunbookSpec` and `incident-response`'s `RunbookExecution`,
   joined by one id pattern spelled three times: `dr` (`[0-9]`), `incident-response` (`\d`) and the
   catalog's CHECK on `meta.incident_runbook_executions.runbook_id`.
6. **`Accept-Language`**: two parsers, `@crossengin/i18n`'s `negotiateAcceptLanguage` and
   `@crossengin/api-gateway`'s `parseAcceptLanguageHeader`/`selectResponseLanguage`. Neither has a
   non-test caller, and they disagree on `*` (one drops it, one keeps it as a tag), on `q=0` (both
   kept it) and on tag case.
7. **Outbound webhooks**: modelled three times: the sdk's `whk_` endpoints, the manifest's
   `outbound.webhook` integration, and the notifications `webhook` channel. ADR-0567 built delivery
   on the sdk's model (`WEBHOOK_EVENTS`, `signWebhookDelivery`, `WEBHOOK_DELIVERY_STATUSES`), so that
   one is live.

## Decision

The rule has three parts. Converge to one source by **importing**, never by copying. Where two
declarations genuinely differ, write the mapping as a **total map with a test**. Delete a
**callerless second spelling** of live code (ADR-0337's test).

**Data classification.** `jobs`, `dr` and `ml-training` now declare
`export const DATA_CLASSES = DATA_CLASSIFICATIONS`, imported from `@crossengin/types/meta-schema`.
The public names (`DATA_CLASSES`, `DataClass`, `DataClassSchema`) are unchanged, so no consumer moves.
`DataClass` stays written as `(typeof DATA_CLASSES)[number]` rather than as an alias of the imported
type. This is because `pg-column-bindings.ts` resolves a field type only in that form: the first draft
aliased the type, and that rule reported `meta.files.data_class` as unresolved. `data-lineage` keeps
its own vocabulary and gains
`LINEAGE_CLASSIFICATION_OF_FIELD_CLASSIFICATION`, a total map from the kernel's six classes to its
six, with the inverse derived from it. The test asserts four things:
- the map covers every field class;
- it is a bijection onto the lineage set, so the inverse is exact;
- a class is regulated in the graph exactly when it is `pii`, `phi` or `regulated` in the kernel;
- no audit-required class ranks below one that is not.

Two entries are judgements, and the map's comment names them: `commercial_sensitive` →
`confidential`, and `regulated` → `regulated_financial`. The second is narrower in name than the
class it receives.

**Environment.** `FlagEvaluationSchema.environment` reads `z.enum(FLAG_ENVIRONMENTS)`. `finops`
names its union `COST_ENVIRONMENTS` and adds `COST_ENVIRONMENT_ORIGIN`, a total map saying which
vocabulary declares each member (`deployment`, `flag_evaluation` or `both`). Its test, which imports
`deploy` and `feature-flags` as dev dependencies only, asserts three things:
- the union is exactly theirs;
- the origin of every member is right;
- the two vocabularies really do not nest, so a union is needed at all.

The value-set declaration for `meta.cost_attribution.environment` now names
`@crossengin/finops:COST_ENVIRONMENTS`. The domain resolver reads `z.enum(X)` and not a named
schema's `.nullable()`, so the old ref `CostAttributionRecordSchema.environment` stopped resolving.

**ABAC.** `requiresAbac` is deleted from `PermissionVerdictSchema`. `ABAC_CHECK_GUARD.policyKey` is
bounded by `MAX_ABAC_POLICY_KEY_LENGTH` (still 200), so `workflow-engine` now depends on
`@crossengin/auth`. That adds no cycle: `auth` depends only on `types`.

**Runbooks.** `dr` exports `RUNBOOK_ID_PATTERN`, and `incident-response` imports it, gaining a
dependency on `dr`; `dr` depends only on `residency`. The catalog CHECK cannot import, so
`incident-response`'s test asserts that the CHECK equals
`runbook_id ~ '${RUNBOOK_ID_PATTERN.source}'` (with `@crossengin/kernel` as a dev dependency).

**`Accept-Language`.** `@crossengin/i18n` exports `parseAcceptLanguage`, the one parser, and
`negotiateAcceptLanguage` reads it. `api-gateway`'s two functions are deleted, and a comment in their
place says where negotiation lives. The parser now drops a `q=0` entry, which RFC 9110 §12.4.2 makes
"not acceptable" rather than a preference. That is a behaviour change in a function with no caller.
`api-gateway` keeps its zero-workspace-dependency property: nothing there imports `i18n`.

## What was deliberately left duplicated

- **The outbound-webhook models.** The sdk's model is the live one. The `outbound.webhook`
  integration is a declaration in the manifest's `integrations` section, which no request path reads
  (P1.2). The notifications `webhook` channel has no addressable recipient. Removing either changes a
  catalog CHECK (`notification_dispatches.channel`) or a manifest section's accepted shape. Choosing
  which model a tenant-authored webhook declaration should feed is a product decision.
- **`auth.RoleDefinition.abacAttributes`** (`Record<string, string>`, no producer, no reader). It is
  part of the manifest's `roles` schema. Deleting it would strip the field from stored tenant designs
  and change their `manifestHash`. ADR-0341 named it as the natural home for a role-level attribute
  default, which nothing merges yet.
- **`search.PermissionTagInput.abacAttributes`** (`string | number | boolean` values). `search` has
  no importers outside manifest validation and no dependency on `auth`. Retyping it would buy nothing
  until something calls `deriveSessionTags`.
- **The other ABAC attribute shapes**: `auth.Principal.abacAttributes` (`Record | null`), the gateway's
  `ResolvedPrincipal.abacAttributes` and the membership record's. These are one value at three layers
  with deliberately different optionality (ADR-0341's `null` versus `{}`), not three vocabularies.
- **`residency`'s `RESIDENCY_DATA_CLASSES`** (`pii_basic`, `pii_strict`, `gxp_record`) and
  **`forensics`' evidence sensitivity.** They answer different questions (which residency rule
  applies, and how an evidence item is handled) and were not in P3.2's count.
- **The catalog's literal value-set CHECKs**, such as `meta.lineage_nodes.classification`. ADR-0353
  refused deriving CHECKs from enums, and `pg-value-set-domains.ts` keeps them equal.
- **`operate-web`'s own `Accept-Language` reading** (`lib/i18n/locale.ts`). That app has no workspace
  dependencies, so it cannot import `i18n`.

## Alternatives considered

- **One shared environment constant in `@crossengin/types`.** This would make three packages depend
  on a union two of them must not accept: a deployment is never `sandbox`, and a flag is never
  evaluated in `local`. The union belongs to the one package that spans both.
- **Rename `data-lineage`'s classes to the kernel's.** That would change three catalog CHECKs and the
  graph's sensitivity order, and it would erase a distinction (`regulated_financial`) the graph
  draws. The map is cheaper and states the decision.
- **Move the `Accept-Language` parser into `api-gateway`.** `i18n` owns the locale vocabulary the
  answer is drawn from, so the parser belongs there.

## Consequences

- **Positive:** four concepts now have one source each, and each place where two vocabularies meet
  has a tested, total map.
- **Negative:** six new workspace dependency edges (`jobs`, `dr`, `ml-training` and `data-lineage`
  → `types`; `workflow-engine` → `auth`; `incident-response` → `dr`) and three dev-only edges. Each
  is in the lockfile.
- **Neutral:** no request-path behaviour changes. The only behaviour change is `q=0` handling in a
  parser with no caller.
- **Reversibility:** each step is local and can be reverted independently.

## Implementation notes

Verified by running the tests and typecheck of every changed package and every direct consumer:
`types`, `jobs`, `dr`, `ml-training`, `data-lineage`, `feature-flags`, `finops`, `auth`,
`workflow-engine`, `views`, `incident-response`, `i18n`, `api-gateway`, `testing` (the value-set and
column-binding rules), `files`, `security`, `observability`, `workflow-runtime`, `dr-runtime`,
`incident-response-runtime`, `api-gateway-runtime`, `workflow-signal-bridge`, `kernel` and `pack-erp-core`. No SQL, auth or request path
changed, so there was no live Postgres check.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Does a kernel `regulated` field belong in the graph as `regulated_financial`, or does the graph need a non-financial regulated class? Nothing bridges the two today, so the map's answer is unexercised. | Product | 2027-03-31 |
| Which of the three webhook models should a tenant-authored `outbound.webhook` declaration feed? | Product | 2027-03-31 |
| Should `RoleDefinition.abacAttributes` become a merged role-level default, or be deleted with a manifest migration? | Product | 2027-03-31 |

## References

- Register item P3.2 in `CLAUDE.md`.
- RFC 9110 §12.4.2 (quality values).
