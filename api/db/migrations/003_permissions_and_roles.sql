-- =====================================================================
-- 003 — Permission catalogue and system roles (SRS 4.1, 4.2, 4.2.1).
-- System roles have tenant_id NULL and are shared by every school.
-- Schools may add custom roles (FR-ACL-06) that cannot exceed the
-- creator's own permissions.
-- =====================================================================
SET search_path = portal, public;

INSERT INTO permission (code, description) VALUES
  ('platform.tenants.manage', 'Create and manage schools (tenants) and subscriptions'),
  ('dashboard.view',          'See the role dashboard'),
  ('school.view',             'View school profile, campuses, sessions, classes, sections and subjects'),
  ('school.configure',        'Configure school profile, campuses, sessions, classes, sections, subjects, assignments and holidays'),
  ('users.view',              'View user accounts and their roles'),
  ('users.manage',            'Invite, suspend, reactivate and deactivate users; assign roles'),
  ('roles.manage',            'Create and edit custom roles'),
  ('admissions.view',         'View admission inquiries and applications'),
  ('admissions.manage',       'Create and edit inquiries/applications, review, schedule tests'),
  ('admissions.decide',       'Approve, reject or waitlist applications'),
  ('students.view',           'View student profiles (within scope)'),
  ('students.manage',         'Edit student records, guardians, transfers and withdrawals'),
  ('students.restricted',     'View restricted student fields: medical notes and B-form number'),
  ('staff.view',              'View staff records'),
  ('staff.manage',            'Create and edit staff records'),
  ('staff.restricted',        'View restricted staff fields: CNIC number'),
  ('imports.run',             'Import students and staff from templates'),
  ('promotions.run',          'Promote students to the next academic session'),
  ('audit.view',              'View the audit and security log');

INSERT INTO role (tenant_id, code, name, is_system) VALUES
  (NULL, 'super_admin',       'Super Admin',                    true),
  (NULL, 'school_admin',      'School Admin',                   true),
  (NULL, 'principal',         'Principal',                      true),
  (NULL, 'teacher',           'Teacher',                        true),
  (NULL, 'accountant',        'Accountant',                     true),
  (NULL, 'student',           'Student',                        true),
  (NULL, 'parent',            'Parent / Guardian',              true),
  (NULL, 'receptionist',      'Receptionist / Admissions Officer', true),
  (NULL, 'librarian',         'Librarian',                      true),
  (NULL, 'transport_manager', 'Transport Manager',              true);

-- helper: grant(role_code, permission_code, scope)
WITH grants(role_code, permission_code, scope) AS (VALUES
  -- Super Admin (platform)
  ('super_admin', 'platform.tenants.manage', 'platform'),
  ('super_admin', 'dashboard.view',          'platform'),
  ('super_admin', 'audit.view',              'platform'),
  -- School Admin: full within school
  ('school_admin', 'dashboard.view',      'school'),
  ('school_admin', 'school.view',         'school'),
  ('school_admin', 'school.configure',    'school'),
  ('school_admin', 'users.view',          'school'),
  ('school_admin', 'users.manage',        'school'),
  ('school_admin', 'roles.manage',        'school'),
  ('school_admin', 'admissions.view',     'school'),
  ('school_admin', 'admissions.manage',   'school'),
  ('school_admin', 'admissions.decide',   'school'),
  ('school_admin', 'students.view',       'school'),
  ('school_admin', 'students.manage',     'school'),
  ('school_admin', 'students.restricted', 'school'),
  ('school_admin', 'staff.view',          'school'),
  ('school_admin', 'staff.manage',        'school'),
  ('school_admin', 'staff.restricted',    'school'),
  ('school_admin', 'imports.run',         'school'),
  ('school_admin', 'promotions.run',      'school'),
  ('school_admin', 'audit.view',          'school'),
  -- Principal: view + approve
  ('principal', 'dashboard.view',      'school'),
  ('principal', 'school.view',         'school'),
  ('principal', 'users.view',          'school'),
  ('principal', 'admissions.view',     'school'),
  ('principal', 'admissions.decide',   'school'),
  ('principal', 'students.view',       'school'),
  ('principal', 'students.restricted', 'school'),
  ('principal', 'staff.view',          'school'),
  ('principal', 'audit.view',          'school'),
  -- Teacher: assigned classes only
  ('teacher', 'dashboard.view', 'assigned'),
  ('teacher', 'school.view',    'assigned'),
  ('teacher', 'students.view',  'assigned'),
  -- Accountant: limited student view (finance arrives in Phase 3)
  ('accountant', 'dashboard.view', 'school'),
  ('accountant', 'school.view',    'school'),
  ('accountant', 'students.view',  'school'),
  -- Student / Parent
  ('student', 'dashboard.view', 'own'),
  ('student', 'students.view',  'own'),
  ('parent',  'dashboard.view', 'linked'),
  ('parent',  'students.view',  'linked'),
  -- Supporting roles (4.2.1)
  ('receptionist', 'dashboard.view',    'school'),
  ('receptionist', 'school.view',       'school'),
  ('receptionist', 'admissions.view',   'school'),
  ('receptionist', 'admissions.manage', 'school'),
  ('receptionist', 'students.view',     'school'),
  ('librarian', 'dashboard.view', 'school'),
  ('librarian', 'students.view',  'school'),
  ('transport_manager', 'dashboard.view', 'school'),
  ('transport_manager', 'students.view',  'school')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
