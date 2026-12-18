# ADR-0558: The AI designer labels its design in Arabic

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0532 (the console in Arabic, and the manifest's `i18n` section served), ADR-0535 (the designer marks money — the shape this follows), ADR-0551 (every built-in pack carries Arabic labels), ADR-0493 (revising a design), ADR-0494 (the design in plain language), ADR-0361 (field aperture) |

## Context

ADR-0532 made the manifest's `i18n` section served: `localizeUiSchema` reads it for every label
`/v1/meta/schema?locale=ar` carries, under the key convention in `@crossengin/kernel`'s
`manifest/labels.ts`. ADR-0551 gave all eight built-in packs Arabic for everything they declare and
fenced it. ADR-0532 recorded the gap that remained: **the AI designer writes no Arabic labels.**

Measured before this change: `DESIGN_SPEC` did not name the `i18n` section at all, the worked example
had no bundle and its two roles carried `label: { en }` only. So a tenant that designed its own record
types read them — names, fields, statuses, actions and its own roles — in English derived from the
identifiers, inside an otherwise Arabic console. Worse than English in one place: a design field the
parent pack also labels generically took the parent's word, and core's `field.title` is an employee's
*job title* (ADR-0551), so a design's `ServiceVisit.title` would have read المسمى الوظيفي.

Two further defects surfaced while closing it:

- **A grafted operator role lost its labels.** `ensureRolesInManifest` adds the deployment's design
  roles (`erp_admin`, …) to every design as a bare `{ label: { en: "erp_admin" } }`. Roles merge by
  key with the overlay winning, so after any activation the tenant's own `erp_admin` read by its
  identifier, in English and Arabic alike.
- **A one-sided English bundle could not be stored.** Found live, not offline:
  `TranslationBundleSchema` holds every bundle to the *first* bundle's keys, and a proposal is stored
  as JSONB, which orders keys itself (`ar` before `en`). A design whose `en` carried fewer keys than
  its `ar` validated in the designer and was refused by every later read of the stored row — the
  reviewer's diff read `lineage_unresolved` with `locale 'en' is missing key 'entity.Trip' present in
  'ar'`.

## Decision

1. **The spec teaches the section** (`designLabelSpecLines`, three lines): every entity's plural and
   singular, every field, enum value and transition by its **entity-scoped** key
   (`entity.<E>.field.<f>`, `entity.<E>.field.<f>.value.<v>`, `entity.<E>.transition.<t>`), every role
   description, every module the design names; Arabic script; every role label `{ en, ar }`;
   `translations.en` optional, carrying only an English label the identifier gets wrong. With a parent
   in play it says why a bare generic key is refused.

2. **The worked example carries it.** Its `i18n.translations.ar` labels all eighteen keys entity-scoped,
   its roles carry `ar`, and `en` carries the one label the derived English gets wrong
   (`entity.ServiceVisit.transition.start` → "Start visit"). The example is what the model copies most
   closely (ADR-0535's reason).

3. **One rule, `designLabelIssues`, feeds a corrective retry** (`cross_validation_failed`, like
   `moneyMarkerIssues`). Over the design's own manifest it reports, one issue per entity naming every
   missing key: no Arabic label for an entity, singular, field, enum value or transition; a role the
   model wrote with no `label.ar` or no description; an Arabic label containing no Arabic **letter**
   (digits and punctuation of the Arabic block do not count); under a parent, a generic key
   (`field.x`, `value.x`, `transition.x`, `module.x`) the parent's bundle already carries, which would
   relabel the parent's own records; and a key naming nothing the design declares. Coverage counts the
   design's own Arabic bundle only — never the parent's generic word, whose meaning may differ — except
   a department and a shared role's description, whose meaning is the same wherever it lands. A role
   the server grafted is excused: the model did not write it. The rule runs **after** the revision
   removal check, so a revision that dropped a field it may not drop is told to put it back rather
   than to delete the label it left behind.

4. **Required of every design, not only of a tenant that "uses Arabic."** Measured what the repository
   knows about a tenant's language: the console's language is a cookie per *browser* (ADR-0532), every
   console on every deployment offers the Arabic switch, and the one tenant setting that names a
   locale (`settings.defaults.locale`) has no reader anywhere. There is nothing to gate on, and all
   eight built-in packs are held to Arabic for the same reason.

5. **`normalizeDesignI18n` completes English.** Every key any bundle carries is given an `en` entry —
   the model's own where it wrote one, else the English the console derives anyway (`derivedEnglishLabel`,
   a role's own description, a department's own name), the twin every built-in pack builds — and `en`
   goes first. With `en` holding every key, the schema then refuses any other bundle that lacks one,
   naming the Arabic gap, and the stored row parses in any key order.

6. **A grafted operator role keeps the parent's definition.** `DesignParentPack` gains a required
   `labels` (the parent's resolved translations and role definitions), built by one
   `designParentPackOf(manifest, jobs)` that both parent spellings now call (`tenant-serving.ts` and
   `node.ts`). `ensureRolesInManifest` takes the parent's role definition for a role the parent
   declares; a role it does not declare (`platform_admin` over core) is grafted bare, as before.

7. **The reviewer sees the Arabic.** `projectManifestView` carries each entity's Arabic plural and
   singular, each field's Arabic label and enum value labels, each transition's and role's, and a
   count; the console's `SchemaView` shows them beside the identifiers, marked `lang="ar" dir="rtl"`.
   The plain-language summary gains `labels_changed` — "Names the new record types in Arabic
   (Vehicle: المركبات, Trip: الرحلات)", with a count of labels still missing — and describes the
   `i18n` section member by member like `meta`, so a change to its currency, timezone or weekend is
   still listed as not described.

8. **A revision keeps and extends labels.** Its prompt says so, and the rule enforces it: what a
   revision keeps must stay labelled, and what it adds must be. A base designed before this change
   gains its labels on its first revision. The base's size bound also reads the script-aware token
   estimate (`revisionBaseTokens`), because the character bound prices Arabic at 3.5 characters a token
   where the estimator prices it at about two.

## Alternatives considered

- **Require Arabic only where a tenant uses it.**
  - **Pros:** no output cost for an English-only company.
  - **Cons:** nothing records which tenants those are (decision 4).
  - **Why not:** a gate on an unread setting would decide by a value nobody maintains.
- **Count the parent's generic labels as coverage.**
  - **Pros:** fewer labels for the model to write.
  - **Cons:** core's `field.title` is a job title and its `transition.close` a fiscal close; an Arabic
    label with the wrong meaning is worse than English (ADR-0551).
  - **Why not:** the cost is a handful of keys per entity; the meaning cannot be checked.
- **Let the model write both bundles in full.**
  - **Pros:** no server normalisation.
  - **Cons:** doubles the label output for English nobody needs, and a model that forgets one key
    produces a row that cannot be stored.
  - **Why not:** the derived English is exactly what the console shows without a bundle.
- **Fix `TranslationBundleSchema` to compare against the default locale rather than the first key.**
  - **Pros:** removes the ordering hazard at its source.
  - **Cons:** changes validation semantics in `@crossengin/i18n` for every manifest; packs already
    carry equal key sets and are unaffected.
  - **Why not:** out of this slice's scope; recorded as an open question.
- **Silently drop a stray label key instead of refusing it.**
  - **Why not:** under a parent a stray key can relabel the parent's records; the server would be
    guessing which intent to honour. A retry naming the key is honest and cheap.

## Consequences

- **Positive:** a tenant's own record types, fields, values, actions and roles read in Arabic in the
  Arabic console; a design can no longer relabel the parent's records; the operator role keeps its
  labels after activation; the reviewer reads the Arabic before approving.
- **Negative:** output cost. The example's compact JSON goes from 3,049 to 4,031 characters, about
  874 → 1,193 estimated tokens (+37%, the estimator's pessimistic Arabic ratio). The system prompt grows
  2,387 characters with a 51-name parent and core's jobs (12,950 → 15,337), about 680 input tokens per
  attempt. A typical design stays well inside the default 8,192 output tokens; a large design on a host
  that lowered `OPERATE_AI_MAX_OUTPUT_TOKENS` to 4,096 may now truncate where it did not.
- **Negative:** a design whose model forgets a label costs one more model call.
- **Neutral:** stored designs are unchanged; a revision is how one gains labels.
- **Reversibility:** remove the label call from the loop and the spec lines; stored labels stay valid.

## Implementation notes

- New: `apps/operate-server/src/design-labels.ts` (+ test). Changed: `ai-design.ts` (example, spec,
  parent pack, graft, loop order, base token bound), `design-revision.ts`, `manifest-view.ts`,
  `design-change-summary.ts`, `design-review-routes.ts` (optional mirror fields), `tenant-serving.ts`,
  `node.ts` (the parent literal now calls `designParentPackOf`), `operate-web`'s `SchemaView.tsx` and
  one catalog key in each language.
- `packages/testing/src/strategy/entity-field-aperture.ts` declares `designLabelIssues` as an
  `incomplete` reader: it asks for the design's own fields, the set `manifestLabelKeys` asks for, and
  not a trait's, because `buildUiSchema` shows no trait field; the stray-key check reads
  `resolvedFieldNames`, so labelling a trait field is not refused.

## Verification

- **Offline:** `design-labels.test.ts` (21), `ai-design.test.ts` (169), `manifest-view.test.ts` (41),
  `design-change-summary.test.ts` (25), `tenant-serving.test.ts`, `node.test.ts`; the example passes
  the rule standalone and as a child of every built-in pack as the server serves it. Mutation-checked:
  removing the loop's label check, counting the parent's generic word as coverage, removing the
  restatement check, the English completion, the inherited graft, ordering labels before removals,
  describing all of `i18n`, and the token bound each fail a named test.
- **Live**, PG 16 in compose order (extensions, `crossengin apply --confirm` 1,040 statements,
  `app-role.sql`, `document-indexes`), the API as `crossengin_app` (`superuser=f bypassrls=f`) with
  `--store pg --ai-design --require-design-review --design-review --per-tenant-manifests` and
  `LOCAL_LLM_BASE_URL` at a stub OpenAI-compatible model answering a fleet design extending
  `operate-erp/core` without labels until a corrective names a missing Arabic label:
  - the first attempt was refused with a corrective listing every key per entity and the role; the
    second (only an Arabic bundle) was stored with `en` completed;
  - the tenant's and reviewer's pages showed the Arabic names and the summary sentence "Names the new
    record types in Arabic (Vehicle: المركبات, Trip: الرحلات)"; activation before approval was
    `403 review_required`; approved by a second principal; activated;
  - `/v1/meta/schema?locale=ar` for the tenant served `Vehicle` as المركبات, `Trip.title` as عنوان
    الرحلة (not core's job title), the enum and transition labels in Arabic, `fleet_manager` as مدير
    الأسطول, `erp_admin` with core's Arabic label and description, and core's `Invoice` unchanged;
  - control: a model that never labels failed after three attempts with no proposal stored.
  - **The live run found decision 5's defect** (the JSONB key order) in the first build; the second
    build closed it and the run above is the second.
- **Not verified live:** the revise route (it needs the async design mode), a real model, and
  `next build` of the console (typecheck and tests only).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should `TranslationBundleSchema` compare bundles against the default locale rather than whichever key comes first, removing the storage-order hazard for every manifest? | CrossEngin engineering | 2027-01-31 |
| Should a deployment be able to declare which locales a design must carry (e.g. a third language), now that the rule names Arabic? | CrossEngin engineering | 2027-01-31 |
| No one reviews the model's Arabic for meaning; a reviewer reads it. Should the reviewer's page flag labels the model wrote identically for two different fields? | CrossEngin engineering | 2027-02-28 |
| A grafted role the parent does not declare (`platform_admin` over core) still reads by its identifier; should the graft carry a label? | CrossEngin engineering | 2027-01-31 |

## References

- `packages/kernel/src/manifest/labels.ts`; `packages/i18n/src/bundle.ts`.
- ADR-0532, ADR-0535, ADR-0551, ADR-0493, ADR-0494.
