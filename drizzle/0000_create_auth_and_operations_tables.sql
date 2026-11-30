-- Create the account, audit, P5M, and FTW tables declared in src/db/schema/operations.ts.
-- Safe for the current local database: existing operational tables and records are not dropped or rewritten.
-- Requires the base schema containing team_members.
-- This is numbered 0000 so user_accounts exists before dependent migrations 0002 and 0004.
-- The team_members role migrations (0001 and 0003) may be applied after this file.

BEGIN;

ALTER TABLE team_members
  ADD COLUMN IF NOT EXISTS ftw_category text NOT NULL DEFAULT 'GENERAL';

CREATE TABLE IF NOT EXISTS user_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL,
  nik text,
  is_active boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  CONSTRAINT user_accounts_username_unique UNIQUE (username),
  CONSTRAINT user_accounts_nik_team_members_nik_fk
    FOREIGN KEY (nik) REFERENCES team_members(nik)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT user_accounts_role_check
    CHECK (role IN ('admin','pjo','supervisor','hse','te','technician','worker')),
  CONSTRAINT user_accounts_role_nik_check
    CHECK ((role = 'worker' AND nik IS NOT NULL) OR role <> 'worker')
);

CREATE UNIQUE INDEX IF NOT EXISTS user_accounts_nik_unique_idx
  ON user_accounts (nik)
  WHERE nik IS NOT NULL;

CREATE INDEX IF NOT EXISTS user_accounts_role_active_idx
  ON user_accounts (role, is_active);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  actor_user_id uuid,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_logs_actor_user_id_user_accounts_id_fk
    FOREIGN KEY (actor_user_id) REFERENCES user_accounts(id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS audit_logs_entity_idx
  ON audit_logs (entity_type, entity_id, created_at);

CREATE INDEX IF NOT EXISTS audit_logs_actor_idx
  ON audit_logs (actor_user_id, created_at);

CREATE TABLE IF NOT EXISTS p5m_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_date date NOT NULL,
  title text NOT NULL DEFAULT 'Jadwal P5M',
  notes text,
  status text NOT NULL DEFAULT 'published',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT p5m_schedules_schedule_date_unique UNIQUE (schedule_date),
  CONSTRAINT p5m_schedules_created_by_user_accounts_id_fk
    FOREIGN KEY (created_by) REFERENCES user_accounts(id)
    ON DELETE SET NULL,
  CONSTRAINT p5m_schedules_status_check
    CHECK (status IN ('draft','published','archived'))
);

CREATE INDEX IF NOT EXISTS p5m_schedules_date_idx
  ON p5m_schedules (schedule_date);

CREATE INDEX IF NOT EXISTS p5m_schedules_created_by_idx
  ON p5m_schedules (created_by);

CREATE TABLE IF NOT EXISTS p5m_schedule_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL,
  sequence_no integer NOT NULL,
  activity_title text NOT NULL,
  activity_detail text,
  location text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT p5m_schedule_items_schedule_id_p5m_schedules_id_fk
    FOREIGN KEY (schedule_id) REFERENCES p5m_schedules(id)
    ON DELETE CASCADE,
  CONSTRAINT p5m_schedule_items_schedule_sequence_key
    UNIQUE (schedule_id, sequence_no),
  CONSTRAINT p5m_schedule_items_sequence_check
    CHECK (sequence_no > 0)
);

CREATE INDEX IF NOT EXISTS p5m_schedule_items_schedule_idx
  ON p5m_schedule_items (schedule_id, sequence_no);

CREATE TABLE IF NOT EXISTS p5m_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL,
  supervisor_user_id uuid NOT NULL,
  shift text NOT NULL,
  late_reason text,
  notes text,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT p5m_submissions_schedule_id_p5m_schedules_id_fk
    FOREIGN KEY (schedule_id) REFERENCES p5m_schedules(id)
    ON DELETE RESTRICT,
  CONSTRAINT p5m_submissions_supervisor_user_id_user_accounts_id_fk
    FOREIGN KEY (supervisor_user_id) REFERENCES user_accounts(id)
    ON DELETE RESTRICT,
  CONSTRAINT p5m_submissions_schedule_supervisor_shift_key
    UNIQUE (schedule_id, supervisor_user_id, shift),
  CONSTRAINT p5m_submissions_shift_check
    CHECK (shift IN ('DAY','NIGHT')),
  CONSTRAINT p5m_late_reason_nonblank
    CHECK (late_reason IS NULL OR length(trim(late_reason)) > 0)
);

CREATE INDEX IF NOT EXISTS p5m_submissions_schedule_idx
  ON p5m_submissions (schedule_id, shift);

CREATE INDEX IF NOT EXISTS p5m_submissions_supervisor_idx
  ON p5m_submissions (supervisor_user_id, submitted_at);

CREATE TABLE IF NOT EXISTS p5m_submission_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL,
  schedule_item_id uuid NOT NULL,
  is_compliant boolean NOT NULL,
  actual_title text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT p5m_submission_items_submission_id_p5m_submissions_id_fk
    FOREIGN KEY (submission_id) REFERENCES p5m_submissions(id)
    ON DELETE CASCADE,
  CONSTRAINT p5m_submission_items_schedule_item_id_p5m_schedule_items_id_fk
    FOREIGN KEY (schedule_item_id) REFERENCES p5m_schedule_items(id)
    ON DELETE RESTRICT,
  CONSTRAINT p5m_submission_items_submission_schedule_item_key
    UNIQUE (submission_id, schedule_item_id),
  CONSTRAINT p5m_noncompliant_actual_title
    CHECK (is_compliant = true OR (actual_title IS NOT NULL AND length(trim(actual_title)) > 0))
);

