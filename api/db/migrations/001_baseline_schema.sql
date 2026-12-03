-- =====================================================================
-- School Portal — Baseline Physical Schema (PostgreSQL 16+)
-- Companion to SRS Version 2.4, Appendix C.  Generated 02-12-2026.
-- Conventions: tenant_id on every school-owned table + row-level security;
-- UUID primary keys (application issues UUIDv7; DB default is a fallback);
-- money numeric(12,2); timestamps timestamptz (UTC); Restricted fields bytea
-- (application-level encryption); audit_log append-only and partitioned.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE SCHEMA IF NOT EXISTS portal;
SET search_path = portal, public;

-- ---------------------------------------------------------------------
-- 1. Tenancy, identity and access
-- ---------------------------------------------------------------------
CREATE TABLE tenant (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9-]{3,32}$'),
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  timezone      text NOT NULL DEFAULT 'Asia/Karachi',
  currency      char(3) NOT NULL DEFAULT 'PKR',
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE campus (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  name          text NOT NULL,
  address       text,
  latitude      numeric(9,6),
  longitude     numeric(9,6),
  geofence_m    integer CHECK (geofence_m BETWEEN 50 AND 5000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  archived_at   timestamptz,
  UNIQUE (tenant_id, name)
);

CREATE TABLE stored_file (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  storage_key   text NOT NULL UNIQUE,
  file_name     text NOT NULL,
  mime_type     text NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document','video/mp4','audio/mp4')),
  size_bytes    bigint NOT NULL CHECK (size_bytes > 0),
  sha256        char(64) NOT NULL,
  scan_status   text NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending','clean','infected','failed')),
  classification text NOT NULL DEFAULT 'confidential' CHECK (classification IN ('public','internal','confidential','restricted')),
  uploaded_by   uuid,
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_user (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  full_name          text NOT NULL,
  mobile             text CHECK (mobile ~ '^\+[1-9][0-9]{7,14}$'),
  email              citext,
  password_hash      text,
  mfa_secret         bytea,
  mfa_enabled        boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','suspended','deactivated')),
  preferred_language text NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en','ur')),
  failed_logins      smallint NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, mobile),
  UNIQUE (tenant_id, email),
  CHECK (mobile IS NOT NULL OR email IS NOT NULL)
);
ALTER TABLE stored_file ADD CONSTRAINT stored_file_uploader_fk FOREIGN KEY (uploaded_by) REFERENCES app_user(id);

CREATE TABLE role (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid REFERENCES tenant(id),          -- NULL = system role
  code          text NOT NULL,
  name          text NOT NULL,
  is_system     boolean NOT NULL DEFAULT false,
  UNIQUE NULLS NOT DISTINCT (tenant_id, code)
);

CREATE TABLE permission (
  code          text PRIMARY KEY,                    -- e.g. attendance.mark, results.publish
  description   text NOT NULL
);

CREATE TABLE role_permission (
  role_id         uuid NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  permission_code text NOT NULL REFERENCES permission(code),
  scope           text NOT NULL DEFAULT 'school' CHECK (scope IN ('own','linked','assigned','campus','school','platform')),
  PRIMARY KEY (role_id, permission_code)
);

CREATE TABLE user_role (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  user_id       uuid NOT NULL REFERENCES app_user(id),
  role_id       uuid NOT NULL REFERENCES role(id),
  campus_id     uuid REFERENCES campus(id),
  valid_from    date NOT NULL DEFAULT current_date,
  valid_to      date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX user_role_uq ON user_role (user_id, role_id, COALESCE(campus_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE valid_to IS NULL;

CREATE TABLE device_session (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  user_id            uuid NOT NULL REFERENCES app_user(id),
  refresh_token_hash text NOT NULL UNIQUE,
  device_label       text,
  push_token         text,
  ip_address         inet,
  created_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz
);

-- ---------------------------------------------------------------------
-- 2. Academic structure
-- ---------------------------------------------------------------------
CREATE TABLE academic_session (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  name          text NOT NULL,                       -- 2026-27
  starts_on     date NOT NULL,
  ends_on       date NOT NULL,
  is_active     boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id, name),
  CHECK (ends_on > starts_on)
);
CREATE UNIQUE INDEX one_active_session ON academic_session (tenant_id) WHERE is_active;

CREATE TABLE school_class (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  campus_id     uuid NOT NULL REFERENCES campus(id),
  name          text NOT NULL,                       -- Class 6
  sort_order    smallint NOT NULL DEFAULT 0,
  student_login_enabled boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id, campus_id, name)
);

CREATE TABLE staff (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  user_id         uuid UNIQUE REFERENCES app_user(id),
  campus_id       uuid NOT NULL REFERENCES campus(id),
  employee_no     text NOT NULL,
  full_name       text NOT NULL,
  designation     text NOT NULL,
  cnic_no         bytea,                              -- Restricted, encrypted
  cnic_hash       char(64),
  joining_date    date,
  max_periods_day smallint NOT NULL DEFAULT 7 CHECK (max_periods_day BETWEEN 1 AND 12),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','on_leave','left')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, employee_no)
);

CREATE TABLE section (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  class_id         uuid NOT NULL REFERENCES school_class(id),
  session_id       uuid NOT NULL REFERENCES academic_session(id),
  name             text NOT NULL,                    -- A
  class_teacher_id uuid REFERENCES staff(id),
  UNIQUE (class_id, session_id, name)
);

CREATE TABLE subject (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  code          text NOT NULL,
  name          text NOT NULL,
  kind          text NOT NULL DEFAULT 'theory' CHECK (kind IN ('theory','practical','activity')),
  UNIQUE (tenant_id, code)
);

CREATE TABLE teacher_assignment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  subject_id    uuid NOT NULL REFERENCES subject(id),
  staff_id      uuid NOT NULL REFERENCES staff(id),
  valid_from    date NOT NULL,
  valid_to      date,
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX teacher_assignment_current ON teacher_assignment (section_id, subject_id) WHERE valid_to IS NULL;

CREATE TABLE holiday (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  campus_id     uuid REFERENCES campus(id),
  starts_on     date NOT NULL,
  ends_on       date NOT NULL,
  title         text NOT NULL,
  CHECK (ends_on >= starts_on)
);

-- ---------------------------------------------------------------------
-- 3. People
-- ---------------------------------------------------------------------
CREATE TABLE student (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  user_id        uuid UNIQUE REFERENCES app_user(id),
  gr_no          text NOT NULL,
  full_name      text NOT NULL,
  date_of_birth  date NOT NULL,
  gender         text NOT NULL CHECK (gender IN ('male','female')),
  bform_no       bytea,                               -- Restricted, encrypted
  bform_hash     char(64),
  medical_notes  bytea,                               -- Restricted, encrypted
  photo_file_id  uuid REFERENCES stored_file(id),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn','graduated')),
  left_on        date,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, gr_no)
);

CREATE TABLE guardian (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  user_id       uuid UNIQUE REFERENCES app_user(id),
  full_name     text NOT NULL,
  mobile        text NOT NULL CHECK (mobile ~ '^\+[1-9][0-9]{7,14}$'),
  whatsapp_no   text CHECK (whatsapp_no ~ '^\+[1-9][0-9]{7,14}$'),
  email         citext,
  cnic_no       bytea,                                -- Restricted, encrypted
  cnic_hash     char(64),
  preferred_language text NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en','ur')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE student_guardian (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  student_id       uuid NOT NULL REFERENCES student(id),
  guardian_id      uuid NOT NULL REFERENCES guardian(id),
  relationship     text NOT NULL CHECK (relationship IN ('father','mother','guardian','other')),
  contact_priority smallint NOT NULL DEFAULT 1 CHECK (contact_priority BETWEEN 1 AND 5),
  receives_alerts  boolean NOT NULL DEFAULT true,
  access_status    text NOT NULL DEFAULT 'active' CHECK (access_status IN ('active','revoked')),
  PRIMARY KEY (student_id, guardian_id)
);

-- WhatsApp / SMS consent with full history (FR-ADM-12, 7.5)
CREATE TABLE messaging_consent (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  guardian_id    uuid NOT NULL REFERENCES guardian(id),
  channel        text NOT NULL CHECK (channel IN ('whatsapp','sms','email')),
  status         text NOT NULL CHECK (status IN ('opted_in','opted_out')),
  source         text NOT NULL CHECK (source IN ('admission_form','portal_settings','whatsapp_keyword','office','import')),
  consent_text_version text NOT NULL,
  evidence       jsonb,                               -- IP, keyword message id, staff id
  recorded_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messaging_consent_latest ON messaging_consent (guardian_id, channel, recorded_at DESC);

CREATE TABLE enrolment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  student_id    uuid NOT NULL REFERENCES student(id),
  session_id    uuid NOT NULL REFERENCES academic_session(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  roll_no       text,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','transferred','withdrawn','promoted')),
  valid_from    date NOT NULL,
  valid_to      date,
  UNIQUE (section_id, roll_no)
);
CREATE UNIQUE INDEX one_active_enrolment ON enrolment (student_id, session_id) WHERE status = 'active';

-- ---------------------------------------------------------------------
-- 4. Admissions
-- ---------------------------------------------------------------------
CREATE TABLE admission_inquiry (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  source        text NOT NULL CHECK (source IN ('walk_in','phone','web')),
  guardian_name text NOT NULL,
  mobile        text NOT NULL,
  class_wanted  text,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE admission_application (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  application_no  text NOT NULL,
  inquiry_id      uuid REFERENCES admission_inquiry(id),
  session_id      uuid NOT NULL REFERENCES academic_session(id),
  class_id        uuid NOT NULL REFERENCES school_class(id),
  form_data       jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','under_review','info_requested','test_scheduled','approved','rejected','waitlisted','withdrawn')),
  student_id      uuid REFERENCES student(id),
  idempotency_key uuid NOT NULL,
  submitted_at    timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  decided_by      uuid REFERENCES app_user(id),
  UNIQUE (tenant_id, application_no),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE application_document (
  application_id uuid NOT NULL REFERENCES admission_application(id) ON DELETE CASCADE,
  file_id        uuid NOT NULL REFERENCES stored_file(id),
  doc_type       text NOT NULL CHECK (doc_type IN ('photo','bform','birth_certificate','last_result','other')),
  PRIMARY KEY (application_id, file_id)
);

CREATE TABLE application_status_history (
  id             bigserial PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  application_id uuid NOT NULL REFERENCES admission_application(id),
  from_status    text,
  to_status      text NOT NULL,
  reason         text,
  actor_id       uuid REFERENCES app_user(id),
  changed_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 5. Timetable and substitutions
-- ---------------------------------------------------------------------
CREATE TABLE period (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  campus_id     uuid NOT NULL REFERENCES campus(id),
  day_of_week   smallint NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  period_no     smallint NOT NULL CHECK (period_no BETWEEN 0 AND 15),
  starts_at     time NOT NULL,
  ends_at       time NOT NULL,
  CHECK (ends_at > starts_at),
  UNIQUE (campus_id, day_of_week, period_no)
);

CREATE TABLE timetable_version (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  campus_id      uuid NOT NULL REFERENCES campus(id),
  session_id     uuid NOT NULL REFERENCES academic_session(id),
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  effective_from date NOT NULL,
  published_by   uuid REFERENCES app_user(id),
  published_at   timestamptz
);

CREATE TABLE timetable_entry (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  version_id    uuid NOT NULL REFERENCES timetable_version(id) ON DELETE CASCADE,
  period_id     uuid NOT NULL REFERENCES period(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  subject_id    uuid NOT NULL REFERENCES subject(id),
  staff_id      uuid NOT NULL REFERENCES staff(id),
  room          text,
  UNIQUE (version_id, period_id, section_id),      -- no section clash
  UNIQUE (version_id, period_id, staff_id)         -- no teacher clash
);
CREATE UNIQUE INDEX timetable_room_clash ON timetable_entry (version_id, period_id, room) WHERE room IS NOT NULL;

CREATE TABLE substitution (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenant(id),
  on_date               date NOT NULL,
  period_id             uuid NOT NULL REFERENCES period(id),
  section_id            uuid NOT NULL REFERENCES section(id),
  timetable_entry_id    uuid NOT NULL REFERENCES timetable_entry(id),
  absent_staff_id       uuid NOT NULL REFERENCES staff(id),
  substitute_staff_id   uuid REFERENCES staff(id),
  status                text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','approved','cancelled','uncovered','merged','free_period')),
  suggestions           jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{staff_id, rank, reason}]
  approved_by           uuid REFERENCES app_user(id),
  approved_at           timestamptz,
  cancel_reason         text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (substitute_staff_id IS NULL OR substitute_staff_id <> absent_staff_id),
  CHECK (status <> 'approved' OR substitute_staff_id IS NOT NULL)
);
CREATE UNIQUE INDEX substitution_one_per_period ON substitution (on_date, period_id, section_id) WHERE status IN ('suggested','approved','uncovered','merged','free_period');
CREATE UNIQUE INDEX substitute_not_double_booked ON substitution (on_date, period_id, substitute_staff_id) WHERE status = 'approved';

-- ---------------------------------------------------------------------
-- 6. Attendance and leave
-- ---------------------------------------------------------------------
CREATE TABLE attendance_record (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  enrolment_id  uuid NOT NULL REFERENCES enrolment(id),
  on_date       date NOT NULL,
  status        text NOT NULL CHECK (status IN ('present','absent','late','leave','half_day')),
  remark        text CHECK (length(remark) <= 120),
  version       integer NOT NULL DEFAULT 1,
  source        text NOT NULL DEFAULT 'web' CHECK (source IN ('web','app','offline_sync','leave_auto','import')),
  marked_by     uuid NOT NULL REFERENCES app_user(id),
  marked_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (enrolment_id, on_date)
);
CREATE INDEX attendance_daily ON attendance_record (tenant_id, on_date, status);

CREATE TABLE attendance_correction (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  attendance_id  uuid NOT NULL REFERENCES attendance_record(id),
  old_status     text NOT NULL,
  new_status     text NOT NULL,
  reason         text NOT NULL,
  requested_by   uuid NOT NULL REFERENCES app_user(id),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by     uuid REFERENCES app_user(id),
  decided_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff_attendance (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  staff_id      uuid NOT NULL REFERENCES staff(id),
  on_date       date NOT NULL,
  status        text NOT NULL CHECK (status IN ('present','absent','late','leave','half_day')),
  check_in_at   timestamptz,
  check_out_at  timestamptz,
  source        text NOT NULL CHECK (source IN ('admin','self_checkin','biometric','leave_auto')),
  geo_lat       numeric(9,6),
  geo_lng       numeric(9,6),
  outside_geofence boolean NOT NULL DEFAULT false,
  version       integer NOT NULL DEFAULT 1,
  marked_by     uuid REFERENCES app_user(id),
  marked_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (staff_id, on_date),
  CHECK (check_out_at IS NULL OR check_in_at IS NULL OR check_out_at >= check_in_at)
);

CREATE TABLE leave_application (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  applicant_type text NOT NULL CHECK (applicant_type IN ('student','staff')),
  student_id     uuid REFERENCES student(id),
  staff_id       uuid REFERENCES staff(id),
  submitted_by   uuid NOT NULL REFERENCES app_user(id),
  from_date      date NOT NULL,
  to_date        date NOT NULL,
  leave_type     text NOT NULL CHECK (leave_type IN ('sick','family','other')),
  reason         text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  attachment_id  uuid REFERENCES stored_file(id),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','not_approved','cancelled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (to_date >= from_date),
  CHECK ((applicant_type = 'student' AND student_id IS NOT NULL AND staff_id IS NULL)
      OR (applicant_type = 'staff' AND staff_id IS NOT NULL AND student_id IS NULL)),
  -- no overlapping live applications for the same person
  EXCLUDE USING gist (student_id WITH =, daterange(from_date, to_date, '[]') WITH &&)
    WHERE (student_id IS NOT NULL AND status IN ('pending','approved')),
  EXCLUDE USING gist (staff_id WITH =, daterange(from_date, to_date, '[]') WITH &&)
    WHERE (staff_id IS NOT NULL AND status IN ('pending','approved'))
);

CREATE TABLE leave_decision (                          -- full approval history
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  leave_id       uuid NOT NULL REFERENCES leave_application(id),
  decision       text NOT NULL CHECK (decision IN ('approved','not_approved','cancelled','reopened')),
  remark         text CHECK (length(remark) <= 300),
  decided_by     uuid NOT NULL REFERENCES app_user(id),
  decided_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 7. Homework, daily diary, planners
-- ---------------------------------------------------------------------
CREATE TABLE homework (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  subject_id    uuid NOT NULL REFERENCES subject(id),
  created_by    uuid NOT NULL REFERENCES staff(id),
  title         text NOT NULL,
  details       text,
  due_on        date,
  allow_submission boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE homework_submission (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  homework_id   uuid NOT NULL REFERENCES homework(id),
  enrolment_id  uuid NOT NULL REFERENCES enrolment(id),
  body          text,
  file_id       uuid REFERENCES stored_file(id),
  version       integer NOT NULL DEFAULT 1,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  checked       boolean NOT NULL DEFAULT false,
  grade         text,
  feedback      text,
  UNIQUE (homework_id, enrolment_id, version)
);

CREATE TABLE diary_entry (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  subject_id    uuid REFERENCES subject(id),
  entry_date    date NOT NULL,
  entry_type    text NOT NULL CHECK (entry_type IN ('homework','classwork','activity','instruction','reminder')),
  title         text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  details       text CHECK (length(details) <= 2000),
  homework_id   uuid UNIQUE REFERENCES homework(id),
  planner_item_id uuid,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','published','withdrawn')),
  publish_at    timestamptz,
  created_by    uuid NOT NULL REFERENCES staff(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (entry_type <> 'homework' OR homework_id IS NOT NULL OR status = 'draft')
);
CREATE INDEX diary_by_section_date ON diary_entry (section_id, entry_date) WHERE status = 'published';

CREATE TABLE diary_attachment (
  diary_entry_id uuid NOT NULL REFERENCES diary_entry(id) ON DELETE CASCADE,
  file_id        uuid NOT NULL REFERENCES stored_file(id),
  PRIMARY KEY (diary_entry_id, file_id)
);

CREATE TABLE diary_seen (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  entry_date    date NOT NULL,
  guardian_id   uuid NOT NULL REFERENCES guardian(id),
  student_id    uuid NOT NULL REFERENCES student(id),
  seen_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, guardian_id, entry_date)
);

CREATE TABLE planner (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  staff_id      uuid NOT NULL REFERENCES staff(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  subject_id    uuid NOT NULL REFERENCES subject(id),
  period_type   text NOT NULL CHECK (period_type IN ('daily','weekly','monthly')),
  start_date    date NOT NULL,
  end_date      date NOT NULL,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','reviewed','returned')),
  version       integer NOT NULL DEFAULT 1,
  copied_from   uuid REFERENCES planner(id),
  submitted_at  timestamptz,
  review_comment text,
  reviewed_by   uuid REFERENCES app_user(id),
  reviewed_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  UNIQUE (staff_id, section_id, subject_id, period_type, start_date)
);

CREATE TABLE planner_item (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  planner_id    uuid NOT NULL REFERENCES planner(id) ON DELETE CASCADE,
  planned_date  date,
  topic         text NOT NULL,
  objectives    text,
  activities    text,
  resources     text,
  assessment    text,
  homework      text,
  coverage      text NOT NULL DEFAULT 'planned' CHECK (coverage IN ('planned','done','partly','not_done')),
  coverage_note text,
  sort_order    smallint NOT NULL DEFAULT 0
);
ALTER TABLE diary_entry ADD CONSTRAINT diary_planner_item_fk FOREIGN KEY (planner_item_id) REFERENCES planner_item(id);

CREATE TABLE planner_revision (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  planner_id    uuid NOT NULL REFERENCES planner(id),
  version       integer NOT NULL,
  snapshot      jsonb NOT NULL,
  changed_by    uuid NOT NULL REFERENCES app_user(id),
  changed_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (planner_id, version)
);

-- ---------------------------------------------------------------------
-- 8. Examinations, results, progress reports
-- ---------------------------------------------------------------------
CREATE TABLE grading_band (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  grade         text NOT NULL,
  min_percent   numeric(5,2) NOT NULL,
  max_percent   numeric(5,2) NOT NULL,
  is_pass       boolean NOT NULL,
  CHECK (min_percent >= 0 AND max_percent <= 100 AND max_percent >= min_percent),
  EXCLUDE USING gist (tenant_id WITH =, numrange(min_percent, max_percent, '[]') WITH &&)
);

CREATE TABLE exam (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  session_id    uuid NOT NULL REFERENCES academic_session(id),
  name          text NOT NULL,
  exam_type     text NOT NULL CHECK (exam_type IN ('monthly','mid_term','final','other')),
  weightage     numeric(5,2) NOT NULL DEFAULT 100 CHECK (weightage BETWEEN 0 AND 100),
  status        text NOT NULL DEFAULT 'setup' CHECK (status IN ('setup','marks_entry','review','published')),
  UNIQUE (session_id, name)
);

CREATE TABLE exam_subject (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  exam_id       uuid NOT NULL REFERENCES exam(id),
  section_id    uuid NOT NULL REFERENCES section(id),
  subject_id    uuid NOT NULL REFERENCES subject(id),
  max_marks     numeric(6,2) NOT NULL CHECK (max_marks > 0),
  pass_marks    numeric(6,2) NOT NULL,
  exam_date     date,
  CHECK (pass_marks <= max_marks),
  UNIQUE (exam_id, section_id, subject_id)
);

CREATE TABLE marks_entry (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  exam_subject_id uuid NOT NULL REFERENCES exam_subject(id),
  enrolment_id    uuid NOT NULL REFERENCES enrolment(id),
  obtained        numeric(6,2) CHECK (obtained >= 0),
  attendance      text NOT NULL DEFAULT 'present' CHECK (attendance IN ('present','absent','exempt')),
  state           text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','submitted','locked')),
  entered_by      uuid NOT NULL REFERENCES app_user(id),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (exam_subject_id, enrolment_id),
  CHECK (attendance = 'present' OR obtained IS NULL OR obtained = 0)
);

CREATE TABLE result (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  exam_id       uuid NOT NULL REFERENCES exam(id),
  enrolment_id  uuid NOT NULL REFERENCES enrolment(id),
  version       integer NOT NULL DEFAULT 1,
  total         numeric(8,2) NOT NULL,
  max_total     numeric(8,2) NOT NULL,
  percentage    numeric(5,2) NOT NULL,
  grade         text NOT NULL,
  position      integer,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','published','superseded')),
  correction_reason text,
  report_card_file_id uuid REFERENCES stored_file(id),
  published_at  timestamptz,
  UNIQUE (exam_id, enrolment_id, version),
  CHECK (version = 1 OR correction_reason IS NOT NULL)
);
CREATE UNIQUE INDEX one_live_result ON result (exam_id, enrolment_id) WHERE status IN ('draft','approved','published');

CREATE TABLE progress_report (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  report_type   text NOT NULL CHECK (report_type IN ('student','teacher_work')),
  enrolment_id  uuid REFERENCES enrolment(id),
  staff_id      uuid REFERENCES staff(id),
  author_staff_id uuid NOT NULL REFERENCES staff(id),
  period_label  text NOT NULL,                        -- 2026-27 Term 1 | 2026-11
  template_code text NOT NULL,
  current_version integer NOT NULL DEFAULT 1,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','returned','approved')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((report_type = 'student' AND enrolment_id IS NOT NULL AND staff_id IS NULL)
      OR (report_type = 'teacher_work' AND staff_id IS NOT NULL AND enrolment_id IS NULL))
);
CREATE UNIQUE INDEX progress_report_student_uq ON progress_report (enrolment_id, period_label) WHERE report_type = 'student';
CREATE UNIQUE INDEX progress_report_teacher_uq ON progress_report (staff_id, period_label) WHERE report_type = 'teacher_work';

CREATE TABLE progress_report_version (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  report_id       uuid NOT NULL REFERENCES progress_report(id),
  version         integer NOT NULL,
  content         jsonb NOT NULL,
  review_action   text CHECK (review_action IN ('approved','returned')),
  review_comment  text,
  reviewed_by     uuid REFERENCES app_user(id),
  reviewed_at     timestamptz,
  correction_reason text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (report_id, version)
);

-- ---------------------------------------------------------------------
-- 9. Fees, payments, result hold
-- ---------------------------------------------------------------------
CREATE TABLE fee_head (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  code          text NOT NULL,
  name          text NOT NULL,
  counts_for_hold boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, code)
);

CREATE TABLE fee_structure_item (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  session_id    uuid NOT NULL REFERENCES academic_session(id),
  class_id      uuid NOT NULL REFERENCES school_class(id),
  fee_head_id   uuid NOT NULL REFERENCES fee_head(id),
  amount        numeric(12,2) NOT NULL CHECK (amount >= 0),
  frequency     text NOT NULL CHECK (frequency IN ('monthly','quarterly','annual','once')),
  UNIQUE (session_id, class_id, fee_head_id)
);

CREATE TABLE invoice (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  voucher_no    text NOT NULL,
  enrolment_id  uuid NOT NULL REFERENCES enrolment(id),
  period_label  text NOT NULL,                        -- 2026-11
  issue_date    date NOT NULL,
  due_date      date NOT NULL,
  fine_amount   numeric(12,2) NOT NULL DEFAULT 0 CHECK (fine_amount >= 0),
  status        text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','partially_paid','paid','overdue','cancelled','refunded')),
  offline_ref   text,                                 -- bank / 1Bill reference
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, voucher_no),
  UNIQUE (enrolment_id, period_label),
  CHECK (due_date >= issue_date)
);
CREATE INDEX invoice_reminders ON invoice (tenant_id, status, due_date);

CREATE TABLE invoice_item (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  invoice_id    uuid NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  fee_head_id   uuid NOT NULL REFERENCES fee_head(id),
  amount        numeric(12,2) NOT NULL CHECK (amount >= 0),
  discount      numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  CHECK (discount <= amount)
);

CREATE TABLE payment_transaction (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  provider       text NOT NULL CHECK (provider IN ('local_gateway','stripe','offline')),
  provider_name  text,                                -- e.g. payfast, safepay
  provider_ref   text NOT NULL,
  payer_guardian_id uuid REFERENCES guardian(id),
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  currency       char(3) NOT NULL DEFAULT 'PKR',
  method         text CHECK (method IN ('card','jazzcash','easypaisa','bank_account','raast','cash','bank_challan','other')),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','reversed')),
  idempotency_key uuid NOT NULL,
  confirmed_at   timestamptz,
  recorded_by    uuid REFERENCES app_user(id),        -- offline payments
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE payment_allocation (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  transaction_id  uuid NOT NULL REFERENCES payment_transaction(id),
  invoice_item_id uuid NOT NULL REFERENCES invoice_item(id),
  amount          numeric(12,2) NOT NULL CHECK (amount > 0),
  UNIQUE (transaction_id, invoice_item_id)
);

CREATE TABLE receipt (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  receipt_no     text NOT NULL,
  transaction_id uuid NOT NULL REFERENCES payment_transaction(id),
  enrolment_id   uuid NOT NULL REFERENCES enrolment(id),
  amount         numeric(12,2) NOT NULL,
  file_id        uuid REFERENCES stored_file(id),
  issued_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, receipt_no),
  UNIQUE (transaction_id, enrolment_id)               -- one receipt per child per payment
);

CREATE TABLE refund (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  transaction_id uuid NOT NULL REFERENCES payment_transaction(id),
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  reason         text NOT NULL,
  approved_by    uuid NOT NULL REFERENCES app_user(id),
  status         text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','processed','failed')),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE result_hold (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  result_id         uuid NOT NULL REFERENCES result(id),
  reason_invoice_id uuid NOT NULL REFERENCES invoice(id),
  amount_due        numeric(12,2) NOT NULL,
  held_at           timestamptz NOT NULL DEFAULT now(),
  released_at       timestamptz,
  release_type      text CHECK (release_type IN ('payment','dispute_confirmed','override')),
  released_by       uuid REFERENCES app_user(id),
  override_reason   text,
  CHECK (release_type <> 'override' OR override_reason IS NOT NULL)
);
CREATE UNIQUE INDEX one_active_hold ON result_hold (result_id) WHERE released_at IS NULL;

CREATE TABLE payment_dispute (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  ticket_no       text NOT NULL,
  invoice_id      uuid NOT NULL REFERENCES invoice(id),
  result_hold_id  uuid REFERENCES result_hold(id),
  guardian_id     uuid NOT NULL REFERENCES guardian(id),
  paid_on         date NOT NULL,
  method          text NOT NULL,
  transaction_ref text,
  evidence_file_id uuid NOT NULL REFERENCES stored_file(id),
  note            text CHECK (length(note) <= 300),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_review','resolved_paid','resolved_not_found')),
  reply           text,
  resolved_by     uuid REFERENCES app_user(id),
  due_by          timestamptz NOT NULL,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, ticket_no),
  CHECK (paid_on <= created_at::date)
);

-- ---------------------------------------------------------------------
-- 10. Notices, popups, messages, complaints
-- ---------------------------------------------------------------------
CREATE TABLE notice (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  title         text NOT NULL,
  body          text NOT NULL,
  audience      jsonb NOT NULL,                       -- {roles:[], class_ids:[], section_ids:[], user_ids:[]}
  publish_at    timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','published','cancelled','archived')),
  version       integer NOT NULL DEFAULT 1,
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notice_read (
  notice_id     uuid NOT NULL REFERENCES notice(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES app_user(id),
  read_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notice_id, user_id)
);

CREATE TABLE announcement (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  title         text NOT NULL CHECK (length(title) BETWEEN 3 AND 80),
  message       text NOT NULL CHECK (length(message) <= 1000),
  link_url      text,
  attachment_id uuid REFERENCES stored_file(id),
  priority      text NOT NULL CHECK (priority IN ('urgent','important')),
  audience      jsonb NOT NULL,                       -- {roles:['parent','student','teacher'], class_ids:[], section_ids:[]}
  recipient_count integer,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('draft','scheduled','active','expired','withdrawn')),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE TABLE announcement_recipient (               -- resolved audience + acknowledgement history
  announcement_id uuid NOT NULL REFERENCES announcement(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user(id),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  first_shown_at  timestamptz,
  times_shown     integer NOT NULL DEFAULT 0,
  acknowledged_at timestamptz,
  reminded_at     timestamptz,
  PRIMARY KEY (announcement_id, user_id)
);
CREATE INDEX announcement_pending ON announcement_recipient (user_id) WHERE acknowledged_at IS NULL;

CREATE TABLE conversation (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  student_id    uuid REFERENCES student(id),
  kind          text NOT NULL CHECK (kind IN ('guardian_teacher','guardian_office','student_teacher')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversation_participant (
  conversation_id uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES app_user(id),
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE message (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  conversation_id uuid NOT NULL REFERENCES conversation(id),
  sender_id       uuid NOT NULL REFERENCES app_user(id),
  body            text CHECK (length(body) <= 4000),
  file_id         uuid REFERENCES stored_file(id),
  sent_at         timestamptz NOT NULL DEFAULT now(),
  read_at         timestamptz,
  CHECK (body IS NOT NULL OR file_id IS NOT NULL)
);

CREATE TABLE complaint_ticket (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  ticket_no     text NOT NULL,
  raised_by     uuid NOT NULL REFERENCES app_user(id),
  category      text NOT NULL,
  priority      text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','assigned','resolved','closed')),
  assigned_to   uuid REFERENCES app_user(id),
  description   text NOT NULL,
  resolution    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, ticket_no)
);

-- ---------------------------------------------------------------------
-- 11. Online lectures
-- ---------------------------------------------------------------------
CREATE TABLE online_lecture (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  section_id       uuid NOT NULL REFERENCES section(id),
  subject_id       uuid NOT NULL REFERENCES subject(id),
  host_staff_id    uuid NOT NULL REFERENCES staff(id),
  title            text NOT NULL,
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  recurrence_rule  text,                               -- RFC 5545 RRULE
  provider         text NOT NULL,                      -- bigbluebutton | jaas | zoom_video_sdk
  provider_room_id text,
  record           boolean NOT NULL DEFAULT false,
  status           text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','live','completed','cancelled','not_held')),
  actual_start_at  timestamptz,
  actual_end_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  EXCLUDE USING gist (host_staff_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (status IN ('scheduled','live'))
);

CREATE TABLE lecture_participant (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  lecture_id    uuid NOT NULL REFERENCES online_lecture(id),
  user_id       uuid NOT NULL REFERENCES app_user(id),
  role          text NOT NULL CHECK (role IN ('host','student','observer')),
  join_token_hash text,                                -- single-use token
  token_used_at timestamptz,
  joined_at     timestamptz,
  left_at       timestamptz,
  seconds_present integer NOT NULL DEFAULT 0,
  attendance    text CHECK (attendance IN ('present','partial','absent')),
  adjusted_by   uuid REFERENCES app_user(id),
  UNIQUE (lecture_id, user_id)
);

CREATE TABLE lecture_recording (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  lecture_id    uuid NOT NULL REFERENCES online_lecture(id),
  provider_recording_id text NOT NULL,
  file_id       uuid REFERENCES stored_file(id),
  duration_sec  integer,
  available_from timestamptz,
  expires_at    timestamptz NOT NULL,
  deleted_at    timestamptz,
  UNIQUE (lecture_id, provider_recording_id)
);

-- ---------------------------------------------------------------------
-- 12. Meetings and appointments
-- ---------------------------------------------------------------------
CREATE TABLE meeting_invitation (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  organiser_id  uuid NOT NULL REFERENCES app_user(id),
  title         text NOT NULL,
  purpose       text NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('in_person','online')),
  venue         text,
  online_lecture_id uuid REFERENCES online_lecture(id),
  related_student_id uuid REFERENCES student(id),
  status        text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','changed','cancelled','held')),
  notes_staff   text,
  notes_shared  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (mode = 'online' OR venue IS NOT NULL)
);

CREATE TABLE meeting_invitee (
  meeting_id    uuid NOT NULL REFERENCES meeting_invitation(id) ON DELETE CASCADE,
  guardian_id   uuid NOT NULL REFERENCES guardian(id),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  response      text NOT NULL DEFAULT 'pending' CHECK (response IN ('pending','attend','cannot','other_time')),
  response_note text,
  responded_at  timestamptz,
  PRIMARY KEY (meeting_id, guardian_id)
);

CREATE TABLE appointment_availability (            -- weekly recurring pattern
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  host_user_id  uuid NOT NULL REFERENCES app_user(id),
  day_of_week   smallint NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  start_time    time NOT NULL,
  end_time      time NOT NULL,
  slot_minutes  smallint NOT NULL DEFAULT 15 CHECK (slot_minutes IN (10,15,20,30,45,60)),
  max_per_day   smallint,
  valid_from    date NOT NULL,
  valid_to      date,
  CHECK (end_time > start_time)
);

CREATE TABLE appointment_slot (                    -- generated from availability
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  host_user_id  uuid NOT NULL REFERENCES app_user(id),
  during        tstzrange NOT NULL,
  is_blocked    boolean NOT NULL DEFAULT false,
  block_reason  text,
  EXCLUDE USING gist (host_user_id WITH =, during WITH &&)   -- slots never overlap
);

CREATE TABLE appointment_request (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  slot_id       uuid NOT NULL REFERENCES appointment_slot(id),
  guardian_id   uuid NOT NULL REFERENCES guardian(id),
  student_id    uuid NOT NULL REFERENCES student(id),
  purpose_category text NOT NULL CHECK (purpose_category IN ('academic','behaviour','fees','admission','other')),
  purpose_text  text NOT NULL CHECK (length(purpose_text) BETWEEN 10 AND 500),
  mode          text NOT NULL CHECK (mode IN ('in_person','online')),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','reschedule_proposed','cancelled','attended','no_show')),
  proposed_slot_id uuid REFERENCES appointment_slot(id),
  decision_reason text,
  decided_by    uuid REFERENCES app_user(id),
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'rejected' OR decision_reason IS NOT NULL),
  CHECK (status <> 'reschedule_proposed' OR proposed_slot_id IS NOT NULL)
);
-- a slot can carry only one live booking (no double booking)
CREATE UNIQUE INDEX appointment_no_double_booking ON appointment_request (slot_id) WHERE status IN ('pending','approved','reschedule_proposed');
CREATE UNIQUE INDEX appointment_proposed_slot_unique ON appointment_request (proposed_slot_id) WHERE status = 'reschedule_proposed';

CREATE TABLE appointment_event (                   -- history of every action
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  request_id    uuid NOT NULL REFERENCES appointment_request(id),
  action        text NOT NULL CHECK (action IN ('requested','approved','rejected','reschedule_proposed','reschedule_accepted','reschedule_declined','cancelled','attended','no_show')),
  actor_id      uuid NOT NULL REFERENCES app_user(id),
  note          text,
  at            timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 13. Notifications, WhatsApp delivery, webhooks
-- ---------------------------------------------------------------------
CREATE TABLE message_template (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid REFERENCES tenant(id),           -- NULL = platform template
  event_code    text NOT NULL,                        -- ATTENDANCE_ABSENT, FEE_REMINDER ...
  channel       text NOT NULL CHECK (channel IN ('whatsapp','sms','email','push')),
  language      text NOT NULL CHECK (language IN ('en','ur')),
  provider_template_name text,                        -- WhatsApp template name
  category      text CHECK (category IN ('utility','authentication','marketing')),
  body          text NOT NULL,
  variables     text[] NOT NULL DEFAULT '{}',
  approval_status text NOT NULL DEFAULT 'draft' CHECK (approval_status IN ('draft','submitted','approved','rejected','paused','disabled')),
  rejection_reason text,
  version       integer NOT NULL DEFAULT 1,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, event_code, channel, language, version)
);

CREATE TABLE notification_job (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  event_code    text NOT NULL,
  dedupe_key    text NOT NULL,                        -- e.g. absent:<enrolment_id>:2026-12-02
  recipient_user_id uuid REFERENCES app_user(id),
  recipient_guardian_id uuid REFERENCES guardian(id),
  language      text NOT NULL CHECK (language IN ('en','ur')),
  channels      text[] NOT NULL,                      -- ordered: {whatsapp,sms}
  payload       jsonb NOT NULL,
  priority      text NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','low')),
  scheduled_at  timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','held_quiet_hours','sending','sent','delivered','read','failed','cancelled','suppressed_opt_out','suppressed_budget')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, event_code, dedupe_key, recipient_guardian_id),
  CHECK (recipient_user_id IS NOT NULL OR recipient_guardian_id IS NOT NULL)
);
CREATE INDEX notification_due ON notification_job (scheduled_at) WHERE status IN ('queued','held_quiet_hours');

CREATE TABLE notification_attempt (               -- one row per channel attempt (delivery log)
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  job_id              uuid NOT NULL REFERENCES notification_job(id),
  channel             text NOT NULL CHECK (channel IN ('whatsapp','sms','email','push')),
  template_id         uuid REFERENCES message_template(id),
  to_address          text NOT NULL,
  provider            text NOT NULL,
  provider_message_id text,
  attempt_no          smallint NOT NULL DEFAULT 1,
  status              text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','sent','delivered','read','failed')),
  error_code          text,
  error_detail        text,
  pricing_category    text,                            -- as reported by provider
  cost_amount         numeric(10,4),
  cost_currency       char(3),
  submitted_at        timestamptz NOT NULL DEFAULT now(),
  status_updated_at   timestamptz,
  UNIQUE (provider, provider_message_id)
);

CREATE TABLE provider_webhook_event (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider      text NOT NULL,
  event_id      text NOT NULL,                        -- provider's own id (idempotency)
  tenant_id     uuid REFERENCES tenant(id),
  event_type    text NOT NULL,
  signature_ok  boolean NOT NULL,
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  process_error text,
  UNIQUE (provider, event_id)
);

CREATE TABLE messaging_budget (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  month         date NOT NULL CHECK (extract(day FROM month) = 1),
  limit_amount  numeric(12,2) NOT NULL,
  used_amount   numeric(12,2) NOT NULL DEFAULT 0,
  alerted_80_at timestamptz,
  PRIMARY KEY (tenant_id, month)
);

-- ---------------------------------------------------------------------
-- 14. Audit, imports, legal hold
-- ---------------------------------------------------------------------
CREATE TABLE audit_log (
  id            bigserial,
  tenant_id     uuid,
  actor_id      uuid,
  action        text NOT NULL,
  entity        text NOT NULL,
  entity_id     uuid,
  old_value     jsonb,                                -- Restricted fields redacted
  new_value     jsonb,
  ip_address    inet,
  request_id    text,
  at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
CREATE TABLE audit_log_2026_12 PARTITION OF audit_log FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE TABLE audit_log_2027_01 PARTITION OF audit_log FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE INDEX audit_entity ON audit_log (tenant_id, entity, entity_id);

CREATE TABLE import_job (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  kind          text NOT NULL CHECK (kind IN ('students','guardians','staff','fees','timetable')),
  file_id       uuid NOT NULL REFERENCES stored_file(id),
  dry_run       boolean NOT NULL DEFAULT true,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','validating','ready','committed','failed')),
  summary       jsonb,
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE legal_hold (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  entity        text NOT NULL,
  entity_id     uuid NOT NULL,
  reason        text NOT NULL,
  set_by        uuid NOT NULL REFERENCES app_user(id),
  set_at        timestamptz NOT NULL DEFAULT now(),
  released_at   timestamptz
);

-- ---------------------------------------------------------------------
-- 15. Helper: current guardian consent (latest record per channel)
-- ---------------------------------------------------------------------
CREATE VIEW guardian_current_consent AS
SELECT DISTINCT ON (guardian_id, channel) tenant_id, guardian_id, channel, status, source, recorded_at
FROM messaging_consent
ORDER BY guardian_id, channel, recorded_at DESC;

-- ---------------------------------------------------------------------
-- 16. Row-level security: every table with tenant_id is isolated
--     The application sets:  SET LOCAL app.tenant_id = '<uuid>';
-- ---------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
    WHERE n.nspname = 'portal' AND c.relkind IN ('r','p') AND c.relname NOT LIKE 'audit_log_%'
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', r.relname);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id IS NULL OR tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, r.relname);
  END LOOP;
END $$;

-- Application role: audit log is append-only
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portal_app') THEN
    CREATE ROLE portal_app NOLOGIN;
  END IF;
END $$;
GRANT USAGE ON SCHEMA portal TO portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA portal TO portal_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA portal TO portal_app;
REVOKE UPDATE, DELETE ON audit_log FROM portal_app;
