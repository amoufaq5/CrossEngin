# ADR-0642: A person can search across the records they may read

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0383, ADR-0416, ADR-0472, ADR-0496, ADR-0501, ADR-0502, ADR-0553, ADR-0559, ADR-0578, ADR-0598 |

## Context

The register's P1.12 says search does not execute. Every entity list already serves `?q=`: a
free-text match over the entity's searchable fields, accent-folded on both stores through
`public.ce_unaccent` (ADR-0383), refused when the store cannot express it, and answered under the
caller's grants, record policies and tenant. What was missing is a way to ask one question across
entities. A person looking for "Acme" had to know whether Acme is an account, a vendor, a lead or a
contact, open that list and type the word again.

`@crossengin/search` (Typesense/pgvector contracts) is still unbuilt and has no importer; this ADR
does not touch it.

## Decision

`GET /v1/search?q=<term>` behind `--record-search` (on in the shipped compose) searches every entity
the caller may list that declares a searchable field, and answers a short list of hits per entity.

**No new read path.** Each entity is searched by running its own list handler as the caller with
`?q=` and a small `limit`, through the dispatcher of ADR-0502. The dispatcher resolves the handler
from the registry when it is called, so the agent autonomy, tenant-status, residency and lapsed-pack
gates all wrap it. The entity grant, row filtering by a record policy, the tenant scope, the list's
own refusals and the store's folded match are exactly what the caller meets on `GET /v1/<entity>?q=`.
The route can return no record that list would not.

**A hit shows less than the list does.** The dispatcher does not run the gateway's response
redaction, so the route asks the gateway's own redaction registry which fields the caller is not
shown on that entity's list (`redacted` and `deferred`, as the report builder does, ADR-0578), and
builds a hit from the record's id and fields outside that set only:

- `label`: the first readable value of `name`, `title`, `full_name`, `display_name`, `legal_name`,
  `subject`, `code`, `sku`, `<entity>_number`, any other `*_number`, then any readable searchable
  field; the id when none gives one.
- `match`: the first readable searchable field whose text contains the term, folded for case and
  accents, cut to 120 characters; `null` when no readable field visibly contains it.

A classified field the caller may not read never reaches a label or a snippet. The list's
`searchNarrowedBy` (fields the store left out of the match) is passed on, filtered to readable fields.

