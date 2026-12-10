-- =====================================================================
-- 018 — Books & notes (digital library for staff).
-- Teachers upload books, notes, worksheets and past papers (PDF, Word,
-- PowerPoint or pictures). Every teacher, the Principal, the School Admin
-- and the Librarian can browse, search and download them in the portal.
-- A teacher edits or removes their own uploads; the School Admin and the
-- Principal can remove anyone's. Removal hides the item (removed_at) so the
-- audit trail and download count are kept. Files are malware-scanned like
-- every other upload; downloads use short-lived signed links.
-- =====================================================================
SET search_path = portal, public;

-- PowerPoint slides are allowed for this library (sniffed as a ZIP container like Word files).
ALTER TABLE stored_file DROP CONSTRAINT IF EXISTS stored_file_mime_type_check;
ALTER TABLE stored_file ADD CONSTRAINT stored_file_mime_type_check CHECK (mime_type IN ('application/pdf','image/jpeg','image/png',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation','video/mp4','audio/mp4'));

CREATE TABLE teaching_resource (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  kind           text NOT NULL CHECK (kind IN ('book','notes','worksheet','past_paper','other')),
  title          text NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 200),
  author         text CHECK (author IS NULL OR length(author) <= 150),
  description    text CHECK (description IS NULL OR length(description) <= 1000),
  subject_id     uuid REFERENCES subject(id),
  class_name     text CHECK (class_name IS NULL OR length(class_name) <= 60),  -- "Class 6": the same level on every campus
  file_id        uuid NOT NULL UNIQUE REFERENCES stored_file(id),
  uploaded_by    uuid NOT NULL REFERENCES app_user(id),
  download_count integer NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  removed_at     timestamptz,
  removed_by     uuid REFERENCES app_user(id)
);
CREATE INDEX teaching_resource_list_idx ON teaching_resource (tenant_id, created_at DESC) WHERE removed_at IS NULL;
CREATE INDEX teaching_resource_owner_idx ON teaching_resource (uploaded_by);

ALTER TABLE teaching_resource ENABLE ROW LEVEL SECURITY;
ALTER TABLE teaching_resource FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON teaching_resource
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

GRANT SELECT, INSERT, UPDATE ON teaching_resource TO portal_app;
REVOKE DELETE ON teaching_resource FROM portal_app;                   -- removal is a soft delete

INSERT INTO permission (code, description) VALUES
  ('resources.view',   'Browse and download books and notes shared by teachers'),
  ('resources.share',  'Upload books and notes, and edit or remove own uploads'),
  ('resources.manage', 'Remove any book or note from the library');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('teacher','resources.view','school'), ('teacher','resources.share','own'),
  ('librarian','resources.view','school'), ('librarian','resources.share','own'),
  ('principal','resources.view','school'), ('principal','resources.share','own'), ('principal','resources.manage','school'),
  ('school_admin','resources.view','school'), ('school_admin','resources.share','own'), ('school_admin','resources.manage','school')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
