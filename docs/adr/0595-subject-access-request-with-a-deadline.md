# ADR-0595: A data subject's access request is a tracked request with a deadline

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0321, ADR-0387, ADR-0400, ADR-0488, ADR-0500 |

## Context

ADR-0488 built the controller-side export for GDPR Articles 15 and 20: behind `--subject-access-role`,
a person finds a data subject by a field the manifest marks `dataSubject: true`, the export walks the
subject's records under a ceiling, and the identifier is recorded in `meta.audit_log` as a keyed
digest before anything is served. Its own open question was that the export is not a request with a
deadline. A tenant had to keep the Article 12(3) clock somewhere else.

`meta.subject_access_requests` was catalogued and had no writer. Its contract, in
`@crossengin/data-lineage`, had two defects that made it unusable as that record:

- **A month was 30 days.** `SUBJECT_DEADLINE_DAYS.gdpr_article_15 = 30`, and the schema refused a
  `deadlineAt` past `submittedAt + 30 days`. Article 12(3) says one month. A month counted as Regulation
  1182/71, Article 3(2)(c) counts it ends on the same date in the next month, clamped to that month's
  last day; 30 days is a day short for a request received on 10 January and past the month for one
  received on 30 January.
- **The extension could not be recorded.** Article 12(3) lets the controller extend by two further
  months, once, telling the subject within the first month with reasons. The schema refused any
  deadline past one period and had no field saying a deadline had been extended. So the one lawful
  extension read as a breach of the contract, and a row recording it would have been refused on read.

The table also had no column for who submitted, verified, answered or refused, no way to name a
subject except a `meta.data_subjects` row (which nothing writes), and `subject_id` and
`submitted_by_contact` were NOT NULL. `gdpr_article_20` was not a legal basis at all.

## Decision

A data subject's access or portability request is a row in `meta.subject_access_requests`, created and
moved by seven routes under the existing `--subject-access-role` grant, with a server-computed Article
12(3) deadline that an hourly sweep reports on.

**The deadline.** `access-deadlines.ts` in `@crossengin/data-lineage` holds the rule per legal basis as
`{initial, extension, source}` periods in months or days. GDPR Articles 15 and 20 are one month plus at
most two further months. The deadline is the last millisecond, in UTC, of the day one calendar month
after receipt (31 January → 28 February). It is always computed by the server from the receipt instant;
the submit body cannot name it. An extension is counted from receipt, so a GDPR deadline extended by two
months is receipt + three months. `planSubjectAccessExtension` refuses an extension without a reason, on
an answered request, a second time, beyond the rule, or after the deadline has passed. The contract now
admits an extended deadline up to that cap and requires the three extension fields together.

**The lifecycle.**

- *Submit* (`POST /v1/meta/subject-access/requests`): right (`access` → `gdpr_article_15`, `portability`
  → `gdpr_article_20`), entity, field and value. The field must be a `dataSubject` identifier. The value
  is stored only as an HMAC under the per-tenant key ADR-0488 derives from the credential pepper, with the
  pepper's version. The submitter is the signed-in person.
- *Verify* (`…/{id}/verify`): the requester's identity was checked. Refused
  `subject_access_verifier_is_submitter` for the person who submitted, in the route and again in the
  `UPDATE`'s predicate (`submitted_by IS DISTINCT FROM $verifier`). Actor ids are lowercased first, so a
  credential in upper case does not get past the comparison.
- *Fulfil* (`…/{id}/fulfil`): the person types the value again, it must match the stored digest under the
  stored key version (`subject_identifier_mismatch` otherwise; a retired pepper is still used for an older
  request), the ADR-0488 export runs as that person, and the sha256 of its canonical JSON is stored on the
  request (`bundle_sha256`). An incomplete export leaves the request `partial_complete`, which can be
  fulfilled again.
- *Reject* (`…/{id}/reject`): a reason is required (Article 12(4)). A refusal after the deadline is
  answered `answeredLate: true` and is a late answer to the sweep.
- *Extend* (`…/{id}/extend`): one or two months, with a reason, once, before the deadline.

Every route needs the grant and a person: a shared api-key or an agent is refused
`subject_access_request_needs_person`. Each act is recorded in `meta.audit_log` before it is written
(`subject_access.request_<act>`, 503 `subject_access_unrecordable` if it cannot be). The record names the
request, the status and the deadline, and never the identifier value or a free-text reason, because that
log outlives the tenant's erasure. If a recorded act's write does not land (a race, or a store error), a
second record says `act_not_applied`. Every write re-checks the state it was decided from in its own
`WHERE`, so two people acting on one request at once cannot both succeed.

