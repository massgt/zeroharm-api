CREATE TABLE safety_talk_agendas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  description text,
  speaker_name text NOT NULL,
  speaker_position text,
  event_date date NOT NULL,
  shift text NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  qr_token text NOT NULL UNIQUE,
  created_by_user_id uuid REFERENCES user_accounts(id) ON DELETE SET NULL,
  created_by_role text NOT NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT safety_talk_agendas_shift_check CHECK (shift IN ('DAY','NIGHT','MOBILE')),
  CONSTRAINT safety_talk_agendas_status_check CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  CONSTRAINT safety_talk_agendas_creator_role_check CHECK (created_by_role IN ('admin','pjo','supervisor')),
  CONSTRAINT safety_talk_agendas_title_nonblank CHECK (length(trim(title)) > 0),
  CONSTRAINT safety_talk_agendas_speaker_nonblank CHECK (length(trim(speaker_name)) > 0)
);

CREATE INDEX safety_talk_agendas_date_status_idx ON safety_talk_agendas(event_date, status);
CREATE INDEX safety_talk_agendas_creator_idx ON safety_talk_agendas(created_by_user_id, created_at);

CREATE TABLE safety_talk_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agenda_id uuid NOT NULL REFERENCES safety_talk_agendas(id) ON DELETE CASCADE,
  sequence_no integer NOT NULL,
  question_text text NOT NULL,
  options jsonb NOT NULL,
  correct_option_key text NOT NULL,
  weight numeric(8,2) NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT safety_talk_questions_agenda_sequence_key UNIQUE (agenda_id, sequence_no),
  CONSTRAINT safety_talk_questions_sequence_positive CHECK (sequence_no > 0),
  CONSTRAINT safety_talk_questions_text_nonblank CHECK (length(trim(question_text)) > 0),
  CONSTRAINT safety_talk_questions_weight_positive CHECK (weight > 0),
  CONSTRAINT safety_talk_questions_options_array CHECK (
    jsonb_typeof(options) = 'array' AND jsonb_array_length(options) >= 2
  )
);

CREATE INDEX safety_talk_questions_agenda_idx ON safety_talk_questions(agenda_id, sequence_no);

CREATE TABLE safety_talk_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agenda_id uuid NOT NULL REFERENCES safety_talk_agendas(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES user_accounts(id) ON DELETE RESTRICT,
  nik text NOT NULL,
  participant_name text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  total_weight numeric(10,2) NOT NULL,
  earned_weight numeric(10,2) NOT NULL,
  score_percentage numeric(6,2) NOT NULL,
  CONSTRAINT safety_talk_participants_agenda_user_key UNIQUE (agenda_id, user_id),
  CONSTRAINT safety_talk_participants_agenda_nik_key UNIQUE (agenda_id, nik),
  CONSTRAINT safety_talk_participants_total_weight_positive CHECK (total_weight > 0),
  CONSTRAINT safety_talk_participants_earned_weight_nonnegative CHECK (earned_weight >= 0 AND earned_weight <= total_weight),
  CONSTRAINT safety_talk_participants_score_range CHECK (score_percentage >= 0 AND score_percentage <= 100)
);

CREATE INDEX safety_talk_participants_agenda_submitted_idx ON safety_talk_participants(agenda_id, submitted_at);
CREATE INDEX safety_talk_participants_user_history_idx ON safety_talk_participants(user_id, submitted_at);

CREATE TABLE safety_talk_answers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  participant_id uuid NOT NULL REFERENCES safety_talk_participants(id) ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES safety_talk_questions(id) ON DELETE RESTRICT,
  question_text_snapshot text NOT NULL,
  options_snapshot jsonb NOT NULL,
  selected_option_key text NOT NULL,
  correct_option_key_snapshot text NOT NULL,
  is_correct boolean NOT NULL,
  weight_snapshot numeric(8,2) NOT NULL,
  awarded_weight numeric(8,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT safety_talk_answers_participant_question_key UNIQUE (participant_id, question_id),
  CONSTRAINT safety_talk_answers_weight_nonnegative CHECK (
    weight_snapshot > 0 AND awarded_weight >= 0 AND awarded_weight <= weight_snapshot
  )
);

CREATE INDEX safety_talk_answers_participant_idx ON safety_talk_answers(participant_id);
