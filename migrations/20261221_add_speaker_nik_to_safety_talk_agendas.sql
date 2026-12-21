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

CREATE INDEX IF NOT EXISTS safety_talk_agendas_speaker_nik_idx
  ON safety_talk_agendas (speaker_nik, event_date);
