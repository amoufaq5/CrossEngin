# ADR-0637: Declared report deliveries — earlier deliveries in the console, placeholders refused by name, one webhook per address, stored objects swept

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0628, ADR-0582, ADR-0620, ADR-0567, ADR-0574, ADR-0487, ADR-0362 |

## Context

ADR-0628 made a manifest's declared report run once per slot across replicas, store what each slot
sent, and write to object storage or a webhook. It left five open questions, each a real gap:

1. **The console could not show a person's earlier deliveries.** The list route existed; the page only
   opened the one delivery a notice linked to. There was no way to see last week's result without the
   notice, and no way to download a stored result: the page's CSV button ran the report again as the
   reader is now.
2. **A `pathTemplate` written the way the reporting contract's own example writes it was written
   literally.** `packages/reporting`'s test uses `reports/<tenant>/<yyyy-mm>/<report>.pdf`. The engine
   only knows `{reportId}`, `{date}` and `{slot}`, and its segment cleaning turned `<tenant>` into the
   word `tenant`. So every slot wrote the same key and overwrote the slot before it, and nothing said
   so. An unknown `{name}` was already refused, but the refusal did not say which name.
3. **Two webhook declarations naming one address collapsed into one event per slot.** The contract
   refuses a URL named twice in one schedule, but compares the strings as spelled.
   `https://hooks.example.com/r` and `HTTPS://Hooks.Example.com:443/r` pass the contract, resolve to
   the same registered endpoint, and share the outbound event's idempotency key. So one event was
   queued, while both delivery rows said `delivered`.
4. **Objects written to storage outlived `--report-run-retention-days`.** The flag claims to say how
   long a stored delivery is kept. A copy in storage is a delivery, but only its row was swept.
5. **A report's webhook body sat in `meta.webhook_deliveries` for the integrations retention** (30 days
   by default), even when the deployment keeps the same rows as a stored delivery for less.

ADR-0582's saved-report schedules share none of these: they deliver to people only and already list
and download their deliveries. Nothing in this ADR changes them.

## Decision

**The console lists the reader's own earlier deliveries.** The declared report page shows *Your
earlier deliveries* below the result: when each slot ran, what it left (ready, too large, nothing
matched, not sent, refused), until when it is kept, an **Open** button that shows that delivery in
place, and **Download CSV** for a delivered one. The list comes from the existing route, which lists
only the caller's own deliveries and answers 404 for a report not shown to them. When the route is not
served (no report schedules on the deployment), the section is not shown and the report still runs.

**A stored delivery downloads as the CSV it sent, not as a new run.**
`GET /v1/report-builder/declared-deliveries/{deliveryId}/csv?locale=` is new. It applies the same
access check as opening the delivery, through one shared function: recipient only, 404 for anyone
else, 403 `report_delivery_access_narrowed` once a column it shows is one the reader may no longer
read. So the download can never be less strict than the page. The stored body already carries
everything the CSV writer reads (the planned columns, groups and aggregates, the rows, the totals).
`report-stored-body.ts` parses it with zod and never trusts it by its type (ADR-0362). The export
route's own writer then writes it, headed in the reader's language now. A body that does not parse,
or a slot that kept nothing, is 404 `report_delivery_not_found`. No new refusal code.

**An unknown placeholder is refused by name, including the contract's `<name>` style.** We do not give
the contract's angle-bracket names a meaning, because the contract defines none: they appear in one
test fixture, and `<yyyy-mm>` invites `<yyyy>`, `<dd>` and every other format somebody might expect.
Each part of a template the engine would not honour is named in the `path_template_invalid` detail
(logged at boot), with what to write instead:

- `<tenant>`: leave it out, because every key already starts with the company's own prefix;
- `<report>`: write `{reportId}`;
- `<date>`: write `{date}`;
- an unknown `{name}`, a stray brace and a stray angle bracket are each named.

Refusing breaks nothing that worked. Such a template overwrote one object every slot, so a reader of
the bucket was already getting the wrong answer.

**One webhook address per schedule, however it is spelled.** The engine applies the contract's own
rule ("duplicate delivery channel") to the address the endpoint layer resolves. It parses the URL with
`new URL(…).toString()`, the same reading `endpointFor` uses, now one function
(`declaredWebhookUrlKey`). The first declaration is served. A later one naming the same address, in
any format, is listed as `webhook_duplicate`, naming the delivery positions and never the URL, because
a URL may carry a token in its query. We chose refusal over giving each declaration its own event,
because:

- the contract already decided that one URL is one channel;
- a second event to the same endpoint for the same slot is a duplicate the receiver has to discard;
- an idempotency key that included the declaration's position would change meaning whenever the
  manifest's list was reordered.

