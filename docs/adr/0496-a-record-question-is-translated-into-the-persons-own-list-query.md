# ADR-0496: A record question is translated into the person's own list query

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0314, ADR-0345, ADR-0359, ADR-0471, ADR-0485, ADR-0492 |

## Context

An owner wants to type "unpaid invoices over 90 days from German customers" and get the list. The
list API already answers that kind of question in a grammar: `?field=v`, `?field[op]=v` over eight
operators (`FILTER_OPS`), `?sort=`/`?order=`, and `?q=` over the searchable fields, with every
surface an entity serves derived by `listConfigForEntity` and parsed by `parseListQuery`. What a
person lacks is the translation from their sentence into that grammar.

Measured before designing:

- **The list parser silently ignores a key that names no field of the entity.** Against resolved
  `erp-core`'s `Invoice` config, `parseListQuery` answers `filters: 0, unserved: []` for
  `account.country=DE`, `account_id.country=DE` and `country=DE`. Its own doc comment says why it
  ignores such a key (`?utm_source=x` names nothing); for a *translated* query that is the widening
  ADR-0359 refuses, because the reading would claim a narrowing the list never applied. So the
  parser cannot be the only check on a model's answer.
- **The grammar cannot reach across entities.** `Invoice`'s filterable fields are
  `invoice_number, account_id, state, total, currency, due_date, credit_note_of`; `account_id` is a
  reference to `Account`, and `Account.country` is filterable on `Account`'s own list but cannot be
  named from `Invoice`'s (no dotted key exists in the grammar). "From German customers" is therefore
  not expressible as one list query.
- **`erp-core` has no filterable `datetime` field** (51 entities, 45 with a filter surface, 17 with a
  sortable one; the filterable temporal fields are all `date`). A `datetime` path is still needed for
  any manifest that exposes one.
- **The prompt a full role sees is ~14,400 characters** (51 entities for `erp_admin`, measured live),
  ~4,500 for `hr_manager` (8 entities).

## Decision

The model **translates**; it never sees a record. `POST /v1/ai/record-query` with
`{"question": "…"}` answers a validated list query and a plain-language reading of it, and the client
opens the ordinary list with the person's own credential — so RBAC, row filtering, field redaction
and the withheld-addressing guard apply exactly as if the person had typed the filter.

**What is model judgement and what is deterministic.** Choosing the entity, the fields, the operators
and the values is the model's (it is reading language). Everything else is code:

1. **Only entities the person may list are offered** (`RecordQuerySurface.listableFor`). The same
   `rbacCheck` over the same permission map, roles, principal-role reader and ABAC layer the list
   handler builds, with the handler's own rule that a record-bearing deferral at the list position
   filters rows rather than refusing (ADR-0345). A test calls every real list handler as five roles
   and asserts an entity is offered **iff** its handler does not answer 403.
2. **Per compiled server.** The surface is a field of `CompiledOperateServer` (with an
   `OperateHttpServer` getter) and the route resolves it per request through the gateway cache — the
   job runner's reason: a tenant serving its own activated manifest is asked about its own entities
   (ADR-0314). A refused tenant manifest is a 503, never the deployment's surface.
