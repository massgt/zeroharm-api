ALTER TABLE ftw_submissions
  DROP CONSTRAINT IF EXISTS ftw_submissions_approval_status_check;

ALTER TABLE ftw_submissions
  ADD CONSTRAINT ftw_submissions_approval_status_check
  CHECK (approval_status IN ('QUEUED', 'PENDING', 'APPROVED', 'REJECTED', 'LEGACY', 'NOT_REQUIRED'));
