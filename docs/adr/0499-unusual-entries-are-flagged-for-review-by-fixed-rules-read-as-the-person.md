# ADR-0499: Unusual entries are flagged for review by fixed rules, read as the person

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0339, ADR-0345, ADR-0367, ADR-0466, ADR-0468, ADR-0488, ADR-0492 |

## Context

The owner asked for unusual entries to be flagged for a person to review, read-only, with an optional
AI summary. Before choosing detectors, the shipped `erp-core` pack's real fields were measured
(`buildErpCorePack()`), because a detector whose inputs do not exist would be a rule that never fires
and reads as a clean result:

- `Bill`: `vendor_id`, `total`, `currency`, `bill_date`, `state`, `bill_number` (sequence-defaulted and
  `unique`), `withholding_total`. **No vendor-supplied reference field**: `bill_number` is the
  platform's own sequence, so "same vendor reference" cannot be detected.
- `Vendor`: `tax_id` (`commercial_sensitive`), `contact_email`/`contact_phone` (`pii`), `payment_terms`,
  `status`. **No bank or payment-detail field.** `Payment.bank_reference` is a per-payment reference.
- `JournalEntry`: `source` (default `manual`), `state`, `posted_at`, `entry_number`.
  `JournalLine`: `debit`, `credit`, `currency`, `journal_entry_id`.
- `Invoice`: `total`, `withholding_total`, `state`, `document_type` (`invoice` | `credit_note`),
  `credit_note_of`; a credit note is an `Invoice` whose `total` is the credited amount, stored positive.
- `Payment`: `direction`, `amount`, `state`, `invoice_id`, `bill_id`.
- The tenant's timezone is `TenantSettings.defaults.timezone` (optional).

So "a vendor's bank details changed shortly before a payment" has no input: there is no bank-detail
field, and the audit trail that would show a change is read by `--audit-read-routes`, a different
grant with its own recording rules. It was not built, and the response says so (`notChecked`).

## Decision

