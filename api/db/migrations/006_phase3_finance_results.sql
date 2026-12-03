-- =====================================================================
-- 006 — Phase 3 (Finance & Results): supporting objects and permissions.
-- Fee, payment, receipt, refund, result, result-hold and dispute tables
-- exist in 001 (SRS schema.sql). This migration adds concessions,
-- adjustments, per-school gateway settings, payment intent/refund tracking,
-- result snapshots, grace marks, exam dates and Phase 3 permissions.
-- =====================================================================
SET search_path = portal, public;

-- Discounts, scholarships and concessions (FR-FEE-03)
CREATE TABLE fee_concession (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  student_id    uuid NOT NULL REFERENCES student(id),
  fee_head_id   uuid REFERENCES fee_head(id),            -- NULL = all heads
  kind          text NOT NULL CHECK (kind IN ('percent','fixed')),
  value         numeric(12,2) NOT NULL CHECK (value > 0),
  valid_from    date NOT NULL,
  valid_to      date,
  reason        text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','ended')),
  requested_by  uuid NOT NULL REFERENCES app_user(id),
  approved_by   uuid REFERENCES app_user(id),
  approved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'percent' OR value <= 100),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);

-- Waivers and corrections with reason and approval (FR-FEE-12/16); never deleted
CREATE TABLE fee_adjustment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  invoice_id    uuid NOT NULL REFERENCES invoice(id),
  kind          text NOT NULL CHECK (kind IN ('waiver','fine_waiver','correction')),
  amount        numeric(12,2) NOT NULL CHECK (amount > 0),
  reason        text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  approved_by   uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- One active payment gateway per school; secrets encrypted (FR-FEE-06/15)
CREATE TABLE payment_gateway_config (
  tenant_id     uuid PRIMARY KEY REFERENCES tenant(id),
  provider      text NOT NULL CHECK (provider IN ('sandbox','stripe','local_gateway')),
  provider_name text,                                     -- e.g. payfast, safepay
  public_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret        bytea,                                    -- AES-256-GCM JSON of keys
  updated_by    uuid REFERENCES app_user(id),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Sandbox provider for development and UAT without live keys
ALTER TABLE payment_transaction DROP CONSTRAINT payment_transaction_provider_check;
ALTER TABLE payment_transaction ADD CONSTRAINT payment_transaction_provider_check
  CHECK (provider IN ('local_gateway','stripe','offline','sandbox'));
ALTER TABLE payment_transaction
  ADD COLUMN intent        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{invoiceId, amount}] chosen at checkout
  ADD COLUMN checkout_url  text,
  ADD COLUMN paid_on       date,
  ADD COLUMN failure_reason text,
  ADD COLUMN reversed_reason text,
  ADD COLUMN reversed_by   uuid REFERENCES app_user(id),
  ADD COLUMN reversed_at   timestamptz;

ALTER TABLE receipt ADD COLUMN voided_at timestamptz;
ALTER TABLE refund ADD COLUMN processed_at timestamptz, ADD COLUMN provider_ref text;
ALTER TABLE invoice ADD COLUMN cancel_reason text, ADD COLUMN reminders_sent smallint NOT NULL DEFAULT 0;

-- Exams: dates, publication and grace marks (FR-EXM-01/09/10)
ALTER TABLE exam
  ADD COLUMN starts_on    date,
  ADD COLUMN ends_on      date,
  ADD COLUMN published_at timestamptz,
  ADD COLUMN published_by uuid REFERENCES app_user(id);
ALTER TABLE marks_entry
  ADD COLUMN grace  numeric(6,2) NOT NULL DEFAULT 0 CHECK (grace >= 0),
  ADD COLUMN remark text CHECK (length(remark) <= 200),
  ADD COLUMN submitted_at timestamptz;
