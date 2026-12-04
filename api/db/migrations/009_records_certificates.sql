-- =====================================================================
-- 009 — Student records completion: verified mobile change (FR-AUTH-06),
-- guardian correction requests (FR-STU-06), student ID cards (FR-STU-04),
-- certificates incl. the School Leaving Certificate with fee clearance
-- (FR-STU-05, FR-STU-09).
-- =====================================================================
SET search_path = portal, public;

-- OTP purpose for changing a registered mobile (sent to the NEW number).
ALTER TABLE otp_code DROP CONSTRAINT IF EXISTS otp_code_purpose_check;
ALTER TABLE otp_code ADD CONSTRAINT otp_code_purpose_check
  CHECK (purpose IN ('sign_in','admission','password_reset','mfa','mobile_change'));

-- Opaque identifier printed in the ID card QR code. It reveals nothing by itself and
-- resolves only for a signed-in user allowed to see the student (FR-STU-04).
ALTER TABLE student ADD COLUMN card_token text UNIQUE;
UPDATE student SET card_token = replace(gen_random_uuid()::text, '-', '') WHERE card_token IS NULL;
ALTER TABLE student ALTER COLUMN card_token SET DEFAULT replace(gen_random_uuid()::text, '-', '');
ALTER TABLE student ALTER COLUMN card_token SET NOT NULL;

-- Guardian profile correction requests (FR-STU-06): original value, requested value and decision retained.
CREATE TABLE profile_correction (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  student_id     uuid NOT NULL REFERENCES student(id),
  guardian_id    uuid REFERENCES guardian(id),          -- requesting guardian (NULL when the student asks)
  requested_by   uuid NOT NULL REFERENCES app_user(id),
  target         text NOT NULL CHECK (target IN ('student','guardian')),
  field          text NOT NULL CHECK (field IN ('full_name','date_of_birth','gender','email','whatsapp_no')),
  old_value      text,
  new_value      text NOT NULL,
  reason         text NOT NULL,
  evidence_file_id uuid REFERENCES stored_file(id),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn')),
  decided_by     uuid REFERENCES app_user(id),
  decided_at     timestamptz,
  decision_note  text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX profile_correction_queue ON profile_correction (tenant_id, status, created_at);
CREATE INDEX profile_correction_student ON profile_correction (student_id, created_at DESC);

-- Certificates issued (FR-STU-05, FR-STU-09). Serial numbers are per school, per kind, per year.
CREATE TABLE certificate (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  student_id     uuid NOT NULL REFERENCES student(id),
  kind           text NOT NULL CHECK (kind IN ('leaving','character','bonafide')),
  serial_no      text NOT NULL,
  issued_on      date NOT NULL,
  issued_by      uuid NOT NULL REFERENCES app_user(id),
  details        jsonb NOT NULL DEFAULT '{}',          -- conduct, reason for leaving, purpose, last class …
  body_text      text NOT NULL,                        -- rendered text as issued (kept even if the template changes)
  signatories    jsonb NOT NULL DEFAULT '[]',
  -- SLC fee clearance (FR-STU-09): balance at issue, or the authorised waiver
  dues_at_issue  numeric(12,2) NOT NULL DEFAULT 0,
  waiver_reason  text,
  waiver_by      uuid REFERENCES app_user(id),
  status         text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','cancelled')),
  cancelled_reason text,
  print_count    integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, serial_no),
  CHECK (kind <> 'leaving' OR dues_at_issue <= 0 OR (waiver_reason IS NOT NULL AND waiver_by IS NOT NULL))
);
CREATE INDEX certificate_student ON certificate (student_id, created_at DESC);
-- One live School Leaving Certificate per student.
CREATE UNIQUE INDEX certificate_one_slc ON certificate (student_id) WHERE kind = 'leaving' AND status = 'issued';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['profile_correction','certificate']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON profile_correction, certificate TO portal_app;
REVOKE DELETE ON profile_correction, certificate FROM portal_app;

INSERT INTO permission (code, description) VALUES
  ('certificates.issue',  'Issue, reprint and cancel student certificates and ID cards'),
  ('certificates.waive',  'Record an authorised fee waiver so a School Leaving Certificate can be issued with dues'),
  ('corrections.review',  'Approve or reject guardian profile correction requests');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('school_admin','certificates.issue','school'), ('school_admin','certificates.waive','school'), ('school_admin','corrections.review','school'),
  ('principal','certificates.issue','school'), ('principal','certificates.waive','school'), ('principal','corrections.review','school'),
  ('receptionist','certificates.issue','school'), ('receptionist','corrections.review','school')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
