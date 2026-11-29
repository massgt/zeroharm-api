ALTER TABLE team_members
  DROP CONSTRAINT IF EXISTS team_members_access_role_check;

ALTER TABLE team_members
  ADD CONSTRAINT team_members_access_role_check
  CHECK (
    access_role IS NULL OR
    access_role IN ('hse', 'pjo', 'supervisor', 'te', 'crew', 'operator', 'worker')
  );
