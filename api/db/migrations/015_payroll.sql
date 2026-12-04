-- =====================================================================
-- 015 — Payroll (SRS 15 "payroll/inventory if separately approved",
-- Release 2). Not full HR: monthly salary for staff already in the portal.
--   * Pay heads (earnings and deductions), per-staff salary structures that
--     take effect from a date (history kept), bank details encrypted.
--   * Salary advances recovered in monthly instalments.
--   * Monthly payroll run: computed from the structure, unpaid absences
--     from staff attendance, part-month for new joiners, instalments and
--     manual adjustments; prepared by one person, approved by another
--     (maker-checker), then marked paid. Payslips for staff, bank sheet and
--     register for the office.
-- Salary data is Confidential (SRS 7.5): only payroll permissions see it;
-- staff see their own paid payslips.
-- =====================================================================

SET search_path = portal, public;

CREATE TABLE pay_head (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  code               text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  name               text NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('earning','deduction')),
  system             boolean NOT NULL DEFAULT false,               -- BASIC, ABSENCE, ADVANCE: worked out by the run
  active             boolean NOT NULL DEFAULT true,
  sort_order         smallint NOT NULL DEFAULT 50,
  UNIQUE (tenant_id, code)
);

CREATE TABLE salary_structure (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  staff_id           uuid NOT NULL REFERENCES staff(id),
  effective_from     date NOT NULL,
  basic              numeric(12,2) NOT NULL CHECK (basic >= 0),
  payment_method     text NOT NULL DEFAULT 'bank' CHECK (payment_method IN ('bank','cash','cheque')),
  bank_name          text,
  account_title      text,
  account_no         bytea,                                        -- encrypted
  account_last4      text,
  note               text,
  created_by         uuid NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (staff_id, effective_from),
  CHECK (payment_method <> 'bank' OR account_no IS NOT NULL)
);

CREATE TABLE salary_structure_line (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  structure_id       uuid NOT NULL REFERENCES salary_structure(id),
  head_id            uuid NOT NULL REFERENCES pay_head(id),
  amount             numeric(12,2) CHECK (amount >= 0),
  percent            numeric(5,2) CHECK (percent > 0 AND percent <= 100),   -- of basic
  PRIMARY KEY (structure_id, head_id),
  CHECK ((amount IS NULL) <> (percent IS NULL))
);

CREATE TABLE salary_advance (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  staff_id           uuid NOT NULL REFERENCES staff(id),
  amount             numeric(12,2) NOT NULL CHECK (amount > 0),
  instalment         numeric(12,2) NOT NULL CHECK (instalment > 0),
  given_on           date NOT NULL,
  start_month        date NOT NULL CHECK (extract(day FROM start_month) = 1),
  recovered          numeric(12,2) NOT NULL DEFAULT 0 CHECK (recovered >= 0),
  reason             text NOT NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','recovered','cancelled')),
  created_by         uuid NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (instalment <= amount),
  CHECK (recovered <= amount)
);
CREATE INDEX salary_advance_staff_idx ON salary_advance (staff_id, status);

CREATE TABLE payroll_run (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  month              date NOT NULL CHECK (extract(day FROM month) = 1),
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','paid','cancelled')),
  prepared_by        uuid NOT NULL REFERENCES app_user(id),
  prepared_at        timestamptz NOT NULL DEFAULT now(),
  approved_by        uuid REFERENCES app_user(id),
  approved_at        timestamptz,
  paid_by            uuid REFERENCES app_user(id),
  paid_at            timestamptz,
  payment_date       date,
  payment_ref        text,
  note               text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payroll_run_month_live ON payroll_run (tenant_id, month) WHERE status <> 'cancelled';

CREATE TABLE payslip (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  run_id             uuid NOT NULL REFERENCES payroll_run(id),
  staff_id           uuid NOT NULL REFERENCES staff(id),
  structure_id       uuid NOT NULL REFERENCES salary_structure(id),
  slip_no            text NOT NULL,
  days_in_month      smallint NOT NULL,
  days_payable       numeric(5,2) NOT NULL,                        -- less than the month for new joiners
  unpaid_days        numeric(5,2) NOT NULL DEFAULT 0,               -- absences without approved leave
  gross              numeric(12,2) NOT NULL DEFAULT 0,
  deductions         numeric(12,2) NOT NULL DEFAULT 0,
  net                numeric(12,2) NOT NULL DEFAULT 0,
  payment_method     text NOT NULL,
  account_last4      text,
  UNIQUE (run_id, staff_id),
  UNIQUE (run_id, slip_no)
);
CREATE INDEX payslip_staff_idx ON payslip (staff_id);

CREATE TABLE payslip_line (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  payslip_id         uuid NOT NULL REFERENCES payslip(id),
  head_id            uuid NOT NULL REFERENCES pay_head(id),
  kind               text NOT NULL CHECK (kind IN ('earning','deduction')),
  amount             numeric(12,2) NOT NULL CHECK (amount >= 0),
  source             text NOT NULL CHECK (source IN ('structure','absence','advance','adjustment')),
  note               text,
  advance_id         uuid REFERENCES salary_advance(id),
  created_by         uuid REFERENCES app_user(id),
  CHECK (source <> 'adjustment' OR note IS NOT NULL)
);
CREATE INDEX payslip_line_slip_idx ON payslip_line (payslip_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pay_head','salary_structure','salary_structure_line','salary_advance','payroll_run','payslip','payslip_line']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON pay_head, salary_advance, payroll_run TO portal_app;
REVOKE DELETE ON pay_head, salary_advance, payroll_run FROM portal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON payslip TO portal_app;                    -- a draft drops staff who left
GRANT SELECT, INSERT ON salary_structure, salary_structure_line TO portal_app;   -- a change is a new structure from a date
REVOKE UPDATE, DELETE ON salary_structure, salary_structure_line FROM portal_app;
GRANT SELECT, INSERT, DELETE ON payslip_line TO portal_app;                     -- recalculated while the run is a draft

INSERT INTO permission (code, description) VALUES
  ('payroll.manage',   'Set salaries, pay heads and advances; prepare monthly payroll; bank sheet and register'),
  ('payroll.approve',  'Approve or reopen a prepared payroll and mark it paid'),
  ('payroll.payslips', 'See own payslips');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('accountant','payroll.manage','school'),
  ('school_admin','payroll.manage','school'), ('school_admin','payroll.approve','school'),
  ('principal','payroll.approve','school'),
  ('school_admin','payroll.payslips','own'), ('principal','payroll.payslips','own'), ('accountant','payroll.payslips','own'),
  ('teacher','payroll.payslips','own'), ('receptionist','payroll.payslips','own'), ('librarian','payroll.payslips','own'),
  ('transport_manager','payroll.payslips','own')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