`@crossengin/operate-runtime`'s `unusual-entries.ts` serves two routes, compiled per manifest in
`compile.ts` (so a tenant on its own activated manifest is read through that manifest's grants) and
mounted by `--unusual-entries-role <role>` (repeatable; none mounts nothing):

- `GET /v1/meta/unusual-entries` — the deterministic report. No model.
- `POST /v1/meta/unusual-entries/narrative` — the same report, **recomputed from the store** (a
  caller-supplied finding would let anything be narrated as one), plus a summary written by the model
  through the one guarded call (`AiAssist.complete`, feature `anomaly_narrative`, ADR-0492).

Six detectors, a closed list with two total maps (inputs, description):

| Detector | Rule (thresholds are named constants, echoed in every response) |
|---|---|
| `duplicate_bills` | same vendor, currency and total, dated ≤ `DUPLICATE_BILL_WINDOW_DAYS` (14) apart; void excluded; a run is chained into one finding |
| `off_hours_manual_journal` | posted manual entry whose `posted_at`, in the tenant's zone, is Sat/Sun or outside `[07:00, 19:00)` |
| `round_amount_manual_journal` | posted manual entry with a line ≥ `10000.00` that is a multiple of `1000.00` (transaction currency) |
| `overpaid_invoices` / `overpaid_bills` | completed payments on the settling side exceed `total − withholding`; void and credit notes excluded |
| `credit_notes_exceed_invoice` | non-void credit notes against one invoice add up to more than its total |

Which part is which: **every flag is decided by code**. The model is used for one thing — turning the
findings into prose — because that is the only step needing language. It is never asked which records
are unusual.

The rules behind it:

1. **Read as the person, never as the system.** A person-only route (`principalUserId`, the one
   spelling; a bare api-key is 403 `unusual_entries_needs_person`). Every read goes through a
   `PersonView`: entity `list` via `rbacCheck` (a list obligation needing the row filters rows, as the
   list handler does, ADR-0345), classified fields via `computeClassifiedFieldRedaction` with the
   deployment's `policyForEntity` — the same functions and the same classified-field index the
   gateway's redaction reads. The payment fold reads through the same view: `PersonView.storeFor()`
   is a `listPage`-shaped wrapper handed to `readAppliedPayments`, so overpayment counts exactly what
   the settlement posting cleared (ADR-0468) without a second spelling of that fold.
2. **A rule the person cannot run is skipped and said, never run empty.** A detector whose entity the
   person cannot list is `skipped: entity_list_not_granted`; one whose field their grants redact is
   `skipped: field_not_readable` naming the fields; a manifest without the entity or field is
   `not_applicable`; an unreadable or unresolvable timezone skips the out-of-hours rule rather than
   reading hours in the wrong zone. A skipped detector carries no `findings` count, so it cannot read
   as "nothing flagged".
3. **A bounded reading says how far it looked** (`READ_CEILING_EFFECT.report`, ADR-0367). Each entity
   read drains to `--unusual-entries-ceiling` (default 20 000, 100..100 000); a cut read is named in
   `bounded` and `complete` is false, on the response and per detector.
4. **One entity that cannot be read costs its detectors, not the report.** A throwing read marks the
   detectors over it `read_failed`, files the cause through `reportFault` under the request id, and
   puts nothing of the error in the body.
5. **The AI proposes nothing and commits nothing.** The narrative is labelled `aiWritten: true` with
   the provider; the page says to check it against the deterministic list beside it. Nothing is
   written to any record.
6. **Every model call is recorded before it is answered**, through `buildAiActionRecorder` (feature,
   provider, model, outcome, tokens and cost; no prompt and no answer), and an unrecordable call is
   503 `unusual_entries_narrative_unrecordable`. A refused call is recorded too, with its refusal.
7. **Classified values reach the model only when `mayReceiveClassifiedValues`.** The prompt is built
   from structured facts that carry their field's classification, never from the display `summary`;
   a classified value (or a classified document number) is replaced by `[withheld: <class>]` (or the
   record id) for a model not on this deployment's own hardware. At most 50 findings are listed, and
   the prompt says how many there are. With no findings the model is not called.
8. **Own refusal codes.** `unusual_entries_role_required`, `unusual_entries_needs_person`,
   `unusual_entries_ai_unavailable`, `unusual_entries_narrative_unrecordable`, declared on the API
   description. Not the shared `principal_names_no_person` / `ai_unavailable`: the emitter keeps one
   component per code and **refuses the whole document** when two routes declare one code with
   different bodies, so a shared code declared here would tie this route to every other route's
   wording of it.

Both routes sit behind the subscription gate as reads (unlike the Article 15 export, which a controller
must be able to answer whatever its plan): the scan reads the same records a list does, and a lapsed
tenant's list reads are refused.

The grant (`--unusual-entries-role`) is a new flag rather than "the roles holding `read` on
`JournalEntry`": the scan is a bulk read — up to the ceiling per entity, every request — which is a
different cost class from one list page, so a deployment opts in and names who may run it. It widens
nothing: what the scan sees is decided by the entity and field grants, and it is a tenant-scoped grant
in `ROLE_OPTION_IS_PLATFORM_AUTHORITY`.

The web page is `/review` ("Unusual entries"), linked from the Reports group for the finance roles;
it renders each rule's outcome sentence, the findings with links to the records, the thresholds and
the `notChecked` list, and requests the narrative on a button.

## Alternatives considered

- **Detectors that read through the store as the system, filtering the response by role.**
  - **Why not:** the finding set itself discloses (a duplicate pair names two bills the person may not
    list). Reading as the person is the owner's rule and the only way a skipped rule is honest.
- **Let the model pick the unusual entries from a sample of records.**
  - **Why not:** non-deterministic, unbounded in what it would need to be sent, and not explainable;
    every rule here has an exact answer in code.
- **A "vendor bank details changed" detector over `Vendor.updated_at` or the audit trail.**
  - **Why not:** measured, `Vendor` carries no bank-detail field, so any change would be flagged and
    none would be the one asked about; the audit trail is a separately granted, separately recorded
    read (ADR-0313). Declared in `notChecked`.
- **Run with the record-free redaction only.**
  - **Why not:** a field obligation that needs the record would then either leak (served) or empty the
    detector silently. Records whose required field the per-row pass redacts are withheld and counted.

## Consequences

- New flags: `--unusual-entries-role`, `--unusual-entries-ceiling`. The compose passes neither; the
  orchestrator decides.
- `BuildOperateHttpServerOptions.unusualEntries` and `CompileOperateServerOptions.unusualEntries`,
  passed at both `buildOperateHttpServer` sites in `node.ts`.
- The detectors' thresholds are code constants, not settings; a tenant cannot tune them yet.

## Verification

Unit: `unusual-entries.test.ts` (31) — each detector with positive and negative controls (a normal
pair, a different vendor, currency, total, a 30-day gap, void, a system entry, a non-round or small
amount, an exactly paid document, a full credit), the timezone control (03:00 UTC flagged, the same
instant in Tokyo not), and the routes over the real `erp-core` pack: `hr_manager` sees
`duplicate_bills` skipped (`entity_list_not_granted`), a controller sees it skipped when `Bill.total`
is classified and granted to `erp_admin` only while `erp_admin` runs it, a bare api-key is refused, a
cut read is named, a throwing read is that detector's alone. Mutation-checked: disabling the list
check fails the skip test, disabling the field check fails the redaction test.
`anomaly-narrative.test.ts` (8): classified values withheld from a vendor endpoint and sent to a
self-hosted one, a classified number replaced by the id, the 50-finding cap, the recorded event
carrying no prompt or answer, an unrecordable call refused 503, an oversized answer refused 502, an
empty answer refused. Web: `lib/unusual-entries.test.ts` (6), the page's vocabularies compared against
the server source as text.

Live, on PostgreSQL 16 with the catalog applied by `crossengin apply` (1001 statements), the API
connected as the non-owner `crossengin_app` role (`app-role.sql`: `superuser=f bypassrls=f`, owns 0
tables), `--store pg --pack erp-core --ai-design`, and `LOCAL_LLM_BASE_URL` pointed at a fake
OpenAI-compatible server answering in the local provider's streaming format. Records were created
through the real routes by an `erp_admin` api-key naming a person:

- Two bills from one vendor for `1200.00`, dated 2026-12-01 and 12-03, and a normal pair from another
  vendor for `300.00` and `450.00`: `duplicate_bills` ran over 4 bills and flagged exactly
  `BILL-2026-00001, BILL-2026-00002`.
- A bill of `300.00` paid `200.00` + `150.00` by completed outbound payments (two further rows, a draft
  and an inbound one, excluded by the fold): `overpaid_bills` flagged `BILL-2026-00003`, `350.00` against
  `300.00` due.
- Two credit notes of `60.00` and `50.00` against an invoice of `100.00`, both **accepted** by the
  invoice route: `credit_notes_exceed_invoice` flagged all three.
- A manual entry with `25000.00` lines, posted through `post` on a Sunday: flagged by
  `round_amount_manual_journal` and by `off_hours_manual_journal` — the latter only after the measurement
  below changed the rule.
- The same request as an `hr_manager` person: all six rules `skipped: entity_list_not_granted`, naming
  the entity, with no findings and no `findings` count. As the bare api-key: 403
  `unusual_entries_needs_person`.
- The tenant timezone set to `Mars/Olympus` (the settings route accepts it): the out-of-hours rule
  `skipped: timezone_unresolvable` and `timezone: null`; set to `Pacific/Kiritimati`: the same entry
  read as `Sunday 22:58 (Pacific/Kiritimati)`.
- The narrative: with the fake answering a summary, 200 with `aiWritten: true`, `max_tokens` 600 on the
  wire, and the prompt built from records and facts only (no display summary). The two controls: an
  answer of 5000 characters is 502 `response_too_long`, an answer of whitespace 502 `provider_error`.
  `meta.audit_log` holds one `ai.anomaly_narrative` row per call, as the person's user id, with
  provider, model, outcome and tokens and no prompt or answer text — `answered`, `response_too_long`
  and `provider_error` respectively (the last was first recorded as `answered`, found here and fixed:
  a row reading `answered` beside a 502 says a narrative was produced when none was served).
- `GET /v1/meta/openapi` rendered, and both operations reference the four declared refusal components.

**Measured live, and it changed the out-of-hours rule:** a manual journal entry posted through the
`post` transition carries **no `posted_at`** on the shipped pack — the field is stamped only by the
write effects that create system entries. Reading `posted_at` alone, the rule examined the entry and
could never flag one. It reads `posted_at` and falls back to `updated_at`: a posted entry admits no
further write, so for `state = posted` the post transition's own write is the last one.

## Open questions

1. A refused model call answers the guarded call's own status (402, 422, 502, or residency's 403/503),
   which `OpenApiRouteRefusal` cannot declare (403 and 503 only), so the API description lists four of
   the narrative route's refusals and not those.
2. The vendor-detail-change detector needs a bank-detail field on `Vendor` (or a payee record) and a
   decision about whether this grant may read the audit trail's `before`/`after`.
3. Thresholds are constants; a per-tenant setting would need its own validation and audit.
4. `WEEKEND_DAYS` is Saturday–Sunday; a Friday–Saturday weekend (e.g. the UAE) is flagged on Sunday
   and not Friday. The tenant settings carry `weekStartDay`, which is not a weekend.
5. The large-round-amount rule reads transaction-currency amounts, so `10000.00` means different things
   in JPY and USD; reading `functional_debit` needs a decision for lines written before it existed.
6. The two overpayment detectors each drain the completed payments; one shared fold would halve it.
7. The `post` transition stamps no `posted_at` on a manual journal entry, so a declared field is empty
   for exactly the entries a reviewer most wants dated; stamping it is a write-surface change, left.
8. `PUT /v1/admin/settings` accepts a timezone this runtime cannot resolve (`Mars/Olympus`), which this
   route reports by skipping its rule; refusing it at the settings route is the earlier place.
9. Nothing refuses credit notes that together exceed their invoice, or payments beyond a document's
   due amount; these rules report both, and whether either should be refused at write time is open.
