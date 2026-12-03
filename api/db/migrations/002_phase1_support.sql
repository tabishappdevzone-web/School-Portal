-- =====================================================================
-- 002 — Phase 1 (Foundation) support objects.
-- Adds what the baseline schema leaves to the application layer:
-- OTP codes, auth tokens (invitation / password reset / MFA challenge),
-- idempotency records, per-tenant number counters, and columns needed by
-- the Phase 1 screens (SRS 5.2–5.5, Appendix E.1).
-- =====================================================================
SET search_path = portal, public;

-- OTP codes (FR-AUTH-02, FR-ADM-01 guardian mobile verification)
CREATE TABLE otp_code (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  mobile        text NOT NULL CHECK (mobile ~ '^\+[1-9][0-9]{7,14}$'),
  purpose       text NOT NULL CHECK (purpose IN ('sign_in','admission','password_reset','mfa')),
  code_hash     char(64) NOT NULL,
  channel       text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms','whatsapp')),
  attempts      smallint NOT NULL DEFAULT 0,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_code_lookup ON otp_code (tenant_id, mobile, purpose, created_at DESC);

-- Single-use tokens: invitation, password reset link, MFA challenge
CREATE TABLE auth_token (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  user_id       uuid NOT NULL REFERENCES app_user(id),
  purpose       text NOT NULL CHECK (purpose IN ('invite','password_reset','mfa_challenge')),
  token_hash    char(64) NOT NULL UNIQUE,
  meta          jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts      smallint NOT NULL DEFAULT 0,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Idempotency-Key handling (Appendix D.1)
CREATE TABLE idempotency_record (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  key           uuid NOT NULL,
  scope         text NOT NULL,                        -- e.g. POST /admissions/applications
  request_hash  char(64) NOT NULL,
  status_code   smallint NOT NULL,
  response      jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, key)
);

-- Human-readable number sequences per tenant (application no., GR no., employee no.)
CREATE TABLE tenant_counter (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  name          text NOT NULL,
  value         bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, name)
);

-- Student documents and emergency contacts (FR-STU-01)
CREATE TABLE student_document (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  student_id    uuid NOT NULL REFERENCES student(id),
  file_id       uuid NOT NULL REFERENCES stored_file(id),
  doc_type      text NOT NULL CHECK (doc_type IN ('photo','bform','birth_certificate','last_result','other')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, file_id)
);

ALTER TABLE student
  ADD COLUMN address            text,
  ADD COLUMN previous_school    text CHECK (length(previous_school) <= 120),
  ADD COLUMN emergency_contacts jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE staff
  ADD COLUMN department    text,
  ADD COLUMN qualification text,
  ADD COLUMN gender        text CHECK (gender IN ('male','female'));

ALTER TABLE enrolment
  ADD COLUMN change_reason text;

ALTER TABLE school_class
  ADD COLUMN admission_open boolean NOT NULL DEFAULT true,
  ADD COLUMN min_age        smallint CHECK (min_age BETWEEN 2 AND 25),
  ADD COLUMN max_age        smallint CHECK (max_age BETWEEN 2 AND 25);

ALTER TABLE admission_application
  ADD COLUMN test_at            timestamptz,
  ADD COLUMN possible_duplicate boolean NOT NULL DEFAULT false,
  ADD COLUMN guardian_mobile    text;               -- denormalised for secure tracking (FR-ADM-07)
CREATE INDEX admission_application_status ON admission_application (tenant_id, status, submitted_at DESC);

-- Audit log: catch-all partition so inserts never fail past the named months
CREATE TABLE audit_log_default PARTITION OF audit_log DEFAULT;

-- Row-level security for the new tenant-scoped tables (same policy as 001)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['otp_code','auth_token','idempotency_record','tenant_counter','student_document']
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
