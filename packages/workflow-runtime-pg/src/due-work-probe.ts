import { assertScopeTenantId, type PgConnection } from "@crossengin/kernel-pg";

import { listClaimTenants, type ClaimTenantSource } from "./per-tenant-claim.js";

/**
 * Which tenants have work due, asked in **one** statement for the whole deployment (ADR-0623).
 *
 * The per-tenant claims (ADR-0611) visit every non-deleted tenant on every poll — a transaction, a
 * context statement and a claim per tenant, for each of the three workers — because the queue tables
 * carry one tenant-isolation policy each, so a cross-tenant read by the confined serving role matches
 * zero rows. At 2,000 tenants that is tens of thousands of statements a second for a fleet with
 * nothing to do. The probe answers *which tenants to visit* instead, and the claim then visits only
 * those, each still under its own context, so nothing about what a claim may touch changes.
 *
 * **Why a `SECURITY DEFINER` function, and why only this one.** RLS is row-level: a platform `SELECT`
 * arm on a GUC would hand any session able to call `set_config` every column of every tenant's queued
 * work (ADR-0409's reason a grant buys a predicate and not a column list). A definer function owned by
 * the catalog owner answers exactly one fact per tenant — its id, which `meta.tenants` (no row
 * security) already discloses to this role — and nothing about the work itself: not a job id, not a
 * count, not a payload. ADR-0603 refused a definer count function because it was not needed; here the
 * alternative is a poll whose cost grows with tenants that have no work. Its `search_path` is pinned,
 * every name in it is schema-qualified, and it takes no text it interpolates.
 *
 * **Superset, never subset.** Each predicate is the claim's own `due` predicate with the job filters
 * the claim adds afterwards (served ids, claim limits) left out, plus the cancellation reaper's
 * predicate for jobs. A tenant listed with nothing claimable costs one visit; a tenant left out would
 * leave due work waiting, which is the direction this must not fail in. The predicates are pinned
 * against the claim SQL by `due-work-probe.test.ts`.
 *
 * **Provisioned by the owner, verified by the binary.** The function is created by
 * `deploy/postgres/roles/work-probe.sql` (run from `app-role.sql` on every `up`), whose text must equal
 * `WORK_PROBE_FUNCTIONS_SQL` (a deployment test reads the file). At boot the binary asks whether it
 * exists, is executable, and carries the body this binary expects; anything else is reported and the
 * workers visit every tenant, as they did before. A probe that fails at runtime falls back to every
 * tenant for that poll and says so — an unanswered probe is never read as *no work*.
 */

/**
 * `notification` (ADR-0632) is the notification drain's work rather than a workflow worker's: a queued
 * or claimed dispatch, a retry whose time has come, a `sending` dispatch with nothing left pending, and
 * a digest whose window has closed. It lives in the same function because the drain is the other loop
 * that visited every tenant on every pass, and one function means one grant and one boot check.
 */
/**
 * `job_failure`, `report_schedule`, `agent_run` and `webhook_delivery` (ADR-0640) are the four other
 * loops that visited every tenant on every pass — the automation-notice sweep's failed-run read, the
 * saved-report schedule read, the agent scheduler's task read and the outbound-webhook drain's claim —
 * in the same function for the same reason: one grant, one boot check, one generated file.
 */
/**
 * `bank_feed_revocation` (ADR-0652) is a bank-feed revocation that failed at disconnect and whose next
 * attempt is due (ADR-0631). ADR-0641 retried it from an in-process timer armed on the replica that
 * disconnected it (or that last retried it, or that booted), with the hourly job as the backstop; a
 * replica that did not arm the timer waited for the job. With this kind any replica's sweep finds it
 * within one sweep interval. The timers stay: they fire at the attempt's own time on the replica that
 * holds one, and the sweep is the cross-replica net under them.
 */
export const DUE_WORK_KINDS = [
  "job",
  "timer",
  "activity",
  "notification",
  "job_failure",
  "report_schedule",
  "agent_run",
  "webhook_delivery",
  "bank_feed_revocation",
  "report_retention",
  "report_run_retention",
  "webhook_retention",
  "subject_access_deadline",
  "track_trace",
  "idempotency_retention",
] as const;
export type DueWorkKind = (typeof DUE_WORK_KINDS)[number];

