# ADR-0659: Search ranks past the first page and matches every readable field; two more sweeps leave idle tenants alone

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0595, ADR-0600, ADR-0640, ADR-0642, ADR-0650, ADR-0651 |

## Context

Five open questions from ADR-0640, ADR-0642, ADR-0650 and ADR-0651.

1. **Search ranked only the first 20 rows of each entity.** `RECORD_SEARCH_BOUNDS.rankPool` asked
   each list for 20 rows in the list's default order (newest first on most entities) and ranked
   those. An exact match created before the twenty newest partial matches was never ranked, and
   nothing said so: the answer looked like the best five of everything.
2. **`match=readable` matched nothing in a field the list cannot filter by.** Under
   `match=readable` an entity with a hidden searchable field is searched by one `<field>[contains]`
   list per readable searchable field. On an entity with no list view only references and the state
   field are filterable, so every readable text field was skipped as `not_filterable`. Measured on
   `erp-core` as `erp_viewer`: `BankAccount`, `Lead` and `TaxJurisdiction` answered
   `no_readable_match`, so a viewer could not find a bank account by its name under the one mode that
   promises not to match hidden fields.
3. **Continuation over more than 80 entities was tested only in units.** No built-in pack reaches 80
   searchable entities, so the cursor that continues past `maxEntities` had never run against a real
   server.
4. **The idempotency-record reaper visited every tenant every hour.** `IdempotencyPruneScheduler`
   issues one `DELETE` per active tenant per pass. ADR-0650's due-work probe covered the other
   periodic sweeps but not this one, so a thousand idle tenants cost a thousand statements an hour.
5. **A late-answered subject access request kept its tenant on the deadline sweep for ever.** The
   probe's `subject_access_deadline` kind listed a tenant holding a `complete` or `rejected` request
   answered after its deadline, because the sweep reports late answers. Nothing recorded that the
   report had been made, so the tenant was visited, and the same finding reported, every pass until
   the request was erased.

## Decision

1. **Each list run is asked for up to `rankCandidates` (100) rows in the same statement**, capped
   by the list's own `maxLimit` and never fewer than the hits asked for. One list run per field set,
   as before, so a search still costs at most `maxFieldListsPerEntity` list runs per entity and the
   per-person limit is unchanged. The ranking chooses from those rows. A group whose list said there
   were more matching rows answers `rankingComplete: false`, and the console says *Ranked from the
   first matches only; a better match may be further down the list.*
