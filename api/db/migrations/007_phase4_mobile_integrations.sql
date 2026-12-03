-- =====================================================================
-- 007 — Phase 4 (Mobile & Integrations): messaging/push/video providers,
-- push devices, notification preferences, delivery fallback, online lecture
-- events, progress report templates and periods, payment hardening, and
-- Phase 4 permissions. The SRS baseline tables (online_lecture,
-- lecture_participant, lecture_recording, progress_report(_version),
-- message_template, notification_attempt) are used as they are.
-- =====================================================================
SET search_path = portal, public;

-- ---------------------------------------------------------------------
-- Provider configuration per school (WhatsApp, SMS, email, push, video).
-- Secrets are AES-256-GCM encrypted by the API and never returned.
-- ---------------------------------------------------------------------
CREATE TABLE integration_config (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  kind          text NOT NULL CHECK (kind IN ('whatsapp','sms','email','push','video')),
  provider      text NOT NULL,                  -- dev | meta_cloud | twilio | generic_http | smtp | postmark | expo | fcm | bigbluebutton | jaas
  public_config jsonb NOT NULL DEFAULT '{}',
  secret        bytea,                          -- AES-256-GCM JSON of keys
  enabled       boolean NOT NULL DEFAULT true,
  updated_by    uuid REFERENCES app_user(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind)
);

-- Push device tokens (SRS 7.2: token lifecycle, invalid token cleanup)
CREATE TABLE push_device (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  user_id       uuid NOT NULL REFERENCES app_user(id),
  session_id    uuid REFERENCES device_session(id),
  token         text NOT NULL,
  platform      text NOT NULL CHECK (platform IN ('android','ios','web')),
  app_version   text,
  device_label  text,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz,
  disabled_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, token)
);
CREATE INDEX push_device_user ON push_device (user_id) WHERE disabled_at IS NULL;

-- Muted notification categories (FR-AUTO-05: only events marked Mutable in 6.7)
CREATE TABLE notification_mute (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  user_id       uuid NOT NULL REFERENCES app_user(id),
  event_code    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, event_code)
);

-- Delivery tracking on jobs: push sent, SMS fallback deadline (FR-WA-06)
ALTER TABLE notification_job
  ADD COLUMN push_sent_at   timestamptz,
  ADD COLUMN fallback_at    timestamptz,
  ADD COLUMN fallback_done  boolean NOT NULL DEFAULT false;
CREATE INDEX notification_fallback_due ON notification_job (fallback_at) WHERE fallback_at IS NOT NULL AND NOT fallback_done;
CREATE INDEX notification_push_due ON notification_job (created_at) WHERE recipient_user_id IS NOT NULL AND push_sent_at IS NULL;
ALTER TABLE notification_attempt ADD COLUMN event_code text;
CREATE INDEX notification_attempt_month ON notification_attempt (tenant_id, submitted_at);

-- Admin alerts (FR-WA-08): one row per alert key so alerts are not repeated
CREATE TABLE messaging_alert (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  alert_key     text NOT NULL,                  -- template:<id>:paused | failures:<yyyy-mm-ddThh> | budget:<yyyy-mm>
  kind          text NOT NULL CHECK (kind IN ('template','failure_rate','budget','provider')),
  message       text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid REFERENCES app_user(id),
  UNIQUE (tenant_id, alert_key)
);

-- Templates: event-level routing per school (FR-AUTO-06 "text and channels per event")
ALTER TABLE message_template ADD COLUMN updated_by uuid REFERENCES app_user(id);
CREATE TABLE event_channel_setting (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  event_code    text NOT NULL,
  channels      text[] NOT NULL,               -- ordered, subset of whatsapp/sms/email/push
  updated_by    uuid REFERENCES app_user(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, event_code)
);

-- ---------------------------------------------------------------------
-- Online lectures (SRS 5.22)
-- ---------------------------------------------------------------------
ALTER TABLE online_lecture
  ADD COLUMN series_id      uuid,
  ADD COLUMN description    text,
  ADD COLUMN cancel_reason  text,
  ADD COLUMN created_by     uuid REFERENCES app_user(id),
  ADD COLUMN provider_meta  jsonb NOT NULL DEFAULT '{}';
ALTER TABLE online_lecture DROP CONSTRAINT IF EXISTS online_lecture_provider_check;
CREATE INDEX online_lecture_section ON online_lecture (section_id, starts_at);
CREATE INDEX online_lecture_series ON online_lecture (series_id);

