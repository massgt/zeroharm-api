-- Additive alignment for the Safety Talk schema used by the current API.
-- Safe to apply more than once; does not drop or rewrite existing data.

ALTER TABLE safety_talk_agendas
  ADD COLUMN IF NOT EXISTS speaker_nik text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'safety_talk_agendas_speaker_nik_team_members_fk'
  ) THEN
    ALTER TABLE safety_talk_agendas
      ADD CONSTRAINT safety_talk_agendas_speaker_nik_team_members_fk
      FOREIGN KEY (speaker_nik) REFERENCES team_members(nik)
      ON UPDATE CASCADE ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS safety_talk_agendas_speaker_nik_idx
  ON safety_talk_agendas(speaker_nik, event_date);

ALTER TABLE safety_talk_participants
  ADD COLUMN IF NOT EXISTS duration_seconds integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS safety_talk_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agenda_id uuid NOT NULL REFERENCES safety_talk_agendas(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  nik text NOT NULL,
  participant_name text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT safety_talk_attempts_agenda_user_key UNIQUE (agenda_id, user_id),
  CONSTRAINT safety_talk_attempts_agenda_nik_key UNIQUE (agenda_id, nik)
);

CREATE INDEX IF NOT EXISTS safety_talk_attempts_user_history_idx
  ON safety_talk_attempts(user_id, started_at);