CREATE INDEX IF NOT EXISTS p5m_submission_items_submission_idx
  ON p5m_submission_items (submission_id);

CREATE INDEX IF NOT EXISTS p5m_submission_items_schedule_item_id_idx
  ON p5m_submission_items (schedule_item_id);

CREATE TABLE IF NOT EXISTS ftw_questionnaire_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL,
  version_no integer NOT NULL,
  title text NOT NULL,
  description text,
  is_active boolean NOT NULL DEFAULT false,
  effective_from date,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ftw_questionnaire_versions_category_version_key
    UNIQUE (category, version_no),
  CONSTRAINT ftw_questionnaire_versions_created_by_user_accounts_id_fk
    FOREIGN KEY (created_by) REFERENCES user_accounts(id)
    ON DELETE SET NULL,
  CONSTRAINT ftw_questionnaire_category_check
    CHECK (category IN ('GENERAL','DRIVER','NON_DRIVER')),
  CONSTRAINT ftw_questionnaire_version_positive
    CHECK (version_no > 0)
);

CREATE INDEX IF NOT EXISTS ftw_questionnaire_versions_created_by_idx
  ON ftw_questionnaire_versions (created_by);

CREATE TABLE IF NOT EXISTS ftw_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL,
  sequence_no integer NOT NULL,
  question_text text NOT NULL,
  answer_type text NOT NULL,
  is_required boolean NOT NULL DEFAULT true,
  help_text text,
  CONSTRAINT ftw_questions_version_id_ftw_questionnaire_versions_id_fk
    FOREIGN KEY (version_id) REFERENCES ftw_questionnaire_versions(id)
    ON DELETE CASCADE,
  CONSTRAINT ftw_questions_version_sequence_key
    UNIQUE (version_id, sequence_no),
  CONSTRAINT ftw_questions_sequence_check
    CHECK (sequence_no > 0),
  CONSTRAINT ftw_questions_answer_type_check
    CHECK (answer_type IN ('BOOLEAN','SINGLE_CHOICE','MULTIPLE_CHOICE','TEXT','NUMBER'))
);

CREATE INDEX IF NOT EXISTS ftw_questions_version_idx
  ON ftw_questions (version_id, sequence_no);

CREATE TABLE IF NOT EXISTS ftw_question_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL,
  sequence_no integer NOT NULL,
  option_label text NOT NULL,
  option_value text NOT NULL,
  CONSTRAINT ftw_question_options_question_id_ftw_questions_id_fk
    FOREIGN KEY (question_id) REFERENCES ftw_questions(id)
    ON DELETE CASCADE,
  CONSTRAINT ftw_question_options_question_sequence_key
    UNIQUE (question_id, sequence_no),
  CONSTRAINT ftw_question_options_question_value_key
    UNIQUE (question_id, option_value)
);

CREATE TABLE IF NOT EXISTS ftw_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  nik text NOT NULL,
  event_date date NOT NULL,
  shift text NOT NULL,
  category text NOT NULL,
  questionnaire_version_id uuid NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ftw_submissions_user_id_user_accounts_id_fk
    FOREIGN KEY (user_id) REFERENCES user_accounts(id)
    ON DELETE RESTRICT,
  CONSTRAINT ftw_submissions_nik_team_members_nik_fk
    FOREIGN KEY (nik) REFERENCES team_members(nik)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT ftw_submissions_questionnaire_version_id_ftw_questionnaire_versions_id_fk
    FOREIGN KEY (questionnaire_version_id) REFERENCES ftw_questionnaire_versions(id)
    ON DELETE RESTRICT,
  CONSTRAINT ftw_submissions_nik_date_shift_key
    UNIQUE (nik, event_date, shift),
  CONSTRAINT ftw_submissions_shift_check
    CHECK (shift IN ('DAY','NIGHT')),
  CONSTRAINT ftw_submissions_category_check
    CHECK (category IN ('GENERAL','DRIVER','NON_DRIVER'))
);

CREATE INDEX IF NOT EXISTS ftw_submissions_user_history_idx
  ON ftw_submissions (user_id, event_date);

CREATE INDEX IF NOT EXISTS ftw_submissions_date_idx
  ON ftw_submissions (event_date, shift);

CREATE INDEX IF NOT EXISTS ftw_submissions_questionnaire_version_id_idx
  ON ftw_submissions (questionnaire_version_id);

CREATE TABLE IF NOT EXISTS ftw_answers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL,
  question_id uuid NOT NULL,
  answer_boolean boolean,
  answer_text text,
  answer_number numeric,
  selected_option_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ftw_answers_submission_id_ftw_submissions_id_fk
    FOREIGN KEY (submission_id) REFERENCES ftw_submissions(id)
    ON DELETE CASCADE,
  CONSTRAINT ftw_answers_question_id_ftw_questions_id_fk
    FOREIGN KEY (question_id) REFERENCES ftw_questions(id)
    ON DELETE RESTRICT,
  CONSTRAINT ftw_answers_submission_question_key
    UNIQUE (submission_id, question_id)
);

CREATE INDEX IF NOT EXISTS ftw_answers_submission_idx
  ON ftw_answers (submission_id);

CREATE INDEX IF NOT EXISTS ftw_answers_question_id_idx
  ON ftw_answers (question_id);

COMMIT;