ALTER TABLE lecture_participant
  ADD COLUMN adjust_reason  text,
  ADD COLUMN adjusted_at    timestamptz,
  ADD COLUMN token_expires_at timestamptz,
  ADD COLUMN audio_only     boolean NOT NULL DEFAULT false;

CREATE TABLE lecture_event (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  lecture_id    uuid NOT NULL REFERENCES online_lecture(id),
  user_id       uuid NOT NULL REFERENCES app_user(id),
  event         text NOT NULL CHECK (event IN ('join','leave','heartbeat')),
  source        text NOT NULL DEFAULT 'portal',  -- portal | provider
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lecture_event_by_lecture ON lecture_event (lecture_id, user_id, at);

ALTER TABLE lecture_recording ADD COLUMN playback_url text;

-- ---------------------------------------------------------------------
-- Progress reports (SRS 5.23)
-- ---------------------------------------------------------------------
CREATE TABLE progress_template (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  code          text NOT NULL,
  report_type   text NOT NULL CHECK (report_type IN ('student','teacher_work')),
  name          text NOT NULL,
  config        jsonb NOT NULL,                -- {scale:[], skills:[{code,label}], behaviour:[...], subjectRemarks:bool, fields:[{code,label}]}
  active        boolean NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE TABLE progress_period (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  session_id    uuid NOT NULL REFERENCES academic_session(id),
  report_type   text NOT NULL CHECK (report_type IN ('student','teacher_work')),
  label         text NOT NULL,                 -- "2026-27 Term 1" | "2026-11"
  template_code text NOT NULL,
  starts_on     date NOT NULL,
  ends_on       date NOT NULL,
  deadline      date NOT NULL,
  created_by    uuid REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, report_type, label),
  CHECK (ends_on >= starts_on)
);

ALTER TABLE progress_report
  ADD COLUMN period_id     uuid REFERENCES progress_period(id),
  ADD COLUMN submitted_at  timestamptz,
  ADD COLUMN approved_at   timestamptz,
  ADD COLUMN approved_by   uuid REFERENCES app_user(id),
  ADD COLUMN updated_at    timestamptz NOT NULL DEFAULT now();
ALTER TABLE progress_report_version ADD COLUMN created_by uuid REFERENCES app_user(id);
CREATE INDEX progress_report_period ON progress_report (period_id, status);

-- ---------------------------------------------------------------------
-- Payment provider hardening: pending transactions are re-checked with the
-- provider and expire after 24 hours without confirmation.
-- ---------------------------------------------------------------------
ALTER TABLE payment_transaction
  ADD COLUMN last_checked_at timestamptz,
  ADD COLUMN check_attempts  integer NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------
-- RLS for the new tenant-scoped tables
-- ---------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['integration_config','push_device','notification_mute','messaging_alert','event_channel_setting',
                           'lecture_event','progress_template','progress_period']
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
REVOKE DELETE ON payment_transaction, payment_allocation, receipt, refund, fee_adjustment FROM portal_app;
REVOKE DELETE ON progress_report_version, lecture_event FROM portal_app;

-- ---------------------------------------------------------------------
-- Platform WhatsApp template catalogue (SRS 7.5.2), English and Urdu.
-- Schools copy and submit them under their own Meta account.
-- ---------------------------------------------------------------------
INSERT INTO message_template (tenant_id, event_code, channel, language, provider_template_name, category, body, variables, approval_status) VALUES
 (NULL,'ATTENDANCE_ABSENT','whatsapp','en','attendance_absent','utility','Dear Parent, {student_name} ({class_section}) has been marked absent today, {date}. Today''s homework and class activities are in the Daily Diary: {diary_link}','{student_name,class_section,date,diary_link}','approved'),
 (NULL,'ATTENDANCE_ABSENT','whatsapp','ur','attendance_absent','utility','محترم والدین، {student_name} ({class_section}) آج {date} کو غیر حاضر ہے۔ آج کا ہوم ورک اور کلاس کی سرگرمیاں ڈیلی ڈائری میں دیکھیں: {diary_link}','{student_name,class_section,date,diary_link}','approved'),
 (NULL,'LEAVE_DECISION','whatsapp','en','leave_decision','utility','Leave for {student_name} on {dates}: {decision}. {remark}','{student_name,dates,decision,remark}','approved'),
 (NULL,'LEAVE_DECISION','whatsapp','ur','leave_decision','utility','{student_name} کی {dates} کی چھٹی: {decision}۔ {remark}','{student_name,dates,decision,remark}','approved'),
 (NULL,'FEE_VOUCHER_ISSUED','whatsapp','en','fee_voucher_issued','utility','Fee voucher for {student_name} ({period}): Rs {amount}, due {due_date}. Pay: {pay_link}','{student_name,period,amount,due_date,pay_link}','approved'),
 (NULL,'FEE_VOUCHER_ISSUED','whatsapp','ur','fee_voucher_issued','utility','{student_name} کا فیس واؤچر ({period}): {amount} روپے، آخری تاریخ {due_date}۔ ادائیگی: {pay_link}','{student_name,period,amount,due_date,pay_link}','approved'),
 (NULL,'FEE_REMINDER','whatsapp','en','fee_reminder','utility','Reminder: Rs {amount} fee for {student_name} is due {due_date}. Pay: {pay_link}','{student_name,amount,due_date,pay_link}','approved'),
 (NULL,'FEE_REMINDER','whatsapp','ur','fee_reminder','utility','یاد دہانی: {student_name} کی {amount} روپے فیس {due_date} تک واجب الادا ہے۔ ادائیگی: {pay_link}','{student_name,amount,due_date,pay_link}','approved'),
 (NULL,'PAYMENT_RECEIPT','whatsapp','en','payment_receipt','utility','Payment received for {student_name}: Rs {amount}. Receipt {receipt_no}: {receipt_link}','{student_name,amount,receipt_no,receipt_link}','approved'),
 (NULL,'PAYMENT_RECEIPT','whatsapp','ur','payment_receipt','utility','{student_name} کی ادائیگی موصول: {amount} روپے۔ رسید {receipt_no}: {receipt_link}','{student_name,amount,receipt_no,receipt_link}','approved'),
 (NULL,'RESULT_PUBLISHED','whatsapp','en','result_published','utility','{exam} result for {student_name} is available: {result_link}','{student_name,exam,result_link}','approved'),
 (NULL,'RESULT_PUBLISHED','whatsapp','ur','result_published','utility','{student_name} کا {exam} کا نتیجہ دستیاب ہے: {result_link}','{student_name,exam,result_link}','approved'),
 (NULL,'RESULT_ON_HOLD','whatsapp','en','result_on_hold','utility','{exam} result for {student_name} is on hold due to pending fee of Rs {amount}. Pay or contact accounts: {pay_link}','{student_name,exam,amount,pay_link}','approved'),
 (NULL,'RESULT_ON_HOLD','whatsapp','ur','result_on_hold','utility','{student_name} کا {exam} کا نتیجہ {amount} روپے بقایا فیس کی وجہ سے روکا گیا ہے۔ ادائیگی کریں یا اکاؤنٹس سے رابطہ کریں: {pay_link}','{student_name,exam,amount,pay_link}','approved'),
 (NULL,'PAYMENT_DISPUTE','whatsapp','en','payment_dispute_update','utility','Ticket {ticket_no}: {status}. {message}','{ticket_no,status,message}','approved'),
 (NULL,'PAYMENT_DISPUTE','whatsapp','ur','payment_dispute_update','utility','ٹکٹ {ticket_no}: {status}۔ {message}','{ticket_no,status,message}','approved'),
 (NULL,'ADMISSION_RECEIVED','whatsapp','en','admission_received','utility','Admission form received. Application No. {application_no}. Track: {track_link}','{application_no,track_link}','approved'),
 (NULL,'ADMISSION_RECEIVED','whatsapp','ur','admission_received','utility','داخلہ فارم موصول ہو گیا۔ درخواست نمبر {application_no}۔ صورتحال دیکھیں: {track_link}','{application_no,track_link}','approved'),
 (NULL,'ADMISSION_STATUS','whatsapp','en','admission_status','utility','Application {application_no}: {status}. {details}','{application_no,status,details}','approved'),
 (NULL,'ADMISSION_STATUS','whatsapp','ur','admission_status','utility','درخواست {application_no}: {status}۔ {details}','{application_no,status,details}','approved'),
 (NULL,'INVITATION','whatsapp','en','account_invite','utility','Your {school_name} portal account is ready. Set your password: {invite_link}','{school_name,invite_link}','approved'),
 (NULL,'INVITATION','whatsapp','ur','account_invite','utility','آپ کا {school_name} پورٹل اکاؤنٹ تیار ہے۔ پاس ورڈ بنائیں: {invite_link}','{school_name,invite_link}','approved'),
 (NULL,'OTP','whatsapp','en','otp_code','authentication','{code} is your verification code. Do not share it.','{code}','approved'),
 (NULL,'OTP','whatsapp','ur','otp_code','authentication','{code} آپ کا تصدیقی کوڈ ہے۔ کسی کو نہ بتائیں۔','{code}','approved'),
 (NULL,'MEETING_INVITATION','whatsapp','en','meeting_invitation','utility','Meeting: {title} on {date_time} at {venue}. Respond: {link}','{title,date_time,venue,link}','approved'),
 (NULL,'MEETING_INVITATION','whatsapp','ur','meeting_invitation','utility','میٹنگ: {title}، {date_time}، {venue}۔ جواب دیں: {link}','{title,date_time,venue,link}','approved'),
 (NULL,'APPOINTMENT_DECISION','whatsapp','en','appointment_decision','utility','Your appointment request for {date_time}: {decision}. Details: {link}','{date_time,decision,link}','approved'),
 (NULL,'APPOINTMENT_DECISION','whatsapp','ur','appointment_decision','utility','{date_time} کی ملاقات کی درخواست: {decision}۔ تفصیل: {link}','{date_time,decision,link}','approved'),
 (NULL,'APPOINTMENT_REMINDER','whatsapp','en','appointment_reminder','utility','Reminder: your meeting with the Principal is at {date_time}, {venue}.','{date_time,venue}','approved'),
 (NULL,'APPOINTMENT_REMINDER','whatsapp','ur','appointment_reminder','utility','یاد دہانی: پرنسپل سے آپ کی ملاقات {date_time} کو {venue} میں ہے۔','{date_time,venue}','approved'),
 (NULL,'HOLIDAY_NOTICE','whatsapp','en','holiday_notice','utility','School notice: {title} on {dates}. The school will be closed.','{title,dates}','approved'),
 (NULL,'HOLIDAY_NOTICE','whatsapp','ur','holiday_notice','utility','اسکول نوٹس: {title}، {dates}۔ اسکول بند رہے گا۔','{title,dates}','approved'),
 (NULL,'SUBSTITUTION_ASSIGNED','whatsapp','en','substitution_assigned','utility','Substitution: {date}, period {period}, {section} {subject}. See your timetable.','{date,period,section,subject}','approved'),
 (NULL,'SUBSTITUTION_ASSIGNED','whatsapp','ur','substitution_assigned','utility','متبادل کلاس: {date}، پیریڈ {period}، {section} {subject}۔ اپنا ٹائم ٹیبل دیکھیں۔','{date,period,section,subject}','approved'),
 (NULL,'URGENT_ANNOUNCEMENT','whatsapp','en','urgent_announcement','utility','Important school announcement: {title}. Read: {link}','{title,link}','approved'),
 (NULL,'URGENT_ANNOUNCEMENT','whatsapp','ur','urgent_announcement','utility','اسکول کا اہم اعلان: {title}۔ پڑھیں: {link}','{title,link}','approved'),
 (NULL,'GENERIC','whatsapp','en','school_update','utility','School update: {title}. Details: {link}','{title,link}','approved'),
 (NULL,'GENERIC','whatsapp','ur','school_update','utility','اسکول کی اطلاع: {title}۔ تفصیل: {link}','{title,link}','approved');

-- ---------------------------------------------------------------------
-- Phase 4 permissions
-- ---------------------------------------------------------------------
INSERT INTO permission (code, description) VALUES
  ('integrations.configure', 'Configure WhatsApp, SMS, email, push and video providers, templates and messaging budget'),
  ('messaging.reports',      'View delivery log, messaging alerts and cost report'),
  ('lectures.schedule',      'Schedule, start and end online lectures for assigned sections; adjust lecture attendance'),
  ('lectures.view',          'View online lectures and join them (within scope)'),
  ('lectures.observe',       'Join any lecture as a visible observer; lecture reports'),
  ('progress.write',         'Prepare and submit progress reports'),
  ('progress.review',        'Approve, return and correct progress reports; set templates and periods'),
  ('progress.view',          'View approved progress reports (within scope)');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('school_admin','integrations.configure','school'), ('school_admin','messaging.reports','school'),
  ('school_admin','lectures.view','school'), ('school_admin','lectures.observe','school'),
  ('school_admin','progress.review','school'), ('school_admin','progress.view','school'),
  ('principal','messaging.reports','school'), ('principal','lectures.view','school'), ('principal','lectures.observe','school'),
  ('principal','progress.review','school'), ('principal','progress.view','school'),
  ('teacher','lectures.schedule','assigned'), ('teacher','lectures.view','assigned'),
  ('teacher','progress.write','assigned'), ('teacher','progress.view','assigned'),
  ('student','lectures.view','own'), ('student','progress.view','own'),
  ('parent','lectures.view','linked'), ('parent','progress.view','linked')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
