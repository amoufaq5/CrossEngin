# ADR-0628: Declared report schedules — one run per slot across replicas, stored deliveries, storage and webhooks

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0620, ADR-0582, ADR-0567, ADR-0487, ADR-0612, ADR-0598, ADR-0335, ADR-0333 |

## Context

ADR-0620 let a manifest's declared report run on the schedule it declares, and left six things open.
Each was a real gap on a deployment that runs more than one API replica or declares a destination
other than an email address:

1. **A slot ran once per replica.** The runner remembered the last slot it ran in a `Map` in its own
   process. Two replicas each ran every slot, and only the notice ledger's idempotency key kept a
   person from getting two notices. Every other effect of a run (and any future one) happened twice.
2. **Nothing was stored.** A recipient got a notice saying "your report is ready" that linked to the
   report page, which ran the report again as they are now. They could not see what the slot sent.
3. **`r2` and `webhook` deliveries were listed as not served** and did nothing.
4. **Recipients were matched against the first 1,000 active people.** A company with more people
   silently skipped an address beyond that point.
5. **A notice counted the report's rows.** A KPI or totals report has one summary row, so its notice
   always read "1 row".
6. **Labels read through a reference hop were read after the snapshot closed.** ADR-0620 put a
   database run's statements in one read-only snapshot; the hop labels were read on fresh
   statements afterwards, so a label could describe a later moment than the figures beside it.

The report engines themselves are not changed here.

## Decision

**A slot is claimed in the database before anything runs.** `meta.declared_report_slots` holds one
row per (tenant, report, slot) under a unique key. A replica runs a slot only if its
`INSERT … ON CONFLICT DO NOTHING RETURNING id` returns a row; every other replica reads `taken` and
moves on. A claim is taken again only by an `UPDATE` whose predicate re-asserts the state that
allows it: `released` (the company's gateway could not answer, so the slot is handed back for the
next tick) or `running` with a claim older than an hour (the process died). Two replicas racing for
an abandoned claim cannot both take it. A replica that found a slot held does not ask about it again
for an hour, which is when a dead holder's claim becomes takeable.

**What each slot left is stored per destination.** `meta.declared_report_deliveries` holds one row per
(slot, destination) under a unique key, so a retaken slot skips the destinations its first claim
already recorded. A person's delivery keeps the run's full answer (`result_json`, up to 4 MiB; over
that it is recorded `too_large` with no body). Rows expire after `--report-run-retention-days`, the
saved-report retention; a slot row is kept at least two days so the one-day look-back can never claim
a swept slot again. The saved-report tables could not be reused: their runs and deliveries reference
a saved report's row and owner, and a declared report has neither.

**A delivery's id is derived from the slot and the destination**, and the notice is recorded before
the delivery. The notice ledger and the delivery table are two stores, so a crash between the two
leaves either a notice whose delivery the retaken slot then records under the same id, or nothing.

**The recipient opens it, and only while they may still read it.**
`GET /v1/report-builder/declared/{reportId}/deliveries` lists the caller's own person deliveries of a
report the caller can see; `GET /v1/report-builder/declared-deliveries/{deliveryId}` opens one. It is
404 for anyone but the recipient, and 403 `report_delivery_access_narrowed` once the report no
longer runs for them or shows a column they can no longer read — the saved-report rule (ADR-0582).
The notice links to `/reports/builder/declared/<id>?delivery=<deliveryId>`, and the console page
shows the stored result, says when it ran and until when it is kept, and offers to run it now.

