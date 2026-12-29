-- The two SECURITY DEFINER functions the API's background workers read (ADR-0623, ADR-0632, ADR-0640, ADR-0650, ADR-0652, ADR-0659). Generated
-- from packages/workflow-runtime-pg/src/due-work-probe.ts, which a test compares this file against
-- byte for byte: edit the TypeScript and copy its WORK_PROBE_FUNCTIONS_SQL here, never this file
-- alone. Included from app-role.sql, which runs it as the catalog owner on every `up`.
--
-- Each answers one fact per tenant and nothing about the rows behind it: which tenants have queued
-- work due, and a digest of which workflow definitions each holds. The app role is confined by every
-- tenant-isolation policy, so without these it can only ask one tenant at a time.
CREATE OR REPLACE FUNCTION meta.ce_tenants_with_due_work(p_kind text, p_now timestamptz)
RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_kind = 'job' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT r.tenant_id FROM meta.job_runs r
            WHERE r.status = 'pending'
         AND r.due_at <= p_now
         AND r.cancel_requested_at IS NULL
         AND (r.claimed_by IS NULL OR r.claim_expires_at IS NULL OR r.claim_expires_at < p_now)
           UNION
           SELECT r.tenant_id FROM meta.job_runs r
            WHERE r.status IN ('pending', 'running')
         AND r.cancel_requested_at IS NOT NULL
         AND (r.claimed_by IS NULL OR r.claim_expires_at IS NULL OR r.claim_expires_at <= p_now))
       ORDER BY t.id;
  ELSIF p_kind = 'timer' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT w.tenant_id FROM meta.workflow_timers w
            WHERE w.status = 'scheduled'
         AND w.fire_at <= p_now
         AND (w.claimed_by IS NULL OR w.claim_expires_at IS NULL OR w.claim_expires_at < p_now))
       ORDER BY t.id;
  ELSIF p_kind = 'activity' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT a.tenant_id FROM meta.workflow_activities a
            WHERE a.status = 'scheduled'
         AND a.scheduled_at <= p_now
         AND (a.claimed_by IS NULL OR a.claim_expires_at IS NULL OR a.claim_expires_at < p_now))
       ORDER BY t.id;
  ELSIF p_kind = 'notification' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT d.tenant_id FROM meta.notification_dispatches d
            WHERE d.status IN ('queued', 'rendering')
           UNION
           SELECT v.tenant_id FROM meta.notification_deliveries v
             JOIN meta.notification_dispatches d ON d.id = v.dispatch_id AND d.tenant_id = v.tenant_id
            WHERE v.next_retry_at IS NOT NULL AND v.next_retry_at <= p_now
         AND v.outcome IN ('deferred', 'bounced_soft', 'failed', 'rate_limited')
         AND d.status = 'sending'
         AND NOT EXISTS (SELECT 1 FROM meta.notification_deliveries w
                          WHERE w.tenant_id = v.tenant_id AND w.dispatch_id = v.dispatch_id
                            AND w.recipient_address_sha256 = v.recipient_address_sha256
                            AND w.attempt_number > v.attempt_number)
           UNION
           SELECT d.tenant_id FROM meta.notification_dispatches d
            WHERE d.status = 'sending'
         AND NOT EXISTS (SELECT 1 FROM meta.notification_deliveries v
                          WHERE v.tenant_id = d.tenant_id AND v.dispatch_id = d.id AND v.next_retry_at IS NOT NULL
                            AND NOT EXISTS (SELECT 1 FROM meta.notification_deliveries w
                                             WHERE w.tenant_id = v.tenant_id AND w.dispatch_id = v.dispatch_id
                                               AND w.recipient_address_sha256 = v.recipient_address_sha256
                                               AND w.attempt_number > v.attempt_number))
           UNION
           SELECT g.tenant_id FROM meta.notification_digests g
            WHERE g.status IN ('open', 'queued_for_assembly')
         AND g.scheduled_dispatch_at <= p_now)
       ORDER BY t.id;
  ELSIF p_kind = 'job_failure' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT r.tenant_id FROM meta.job_runs r
            WHERE r.status IN ('failed', 'dead-lettered')
         AND r.completed_at >= p_now - make_interval(hours => 24)
         AND NOT EXISTS (SELECT 1 FROM meta.notification_dispatches d
                          WHERE d.tenant_id = r.tenant_id
                            AND d.idempotency_key = 'automation.job_failed:' || r.run_id::text))
       ORDER BY t.id;
  ELSIF p_kind = 'report_schedule' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT s.tenant_id FROM meta.saved_report_schedules s
            WHERE s.enabled AND s.next_run_at <= p_now)
       ORDER BY t.id;
  ELSIF p_kind = 'agent_run' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT a.tenant_id FROM meta.agents a
            WHERE a.status = 'active'
         AND a.instructions IS NOT NULL
         AND a.run_every_minutes IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM meta.agent_runs r
                          WHERE r.tenant_id = a.tenant_id AND r.agent_id = a.id
                            AND r.started_at > p_now - make_interval(mins => a.run_every_minutes)))
       ORDER BY t.id;
  ELSIF p_kind = 'webhook_delivery' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT w.tenant_id FROM meta.webhook_deliveries w
            WHERE (w.status IN ('pending', 'retrying')
              AND (w.next_retry_at IS NULL OR w.next_retry_at <= GREATEST(p_now, now())))
          OR (w.status = 'delivering' AND w.claimed_until < GREATEST(p_now, now())))
       ORDER BY t.id;
  ELSIF p_kind = 'bank_feed_revocation' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT c.tenant_id FROM meta.bank_feed_connections c
            WHERE c.revocation_status = 'pending'
         AND c.revocation_next_at IS NOT NULL
         AND c.revocation_next_at <= GREATEST(p_now, now()))
       ORDER BY t.id;
  ELSIF p_kind = 'report_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT d.tenant_id FROM meta.saved_report_deliveries d
            WHERE d.expires_at < p_now
           UNION
           SELECT d.tenant_id FROM meta.declared_report_deliveries d
            WHERE d.expires_at < p_now
           UNION
           SELECT s.tenant_id FROM meta.declared_report_slots s
            WHERE s.expires_at < p_now AND s.status <> 'running'
         AND NOT EXISTS (SELECT 1 FROM meta.declared_report_deliveries d
                          WHERE d.tenant_id = s.tenant_id AND d.slot_id = s.id))
       ORDER BY t.id;
  ELSIF p_kind = 'report_run_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT r.tenant_id FROM meta.saved_report_runs r
            WHERE r.status <> 'running' AND r.started_at < p_now
         AND NOT EXISTS (SELECT 1 FROM meta.saved_report_deliveries d
                          WHERE d.tenant_id = r.tenant_id AND d.run_id = r.id))
       ORDER BY t.id;
  ELSIF p_kind = 'webhook_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT w.tenant_id FROM meta.webhook_deliveries w
            WHERE w.status IN ('delivered', 'failed', 'dropped')
         AND COALESCE(w.delivered_at, w.failed_at, w.created_at) < p_now)
       ORDER BY t.id;
  ELSIF p_kind = 'subject_access_deadline' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT s.tenant_id FROM meta.subject_access_requests s
            WHERE (s.status NOT IN ('complete', 'rejected')
          OR (s.late_answer_reported_at IS NULL
              AND ((s.status = 'complete' AND s.completed_at > s.deadline_at)
                OR (s.status = 'rejected' AND s.rejected_at > s.deadline_at)))))
       ORDER BY t.id;
  ELSIF p_kind = 'track_trace' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT e.tenant_id FROM meta.track_trace_events e
            WHERE e.status = 'pending'
         AND e.next_attempt_at <= GREATEST(p_now, now())
         AND (e.claimed_until IS NULL OR e.claimed_until < GREATEST(p_now, now())))
       ORDER BY t.id;
  ELSIF p_kind = 'idempotency_retention' THEN
    RETURN QUERY
      SELECT t.id FROM meta.tenants t
       WHERE t.status <> 'deleted'
         AND t.id IN (
           SELECT i.tenant_id FROM meta.gateway_idempotency_records i
            WHERE i.expires_at < GREATEST(p_now, now()))
       ORDER BY t.id;
  ELSE
    RAISE EXCEPTION 'unknown due-work kind %', p_kind USING ERRCODE = '22023';
  END IF;
END
$fn$;

REVOKE ALL ON FUNCTION meta.ce_tenants_with_due_work(text, timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION meta.ce_workflow_definition_fingerprints()
RETURNS TABLE (tenant_id uuid, fingerprint text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT d.tenant_id,
         encode(sha256(convert_to(
           string_agg(d.definition_id || ':' || d.status || ':' || d.version, ',' ORDER BY d.definition_id),
           'UTF8')), 'hex')
    FROM meta.workflow_definitions d
   GROUP BY d.tenant_id
$fn$;

REVOKE ALL ON FUNCTION meta.ce_workflow_definition_fingerprints() FROM PUBLIC;
