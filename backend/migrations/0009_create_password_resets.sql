-- 0009_create_password_resets.sql
--
-- Backs the self-service "Forgot password?" link on the login screen
-- (frontend/legacy/index.html) and the two endpoints that serve it,
-- POST /api/auth/forgot-password and POST /api/auth/reset-password.
--
-- Until now the only way to recover an account was PUT /users/:id/reset-password,
-- which requires an admin. A user locked out at 9pm had to wait for one.
--
-- This table is also declared in backend/database.js, so a boot creates it
-- automatically; this file exists because migrations/README.md asks for the
-- record of every schema change to live here, and because production is
-- normally migrated by hand ahead of the deploy.

CREATE TABLE IF NOT EXISTS password_resets (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  -- SHA-256 of the emailed token, never the token itself. The plaintext exists
  -- only in the one email we send; a database dump therefore cannot be replayed
  -- into an account takeover.
  token_hash   TEXT NOT NULL,
  -- ISO-8601 UTC. Links are short-lived (30 minutes).
  expires_at   TEXT NOT NULL,
  -- Set the moment a link is redeemed. Single use: a redeemed row is never
  -- accepted again, and is kept rather than deleted so there is an audit trail
  -- of who reset which account and when.
  used_at      TEXT,
  requested_ip TEXT,
  created_at   TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

CREATE INDEX IF NOT EXISTS idx_pwreset_token ON password_resets(token_hash);
CREATE INDEX IF NOT EXISTS idx_pwreset_user  ON password_resets(user_id);

-- down:
--   DROP TABLE password_resets;
-- Safe to drop. The table holds no data worth keeping beyond the audit trail of
-- past resets; dropping it loses that history, and invalidates any reset link
-- that is still in flight (worst case, a user clicks a dead link and asks again).