/** The probe function, schema-qualified, with its argument signature for `to_regprocedure`. */
export const DUE_WORK_FUNCTION = "meta.ce_tenants_with_due_work";
export const DUE_WORK_FUNCTION_SIGNATURE = `${DUE_WORK_FUNCTION}(text,timestamp with time zone)`;
/** The definition fingerprint function the definition reloader polls (ADR-0623). */
export const DEFINITION_FINGERPRINT_FUNCTION = "meta.ce_workflow_definition_fingerprints";
export const DEFINITION_FINGERPRINT_FUNCTION_SIGNATURE = `${DEFINITION_FINGERPRINT_FUNCTION}()`;

/**
 * The job claim's `due` predicate (`claimDueJobs`), with `$1` as `p_now` and the per-poll filters
 * (served ids, claim limits, tenant) dropped — which only widens it.
 */
const JOB_DUE_PREDICATE = `r.status = 'pending'
         AND r.due_at <= p_now
         AND r.cancel_requested_at IS NULL
         AND (r.claimed_by IS NULL OR r.claim_expires_at IS NULL OR r.claim_expires_at < p_now)`;
/** The cancellation reaper's predicate (`reapCancelledJobRuns`), which runs on a job tenant's first visit. */
const JOB_REAP_PREDICATE = `r.status IN ('pending', 'running')
         AND r.cancel_requested_at IS NOT NULL
         AND (r.claimed_by IS NULL OR r.claim_expires_at IS NULL OR r.claim_expires_at <= p_now)`;
/** `claimDueTimers`' predicate. */
const TIMER_DUE_PREDICATE = `w.status = 'scheduled'
         AND w.fire_at <= p_now
         AND (w.claimed_by IS NULL OR w.claim_expires_at IS NULL OR w.claim_expires_at < p_now)`;
/** `claimDueActivities`' predicate. */
const ACTIVITY_DUE_PREDICATE = `a.status = 'scheduled'
         AND a.scheduled_at <= p_now
         AND (a.claimed_by IS NULL OR a.claim_expires_at IS NULL OR a.claim_expires_at < p_now)`;

/**
 * The notification drain's four reads (ADR-0632), each a superset of one statement `drainTenant` or
 * `assembleForTenants` issues per tenant. They name tables the API's own stores own
 * (`apps/operate-server/src/delivery-store.ts`, `digest-store.ts`); that package's
 * `notification-due-work.test.ts` pins each against the store's SQL, because this package cannot import
 * those stores.
 *
 * - **Dispatch:** `claimQueued` takes a `queued` row, or a `rendering` one whose claim lapsed (or that
 *   carries no claim time, which it stamps). Any `rendering` row is listed — wider than the lease test,
 *   and a `rendering` row exists only while a drain holds it or until its lease lapses, so the cost is a
 *   visit that finds nothing for at most one lease.
 * - **Retry:** `dueRetries`' own predicate: a recipient's latest attempt, retryable, due, under a
 *   `sending` parent. The "latest" clause is not optional here: an older attempt keeps its
 *   `next_retry_at` after a newer one is recorded, so without it every tenant that ever retried a
 *   delivery would be listed on every pass for ever.
 * - **Unsettled:** `unsettledSending`'s predicate: a `sending` dispatch none of whose recipients still
 *   has a pending attempt.
 * - **Digest:** `dueForAssembly`'s predicate.
 */
const NOTIFICATION_DISPATCH_PREDICATE = `d.status IN ('queued', 'rendering')`;
const NOTIFICATION_RETRY_PREDICATE = `v.next_retry_at IS NOT NULL AND v.next_retry_at <= p_now
         AND v.outcome IN ('deferred', 'bounced_soft', 'failed', 'rate_limited')
         AND d.status = 'sending'
         AND NOT EXISTS (SELECT 1 FROM meta.notification_deliveries w
                          WHERE w.tenant_id = v.tenant_id AND w.dispatch_id = v.dispatch_id
                            AND w.recipient_address_sha256 = v.recipient_address_sha256
                            AND w.attempt_number > v.attempt_number)`;
