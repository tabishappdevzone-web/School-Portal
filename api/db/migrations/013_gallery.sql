-- =====================================================================
-- 013 — Event photo gallery (SRS FR-NOT-08, Release 2): albums for the whole
-- school or chosen sections; photos tagged with the students who appear in
-- them; guardians' photo consent (yes/no, timestamped, consent text version
-- kept); publication only after approval by the Principal or School Admin
-- (someone other than the person who submitted it); a photo of a student
-- without current "yes" consent is never shown to families; families can
-- report a photo, which hides it until the school reviews it.
-- =====================================================================
SET search_path = portal, public;

CREATE TABLE gallery_album (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  title              text NOT NULL,
  description        text,
  event_date         date NOT NULL,
  school_wide        boolean NOT NULL DEFAULT false,               -- false = only the sections in gallery_album_section
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','published','archived')),
  review_note        text,                                         -- last approval/rejection note
  submitted_by       uuid REFERENCES app_user(id),
  submitted_at       timestamptz,
  reviewed_by        uuid REFERENCES app_user(id),
  reviewed_at        timestamptz,
  published_at       timestamptz,
  cover_photo_id     uuid,
  created_by         uuid NOT NULL REFERENCES app_user(id),
  owner_staff_id     uuid REFERENCES staff(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gallery_album_status_idx ON gallery_album (tenant_id, status, event_date DESC);

CREATE TABLE gallery_album_section (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  album_id           uuid NOT NULL REFERENCES gallery_album(id),
  section_id         uuid NOT NULL REFERENCES section(id),
  PRIMARY KEY (album_id, section_id)
);
CREATE INDEX gallery_album_section_idx ON gallery_album_section (section_id);

CREATE TABLE gallery_photo (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  album_id           uuid NOT NULL REFERENCES gallery_album(id),
  file_id            uuid NOT NULL UNIQUE REFERENCES stored_file(id),
  caption            text,
  seq                int NOT NULL DEFAULT 1,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','hidden','removed')),  -- hidden = reported, waiting for review
  uploaded_by        uuid NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gallery_photo_album_idx ON gallery_photo (album_id, seq);

-- Students who can be recognised in the photo. Untagged photos are those the uploader confirmed show no identifiable student.
CREATE TABLE gallery_photo_student (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  photo_id           uuid NOT NULL REFERENCES gallery_photo(id),
  student_id         uuid NOT NULL REFERENCES student(id),
  PRIMARY KEY (photo_id, student_id)
);
CREATE INDEX gallery_photo_student_idx ON gallery_photo_student (student_id);

-- Photo consent history per student; the latest record is the current decision (like messaging consent).
CREATE TABLE gallery_consent (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  student_id         uuid NOT NULL REFERENCES student(id),
  decision           text NOT NULL CHECK (decision IN ('yes','no')),
  text_version       text NOT NULL,
  source             text NOT NULL CHECK (source IN ('portal','office')),
  guardian_id        uuid REFERENCES guardian(id),
  evidence           text,                                         -- office entries: what was seen (signed form, phone call …)
  decided_by         uuid NOT NULL REFERENCES app_user(id),
  decided_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (source = 'portal' OR evidence IS NOT NULL)
);
CREATE INDEX gallery_consent_student_idx ON gallery_consent (student_id, decided_at DESC);

CREATE TABLE gallery_report (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  photo_id           uuid NOT NULL REFERENCES gallery_photo(id),
  reason             text NOT NULL,
  reported_by        uuid NOT NULL REFERENCES app_user(id),
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open','kept','removed')),
  resolution_note    text,
  resolved_by        uuid REFERENCES app_user(id),
  resolved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gallery_report_open_idx ON gallery_report (tenant_id, status);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gallery_album','gallery_album_section','gallery_photo','gallery_photo_student','gallery_consent','gallery_report']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON gallery_album, gallery_photo, gallery_report TO portal_app;
REVOKE DELETE ON gallery_album, gallery_photo, gallery_report FROM portal_app;
GRANT SELECT, INSERT ON gallery_consent TO portal_app;                     -- history is append-only
REVOKE UPDATE, DELETE ON gallery_consent FROM portal_app;
GRANT SELECT, INSERT, DELETE ON gallery_album_section, gallery_photo_student TO portal_app;   -- replaced while editing

INSERT INTO permission (code, description) VALUES
  ('gallery.manage',  'Create photo albums for own sections (or the whole school), upload and tag photos, submit for approval'),
  ('gallery.approve', 'Approve or reject photo albums, review reported photos, record photo consent from the office'),
  ('gallery.view',    'See published photo albums (own sections, own, linked children or school-wide)');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('teacher','gallery.manage','assigned'), ('teacher','gallery.view','assigned'),
  ('school_admin','gallery.manage','school'), ('school_admin','gallery.approve','school'), ('school_admin','gallery.view','school'),
  ('principal','gallery.approve','school'), ('principal','gallery.view','school'),
  ('student','gallery.view','own'), ('parent','gallery.view','linked')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
