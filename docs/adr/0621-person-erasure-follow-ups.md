# ADR-0621: One person's erasure follows links and references, and deletes what it kept when the obligation ends

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0428, ADR-0430, ADR-0488, ADR-0511, ADR-0595, ADR-0600, ADR-0615 |

## Context

ADR-0615 made one data subject's erasure possible: each entity declares `delete`, `anonymise` or
`retain`, a plan route shows what would happen and the erase route runs exactly that plan in one
transaction. It left five things open, and ADR-0600 left a sixth:

1. **`many_to_many` relations were not followed.** The walk that both the export and the erasure use
   listed them under `notFollowed`, so a person linked to a club, a course or a mailing list kept the
   link after erasure, and the export did not show it.
2. **A record that references the subject was reported only as a refusal.** If another entity held a
   reference to a record the plan deletes and the reference was `restrict`, the erasure was refused
   with no way to say "clear that reference instead". The only remedy was a schema change.
3. **The AI designer did not know the `erasure` declaration.** A tenant's own design never declared
   what happens to its records when a person asks to be forgotten, so an erasure on a tenant serving
   its own design refused every entity it reached.
4. **A retained record was retained for ever.** `retain` named an obligation (seven years of tax
   records, say) and nothing deleted the record when the obligation ended, so the proof's promise
   ("kept under `tax_records_7y`") had no end.
5. **The API description declared the tenant-status gate's write-blocked 403 on the five operations
   that gate exempts** (ADR-0600: submitting, verifying, extending and fulfilling a subject access
   request, and the deadline read), which a client reads as "this may be refused for a blocked
   tenant" when it may not.

## Decision

**1. The walk follows `many_to_many` links.** `dataSubjectAssociations(manifest)` lists every
association whose either side is an entity the walk reaches. `collectSubjectSections` reads each
reached record's links through the store's `listLinks` and emits a `linked` section naming the
related records and the links; the export's format is `crossengin.subject-access.v3`. In the
erasure, each link from an erased record is removed through the association write route (`DELETE
/v1/<owner>/{id}/<related>/{relatedId}`), so the person's grant on the owner decides it and the
removal is audited like any other unlink; a person who may not update the owner gets
`403 association_unlink_not_granted` in the plan, before anything is written. The related record
itself is never touched: a club survives its member.

**2. A reference field may declare `erasure: "clear"`.** On an optional `reference` field, it says
"if the record this points at is deleted or anonymised by an erasure, set this field to null".
`checkFieldErasure` refuses it anywhere else (a required field, a non-reference). The plan lists
every record that references an erased record: `reference_cleared_by_erasure` where the field
declares `clear`, and otherwise the refusal ADR-0615 already gave, which now names `erasure:
"clear"` as the remedy. The clear is the person's own `update` of the referencing record, checked in
the plan (`403 reference_clear_not_granted`), and runs first in the erase, before the target is
anonymised or deleted.

**3. The AI designer declares erasure.** `DESIGN_SPEC` gains one line on `dataSubject`, `erasure`
and its obligations, and the worked example's `Customer` marks `contact_email` as a data subject
field and declares `erasure: {action: "anonymise", …}`. `designErasureIssues` is a corrective retry
beside `moneyMarkerIssues`: an entity holding a data-subject field with no erasure declaration, a
`retain` with no obligation from `ERASURE_RETENTION_OBLIGATIONS`, an `anonymise` naming a field the
entity does not have, or `clear` on the wrong kind of field. The plan reads the manifest the tenant
is served, so a tenant's own activated design is what decides; this was already true and is now
verified live.

**4. A retained record is scheduled for deletion when its obligation ends.**
`ERASURE_RETENTION_PERIOD_YEARS` gives each obligation a period (tax 7, financial 7, medical 10,
audit 3, anti-money-laundering 5, Saudi VAT 6, UAE 5, Egypt 5) and pharmacovigilance none, because
that obligation lasts as long as the product is marketed and has no date to compute. The deletion
date is the erasure instant plus the period plus one year (`ERASURE_RETENTION_MARGIN_YEARS`), a
margin for a period that starts at the end of a financial year rather than on the day. A date that
does not exist rolls forward (29 February to 1 March).

