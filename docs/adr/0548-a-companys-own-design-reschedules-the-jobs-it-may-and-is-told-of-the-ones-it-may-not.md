# ADR-0548: A company's own design reschedules the jobs it may, and is told of the ones it may not

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0314 (per-tenant manifests), ADR-0334 (a job handler is a deployment concern), ADR-0338 (refuse only where nothing worked before), ADR-0348 (validation versus deployment property), ADR-0368 (`meta.extends` lineage), ADR-0397 (the per-tenant survey), ADR-0470 (the activation check), ADR-0541 (a company runs the jobs its own pack declares) |

## Context

ADR-0541 made the jobs a per-company answer: a declaration runs for a company iff its served manifest
declares it, this binary serves it under that manifest, and its pack is not lapsed. Its first open
question was the case this ADR is about: *a company's own design declaring a job*. The handler
registry is built at boot over the deployment's manifest and every sellable pack's, so a job only a
design declares has no registration.

The premise needed measuring before anything was built, because a `JobDeclaration` names its work by
id and carries **none** of it (ADR-0334: an id, a trigger, a retry policy, concurrency, data classes
and prose). Three cases were possible:

- **(a) a design redeclaring a job the deployment serves**, with another schedule or retry policy;
- **(b) a design declaring a job whose kind has a kind-level provider**;
- **(c) neither** — a new id.

Measured against the tree:

