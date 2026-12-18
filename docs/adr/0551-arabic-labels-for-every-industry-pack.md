# ADR-0551: Every industry pack carries Arabic labels for what it declares, and one fence covers all eight

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0532 (the console in Arabic, and the manifest's `i18n` section served), ADR-0533 (the pharma pack, the first industry pack with its own labels), ADR-0523 (industry packs sold per company) |

## Context

ADR-0532 made the manifest's `i18n` section a served one: `localizeUiSchema` reads its bundles for
every label the console's UI schema carries, `erp-core` carries an Arabic label for every entity,
field, enum value, transition, department and role, and the extending packs inherit core's bundle
through `meta.extends`. ADR-0533 gave `erp-pharma` a bundle of its own.

The other six packs — retail, grocery, healthcare, construction, education and government — had no
bundle. Measured against `manifestLabelKeys` over each pack's own manifest, the keys core did not
already answer were 30 (retail), 17 (grocery, of which `field.product_id` is retail's), 45
(healthcare), 22 (construction), 37 (education) and 34 (government). A company sold one of those
packs and reading the console in Arabic saw the pack's own entities, fields, values, transitions and
roles in derived English beside Arabic core.

Four things were worse than English, because they were Arabic and wrong:

- **Core's generic word landed on a different meaning.** `Course.title` read *المسمى الوظيفي* (an
  employee's job title) and `Permit.fee_amount` read *الرسوم البنكية* (a bank's charge on a payment),
  because the lookup falls back from `entity.<E>.field.<f>` to `field.<f>` and only core's generic
  key existed.
- **Core's values agree with a masculine noun.** A visit (زيارة), a clinical observation (ملاحظة), a
  perishable lot (دفعة) and a citizen's case (معاملة) are feminine, so `مكتمل`, `معتمد`, `مستلَم` and
  `مغلق` read wrong on them; `value.open` (core: مفتوحة, for an opportunity) read wrong on a store.
- **Construction redefines core's `project_manager` role** and the merge replaced core's definition,
  so the role lost its Arabic label, while `role.project_manager.description` still came from core's
  bundle — in English as well as Arabic — describing a services-delivery role beside one that runs a
  construction project's work orders. That was live on the English console too.
- **The only coverage fence was per pack** (`erp-core`'s and `erp-pharma`'s `i18n.test.ts`), so a pack
  with no bundle had no fence at all, and a field added to one of the six would not have failed.

## Decision

**Each of the six packs gets an `i18n.ts` in ADR-0533's shape**: `ERP_<PACK>_ARABIC_LABELS`, a
`buildErp<Pack>I18n()` whose English twin is derived (`derivedEnglishLabel`, a module map, the role's
own English description), wired as the pack's `i18n` section and re-exported from its index. The
bundle carries only what the pack's ancestors do not, because an overlay's key replaces a base key in
the merge and a generic key here would relabel the ancestor's own entities too. Where an ancestor's
generic word is wrong for a pack entity, the label is given **entity-scoped**, which the lookup reads
first and which reaches nobody else. The one generic key a pack may restate is the description of a
role the pack itself redefines (construction's `project_manager`), because the role it describes is
then the pack's. Every role the six declare gains `label.ar`.

**The fence covers every built-in pack, resolved as the server serves it**:
`apps/operate-server/src/builtin-pack-labels.test.ts` iterates `BUILTIN_PACK_NAMES` through
`loadBuiltinPack` and, for each of the eight, asserts that

1. every key `manifestLabelKeys` asks for has an Arabic **and** an English label;
2. the two bundles hold one key set, every Arabic label contains an Arabic letter, and the `{name}`
   placeholders and the presence of an ICU `plural` argument agree between the English and Arabic of
   each key (vacuous today — no label carries either — and there so the first message that does is
   held to it);
3. every role has `label.ar` and `label.en`;
4. `localizeUiSchema(buildUiSchema(m), m, "ar")` — what `/v1/meta/schema?locale=ar` serves — has an
   Arabic letter in every entity label, singular, department, field label, enum label, transition
   label, role label and role description;
5. the pack's **own** bundle names only what the pack declares (an entity-scoped key must name a pack
   entity and a field, value or transition it has), and replaces no generic key its nearest parent's
   served bundle carries, except a redefined role's description.

It also asserts that `BUILTIN_PACK_NAMES` is exactly the eight packs the test builds, so a ninth pack
cannot be added to the server without being added here. The per-pack `i18n.test.ts` in each of the six
holds the pack's own bundle to the same inheritance rules against its ancestors' exported labels, as
`erp-pharma`'s did.

## Alternatives considered

- **Put the generic fence in `@crossengin/operate-runtime`**, beside `localizeUiSchema`'s own tests.
  - **Pros:** next to the function it exercises.
  - **Cons:** that package devDepends on three of the eight packs; adding five means a `package.json`
    and lockfile change, and it would build its own registry rather than use the server's.
  - **Why not:** `operate-server` already depends on all eight and `loadBuiltinPack` is the exact
    resolution the server serves, so the fence measures the served manifest rather than a copy of how
    it is composed.
- **A generic `labelKeyIsDeclared` helper in `@crossengin/kernel`'s `labels.ts`**, read by every pack's
  test.
  - **Pros:** one spelling of the stray-key rule instead of two (pharma's test and the fence).
  - **Cons:** a kernel export whose only callers are tests.
  - **Why not:** the fence is now the one place every pack's bundle is checked for strays; pharma's
    inline copy predates it and can be retired in a later change.
- **A test refusing Latin words in Arabic labels.** Written and withdrawn: core's labels legitimately
  carry standards' codes (`ACH`, `CRN`, `MOM`, `GCC`, …), so the test needed an allow-list — a
  maintained list nothing compares against anything.
- **Generic feminine value keys in core.** Changing core's `value.completed` and siblings to a
  gender-neutral form (*مكتمل/ة*) would relabel every core entity.
  - **Why not:** entity-scoped overrides reach only the entity whose noun disagrees, which is what the
    key convention exists for.

## Consequences

- **Positive:** a company on any built-in pack reads its whole console in Arabic. The wrong-meaning and
  wrong-agreement labels on pack entities are corrected without touching core, each in its bundle
  beside the reason core's word was wrong.
  Construction's `project_manager` shows its own description in English and Arabic. A field added to
  any pack without a label now fails one test, whichever pack it is.
- **Negative:** every manifest hash of the six packs changes (the `i18n` section is hashed), as
  ADR-0532's did for core. The per-pack tests repeat the inheritance rules the fence also checks.
- **Neutral:** labels only; no behaviour, route, permission or stored value changes. English labels
  are unchanged except construction's `project_manager` description, which was wrong.
- **Reversibility:** trivial — remove the `i18n` key from a pack and it falls back to core's bundle
  and derived English.

## Implementation notes

- New files: `packages/pack-erp-{retail,grocery,healthcare,construction,education,government}/src/i18n.ts`
  and `i18n.test.ts`; `apps/operate-server/src/builtin-pack-labels.test.ts`.
- Changed: each of the six packs' `pack.ts` (`i18n: buildErp<Pack>I18n()`), `index.ts`
  (`export * from "./i18n.js"`) and `roles.ts` (`label.ar`).
- Grocery's ancestors are retail and core, so its bundle must replace neither's generic keys.
- Verified: each pack's tests and typecheck; `operate-runtime`'s suite (83 files) and
  `operate-web`'s i18n tests; `operate-server`'s full suite; the fence passes for all eight packs and,
  mutation-checked, fails on retail **and** grocery (which inherits it) when retail's
  `field.store_id` label is removed. `localizeUiSchema` output for one resolved pack per vertical
  (Store, SalesOrder, PerishableLot, Encounter, Observation, Subcontractor, Project, Course,
  Enrollment, Case, Permit and every pack role) was read end to end.

### Terms that are judgement calls, for a native-speaker reviewer

| Pack | Key(s) | Chosen | Alternatives considered |
|---|---|---|---|
| retail | `cashier` role | أمين الصندوق | كاشير (common in Gulf speech) |
| retail | `value.cart` | في سلة التسوق | سلة |
| retail | `value.placed` | مُقدَّم | مؤكَّد |
| retail | `Store.account_id`, grocery `Supplier.account_id`, construction `Subcontractor.account_id` | الحساب المرتبط | core's حساب العميل, which is wrong for a supplier |
| grocery | `Supplier` | موردو الأغذية | المورّدون (collides with core's `Vendor`) |
| grocery | `PerishableLot` | الدفعات سريعة التلف | تشغيلات (pharma's word for a batch) |
| healthcare | `Encounter` | الزيارات / زيارة | المواجهات السريرية (literal, rarely used) |
| healthcare | `value.inpatient` | تنويم | داخلي (Egyptian usage) |
| healthcare | `clinician` role | الممارس الصحي | الطبيب المعالج (too narrow: nurses record observations) |
| healthcare | `field.mrn` | رقم الملف الطبي | رقم السجل الطبي |
| construction | `value.framing` | هياكل إنشائية | نجارة هيكلية |
| construction | `value.masonry` | أعمال البناء بالطوب | أعمال البلوك (Gulf site usage) |
| construction | `foreman` role | رئيس العمال | فورمن (site usage) |
| education | `field.student_number` | الرقم الجامعي | رقم الطالب (school rather than university) |
| education | `module.student-information` | شؤون الطلاب | نظام معلومات الطلاب |
| education | `value.fall` … `value.winter` | الخريف، الربيع، الصيف، الشتاء | الفصل الأول/الثاني/الصيفي (Gulf universities number terms) |
| education | `Enrollment` status `active` | قيد الدراسة | نشط (core's) |
| government | `Case` | المعاملات / معاملة | القضايا (reads as a legal case), الحالات (social-services) |
| government | `case_worker` role | موظف المعاملات | باحث اجتماعي (only for benefits cases) |
| government | `value.revoked` | مسحوب | ملغى (core's `cancelled`, which would make two values read alike) |

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A native-speaker review of the judgement calls above, ideally one Gulf and one Egyptian reviewer per vertical. | Product | 2027-01-31 |
| The AI designer still writes no Arabic labels for a tenant's own design (ADR-0532's open end), so a design extending one of these packs reads its own additions in English. | AI | 2027-02-28 |
| Retire `erp-pharma`'s inline stray-key check now that the fence carries one. | Engineering | 2027-01-31 |
| The starter chart's account names are English records (ADR-0532), unchanged here. | Finance | _open_ |

## References

- ADR-0532, ADR-0533, ADR-0523.
- `packages/kernel/src/manifest/labels.ts` (the key convention and lookup).
- `packages/operate-runtime/src/ui-schema.ts` (`localizeUiSchema`).

## Addendum: the merge (2026-12-18)

The fence held through the merge with pharma's new `LogisticUnit` (ADR-0549 carries its labels in the
pack's `i18n.ts`) and ADR-0546's alias slugs, with no label added here. The English twins are derived
from `derivedEnglishLabel`, which now pluralises with the route slugs' rule ("Currencies", not
"Currencys"). Verified live: `/v1/meta/schema?locale=ar` for a retail company served Arabic labels on
57 of 57 entities and 500 of 500 fields, on both stores.
