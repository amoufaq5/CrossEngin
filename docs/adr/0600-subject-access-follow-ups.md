# ADR-0600: Access and deletion requests count from the controller's day, and the subject is told of an extension

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0387, ADR-0500, ADR-0568, ADR-0571, ADR-0595 |

## Context

ADR-0595 made a data subject's access or portability request a tracked request with an Article 12(3)
deadline and left nine open questions. The owner accepted a decision on seven of them; this ADR
records what was built for each. The two it does not touch are per-subject erasure (still unbuilt)
and public-holiday rules (still not modelled).

What was missing or wrong, by item:

1. **Two rules for one extension.** An access request refused an extension after its deadline; the
   Article 17 deletion request's `planDeadlineExtension` allowed one. Article 12(3) requires the
   subject to be told of an extension, with its reasons, within one month of receipt, so an extension
   granted after the original period cannot be lawful for either kind.
2. **UTC days.** Both deadlines counted from the UTC day of receipt. A controller east of UTC that
   received a request late in its own day got a deadline a day later than its own calendar gives.
3. **A suspended company could not answer.** `--tenant-status-gate` refuses writes for a suspended,
   archived or pending-deletion tenant, so such a company could not verify, fulfil, reject or extend
   its access requests, while the sweep went on reporting them as due.
4. **The sweep only logged.** Nobody was told in the product that a request was approaching or past
   its deadline.
5. **The subject was never told of an extension.** The platform recorded that a deadline was extended
   and why, and sent nothing.
6. **`subject_id` could make a row unreadable.** The column is a UUID referencing
   `meta.data_subjects(id)`, while the contract field expects that subject's own `ds_…` id. The store
   read the column raw, so any row carrying `subject_id` would have been refused by the contract.
   Nothing wrote one yet.
7. **No table CHECKs.** The pairings between a request's status and the fields that status needs were
   enforced by the contract only.

## Decision

1. **One rule.** `planDeadlineExtension` refuses an extension whose instant is after the deadline in
   force, with the new refusal `deadline_already_passed` (an unreadable instant is refused too). The
   access-request plan already refused this. The deletion route answers it as its existing
   `409 extension_refused` with `refusal: "deadline_already_passed"`. This changes behaviour for
   deletion requests and is in `deploy/README.md`.
2. **The controller's day.** A new module, `packages/tenant-lifecycle/src/local-day.ts`, counts a
   deadline as calendar months or days from the receipt day **in an IANA zone**, ending at 23:59:59.999
   of the last day in that zone. The zone is the tenant setting `defaults.timezone` (it already
   existed). Both request kinds use it at submission. When the setting is unset, unresolvable, or the
   settings cannot be read, the day is UTC, and the 201 says which through
   `deadlineZone: {timeZone, source}` with `source` one of `tenant_settings`, `utc_unset`,
   `utc_unresolvable`, `utc_unreadable`. The settings write refuses a zone the runtime cannot resolve
   (`422 timezone_unresolvable`); the read path is not changed, because it discards a whole settings
   document it cannot parse, and refusing there would wipe every other setting. An access request
   records its zone in a new column, `deadline_time_zone`, so the contract can recompute its Article
   12(3) cap on the same calendar and an extension adds its months on that calendar too. A deletion
   request needs no column: its cap is 93 days from submission, and a 90-day window ending at the end
   of a local day stays inside it.
3. **A read-only company can still answer.** `withTenantStatus` lifts its write refusal for exactly the
   five access-request writes (submit, verify, fulfil, reject, extend), through
   `DEFAULT_WRITE_OBLIGATION_OPERATION_IDS`. A `deleted` tenant is still refused everything, an unknown
   tenant is still refused, an unreadable directory is still a 503, and every other write, including the
   standalone export, stays refused.
4. **The sweep notifies.** For each approaching or breached request the hourly sweep records one in-app
   notice (`automation.subject_access_deadline`) to each holder of a `--subject-access-role`, in
   ADR-0500's shape. The idempotency key carries the user, the request, the standing and the deadline,
   so the hourly repeat of one standing records nothing, a change of standing (approaching to breached)
   records again, and an extension (a new deadline) can tell again. ADR-0568's copies send it by email
   where email is configured, and to push; not by SMS. A notice store that cannot be written costs the
   notices and never the log line.
