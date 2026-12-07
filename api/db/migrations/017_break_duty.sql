-- =====================================================================
-- 017 — Break duty roster.
-- Breaks are the gaps between periods in the bell schedule (for example
-- 10:00–10:20 between P3 and P4). On some days teachers are on duty during
-- a break (playground, main gate, canteen …). The roster is weekly: a duty
-- belongs to a campus, a weekday and the break after a given period, and
-- shows in the teacher's timetable and on the office's break-duty screen.
-- Changes are audited; removing a duty deletes the row.
-- =====================================================================
SET search_path = portal, public;

CREATE TABLE break_duty (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  campus_id    uuid NOT NULL REFERENCES campus(id),
  day_of_week  smallint NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  after_period smallint NOT NULL CHECK (after_period BETWEEN 0 AND 15),  -- the break that follows this period
  staff_id     uuid NOT NULL REFERENCES staff(id),
  area         text NOT NULL CHECK (length(trim(area)) BETWEEN 1 AND 60),  -- where: Playground, Main gate, Canteen …
  note         text CHECK (note IS NULL OR length(note) <= 200),
  created_by   uuid REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campus_id, day_of_week, after_period, staff_id)                -- one duty per teacher per break
);
CREATE INDEX break_duty_staff_idx ON break_duty (staff_id, day_of_week);

ALTER TABLE break_duty ENABLE ROW LEVEL SECURITY;
ALTER TABLE break_duty FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON break_duty
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON break_duty TO portal_app;