const NOTIFICATION_UNSETTLED_PREDICATE = `d.status = 'sending'
         AND NOT EXISTS (SELECT 1 FROM meta.notification_deliveries v
                          WHERE v.tenant_id = d.tenant_id AND v.dispatch_id = d.id AND v.next_retry_at IS NOT NULL
                            AND NOT EXISTS (SELECT 1 FROM meta.notification_deliveries w
                                             WHERE w.tenant_id = v.tenant_id AND w.dispatch_id = v.dispatch_id
                                               AND w.recipient_address_sha256 = v.recipient_address_sha256
                                               AND w.attempt_number > v.attempt_number))`;
const NOTIFICATION_DIGEST_PREDICATE = `g.status IN ('open', 'queued_for_assembly')
         AND g.scheduled_dispatch_at <= p_now`;

/**
 * The four background passes of ADR-0640, each the predicate of the one statement the pass issues per
 * tenant, so a tenant left off the list is one the pass would have found nothing for. They name tables
 * the API's own stores own; `apps/operate-server/src/background-due-work.test.ts` pins each against
 * the store's SQL.
 *
 * - **Job failure:** `PostgresFailedJobRunSource.unannounced` — a `failed` or `dead-lettered` run
 *   completed within the sweep's look-back (`JOB_FAILURE_LOOKBACK_HOURS`) with no notice row under
 *   its idempotency key. The key's prefix is the template id the sweep writes
 *   (`JOB_FAILURE_NOTICE_KEY_PREFIX`), so a run already announced lists nobody.
 * - **Report schedule:** `PostgresReportScheduleStore.due` — an enabled schedule whose next run has
 *   come.
 * - **Agent run:** the agent scheduler's own test — an active agent with a task and a cadence, and no
 *   run started within its cadence (`lastStarted` is `max(started_at)`, and the scheduler skips an
 *   agent while `now - lastStarted < every`, so "no run newer than `now - every`" is the same set).
 * - **Webhook delivery:** `PostgresIntegrationStore.claimDue` — a pending or retrying delivery whose
 *   retry time has come, or a lapsed claim. The claim compares against the database's `now()` and the
 *   probe against the later of that and the caller's clock, so a skewed caller widens the list rather
 *   than narrowing it; the per-endpoint ordering guard the claim adds is left out, which also only
 *   widens it.
 */
export const JOB_FAILURE_LOOKBACK_HOURS = 24;
export const JOB_FAILURE_NOTICE_KEY_PREFIX = "automation.job_failed:";
const JOB_FAILURE_PREDICATE = `r.status IN ('failed', 'dead-lettered')
         AND r.completed_at >= p_now - make_interval(hours => ${String(JOB_FAILURE_LOOKBACK_HOURS)})
         AND NOT EXISTS (SELECT 1 FROM meta.notification_dispatches d
                          WHERE d.tenant_id = r.tenant_id
                            AND d.idempotency_key = '${JOB_FAILURE_NOTICE_KEY_PREFIX}' || r.run_id::text)`;
const REPORT_SCHEDULE_PREDICATE = `s.enabled AND s.next_run_at <= p_now`;
const AGENT_RUN_PREDICATE = `a.status = 'active'
         AND a.instructions IS NOT NULL
         AND a.run_every_minutes IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM meta.agent_runs r
                          WHERE r.tenant_id = a.tenant_id AND r.agent_id = a.id
                            AND r.started_at > p_now - make_interval(mins => a.run_every_minutes))`;
const WEBHOOK_DELIVERY_PREDICATE = `(w.status IN ('pending', 'retrying')
              AND (w.next_retry_at IS NULL OR w.next_retry_at <= GREATEST(p_now, now())))
          OR (w.status = 'delivering' AND w.claimed_until < GREATEST(p_now, now()))`;

/**
 * `PostgresBankFeedStore.claimRevocation`'s predicate (ADR-0652, in
 * `apps/operate-server/src/bank-feed-store.ts`; `bank-feed-revocation-sweep.test.ts` pins it). The
 * claim compares against the database's `now()`; the probe against the later of that and the caller's
 * clock, so a skewed caller widens the list and never narrows it, as for webhook deliveries.
 */
