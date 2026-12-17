# ADR-0532: The console speaks Arabic, right to left

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0418 (request failures), ADR-0447 (web CSP), ADR-0478 (operate-web tests), ADR-0495 (refusal catalog), ADR-0388 (manifest sections) |

## Context

The console (`apps/operate-web`) was English only. Every string a person read was an English
literal inside a component, the refusal catalog was English, and the labels for what a manifest
declares (entities, fields, enum values, roles, transitions, departments) were derived from the
identifiers on the client (`due_date` → `Due Date`). The manifest's `i18n` section existed — merged
across lineage, validated, hashed — and was read by no request path (`MANIFEST_SECTION_REACH` said
`unread`). A Gulf customer needs the whole console in Arabic, laid out right to left, with English
still available to the person who prefers it.

Four constraints shaped the work. Every page is a client component and fetches its data in the
browser; the CSP is `font-src 'self'`; the server must not translate (it renders many visitors'
pages concurrently); and nothing about Arabic may be a convention a later component can forget —
the repo's own rule is that a property a reviewer must remember is a property that decays.

## Decision

**Where the choice lives.** Two cookies, `ce_locale` (`en` | `ar`) and `ce_digits` (`latn` |
`arab`), one year, `SameSite=Lax`, `Secure` on https, written by the language and digit switches in
the shell and on the sign-in page. With no cookie the language comes from `Accept-Language`
(q-values honoured; any `ar-*` tag answers Arabic), and digits default to Western (`latn`), because
Gulf business documents overwhelmingly print Western digits. The root layout reads both and writes
`<html lang dir data-digits>`; a change reloads the page, because module-level labels and the
document direction are fixed at load. The choice is **per browser, not per user**: there is no
server-side preference column, and that is recorded below as open.

**Who translates.** The client, never the server. `lib/i18n` holds one English catalog split into
64 area files (1,512 keys) and an Arabic catalog of the same keys, each Arabic area typed
`TranslationOf<typeof en>` so a missing or extra key is a compile error. `tr(key, params)` returns a
string and `trn(key, params)` a React node; both read the language off `document.documentElement`.
`LocaleGate` renders the console in the browser only, so nothing language-dependent is ever rendered
on the server — which removes both the cross-visitor leak a server-held "current language" would
have and the hydration mismatch an English server render followed by an Arabic client render would
have. Messages carry `{param}` placeholders and, where a count decides the wording, the five Arabic
plural forms (`one`, `two`, `few`, `many`, `other`) chosen by `Intl.PluralRules`. In right-to-left
text each interpolated value is wrapped in FSI/PDI isolates, and money and dates are left-to-right
isolated, so a Latin identifier or an amount inside an Arabic sentence cannot reorder it.

**Numbers, money and dates.** Intl tags are `ar-u-ca-gregory-nu-latn|arab` and `en-US` (or
`en-US-u-nu-arab` for an English reader who asked for Arabic-Indic digits). The Gregorian calendar
is pinned, because the books are kept in it. Amounts keep the currency's own decimals through
`Intl.NumberFormat`'s currency handling; `localizeDigits` converts digits and in-number separators
(٫ ٬) for strings the API formats.

**Fonts.** IBM Plex Sans Arabic is self-hosted at build time through `next/font`, exactly as Inter
is, so `font-src 'self'` stands; it is second in the stack, so Latin draws in Inter and Arabic in
Plex in either language.

**Layout.** Every physical direction class in the console became a logical one (`ms`/`me`,
`ps`/`pe`, `start`/`end`, `text-start`, `border-s`) by codemod; directional arrows are mirrored by
the catalogs (a forward `→` is `←` in Arabic and a back `←` is `→`), with a test refusing an Arabic
message that keeps the English arrow.

**The manifest's labels.** The `i18n` section is now served. `labels.ts` in `@crossengin/kernel`
defines the keys and `manifestLabel` looks them up most specific first
(`entity.<E>.field.<f>` → `field.<f>`, the same for enum values and transitions, plus
`entity.<E>`, `entity.<E>.singular`, `module.<slug>`, `role.<r>.description`, with a role's label
in `RoleDefinition.label[locale]`). A key the requested locale lacks falls back to the derived
English, never to another locale and never to the bare identifier. `localizeUiSchema` in
`@crossengin/operate-runtime` applies it per request: the console fetches
`/v1/meta/schema?locale=ar` and gets entity, field, enum-value (`enumLabels`), transition, role and
department (`moduleLabel`) labels in Arabic, with `locale` and `labelLocales` saying what it got;
identifiers are untouched. `erp-core` carries 662 Arabic labels — all 54 entities in both numbers,
every field, enum value, transition, department and role — in Gulf business Arabic, and the
extending packs inherit them through `meta.extends`' existing `i18n` merge.
`MANIFEST_SECTION_REACH.i18n` is `served`.

