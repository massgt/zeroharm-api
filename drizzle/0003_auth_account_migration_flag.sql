ALTER TABLE user_accounts
  ADD COLUMN IF NOT EXISTS auth_migrated boolean NOT NULL DEFAULT false;

-- Existing accounts linked to a personnel NIK are migrated safely on their first
-- NIK-password login. Account IDs and all linked P5M/FTW submissions are retained.
