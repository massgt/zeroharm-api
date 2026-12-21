-- Next Release: persist the employee NIK assigned as Safety Talk speaker.
-- Run this migration against the preview database before deploying the matching API.
ALTER TABLE safety_talk_agendas
  ADD COLUMN IF NOT EXISTS speaker_nik text;

DO $$
BEGIN
  ALTER TABLE safety_talk_agendas
    ADD CONSTRAINT safety_talk_agendas_speaker_nik_fk
    FOREIGN KEY (speaker_nik)
    REFERENCES team_members(nik)
    ON UPDATE CASCADE
    ON DELETE SET NULL;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Backfill only names that match exactly one active employee; ambiguous legacy names remain unassigned.
UPDATE safety_talk_agendas AS agenda
SET speaker_nik = matched.nik
FROM (
  SELECT lower(trim(name)) AS normalized_name, min(nik) AS nik
  FROM team_members
  WHERE is_active = true
  GROUP BY lower(trim(name))
  HAVING count(*) = 1
) AS matched
WHERE agenda.speaker_nik IS NULL
  AND lower(trim(agenda.speaker_name)) = matched.normalized_name;

CREATE INDEX IF NOT EXISTS safety_talk_agendas_speaker_nik_idx
  ON safety_talk_agendas (speaker_nik, event_date);

-- Server-side Post Test attempt timing.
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
  ON safety_talk_attempts (user_id, started_at);
