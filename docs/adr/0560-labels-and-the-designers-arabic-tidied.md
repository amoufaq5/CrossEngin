# ADR-0560: Labels and the AI designer's Arabic, tidied

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-19 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0558 (the AI designer labels its design in Arabic — Q1, Q3 and Q4 close here), ADR-0546 (route slugs and the deprecated alias — Q6 closes here), ADR-0551 (every built-in pack carries Arabic labels), ADR-0532 (the manifest's `i18n` section served), ADR-0494 (the design in plain language) |

## Context

Five small items left open by three earlier ADRs, all about labels.

1. **A stored design could fail to read back because of the order its keys were stored in** (ADR-0558
   Q1). The translation-bundle schema compared every language's bundle against the *first* bundle in
   the object. A proposal is stored as JSONB, and JSONB orders keys itself (`ar` before `en`), so a
   design whose English bundle held fewer keys than its Arabic one passed when it was written and was
   refused every time it was read back. ADR-0558 worked around it in the designer by completing the
   English bundle; the cause stayed. Measured live before this change (below): a tenant's active
   design stored that way was logged as `stored manifest invalid` and the tenant was served the
   deployment's 54-entity pack instead of its own 57 entities.

   The ADR-0558 open question placed this in the kernel. It is not there: the schema is
   `TranslationBundleSchema` in `@crossengin/i18n`, which the kernel's manifest type uses through
   `TenantI18nConfigSchema`.

2. **Irregular English plurals** (ADR-0546 Q6). Route slugs and English labels share one plural rule,
   which handled only the regular endings, so an entity named `ContactPerson` was served at
   `/v1/contact-persons` and titled "Contact Persons".

3. **The pharma pack carried its own copy of the stray-key check** (ADR-0551). The workspace fence in
   `apps/operate-server/src/builtin-pack-labels.test.ts` applies the same rule to every built-in pack.

4. **A role the designer grafts into a design, and the parent does not declare, read by its
   identifier** (ADR-0558 Q4). The graft wrote `label: { en: "platform_admin" }`, so the console
   showed `platform_admin` in English and Arabic alike.

5. **Nothing told a reviewer when a design gave two fields of one entity the same label** (ADR-0558
   Q3). Such fields cannot be told apart on the form.

## Decision

1. **A bundle is compared against the declared default locale, never against the first one stored.**
   `TenantI18nConfigSchema` (which carries `defaultLocale`, default `en`) now applies the cross-locale
   rule itself, against `defaultLocale`: every other bundle must hold every key the default bundle
   holds, and may hold more — the same rule as before for a manifest written English-first, and the
   same answer whatever order the keys come back in. Its `translations` field is the bundle's shape
   only (`TranslationBundleShapeSchema`), so the rule is applied once. The standalone
   `TranslationBundleSchema`, which has no declared default, compares against `en` when the bundle has
   one, and otherwise requires every locale to hold the same keys. One function,
   `translationKeyGaps(bundle, referenceLocale)`, holds both rules, and neither reads storage order.

   The designer's `normalizeDesignI18n` keeps completing the English bundle, because that is what makes
   the schema name an Arabic gap for a key the design labels in some other language. Its comment no
   longer claims the key order matters.

2. **Irregular plurals are applied to labels and slugs alike, from a table limited to words with one
   earlier spelling.** `IRREGULAR_ENGLISH_PLURALS` in the kernel (`person` → `people`, `life` →
   `lives`, `equipment` → `equipment`, 28 words) is read by `pluralEnglishWord`, which both
   `entityPluralWords` and `resourceSlug` use, so a collection keeps one spelling in its path and on
   its page. Every word in the table is one the regular rules would have pluralised by appending `s`
   — a test holds every entry to that. So the only path an entity named by such a word was ever served
   at is its name plus `s`, and ADR-0546's `resourceSlugAlias` already serves exactly that as a
   deprecated alias: `/v1/contact-persons` keeps working, with the `Deprecation` header, beside
   `/v1/contact-people`. Words with two earlier spellings (`analysis`: `analysiss` before ADR-0546,
   `analysises` since) are left to the regular rules, because one alias cannot keep both working.

   No route in any built-in pack moves: no entity name in the eight packs contains a word the table
   holds (measured over 93 entity names), and a new fence fails if one ever does.

3. **The pharma pack's inline stray-key check is retired.** The workspace fence builds the pack's own
   manifest, reads the same Arabic bundle (`buildErpPharmaI18n` uses `ERP_PHARMA_ARABIC_LABELS` as
   its `ar` bundle, which the pack test still asserts) and applies the same rule, allowing one extra
   generic key (`module.general`). The pack keeps its check that every label is Arabic.

4. **A bare graft gets a label in both languages.** `graftedRoleLabel` gives the operator roles a
   deployment grants by default a name (`platform_admin`: "Platform Administrator" / "مسؤول المنصة";
   `erp_admin` matching core's own label; `tenant_admin`), and any other role a title-cased English
   label and an Arabic label carrying its identifier ("مشغّل النشر (ops_lead)"). When the design has
   an `i18n` section, its description `role.<r>.description` is added to every bundle that lacks it,
   in Arabic for an Arabic-script locale and in English otherwise, so the Arabic page shows no English
   description under an Arabic label. A role the parent declares still takes the parent's definition
   whole, as ADR-0558 decided.

5. **The review page lists fields an entity labels identically in one language.**
   `designLabelCollisions(manifest)` reads each field's label as the console does (the entity-scoped
   key, else the generic one), only from what the design's bundles state, and compares after trimming
   and folding case and Unicode form. The platform review route answers it as `labelCollisions` on
   every proposal read — `[]` is the claim that there are none — and `/platform/reviews` shows a
   "Fields sharing a label" panel when the list is not empty. It is a note for the reviewer, never a
   refusal: two fields may share a word on purpose.

## Alternatives considered

- **Keep the first-key rule and sort keys before comparing.**
  - **Pros:** one line.
  - **Cons:** the reference would then be whichever locale sorts first (`ar`), which inverts the rule
    for every English-first manifest: English would have to hold every Arabic key.
  - **Why not:** the manifest already declares which language is the default; ask it.

- **Require every bundle to hold the same keys.**
  - **Pros:** order-free and needs no reference.
  - **Cons:** refuses manifests that validate today, where a non-default bundle holds an extra key.
  - **Why not:** it tightens a rule nobody asked to tighten. It is kept only for a standalone bundle
    with no `en`, where there is no reference to use.

- **Irregular plurals on labels only, slugs unchanged.**
  - **Pros:** no route ever moves.
  - **Cons:** a collection's path and its page title disagree again, which ADR-0546 fixed.
  - **Why not:** with the table limited to words whose old spelling is the name plus `s`, the existing
    alias covers every path that changes, so nothing breaks.

- **A full irregular table, with several aliases per entity.**
  - **Pros:** `analysis` → `analyses` and the like.
  - **Cons:** the alias map, the alias routes, the OpenAPI document and the console's `legacySlug`
    each hold one alias per collection; all four would change.
  - **Why not:** no shipped entity needs it.

- **Refuse a design whose fields share a label.**
  - **Why not:** sharing a word can be deliberate, and the reviewer is the person who can tell.

## Consequences

- **Positive:** a stored design reads back whatever order its keys are in; a tenant's own entity named
  `ContactPerson` is spelled "Contact People" on its page and in its path; a grafted operator role
  reads in Arabic; a reviewer sees fields that would be indistinguishable on the form.
- **Negative:** a manifest declaring `defaultLocale: "ar"` is now checked against its Arabic bundle,
  where before it was checked against whichever bundle came first; a manifest whose other bundles lack
  keys of the Arabic one would now be refused. No shipped pack declares a default other than `en`,
  and the designer's spec never names `defaultLocale`, so a design takes the default `en` unless the
  model writes otherwise.
- **Neutral:** a tenant design with an entity named by a word in the irregular table gets a new path,
  with its old one served as a deprecated alias.
- **Reversibility:** each part is a few lines and can be reverted alone. Removing an entry from the
  irregular table moves that entity's path back, and the new spelling would then have no alias.

## Implementation notes

- `packages/i18n/src/bundle.ts`: `TranslationBundleShapeSchema`, `translationKeyGaps`,
  `translationKeyGapMessage`, `DEFAULT_REFERENCE_LOCALE`; `TranslationBundleSchema` reads them.
  `packages/i18n/src/tenant-config.ts` applies the rule against `defaultLocale`.
- `packages/kernel/src/manifest/labels.ts`: `regularEnglishPlural`, `IRREGULAR_ENGLISH_PLURALS`;
  `pluralEnglishWord` reads the table first, preserving case (`Person` → `People`, `PERSON` →
  `PEOPLE`), and uses `Object.hasOwn` so `constructor` is not mistaken for an entry.
- `packages/operate-runtime/src/slugs.ts`: comments only; `resourceSlug` and `resourceSlugAlias` needed
  no change.
- `apps/operate-server/src/ai-design.ts`: `graftedRoleLabel`, `withGraftedRoleDescriptions`.
- `apps/operate-server/src/design-labels.ts`: `designLabelCollisions`; `design-review-routes.ts` adds
  `labelCollisions` to the proposal read. `apps/operate-web/lib/reviews.ts` and
  `app/platform/reviews/page.tsx` render it; strings are in `lib/i18n/messages/{en,ar}/diffView.ts`.
- No catalog, `node.ts`, `cli.ts`, `compile.ts` or `openapi.ts` change.

Verified:

- Unit tests in every touched package, typecheck clean in each, and `next build` of the console.
  Mutation checks: reading the first locale as the reference in `TranslationBundleSchema` fails two
  tests, and in `TenantI18nConfigSchema` one; adding `analysis: "analyses"` to the table fails the
  table's invariant; raising the collision threshold to three fails two.
- Live on PG 16, in compose order (`crossengin apply`, 1041 statements; the app role), the API as the
  confined `crossengin_app` role on `--store pg` with `--per-tenant-manifests`. A tenant's active
  design was stored with a one-key English bundle beside a 22-key Arabic one, JSONB order `ar`, `en`.
  With this change the tenant was served its own 57 entities, `?locale=ar` gave every entity an
  Arabic label, `/v1/contact-people` answered 200 and `/v1/contact-persons` 200 with
  `deprecation: @1797552000`, and the review route answered
  `labelCollisions: [{entity: "ContactPerson", locale: "ar", label: "الاسم", fields: ["full_name",
  "nickname"]}]`. With the previous `@crossengin/i18n` built in its place, the same row logged
  `stored manifest invalid: … locale 'en' is missing key 'entity.Customer' present in 'ar'`, the
  tenant was served the deployment's 54 entities, and `/v1/contact-people` was 404. Each of the eight
  built-in packs, booted on `--store memory`, served `?locale=ar` with no non-Arabic entity, field,
  enum value, transition, department or role label. The cluster was deleted afterwards.
- Not verified live: the grafted role's labels through a real design run (unit-tested through
  `designManifest` with a scripted provider).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should `analysis`-type words (two earlier spellings) get irregular plurals, which needs more than one alias per collection in the alias map, alias routes, OpenAPI document and console? | Engineering | When a design asks for one |
| `designLabelCollisions` reads fields only; should transitions and enum values that share a label within one entity be listed too? | Engineering | 2027-02-01 |
| A tenant's own design page (AI Studio) shows no collisions — only the platform reviewer's page does. Worth showing the tenant before they submit? | Product | 2027-02-01 |
| `apps/operate-server/src/ai-design.ts` reports six lint errors at the base commit (five `no-unnecessary-type-assertion` against a recorded count of four, and one `no-base-to-string`); unchanged by this ADR, and the suppression count wants re-recording. | Engineering | Next lint sweep |

## References

- ADR-0558, ADR-0546, ADR-0551, ADR-0532.
- PostgreSQL documentation, JSON types: `jsonb` does not preserve key order.
