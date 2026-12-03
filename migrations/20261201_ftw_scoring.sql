ALTER TABLE ftw_questions
  ADD COLUMN IF NOT EXISTS description text;

ALTER TABLE ftw_question_options
  ADD COLUMN IF NOT EXISTS score integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS requires_note boolean NOT NULL DEFAULT false;

ALTER TABLE ftw_answers
  ADD COLUMN IF NOT EXISTS note text;

ALTER TABLE ftw_submissions
  ADD COLUMN IF NOT EXISTS total_score integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fatigue_status text NOT NULL DEFAULT 'AMAN_BEKERJA',
  ADD COLUMN IF NOT EXISTS scoring_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE ftw_submissions
  ADD CONSTRAINT ftw_submissions_fatigue_status_check
  CHECK (fatigue_status IN ('AMAN_BEKERJA','PENGAWASAN_PRIBADI','PENGAWASAN_PENGAWAS','TIDAK_DAPAT_BEKERJA'));
