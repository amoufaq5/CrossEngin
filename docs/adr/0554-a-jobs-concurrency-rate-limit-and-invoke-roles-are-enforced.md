# ADR-0554: A job's concurrency, rate limit and invoke roles are enforced

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0389 (every writer of a queue table sets the row's tenant context), ADR-0422 (a second pooled connection inside a transaction), ADR-0440 (the job worker claims per tenant), ADR-0469 (a job writes only into a tenant whose state admits it), ADR-0485 (a route declares its own refusals), ADR-0495 (the refusal catalog fence), ADR-0541 (a company runs the jobs its own pack declares), ADR-0548 (a company's design reschedules the jobs it may) |

## Context

A `JobDeclaration` carries three governance fields: `concurrency` (`{limit, key}`), `rateLimit`
(`{limit, period: sec|min|hour|day, key}`) and `invokeRoles` (a non-empty list of role names). ADR-0548
reported a company design's changes to all three as "declared and read by nothing" (`inert`). Measured
before designing:

- **`concurrency` is declared everywhere and kept nowhere.** Across the eight built-in packs, resolved,
  **134 of 134** job declarations (34 distinct ids) declare one, every one keyed on
  `event.data.tenant_id`. `claimDueJobs` never read it: a backlog of one job for one company was claimed
  20 at a time, a batch's worth, whatever the declaration said (`erp-core-fx-rate-refresh`,
  `-einvoice-submission` and `-depreciation-run` declare `limit: 1`).
- **`rateLimit` is declared by none** of the 134, and no engine read it. `meta.job_runs` had no column
  recording when a run started: `started_at` is the queue's visibility column (ADR-0355) and
  `claim_expires_at` moves on every lease renewal.
- **`invokeRoles` was read, but only from the deployment's manifest.** `invokeRolesByAction` folded the
  boot manifest's declarations into a per-action role map at boot, so a company's own design narrowing
  who may start its job was not honoured (ADR-0548's open question 2), and a caller lacking the roles got
  the route's generic `403 forbidden`. No built-in pack declares a `userInvoked` job at all, so the
  population is a company's own design.

The two limits are counted at claim time, where the deployment's job worker already visits one company
at a time under that company's tenant context (ADR-0440), inside one transaction per poll with a
savepoint per company (ADR-0469). Two workers on two replicas claim concurrently.

## Decision

**All three are enforced, per company, from the declarations the company is served, and
`compareJobDeclaration` honours a design's change to any of them** (they move from `inert` to
`adapted`, and the `inert` side is deleted: a side with no member left is not a judgement, ADR-0375).

**`concurrency.limit` is the most runs of one job in flight at once for one company**, a run being in
flight while it is claimed under a lease that has not lapsed (`claimed_by IS NOT NULL AND
claim_expires_at >= now`). A lapsed lease is a crashed worker's, and its run is itself due again, so
counting it would let it block its own reclaim. **`rateLimit` is the most runs of one job started per
period for one company**, counted from a new nullable `meta.job_runs.claimed_at`, which every claim
stamps (whether or not the claimer was handed limits, so a replica without them still counts). Both are
per company because both keys default to the company and the claim visits one company at a time; a
declaration naming a finer key is held at the company — a wider bucket, so stricter than declared,
never looser — and the boot line names it (none does today). A run over either limit **stays
`pending`**; nothing is dropped at enqueue, because an enqueue dropped is work lost and a run held back
is work delayed.

The enforcement is two statements per company visit, inside the visit's savepoint and tenant context:

1. `pg_try_advisory_xact_lock(hashtextextended('crossengin.job_claim:' || tenant || ':' || job, 0))`
   for each limited job. Only the holder claims that job this poll; a worker that does not get the lock
   claims none of it (the run waits). A **try** lock, because each worker visits companies in a rotating
   order and blocking locks taken in two orders deadlock. Transaction-scoped, so held until the poll
   commits, past every claim it made.
2. The claim, in **the next statement** — its READ COMMITTED snapshot sees every claim a previous holder
   committed — counting each held job's in-flight runs and window starts in a `caps` CTE, claiming each
   held job's due runs through `LATERAL (… LIMIT GREATEST(cap, 0) FOR UPDATE SKIP LOCKED)`, and every
   unlimited job through the old branch with `job_id <> ALL(<every limited id>)`, so a job another worker
   holds is not claimed through the unlimited branch either.

