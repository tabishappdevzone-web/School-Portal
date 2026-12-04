-- =====================================================================
-- 012 — Online quizzes (Release 2). The SRS lists quizzes as an optional
-- Release 2 module without functional requirements; the scope here follows the
-- platform's conventions and is documented in the README:
--   * a subject teacher builds a quiz for one or more of their sections, with
--     single/multiple choice, true/false, short answer (auto-marked) and long
--     answer (marked by the teacher) questions;
--   * students take it in an open window, optionally timed, with the deadline
--     enforced on the server and expired attempts submitted automatically;
--   * correct answers never leave the server before results are released;
--   * students and their guardians see the score after submission or after the
--     quiz closes, as the teacher chooses; Principal and School Admin oversee.
-- =====================================================================
SET search_path = portal, public;

CREATE TABLE quiz (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  session_id         uuid NOT NULL REFERENCES academic_session(id),
  subject_id         uuid NOT NULL REFERENCES subject(id),
  title              text NOT NULL,
  instructions       text,
  opens_at           timestamptz NOT NULL,
  closes_at          timestamptz NOT NULL,
  time_limit_min     int CHECK (time_limit_min BETWEEN 1 AND 300),     -- NULL = untimed within the window
  max_attempts       int NOT NULL DEFAULT 1 CHECK (max_attempts BETWEEN 1 AND 5),
  shuffle_questions  boolean NOT NULL DEFAULT false,
  shuffle_options    boolean NOT NULL DEFAULT false,
  release_results    text NOT NULL DEFAULT 'after_submit' CHECK (release_results IN ('after_submit','after_close')),
  show_answers       boolean NOT NULL DEFAULT true,                    -- correct answers and explanations shown with results
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  published_at       timestamptz,
  results_sent_at    timestamptz,                                      -- after-close results notification sent
  created_by         uuid NOT NULL REFERENCES app_user(id),
  owner_staff_id     uuid REFERENCES staff(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (closes_at > opens_at)
);
CREATE INDEX quiz_open_idx ON quiz (tenant_id, status, closes_at);

CREATE TABLE quiz_section (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  quiz_id            uuid NOT NULL REFERENCES quiz(id),
  section_id         uuid NOT NULL REFERENCES section(id),
  PRIMARY KEY (quiz_id, section_id)
);
CREATE INDEX quiz_section_section_idx ON quiz_section (section_id);

-- options: [{id, text}]; answer key (never sent to students before results):
--   single / true_false: ["<option id>"]  (true_false options are "true"/"false")
--   multiple:            ["<id>", ...]    (all and only these for full marks)
--   short:               ["accepted answer", ...] compared trimmed, case- and space-insensitive
--   long:                NULL (teacher marks)
CREATE TABLE quiz_question (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  quiz_id            uuid NOT NULL REFERENCES quiz(id),
  seq                int NOT NULL CHECK (seq >= 1),
  kind               text NOT NULL CHECK (kind IN ('single','multiple','true_false','short','long')),
  prompt             text NOT NULL,
  options            jsonb NOT NULL DEFAULT '[]',
  answer_key         jsonb,
  marks              numeric(5,2) NOT NULL CHECK (marks > 0 AND marks <= 100),
  explanation        text,
  active             boolean NOT NULL DEFAULT true,                    -- removed questions stay for history but are not asked
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quiz_question_quiz_idx ON quiz_question (quiz_id, seq);

CREATE TABLE quiz_attempt (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  quiz_id            uuid NOT NULL REFERENCES quiz(id),
  student_id         uuid NOT NULL REFERENCES student(id),
  section_id         uuid NOT NULL REFERENCES section(id),
  attempt_no         int NOT NULL CHECK (attempt_no >= 1),
  layout             jsonb NOT NULL,                                   -- [{q: question id, o: [option ids in shown order]}]
  started_at         timestamptz NOT NULL DEFAULT now(),
  deadline_at        timestamptz NOT NULL,                             -- min(start + time limit, quiz close)
  submitted_at       timestamptz,
  auto_submitted     boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','graded')),
  score              numeric(7,2),
  max_score          numeric(7,2) NOT NULL,
  result_notified    boolean NOT NULL DEFAULT false,
  UNIQUE (quiz_id, student_id, attempt_no)
);
CREATE UNIQUE INDEX quiz_attempt_open_uq ON quiz_attempt (quiz_id, student_id) WHERE status = 'in_progress';
CREATE INDEX quiz_attempt_deadline_idx ON quiz_attempt (tenant_id, deadline_at) WHERE status = 'in_progress';

CREATE TABLE quiz_answer (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  attempt_id         uuid NOT NULL REFERENCES quiz_attempt(id),
  question_id        uuid NOT NULL REFERENCES quiz_question(id),
  response           jsonb,                                            -- ["id", ...] for choice, "text" for short/long
  is_correct         boolean,
  marks_awarded      numeric(5,2),                                     -- NULL = long answer awaiting marking
  feedback           text,
  marked_by          uuid REFERENCES app_user(id),
  marked_at          timestamptz,
  saved_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (attempt_id, question_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['quiz','quiz_section','quiz_question','quiz_attempt','quiz_answer']
  LOOP
    EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON portal.%I
                     USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
                     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON quiz, quiz_question, quiz_attempt, quiz_answer TO portal_app;
REVOKE DELETE ON quiz, quiz_question, quiz_attempt, quiz_answer FROM portal_app;
-- Sections of a draft quiz can be changed; rows are replaced.
GRANT SELECT, INSERT, DELETE ON quiz_section TO portal_app;

INSERT INTO permission (code, description) VALUES
  ('quizzes.manage', 'Create, publish and mark online quizzes for assigned sections'),
  ('quizzes.view',   'See quizzes and results (assigned sections, own, linked children or school-wide)'),
  ('quizzes.take',   'Attempt online quizzes');

WITH grants(role_code, permission_code, scope) AS (VALUES
  ('teacher','quizzes.manage','assigned'), ('teacher','quizzes.view','assigned'),
  ('principal','quizzes.view','school'), ('school_admin','quizzes.view','school'),
  ('student','quizzes.take','own'), ('student','quizzes.view','own'),
  ('parent','quizzes.view','linked')
)
INSERT INTO role_permission (role_id, permission_code, scope)
SELECT r.id, g.permission_code, g.scope
FROM grants g JOIN role r ON r.code = g.role_code AND r.tenant_id IS NULL;
