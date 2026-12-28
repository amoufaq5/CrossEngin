# ADR-0651: Record search is limited per person, ranked, usable on a phone, and can keep to fields the person can see

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0335, ADR-0359, ADR-0383, ADR-0502, ADR-0532, ADR-0559, ADR-0642 |

## Context

ADR-0642 added `GET /v1/search`: one term, run as the caller through each listable entity's own
list handler with `?q=`, and a search box in the console's shell bar. It left five questions open,
and each was a real gap rather than a polish item.

1. **Nothing limited how often a person could search.** One search runs up to 80 list queries. The
   gateway's rate limiter counts one request per search, and only when `--rate-limit-policy` is
   configured, which no shipped compose does. So one signed-in person could keep a server busy with
   searches at no cost to them.
2. **Results came back in entity order.** Each entity's hits were in that list's own default order,
   and the groups were in manifest order. An exact match on a vendor's name could sit below a row
   that merely contained the term in its middle.
3. **The search box was hidden below the `md` breakpoint.** On a phone, which is how the installed
   console (ADR-0552) is mostly used, there was no search at all.
4. **A tenant design with more than 80 searchable entities lost the rest.** The route searched the
   first 80 and named the others in a `entity_cap` skip. A person could ask for those by name, but
   the console offered only a list of names and there was no way to page.
5. **Search matched on fields the person cannot read.** ADR-0642 recorded this: `?q=` is an OR over
   every searchable field, including one the redaction registry withholds from this caller, so a
   person can find a record by text in a hidden field. The value is never shown, but the record's
   presence is. The same is true of every list today.

## Decision

**A per-person limit, in the process and optionally in the gateway.** `RecordSearchRateLimiter`
keeps a sliding window per (tenant, principal): by default 30 searches in 60 seconds and at most 2
running at once. Over either, the route answers **429 `search_rate_limited`** with a `retry-after`
header and `retryAfterSeconds` and `reason` (`rate` or `concurrent`) in the body. The check runs
after the request is parsed, so a malformed request spends no budget. `--record-search-rate-limit
<searches>:<windowSeconds>[:<concurrent>]` changes it. `--record-search-rate-limit-policy <rlp_id>`
also attaches a declared `--rate-limit-policy` to the route, so the gateway's Postgres limiter
counts searches across replicas; the boot line names both. Two principals never share a window,
except that bare three-field api-keys all resolve to one service principal (ADR-0331), so they share
one budget.

**A deterministic score across entities.** Each hit gets `score = tier × 10 + weight`, computed only
from fields the caller can read. Tier: 4 exact (folded, the same fold the list uses), 3 prefix,
2 starts a word (after any character that is not a letter or digit), 1 contains, 0 no readable
field contains the term. Weight: 3 for a name-like field (`name`, `title`, `full_name`,
`display_name`, `legal_name`, `subject`, `given_name`, `family_name`, `first_name`, `last_name`),
2 for an identifier (`code`, `sku`, `email`, `*_code`, `*_number`, `*_email`), 1 otherwise. A hit
takes its best-scoring field; on a tie the earlier searchable field wins. Hits are sorted by score,
then by entity position in the manifest, then by the order the list returned them, so the same data
gives the same answer every time. Groups are ordered by their best hit. Each entity's list is asked
for up to 20 rows (`rankPool`) and the best `perEntity` are kept, so ranking reorders what the lists
return and never adds a row the list did not. The list stays the only authority on what matches.

**A search sheet on a phone.** Below `md` the shell bar shows a search button (40 px, labelled,
`aria-haspopup="dialog"`). It opens a full-screen dialog (`aria-modal`, labelled by its heading)
rendered into `document.body`: the shell bar uses `backdrop-filter`, which makes it the containing
block of a fixed descendant, so a sheet left inside it was clipped to the bar's height (found in the
live check). Focus moves to the input, Tab is trapped inside, Escape or the close button returns
focus to the search button, the page behind does not scroll, and results are announced in a live
region. Ctrl+K and `/` open the sheet when the inline box is hidden. The sheet and the inline box
share all strings, in English and Arabic, and follow the document direction.