The erasure writes one row per retained record into `meta.subject_erasure_retentions` (the 183rd
table, tenant-scoped with RLS isolation, unique per `(tenant_id, entity, record_id)`, erased with the
tenant) in the erasure's own transaction. A second erasure that retains the same record keeps the
later date. A sweep (`--subject-erasure-retention-sweep-ms`, hourly by default, at least one second,
only with `--subject-erasure`) reads each tenant's due rows, deepest first, and deletes each record
through the tenant's own gateway with the entity's own `delete` handler, as `--job-actor-role`,
through the system writer with a new `retention` origin. So every guard, lock and grant applies, and
each deletion is an ordinary audit row whose reason is
`retention:scheduled_deletion request:<id> schedule:<id>`. The outcomes: deleted; gone (the record
was already deleted, a 404); retried later (a 5xx, a throw, or a tenant whose state does not admit a
write, such as a suspended one); failed (any other refusal, kept with its code). The plan and the
erase response both show the schedule (`retentionPeriodYears` per entry,
`scheduledDeletionsIfErasedNow`, `erasure.scheduledDeletions`), and the console shows it on the
subject access page. The proof (`crossengin.subject-erasure.v2`) records `retainUntil` and what
happens after it.

**5. The five exempt operations declare a narrower 403.** The gate tells the API description which
operations it exempts, and on those the 403 is `TenantStateObligationProblem`, whose
`tenantStatus` admits only `deleted` (the one state that still refuses them), where every other
gated operation keeps the four-state problem.

**Two defects found live, fixed with this.**

- **An erasure that removed a link deadlocked for a minute and answered 500.** The unlink's audit row
  is written outside a transaction by default, so inside the erasure's unit of work it opened a second
  connection and waited for the tenant's audit-chain advisory lock, which the unit held. The audit
  recorder now writes into an enclosing transaction when there is one, and the unit of work now routes
  association calls (`listLinks`, `link`, `unlink`) to its transaction-bound store, which both
  Postgres stores now give one. The erase went from 60 s and a 500 to 0.1 s.
- **Any deployment mounting erasure could not build its per-tenant API description.** ADR-0615
  declared `subject_identifier_unverifiable` and `subject_erasure_not_served` with different sentences
  on different routes, and the document allows one body per code, so `/v1/meta/openapi` answered
  `openapi_declared_refusal_conflict`. One sentence per code now, shared by every route, with a test.

## Alternatives considered

- **Delete the related record of a `many_to_many` link.** Rejected: the other side is shared (a course
  has many students), and deleting it would erase other people's data.
- **Clear every referencing field automatically.** Rejected: whether a reference may become null is a
  fact about the business (an invoice line without its product is not the same record). A declaration
  makes the author decide; the plan names the remedy where it is missing.
- **Delete retained records from a nightly SQL statement.** Rejected: it would bypass the entity's
  guards, locks and grants and write no audit row. Going through the entity's own `delete` as the job
  actor is what every other job does (ADR-0430).
- **Schedule at exactly the end of the period.** Rejected: most retention periods run from the end of a
  financial year, which the platform does not know per record. One extra year errs toward keeping the
  record lawfully, not toward deleting it early.
- **A plain `deleted` tenant state on the exempt operations' 403, by documentation only.** Rejected: a
  client generated from the document would still model four states. The schema now says one.

## Consequences

- **Positive:** an erasure reaches links and references a person is tied to, and a record kept under an
  obligation now has an end that the platform enforces and audits. A tenant's own design can be erased.
- **Negative:** one more table and one more scheduler. The period table and the one-year margin are
  judgements, written in one place (`erasure.ts`). Pharmacovigilance records are never scheduled.

## What was verified

