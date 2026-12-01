ALTER TABLE team_members
  ADD COLUMN IF NOT EXISTS access_role text;

ALTER TABLE team_members
  ADD CONSTRAINT team_members_access_role_check
  CHECK (access_role IS NULL OR access_role IN ('hse', 'pjo', 'supervisor', 'te', 'crew', 'operator', 'worker'));

CREATE INDEX IF NOT EXISTS team_members_access_role_idx
  ON team_members (access_role, is_active);