**A continuation cursor past 80 entities.** When more entities are searchable than one search may
run, the answer carries `continuation`, an opaque `c1.` token: the offset of the next entity and a
16-hex binding over the term and the caller's searchable entity list. `?cursor=` continues from
there. A cursor whose binding does not match (another term, or another set of searchable entities: a person with different grants, or a changed design) or
whose offset is past the end is **400 `search_cursor_stale`**; a malformed one, or a cursor with
`entity`, is `search_request_invalid`. The entities left for later are still named as `entity_cap`, so the
answer says what it did not search; the console's follow-up button uses the cursor when there is one
and the named list only for a server that sends no cursor. The cursor is not secret and not signed: it names nothing the
caller cannot see, and the binding only stops it being used for a different search. Two people with
the same searchable entities could use each other's cursor; it would only tell them where to resume.

**`match=readable`, opt-in.** With it, an entity whose searchable fields include one the caller
cannot read is not searched with `?q=`. Instead the route runs one `<field>[contains]=<term>` list
per readable searchable field the list can filter by (at most 6), and merges the rows by id.
`[contains]` uses the same fold as one disjunct of `?q=` (`list-sql.ts`, and the in-memory store's
lowercase match), so the union is a subset of `?q=`'s answer: it can only narrow. A readable field
the list cannot filter by, or one past the sixth, is named in the group's `unmatchedFields`
(`not_filterable`, `field_cap`); an entity with no usable field is skipped as `no_readable_match`.
An entity with no hidden searchable field is searched exactly as before. The default stays
`match=all`, and nothing about what `?q=` does on a list changed. The console offers the option as
a checkbox, "Match only fields I can see".

**The API description declares the 429.** `OPENAPI_ROUTE_REFUSAL_STATUSES` gains `429`, and a route
declaring one gets the gateway's own 429 problem beside it, with `retry-after` required. Both new
codes have refusal-catalog entries in English and Arabic.

## Alternatives considered

- **Restrict `?q=` itself to the caller's readable fields.**
  - **Pros:** fixes every list, not only search.
  - **Cons:** changes what a list returns for every client, and the list handler does not know the
    caller's redaction set (it is computed at the gateway, after the handler, ADR-0343).
  - **Why not:** the task said not to change what lists do, and the grammar already expresses a
    readable-only search as a union of `[contains]` filters.
- **Make `match=readable` the default.**
  - **Pros:** closes the presence disclosure by default.
  - **Cons:** it misses records whose readable fields are searchable but not filterable, costs up to
    6 queries per affected entity, and can be refused where a classified readable field is addressed
    while rows are withheld (ADR-0345).
  - **Why not:** a default that silently finds less than the list does would mislead, and lists
    would still disclose presence. Left as an open question.
- **Rank with Postgres full-text ranking.**
  - **Pros:** better relevance on long text.
  - **Cons:** needs indexes and a query per entity the list handler does not issue, so it would no
    longer be the list's own answer, and the two stores would rank differently.
  - **Why not:** the score is computed over rows the list already returned, so both stores agree.
- **Rely on the gateway limiter alone.**
  - **Cons:** it needs a declared policy no shipped deployment has, and it counts a search as one
    request.
  - **Why not:** a limit that is off by default protects nothing; the in-process limiter is on.

## Consequences

- **Positive:** one person cannot flood the server with searches; the best match comes first; the
  phone console can search; a large tenant design can be searched in full; a person can choose not
  to find records by text they cannot see.
- **Negative:** each searched entity now asks its list for up to 20 rows instead of `perEntity`;
  `match=readable` costs up to 6 lists per affected entity; the in-process window is per replica.
- **Neutral:** answers gain `score`, `match` and `continuation`; `entity_cap` still names the
  entities left for the next page.
- **Reversibility:** additive; the limiter is configurable.

## Verification

Tests: `@crossengin/operate-server` 331 files / 9,496 tests and typecheck; `@crossengin/operate-runtime`
93 files / 2,626 and typecheck; `apps/operate-web` 46 files / 5,967 and typecheck; `@crossengin/testing`
840 (the refusal-codes rule sees both new codes in both catalogs). New tests cover the tiers and
weights, global ordering and its stability, the window and concurrency (including a double release),
the HTTP 429 and its header, the policy id on the route, continuation over 10-entity pages covering
every entity once, stale cursors for another term and another person, and readable-only matching.