5. **The subject is told.** A request may carry the requester's email address (`contactEmail` at
   submission, validated, stored in the existing `submitted_by_contact` column, never returned). When an
   extension is granted, the store's `UPDATE` stamps `extension_notice_queued_at` only if that address
   has a sendable shape and the deployment records notices, and in the same transaction records an
   email dispatch (`subject_access.extension_notice`) whose audience names the request, ADR-0571's
   pattern: the ledger holds no address and no reason. The drain resolves the address and the notice's
   facts (the reason, the new deadline, the receipt day, the zone) from the request when it sends. The
   recorder is wired only where an email can go out (an email sender and a running drain). The 200 says
   `subjectNotice: {queued: true, queuedAt, channel: "email"}`, or `queued: false` with
   `no_contact_address`, `contact_address_not_sendable` or `notices_not_recorded` and a sentence.
6. **`subject_id` is translated on read.** The store's column list reads `subject_id` as the referenced
   subject's own id: `(SELECT ds.subject_id FROM data_subjects ds WHERE ds.id = … AND ds.tenant_id = …)`.
   The column stays a UUID foreign key, so no migration is needed, and the join is bounded to the
   request's own tenant.
7. **Five table CHECKs.** On `meta.subject_access_requests`: the extension fields travel together and
   follow receipt; four-eyes (verifier is not submitter); a request past `verified` was verified; each
   answer carries its fields; a subject is named by all four digest facts or by `subject_id`. Each is no
   stricter than the contract (the rejected-reason check uses `btrim`, which strips spaces only, so it
   admits a tab-only reason the contract refuses). On an empty table they apply with the bootstrap. On a
   table holding rows the reconciler reports each one with its SQL rather than running it.

## Alternatives considered

- **Leave deletion extensions as they were.**
  - **Pros:** no behaviour change.
  - **Cons:** two rules for one Article 12(3) obligation, and the late one is not lawful.
  - **Why not:** the owner chose one rule.
- **Count both deadlines in UTC and only show the local day.**
  - **Pros:** no new column, no zone handling in the contract.
  - **Cons:** the deadline would still be a day off for a controller east of UTC.
  - **Why not:** the deadline is a legal fact and should be the controller's.
- **A new settings key for the deadline zone.**
  - **Pros:** separate from the display zone.
  - **Cons:** two zones per company to keep in step, for no gain.
  - **Why not:** `defaults.timezone` already says where the company is.
- **Validate the zone on settings read too.**
  - **Pros:** catches a zone stored before this change.
  - **Cons:** the read path discards the whole document on any parse failure.
  - **Why not:** an unresolvable stored zone falls back to UTC and says so instead.
- **Exempt the whole subject-access surface from the gate, export included.**
  - **Pros:** simpler.
  - **Cons:** the standalone export is a separate act with no request behind it.
  - **Why not:** only the request lifecycle is the obligation; fulfil runs the export itself.
- **Store the notice text in the ledger.**
  - **Pros:** the drain needs no read of the request.
  - **Cons:** the reason and the address would sit in a table nothing erases with the request.
  - **Why not:** ADR-0571's audience pattern keeps both on the request only.
- **Fix `subject_id` by changing the column to TEXT holding the `ds_…` id.**
  - **Pros:** no join on read.
  - **Cons:** a migration on a populated table, and the reference to `meta.data_subjects` is lost.
  - **Why not:** the translation is one bounded subquery and keeps the reference.

## Consequences

- **Positive:** both deadlines are the controller's; a suspended company can meet its obligation; the
  people who answer requests are told before and after a deadline; the subject is told of an extension
  when an address is on file; a row carrying `subject_id` reads; the database refuses an incoherent row.
- **Negative:** a deletion-request extension after the deadline now fails where it succeeded. The five
  CHECKs are standing manual SQL on an existing deployment whose table holds rows. The extension
  notice depends on an email sender and the drain.
- **Neutral:** requests stored before the upgrade keep the deadline they were given; their
  `deadline_time_zone` is NULL and is read as UTC.
- **Reversibility:** the two columns are nullable and the CHECKs can be dropped by name; the gate
  exemption is one constant.

## Implementation notes

- `packages/tenant-lifecycle/src/local-day.ts` (new): `deadlineZoneOf`, `localDayOf`,
  `endOfLocalDay`, `addCalendarMonths`, `addCalendarDays`, `localDayDeadline`, `isResolvableTimeZone`.
  `packages/data-lineage/src/access-deadlines.ts` computes the access deadline and its cap with them.
- `packages/tenant-lifecycle/src/gdpr-deletion.ts`: `deadline_already_passed`.
- `packages/kernel/src/bootstrap/meta-schema.ts`: `deadline_time_zone` (pattern CHECK),
  `extension_notice_queued_at` (instant range), five table constraints.