**Storage is a copy of what a person was sent.** An `r2` delivery writes each person recipient's own
result, as csv and/or json, through `@crossengin/files-s3` (a new `putObject`, 8 MiB cap) to the
deployment's object storage, under `<OBJECT_STORAGE_KEY_PREFIX>t_<tenant>/reports/<path>/<person>.<fmt>`.
The template is cleaned segment by segment and may name only `{reportId}`, `{date}` and `{slot}`, so
no template can leave the company's prefix. Every run is some person's own (ADR-0620), so a storage
delivery with no email recipient is reported as not served rather than run as anyone. It is refused
by name on the delivery row when the deployment has no object storage (`r2_storage_not_configured`)
or another bucket (`r2_bucket_not_served`), and `r2_put_failed` when the write fails. Formats other
than csv and json (the contract's default is `pdf`) are listed as not served.

**A webhook is the outbound webhook layer's, and it is run as the person who registered it.** A
`webhook` delivery is served only when `--integrations` is on and the company has an enabled endpoint
registered for exactly that URL **and subscribed to the new `report.delivered` event**; a URL match
alone is not consent. The report is run as the endpoint's creator, with their current roles, and
queued through ADR-0567's layer, which signs it with that endpoint's own secret, retries it and
delivers in order. One event per endpoint, report, slot and format, so a retaken slot queues nothing
twice. The declaration's `secretRef` is not read. Refused by name: `webhook_integrations_not_configured`,
`webhook_endpoint_not_registered`, `webhook_endpoint_not_subscribed`, `webhook_endpoint_owner_not_active`.

**Storage and webhooks carry no sensitive value.** Neither place checks anybody's access when it is
read, so their body strips every column, label and figure of a field the manifest classifies as
`pii`, `phi`, `regulated` or `commercial_sensitive` (the same set the outbound record events strip),
and names them as withheld. A report grouped by such a field is refused there
(`report_groups_by_sensitive_field`), since a group cannot be left out of its own rows. A person's own
stored delivery is unchanged: it shows what they may read.

**A recipient is looked up by address.** `meta.users.email` is unique, so each address is one indexed
lookup; nobody's place in a list of members matters.

**A notice describes what the run holds.** The kinds are `rows`, `groups`, `summary` (a KPI or totals
report), `empty` and `too_large`, carried in the correlation id with the delivery id. An older
three-part id still renders. `suppressIfEmpty` keeps meaning "no records matched": a totals run's
`rowsTotal` is the matched-record count, zero exactly when nothing matched.

**Hop labels are read inside the snapshot.** On the database path the hop reads run in the same
`compute` callback as the figures, inside the read-only snapshot; the record path reads them as before.

## Alternatives considered

- **An advisory lock per slot instead of a row.**
  - **Pros:** no new table.
  - **Cons:** the lock dies with the session, so a slot finished by one replica is claimable by the
    next tick of another; it holds a connection for the whole run.
  - **Why not:** the claim has to outlive the run to mean "this slot is done".
- **Reuse `meta.saved_report_runs` and `_deliveries`.**
  - **Why not:** both reference a saved report's UUID and owner; a declared report has neither, and
    faking either would put rows in a table whose readers assume both.
- **Run storage and webhooks as the job actor.**
  - **Why not:** ADR-0620's rule. It would hand the rows to a destination under authority nobody
    holds; the endpoint's creator is the person who chose to receive them.
- **Sign the webhook with the declaration's `secretRef`.**
  - **Why not:** nothing in the deployment resolves a vault reference, and the endpoint layer already
    holds a sealed per-endpoint secret with rotation.
- **Page through the members list to match recipients.**
  - **Why not:** one indexed lookup per address is exact and bounded by the 25 addresses a schedule
    may name; paging is bounded by the company's size.

## Consequences

- **Positive:** a slot runs once however many replicas serve; a recipient opens what was sent; storage
  and webhook declarations do something or say why not, on the row and at boot.
- **Negative:** two more tables (187); a slot costs a claim and a write per destination; webhook bodies
  sit in `meta.webhook_deliveries` until that layer's retention removes them.
- **Neutral:** the notice's correlation id grew two parts; `report.delivered` is subscribable only where
  `--report-builder --report-schedules` are on.
- **Reversibility:** additive tables; dropping them returns the old per-process behaviour.

## Implementation notes

- `apps/operate-server/src/report-declared-store.ts` (Postgres and in-memory stores, every statement
  under the row's tenant context with a `tenant_id` predicate), `report-declared-schedule.ts` (the
  runner), `report-declared-ports.ts` (storage and webhook ports), `report-schedule-routes.ts` (two
  routes), `report-builder-routes.ts` (`runDeclaredForDelivery`, `declaredShownNow`, the machine copy,
  hops in the snapshot), `automation-notices.ts`, `builtin-notice-content.ts` (Arabic).
- Both tables are erased with the company (Article 17); neither is retained. Pins moved: catalog 187,
  tenant references 136, erasure examined tables 134/136, tenant-scoped 152, six declared-report
  length CHECKs named in the admission census, three value-set domains declared.

**Verified live** on PG 16 in compose order (`crossengin-pg apply`, re-plan clean, `app-role.sql`,
`eraser-role.sql`, `document-indexes`), with **two API replicas** as the confined `crossengin_app` role
on one database and a manifest declaring two reports on `* * * * *` (a KPI, and a detail report over
`account_id.name` with an `r2` and a `webhook` destination), the shipped compose command plus
`--integrations --integrations-allow-loopback`:

- Eight minutes of slots: exactly one slot row and one person delivery per (report, slot), claims split
  between the two replicas, the other replica logging "claimed by another replica"; 17 notices, 17
  distinct idempotency keys.
- The `r2` destination recorded `r2_storage_not_configured` each slot (no object storage configured);
  the webhook recorded `webhook_endpoint_not_registered` until an endpoint subscribed to
  `report.delivered` was registered, then one signed delivery per slot reached a local receiver with a
  `crossengin-signature` header.
- The KPI's notice was `empty` (no sent invoices); the detail report's `empty`, then `rows:2`.
- HTTP: the recipient opened the stored delivery (200, two rows with `Acme Trading` read through the
  hop); another person with the same report got 404; no credential 401; the list was empty for a
  non-recipient.
- The statement log shows the hop read of `Account` inside the same `REPEATABLE READ READ ONLY`
  transaction as the aggregate and the row read, before its `COMMIT`.
- A `running` claim seeded two hours old was taken again by one replica and delivered once ("claim
  taken again"); a fresh claim seeded for the next slot was left alone.
- With a slot's rows expired by hand, a replica restart's sweep removed the slot and its deliveries.

Not verified live: a real S3 write (the unit tests use a fake bucket), and a KPI with a non-zero
count (unit tests cover the `summary` notice).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Objects written to storage are not swept by `--report-run-retention-days`; the bucket's lifecycle rule governs them, and the Article 17 object-storage erasure removes the company's prefix. Should the runner delete its own objects on expiry? | engineering | 2027-03-31 |
| A webhook delivery's body (non-sensitive report rows) is kept in `meta.webhook_deliveries` for that layer's retention (30 days by default). Acceptable, or should report events keep a shorter one? | engineering | 2027-03-31 |
| Two webhook declarations naming one URL in one format collapse to one queued event per slot. | engineering | 2027-03-31 |
| The console page does not list a person's earlier deliveries of a declared report (the list route exists). | engineering | 2027-03-31 |
| `pathTemplate` placeholders are `{reportId}`, `{date}`, `{slot}`; the reporting contract's example uses `<tenant>`-style names, which are written literally. | engineering | 2027-03-31 |

## References

- ADR-0620 (declared schedules), ADR-0582 (saved-report deliveries), ADR-0567 (outbound webhooks),
  ADR-0487 (object storage), ADR-0612 (read snapshot).
