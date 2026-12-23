# ADR-0578: A person builds and saves a report

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0359, ADR-0361, ADR-0367, ADR-0413, ADR-0416, ADR-0447, ADR-0496, ADR-0502, ADR-0528, ADR-0532 |

## Context

The console had three reports — aging, withholding tax and period close — each a hand-built page
over one fixed question. A company that wanted to see its invoices by customer and currency, its
open purchase orders by supplier, or its leads by owner and month had to export a list and build the
answer in a spreadsheet. The manifest's `reports` section (`ReportDeclaration`) is validated and read
by nothing on the request path (ADR-0388, ADR-0416), and no pack declares one, so there was nothing
to switch on: a report a person could build did not exist.

Three facts shaped what one has to be.

1. **A report must not show a person more than the record list shows them.** Entity grants, record
   policies that filter rows (ADR-0345), classified-field redaction (ADR-0338, ADR-0339) and
   per-field read grants all apply to a list request. A report that read the store directly would
   need a second copy of every one of those rules, and would disagree with the list the first time
   one of them changed.
2. **The two Postgres stores must give the same answer.** `--store pg` keeps records in JSONB and
   `--store pg-columns` in typed tables. A SQL aggregate pushed into each would be two
   implementations of one sum, which is the shape ADR-0359 found answering one request oppositely.
3. **Money must not be added across currencies, and an amount is exact.** Since ADR-0528 an amount is
   stored at its currency's minor unit on a ledger scale of three; summing it as a double, or summing
   a KWD and a USD total into one figure, is a wrong answer that looks right.

## Decision

**A saved report is a definition over one entity, run as the person reading it through the same list
handler the console uses, and aggregated in the server process with exact decimals.**

