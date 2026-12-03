-- 004 — Record how each device session was authenticated, so switching into a
-- privileged role (FR-AUTH-05) can require that the session passed MFA.
SET search_path = portal, public;

ALTER TABLE device_session
  ADD COLUMN auth_method text NOT NULL DEFAULT 'password'
    CHECK (auth_method IN ('password','otp','password+totp','password+sms')),
  ADD COLUMN last_used_at timestamptz;
