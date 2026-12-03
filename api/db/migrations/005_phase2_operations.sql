-- =====================================================================
-- 005 — Phase 2 (Academic Operations): supporting objects and permissions.
-- Tables for timetable, attendance, leave, diary, homework, planners,
-- substitutions, notices, popups, meetings, appointments and messaging
-- already exist in 001 (SRS schema.sql). This migration adds:
--   * scheduler run log (10:00 absence job, 15:00 diary check, reminders)
--   * in-app read state for notifications, notice attachments, calendar events
--   * meeting change history, homework attachments, complaint history
--   * Phase 2 permissions and their grants to the built-in roles
-- =====================================================================
SET search_path = portal, public;

-- Each scheduled job runs once per tenant per day (or per key).
CREATE TABLE job_run (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  job           text NOT NULL,                       -- absence_alerts, diary_check, unmarked_attendance, ...
  run_key       text NOT NULL,                       -- usually the local date, e.g. 2026-12-02
  ran_at        timestamptz NOT NULL DEFAULT now(),
  summary       jsonb,
  PRIMARY KEY (tenant_id, job, run_key)
);

-- In-app notification history (FR-POP-05, FR-NOT-04)
ALTER TABLE notification_job
  ADD COLUMN title      text,
  ADD COLUMN body       text,
  ADD COLUMN link       text,
  ADD COLUMN read_at    timestamptz;
CREATE INDEX notification_inbox ON notification_job (recipient_user_id, created_at DESC) WHERE recipient_user_id IS NOT NULL;
-- The baseline unique key treats NULL guardian ids as distinct; in-app jobs dedupe per user instead.
CREATE UNIQUE INDEX notification_user_dedupe ON notification_job (tenant_id, event_code, dedupe_key, recipient_user_id)
  WHERE recipient_user_id IS NOT NULL AND recipient_guardian_id IS NULL;

ALTER TABLE notice
  ADD COLUMN attachment_id uuid REFERENCES stored_file(id),
  ADD COLUMN category      text NOT NULL DEFAULT 'general' CHECK (category IN ('general','holiday','event','exam','urgent')),
  ADD COLUMN cancelled_reason text;
CREATE INDEX notice_board ON notice (tenant_id, status, publish_at DESC);

-- School calendar events (FR-NOT-05): events, PTMs and exam dates
CREATE TABLE calendar_event (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  campus_id     uuid REFERENCES campus(id),
  title         text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  kind          text NOT NULL DEFAULT 'event' CHECK (kind IN ('event','ptm','exam','other')),
  starts_on     date NOT NULL,
  ends_on       date NOT NULL,
  details       text CHECK (length(details) <= 1000),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);

-- Meetings: keep the previous time so guardians see "time changed" (Appendix E.14)
ALTER TABLE meeting_invitation
  ADD COLUMN previous_starts_at timestamptz,
  ADD COLUMN cancel_reason      text,
  ADD COLUMN section_id         uuid REFERENCES section(id);

-- Homework attachments are diary attachments; homework rows also get a publish time
ALTER TABLE homework
  ADD COLUMN publish_at timestamptz,
  ADD COLUMN status     text NOT NULL DEFAULT 'published' CHECK (status IN ('draft','scheduled','published','withdrawn'));