- **(a) is reachable and was broken.** `meta.extends` merges `jobs` with `mergeRecord`, so a child's
  entry under a parent's id replaces it with no `overrides` marker at all. `decideTenantJobs` compared
  the company's declaration with the registered one by `JSON.stringify` and withheld any difference as
  `declaration_differs` — so a design that changed **only the description** of the overdue sweep
  stopped the sweep for that company (ADR-0541's own test asserted exactly that). The schedule was
  already per company (the scheduler and the event sink read the company's declarations), and the
  retry ceiling and failure strategy were not: the engine reads them from the one registration every
  company shares, which is why ADR-0541 withheld the job rather than run it under the wrong policy.
- **(b) has no member.** The deployment's providers are `buildErpJobProviders`, every one
  `serves: "job"`; `buildJobHandlerRegistry` expands a kind provider into one registration per
  declaration and deliberately leaves the registry's kind map empty. So a kind-level provider does not
  exist to serve a design's new id, and adding one would register behaviour for work nobody described.
- **(c) is unservable by construction.** Nothing in a declaration says what to do, and this binary has
  code for exactly twelve ids (`ERP_JOB_HANDLER_IDS`), declines ten more by name (`ERP_JOB_ABSENCES`), and
  declines two of its twelve when the outside source they read is not configured.

And two surfaces said something false about the case:

- The per-tenant survey's job finding (ADR-0472) said *"the scheduler, the event emitter and the
  invoke route all read the deployment's manifest"* and *"the deployment's declaration is the one that
  runs"* — both made false by ADR-0541 (the producers read each company's declarations, and a differing
  declaration did not run at all).
- The Architect's prompt said nothing about `jobs`, so a model asked for a "nightly export" was free to
  invent an id: a declaration that validates, is approved, activates with a 200 and never runs, with
  nothing telling the person who activated it.

## Decision

**A design may change when a job it inherits runs and how it is governed, and nothing about what it
does; whatever it declares that cannot run is said, at every surface that shows the design, and never
refused.**

1. **The field line (`compareJobDeclaration`, a total map over `JobDeclaration`'s keys).** Honoured
   per company: a scheduled trigger's `cron` and `timezone`, a delayed trigger's `delay`, `retry`,
   `onFailure`, `name`, `description`, `idempotent`, `deprecated`, and a data class **raised**.
   Declared and read by nothing (`inert`, reported): `concurrency` and `rateLimit` — no producer and no
   engine enforces them for any company — and `invokeRoles`, which the invoke route reads from the
   deployment's manifest only. Withheld: a different trigger kind, `eventName`, `afterEvent` or
   `action`, any change to a `workflow`/`cdc` trigger (`trigger_differs` — the handler is written for
   the input that trigger produces), and a **lowered** data class (`data_class_lowered`).
   `declaration_differs` is deleted; the withheld reasons are now `pack_lapsed`, `unknown_job`,
   `not_handled`, `trigger_differs`, `data_class_lowered`, with `unknown_job` (an id this binary
   neither implements nor declines, `ERP_KNOWN_JOB_IDS`) separated from `not_handled` (a known id
   declined under the company's manifest) because only the second has a remedy.
2. **The retry policy is read per run from the company's declaration.** `JobHandlerRegistration`
   gains `governanceFor(tenantId)`, asked before the handler: a `JobRunGovernance` (retry, ceiling,
   jitter, failure strategy) replaces the registered one for that run; `null` keeps it; a throw is a
   retryable `job_governance_unresolved` under the registered ceiling **and the handler is not run**.
   `buildJobHandlerRegistry` takes a **required** `governanceFor: ((tenantId, jobId) => Promise<JobDeclaration | null>) | null`,
   `null` being the claim that one declaration governs every company — optional-with-that-default
   would be ADR-0386's dropped field. `node.ts` passes `tenantJobs.declarationFor`, which answers the
   company's own declaration of a job that runs for it, `null` otherwise, and throws when the answer
   could not be read (so a read failure is retried rather than run on a guess).
3. **One report, three readers.** `reportDesignJobs` judges every job a design *contributes* — declares
   and its parent (its pack, else the deployment's manifest) does not, or declares differently — with
   the same `judgeDeclaredJobs` the job source uses, so a report cannot disagree with what runs:
   - the per-tenant survey (`TenantSurveyContext.designJobs`, required) prints one line per such job
     and is silent for a rescheduled job that runs, which is the intended behaviour rather than a
     finding;
   - `GET /v1/ai/manifests/{id}` and the activation's 200 carry `jobs: {runs, withheld, lines}`
     (`AiDesignContext.designJobs`, required and nullable), so the person activating is told before
     and after;
   - the job source logs once per fresh answer that a company runs a job on its own declaration.
4. **The designer is told, and held to it.** `DesignParentPack.jobs` is the parent's declarations this
   binary runs (`runnableJobsOf`, required on the serving resolver); the prompt lists them and says a
   new id does nothing, or "declare no jobs" when the parent runs none; and `designJobIssues` makes an
   invented id or a changed trigger a corrective retry, the `parentLineageIssues` shape.

**Report, not refuse, at activation.** Whether a job runs is a property of this binary's handlers and
of the deployment's producers, not of the manifest alone, so by ADR-0348's split it is not a validation
error; and refusing the activation would take the rest of the design — its entities, views, workflows,
all of which work — away from the company over a declaration that changes nothing, which is ADR-0338's
rule read the other way (refuse where nothing served correctly before; here everything else does).
The design loop is the one place that *does* correct it, because there the model, not a person, is the
author and a retry costs one attempt.

## Verified live

PostgreSQL 16 on port 55623 in the compose order (extensions, `crossengin apply`, `app-role`,
`document-indexes`), the API as `crossengin_app` (`rolsuper f`, `rolbypassrls f`) with `--pack erp-core
--store pg --ai-design --ai-design-role erp_admin --workflow-workers --schedule-ms 5000
--schedule-all-tenants --job-actor-role erp_admin`, no AI provider. Two companies, `acme` and `coreco`;
a draft design for `acme` (extending `operate-erp/core`) redeclaring `erp-core-overdue-invoice-reminder`
at `* * * * *` with `retry.maxAttempts: 7`, plus an invented `acme-nightly-export`.

- `GET /v1/ai/manifests/{id}` before activation answered `jobs.runs = [{overdue, adapted: [retry,
  trigger.cron]}]` and `jobs.withheld = [{acme-nightly-export, unknown_job, …}]`; the activation's 200
  carried the same lines.
- The scheduler then enqueued the overdue sweep for `acme` every minute (`trigger.cron = "* * * * *"`,
  12:03, 12:04, 12:07–12:10, all `completed` with `{"examined": 0}`, so the per-run governance read
  succeeded), and for `coreco` only at its declared `0 6 * * *`. No run of `acme-nightly-export` was
  ever enqueued.
- The per-tenant survey printed `[jobs] acme-nightly-export will not run (unknown_job): …` and
  `[jobs] erp-core-overdue-invoice-reminder runs on its own retry, trigger.cron`, and the job source
  logged the company running the job on its own declaration.
- **Per-company failure strategy**: a second design for `acme` set the sweep's `onFailure` to
  `swallow-and-log`; with both tenants suspended, one run each failed `tenant_not_writable`
  (non-retryable) — `coreco`'s wrote a `meta.dead_letter_jobs` row (`permanent-error`, the registered
  `alert-and-dead-letter`), `acme`'s wrote none.

The retry **ceiling** half was not exercised live (no handler here fails retryably on demand); it is
covered by `job-engine.test.ts`, where the company's ceiling of 5 retries a run the registered ceiling
of 2 would dead-letter and the reverse.

The server was stopped twice mid-run by the harness's shell (the 12:05/12:06 ticks are missing for
that reason; the scheduler enqueues the latest due tick, not a backlog).

Tests: `workflow-runtime-pg` 680, `testing` 837, `apps/operate-server` 7,855 with one failure —
`design-runner.test.ts > startDesignJob` (a 30 ms timing assertion) — which passed three times of three
alone; typecheck clean on both.

## Consequences

- A company's design can now move a served job's schedule and retry policy, which it silently could
  not (the job stopped). Nothing new can run: this binary's twelve ids are the whole of what a job can do.
- `TenantJobs` gains `adapted`; `TenantJobSource` gains `declarationFor`; `TENANT_JOB_WITHHELD_REASONS`
  loses `declaration_differs` and gains three.

## Open questions

1. **The concurrency and rate-limit fields are read by nothing for any company** — a declared
   `concurrency.limit` is a promise no producer keeps. Reported as `inert` rather than enforced.
2. **`invokeRoles` comes from the deployment's manifest only**, so a design narrowing who may invoke a
   job is reported and not honoured; honouring it means the invoke route reading per-company
   declarations, which it already holds (`declaredFor`).
3. **A retry ceiling change does not reach a run already pending** — it is read when the run executes,
   so a run queued under the old declaration retries under the new one. That is the direction a
   reviewer approved, and it is stated rather than fenced.
4. **The designer's corrective check reads the design's own `jobs` against the parent's runnable list
   at design time**; a deployment that later stops serving a job (a source flag removed) is caught by
   the survey and the activation report, not by the designer.

## For CLAUDE.md

**A company's own design reschedules the jobs it may, and is told of the ones it may not (ADR-0548).**
ADR-0541 withheld any job a design redeclared (`declaration_differs`), so a design changing only the
overdue sweep's description stopped the sweep for that company; a declaration names its work by id
and carries none of it, so a design may change **when** a job runs and **how it is governed**, never
**what it does**. `compareJobDeclaration` is the field line (a total map over `JobDeclaration`'s keys):
cron/timezone/delay, retry, onFailure and labels honoured; concurrency, rateLimit and invokeRoles
reported as read by nothing; a changed trigger kind/event/action (`trigger_differs`) or a lowered data
class (`data_class_lowered`) withheld; an id this binary neither implements nor declines is
`unknown_job` (`ERP_KNOWN_JOB_IDS`). Each run's retry ceiling and failure strategy are read from the
company's declaration through `JobHandlerRegistration.governanceFor` (required `governanceFor` on
`buildJobHandlerRegistry`, `null` the claim of one policy). `reportDesignJobs` is one report read by the
per-tenant survey, by `GET /v1/ai/manifests/{id}` and the activation's 200 (`jobs`), and the designer's
prompt lists the jobs the parent runs (`DesignParentPack.jobs`) with `designJobIssues` as a corrective
retry. Reported, never refused at activation (ADR-0348, ADR-0338). Live as `crossengin_app`: a design
running the sweep every minute for its company only, an invented job named and never enqueued, and a
redeclared `swallow-and-log` suppressing the dead letter its neighbour's run wrote.

## Addendum: the merge (2026-12-18)

Two changes, both found by running the merged batch live as `crossengin_app`.

- **The known-id set also holds every id a shipped manifest declares.** `ERP_KNOWN_JOB_IDS` alone made a
  retail company's own pack jobs (`erp-retail-low-stock-reminder`, `erp-retail-order-placed-handler`)
  read `unknown_job` — "a new id in a design has nothing to run" — while the boot survey named the same
  jobs `handler_missing`. A built-in pack's declaration is not one a design invented, so `node.ts` now
  passes `knownJobIds`, seeded from `ERP_KNOWN_JOB_IDS` and extended with every id in `servableJobs`
  (the deployment's manifest and each pack sold per company); such a job is `not_handled`, whose remedy
  the boot line carries. A design's genuinely invented id is still `unknown_job`. The pharma slice's
  new `erp-pharma-lot-balance-reconciliation` was already covered: `ERP_KNOWN_JOB_IDS` is derived from
  the handler table.
- **A job run no longer waits ten seconds after its work.** `abortWhile` and `renewWhile` awaited a
  watcher still sleeping out `leaseMs / 3` in `finally`, so every run took at least that long and a
  batch of 20 took 200 s, on both stores; pre-existing, and invisible in this slice's live run only
  because the sweep ran once a minute. The wait now races the sleep against the task settling. One `workflow-runtime-pg` test
  (`heartbeats the lease while a slow execute runs`) resolved the run inside the first sleep and so
  relied on the renew racing past completion; it now ends the run on the second interval, which is
  what it describes.

Verified live after the merge on both stores: a design redeclaring the overdue sweep at `* * * * *`
ran every minute for its company (10 runs in 10 minutes on `pg-columns`, all completed) and at 06:00
only for its neighbour.