**The sweep.** The existing automation scheduler (ADR-0500) gains a pass that, once an hour per
company, reads the waiting requests (nearest deadline first) and the answers recorded after their
deadline, and logs each one whose standing is reported by ADR-0387's vocabulary: `approaching` (within
seven days), `breached`, `answered_late`, and the two standings for a record that cannot say. Unreadable
rows and a cut page are logged as such rather than read as a clean sweep. It covers active, suspended,
archived and pending-deletion companies, because each of them received its requests. It writes nothing
and pages nobody.

**Storage and erasure.** New nullable columns only, each with a CHECK that rides on its `ADD COLUMN`;
`subject_id` and `submitted_by_contact` become nullable; `legal_basis` gains `gdpr_article_20`. The table
gets ADR-0400's restrictive `FOR DELETE USING (false)` fence, so a tenant cannot delete the record of a
request it owes an answer to. It is **not** in either retention set: it is the tenant's working record and
the Article 17 erasure empties it with the rest. The audit rows recording each act are retained.

**Console.** Settings → Subject access lists requests (waiting or all), records one, and offers verify,
fulfil (with a download of the export), refuse and extend, in English and Arabic.

## Alternatives considered

- **Keep the request outside the platform (the ADR-0488 position).**
  - **Pros:** nothing to build.
  - **Cons:** the deadline is the part regulators measure, and nothing reported it.
  - **Why not:** the table and most of the contract already existed.
- **Store the identifier, or a plain sha256 of it, on the request.**
  - **Pros:** fulfilment would not need the value typed again.
  - **Cons:** a plaintext identifier sits in a table the tenant can read; an unkeyed hash of an email
    address is reversible by guessing.
  - **Why not:** ADR-0488's keyed digest already exists and its key is per tenant and rotatable.
- **Name the subject through `meta.data_subjects`.**
  - **Pros:** it is what `subject_id` was for.
  - **Cons:** nothing writes that registry, and its `primary_identifier_sha256` is unkeyed.
  - **Why not:** it would need a second subsystem. `subject_id` is kept, nullable, for later.
- **Allow an extension after the deadline has passed.** The Article 17 plan (`planDeadlineExtension`)
  does not refuse it.
  - **Pros:** a controller who forgot can still record an extension.
  - **Cons:** Article 12(3) requires the subject to be told within the first month; an extension recorded
    afterwards would turn a breach into an apparent extension.
  - **Why not:** refused here. The two plans now differ on this point; see the open questions.
- **Days instead of calendar months.**
  - **Why not:** that is the defect being fixed. Bases whose law counts days (CCPA 45 + 45, PIPEDA 30 + 30)
    keep days in the same rule shape.

## Consequences

- **Positive:** a deployment with `--subject-access-role` can show and report the Article 12(3) clock for
  each request, and a late answer is recorded as late.
- **Positive:** a request cannot be answered without a second person having verified the requester.
- **Negative:** fulfilling needs the identifier value typed again.
- **Negative:** the list and the console refuse a shared api-key, even for reading.
- **Neutral:** `@crossengin/data-lineage` now has importers (`operate-runtime`, `operate-server`); the root
  README and its fence say the request lifecycle is served and the provenance graph is not.
- **Reversibility:** the routes mount only with the flag and a Postgres store. The columns are nullable and
  can be left in place if the feature is removed.

## Implementation notes

- Contract: `packages/data-lineage/src/access-deadlines.ts`, `subjects.ts` (`SUBJECT_ACCESS_DEADLINES`,
  `SUBJECT_ACCESS_ANSWER_INSTANT`, `UNANSWERED_SUBJECT_ACCESS_STATUSES`, `assessSubjectAccessDeadline`,
  `planSubjectAccessExtension`). `SUBJECT_DEADLINE_DAYS` is removed. The deadline standings are
  `@crossengin/tenant-lifecycle`'s, re-exported.
- Routes: `packages/operate-runtime/src/subject-access-requests.ts`; the export is refactored into
  `exportSubjectAccess` in `subject-access.ts` so fulfil and the ADR-0488 route share it. Refusals and
  response descriptions are declared for the API description.