- **Definition** (`ReportDefinitionSchema`, strict): an entity; up to 30 columns, each a field or one
  hop through a reference (`{field, via}` — an invoice's customer name); up to 20 filters in the list
  grammar (`eq ne gt gte lt lte in contains`); up to two groups, a date field grouped by day, month
  or year; up to ten aggregates (`count`, and `sum`/`avg`/`min`/`max` of a number, `min`/`max` of a
  date); up to three sort keys; a row limit of at most 5,000. A report is either a list (columns) or
  grouped (groups), never both, and a report with only aggregates is a totals line.
- **Planning** (`planReport`) checks the definition against the manifest and the reader's own access
  before any record is read. A filter is rendered as the list query it is and passed through
  `parseListQuery`, so a filter on a field the list does not serve is **refused**
  (`report_filter_not_served`) rather than silently ignored, which would widen the answer (ADR-0359).
  The fields the reader may not see are taken from the gateway's own redaction registry
  (`computeResponseRedaction` over the entity's list spec, and the target's read spec for a hop).
  Such a column is **left out and named** in `withheld`; a report cannot filter, group or sort by one
  (`report_field_not_readable`, 403), because each would leak the value it hides.
- **Running** drains the entity's own list handler through the gateway's dispatcher as the reader, so
  their entity grant, their row filtering and their field redaction decide what comes back, with no
  second copy of any rule. The drain reads at most 20,000 records and says when it stopped
  (`scan.complete`), and the rows are cut at the definition's limit with `truncated` and `rowsTotal`
  saying so (ADR-0367's `declares` position: a report states how far it looked). A hop is answered by
  the target's read handler, also as the reader, for at most 500 distinct ids; a target the reader may
  not read is withheld and named.
- **Arithmetic** is exact: amounts are read as scaled integers (`scaledUnits`), summed as bigints and
  rendered back; an average is rounded half away from zero at two more places. A `money:
  "transaction"` field is summed **per currency**, read from the record's own `currency` field, and
  never across currencies; a functional-money field is one bucket. A value that cannot be read is
  counted in `unreadableValues` and left out, never coerced to zero.
- **Saved reports** live in `meta.saved_reports` (162nd table, tenant-scoped, isolation RLS, erased
  with the tenant): name, description, entity, owner, sharing, definition, version. Sharing is
  `private`, `entity_readers` (everyone who may list the entity) or `roles` (named declared roles,
  at least one). A shared report still runs as its reader, so **sharing widens nothing**. Only the
  owner edits or deletes; an edit carries the version it read and is refused 409
  `report_version_conflict` when someone saved in between, so a link to a shared report never runs a
  definition its reader has not seen the owner save. Saving requires a credential that names a person
  (`report_person_required`), at most 1,000 per company.
- **Export** is CSV with headings in the reader's language (`?locale=`), a byte-order mark so a
  spreadsheet reads UTF-8, every cell through the formula-escaping `csvCell` (ADR-0447), money totals
  one line per currency with a currency column, and withheld columns absent from the file.
- **Console**: Reports → Report builder (`/reports/builder`, `/reports/builder/new`,
  `/reports/builder/{id}`), in English and Arabic, logical (`start`/`end`) classes throughout. The
  link is shown to anyone signed in, because a report runs under the reader's grants; the three
  finance reports keep their finance-role gate.
- **Flag**: `--report-builder` (on in the compose), refused under `--store memory`. A `[report-builder]`
  boot line says it is mounted, or that it is not.

### What this does not change

The `[reports]` boot line still surveys manifest-declared reports and the fixed role lists of the
three finance pages; the report builder does not execute a manifest `ReportDeclaration`, so
`MANIFEST_SECTION_REACH.reports` stays `validated_only`. Its sentence is unchanged and true.

## Alternatives considered

- **SQL pushdown per store.** A `GROUP BY` in each store would be faster on a large table.
  - **Why not:** it needs the row policies and field redaction restated in SQL for two stores, and it
    is the two-implementations shape ADR-0359 found answering oppositely. The drain is correct by
    construction on both stores, bounded at 20,000 records and honest about the bound. Pushdown is
    the first open question, for the stores to answer identically under a parity test before it ships.
- **Execute the manifest's `ReportDeclaration`.** It already models report kinds and aggregations.
  - **Why not:** no pack declares one, it is part of the manifest (so a person could not save one
    without a design review), and it models seven kinds of which only a tabular one is needed now. A
    saved report is a person's own object, not the company's schema.
- **Run a shared report with its owner's grants.** Simpler to explain as "what the owner sees".
  - **Why not:** it would let anyone a report is shared with read what only the owner may read.
- **Store figures with the report.** A snapshot would open instantly.
  - **Why not:** it would be a second copy of data outside its grants and outside the erasure's reach
    by record; the definition holds no figures.

## Consequences

- **Positive:** a person can answer a question over one entity without a spreadsheet, the answer is
  the same on both stores, and it never shows more than the record list would.
- **Negative:** a report over more than 20,000 records is partial (said on the page), and each run
  pays a full drain; nothing is cached.
- **Neutral:** the compose passes `--report-builder`; an upgraded database needs `crossengin apply`
  once for `meta.saved_reports`. No other table, column or flag changed.
- **Reversibility:** remove the flag; the table holds only definitions.

## Implementation notes

- `apps/operate-server/src/report-builder-model.ts` (planning, computation, CSV, pure),
  `report-builder-store.ts` (Postgres store through `readRows` with a required unreadable-row
  reporter, every statement under the tenant's context with an explicit `tenant_id` predicate, the
  edit conditional on `version`), `report-builder-routes.ts` (eight routes under
  `/v1/report-builder`, each refusal declared once with one sentence per code).
- Routes: `POST /v1/report-builder/preview`; `GET`/`POST /v1/report-builder/reports`;
  `GET`/`PUT`/`DELETE /v1/report-builder/reports/{reportId}`;
  `GET /v1/report-builder/reports/{reportId}/run`; `GET …/{reportId}/export?locale=`. The prefix is
  not `/v1/reports`, which a manifest entity named `Report` would claim.
- Refusal codes: `report_builder_unavailable`, `report_request_invalid`, `report_entity_not_listable`,
  `report_not_found`, `report_not_owner`, `report_version_conflict`, `report_catalog_full`,
  `report_sharing_invalid`, `report_person_required`, and the planning codes
  `report_definition_invalid`, `report_entity_unknown`, `report_field_unknown`,
  `report_field_not_reportable`, `report_filter_not_served`, `report_field_not_readable`,
  `report_money_currency_unknown`, `report_sort_key_unknown` — all in both refusal catalogs, and the
  sixteenth workspace rule reads the planning vocabulary.
- `pg-value-set-domains.ts` declares `saved_reports.sharing` as mirroring `SAVED_REPORT_SHARINGS`.
- **Verified live** on PostgreSQL 16 in compose order (`crossengin apply` 1,062 statements,
  `app-role`, `column-schema`, `eraser-role`, `document-indexes`), the API as `crossengin_app`
  with the shipped compose command, on **both** stores: a tenant, four people signed in by password,
  six invoices over two customers in USD and EUR. Invoices grouped by customer name and currency gave,
  on both stores, Acme EUR 1 / 50.000, Acme USD 2 / 300.750, Zeta EUR 2 / 100.000, Zeta USD 1 /
  10.000, totals EUR 150.000 and USD 310.750 over 6 records. The accountant saved it shared with
  everyone who can see invoices; the viewer opened it with identical figures and was refused an edit
  (403 `report_not_owner`); an HR manager, who cannot list invoices, got 404. The viewer's employee
  report withheld `work_email` by name where the administrator saw it, and grouping by it was 403
  `report_field_not_readable`. The CSV export carried labelled headings, one total line per currency,
  and Arabic headings under `?locale=ar`. The console pages were typechecked, scanned for untranslated text and built with `next build`, and were not driven in a browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Push grouping and sums into SQL per store, behind a parity test, for reports over more than 20,000 records. | Engineering | 2027-03-31 |
| Scheduled email of a saved report (out of scope here). | Product | 2027-03-31 |
| A second hop (an invoice line's invoice's customer), and filtering by a hopped field. | Product | 2027-03-31 |
| Charts over a grouped report. | Product | 2027-06-30 |
| The console offers a field for a use from the `UiSchema`'s input kind, which is coarser than the server's field kinds; where they differ the server's named refusal is what the person sees. | Engineering | 2027-03-31 |

## References

- ADR-0359 (an unserved filter is refused, not ignored), ADR-0367 (a bounded read declares its
  bound), ADR-0447 (CSV formula escaping), ADR-0502 (the gateway dispatcher), ADR-0528 (money minor
  units), ADR-0532 (Arabic console).
