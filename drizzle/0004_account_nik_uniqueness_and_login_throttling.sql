-- Enforce a single linked account per personnel NIK.
-- Abort safely when existing data contains duplicates; resolve them manually before retrying.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM user_accounts
    WHERE nik IS NOT NULL
    GROUP BY nik
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot create user_accounts_nik_unique_idx: duplicate NIK values exist. Review user_accounts before retrying.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS user_accounts_nik_unique_idx
  ON user_accounts (nik)
  WHERE nik IS NOT NULL;

-- Persistent, cross-instance login throttling keyed by an HMAC of NIK.
CREATE TABLE IF NOT EXISTS auth_login_attempts (
  nik_hash text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

