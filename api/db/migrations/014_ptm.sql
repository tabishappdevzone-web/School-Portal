-- =====================================================================
-- 014 — Parent-teacher meeting days (SRS 15 "advanced PTM", Release 2).
-- The office plans a PTM day for chosen sections: time window, slot length
-- and an optional break. Publishing creates a slot timetable for every
-- class and subject teacher of those sections. Guardians book one slot per
-- teacher per child while booking is open (no two of their own bookings at
-- the same time); the office can book for walk-ins and phone calls.
-- On the day teachers mark attended / no-show, can post a "running late"
-- delay, and write notes (staff-only, plus a summary and action points that
-- are shared with the family). Families rate the meeting afterwards.
-- Builds on the meetings and appointments of SRS 5.24.
-- =====================================================================

SET search_path = portal, public;

CREATE TABLE ptm_event (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  title              text NOT NULL,
  instructions       text,
  event_date         date NOT NULL,
  start_time         time NOT NULL,
  end_time           time NOT NULL,
  slot_minutes       smallint NOT NULL DEFAULT 10 CHECK (slot_minutes BETWEEN 5 AND 30),
  break_start        time,
  break_end          time,
  mode               text NOT NULL DEFAULT 'in_person' CHECK (mode IN ('in_person','online')),
  booking_opens_at   timestamptz NOT NULL,
  booking_closes_at  timestamptz NOT NULL,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','completed','cancelled')),
  cancel_reason      text,
  published_at       timestamptz,
  created_by         uuid NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (end_time > start_time),
  CHECK ((break_start IS NULL) = (break_end IS NULL)),
  CHECK (break_start IS NULL OR (break_end > break_start AND break_start >= start_time AND break_end <= end_time)),
  CHECK (booking_closes_at > booking_opens_at)
);
CREATE INDEX ptm_event_date_idx ON ptm_event (tenant_id, event_date DESC);

CREATE TABLE ptm_event_section (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  event_id           uuid NOT NULL REFERENCES ptm_event(id),
  section_id         uuid NOT NULL REFERENCES section(id),
  PRIMARY KEY (event_id, section_id)
);
CREATE INDEX ptm_event_section_idx ON ptm_event_section (section_id);

-- Teachers taking part, with their room (or meeting link) and today's delay.
CREATE TABLE ptm_teacher (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  event_id           uuid NOT NULL REFERENCES ptm_event(id),
  staff_id           uuid NOT NULL REFERENCES staff(id),
  venue              text,
  delay_minutes      smallint NOT NULL DEFAULT 0 CHECK (delay_minutes BETWEEN 0 AND 120),
  delay_set_at       timestamptz,
  active             boolean NOT NULL DEFAULT true,               -- false = taken off the day (no bookings left)
  UNIQUE (event_id, staff_id)
);

CREATE TABLE ptm_slot (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  event_id           uuid NOT NULL REFERENCES ptm_event(id),
  ptm_teacher_id     uuid NOT NULL REFERENCES ptm_teacher(id),
  starts_at          timestamptz NOT NULL,
  ends_at            timestamptz NOT NULL,
  blocked            boolean NOT NULL DEFAULT false,              -- teacher unavailable
  UNIQUE (ptm_teacher_id, starts_at)
);
CREATE INDEX ptm_slot_event_idx ON ptm_slot (event_id, starts_at);

CREATE TABLE ptm_booking (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  event_id           uuid NOT NULL REFERENCES ptm_event(id),
  slot_id            uuid NOT NULL REFERENCES ptm_slot(id),
  ptm_teacher_id     uuid NOT NULL REFERENCES ptm_teacher(id),
  student_id         uuid NOT NULL REFERENCES student(id),
  guardian_id        uuid NOT NULL REFERENCES guardian(id),
  status             text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled','attended','no_show')),
  source             text NOT NULL CHECK (source IN ('portal','office')),
  booked_by          uuid NOT NULL REFERENCES app_user(id),
  booked_at          timestamptz NOT NULL DEFAULT now(),
  cancelled_by       uuid REFERENCES app_user(id),
  cancelled_at       timestamptz,
  cancel_reason      text,
  marked_by          uuid REFERENCES app_user(id),
  marked_at          timestamptz,
  notes_staff        text,                                         -- never shown to families
  notes_shared       text,                                         -- summary the family sees
  action_points      text,                                         -- agreed next steps, shared
  notes_shared_at    timestamptz
);
-- A slot holds one meeting; a child meets each teacher once per PTM day.
CREATE UNIQUE INDEX ptm_booking_slot_live ON ptm_booking (slot_id) WHERE status <> 'cancelled';
CREATE UNIQUE INDEX ptm_booking_student_teacher_live ON ptm_booking (ptm_teacher_id, student_id) WHERE status <> 'cancelled';
CREATE INDEX ptm_booking_guardian_idx ON ptm_booking (guardian_id, event_id);
CREATE INDEX ptm_booking_event_idx ON ptm_booking (event_id, status);

CREATE TABLE ptm_feedback (
  booking_id         uuid PRIMARY KEY REFERENCES ptm_booking(id),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  guardian_id        uuid NOT NULL REFERENCES guardian(id),
  rating             smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment            text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ptm_event','ptm_event_section','ptm_teacher','ptm_slot','ptm_booking','ptm_feedback']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ptm_event, ptm_teacher, ptm_slot, ptm_booking TO portal_app;
REVOKE DELETE ON ptm_event, ptm_teacher, ptm_slot, ptm_booking FROM portal_app;
GRANT SELECT, INSERT, DELETE ON ptm_event_section TO portal_app;          -- replaced while the day is a draft
GRANT SELECT, INSERT ON ptm_feedback TO portal_app;                        -- one rating per meeting, not edited
REVOKE UPDATE, DELETE ON ptm_feedback FROM portal_app;

INSERT INTO permission (code, description) VALUES
  ('ptm.manage',  'Plan parent-teacher meeting days, book for guardians, see bookings, attendance and feedback'),
  ('ptm.conduct', 'See own PTM schedule, block slots, mark attendance, post delays and write meeting notes'),
  ('ptm.book',    'Book PTM slots with the teachers of linked children, see shared notes and give feedback');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('principal','ptm.manage','school'), ('school_admin','ptm.manage','school'), ('receptionist','ptm.manage','school'),
  ('teacher','ptm.conduct','assigned'),
  ('parent','ptm.book','linked')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
