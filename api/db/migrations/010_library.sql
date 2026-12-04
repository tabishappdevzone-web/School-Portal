-- =====================================================================
-- 010 — Library (SRS 5.14, Release 2): book catalogue with copies and rack
-- location, duplicate-ISBN handling (FR-LIB-01); issue/return to students and
-- staff with due dates, renewals, fines, lost books and overdue reminders,
-- with the full transaction history kept (FR-LIB-02).
-- =====================================================================
SET search_path = portal, public;

-- One catalogue record per title. An ISBN may appear only once per school; more
-- copies of the same ISBN are added to the existing record (FR-LIB-01 "duplicate ISBN handling").
CREATE TABLE library_book (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  isbn            text CHECK (isbn ~ '^[0-9]{9}[0-9X]$' OR isbn ~ '^[0-9]{13}$'),   -- normalised ISBN-10/13, NULL for books without one
  title           text NOT NULL,
  author          text NOT NULL,
  publisher       text,
  published_year  int CHECK (published_year BETWEEN 1450 AND 2100),
  category        text,
  language        text NOT NULL DEFAULT 'English',
  rack            text,                                   -- rack / shelf location
  price           numeric(10,2) CHECK (price >= 0),       -- replacement charge if a copy is lost
  notes           text,
  archived        boolean NOT NULL DEFAULT false,
  created_by      uuid REFERENCES app_user(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX library_book_isbn_uq ON library_book (tenant_id, isbn) WHERE isbn IS NOT NULL;
CREATE INDEX library_book_title_idx ON library_book (tenant_id, lower(title));

-- Each physical copy has its own accession number (printed on the spine label / barcode).
CREATE TABLE library_copy (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  book_id         uuid NOT NULL REFERENCES library_book(id),
  accession_no    text NOT NULL,
  status          text NOT NULL DEFAULT 'available' CHECK (status IN ('available','issued','lost','damaged','withdrawn')),
  acquired_on     date NOT NULL DEFAULT current_date,
  condition_note  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, accession_no)
);
CREATE INDEX library_copy_book_idx ON library_copy (book_id);

-- Loans are never deleted: returned and lost loans remain as the transaction history.
CREATE TABLE library_loan (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  copy_id           uuid NOT NULL REFERENCES library_copy(id),
  book_id           uuid NOT NULL REFERENCES library_book(id),
  borrower_kind     text NOT NULL CHECK (borrower_kind IN ('student','staff')),
  student_id        uuid REFERENCES student(id),
  staff_id          uuid REFERENCES staff(id),
  issued_on         date NOT NULL,
  due_on            date NOT NULL,
  returned_on       date,
  renewals          int NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','returned','lost')),
  return_condition  text CHECK (return_condition IN ('ok','damaged')),
  issued_by         uuid NOT NULL REFERENCES app_user(id),
  returned_by       uuid REFERENCES app_user(id),
  -- Fine: overdue days × daily rate (capped), or the replacement charge for a lost copy.
  fine_amount       numeric(10,2) NOT NULL DEFAULT 0 CHECK (fine_amount >= 0),
  fine_status       text NOT NULL DEFAULT 'none' CHECK (fine_status IN ('none','due','paid','waived')),
  fine_receipt_no   text,
  fine_settled_on   date,
  fine_settled_by   uuid REFERENCES app_user(id),
  fine_waive_reason text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((borrower_kind = 'student' AND student_id IS NOT NULL AND staff_id IS NULL)
      OR (borrower_kind = 'staff' AND staff_id IS NOT NULL AND student_id IS NULL)),
  CHECK (due_on >= issued_on),
  CHECK (fine_status <> 'waived' OR fine_waive_reason IS NOT NULL)
);
-- A copy can be out on only one loan at a time.
CREATE UNIQUE INDEX library_loan_open_copy_uq ON library_loan (copy_id) WHERE status = 'issued';
CREATE INDEX library_loan_student_idx ON library_loan (student_id) WHERE student_id IS NOT NULL;
CREATE INDEX library_loan_staff_idx ON library_loan (staff_id) WHERE staff_id IS NOT NULL;
CREATE INDEX library_loan_due_idx ON library_loan (tenant_id, due_on) WHERE status = 'issued';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['library_book','library_copy','library_loan']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON library_book, library_copy, library_loan TO portal_app;
REVOKE DELETE ON library_book, library_copy, library_loan FROM portal_app;

INSERT INTO permission (code, description) VALUES
  ('library.manage', 'Catalogue books, issue and return, collect or waive library fines, library settings'),
  ('library.view',   'View the library catalogue, loans and reports');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('librarian','library.manage','school'), ('librarian','library.view','school'),
  ('school_admin','library.manage','school'), ('school_admin','library.view','school'),
  ('principal','library.view','school')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