const BANK_FEED_REVOCATION_PREDICATE = `c.revocation_status = 'pending'
         AND c.revocation_next_at IS NOT NULL
         AND c.revocation_next_at <= GREATEST(p_now, now())`;

/**
 * The three hourly sweeps and the track-and-trace drain of ADR-0650, each the predicate of the
 * statements its pass issues per tenant, restated so a tenant the probe does not list is one the pass
 * would have found nothing for. As with ADR-0640's four, `apps/operate-server/src/background-due-work.test.ts`
 * pins each against the store's own SQL.
 *
 * Two of them are asked with a **cutoff** in `p_now` rather than the current time, because their
 * pass deletes rows older than a configured retention that this function cannot know: the caller
 * passes `now - retention` and the predicate compares against it. Each kind's comment says which.
 *
 * - **Report retention** (`p_now` = now): `PostgresReportScheduleStore.sweep`'s delivery delete and
 *   `PostgresDeclaredReportStore.sweep`'s delivery and slot deletes — an expired saved delivery, an
 *   expired declared delivery (the storage-delivery exception the delete adds is left out, which only
 *   widens it: such a row is listed so the sweep can try its object again), or an expired, finished
 *   declared slot with no delivery left.
 * - **Report run retention** (`p_now` = now minus the run retention): the saved-run delete — a finished
 *   run started before the cutoff with no delivery left.
 * - **Webhook retention** (`p_now` = now minus the **shortest** retention any event is kept for):
 *   `PostgresIntegrationStore.sweepFinished` — a finished delivery older than the cutoff. A per-event
 *   retention longer than the shortest is not expressible here, so a tenant whose only old rows are of
 *   an event kept longer is listed and visited for nothing; never the other way round.
 * - **Subject access deadline** (`p_now` unused): the sweep's two reads — a request not yet answered
 *   (any status other than the two answers, a superset of `UNANSWERED_SUBJECT_ACCESS_STATUSES`), or one
 *   answered after its deadline whose late answer the sweep has not yet reported (ADR-0659: an answer
 *   is terminal, so once its lateness has been reported nothing about that row can become a new
 *   finding, and `late_answer_reported_at` is what the sweep writes after its report). Whether an
 *   unanswered request is approaching its deadline depends on the warning days and the clock, so
 *   every unanswered request lists its tenant.
 * - **Track and trace** (`p_now` = now): `PostgresTrackTraceStore.claimDue` — a pending event whose
 *   attempt time has come and whose claim, if any, lapsed; the per-authority ordering guard is left
 *   out, which only widens it. Compared against the later of the caller's clock and the database's,
 *   for the webhook drain's reason.
 */
const REPORT_RETENTION_SAVED_PREDICATE = `d.expires_at < p_now`;
const REPORT_RETENTION_DECLARED_DELIVERY_PREDICATE = `d.expires_at < p_now`;
const REPORT_RETENTION_DECLARED_SLOT_PREDICATE = `s.expires_at < p_now AND s.status <> 'running'
         AND NOT EXISTS (SELECT 1 FROM meta.declared_report_deliveries d
                          WHERE d.tenant_id = s.tenant_id AND d.slot_id = s.id)`;
const REPORT_RUN_RETENTION_PREDICATE = `r.status <> 'running' AND r.started_at < p_now
         AND NOT EXISTS (SELECT 1 FROM meta.saved_report_deliveries d
                          WHERE d.tenant_id = r.tenant_id AND d.run_id = r.id)`;
const WEBHOOK_RETENTION_PREDICATE = `w.status IN ('delivered', 'failed', 'dropped')
         AND COALESCE(w.delivered_at, w.failed_at, w.created_at) < p_now`;
const SUBJECT_ACCESS_DEADLINE_PREDICATE = `(s.status NOT IN ('complete', 'rejected')
          OR (s.late_answer_reported_at IS NULL
              AND ((s.status = 'complete' AND s.completed_at > s.deadline_at)
                OR (s.status = 'rejected' AND s.rejected_at > s.deadline_at))))`;
