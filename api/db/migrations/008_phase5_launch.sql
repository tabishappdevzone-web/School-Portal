-- =====================================================================
-- 008 — Phase 5 (Stabilisation & Launch): security event log, shared rate
-- limits, retention (legal holds, runs, permanent attendance totals),
-- operational heartbeats and backup records, performance indexes.
-- =====================================================================
SET search_path = portal, public;

-- Security events (NFR-SEC-08, 12.3 abnormal authentication, SRS 13 "record security event").
-- Platform-level table: read only through tenant-filtered or platform endpoints.
CREATE TABLE security_event (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid REFERENCES tenant(id),
  kind        text NOT NULL,                 -- auth_failed | lockout | rate_limited | forbidden | malware | webhook_rejected | cross_tenant | mfa_failed
  severity    text NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warning','critical')),
  user_id     uuid,
  ip          inet,
  request_id  text,
  detail      jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX security_event_recent ON security_event (tenant_id, at DESC);
CREATE INDEX security_event_kind ON security_event (kind, at DESC);

-- Shared rate-limit buckets so limits hold across API instances (NFR-ARCH-03, NFR-SEC-07)
CREATE UNLOGGED TABLE rate_limit_bucket (
  key       text PRIMARY KEY,
  reset_at  timestamptz NOT NULL,
  count     integer NOT NULL
);

-- Retention (SRS 8.5, OD-13): legal holds stop deletion; every run is logged
-- legal_hold exists in the baseline (entity + entity_id); extend it for whole-category holds
ALTER TABLE legal_hold
  ADD COLUMN category    text NOT NULL DEFAULT 'all',   -- retention category code, e.g. chat_messages; 'all' = every category
  ADD COLUMN released_by uuid REFERENCES app_user(id),
  ALTER COLUMN entity DROP NOT NULL,
  ALTER COLUMN entity_id DROP NOT NULL;
CREATE INDEX legal_hold_active ON legal_hold (tenant_id, category) WHERE released_at IS NULL;

CREATE TABLE retention_run (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  dry_run     boolean NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  summary     jsonb NOT NULL DEFAULT '{}',
  actor_id    uuid REFERENCES app_user(id)
);

-- Yearly attendance totals kept permanently after detail records are deleted (8.5)
CREATE TABLE attendance_yearly_total (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  student_id  uuid NOT NULL REFERENCES student(id),
  session_id  uuid NOT NULL REFERENCES academic_session(id),
  present     integer NOT NULL, absent integer NOT NULL, late integer NOT NULL, leave integer NOT NULL, days integer NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, session_id)
);

