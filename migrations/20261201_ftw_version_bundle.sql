ALTER TABLE ftw_submissions
  ADD COLUMN IF NOT EXISTS questionnaire_version_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[];