const TRACK_TRACE_PREDICATE = `e.status = 'pending'
         AND e.next_attempt_at <= GREATEST(p_now, now())
         AND (e.claimed_until IS NULL OR e.claimed_until < GREATEST(p_now, now()))`;

/**
 * `PostgresIdempotencyStore.deleteExpired`'s predicate (ADR-0659; `p_now` = now): a gateway
 * idempotency record whose TTL has lapsed. The reaper (`apps/operate-server/src/gateway-idempotency.ts`)
 * issued that `DELETE` once per active tenant per hour whether or not the tenant held a record, which
 * ADR-0650 measured at 1,000 statements an hour at 1,000 tenants; with this kind it deletes only where a
 * lapsed record exists. Compared against the later of the caller's clock and the database's, for the
 * webhook drain's reason: a skewed caller widens the list and never narrows it. `idx_gateway_idempotency_expires`
 * serves it. `background-due-work.test.ts` pins it against the store's SQL.
 */
const IDEMPOTENCY_RETENTION_PREDICATE = `i.expires_at < GREATEST(p_now, now())`;

/** The predicates, exported for the tests that pin them against the claim and store SQL. */
export const DUE_WORK_PREDICATES: Readonly<
  Record<
    | Exclude<DueWorkKind, "notification" | "report_retention">
    | "job_reap"
    | "report_retention_saved"
    | "report_retention_declared_delivery"
    | "report_retention_declared_slot"
    | "notification_dispatch"
    | "notification_retry"
    | "notification_unsettled"
    | "notification_digest",
    string
  >
> = {
  job: JOB_DUE_PREDICATE,
  job_reap: JOB_REAP_PREDICATE,
  timer: TIMER_DUE_PREDICATE,
  activity: ACTIVITY_DUE_PREDICATE,
  notification_dispatch: NOTIFICATION_DISPATCH_PREDICATE,
  notification_retry: NOTIFICATION_RETRY_PREDICATE,
  notification_unsettled: NOTIFICATION_UNSETTLED_PREDICATE,
  notification_digest: NOTIFICATION_DIGEST_PREDICATE,
  job_failure: JOB_FAILURE_PREDICATE,
  report_schedule: REPORT_SCHEDULE_PREDICATE,
  agent_run: AGENT_RUN_PREDICATE,
  webhook_delivery: WEBHOOK_DELIVERY_PREDICATE,
  bank_feed_revocation: BANK_FEED_REVOCATION_PREDICATE,
  report_retention_saved: REPORT_RETENTION_SAVED_PREDICATE,
  report_retention_declared_delivery: REPORT_RETENTION_DECLARED_DELIVERY_PREDICATE,
  report_retention_declared_slot: REPORT_RETENTION_DECLARED_SLOT_PREDICATE,
  report_run_retention: REPORT_RUN_RETENTION_PREDICATE,
  webhook_retention: WEBHOOK_RETENTION_PREDICATE,
  subject_access_deadline: SUBJECT_ACCESS_DEADLINE_PREDICATE,
  track_trace: TRACK_TRACE_PREDICATE,
  idempotency_retention: IDEMPOTENCY_RETENTION_PREDICATE,
};