**Tests**, each package after rebuilding its dependencies: kernel (manifest 379, bootstrap 417),
operate-runtime 2,543 (92 files), operate-runtime-pg 1,029, tenant-lifecycle 589, tenant-lifecycle-pg
631, kernel-pg 973, testing 840 (24 files, all sixteen workspace rules), operate-web 5,616, and
operate-server 9,080 (308 files) after the last change. Typecheck clean on every changed package.
Pins re-derived rather than raised: the erasure examines 131 tables (was 130), the catalog has 183,
`meta.tenants.id` has 133 references, 68 instant ranges.

**Live** on PostgreSQL 16 in compose order (`crossengin apply` 1,149 statements, `app-role` with DML on
156 of 183 tables, `eraser-role` with DELETE on 131 including the new table, `document-indexes` 74 of
74), the API as `crossengin_app` with `--pack erp-core --store pg --per-tenant-manifests
--subject-access-role erp_admin --subject-erasure --subject-erasure-retention-sweep-ms 3000
--tenant-status-gate --credential-login`:

- A tenant with two `erp_admin` people, serving its own activated design: `Patron` (data subject,
  `delete`), `Club` linked to `Patron` many-to-many, `CourtBooking` referencing `Patron` with
  `restrict` and `erasure: "clear"`, and `FeeReceipt` retained under `tax_records_7y`.
- The plan for patron Ann showed the club link `link_removed`, the booking
  `reference_cleared_by_erasure`, the receipt `retained` with `retentionPeriodYears: 7` and its
  scheduled date, and counts of one each. The erase answered `complete` with an anchored tombstone and
  `scheduledDeletions` (`retainUntil` 2034-12-25).
- In the database afterwards: Ann gone and Bo kept; Ann's link removed and Bo's kept; the booking's
  `patron_id` null; the receipt kept; one schedule row `scheduled`. Audit rows for the booking update
  (values redacted), the unlink and the delete.
- After moving the schedule's `retain_until` one minute into the past, the sweep deleted the receipt
  within its interval: the row `deleted`, one attempt, an audit row `feeReceipt.delete` with actor
  `system` and reason `retention:scheduled_deletion request:sar_… schedule:…`, and the log line.
- `/v1/meta/openapi` built (335 paths): the submit route's 403 is the obligation problem, the list
  route's is the ordinary one, and the obligation problem's `tenantStatus` admits only `deleted`.
- With the tenant suspended, a patron create was 403 and a subject access request submit was 201 (the
  positive control); reactivated, 200.
- `verify-chain` for the tenant: OK, 38 signatures valid, exit 0.

The cluster was deleted afterwards.

**Not verified:** `--store pg-columns` live (unit-tested only; its join tables and `withTransaction`
link methods are new), the AI designer against a real model (scripted provider only), two replicas
running the sweep at once, and the console page in a browser (typecheck and tests only).

## Open questions

- **The schedule table carries no `DELETE` fence.** A tenant-context session can delete its own
  schedule rows, which cancels a scheduled deletion and so keeps a record longer than promised. It is
  not a retained table (it is erased with the tenant), so ADR-0400's rule does not cover it; a fence
  would need its own reason.
- **Two replicas may both try one deletion.** The second gets a 404 and marks the row `gone`, which is
  harmless but counts twice in two logs. A claim column would avoid it.
- **No route lists scheduled deletions.** The store has `list`; the console shows them only on the
  request that created them.
- **Links outside a unit of work.** A store whose transaction-bound store lacks link methods (the
  plaintext-guard fallback) still unlinks outside the transaction; the in-memory store has no
  `listLinks`, so an erasure there follows no links.
- **Self-associations** (an entity linked to itself) are followed on both sides; whether both should
  be removed is a product decision.
- **The period table** is a judgement per obligation; a company that keeps tax records for ten years
  has no way to say so yet.
- **Pharmacovigilance records are never scheduled**, by design, and nothing reminds anyone to review
  them.
