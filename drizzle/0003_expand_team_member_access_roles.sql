ALTER TABLE team_members
  DROP CONSTRAINT IF EXISTS team_members_access_role_check;

ALTER TABLE team_members
  ADD CONSTRAINT team_members_access_role_check
  CHECK (
    access_role IS NULL OR
    access_role IN ('hse', 'pjo', 'supervisor', 'te', 'crew', 'operator', 'worker')
  );

-- Safely backfill roles that can be inferred from existing SAP master-data flags.
-- Crew/other non-SAP personnel remain unassigned until their role is confirmed via Master Data import.
UPDATE team_members
SET access_role = CASE
  WHEN is_pjo THEN 'pjo'
  WHEN is_hse THEN 'hse'
  WHEN is_sap_participant THEN 'supervisor'
  ELSE access_role
END
WHERE access_role IS NULL
  AND (is_pjo OR is_hse OR is_sap_participant);
