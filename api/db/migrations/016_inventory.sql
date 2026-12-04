-- =====================================================================
-- 016 — Inventory (SRS 15 "payroll/inventory if separately approved",
-- Release 2). The school's consumable store, not a fixed-asset register:
--   * Items (stationery, cleaning, lab, sports, IT supplies …) with a unit
--     and reorder level; stock held per store location.
--   * Stock ledger, append-only: receipts from suppliers (goods received
--     notes), issues, returns, adjustments with a reason, transfers between
--     stores. Weighted average cost.
--   * Staff requisitions: request → approval (only above a value set by the
--     school) → issue from the store, in part or in full.
--   * Low-stock alerts and reports (stock on hand, consumption, ledger).
-- New role: Store Keeper.
-- =====================================================================

SET search_path = portal, public;

INSERT INTO role (tenant_id, code, name, is_system) VALUES (NULL, 'store_keeper', 'Store Keeper', true);

CREATE TABLE inv_location (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  name               text NOT NULL,
  campus_id          uuid REFERENCES campus(id),
  active             boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, name)
);

CREATE TABLE inv_supplier (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  name               text NOT NULL,
  contact_person     text,
  phone              text,
  email              text,
  address            text,
  ntn                text,                                        -- National Tax Number
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE inv_item (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  code               text NOT NULL,
  name               text NOT NULL,
  category           text NOT NULL,
  unit               text NOT NULL,                               -- pcs, box, ream, packet, litre …
  reorder_level      numeric(12,2) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  description        text,
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

-- Current balance per item and store (kept in step with the ledger, under row locks)
CREATE TABLE inv_stock (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  item_id            uuid NOT NULL REFERENCES inv_item(id),
  location_id        uuid NOT NULL REFERENCES inv_location(id),
  qty                numeric(12,2) NOT NULL DEFAULT 0 CHECK (qty >= 0),
  avg_cost           numeric(12,4) NOT NULL DEFAULT 0 CHECK (avg_cost >= 0),
  PRIMARY KEY (item_id, location_id)
);

CREATE TABLE inv_receipt (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  receipt_no         text NOT NULL,
  supplier_id        uuid REFERENCES inv_supplier(id),
  location_id        uuid NOT NULL REFERENCES inv_location(id),
  received_on        date NOT NULL,
  invoice_no         text,
  total              numeric(12,2) NOT NULL DEFAULT 0,
  note               text,
  created_by         uuid NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, receipt_no)
);

CREATE TABLE inv_requisition (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  req_no             text NOT NULL,
  requested_by       uuid NOT NULL REFERENCES app_user(id),
  staff_id           uuid REFERENCES staff(id),
  location_id        uuid NOT NULL REFERENCES inv_location(id),
  purpose            text NOT NULL,
  needed_by          date,
  status             text NOT NULL CHECK (status IN ('pending','approved','rejected','partly_issued','issued','cancelled')),
  needs_approval     boolean NOT NULL,
  est_value          numeric(12,2) NOT NULL DEFAULT 0,
  decided_by         uuid REFERENCES app_user(id),
  decided_at         timestamptz,
  decision_note      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, req_no)
);
CREATE INDEX inv_requisition_status_idx ON inv_requisition (tenant_id, status);
CREATE INDEX inv_requisition_user_idx ON inv_requisition (requested_by);

CREATE TABLE inv_requisition_line (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  requisition_id     uuid NOT NULL REFERENCES inv_requisition(id),
  item_id            uuid NOT NULL REFERENCES inv_item(id),
  qty_requested      numeric(12,2) NOT NULL CHECK (qty_requested > 0),
  qty_approved       numeric(12,2) CHECK (qty_approved >= 0),
  qty_issued         numeric(12,2) NOT NULL DEFAULT 0 CHECK (qty_issued >= 0),
  UNIQUE (requisition_id, item_id),
  CHECK (qty_approved IS NULL OR qty_approved <= qty_requested),
  CHECK (qty_issued <= coalesce(qty_approved, qty_requested))
);

-- Stock ledger: every change of stock, never edited or deleted
CREATE TABLE inv_movement (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  item_id            uuid NOT NULL REFERENCES inv_item(id),
  location_id        uuid NOT NULL REFERENCES inv_location(id),
  kind               text NOT NULL CHECK (kind IN ('receive','issue','return','adjust','transfer')),
  qty                numeric(12,2) NOT NULL CHECK (qty <> 0),       -- + into the store, − out of it
  unit_cost          numeric(12,4) NOT NULL,
  value              numeric(12,2) NOT NULL,                        -- qty × unit cost (signed)
  balance_after      numeric(12,2) NOT NULL,
  receipt_id         uuid REFERENCES inv_receipt(id),
  requisition_id     uuid REFERENCES inv_requisition(id),
  issued_to_staff_id uuid REFERENCES staff(id),
  department         text,
  transfer_id        uuid,                                          -- pairs the two sides of a transfer
  reason             text,
  created_by         uuid NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'adjust' OR reason IS NOT NULL)
);
CREATE INDEX inv_movement_item_idx ON inv_movement (item_id, created_at);
CREATE INDEX inv_movement_kind_idx ON inv_movement (tenant_id, kind, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inv_location','inv_supplier','inv_item','inv_stock','inv_receipt','inv_requisition','inv_requisition_line','inv_movement']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON inv_location, inv_supplier, inv_item, inv_stock, inv_requisition, inv_requisition_line TO portal_app;
REVOKE DELETE ON inv_location, inv_supplier, inv_item, inv_stock, inv_requisition, inv_requisition_line FROM portal_app;
GRANT SELECT, INSERT ON inv_receipt, inv_movement TO portal_app;                      -- the ledger is append-only
REVOKE UPDATE, DELETE ON inv_receipt, inv_movement FROM portal_app;

INSERT INTO permission (code, description) VALUES
  ('inventory.manage',  'Run the store: items, suppliers, receipts, issues, returns, adjustments and transfers'),
  ('inventory.view',    'See stock, requisitions and inventory reports'),
  ('inventory.approve', 'Approve or reject requisitions above the school''s approval limit'),
  ('inventory.request', 'Request items from the store for own use');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('store_keeper','inventory.manage','school'), ('store_keeper','inventory.view','school'),
  ('store_keeper','dashboard.view','school'), ('store_keeper','notices.view','school'),
  ('store_keeper','staff_attendance.self','own'), ('store_keeper','payroll.payslips','own'),
  ('school_admin','inventory.manage','school'), ('school_admin','inventory.view','school'), ('school_admin','inventory.approve','school'),
  ('principal','inventory.view','school'), ('principal','inventory.approve','school'),
  ('accountant','inventory.view','school'), ('accountant','inventory.request','own'),
  ('teacher','inventory.request','own'), ('receptionist','inventory.request','own'),
  ('librarian','inventory.request','own'), ('transport_manager','inventory.request','own')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
