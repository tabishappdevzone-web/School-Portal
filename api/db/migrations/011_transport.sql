-- =====================================================================
-- 011 — Transport (SRS 5.15, Release 2): vehicles, drivers, routes and stops,
-- student route assignments that follow the academic session and effective
-- dates (FR-TRN-01); a monthly transport charge added to the fee voucher from
-- the route or stop fare (FR-TRN-02); optional live bus location from a driver
-- app or GPS tracker, off until the school records its safety and consent
-- review, kept only during school runs and deleted after the retention period
-- (FR-TRN-03, OD-11).
-- =====================================================================
SET search_path = portal, public;

CREATE TABLE transport_vehicle (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  reg_no             text NOT NULL,                            -- registration plate, e.g. LEB-1234
  make_model         text,
  capacity           int NOT NULL CHECK (capacity BETWEEN 1 AND 120),   -- seats for students
  fitness_expiry     date,                                     -- route permit / fitness certificate
  insurance_expiry   date,
  tracker_key_hash   text,                                     -- HMAC of the GPS tracker / driver app key; NULL = no tracker
  tracker_key_hint   text,                                     -- last 4 characters, to recognise the key
  active             boolean NOT NULL DEFAULT true,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, reg_no)
);

CREATE TABLE transport_driver (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  full_name          text NOT NULL,
  mobile             text NOT NULL,
  licence_no         text,
  licence_expiry     date,
  active             boolean NOT NULL DEFAULT true,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transport_route (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  code               text NOT NULL,                            -- R1, R2 …
  name               text NOT NULL,
  vehicle_id         uuid REFERENCES transport_vehicle(id),
  driver_id          uuid REFERENCES transport_driver(id),
  attendant_name     text,
  attendant_mobile   text,
  monthly_fee        numeric(10,2) NOT NULL DEFAULT 0 CHECK (monthly_fee >= 0),
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE TABLE transport_stop (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  route_id           uuid NOT NULL REFERENCES transport_route(id),
  seq                int NOT NULL CHECK (seq >= 1),            -- order along the morning pickup run
  name               text NOT NULL,
  landmark           text,
  pickup_time        time,
  drop_time          time,
  fee                numeric(10,2) CHECK (fee >= 0),           -- stop fare; NULL = the route's monthly fee
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transport_stop_route_idx ON transport_stop (route_id, seq);

-- A student's route and stop from a date, within a session. Changing route ends the
-- current row the day before the new one starts, so history and past fees stay right.
CREATE TABLE transport_assignment (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  student_id         uuid NOT NULL REFERENCES student(id),
  session_id         uuid NOT NULL REFERENCES academic_session(id),
  route_id           uuid NOT NULL REFERENCES transport_route(id),
  stop_id            uuid NOT NULL REFERENCES transport_stop(id),
  direction          text NOT NULL DEFAULT 'both' CHECK (direction IN ('both','pickup','drop')),
  from_date          date NOT NULL,
  to_date            date,
  end_reason         text,
  created_by         uuid NOT NULL REFERENCES app_user(id),
  ended_by           uuid REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (to_date IS NULL OR to_date >= from_date)
);
CREATE INDEX transport_assignment_student_idx ON transport_assignment (student_id, from_date);
CREATE INDEX transport_assignment_route_idx ON transport_assignment (route_id) WHERE to_date IS NULL;

-- School runs. Location is accepted only while a trip is open.
CREATE TABLE transport_trip (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  route_id           uuid NOT NULL REFERENCES transport_route(id),
  vehicle_id         uuid NOT NULL REFERENCES transport_vehicle(id),
  direction          text NOT NULL CHECK (direction IN ('pickup','drop')),
  started_at         timestamptz NOT NULL DEFAULT now(),
  ended_at           timestamptz,
  started_by         text NOT NULL,                            -- 'tracker' or a user id
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX transport_trip_open_uq ON transport_trip (route_id) WHERE ended_at IS NULL;

CREATE TABLE transport_location (
  id                 bigserial PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  trip_id            uuid NOT NULL REFERENCES transport_trip(id),
  vehicle_id         uuid NOT NULL REFERENCES transport_vehicle(id),
  lat                double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng                double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  speed_kmh          real CHECK (speed_kmh >= 0),
  recorded_at        timestamptz NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transport_location_trip_idx ON transport_location (trip_id, recorded_at DESC);
CREATE INDEX transport_location_age_idx ON transport_location (tenant_id, received_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['transport_vehicle','transport_driver','transport_route','transport_stop','transport_assignment','transport_trip','transport_location']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON transport_vehicle, transport_driver, transport_route, transport_stop, transport_assignment, transport_trip TO portal_app;
REVOKE DELETE ON transport_vehicle, transport_driver, transport_route, transport_stop, transport_assignment, transport_trip FROM portal_app;
-- Location points are deleted by the retention job (FR-TRN-03).
GRANT SELECT, INSERT, DELETE ON transport_location TO portal_app;
GRANT USAGE, SELECT ON SEQUENCE transport_location_id_seq TO portal_app;

INSERT INTO permission (code, description) VALUES
  ('transport.manage', 'Routes, stops, vehicles, drivers, student transport assignments, route alerts and live location settings'),
  ('transport.view',   'View routes, rosters, transport fee status and reports');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('transport_manager','transport.manage','school'), ('transport_manager','transport.view','school'),
  ('school_admin','transport.manage','school'), ('school_admin','transport.view','school'),
  ('principal','transport.view','school'), ('accountant','transport.view','school')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
