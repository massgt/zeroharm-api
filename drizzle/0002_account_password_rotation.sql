ALTER TABLE user_accounts
  ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;

-- Keep existing operational submissions and account IDs intact.
-- Existing accounts are not automatically reset or recreated.
