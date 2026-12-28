ALTER TABLE ftw_submissions
  ADD COLUMN IF NOT EXISTS late_reason text;

ALTER TABLE ftw_submissions
  DROP CONSTRAINT IF EXISTS ftw_late_reason_nonblank;

ALTER TABLE ftw_submissions
  ADD CONSTRAINT ftw_late_reason_nonblank
  CHECK (late_reason IS NULL OR length(trim(late_reason)) > 0);