const DUE_WORK_BODY = `
BEGIN
  IF p_kind = 'job' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT r.tenant_id FROM meta.job_runs r
            WHERE ${JOB_DUE_PREDICATE}
           UNION
           SELECT r.tenant_id FROM meta.job_runs r
            WHERE ${JOB_REAP_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'timer' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT w.tenant_id FROM meta.workflow_timers w
            WHERE ${TIMER_DUE_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'activity' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT a.tenant_id FROM meta.workflow_activities a
            WHERE ${ACTIVITY_DUE_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'notification' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT d.tenant_id FROM meta.notification_dispatches d
            WHERE ${NOTIFICATION_DISPATCH_PREDICATE}
           UNION
           SELECT v.tenant_id FROM meta.notification_deliveries v
             JOIN meta.notification_dispatches d ON d.id = v.dispatch_id AND d.tenant_id = v.tenant_id
            WHERE ${NOTIFICATION_RETRY_PREDICATE}
           UNION
           SELECT d.tenant_id FROM meta.notification_dispatches d
            WHERE ${NOTIFICATION_UNSETTLED_PREDICATE}
           UNION
           SELECT g.tenant_id FROM meta.notification_digests g
            WHERE ${NOTIFICATION_DIGEST_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'job_failure' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT r.tenant_id FROM meta.job_runs r
            WHERE ${JOB_FAILURE_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'report_schedule' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT s.tenant_id FROM meta.saved_report_schedules s
            WHERE ${REPORT_SCHEDULE_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'agent_run' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT a.tenant_id FROM meta.agents a
            WHERE ${AGENT_RUN_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'webhook_delivery' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT w.tenant_id FROM meta.webhook_deliveries w
            WHERE ${WEBHOOK_DELIVERY_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'bank_feed_revocation' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT c.tenant_id FROM meta.bank_feed_connections c
            WHERE ${BANK_FEED_REVOCATION_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'report_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT d.tenant_id FROM meta.saved_report_deliveries d
            WHERE ${REPORT_RETENTION_SAVED_PREDICATE}
           UNION
           SELECT d.tenant_id FROM meta.declared_report_deliveries d
            WHERE ${REPORT_RETENTION_DECLARED_DELIVERY_PREDICATE}
           UNION
           SELECT s.tenant_id FROM meta.declared_report_slots s
            WHERE ${REPORT_RETENTION_DECLARED_SLOT_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'report_run_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT r.tenant_id FROM meta.saved_report_runs r
            WHERE ${REPORT_RUN_RETENTION_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'webhook_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT w.tenant_id FROM meta.webhook_deliveries w
            WHERE ${WEBHOOK_RETENTION_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'subject_access_deadline' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT s.tenant_id FROM meta.subject_access_requests s
            WHERE ${SUBJECT_ACCESS_DEADLINE_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'track_trace' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT e.tenant_id FROM meta.track_trace_events e
            WHERE ${TRACK_TRACE_PREDICATE})
       ORDER BY t.id;
  ELSIF p_kind = 'idempotency_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT i.tenant_id FROM meta.gateway_idempotency_records i
            WHERE ${IDEMPOTENCY_RETENTION_PREDICATE})
       ORDER BY t.id;
  ELSE
    RAISE EXCEPTION 'unknown due-work kind %', p_kind USING ERRCODE = '22023';
  END IF;
END
`;

/**
 * One row per scope that holds at least one definition — `NULL` for the platform-wide rows — with a
 * digest of every `(definition_id, status, version)` in it. A published version is immutable and a
 * draft is never run (`startInstance` refuses one), so a change the engine can observe moves one of
 * those three columns. The digest is a change detector and nothing else: it is a SHA-256 of ids and
 * statuses, carries no definition content, and is compared only against this process's last answer.
 */
const FINGERPRINT_BODY = `
  SELECT d.tenant_id,
         encode(sha256(convert_to(
           string_agg(d.definition_id || ':' || d.status || ':' || d.version, ',' ORDER BY d.definition_id),
           'UTF8')), 'hex')
    FROM meta.workflow_definitions d
   GROUP BY d.tenant_id
`;

/**
 * The SQL `deploy/postgres/roles/work-probe.sql` holds, byte for byte. Run by the catalog owner;
 * `app-role.sql` grants `EXECUTE` on both functions to the app role afterwards. `CREATE OR REPLACE`
 * is safe here (nothing is built from a function's output, unlike `ce_unaccent`'s indexes), and it is
 * what keeps a deployment's function in step with the binary on the next `up`.
 */