-- Operations (NFR-OBS-01, 12.3): component heartbeats and backup records (platform-level)
CREATE TABLE ops_heartbeat (
  component   text PRIMARY KEY,              -- scheduler@host | worker@host
  last_seen   timestamptz NOT NULL DEFAULT now(),
  info        jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE backup_run (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('backup','restore_test')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','failed')),
  size_bytes  bigint,
  location    text,
  checksum    text,
  detail      jsonb NOT NULL DEFAULT '{}'
);

-- RLS for tenant-owned new tables
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['retention_run','attendance_yearly_total']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- Performance indexes for the hot paths in the capacity model (10.1):
-- result day, fee due date, morning attendance, notification dispatch.
-- ---------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS enrolment_section_active ON enrolment (section_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS enrolment_student_active ON enrolment (student_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS attendance_record_date ON attendance_record (on_date, enrolment_id);
CREATE INDEX IF NOT EXISTS result_enrolment ON result (enrolment_id, exam_id) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS result_hold_open ON result_hold (result_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS invoice_item_invoice ON invoice_item (invoice_id);
CREATE INDEX IF NOT EXISTS payment_allocation_item ON payment_allocation (invoice_item_id);
CREATE INDEX IF NOT EXISTS payment_allocation_tx ON payment_allocation (transaction_id);
CREATE INDEX IF NOT EXISTS payment_tx_intent ON payment_transaction USING gin (intent jsonb_path_ops) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS receipt_tx ON receipt (transaction_id);
CREATE INDEX IF NOT EXISTS student_guardian_guardian ON student_guardian (guardian_id) WHERE access_status = 'active';
CREATE INDEX IF NOT EXISTS student_guardian_student ON student_guardian (student_id) WHERE access_status = 'active';
CREATE INDEX IF NOT EXISTS marks_entry_subject ON marks_entry (exam_subject_id, enrolment_id);
CREATE INDEX IF NOT EXISTS diary_entry_section_date ON diary_entry (section_id, entry_date) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS notification_attempt_job ON notification_attempt (job_id);
CREATE INDEX IF NOT EXISTS messaging_consent_guardian ON messaging_consent (guardian_id, channel, recorded_at DESC);
CREATE INDEX IF NOT EXISTS teacher_assignment_staff ON teacher_assignment (staff_id, section_id);
CREATE INDEX IF NOT EXISTS lecture_participant_user ON lecture_participant (user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA portal TO portal_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA portal TO portal_app;
REVOKE UPDATE, DELETE ON audit_log, audit_log_default, audit_log_2026_12, audit_log_2027_01 FROM portal_app;
REVOKE DELETE ON payment_transaction, payment_allocation, receipt, refund, fee_adjustment FROM portal_app;
REVOKE DELETE ON progress_report_version, lecture_event FROM portal_app;
REVOKE UPDATE ON security_event FROM portal_app;   -- deleted only by the 1-year retention job

-- Phase 5 permissions
INSERT INTO permission (code, description) VALUES
  ('retention.manage', 'View the retention schedule, run retention, set and release legal holds, export a student''s data'),
  ('security.view',    'View security events for the school'),
  ('platform.ops',     'Platform operations: health, metrics, backups, security events across schools');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('school_admin','retention.manage','school'), ('school_admin','security.view','school'),
  ('principal','security.view','school'),
  ('super_admin','platform.ops','platform')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;

-- Platform-wide operational counters for monitoring (12.3). Runs as the migration
-- owner so it can count across schools under row-level security; it returns only
-- aggregate numbers per school, never school data.
CREATE FUNCTION ops_stats() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = portal, public AS $$
  SELECT jsonb_build_object(
    'tenants', COALESCE((SELECT jsonb_agg(x ORDER BY x->>'code') FROM (
      SELECT jsonb_build_object(
        'tenantId', t.id, 'code', t.code, 'name', t.name, 'status', t.status,
        'students', (SELECT count(*) FROM enrolment e WHERE e.tenant_id = t.id AND e.status = 'active'),
        'users', (SELECT count(*) FROM app_user u WHERE u.tenant_id = t.id AND u.status = 'active'),
        'notificationBacklog', (SELECT count(*) FROM notification_job j WHERE j.tenant_id = t.id AND j.status IN ('queued','held_quiet_hours') AND j.scheduled_at < now() - interval '10 minutes'),
        'notificationsFailed1h', (SELECT count(*) FROM notification_attempt a WHERE a.tenant_id = t.id AND a.status = 'failed' AND a.submitted_at > now() - interval '1 hour'),
        'pendingPayments30m', (SELECT count(*) FROM payment_transaction p WHERE p.tenant_id = t.id AND p.status = 'pending' AND p.created_at < now() - interval '30 minutes'),
        'webhookErrors1h', (SELECT count(*) FROM provider_webhook_event w WHERE w.tenant_id = t.id AND w.process_error IS NOT NULL AND w.received_at > now() - interval '1 hour'),
        'authFailed15m', (SELECT count(*) FROM security_event s WHERE s.tenant_id = t.id AND s.kind IN ('auth_failed','mfa_failed','lockout') AND s.at > now() - interval '15 minutes'),
        'storageBytes', (SELECT COALESCE(sum(size_bytes), 0) FROM stored_file f WHERE f.tenant_id = t.id)
      ) AS x FROM tenant t WHERE t.code <> 'platform') q), '[]'::jsonb),
    'webhookRejected1h', (SELECT count(*) FROM security_event s WHERE s.kind = 'webhook_rejected' AND s.at > now() - interval '1 hour'),
    'dbSizeBytes', pg_database_size(current_database())
  );
$$;
REVOKE ALL ON FUNCTION ops_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_stats() TO portal_app;

-- Retention (8.5) deletes expired lecture events and teacher work report versions;
-- ordinary application code still never deletes them.
GRANT DELETE ON lecture_event, progress_report_version TO portal_app;

-- Data migration: opening balances carried over from the previous system keep their description
ALTER TABLE invoice_item ADD COLUMN description text CHECK (length(description) <= 120);