- `packages/operate-runtime/src/subject-access-requests.ts`: zone at submission, `contactEmail`,
  `contactAddressOnFile`, `deadline.timeZone`, `deadline.extensionNoticeQueuedAt`, `subjectNotice`;
  `admin-handlers.ts`: `timezone_unresolvable`.
- `apps/operate-server/src/subject-access-notices.ts` (new): the requester audience, the dispatch, the
  facts. `subject-access-request-store.ts`: the translation, the columns, the in-transaction recorder,
  `contactFor`, `extensionNoticeFacts`. `recipient-resolver.ts`, `delivery-drain.ts` and
  `builtin-notice-content.ts`: the requester reader. `automation-notices.ts`: the deadline notice and its
  sweep pass. `tenant-status-gate.ts`: the exemption. `deletion-request-routes.ts`: the local-day
  deadline. `node.ts`: the wiring, the producers and the boot lines.
- Console: the submit form takes the requester's email; each request shows its zone, whether a contact
  is on file and whether the subject was told of an extension; English and Arabic.

### What was verified

Package tests and typechecks, all passing: tenant-lifecycle 526, tenant-lifecycle-pg 609,
data-lineage 166, kernel 1009, kernel-pg 948, testing 840, operate-runtime 2475, operate-server
8780 in the full run plus 3 resolver tests added after it (70 in that file), operate-web 5229.

Live, on PostgreSQL 16 in compose order (owner `crossengin`, `crossengin apply` 1133 statements,
`app-role.sql`, `eraser-role.sql`, `document-indexes`), the API as the confined `crossengin_app` with
`--credential-login --tenant-status-gate --notification-drain-ms 3000 --read-state-any-person
--subject-access-role erp_admin` and SES pointed at a local stand-in:

- `defaults.timezone: "Mars/Olympus"` → 422 `timezone_unresolvable`. With none set, a request
  answered `deadlineZone {UTC, utc_unset}` and a deadline of 2027-01-24T23:59:59.999Z. With
  `Asia/Dubai`, the next answered `{Asia/Dubai, tenant_settings}` and 2027-01-24T19:59:59.999Z.
- With a contact address, an extension by the second person answered `subjectNotice.queued: true`;
  one `subject_access.extension_notice` email dispatch was recorded and completed, and the stand-in
  received it at the requester's address with the reason, "received … 24 December 2026" and "until 24
  March 2027". The address never appeared in a response. Without one, `queued: false,
  no_contact_address`.
- Suspended: `POST /v1/vendors` 403 (control); access-request submit 201, verify 200, fulfil 200
  (`complete`); the standalone export 403. With the tenant set `deleted`, submit 403.
- An approaching and a breached request inserted by SQL (one named only by `subject_id`): the list
  read both with `unreadable 0`; the sweep logged both and queued 2 notices each (one per role holder),
  each with an email copy; a restart queued none.
- Deletion requests: the deadline counted in Dubai (2027-01-23T19:59:59.999Z); an extension inside
  the deadline 200; one after it 409 `extension_refused`, `deadline_already_passed`.
- Upgrade: with the five CHECKs and two columns dropped on a 5-row table, `apply --plan` planned the two
  `add_column` steps and reported the CHECKs (`constraint_needs_validation` for the one naming a column
  not yet added, `constraint_widening_unproven` with a `BEGIN … COMMIT` block for the rest). After
  `apply`, the re-plan reported all five as `constraint_widening_unproven`; running the printed blocks
  left `nothing to do`.

The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The API description still declares the tenant-status gate's write-blocked 403 on the five exempt operations, which no longer answer it for a read-only state. | Maintainers | Open |
| A future writer of `subject_id` must translate a `ds_…` id to the `meta.data_subjects` row's UUID on write; nothing writes the column today. | Maintainers | Open |
| The requester's contact address is not returned by any route, so a wrong address can only be corrected by a new request. | Maintainers | Open |
| Requests stored before the upgrade keep their UTC deadline; nothing recomputes them. | Maintainers | Open |
| The extension notice is email only; a request that arrived by post or telephone still needs the controller to tell the subject. | Maintainers | Open |
| Per-subject erasure and public-holiday rules (ADR-0595) are untouched. | Maintainers | Open |

## References

- GDPR Articles 12(3), 12(4), 15, 17, 20; Regulation 1182/71 Article 3.
- ADR-0387 (the deletion deadline sweep and extension), ADR-0500 (automation notices), ADR-0568
  (email copies), ADR-0571 (the applicant audience), ADR-0595 (access requests).