export const WORK_PROBE_FUNCTIONS_SQL = `-- The two SECURITY DEFINER functions the API's background workers read (ADR-0623, ADR-0632, ADR-0640, ADR-0650, ADR-0652, ADR-0659). Generated
-- from packages/workflow-runtime-pg/src/due-work-probe.ts, which a test compares this file against
-- byte for byte: edit the TypeScript and copy its WORK_PROBE_FUNCTIONS_SQL here, never this file
-- alone. Included from app-role.sql, which runs it as the catalog owner on every \`up\`.
--
-- Each answers one fact per tenant and nothing about the rows behind it: which tenants have queued
-- work due, and a digest of which workflow definitions each holds. The app role is confined by every
-- tenant-isolation policy, so without these it can only ask one tenant at a time.
CREATE OR REPLACE FUNCTION ${DUE_WORK_FUNCTION}(p_kind text, p_now timestamptz)
RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$${DUE_WORK_BODY}$fn$;

REVOKE ALL ON FUNCTION ${DUE_WORK_FUNCTION}(text, timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ${DEFINITION_FINGERPRINT_FUNCTION}()
RETURNS TABLE (tenant_id uuid, fingerprint text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$${FINGERPRINT_BODY}$fn$;

REVOKE ALL ON FUNCTION ${DEFINITION_FINGERPRINT_FUNCTION}() FROM PUBLIC;
`;

/** What the boot found for one function. */
export const WORK_PROBE_STATES = [
  /** Present, executable by this role, and carrying the body this binary expects. */
  "available",
  /** Not in the catalog — `app-role.sql` has not been run since this binary shipped. */
  "absent",
  /** Present and this role may not execute it — the grant in `app-role.sql` did not reach it. */
  "not_executable",
  /**
   * Present with a body this binary does not recognise — an older or newer predicate. Not used,
   * because a predicate narrower than the claim's would leave due work waiting.
   */
  "stale",
  /** The catalog could not be read. */
  "unreadable",
] as const;
export type WorkProbeState = (typeof WORK_PROBE_STATES)[number];

export interface WorkProbeAvailability {
  readonly dueWork: WorkProbeState;
  readonly fingerprints: WorkProbeState;
}

/** The function bodies as Postgres stores them (`pg_proc.prosrc` — what sits between the `$fn$`s). */
export const EXPECTED_PROBE_BODIES: Readonly<Record<"dueWork" | "fingerprints", string>> = {
  dueWork: DUE_WORK_BODY,
  fingerprints: FINGERPRINT_BODY,
};

const AVAILABILITY_SQL = `
  SELECT f.which,
         p.oid IS NOT NULL AS present,
         CASE WHEN p.oid IS NULL THEN NULL ELSE has_function_privilege(p.oid, 'EXECUTE') END AS executable,
         p.prosrc AS body
    FROM (VALUES ('dueWork', to_regprocedure($1)), ('fingerprints', to_regprocedure($2))) AS f(which, fn)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = f.fn`;

/** Asks the catalog about both functions. Never throws: an unreadable catalog is a state. */
export async function probeWorkProbeFunctions(conn: PgConnection): Promise<WorkProbeAvailability> {
  try {
    const res = await conn.query<{
      which: unknown;
      present: unknown;
      executable: unknown;
      body: unknown;
    }>(AVAILABILITY_SQL, [DUE_WORK_FUNCTION_SIGNATURE, DEFINITION_FINGERPRINT_FUNCTION_SIGNATURE]);
    const state = (which: "dueWork" | "fingerprints"): WorkProbeState => {
      const row = res.rows.find((r) => r.which === which);
      if (row === undefined) return "unreadable";
      if (row.present !== true) return "absent";
      if (row.executable !== true) return "not_executable";
      return row.body === EXPECTED_PROBE_BODIES[which] ? "available" : "stale";
    };
    return { dueWork: state("dueWork"), fingerprints: state("fingerprints") };
  } catch {
    return { dueWork: "unreadable", fingerprints: "unreadable" };
  }
}

const STATE_SENTENCE: Readonly<Record<WorkProbeState, string>> = {
  available: "available",
  absent: "absent (run deploy/postgres/roles/app-role.sql as the catalog owner)",
  not_executable:
    "present and not executable by this role (re-run app-role.sql, which grants EXECUTE)",
  stale:
    "present with a body this binary does not recognise (re-run app-role.sql to replace it); not used",
  unreadable: "could not be read",
};

/** Which of the probe's readers this process runs (ADR-0632), so the boot line names only those. */
export interface WorkProbeReaders {
  /** The timer, activity and job workers. */
  readonly workers: boolean;
  /** The notification drain. */
  readonly drain: boolean;
  /** The workflow engine's definition reload (the fingerprint function's one reader). */
  readonly definitions: boolean;
  /**
   * The other background passes that read the due-work function (ADR-0640), named as the boot line
   * should name them (e.g. "the agent scheduler"). Absent or empty, none is mounted.
   */
  readonly passes?: readonly string[];
}