**Refusals.** `lib/refusal-catalog-ar.ts` gives every one of the 509 refusal codes an Arabic
sentence and remedy, and `explainRefusal` picks the catalog by language.

**What enforces it.** Five tests, each failing on the next forgotten case:

- the two message catalogs hold the same keys, the same placeholders, the same edge spacing and the
  same plural shape;
- every Arabic message is Arabic (fewer than 40 deliberately unchanged codes such as `ISO 4217`),
  holds no run of three English words outside backticks, and points its arrows the Arabic way;
- a TypeScript-compiler scan (`literal-scan.ts`) over every page, component and library file finds
  **zero** user-visible English literals — JSX text, string attributes like `placeholder`/`title`/
  `aria-label`, and strings handed to the render — with `// i18n-exempt: <reason>` the only escape;
- the Arabic refusal catalog holds exactly the English catalog's codes, so a new refusal code with
  no Arabic fails (beside ADR-0495's rule, which already fails a code with no English);
- `erp-core`'s labels cover every entity, field, enum value, transition, department and role, name
  nothing the pack does not declare, and every role has an Arabic label.

**The AI designer is not taught to write Arabic labels.** A design's labels would be one more
section the model writes per entity, field and value — roughly doubling the output a design costs,
against a per-request ceiling — and a design that extends `erp-core` already inherits its Arabic for
everything it does not redefine. Its own new entities fall back to derived English. Recorded as
open.

## Alternatives considered

- **Server-rendered translation (next-intl or a request-scoped locale).**
  - **Pros:** text in the first HTML byte.
  - **Cons:** every page fetches its data in the browser and opened on a loading state anyway, so
    the gain is a heading; and a server holding the language per request is exactly where one
    visitor's language leaks into another's page.
  - **Why not:** `LocaleGate` makes the leak impossible rather than avoided.
- **Translation keys equal to the English text.**
  - **Pros:** no key names to invent.
  - **Cons:** an English wording change silently orphans its Arabic, and two identical English
    strings in different contexts cannot be translated differently.
  - **Why not:** stable keys plus a parity test catch both.
- **Per-user language stored on `meta.users`.**
  - **Pros:** follows a person across browsers.
  - **Cons:** a catalog column, a route and a migration for a choice a cookie already makes; and the
    sign-in page has no user yet.
  - **Why not now:** recorded as open; the cookie is the browser default either way.
- **Labels translated in the console from a client-side table.**
  - **Pros:** no server change.
  - **Cons:** a tenant's own activated manifest, or an industry pack, could never carry its own
    Arabic; and the manifest already had an `i18n` section nobody read.
  - **Why not:** labels belong to the manifest that declares the thing.

## Consequences

- **Positive:** the console is fully usable in Arabic, right to left, with Western or Arabic-Indic
  digits; a string or a refusal code added without Arabic fails a test; a pack or a tenant's
  manifest can carry its own labels.
- **Negative:** every page now renders per request (the layout reads a cookie), so the static
  prerendering the console had is gone — harmless for a console that fetches in the browser, and it
  makes a CSP nonce available that ADR-0447 could not use. The console's first paint is a blank
  shell until the client renders. A change of language or digits is a page reload.
- **Changes to the manifest-diff census:** `i18n` is `served`, so a translation change now reads as
  a section that may withhold — over-reporting, which is the safe direction for the reviewer.

## Implementation notes

- `apps/operate-web/lib/i18n/` (catalogs, translator, locale, preferences, literal scanner, tests),
  `components/{LocaleGate,LanguageSwitch,DisplayPreferences}.tsx`, `app/layout.tsx`,
  `lib/refusal-catalog-ar.ts`, `lib/format.ts`, `lib/schema.ts`; about 66 console files had their
  literals replaced by `tr`/`trn` and 34 their physical classes made logical.
- `packages/kernel/src/manifest/labels.ts`, `sections.ts` (`i18n: "served"`);
  `packages/operate-runtime/src/ui-schema.ts` (`localizeUiSchema`, per-locale memo), `compile.ts`;
  `packages/pack-erp-core/src/i18n.ts`, `pack.ts`, `roles.ts`.
- `test-runner-config.test.ts`' ceiling on `operate-web`'s tracked TypeScript files rose from 140 to
  290: the catalogs added about 130 files.
- Two English catalog figures were stale and are now unnumbered: "the 21 starter ledger accounts"
  and "27 ledger accounts" (the chart is 28 since ADR-0522).

## Verification

- **Tests.** `apps/operate-web`: 2,937 tests (catalog parity, Arabic-or-unchanged, arrows,
  plurals, digits, the literal scan over every console source at zero findings, the Arabic refusal
  catalog's parity and shape), `tsc` and `next build` clean. `@crossengin/kernel` label lookup and
  section reach, `@crossengin/operate-runtime`'s `localizeUiSchema` (Arabic labels, identifiers
  untouched, English and unknown locales unchanged, `?locale=ar` through the handler),
  `@crossengin/pack-erp-core` label coverage and `@crossengin/pack-erp-retail` inheritance.
- **Sweep.** `pnpm -r build && pnpm -r typecheck && pnpm -r test`: build and typecheck green;
  29,184 tests passed and 2 failed, both in `apps/operate-server`'s `manifest-section-survey.test.ts`
  pinning `i18n` as unserved — the literal this increment changes. Corrected, that package re-ran
  7,550 of 7,550.
- **Live.** Postgres 16.15, the catalog applied by `crossengin apply`, the API as the confined
  `crossengin_app` (`[pg] row-level security: role crossengin_app is confined`) with the shipped
  compose's flags, the console from `next start`, a real tenant, user and password through the
  documented bootstrap, sign-in through the login form in Chromium. In Arabic and English at 1280
  and 390 px: sign-in, home, the invoice list, an invoice, the create form with its validation
  errors, aging, settings, agent requests and the platform console — 36 pages with
  `lang`/`dir` right, no horizontal overflow, and no page errors (one console 404, for
  `/favicon.ico`, which the console has never had). The Arabic pages show no English outside data
  (customer names, document numbers, currency codes, the ledger account names the starter chart
  created, format examples), the product name, and the "English" switch itself. Separately:
  Arabic-Indic digits on aging, an Arabic refusal for marking a part-paid invoice paid, and the
  phone navigation drawer open in both languages.
- **What the live run found and fixed.** A transition button rendered `label → target` with a raw
  state code and an English-pointing arrow, and the record's back link pointed forward in Arabic;
  the scan could not see either because an arrow is not English, so a bare `←`/`→` in JSX text is
  now its own finding kind and `forwardArrow()`/`backArrow()` choose by direction. Aging buckets
  were codes (`current`, `90+`); settings showed `default`, `half_up` and `IFRS` as codes; tenant
  tier and region were codes; one region label (`Asia-Pacific`) and a reference picker's
  placeholder (an entity identifier) escaped the scan, which now reads any value landing in a
  `label`/`title`/`description`/`placeholder` property, through conditionals. Section counts and
  badges ignored the digit choice and use `formatCount` now. And at 390 px the sidebar took 256 of
  390 pixels in both languages, so below `md` it is a drawer opened from the shell bar.

## Open questions

1. **Industry packs' own entities stay English.** healthcare (`Patient`, `Encounter`,
   `Observation`), retail (`Product`, `Store`, `SalesOrder`, `OrderLine`), grocery (`Supplier`,
   `PerishableLot`), construction (`Project`, `WorkOrder`, `Subcontractor`), education (`Student`,
   `Course`, `Enrollment`) and government (`Citizen`, `Case`, `Permit`), plus their own roles,
   transitions and departments. Where a pack redefines a core entity (retail's `SalesOrder`,
   construction's `WorkOrder`) the core label still applies to the entity name and shared field
   names; the pack's own fields fall back to derived English.
2. **The language is per browser.** A person on a second browser starts from that browser's
   `Accept-Language`.
3. **The AI designer writes no Arabic labels** (see Decision).
4. **Server refusal `detail` sentences stay English.** The console shows its own Arabic sentence
   for every known code; a free-text `detail` the server adds is shown as sent.
5. **Raw codes interpolated into messages stay codes** — an operation id, a role name the manifest
   does not label, an API path.
6. **The `app/api` route handlers' own error bodies are English**; the console maps each to its
   catalog sentence where it knows the code.
7. **A translation change is over-reported** by the manifest-diff census as possibly withholding.
8. **The starter chart's ledger account names are English records.** They are data the chart
   writes when a workspace is created; an Arabic workspace reads "Cash and bank" in its account
   picker. Writing them in the workspace's language at creation is a provisioning change.
9. **Numbers the API returns as text** (a record's decimal fields) are shown as sent, so they do not
   follow the Arabic-Indic digit choice; amounts and dates the console formats do.
10. **Native date inputs** draw their placeholder (`mm/dd/yyyy`) from the browser's own language.