2. **A readable searchable field the list cannot filter by is matched as written from one `?q=`
   list's rows.** Under `match=readable`, filterable readable fields still get their own
   `[contains]` lists (at most five when a `?q=` list is also needed, six otherwise). The rest, and
   filterable readable fields past the list budget, are compared from one `?q=` list: a row is kept
   only where one of those readable fields contains the term **as written** — ASCII letters except
   `I`/`i` compared case-insensitively, every other character exactly. That comparison implies the
   store's own fold (`unaccent`/`ILIKE`, or the in-memory store's lowercase), so a kept row is one the
   store matched on a readable field, and a row returned only because a hidden field matched is
   dropped. A term containing a backslash (`ILIKE`'s escape) or a combining mark is not compared;
   those fields are named `term_not_comparable`. A field the store says it narrowed for this request
   is named `store_narrowed`; a `?q=` list the entity refuses names its fields `search_refused`. The
   group lists the fields matched this way as `matchedAsWritten`, and because the `?q=` list's
   fullness counts rows that matched only a hidden field, such a group always answers
   `rankingComplete: false` and `hasMore: true`: saying either way would tell the caller something
   about hidden values. **Plain lists are unchanged**: no field became filterable.
3. **A live check runs continuation over a tenant design of 104 searchable entities** (below).
4. **`idempotency_retention` is a probe kind** whose predicate is the reaper's own `DELETE`:
   `expires_at < GREATEST(p_now, now())` on `meta.gateway_idempotency_records`. The reaper takes an
   optional `dueTenants` and visits only the active tenants the probe lists; a failed probe answers
   `null` and the pass visits every tenant, with a warning. `deploy/postgres/roles/work-probe.sql` is
   regenerated from `WORK_PROBE_FUNCTIONS_SQL` and stays equal to it byte for byte.
5. **`meta.subject_access_requests.late_answer_reported_at`** (nullable `TIMESTAMPTZ`, instant-range
   CHECK) records that a late answer was reported. After the sweep's report succeeds,
   `markLateAnswersReported` sets it, under the tenant's context, on exactly the requests the report
   named as `answered_late` — and only where the column is still null and the request is still late,
   so a request that changed between the read and the mark is not marked. `answeredLate` and the
   probe both exclude a marked request. A new late answer, or a request that is late and pending, is
   still listed. A failed mark is reported through `onError` and leaves the request listed, so the
   next pass reports it again rather than losing it.

The rule behind 2: **a mode that promises to match only what the caller can see may use a wider
query to find candidates, but must decide each candidate from readable values alone, and must not
let the wider query's size reach the answer.**

The rule behind 4 and 5: **a sweep is listed by the probe exactly when its own statement would find
work, and a finding that has been reported is recorded, so it stops being work.**

## Alternatives considered

- **Make every searchable field filterable with `[contains]`.**
  - **Pros:** item 2 would need no `?q=` list and no as-written comparison.
  - **Cons:** it widens what every plain list accepts on 40-odd entities with no list view, the
    surface ADR-0359 deliberately keeps to declared columns, and each extra filterable text field is a
    sequential scan a caller can request.
  - **Why not:** the task said not to change plain lists unless the ADR argued for it, and search
    can be correct without it.
- **Page through each list (several statements) instead of one larger page.**
  - **Pros:** could rank more than 100 rows.
  - **Cons:** cost per search would scale with matches, which the per-person limit is not sized for.
  - **Why not:** one statement keeps the cost bounded; `rankingComplete: false` says when it was not
    enough.
- **Compare readable fields with the store's own fold in the server.**
  - **Pros:** would match accented variants the as-written comparison misses.
  - **Cons:** the server would have to reproduce `unaccent`'s dictionary and the collation's case
    rules exactly; any difference could keep a row the store matched only through a hidden field.
  - **Why not:** as-written is a subset of the store's match by construction, so it can only miss,
    never leak.
- **Store a "last reported" instant per tenant instead of per request.**
  - **Pros:** one row per tenant.
  - **Cons:** a request answered late after that instant would have to be compared by answer time,
    and a request whose answer was corrected could be hidden.
  - **Why not:** per-request marking is exact and needs no comparison.

## Consequences

- **Positive:** a better match past the twentieth row is ranked, and the answer says when ranking
  was partial. A viewer can find a record by a readable field on every entity (the full viewer search
  on `erp-core` names no `no_readable_match` skip). Idle tenants cost the reaper and the deadline
  sweep nothing.
- **Negative:** each list run reads up to five times more rows. A readable-mode group matched as
  written always says its ranking may be partial, even when it is not. An accented variant of a term
  is not matched as written (`cafe` does not find `café`) where default search would find it.
- **Neutral:** two `unmatchedFields` reasons (`not_filterable`, `field_cap`) are gone and three
  replace them; the console's *Not looked in* sentence covers all three.
- **Reversibility:** `rankCandidates` is a constant. The column is nullable and read only by this
  sweep; dropping it would bring back the repeated reports. The probe kind is additive.

## Implementation notes

- `apps/operate-server/src/record-search-routes.ts`: `rankCandidates`, `termComparableAsWritten`,
  `containsAsWritten`; group fields `rankingComplete` (required) and `matchedAsWritten`.
- `packages/workflow-runtime-pg/src/due-work-probe.ts`: `idempotency_retention`;
  `SUBJECT_ACCESS_DEADLINE_PREDICATE` adds `late_answer_reported_at IS NULL` to the answered arm.
  `background-due-work.test.ts` pins both against the statements the sweeps issue.
- `apps/operate-server/src/gateway-idempotency.ts`: `dueTenants`, `tenantsSkipped`.
- `apps/operate-server/src/subject-access-request-store.ts`: `markLateAnswersReported`;
  `automation-notices.ts` calls it after the report.
- **Upgrade:** `crossengin apply` adds the column (a CHECK on a column the plan is adding needs no
  manual SQL). The probe change reaches a database only when `app-role.sql` runs, which the compose's
  `app-role` step does on every `up`; until then the reaper keeps visiting every tenant and the
  deadline sweep keeps re-reporting, as before.

### Verified

Tests: `workflow-runtime-pg` 779, `kernel` 1037, `kernel-pg` 986, `testing` 840,
`tenant-lifecycle-pg` 631, `operate-server` 9639 (336 files), `operate-web` 6044, all passing, and
typecheck clean for each.

Live on PostgreSQL 16 in compose order (`crossengin apply` 1175 statements, `app-role`: superuser f,
bypassrls f, DML on 161 of 190 tables; `eraser-role`; `document-indexes` 74 of 74), the API as
`crossengin_app` with the shipped compose command plus `--subject-access-role erp_admin`:

- **Probe as `crossengin_app`:** `idempotency_retention` listed the tenant holding an expired record
  and not the one holding only a fresh record; `subject_access_deadline` listed the tenant with an
  unreported late answer and not the one whose answer was in time. The boot line named the reaper
  among the passes that visit only tenants with due work. `pg_stat_statements` recorded the reaper's
  `DELETE` once (one row) for four active tenants; the fresh record was kept.
- **Late answers:** the sweep logged `request sar_late00000001 (complete) answered_late, 5d past the
  deadline`, set `late_answer_reported_at`, and the probe then listed no tenant. Inserting a second
  late answer listed the tenant again.
- **Continuation:** a tenant design extending `operate-erp/core` with 40 extra entities (104
  searchable for the admin) answered page one with 80 searched, 24 named `entity_cap` and a cursor; page two
  searched the rest, returned no cursor and found the record only an entity past 80 held. The same
  cursor with another term was 400 `search_cursor_stale`.
- **Ranking:** an exact `Widget` created after 25 partial matches ranked first (score 43); 101
  `Gizmo` rows answered `rankingComplete: false`. One entity search took 0.010 s, the full search
  0.208 s.
- **Readable matching** as `erp_viewer`: `q=ACME` on `BankAccount` returned only `Acme Operating`
  (matched on `name`), `matchedAsWritten: [name, currency]`, `hasMore: true`,
  `rankingComplete: false`, and no IBAN text in the body; a term matching only a hidden field
  returned no group under `match=readable` and the record under the default; a backslash term was
  skipped `no_readable_match`; the admin was unaffected; a plain list's `?q=` was unchanged and
  `name[contains]` was still 400 `filter_not_served`. The full viewer search named no
  `no_readable_match` skip, where it had named three.

The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| As-written matching misses accented and some case variants (`café` for `cafe`, `İ`/`ı`). Worth a server-side fold that is provably a subset of `unaccent` + `ILIKE`? | Engineering | 2027-03-31 |
| In readable mode the `?q=` list's 100 rows can be crowded by rows matching only hidden fields, so a readable match past them is missed. Is a second, narrower candidate read worth its cost? | Engineering | 2027-03-31 |
| `rankCandidates` is fixed at 100; should a tenant with very wide entities be able to lower it? | Engineering | 2027-06-30 |
| A late answer whose row the contract cannot read is never marked, so it keeps its tenant listed. Deliberate (it is a finding); should it raise a notice of its own? | Engineering | 2027-03-31 |
| The search rate limit is per process; a deployment with several replicas needs a declared `--rate-limit-policy` for one budget. | Engineering | 2027-06-30 |

## References

- ADR-0640 and ADR-0650 (the due-work probe), ADR-0642 and ADR-0651 (record search),
  ADR-0595 and ADR-0600 (subject access requests).