Live, on PostgreSQL 16 in compose order (`crossengin apply`, `app-role`, `eraser-role`,
`document-indexes` 74 of 74), the API as the confined `crossengin_app` role (`NOSUPERUSER
NOBYPASSRLS`) on `--store pg`, with three people in one tenant (`erp_admin`, `erp_viewer`,
`hr_manager`) and seeded accounts, a vendor and an employee whose work email contains `zebulon`:

- `q=acme` as the admin: 63 entities searched; Vendor `Acme` first (score 43), then accounts
  `Ácme Trading` (33, accent folded), `Trading Acme` (23), `Bacmes Holdings` (13), and the employee
  by work email (22).
- `q=zebulon` as the viewer, who cannot read `work_email`: the default finds the employee with score 0
  and no match text, and the body contains neither the address nor the field name.
  `match=readable` returns no employee group and names BankAccount, Lead and TaxJurisdiction as
  `no_readable_match`. `q=haddad` with `match=readable` still finds the employee by `family_name`
  (43). The HR manager, who can read `work_email`, finds it with `match=readable` (the control).
  `GET /v1/employees?q=zebulon` as the viewer still returns the employee: lists are unchanged.
- Five parallel searches by one person: 2 × 200, 3 × 429 (`concurrent`). Thirty-one in a row by the
  admin: 29 × 200 and 2 × 429 `search_rate_limited` with `retry-after: 29`; the HR manager was
  unaffected.
- Restarted with two declared policies and `--record-search-rate-limit-policy rlp_searches0651`
  (3 per 60 s): three searches 200, the fourth the gateway's 429 problem with `retry-after: 60`, a
  list still 200, and `meta.rate_limit_decisions` holding 3 allowed and 1 denied for
  `records.search` under that policy.
- `GET /v1/meta/openapi`: `/v1/search` declares 200, 400, 401, 403, 429 and 503; the 429 carries
  both media types and a required `retry-after`; the 200 requires `match` and `continuation`.
- A garbage cursor is `search_request_invalid`; a well-formed cursor with the wrong binding is
  `search_cursor_stale`; a cursor with `entity` is `search_request_invalid`.

In the console (Next dev against that API, Playwright): at 390 × 844 the search button opens the
sheet in Arabic, right to left, with focus in the input; `zebulon` finds the employee, ticking
"طابِق الحقول التي أراها فقط" re-runs and shows no record plus the three `no_readable_match`
sentences; `acme` lists the vendor first with "الأكثر مطابقة أولًا"; in English Ctrl+K opens the
sheet, Tab wraps from the last control to the first, Escape closes it and returns focus to the search
button, and page scrolling is restored. At 1280 × 800 the inline box shows and the phone button does
not; after the budget is spent the box says, in Arabic, to try again after 6 seconds. The sheet was
first clipped to the shell bar's height; it is portalled to the body now.

Not verified live: continuation over more than 80 entities (erp-core has 63 searchable), and
`--store pg-columns`.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should `match=readable` become the console's default, or should lists themselves stop matching on hidden fields? Both change what people find. | Product | 2027-03-31 |
| The in-process limit is per replica; with N replicas a person gets N windows unless a gateway policy is declared. Should the compose declare one? | Engineering | 2027-03-31 |
| The gateway policy counts a search as one request though it runs up to 80 lists. A weight per route would make one budget cover both. | Engineering | 2027-06-30 |
| Ranking sees at most 20 rows per entity; a better match beyond the list's first 20 rows (in its default order) is not seen. | Engineering | 2027-06-30 |
| A readable field that is searchable but not filterable is unmatched under `match=readable`; making searchable fields filterable would close it. | Engineering | 2027-06-30 |
| Continuation over more than 80 entities is covered by unit tests only. | Engineering | 2027-03-31 |

## References

- ADR-0642 (record search), ADR-0331 (bare api-keys share one principal), ADR-0343 (redaction at the
  gateway), ADR-0345 (addressing a classified field while rows are withheld), ADR-0359 (list
  surfaces), ADR-0383 (the accent fold), ADR-0502 (dispatching as the caller), ADR-0532 (Arabic),
  ADR-0552 (installed console), ADR-0559 (route refusal declarations).