3. **Every key and value is validated before the parser sees it** (`validateRecordQueryAnswer`): the
   entity must be offered; only `sort`, `order`, `q` and filter keys are accepted (`limit`, `cursor`,
   `fields`, an own `__proto__` key that zod's record drops, a dotted key — all `param_not_allowed`);
   a filter key must name a field of the entity (`field_unknown`), one its list filters
   (`filter_not_served`), with a served operator (`filter_operator_not_served`) that applies to the
   field's type (`operator_not_for_field`: `contains` on text only, ranges on number/date/time, no
   equality on a `datetime`); each value must be of the field's type — an enum member, a calendar
   date, a decimal, `true`/`false` (`value_invalid`); and a reference or uuid value must **appear in
   the question**, because the model never sees a record and so cannot know an id
   (`value_not_in_question`). A sort the list would silently replace with its default is refused
   (`sort_not_served`). Then the real `parseListQuery` runs over exactly what the client will send,
   as the arbiter: an unserved surface or a different filter count is a refusal
   (`parse_disagreement` is that backstop and has no input reaching it today; a test names every
   other member's producer).
4. **Relative dates are the server's.** The model writes `@today`, `@today-90d`, `@today+2w`,
   `@today-3m`, `@today-1y`; the server resolves them on the calendar (a month step clamps to the
   month's end) against its own clock in the workspace's `defaults.timezone`, or UTC when unset or
   unresolvable — and the reading says which. On a `datetime` field a day resolves to the instant it
   begins in that zone (two passes, so a daylight-saving day is right).
5. **What could not be applied is said, never dropped.** The model lists such phrases in `unapplied`
   with its reason; the response and the console show them under *Not applied — the list may include
   records these parts would have excluded*. A number of rows ("top 5") goes there too: `limit` is not
   offered, because the console's list pages and would show more than the reading promised.
6. **The reading is built from the validated query alone** ("Invoice records where state is one of
   sent or overdue and due date is before 2026-09-14, sorted by due date descending. Dates are
   relative to today, 2026-12-13 in UTC, because the workspace sets no timezone: @today-90d is
   2026-09-14."), so it cannot describe a filter the list will not apply.

The ADR-0492 rules: the route requires a credential naming a person (`principalUserId`; a bare
api-key is `principal_names_no_person`, before anything is sent); the call goes through
`AiAssist.complete` under the `record_query` ceiling ($0.05) and is recorded by
`buildAiActionRecorder` before the answer is served, refusing 503 `audit_unavailable` when it cannot
be — including when the model's answer is then refused, since the call happened; no classified
*value* reaches the prompt because no record does (field names, enum declarations and the person's
own words only), so `mayReceiveClassifiedValues` is not consulted; and nothing is written — the
person's own list request is the only thing that reads data.

The web console has an "Ask about your records" box in the shell bar (shown only to a person), which
shows the reading and the unapplied parts and opens `/e/<slug>?fl_<field>[op]=…`. The list page now
reads a bracketed `fl_` key back (only for a filterable field and a served operator) and shows every
operator filter as a removable chip, since a narrowing the page applied and did not show would read
as every record.

## Alternatives considered

- **Let the model answer with records, or summarise them.**
  - **Why not:** the model would read data through some credential, and the person's grants,
    redaction and row filtering would have to be re-implemented around it. A list query run by the
    person's own request carries all of them for free.
- **Pass the model's params straight to `parseListQuery` and trust its `unserved`.**
  - **Why not:** measured above — an unknown or cross-entity key is ignored with `unserved: []`, so
    the list would answer every invoice under a reading that says "German customers".
- **Two-step cross-entity queries** (list accounts where `country=DE`, then `account_id[in]=…`).
  - **Why not now:** the server would have to read records to build the second step, or the client
    would run a first list whose page size bounds the `in` set silently. Left open; the unapplied
    phrase is the honest answer meanwhile.
- **A grant flag for the feature.**
  - **Why not:** the route reads nothing; what a person can reach is decided per entity by the list
    grant. Cost is bounded by the per-request ceiling and the tenant's monthly budget.

## Consequences

- `CompiledOperateServer.recordQuery` is a new required field, built in `compileOperateServer`.
- The route is mounted inside the `--ai-design` block (it needs a Postgres store) whether or not a
  provider is configured, answering 503 `ai_unavailable` rather than 404; the boot line says which.
- No new flag; the ceiling is `--ai-feature-ceiling record_query=<usd>`.

## Verification

Unit: `record-query.test.ts` (27) — catalog, the handler-equivalence property over 5 roles × 51
entities, clock and calendar arithmetic (month clamping, leap years, Berlin DST, New York), the
prompt, accepted translations and every refusal; `record-query-routes.test.ts` (13); operate-web
`lib/record-query.test.ts` (5, including the console's operator list compared with `FILTER_OPS` as
text). Packages: operate-runtime 2008 passed, operate-server 7180 passed, operate-web 220 passed,
testing 825 passed; typecheck clean on all three; `next build` clean.

Live, on PG 16 with the catalog applied (1001 statements), the API connecting as the non-owner
`crossengin_app` (`superuser=f bypassrls=f`, owns 0 tables), `--store pg --pack erp-core --ai-design
--tenant-status-gate`, and a fake OpenAI-compatible model on loopback; four invoices seeded:
INV-A sent 2026-08-01, INV-B overdue 2026-09-01, INV-C sent 2026-11-01, INV-D paid 2026-07-01.

- The canonical question as an `erp_admin` person: **200**, query
  `state[in]=sent,overdue&due_date[lt]=2026-09-14&sort=due_date&order=desc`, the reading above, and
  "from German customers" under `unapplied`. Running that URL as the same person returned **INV-B,
  INV-A** — and the control (no filter) returned **4**; the same URL as an `hr_manager` is **403**.
- A bare api-key: **403** `principal_names_no_person`, and the model log shows no call for it.
- An `hr_manager` whose (fake) model answers `Invoice`: **422** `entity_not_offered`; the captured
  prompt carried 8 entities and no `- Invoice:` line (the admin's carried 51).
- A garbage answer: **422** `answer_malformed`; a hostile answer carrying `limit` and `cursor`:
  **422** `param_not_allowed`.
- No prompt contained the seeded marker `INV-D-SECRETMARK`.
- Four `ai.record_query` rows in `meta.audit_log`, each naming the person, provider, model, outcome
  and tokens; none contains "invoice" or "German".
- With `defaults.timezone` set to `Pacific/Kiritimati` the answer reported it as the source.
- `REVOKE INSERT ON meta.audit_log` from the app role: **503** `audit_unavailable`; re-granted: 200.
- `/v1/meta/openapi` declares the route with all six 403/503 codes.

## Open questions

1. **Cross-entity questions** are reported, not answered (above).
2. **A read-only tenant cannot ask**: the tenant-status gate classifies by HTTP method and this route
   is a POST (the question stays out of URLs and access logs). Whether a translation is a read for
   that gate is undecided.
3. **The full-catalog prompt is ~4k input tokens**: on a premium-priced model the $0.05 ceiling
   refuses it (`request_cost_ceiling`) for a role that can list everything. The remedy today is
   `--ai-feature-ceiling`; trimming the catalog by a first relevance pass would be a second call.
4. **A refused translation is recorded as `answered`** — the call's outcome, not the validation's
   (ADR-0492's open question 3).
5. **The 400 and 422 refusals are not in the API description**: `OpenApiRouteRefusal` admits 403 and
   503 only.
6. A filter on a field the person may not *read* is offered like any filterable field, as typing it
   by hand is (the list's existing behaviour, register P2's open question about sorting/filtering by
   an unreadable field).
