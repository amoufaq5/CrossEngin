# ADR-0541: A company runs the jobs its own pack declares

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0413 (the job survey's mounted producers), ADR-0430 (the system writer), ADR-0440 (the per-tenant claim), ADR-0469 (a job writes only into a tenant that admits a write), ADR-0523 (industry packs per company), ADR-0533 (the pharmaceutical distribution pack), ADR-0534 (sellable packs' unique fields) |

## Context

ADR-0523 made what a company is served a per-company answer: the deployment's manifest, an industry
pack it bought, or its own design over either. Everything on the request path reads that answer
through one resolver (`tenant-serving.ts`). The jobs did not. Every part of the job path was built
once, at boot, from the deployment's manifest:

- the producers (the cron scheduler, the entity-event sink and the invoke route) enqueued the
  deployment's declarations for every company;
- the handler registry was built over the deployment's declarations, so a pack's job had no handler
  registration even when a handler existed for its id;
- the boot survey (`[jobs]`) described the deployment's declarations only.

So on the shipped compose (`--pack erp-core --industry-packs`) a pharmaceutical distributor that
bought `erp-pharma` never had any of its four batch alerts enqueued — the lot-expiry, licence-expiry,
registration-expiry and recall follow-up jobs ADR-0533 shipped handlers for — and nothing said so. In
the other direction a company was enqueued the deployment's jobs whether or not its own manifest
declared them, and a lapsed pack (ADR-0523: removed while it still holds the pack's records, served
read-only) would have kept running its jobs had they ever run.