The limits come from `limitsFor(tenantId)` on `claimDueJobsPerTenant` and `buildJobClaimer`, asked for
every company **before** the poll's transaction opens, so a resolver reading the pool never waits for a
connection while the poll holds one (ADR-0422's deadlock avoided by order); a company whose limits
cannot be read is not claimed that poll and is reported through the existing `onTenantClaimFailed`. In
the serving binary that resolver is `companyJobClaimLimits`: the company's own declaration wins outright
for a job it runs (declaring the job without a `concurrency` removes the limit for that company,
ADR-0548's rule that the declaration is the company's governance), and a job that does not run for the
company keeps its registered limits.

**`invokeRoles` is held per job, per company, by the invoker**: `POST /v1/meta/jobs/invoke` now tells the
invoker the caller's roles (`JobInvocationRequest.callerRoles`, required) and whether the operator
overrode the action (`invokeRolesOverridden`, required). `PostgresJobInvoker` matches the action against
the declarations the caller's company is served and refuses **`403 job_invoke_role_required`**, naming
`jobIds` and `requiredRoles`, when any matched declaration's `invokeRoles` names none of the caller's
roles — **all or nothing**, because a 202 naming fewer runs than the action triggers is a partial answer
read as complete — and **before** the served check, so a caller who may not start a job learns nothing
about this deployment's handlers. Absent `invokeRoles` adds no requirement (the route's own gate still
applies, today's behaviour); an empty list cannot be declared (`.nonempty()`), so "nobody may invoke"
is said by not declaring a `userInvoked` trigger. The declared roles apply **in addition to**
`--job-invoke-role`, never instead of it: a company's design may narrow who may start its job and cannot
widen that past the operator's gate. `--job-invoke-action-role` still replaces both for its action. The
code is declared in the API description beside the route (`JOB_INVOKE_REFUSALS`, ADR-0485's mechanism)
and has an English and an Arabic entry in the refusal catalog (ADR-0495's fence reads it from the
handler as text). `invokeRolesByAction` and `mergeActionRoleMaps` are deleted: the boot-time per-action
map was the deployment-only reading this replaces.

A `[jobs] claim limits …` boot line names each registered declaration's concurrency and rate limit,
said either way.

## Alternatives considered

- **Count in flight and claim in one statement, with no lock.**
  - **Pros:** one statement per company visit, as before.
  - **Cons:** two workers' statements take their snapshots before either commits, so each counts the
    other's claims as absent. Measured live as a mutation (the lock replaced by `true`): two workers
    racing a limit of 2 held **4** in flight, and a rate of 3 per minute started **6**.
  - **Why not:** it does not hold across replicas, which is the whole requirement.
- **A blocking `pg_advisory_xact_lock` per (company, job).**
  - **Pros:** a contended job is claimed by the second worker as soon as the first commits, rather than
    next poll.
  - **Cons:** every worker visits companies in a rotating order, so two workers can hold one company's
    lock each and wait for the other's: a deadlock Postgres resolves by raising in one, which the
    per-company savepoint reports as a failed claim.
  - **Why not:** a try lock costs at most one poll interval of delay and cannot deadlock.
- **Enforce the rate limit at enqueue, by refusing or dropping a run over the limit.**
  - **Pros:** no new column.
  - **Cons:** a dropped scheduled or event run is work lost, not delayed, and an invoke refused for a
    rate is a client retry the claim would have absorbed.
  - **Why not:** the schema's word is a limit, and the claim is where a run starts.
- **Count rate-limit starts from a ledger of every claim.**
  - **Pros:** a retry of one run within the window counts as a second start.
  - **Cons:** a second table with its own retention and RLS for a field no built-in pack declares.
  - **Why not:** the column bounds distinct runs started per window, which is the reading a declaration
    without a ledger can keep; stated as an open question.
- **Let a job's declared `invokeRoles` replace `--job-invoke-role`, as the boot-time map did.**
  - **Pros:** no behaviour change for a deployment that sets both.
  - **Cons:** now that a company's design sets `invokeRoles`, replacing the operator's gate lets a design
    widen who may start a job past what the deployment allows.
  - **Why not:** narrowing is the safe direction; the measured population setting both is zero (no
    built-in pack declares a `userInvoked` job and no compose passes `--enable-job-invoke`).

## Consequences

- **Positive:** a declared concurrency limit is a promise the claim keeps, for every deployment running
  the job worker, on all 134 shipped declarations; a company's design can lower or raise a job's
  concurrency or rate limit for itself alone, and narrow who may start its job by hand.
- **Negative:** every company visit with limited jobs costs one more statement (the lock), and every
  shipped job is limited, so an idle poll over N companies goes from `4N + 2` to `5N + 2` round trips.
  A claimed run waiting in a worker's batch counts as in flight. A contended limited job waits one poll
  on the worker that lost the try lock. `meta.job_runs` gains `claimed_at` and the partial index
  `idx_job_runs_claimed_at`; both are additive (a nullable column with no default, and a non-unique
  index built `CONCURRENTLY` on a populated table, ADR-0438). The `/v1/ai/manifests/{id}` and
  activation `jobs` report loses its `inert` field.
- **During a rolling upgrade** a replica on the previous binary neither honours the limits nor stamps
  `claimed_at`, so its starts are not counted toward a rate.

## Verification

Live on PostgreSQL 16.15 in compose order (extensions, `crossengin apply --confirm` executed 1,041
statements with `claimed_at` and `idx_job_runs_claimed_at` present, `app-role`, `document-indexes`), as
the confined `crossengin_app` role (`rolsuper f`, `rolbypassrls f`):

- **Claim harness** (two `crossengin_app` pools calling `claimDueJobsPerTenant` concurrently, 10 pending
  runs per company): concurrency 2 over 25 racing rounds held at most **2 in flight** for each of two
  companies, with 8 left `pending`; the same race with no limits claimed all 10. Completing one run let
  the next claim take exactly one more. Per company in one poll, limits 1 and 4 claimed **1** and **4**.
  A rate of 3 per minute started 3, then 0, 0, 0 (claims released straight away still counted), and 3
  again once the starts were back-dated past the minute; two workers racing it 10 rounds started **3**.
  With the lock mutated to `true` the same harness held **4** in flight and started **6** — the lock is
  load-bearing.
- **The server** (`--pack erp-core --store pg --ai-design --enable-job-invoke --workflow-workers
  --job-actor-role erp_admin`): boot printed the `[jobs] claim limits` line. A design for company A
  (redeclaring `erp-core-overdue-invoice-reminder` with `concurrency: 1`, `erp-core-inventory-reorder`
  with `rateLimit: 1/hour`, and a `userInvoked` `acme-export` with `invokeRoles: ["controller"]`) was
  activated; `GET /v1/ai/manifests/{id}` reported the two jobs `adapted: ["concurrency"]` and
  `["rateLimit"]`. With one live claim held by a stand-in worker and two pending overdue runs per
  company, B's two ran and A's stayed `pending`; releasing A's held run let both of A's run. Of three
  pending reorder runs each, B ran three and A one, its other two `pending` and never claimed.
  `acme-export` invoked by A's `erp_admin` answered **403 `job_invoke_role_required`**
  (`requiredRoles: ["controller"]`, nothing enqueued); by A's `controller` it passed the role check and
  answered **409 `job_not_served`** (no handler in this binary serves a `userInvoked` job, so no 202 is
  reachable); by B's `controller`, **404** (B's manifest declares no such job). The OpenAPI document's
  403 for the route references `RefusalJobInvokeRoleRequired`.

Not verified live: a migration of a populated `meta.job_runs` (the column and index applied on a fresh
database), and a 202 past an `invokeRoles` check (no served `userInvoked` handler exists).

Mutation checks, each failing its tests: the invoker's role check removed (3 failures), the handler's
override flag pinned false (1), `invokeRoleRefusal`'s admit removed (2), `limitsFor` dropped in
`buildJobClaimer` (1) and in `claimDueJobsPerTenant` (1), the live-lease clause removed from the
in-flight count (1), and `concurrency` taken off the `adapted` side (1).

Tests: `jobs` 241, `workflow-runtime-pg` 688, `operate-runtime` 2,344, `kernel` 1,007, `kernel-pg` 945,
`testing` 837, `apps/operate-server` 7,928, `apps/operate-web` 3,564; typecheck clean on all of them.

## Open questions

1. **A rate limit counts distinct runs, not attempts.** `claimed_at` holds a run's last claim, so a
   retry of one run within the window does not count as a second start. A ledger would; no built-in
   pack declares a rate limit.
2. **A finer key is held at the company.** A declaration keyed on `event.data.<field>` other than the
   company is enforced per company (stricter). Honouring the finer key needs the key's value on the run
   row, which `input_redacted` may not carry. No shipped declaration names one.
3. **The in-flight count includes runs waiting in a worker's claimed batch**, which have not started
   their handler. That errs toward fewer concurrent runs, never more.
4. **`invokeRoles` has no reachable 202 in this binary**: no handler serves a `userInvoked` job, so an
   admitted caller always meets `409 job_not_served`. The enforcement is ready for the first such
   handler.
5. **400, 404 and 409 on the invoke route are still undeclared in the API description**:
   `OPENAPI_ROUTE_REFUSAL_STATUSES` admits only 403 and 503.
