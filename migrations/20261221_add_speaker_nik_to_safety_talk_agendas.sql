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