**An expired storage delivery's object is deleted with its row.** The runner's sweep (on the saved
sweep's cadence, unchanged) first asks the store for the keys that expired storage deliveries point
at, at most 500 a sweep. It then deletes each through the deployment's object store
(`@crossengin/files-s3`'s `deleteObject`, where 404 counts as already gone), and only then removes
the rows. Four rules hold:

- **Only the company's own `<prefix>t_<tenant>/reports/` is ever deleted.** A key outside it, or one
  with a `.` or `..` segment, is left in storage whatever a row says. A tenant-context session can edit
  its own delivery rows, so a row is not trusted to name a key.
- **A failed delete keeps its row.** The slot holding the row is kept too (a slot's delete cascades to
  its deliveries), so the next sweep tries again rather than forgetting the object.
- **A key a newer delivery still names is not offered.** A template with no `{slot}` or `{date}` writes
  one key every slot, so an old row's key may be today's object. The old row stays until every row
  naming the key has expired, and the object goes then.
- **A deployment that no longer has object storage drops the rows and says so.** The objects stay for
  the bucket's lifecycle rule, and the log names how many.

Each sweep that touched an object logs one `[report-schedules]` line with the four counts. The Article
17 object-storage erasure still removes the whole company prefix, as before.

**A report's webhook body is kept no longer than a stored delivery.** `meta.webhook_deliveries` rows for
`report.delivered` are swept after `max(--report-run-retention-days, 2)` days when that is shorter than
`--integrations-retention-days`. The two days are the slot row's own minimum: a slot can be retaken only
inside the runner's one-day look-back, and a retaken slot must still find the event it queued, so the
delivery's idempotent id prevents a second one. The integrations layer gained a
per-event retention (`EventRetentionDays`). It runs first, on the same per-tenant batch ceiling, and a
longer figure than the log's own is ignored. The `[integrations]` boot line names the shorter
retention. Other events are unchanged, and the seven-day floor (kept for Stripe's retries) still
governs them.

## Alternatives considered

- **Accept `<tenant>`, `<yyyy-mm>` and `<report>` as placeholders.**
  - **Pros:** a manifest copied from the contract's example would run.
  - **Cons:** it gives a meaning to names the contract never defines. Each new date shape someone
    expects would be another invented placeholder. `<tenant>` would only repeat the prefix.
  - **Why not:** refusing with the exact rewrite costs one edit and invents nothing.
- **Give each webhook declaration its own event** (put the declaration's position in the idempotency
  key).
  - **Pros:** two declarations, two deliveries.
  - **Cons:** it sends the same body to the same endpoint twice per slot, and the key changes meaning
    when the manifest's list is reordered.
  - **Why not:** the contract already says one URL is one channel. This only applies that rule to the
    address rather than the spelling.
- **Leave stored objects to the bucket's lifecycle rule.**
  - **Pros:** no deletes from the API process.
  - **Cons:** `--report-run-retention-days` would say one thing and storage would do another, and an
    operator would have to keep a bucket rule in step with a flag by hand.
  - **Why not:** the sweep knows exactly which keys it wrote, and can delete only those.
- **Store the CSV beside the body when the slot runs.**
  - **Why not:** it needs a new column, and the body already holds everything the CSV is written from.
- **Download the stored body as JSON in the browser.**
  - **Why not:** a spreadsheet is what the person asked for, and the server already has the writer.

## Consequences

- **Positive:** a person can see and download what each slot sent them. A template that overwrote its
  own objects says so at boot. Two spellings of one webhook no longer claim two deliveries that were
  one. Storage and webhook copies follow the retention the operator set.
- **Negative:** a manifest whose storage path uses `<…>` names, or that names one webhook address
  twice, now has that delivery listed as not served after upgrade, where before it ran (wrongly). A
  sweep that removes objects makes one storage request per expired object.
- **Neutral:** one new route (`reportBuilder.exportDeclaredDelivery`) and no new table, column, policy
  or refusal code. `reportCsv` and the routes' `csvOf` take the structural parts of a plan they read,
  so a stored body can be written without a whole plan.
- **Reversibility:** each change is local and has no data to migrate.

## Implementation notes

- `apps/operate-server/src/report-declared.ts`: `declaredPathTemplateProblems`, `declaredWebhookUrlKey`,
  `webhook_duplicate`.
- `report-declared-store.ts`: `expiredObjectKeys`, and `sweep(tenantId, now, releasedObjectKeys)` on
  both stores.
- `report-declared-schedule.ts`: `DeclaredStoragePort.remove`, `DECLARED_OBJECT_SWEEP_BATCH`, the
  sweep, `onObjectSweep`.
- `report-declared-ports.ts`: `deleteObject`.
- `report-stored-body.ts` (new), plus `report-builder-routes.ts` (`declaredDeliveryCsv` on the runner)
  and `report-schedule-routes.ts` (`declaredOpenable`, the CSV route).
- `integrations-store.ts`, `integrations-service.ts` and `integrations-wiring.ts`: per-event retention.
- `node.ts`: the sweep log line and the `report.delivered` retention.
- Console: `apps/operate-web/app/reports/builder/declared/[id]/page.tsx` and `lib/report-builder.ts`,
  plus twelve new `reportBuilder.*` catalog keys in English and Arabic, added at the end of each file.

**Verified live** on PostgreSQL 16 in compose order (`crossengin apply` 1,172 statements, 0 failed;
`app-role.sql` with `crossengin_app` not a superuser and not `BYPASSRLS`; `document-indexes` 74 of 74;
`eraser-role.sql`), with the API as `crossengin_app` on `--store pg`, running the shipped compose
`command:` with `--pack` replaced by a manifest file: ERP Core plus a declared report `accountList`
scheduled every minute, delivering to one email address, to webhook `http://127.0.0.1:…/hookA` as JSON,
to `HTTP://127.0.0.1:…/hookA` as CSV, to `…/hookB` as CSV, and to storage at
`reports/<tenant>/<yyyy-mm>/<report>`. `--integrations --integrations-allow-loopback` added.

- At boot both refusals were logged, each naming what is wrong: "accountList's delivery 3 names the
  same webhook address as delivery 2; only the first is sent" (the URL itself not printed), and the
  storage path refused naming `<tenant>`, `<yyyy-mm>` and `<report>` with the advice for each.
- Two people in one company, alice (the recipient) and bob, both `erp_admin`; two webhook endpoints
  (hookA and hookB) subscribed to `report.delivered`, and a local receiver logging each POST.
- Three slots in a row each logged "1 delivered and notified … 2 webhook(s) queued", and the receiver got
  exactly one signed POST to hookA (JSON) and one to hookB (CSV) per slot. The second hookA declaration
  produced nothing, as decided: this is the "two webhooks to one URL" case, and it is refused rather than
  sent twice. hookB is the control that a different address still gets its own event.
- `GET /v1/report-builder/declared/accountList/deliveries`: alice 200 with her four deliveries; bob 200
  with an empty list.
- `GET /v1/report-builder/declared-deliveries/<id>`: alice 200 with the stored rows; bob 404
  `report_delivery_not_found`.
- `GET …/<id>/csv?locale=en`: alice 200 `text/csv`, a byte-order mark, `Name,Status` then
  `Acme Trading,active`, `content-disposition: attachment; filename="accountList-2026-12-26.csv"` and
  `cache-control: no-store`; bob 404 `report_delivery_not_found`.
- Restarted with `--report-run-retention-days 7`: the integrations boot line read "finished deliveries
  kept 30 days (report.delivered 7 days)". Two delivered `report.delivered` rows were back-dated ten days
  as the owner, and the built `IntegrationService.sweepTenant` was run as `crossengin_app`: with no
  per-event retention it deleted 0 (the control), with `{"report.delivered": 7}` it deleted the 2, and
  none older than seven days was left.

Not verified live: the storage object sweep (no bucket was available here; it is covered by five runner
tests and the store's tenant-context test) and the console pages in a browser (`next build`'s
typecheck and the operate-web tests cover them).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A versioned bucket keeps a non-current version of each deleted object; the sweep deletes the current one only. Should it delete every version? | engineering | 2027-03-31 |
| A key written under an earlier `OBJECT_STORAGE_KEY_PREFIX` or bucket is outside what the sweep deletes, and its row is dropped. | engineering | 2027-03-31 |
| A run that writes a key at the moment another replica's sweep deletes the same key (only possible for a template with no `{slot}` or `{date}`) can leave that slot's copy deleted until the next slot writes it again. | engineering | 2027-03-31 |
| The console lists at most the route's history limit of deliveries and does not page. | engineering | 2027-03-31 |
| `--report-run-retention-days` now also bounds report webhook bodies; a deployment wanting them kept longer for debugging has no separate setting. | engineering | 2027-03-31 |

## References

- ADR-0628 (declared schedules, stored deliveries, storage and webhooks), ADR-0582 (saved-report
  deliveries), ADR-0567 and ADR-0574 (outbound webhooks and their retention), ADR-0487 (object
  storage), ADR-0362 (a parse, not a type annotation, for a stored value).