- Store: `apps/operate-server/src/subject-access-request-store.ts`, every statement under
  `withTenantContext` and naming `tenant_id` in its predicate; reads parse through the contract and return
  refused rows beside the readable ones (ADR-0373).
- Sweep: `apps/operate-server/src/subject-access-deadline-sweep.ts`, run by `AutomationNoticeScheduler`'s
  `subjectAccessDeadlines` option. The scheduler is now built whenever the request store exists.
- `deploy/postgres/roles/eraser-role.sql` grants the deletion role `DELETE` on the table, which is now
  fenced against the app role. Run it again on upgrade (the compose does on every `up`).

**Verified live** on PostgreSQL 16, in compose order (catalog apply, `app-role`, `eraser-role`,
`document-indexes`), with the API connecting as the confined `crossengin_app` role and running the shipped
compose `command:` plus `--subject-access-role erp_admin`:

1. A shared api-key naming the tenant was refused `subject_access_request_needs_person` on submit, verify
   and list; a member without the grant was refused `subject_access_role_required`; a body naming a
   deadline was 400.
2. Alice submitted an access request for a contact's email on 2026-12-24; the deadline was
   2027-01-24T23:59:59.999Z.
3. Alice verifying her own request was 403 `subject_access_verifier_is_submitter`; fulfilling before
   verification was 409; Bob verified it (200, `verifiedBy` Bob).
4. Bob extended it by two months (deadline 2027-03-24T23:59:59.999Z); a second extension was 422
   `already_extended`.
5. Fulfilling with another address was 422 `subject_identifier_mismatch`; with the right address in
   upper case it was 200, status `complete`, and the export's sha256 was on the request and in the
   response.
6. The stored row held the digest, key version, the three actors and the extension, and nothing
   matching the address; `meta.audit_log` held `submitted`, `verified`, `extended`, `exported` and
   `fulfilled` rows, none containing the address.
7. As the app role, a tenant-context `DELETE` on the table was refused, and a read with no tenant context
   saw no rows.
8. With a seeded breached request and a seeded approaching one, the sweep at boot logged both by request
   id, standing and days. An earlier seed whose deadline was past the contract's cap was logged as an
   unreadable row, not dropped. Extending the breached request was 422 `deadline_already_passed`;
   refusing it answered `answeredLate: true` and standing `answered_late`.
9. The OpenAPI document listed the seven request paths.
10. Migration: on a populated table reverted to the old shape (old `legal_basis` CHECK, NOT NULL
    `subject_id` and `submitted_by_contact`, no new columns, no fence, one legacy row), `crossengin apply
    --plan` planned 15 steps with nothing unreconciled, they applied, the re-plan was empty, and the legacy
    row was intact.

The console page was checked by the type checker, the i18n parity tests and the literal scan, not in a
browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Per-subject erasure (Article 17 for one person) is not built; this ADR tracks access requests only. | Maintainers | Open |
| The Article 17 extension plan allows an extension after the deadline and this one refuses it. Should the two agree? | Maintainers | Open |
| `subject_id` is a UUID referencing `meta.data_subjects(id)` while the contract expects a `ds_…` id, so a row written by something else with `subject_id` set would be unreadable. Nothing writes one today. | Maintainers | Open |
| The receipt day is counted in UTC. A controller east of UTC receiving a request late in its local day gets a deadline one day later than its local calendar would give. | Maintainers | Open |
| The extension, verification and answer pairings are enforced by the contract, not by table CHECKs (a new table constraint on a populated table would need a manual step). | Maintainers | Open |
| The sweep only logs. It sends no notice and pages nobody; a notice to the subject-access role holders would be ADR-0500's shape. | Maintainers | Open |
| The tenant-status gate refuses writes for a suspended tenant, so a suspended company cannot answer its requests through the API although the sweep still reports them. | Maintainers | Open |
| The platform records that a deadline was extended and why; it does not send the subject the Article 12(3) notice. | Maintainers | Open |
| Public-holiday rules (Regulation 1182/71 Article 3(4)) are not modelled; the deadline is never later than the law's. | Maintainers | Open |

## References

- GDPR Articles 12(3), 12(4), 15, 20.
- Regulation (EEC, Euratom) No 1182/71, Article 3.
- EDPB Guidelines 01/2022 on data subject rights — Right of access.
- ADR-0321 (asynchronous Article 17 requests), ADR-0387 (deadline sweep and extension), ADR-0400 (DELETE
  fences), ADR-0488 (subject access export), ADR-0500 (automation scheduler).