-- Complaint ticket history (FR-COM-06)
CREATE TABLE complaint_event (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  ticket_id     uuid NOT NULL REFERENCES complaint_ticket(id) ON DELETE CASCADE,
  action        text NOT NULL,
  note          text CHECK (length(note) <= 1000),
  actor_id      uuid NOT NULL REFERENCES app_user(id),
  at            timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE complaint_ticket
  ADD COLUMN student_id uuid REFERENCES student(id),
  ADD COLUMN subject    text,
  ADD COLUMN due_by     timestamptz,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE conversation
  ADD COLUMN subject         text,
  ADD COLUMN last_message_at timestamptz;
ALTER TABLE conversation_participant
  ADD COLUMN last_read_at timestamptz;

-- Appointment slot lookups
CREATE INDEX appointment_slot_host_time ON appointment_slot (host_user_id, lower(during));

-- RLS for the new tenant-scoped tables
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['job_run','calendar_event','complaint_event']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id IS NULL OR tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA portal TO portal_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA portal TO portal_app;
REVOKE UPDATE, DELETE ON audit_log, audit_log_default, audit_log_2026_12, audit_log_2027_01 FROM portal_app;

-- ---------------------------------------------------------------------
-- Phase 2 permissions (SRS 4.2 matrix rows: timetable, attendance,
-- homework, notices, messages, daily diary, planners, substitutions,
-- meetings/appointments, popup alerts)
-- ---------------------------------------------------------------------
INSERT INTO permission (code, description) VALUES
  ('timetable.view',          'View timetables (within scope)'),
  ('timetable.manage',        'Create, edit and publish timetables and periods'),
  ('attendance.mark',         'Mark and correct student attendance (within scope)'),
  ('attendance.view',         'View student attendance and reports (within scope)'),
  ('attendance.approve',      'Approve late attendance corrections'),
  ('staff_attendance.manage', 'Mark staff attendance and view staff attendance reports'),
  ('staff_attendance.self',   'Check in / check out for yourself'),
  ('leave.apply',             'Submit leave applications (for linked children, or own staff leave)'),
  ('leave.review',            'Approve or not approve leave applications (within scope)'),
  ('diary.write',             'Create diary entries and homework for assigned sections'),
  ('diary.view',              'View the daily diary and homework (within scope)'),
  ('homework.submit',         'Submit homework online'),
  ('planner.write',           'Create and submit own teaching planners'),
  ('planner.review',          'Review planners and see coverage'),
  ('substitutions.manage',    'Approve substitutions for absent teachers'),
  ('substitutions.view',      'See own substitution duties'),
  ('notices.create',          'Create and schedule notices (within scope)'),
  ('notices.view',            'Read the notice board and calendar'),
  ('announcements.manage',    'Publish urgent popup announcements and see acknowledgements'),
  ('meetings.manage',         'Invite guardians to meetings'),
  ('meetings.view',           'See and respond to meeting invitations'),
  ('appointments.manage',     'Set availability and decide appointment requests'),
  ('appointments.book',       'Book appointments with the Principal'),
  ('messages.use',            'Send and receive messages (permitted conversations)'),
  ('complaints.raise',        'Raise complaints and feedback'),
  ('complaints.manage',       'Assign and resolve complaint tickets');

WITH grants(role_code, permission_code, scope) AS (VALUES
  -- School Admin
  ('school_admin','timetable.view','school'), ('school_admin','timetable.manage','school'),
  ('school_admin','attendance.mark','school'), ('school_admin','attendance.view','school'), ('school_admin','attendance.approve','school'),
  ('school_admin','staff_attendance.manage','school'), ('school_admin','leave.review','school'),
  ('school_admin','diary.view','school'), ('school_admin','planner.review','school'),
  ('school_admin','substitutions.manage','school'), ('school_admin','notices.create','school'), ('school_admin','notices.view','school'),
  ('school_admin','announcements.manage','school'), ('school_admin','meetings.manage','school'), ('school_admin','meetings.view','school'),
  ('school_admin','appointments.manage','school'), ('school_admin','messages.use','school'), ('school_admin','complaints.manage','school'),
  -- Principal
  ('principal','timetable.view','school'), ('principal','attendance.view','school'), ('principal','attendance.approve','school'),
  ('principal','staff_attendance.manage','school'), ('principal','leave.review','school'), ('principal','diary.view','school'),
  ('principal','planner.review','school'), ('principal','substitutions.manage','school'),
  ('principal','notices.create','school'), ('principal','notices.view','school'), ('principal','announcements.manage','school'),
  ('principal','meetings.manage','school'), ('principal','meetings.view','school'), ('principal','appointments.manage','school'),
  ('principal','messages.use','school'), ('principal','complaints.manage','school'),
  -- Teacher (assigned classes)
  ('teacher','timetable.view','assigned'), ('teacher','attendance.mark','assigned'), ('teacher','attendance.view','assigned'),
  ('teacher','staff_attendance.self','own'), ('teacher','leave.apply','own'), ('teacher','leave.review','assigned'),
  ('teacher','diary.write','assigned'), ('teacher','diary.view','assigned'), ('teacher','planner.write','own'),
  ('teacher','substitutions.view','own'), ('teacher','notices.create','assigned'), ('teacher','notices.view','assigned'),
  ('teacher','meetings.manage','assigned'), ('teacher','meetings.view','assigned'), ('teacher','messages.use','assigned'),
  -- Accountant
  ('accountant','notices.view','school'), ('accountant','messages.use','school'), ('accountant','staff_attendance.self','own'),
  -- Student
  ('student','timetable.view','own'), ('student','attendance.view','own'), ('student','diary.view','own'),
  ('student','homework.submit','own'), ('student','notices.view','own'),
  -- Parent
  ('parent','timetable.view','linked'), ('parent','attendance.view','linked'), ('parent','leave.apply','linked'),
  ('parent','diary.view','linked'), ('parent','notices.view','linked'), ('parent','meetings.view','linked'),
  ('parent','appointments.book','linked'), ('parent','messages.use','linked'), ('parent','complaints.raise','linked'),
  -- Supporting roles
  ('receptionist','notices.view','school'), ('receptionist','messages.use','school'), ('receptionist','staff_attendance.self','own'),
  ('librarian','notices.view','school'), ('librarian','staff_attendance.self','own'),
  ('transport_manager','notices.view','school'), ('transport_manager','staff_attendance.self','own')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