const ALL_READERS: WorkProbeReaders = { workers: true, drain: false, definitions: true };

/** The boot line for the due-work probe. */
export function formatWorkProbeAvailability(
  availability: WorkProbeAvailability,
  readers: WorkProbeReaders = ALL_READERS,
): string {
  const who = [
    ...(readers.workers ? ["the workers"] : []),
    ...(readers.drain ? ["the notification drain"] : []),
    ...(readers.passes ?? []),
  ];
  const subject =
    who.length === 0
      ? null
      : who.length === 1
        ? who[0]!
        : `${who.slice(0, -1).join(", ")} and ${who[who.length - 1]!}`;
  const verb = who.length > 1 || readers.workers ? "visit" : "visits";
  const parts: string[] = [];
  if (subject !== null) {
    parts.push(
      availability.dueWork === "available"
        ? `${subject} ${verb} only tenants with due work (one statement per pass)`
        : `due-work probe ${STATE_SENTENCE[availability.dueWork]}: ${subject} ${verb} every tenant on every pass`,
    );
  }
  if (readers.definitions) {
    parts.push(
      availability.fingerprints === "available"
        ? "definition changes are detected in one statement"
        : `definition fingerprints ${STATE_SENTENCE[availability.fingerprints]}: a reload re-reads every tenant's definitions`,
    );
  }
  return `[workflow] ${parts.length === 0 ? "no reader of the probe functions is mounted" : parts.join("; ")}`;
}

/** Reads the tenants with `kind` work due at `now`, in `ORDER BY id`. Throws on any failure. */
export async function listTenantsWithDueWork(
  conn: PgConnection,
  kind: DueWorkKind,
  now: string,
): Promise<readonly string[]> {
  const res = await conn.query<{ t: unknown }>(
    `SELECT t FROM ${DUE_WORK_FUNCTION}($1, $2::timestamptz) AS t`,
    [kind, now],
  );
  const ids = res.rows.map((r) => (typeof r.t === "string" ? r.t : String(r.t ?? "")));
  for (const id of ids) assertScopeTenantId(id);
  return ids;
}

export interface DueWorkTenantSourceOptions {
  readonly schema?: string;
  /**
   * Told when a poll's probe failed and that poll visited every tenant instead. **Required**: the
   * fallback is correct and slow, and a deployment silently paying the slow path for every poll
   * would never know why.
   */
  readonly onProbeFailed: (error: unknown) => void;
}

/**
 * A `ClaimTenantSource` that asks the probe and falls back to every tenant when the probe fails, so a
 * failure costs a slow poll and never a skipped one.
 */
export function dueWorkTenantSource(
  conn: PgConnection,
  kind: DueWorkKind,
  options: DueWorkTenantSourceOptions,
): ClaimTenantSource {
  const schemaOpt = options.schema !== undefined ? { schema: options.schema } : {};
  return async (now) => {
    try {
      return await listTenantsWithDueWork(conn, kind, now);
    } catch (error) {
      options.onProbeFailed(error);
      return listClaimTenants(conn, schemaOpt);
    }
  };
}

/** One scope's definition fingerprint; `tenantId` is `null` for the platform-wide rows. */
export interface DefinitionFingerprint {
  readonly tenantId: string | null;
  readonly fingerprint: string;
}

/** Reads every scope's definition fingerprint. Throws on any failure. */
export async function readDefinitionFingerprints(
  conn: PgConnection,
): Promise<readonly DefinitionFingerprint[]> {
  const res = await conn.query<{ tenant_id: unknown; fingerprint: unknown }>(
    `SELECT tenant_id, fingerprint FROM ${DEFINITION_FINGERPRINT_FUNCTION}()`,
  );
  return res.rows.map((r) => {
    const tenantId = r.tenant_id === null ? null : String(r.tenant_id);
    if (tenantId !== null) assertScopeTenantId(tenantId);
    return { tenantId, fingerprint: String(r.fingerprint) };
  });
}