**Never silent.** The answer names, by entity, every entity that was searched and refused (with the
list's own code and detail), that the caller may list but declares no searchable field, that this
server serves no list for, and whose list threw (`failed`, cause logged under the request id).
An entity the caller named in `entity=` and may not list is named `not_listable`. Entities the caller
may not list are otherwise not mentioned, because they are not part of what the caller may search.

**Bounds** (`RECORD_SEARCH_BOUNDS`):

| Bound | Value |
|---|---|
| Term length | 2 to 100 characters, counted in code points after trimming |
| Hits per entity | 5 by default, `limit=` 1 to 10 |
| Hits per answer | 50; a group cut or emptied by it says `cutByTotal` and `truncated` is set |
| Entities per search | 80; the rest are named `notSearched: entity_cap` |
| Lists at once | 8 |
| Time budget | 3 seconds; an entity not answered by then is named `notSearched: time_budget` |

80 is above what a built-in pack offers one caller (measured on erp-core: `erp_admin` searches 63
entities and `erp_viewer` 54), so the cap bites only on a tenant's own wider design or a pack company
whose served manifest is wider. A caller can name the rest with `entity=A,B` (at most 80). A
list still running when the budget ends is not cancelled (the store has no cancellation); its answer
is discarded.

**Refusals**, all declared on the route for the API description (ADR-0553, ADR-0559) and explained
in the console's refusal catalog in English and Arabic: `search_query_too_short`,
`search_query_too_long`, `search_request_invalid` (a repeated `q`, a bad `limit`, a malformed or
too-long `entity` list), `search_entity_unknown`, and `search_unavailable` (503 before the gateway is
built). The 200 body is described too, so the route is not in `undeclared_success_response`.

**Agents.** The autonomy rule (ADR-0501) refused every non-entity route to an agent except three
reads. `records.search` joins a new set, `AGENT_COMPOSITE_READ_OPERATIONS`: a read made of entity
reads. Each list it runs for an agent goes through the same gate again as a `list`, so an agent finds
nothing it could not list one entity at a time.

**Console.** A search box in the shell bar (from the `md` breakpoint up), focused by Ctrl+K, Cmd+K, or
`/` when the person is not typing in a field. Enter searches; Escape closes. Results are grouped by
entity with the schema's label, each hit linking to `/e/<slug>/<id>`, labels and snippets in `<bdi>`
so a Latin value keeps its direction in Arabic. A group with more matches links to the list with
`?q=`. The skipped and not-searched entities are listed under the results, and the not-searched ones
can be searched with one click. The box hides itself when the route answers 404 (the flag is off).

## Alternatives considered

- **One SQL statement across entity tables (a `UNION` or a search index).**
  - **Pros:** one round trip; ranking across entities.
  - **Cons:** a second read path, which would have to re-implement the grant, the record policy, the
    redaction, the tenant scope and the store's search refusals, and agree with the list on each.
  - **Why not:** the task's own constraint, and the class of defect this repo keeps finding when two
    paths decide one question.
- **Search as you type.**
  - **Why not:** each search runs up to 80 lists. Searching on Enter keeps one search per intent.
- **Refuse an entity whose searchable fields include one the caller may not read.**
  - **Pros:** `?q=` matches hidden fields, so a hit tells the caller a hidden field contains the term.
  - **Cons:** the same is true of `GET /v1/<entity>?q=` today, and refusing here would make the search
    disagree with the list it is built from.
  - **Why not:** kept as an open question rather than decided here.

## Consequences

- **Positive:** one box finds a record in any entity the person may list, through code paths already
  verified per entity. The answer says what it did not search and why.
- **Negative:** one request runs up to 80 list queries, which no rate limit counts separately. The
  time budget and concurrency bound the cost per request, not per caller.

## Verification

Unit tests (`apps/operate-server/src/record-search-routes.test.ts`, 15): a hit for a listable record
and nothing from another tenant; a viewer finds an employee by a hidden `work_email` match with the
label from `employee_number`, no snippet and no trace of the address in the body, and `hr_manager`
(granted `work_email`) sees the snippet; an entity the caller may not list is absent, and named when
asked for; every refusal; the per-entity and total caps; a zero time budget names every entity as not
searched; a list that throws is named `failed` with the cause handed to the operator and not to the
caller; the API document describes the route; the route is absent without the flag; an agent's
autonomy decision is automatic. `searchHitOf` is tested directly for the rule that a field outside the
readable set never reaches the output.

Live on PostgreSQL 16, in compose order (catalog applied as the owner, `app-role.sql`,
`document-indexes` on `pg`, `column-schema` on `pg-columns`, `eraser-role.sql`), with the API as
`crossengin_app` and the shipped compose `command:` (less the AI and exchange-rate flags, which need
outside services). A tenant was created through `POST /v1/platform/tenants`, then three api-keys on it
(`erp_admin`, `erp_viewer`, `hr_manager`), an account and an employee whose `work_email` is
classified `pii` and granted to `erp_admin` and `hr_manager` only. The same requests on both stores:

| Request | `--store pg` | `--store pg-columns` |
|---|---|---|
| `erp_admin` `q=acme` | 200 in 0.29 s, 63 entities searched, 5 named not searchable; the account (label `name`) and the employee (snippet `work_email`) | the same; the account is stored as `Ácme Trading` and found by `acme` |
| `erp_viewer` `q=zebulon` (the term is only in `work_email`) | 200; the employee, label `EMP-9001`, `match: null`; the address appears nowhere in the body | the same |
| `hr_manager` `q=zebulon` (positive control) | 200; the snippet is `work_email: rana.zebulon@acme.example` | the same |
| `hr_manager` `q=acme` (may not list Account) | no Account group, no mention of Account | the same |
| `hr_manager` `q=acme&entity=Account,Employee` | Account named `not_listable`, one entity searched | not run |
| `q=a`, `limit=99`, `entity=Nope` | 400 `search_query_too_short`, `search_request_invalid`, `search_entity_unknown` | not run |

The control `GET /v1/employees?q=zebulon` as `erp_viewer` returns the same employee with
`work_email` redacted, which is open question 1. The `[search]` boot line on `pg-columns` says `?q=`
is a sequential scan for the confined role (ADR-0472); the search inherits that cost per entity. The
cluster was deleted afterwards.

## Open questions

1. `?q=` matches searchable fields the caller may not read, so a hit can tell the caller that a hidden
   field contains the term. This is true of every entity list already; whether the list (and so the
   search) should leave such fields out of the match for that caller is a decision for the list.
2. The inner lists are not rate-limited per caller. A per-principal search limit would need the rate
   limiter's policy surface (`--rate-limit-policy`), which no shipped compose passes.
3. Ranking is by entity order and then each list's default sort. There is no relevance across
   entities.
4. The box is hidden below the `md` breakpoint, as the record-question box is.
5. A tenant's own design with more than 80 searchable entities gets `entity_cap`; the console offers
   to search the rest, but a single search never covers them.