ALTER TABLE result
  ADD COLUMN details   jsonb NOT NULL DEFAULT '{}'::jsonb,       -- subject marks, attendance, pass/fail snapshot
  ADD COLUMN passed    boolean,
  ADD COLUMN remarks   text,
  ADD COLUMN published_by uuid REFERENCES app_user(id);
CREATE INDEX result_by_exam ON result (exam_id, status);

CREATE INDEX invoice_by_enrolment ON invoice (enrolment_id, due_date);
CREATE INDEX payment_tx_status ON payment_transaction (tenant_id, status, created_at);

-- RLS for the new tenant-scoped tables
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fee_concession','fee_adjustment','payment_gateway_config']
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
-- Financial ledger rows are never deleted through the application (FR-FEE-16)
REVOKE DELETE ON payment_transaction, payment_allocation, receipt, refund, fee_adjustment FROM portal_app;

-- ---------------------------------------------------------------------
-- Phase 3 permissions (SRS 4.2: Exams / marks, Fees rows)
-- ---------------------------------------------------------------------
INSERT INTO permission (code, description) VALUES
  ('fees.configure',  'Configure fee heads, structures, fines, gateway and result-hold policy'),
  ('fees.manage',     'Generate vouchers, record offline payments, reconcile, resolve payment disputes'),
  ('fees.approve',    'Approve concessions, waivers, refunds and reversals'),
  ('fees.view',       'View vouchers, payments and dues (within scope)'),
  ('fees.pay',        'Pay vouchers online for linked children'),
  ('exams.manage',    'Set up exams, subjects, grading and date sheets'),
  ('marks.enter',     'Enter and submit marks for assigned subjects'),
  ('results.publish', 'Review, approve, publish and correct results'),
  ('results.view',    'View results (within scope; published only for students and guardians)'),
  ('results.release', 'Release a held result for an individual student (with reason)');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('school_admin','fees.configure','school'), ('school_admin','fees.approve','school'), ('school_admin','fees.view','school'),
  ('school_admin','exams.manage','school'), ('school_admin','results.publish','school'), ('school_admin','results.view','school'),
  ('school_admin','results.release','school'), ('school_admin','marks.enter','school'),
  ('principal','fees.view','school'), ('principal','fees.approve','school'), ('principal','results.publish','school'),
  ('principal','results.view','school'), ('principal','results.release','school'),
  ('accountant','fees.configure','school'), ('accountant','fees.manage','school'), ('accountant','fees.view','school'),
  ('teacher','marks.enter','assigned'), ('teacher','results.view','assigned'),
  ('student','fees.view','own'), ('student','results.view','own'),
  ('parent','fees.view','linked'), ('parent','fees.pay','linked'), ('parent','results.view','linked')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;

-- Live balance per invoice. Late fines are invoice items (fee head LATE) so
-- payments can be allocated to them; refunds reduce what was paid
-- proportionally; waivers/corrections reduce what is owed.
-- security_invoker keeps row-level security in force through the view.
CREATE VIEW invoice_balance WITH (security_invoker = true) AS
SELECT i.id AS invoice_id, i.tenant_id, i.enrolment_id,
       COALESCE((SELECT sum(ii.amount - ii.discount) FROM invoice_item ii WHERE ii.invoice_id = i.id), 0)::numeric(12,2) AS billed,
       COALESCE((SELECT sum(pa.amount * (1 - COALESCE((SELECT sum(r.amount) FROM refund r WHERE r.transaction_id = t.id AND r.status = 'processed'), 0) / t.amount))
                   FROM payment_allocation pa JOIN invoice_item ii ON ii.id = pa.invoice_item_id JOIN payment_transaction t ON t.id = pa.transaction_id
                  WHERE ii.invoice_id = i.id AND t.status = 'succeeded'), 0)::numeric(12,2) AS paid,
       COALESCE((SELECT sum(a.amount) FROM fee_adjustment a WHERE a.invoice_id = i.id), 0)::numeric(12,2) AS adjusted
  FROM invoice i;
GRANT SELECT ON invoice_balance TO portal_app;