The starter-chart route was named as the same defect and is **not**: `POST
/v1/platform/tenants/{id}/starter-chart` already resolves the company's served manifest through the
gateway cache before writing (ADR-0465's per-tenant compile), and only its boot capability line reads
the deployment's manifest. Measured live below: it completed for a pharma company and the pack's
batch postings then found the accounts.

Measured before designing: across the eight built-in packs no job id carries two different
declarations (pharma adds seven ids: the four alerts, handled, and the RSD, Tatmeen and EDA
reporting jobs, declined by name in ADR-0533). That is what makes one handler registry over the
union of every servable manifest sound, and it is asserted at boot rather than assumed.

## Decision

**A declaration runs for a company iff the company's served manifest declares it, this binary serves
it under that manifest, and the company's pack is not lapsed for it.** Every producer asks this
before enqueueing, and the handler asks it again before doing the work, so a run already queued when
a pack lapses does nothing.

1. **`tenant-jobs.ts`** is the one answer. `decideTenantJobs` takes the company's serving and its
   manifest and returns `served` (with `jobs`, `declared`, and `withheld` naming each held-back id with
   a reason from a total map: `pack_lapsed`, `not_handled`, `declaration_differs`) or `unservable`
   (retryable when the serving could not be read, not when the pack itself is unservable).
   `buildTenantJobSource` puts a TTL cache (30 s) in front of it, keyed per company, invalidated on
   every pack change, design activation and cross-replica activation poll; a failure that may heal is
   not cached.
2. **A lapsed pack withholds every job the deployment's own manifest does not declare identically.**
   The pack's own jobs stop with its writes; a core job the company also runs as a core company keeps
   running, because removing a pack never takes away what the company would have without it.
3. **`servedManifestFor`** on the resolver returns the served manifest itself (a pack's manifest is
   returned without recompiling when the stored manifest is the pack's).
4. **The producers take a per-company function.** `JobScheduler`, `PostgresEntityEventSink` and
   `PostgresJobInvoker` accept `jobs` as either a list (unchanged) or `(tenantId) => Promise<list>`;
   `node.ts` passes `jobsRunningFor`, and the invoker matches against `declared`, so an action whose job
   the company declares and this binary does not serve is still `409 not_served` rather than `404`.
5. **One registry over every servable manifest.** The deployment's manifest plus each sellable pack's
   (the ADR-0534 predicate). A second declaration of one id that differs from the first refuses boot,
   naming both, because the registry reads retry and failure governance from the declaration. Coverage
   is `unionErpJobCoverage` over each manifest's own `erpJobCoverage`, so a handler declined under one
   manifest's fields is not served for a company holding that manifest even though another manifest
   admits it (`declaration_differs` / `not_handled` per company).
6. **The handler re-asks.** `ErpJobProvidersInput.admits` is **required**: a run is first checked
   against the company's answer; a company the run no longer serves fails
   `job_not_served_for_tenant` (non-retryable, with the reason's sentence), and a company whose answer
   could not be read fails `tenant_jobs_unresolved` (retryable). Required, because an optional
   admission defaulting to *served* is the defect restated as a default.
7. **The boot line says what a sold pack adds.** Under `--industry-packs`, one `[jobs]` line per
   sellable pack: `erp-pharma (sold per company) adds 7 job declaration(s): 4 run for each company
   holding it (…), 3 cannot run; a lapsed pack's jobs stop`, with each pack's unservable findings
   named. The deployment's own `[jobs]` census is unchanged and computed from the deployment's
   manifest alone (`deploymentJobSurvey`).

The worker's claim scope (`executableJobIds`, ADR-0469) is every id with a registered handler across
the union, so one worker serves a core company's run and a pharma company's run; the claim stays
per-tenant (ADR-0440).

## Alternatives considered

- **Compile a registry per company.** Rejected: handlers are keyed by job id and governed by the
  declaration, and the measured fact that no id differs across packs makes one registry exact. The
  boot refusal keeps it exact when that stops being true.
- **Filter only at the producers.** Rejected: a run enqueued before a pack lapses, or by another
  replica with a stale cache, would still run. The handler's re-check is what makes "a lapsed pack's
  jobs stop" true of runs already in the queue.
- **Keep a lapsed pack's jobs running.** Rejected: ADR-0523 serves a lapsed pack read-only, and the
  pack's jobs read and report over its entities on behalf of a subscription that has ended. Reads
  through the console remain.

## Verification

Live on PostgreSQL 16 in `deploy/docker-compose.yml`'s order (extensions, `crossengin apply`,
`app-role`, `document-indexes`; for `--store pg-columns` the owner's `column-schema --grant-to`), the
API connecting as `crossengin_app` (NOSUPERUSER, NOBYPASSRLS, owning nothing), `--pack erp-core
--industry-packs --workflow-workers --schedule-ms 5000 --schedule-all-tenants --emit-entity-events`, two
companies created through the platform route, `pharmaco` assigned `erp-pharma` and `coreco` not.
Identical results on `--store pg` and `--store pg-columns`:

- Boot printed `[jobs] erp-pharma (sold per company) adds 7 job declaration(s): 4 run for each company
  holding it (erp-pharma-lot-expiry-alert, erp-pharma-licence-expiry-alert,
  erp-pharma-registration-expiry-alert, erp-pharma-recall-follow-up), 3 cannot run; a lapsed pack's
  jobs stop`, and the handler list included the four alerts.
- Within one scheduler tick `meta.job_runs` held the four pharma alerts for `pharmaco` only, beside the
  core jobs for both; the alerts completed (`{"past_expiry_in_quarantine": 0}`).
- Lapse: the pack was removed while records were held (`retained_read_only`); every run for
  `pharmaco` was deleted, and the next tick re-enqueued the three core jobs and **none** of the four
  alerts. A pharma run inserted by hand as `pending` was claimed and failed `job_not_served_for_tenant`
  with the lapse sentence.
- Reactivation (`reactivated`): the next tick enqueued the alerts again.
- `POST /v1/platform/tenants/{id}/starter-chart` for `pharmaco` completed (28 accounts) and the pack's
  receipts then posted against them.

Unit tests: `tenant-jobs.test.ts` (13), one per-company test each in `scheduler.test.ts`,
`entity-events.test.ts` and `job-invoke.test.ts`, three in `erp-job-handlers.test.ts` (admission and
coverage union), and the `node.test.ts` and `job-tenant-standing.test.ts` text fences rewritten to the
per-company wiring. `apps/operate-server`: 233 files, 7,705 tests, typecheck clean.

## Open questions

1. **A company's own design declaring a new job** runs only if this binary registered a handler for
   that id under some servable manifest; a design-only job id is `not_handled`. Registering handlers
   for an activated design's ids would need the registry to be rebuilt at activation.
2. **The withheld reasons reach the run's error and the boot line, not the console.** A company cannot
   see from its own UI that its pack's jobs stopped; ADR-0500's notices cover failed runs only.
3. **The 30 s cache is per process**, invalidated in-process on a pack change and across replicas by
   the activation poller's interval; a replica can enqueue one more tick for a just-lapsed pack, which
   the handler then refuses.

## For CLAUDE.md

**A company runs the jobs its own served manifest declares (ADR-0541).** `tenant-jobs.ts`'s
`decideTenantJobs` / `buildTenantJobSource` answer, per company and cached 30 s, which declarations
run: the served manifest declares it, this binary serves it under that manifest, and a lapsed pack
withholds every job the deployment's manifest does not declare identically (`pack_lapsed`,
`not_handled`, `declaration_differs`). The scheduler, entity-event sink and invoker take a per-company
`jobs` function (`jobsRunningFor`); the handler re-asks through the required `admits`
(`job_not_served_for_tenant`, `tenant_jobs_unresolved`). One handler registry covers the deployment's
manifest plus every sellable pack's, refusing boot if one id is declared two ways, and a `[jobs]` line
per sold pack names what it adds. Live as `crossengin_app` on both stores: a pharma company on an
`erp-core` deployment gets its four batch alerts, a core company does not, and a lapsed pack's queued
run fails. The starter-chart route already resolved per company and needed no change.
